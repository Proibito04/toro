import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { EmailService } from "../src/services/email.service.js";
import { LinkService } from "../src/services/link.service.js";
import { TriageService, type TriageNotification } from "../src/services/triage.service.js";
import { describeMonitoredChats, TriageQueueStore } from "../src/services/triage-queue.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";

const WINDOW_MS = 1000;

function setup(database: ToroDatabase, decision?: Record<string, unknown>) {
  const config = loadConfig({ TORO_DB_PATH: ":memory:", TRIAGE_WINDOW_MS: String(WINDOW_MS) });
  const logger = createLogger("silent");
  const convSvc = new ConversationService(database);
  const memSvc = new MemoryService(database);
  const approvalSvc = new ApprovalService(database);
  const codexSvc = new CodexService(database, convSvc, config, logger);

  const calls: StructuredCompletionParams[] = [];
  const aiMock: AiProvider = {
    name: "mock",
    healthCheck: async () => ({ ok: true, details: "ok" }),
    completeStructured: vi.fn(async (params: StructuredCompletionParams) => {
      calls.push(params);
      return (
        decision ?? {
          verdict: "notify_only",
          reason: "Release date decided",
          summary: "Il team ha fissato il rilascio a venerdì.",
          proposals: [],
          needs_reply: true,
          reply_message_number: 1,
        }
      );
    }) as unknown as AiProvider["completeStructured"],
  };

  const makeTriage = () =>
    new TriageService(
      config,
      aiMock,
      convSvc,
      memSvc,
      codexSvc,
      approvalSvc,
      logger,
      new TriageQueueStore(database, config.TRIAGE_WINDOW_MS)
    );
  const triageSvc = makeTriage();
  const notifications: TriageNotification[] = [];
  triageSvc.setNotifier(async (n) => {
    notifications.push(n);
  });

  const project = codexSvc.registerProject({
    slug: "toro",
    rootPath: os.tmpdir(),
    description: "Personal assistant API",
  });
  const conv = convSvc.getOrCreateConversation({
    source: "telegram_user",
    externalId: "-100777",
    chatType: "supergroup",
    title: "Dev Team",
  });
  const link = convSvc.linkConversationToProject({
    projectId: project.id,
    conversationId: conv.id,
    autoTriage: true,
    triageInstructions: "Flag release dates and bugs",
  });

  const say = (content: string, senderName = "Marco", sentAt?: string) => {
    const message = convSvc.appendMessage({
      conversationId: conv.id,
      role: "member",
      senderName,
      content,
      sentAt,
    }).message;
    return message;
  };

  return {
    config,
    convSvc,
    memSvc,
    approvalSvc,
    codexSvc,
    aiMock,
    calls,
    triageSvc,
    makeTriage,
    notifications,
    project,
    conv,
    link,
    say,
  };
}

