import { describe, expect, it, afterEach, vi } from "vitest";
import os from "node:os";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { TriageService, type TriageNotification } from "../src/services/triage.service.js";
import { TriageQueueStore } from "../src/services/triage-queue.js";
import type { AiProvider } from "../src/providers/ai-provider.js";

describe("Smart Triage & Permission Queue", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("publishes each proposal batch once, only after every item and attachment commits", () => {
    database = createDatabase(":memory:");
    const approvals = new ApprovalService(database);
    const seen: string[][] = [];
    approvals.onChange(() => seen.push(approvals.listPendingActions().map(row => row.previewText).sort()));
    const note = { actionType: "save_memory", payload: {}, previewText: "Note" } as const;
    expect(() => approvals.createActionBatch([
      note, { ...note, projectId: "missing" },
    ])).toThrow(expect.objectContaining({ cause: expect.objectContaining({ message: expect.stringMatching(/foreign key/i) }) }));
    expect(approvals.listPendingActions()).toEqual([]);
    expect(seen).toEqual([]);
    const { actions } = approvals.createActionBatch([note, { ...note, previewText: "Other" }]);
    expect(seen).toEqual([["Note", "Other"]]);
    expect(approvals.listGroupActions(actions[0].groupId!)).toHaveLength(2);
  });

  it("publishes T3 proposals after the in-memory preview is available", () => {
    database = createDatabase(":memory:");
    const approvals = new ApprovalService(database);
    const seen: string[] = [];
    approvals.onChange(() => seen.push(...approvals.listPendingActions().map(row => row.previewText)));
    const row = approvals.proposeT3Thread({
      actionType: "start_t3_thread", payload: {}, previewText: "Reviewed prompt",
    }, async () => {});
    approvals.rejectAction(row.id);
    expect(seen).toEqual(["Reviewed prompt"]);
    expect(approvals.getAction(row.id)?.previewText).not.toContain("Reviewed prompt");
  });

  it("releases in-memory T3 proposal timers as soon as each decision settles", async () => {
    database = createDatabase(":memory:");
    const approvals = new ApprovalService(database);
    vi.useFakeTimers();
    try {
      const run = vi.fn(async () => "ok");
      const propose = () => approvals.proposeT3Thread({
        actionType: "start_t3_thread", groupId: "group", payload: {}, previewText: "private",
      }, run);
      const approved = propose();
      const rejected = propose();
      const grouped = propose();
      expect(vi.getTimerCount()).toBe(3);
      expect((await approvals.approveAction(approved.id)).executed).toBe(true);
      approvals.rejectAction(rejected.id);
      expect(vi.getTimerCount()).toBe(1);
      expect(approvals.rejectGroup("group")).toBe(1);
      expect(approvals.getAction(grouped.id)?.status).toBe("rejected");
      expect(vi.getTimerCount()).toBe(0);
      const expired = propose();
      expect(approvals.expireStaleActions(expired.expiresAt)).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("debounces bursts, proposes info + Codex actions, and respects selective approval", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TRIAGE_WINDOW_MS: "500" });
    const logger = createLogger("silent");

    const convSvc = new ConversationService(database);
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const codexSvc = new CodexService(database, convSvc, config, logger);

    const startCodexSpy = vi.spyOn(codexSvc, "startSession").mockResolvedValue({
      session: {
        id: "cdx_mock",
        projectId: null,
        cwd: os.tmpdir(),
        codexThreadId: "thread-1",
        title: "Fix checkout",
        status: "idle",
        sandboxMode: "danger-full-access",
        useWorktree: false,
        worktreePath: null,
        lastPrompt: "Fix checkout",
        lastResponse: "Fixed",
        conversationId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      run: {
        id: "run_mock",
        sessionId: "cdx_mock",
        prompt: "Fix checkout",
        responseText: "Fixed",
        eventsSummaryJson: "[]",
        gitDiffStat: "1 file changed",
        exitCode: 0,
        durationMs: 100,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      },
      responseText: "Fixed",
      gitDiffStat: "1 file changed",
      exitCode: 0,
    });

    const aiMock: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async () => ({
        verdict: "propose_actions",
        reason: "Bug report with deadline",
        summary: "Marco reported checkout crashes on empty cart and needs a fix before Friday.",
        needs_reply: true,
        reply_message_number: 1,
        proposals: [
          {
            type: "save_memory",
            title: "Checkout empty cart bug",
            details: "Reported by Marco in Shop Team; deadline Friday.",
            category: "project",
            due_at: "",
            priority: "high",
            session_id: "",
            use_worktree: false,
          },
          {
            type: "create_reminder",
            title: "Verify checkout fix before Friday",
            details: "From Shop Team chat",
            category: "",
            due_at: "2026-12-18T09:00:00Z",
            priority: "high",
            session_id: "",
            use_worktree: false,
          },
          {
            type: "start_codex_session",
            title: "Fix empty cart crash",
            details: "Investigate and fix crash when checking out with an empty cart.",
            category: "",
            due_at: "",
            priority: "high",
            session_id: "",
            use_worktree: true,
          },
        ],
      })) as unknown as AiProvider["completeStructured"],
    };

    const triageSvc = new TriageService(
      config,
      aiMock,
      convSvc,
      memSvc,
      codexSvc,
      approvalSvc,
      logger,
      new TriageQueueStore(database, config.TRIAGE_WINDOW_MS)
    );

    const notifications: TriageNotification[] = [];
    triageSvc.setNotifier(async (n) => {
      notifications.push(n);
    });

    const project = codexSvc.registerProject({ slug: "shop-app", rootPath: os.tmpdir() });
    const conv = convSvc.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100555",
      chatType: "supergroup",
      title: "Shop Team",
    });
    const link = convSvc.linkConversationToProject({
      projectId: project.id,
      conversationId: conv.id,
      autoTriage: true,
    });

    // Enqueue 2 rapid messages -> should be batched into 1 AI call
    const m1 = convSvc.appendMessage({
      conversationId: conv.id,
      role: "member",
      senderName: "Marco",
      content: "Hey, checkout crashes on empty cart",
    }).message;
    const m2 = convSvc.appendMessage({
      conversationId: conv.id,
      role: "member",
      senderName: "Marco",
      content: "Can we fix it before Friday?",
    }).message;

    triageSvc.enqueueMessage({ conversation: conv, project, link, message: m1 });
    triageSvc.enqueueMessage({ conversation: conv, project, link, message: m2 });

    await triageSvc.flushAll();

    expect(aiMock.completeStructured).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].actions).toHaveLength(3);

    // Nothing executed yet before user taps permission button!
    expect(memSvc.listMemories()).toHaveLength(0);
    expect(startCodexSpy).not.toHaveBeenCalled();

    // User taps "Save Info Only"
    const groupId = notifications[0].groupId!;
    const results = await approvalSvc.approveGroupByTypes(
      groupId,
      ["save_memory", "create_reminder", "create_goal"],
      true
    );
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.executed)).toBe(true);
    expect(memSvc.listMemories()).toHaveLength(1);
    expect(memSvc.reminders.list()).toHaveLength(1);
    expect(startCodexSpy).not.toHaveBeenCalled();

    // Re-approving same group does nothing (idempotent)
    const retry = await approvalSvc.approveGroup(groupId);
    expect(retry).toHaveLength(0);
  });

  it("silently ignores noise messages", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");
    const convSvc = new ConversationService(database);
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const codexSvc = new CodexService(database, convSvc, config, logger);

    const aiMock: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async () => ({
        verdict: "ignore",
        reason: "Casual acknowledgement",
        summary: "",
        proposals: [],
        needs_reply: false,
        reply_message_number: 0,
      })) as unknown as AiProvider["completeStructured"],
    };

    const triageSvc = new TriageService(
      config,
      aiMock,
      convSvc,
      memSvc,
      codexSvc,
      approvalSvc,
      logger,
      new TriageQueueStore(database, config.TRIAGE_WINDOW_MS)
    );

    const notifications: TriageNotification[] = [];
    triageSvc.setNotifier(async (n) => {
      notifications.push(n);
    });

    const project = codexSvc.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const conv = convSvc.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100556",
      chatType: "group",
      title: "Shop Team",
    });
    const link = convSvc.linkConversationToProject({
      projectId: project.id,
      conversationId: conv.id,
      autoTriage: true,
    });
    const msg = convSvc.appendMessage({
      conversationId: conv.id,
      role: "member",
      senderName: "Luca",
      content: "ok grazie!",
    }).message;

    triageSvc.enqueueMessage({ conversation: conv, project, link, message: msg });
    await triageSvc.flushAll();

    expect(notifications).toHaveLength(0);
    expect(approvalSvc.listPendingActions()).toHaveLength(0);
  });
});