describe("Chat monitoring (5-minute Smart Triage windows)", () => {
  let database: ToroDatabase;

  afterEach(() => {
    vi.useRealTimers();
    database?.close();
  });

  it("loads the monitor with a fixed number of queries and preserves links without chats", () => {
    database = createDatabase(":memory:");
    const { convSvc, project, link, triageSvc, say } = setup(database);
    const queue = triageSvc.queue;
    database.sqlite.prepare("INSERT INTO project_links (id, project_id, email_filter, created_at) VALUES (?, ?, ?, ?)")
      .run("mail", project.id, "subject", new Date().toISOString());
    for (let i = 0; i < 10; i++) {
      const chat = convSvc.getOrCreateConversation({ source: "whatsapp", externalId: String(i) });
      convSvc.linkConversationToProject({ projectId: project.id, conversationId: chat.id, autoTriage: i !== 0 });
    }
    expect(convSvc.listProjectLinks(project.id).find(r => r.link.id === "mail")?.conversation).toBeNull();
    expect(convSvc.listProjectLinks("unrelated")).toEqual([]);
    queue.enqueue(link.id, say("one").id);
    const run = { linkId: link.id, messageCount: 2, verdict: "silent" as const, windowStartedAt: new Date().toISOString() };
    const older = queue.recordRun({ ...run, summary: "old" });
    database.sqlite.prepare("UPDATE triage_runs SET created_at = ? WHERE id = ?").run("2020-01-01", older.id);
    queue.recordRun({ ...run, summary: "latest" });
    const prepare = vi.spyOn(database.sqlite, "prepare");
    const chats = describeMonitoredChats(convSvc, queue, { monitoringOnly: true });
    const count = prepare.mock.calls.length;
    prepare.mockRestore();
    expect(chats).toHaveLength(10);
    expect(chats.find(c => c.link_id === link.id)).toMatchObject({
      monitoring: true, pending_messages: 1, last_check: { messages: 2, summary: "latest" },
    });
    expect(chats.filter(c => !c.last_check)).toHaveLength(9);
    expect(count).toBeLessThanOrEqual(3);
  });

  it("drains one link in order without expanding the queue into SQL parameters", () => {
    database = createDatabase(":memory:");
    const { triageSvc, link, say, project, convSvc } = setup(database);
    const queue = triageSvc.queue;
    const chat = convSvc.getOrCreateConversation({ source: "whatsapp", externalId: "other" });
    const other = convSvc.linkConversationToProject({ projectId: project.id, conversationId: chat.id });
    const later = say("two", "Test", "2026-01-02");
    const earlier = say("one", "Test", "2026-01-01");
    queue.enqueue(link.id, later.id, "2026-01-03");
    queue.enqueue(link.id, earlier.id, "2026-01-02");
    queue.enqueue(other.id, convSvc.appendMessage({ conversationId: chat.id, content: "other", role: "member" }).message.id);
    expect(queue.take(link.id)).toEqual({ messages: [earlier, later], windowStartedAt: "2026-01-02" });
    expect(queue.take(link.id)).toEqual({ messages: [], windowStartedAt: null });
    expect(queue.pendingWindow(other.id)?.count).toBe(1);
  });

  it("stacks messages in a fixed window that later messages do not extend", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);

    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("Rilascio?") });
    await vi.advanceTimersByTimeAsync(600);
    t.triageSvc.enqueueMessage({
      conversation: t.conv,
      project: t.project,
      link: t.link,
      message: t.say("Facciamo venerdì"),
    });
    expect(t.triageSvc.queue.pendingWindow(t.link.id)?.count).toBe(2);

    // A sliding debounce would wait until 1600ms; the fixed window closes at 1000ms.
    await vi.advanceTimersByTimeAsync(450);

    expect(t.aiMock.completeStructured).toHaveBeenCalledTimes(1);
    expect(t.notifications).toHaveLength(1);
    expect(t.notifications[0].messageCount).toBe(2);
    expect(t.triageSvc.queue.pendingWindow(t.link.id)).toBeNull();

    const runs = t.triageSvc.queue.listRuns({ linkId: t.link.id });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ verdict: "notify_only", messageCount: 2 });

    // The next message opens a fresh window.
    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("ok") });
    expect(t.triageSvc.nextCheckAt(t.link.id)).not.toBeNull();
    t.triageSvc.stop();
  });

  it("builds the prompt from project context, earlier history and only the new window", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    t.memSvc.saveMemory({
      title: "Deploy target",
      content: "Toro runs on the Raspberry Pi",
      category: "project",
      projectId: t.project.id,
    });
    t.memSvc.createGoal({ title: "Ship monitoring", projectId: t.project.id });
    t.memSvc.reminders.create({
      title: "Renew domain",
      dueAt: "2026-12-20T09:00:00Z",
      projectId: t.project.id,
    });

    t.say("Messaggio vecchio già visto", "Luca", "2026-12-16T09:00:00.000Z");
    const fresh = t.say("Il login va in crash", "Marco", "2026-12-16T10:00:00.000Z");
    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: fresh });
    await t.triageSvc.flushAll();

    const prompt = t.calls[0].userPrompt;
    expect(prompt).toContain(`Project path: ${t.project.rootPath}`);
    expect(prompt).toContain("Project description: Personal assistant API");
    expect(prompt).toContain("Custom triage instructions for this chat: Flag release dates and bugs");
    expect(prompt).toContain("Toro runs on the Raspberry Pi");
    expect(prompt).toContain("Ship monitoring");
    expect(prompt).toContain("Renew domain");

    const [history, window] = prompt.split("NEW messages from this window");
    expect(history).toContain("Messaggio vecchio già visto");
    expect(history).not.toContain("Il login va in crash");
    expect(window).toContain("Il login va in crash");
    expect(window).not.toContain("Messaggio vecchio");
  });

  it("survives a restart: a new process resumes the open window from the DB", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);

    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("Bug su /api/health") });
    t.triageSvc.stop(); // process dies before the window closes
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.aiMock.completeStructured).not.toHaveBeenCalled();

    const restarted = t.makeTriage();
    const notes: TriageNotification[] = [];
    restarted.setNotifier(async (n) => {
      notes.push(n);
    });
    restarted.start();
    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(t.aiMock.completeStructured).toHaveBeenCalledTimes(1);
    expect(notes).toHaveLength(1);
    expect(notes[0].summary).toContain("venerdì");
    restarted.stop();
  });

  it("drops the window when monitoring is switched off before it closes", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("ciao") });
    t.convSvc.linkConversationToProject({
      projectId: t.project.id,
      conversationId: t.conv.id,
      autoTriage: false,
    });

    const runs = await t.triageSvc.flushAll();
    expect(runs).toHaveLength(0);
    expect(t.aiMock.completeStructured).not.toHaveBeenCalled();
    expect(t.triageSvc.queue.pendingWindows()).toHaveLength(0);
  });

  it("discards a delayed result if the owner unlinks the chat during triage", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("review?") });
    vi.mocked(t.aiMock.completeStructured).mockImplementationOnce(async () => {
      t.convSvc.unlinkProjectLink(t.link.id);
      return { verdict: "notify_only", summary: "stale", reason: "test", needs_reply: true, reply_message_number: 1, proposals: [] } as never;
    });
    expect(await t.triageSvc.flushAll()).toEqual([]);
    expect(t.notifications).toEqual([]);
    expect(t.triageSvc.queue.listRuns()).toEqual([]);
  });

  it("records failed evaluations instead of losing track of them", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    vi.mocked(t.aiMock.completeStructured).mockRejectedValueOnce(new Error("codex timeout"));
    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("deploy rotto") });

    const runs = await t.triageSvc.flushAll();
    expect(runs[0]).toMatchObject({ verdict: "error", reason: "codex timeout", messageCount: 1 });
    expect(t.notifications).toHaveLength(0);
  });

  it("tools: list, switch off by name, switch on with new instructions, run now", async () => {
    database = createDatabase(":memory:");
    const t = setup(database, {
      verdict: "propose_actions",
      reason: "Bug report",
      summary: "Marco segnala un crash al login.",
      needs_reply: true,
      reply_message_number: 1,
      proposals: [
        {
          type: "start_codex_session",
          title: "Fix login crash",
          details: "Investigate the login crash reported in Dev Team.",
          category: "",
          due_at: "",
          priority: "high",
          session_id: "",
          use_worktree: false,
        },
      ],
    });
    const approvalSvc = t.approvalSvc;
    const linkSvc = new LinkService(database, t.convSvc, t.codexSvc);
    const registry = new ToolRegistry({
      conversationService: t.convSvc,
      memoryService: t.memSvc,
      emailService: new EmailService(database, approvalSvc, createLogger("silent")),
      codexService: t.codexSvc,
      approvalService: approvalSvc,
      linkService: linkSvc,
      triageService: t.triageSvc,
    });
    const ctx = (): ToolExecutionContext => ({
      source: "brain",
      createdPendingActions: [],
      spawnedCodexTasks: [],
    });

    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("Il login crasha") });

    const listed = await registry.invoke("list_monitored_chats", {}, ctx());
    expect(listed.ok).toBe(true);
    const data = (listed as { data: { window_minutes: number; chats: Array<Record<string, unknown>> } }).data;
    expect(data.chats).toHaveLength(1);
    expect(data.chats[0]).toMatchObject({
      link_id: t.link.id,
      project: "toro",
      monitoring: true,
      pending_messages: 1,
    });
    expect(data.chats[0].next_check_at).toBeTruthy();

    const ran = await registry.invoke("run_chat_triage_now", { link_id: t.link.id }, ctx());
    expect(ran).toMatchObject({ ok: true, data: { evaluated_windows: 1 } });
    expect(t.notifications[0].actions.map((a) => a.actionType)).toEqual(["start_codex_session"]);
    // Nothing runs until Edoardo approves.
    expect(approvalSvc.listPendingActions().length).toBeGreaterThan(0);

    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("altro") });
    const off = await registry.invoke("set_chat_monitoring", { enabled: false, chat_query: "dev team" }, ctx());
    expect(off).toMatchObject({
      ok: true,
      data: { status: "updated", monitoring: false, dropped_pending_messages: 1 },
    });

    const on = await registry.invoke(
      "set_chat_monitoring",
      { enabled: true, chat_query: "Dev Team", project_query: "toro", triage_instructions: "Only bugs" },
      ctx()
    );
    expect(on).toMatchObject({ ok: true, data: { status: "linked", monitoring: true, already_linked: true } });
    const links = t.convSvc.listProjectLinks();
    expect(links).toHaveLength(1);
    expect(links[0].link).toMatchObject({ autoTriage: true, triageInstructions: "Only bugs" });
  });
});
