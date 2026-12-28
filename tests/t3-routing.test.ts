import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { t3Threads } from "../src/db/schema.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { T3EventWatcher } from "../src/services/t3/events.js";
import { createT3Reporter, type T3Update } from "../src/services/t3/reports.js";
import type { T3Service } from "../src/services/t3/t3.service.js";
import { TriageQueueStore } from "../src/services/triage-queue.js";
import { TriageService, type TriageNotification } from "../src/services/triage.service.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

let database: ToroDatabase;
afterEach(() => database?.close());

function setup(inUse = true) {
  database = createDatabase(":memory:");
  const config = loadConfig({ TORO_DB_PATH: ":memory:", ATTENTION_VIP_WHATSAPP: "" });
  const logger = createLogger("silent");
  const conversations = new ConversationService(database);
  const memory = new MemoryService(database);
  const approvals = new ApprovalService(database);
  const codex = new CodexService(database, conversations, config, logger);
  const email = new EmailService(database, approvals, logger);
  const prompts: StructuredCompletionParams[] = [];
  let work = "start";
  const ai: AiProvider = {
    name: "mock",
    healthCheck: async () => ({ ok: true, details: "ok" }),
    completeStructured: vi.fn(async (p: StructuredCompletionParams) => {
      prompts.push(p);
      if (p.schemaName === "brain_step") return { action: "respond", thought: "", tool_calls: [], reply: "ok" };
      if (p.schemaName === "chat_reply") return { reply: "Fatto, ora passa." };
      const agent = p.systemPrompt.includes("start_t3_thread") ? "t3_thread" : "codex_session";
      return {
        verdict: "propose_actions", reason: "r", summary: "s", needs_reply: true, reply_message_number: 1, ack_reply: "Ci guardo",
        proposals: [{
          message_number: 1, type: `${work}_${agent}`, title: "Login", details: "Trova il crash", category: "", due_at: "",
          priority: "medium", session_id: "thr", use_worktree: false,
        }],
      };
    }) as AiProvider["completeStructured"],
  };
  const project = codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
  const thread = { title: "Login", projectSlug: "shop", messages: [] as Array<{ from: string; text: string }> };
  const mock = {
    inUse,
    describeThreads: vi.fn(async () => '- thread_id="thr" title="Login"'),
    startThread: vi.fn(async () => ({ threadId: "thr", runId: "r", status: "running" })),
    sendMessage: vi.fn(async () => ({ threadId: "thr", runId: "r2", status: "running" })),
    getThread: vi.fn(async () => thread),
    listQuestions: vi.fn(async () => [{ requestId: "q1", questions: [{ id: "db", question: "Which database?", options: [{ label: "SQLite" }] }] }]),
  };
  const t3 = mock as unknown as T3Service;
  const triage = new TriageService(config, ai, conversations, memory, codex, approvals, logger, new TriageQueueStore(database, 10_000));
  triage.setT3(t3);
  const notifications: TriageNotification[] = [];
  triage.setNotifier(async (n) => { notifications.push(n); });
  const registry = new ToolRegistry(withOperations({
    conversationService: conversations, memoryService: memory, emailService: email, codexService: codex, approvalService: approvals, t3Service: t3,
  }));
  const brain = new BrainService(config, ai, registry, conversations, memory, email, codex, approvals, logger);

  async function propose(next = false) {
    work = next ? "continue" : "start";
    const chat = conversations.getOrCreateConversation({ source: "telegram_user", externalId: "-100", chatType: "group", title: "Lab" });
    const link = conversations.linkConversationToProject({ conversationId: chat.id, projectId: project.id });
    const { message } = conversations.appendMessage({
      conversationId: chat.id, role: "member", senderName: "Barbara", content: "il login va in crash, guardi?", externalMsgId: String(notifications.length + 7),
    });
    triage.enqueueMessage({ conversation: chat, project, link, message, mentionsMe: true });
    await triage.flushAll();
    return notifications.at(-1)!.actions[0];
  }
  return { ai, approvals, brain, codex, conversations, logger, mock, project, prompts, propose, registry, t3, thread, triage };
}

describe("the Telegram assistant", () => {
  it.each(["general", "project"])("sends coding work to T3 in the %s chat", async (where) => {
    const t = setup();
    await t.brain.handleMessage({
      source: "telegram_bot", externalId: "1", text: "aggiungi il login",
      projectMode: where === "project" ? { project: t.project, buildContext: async () => "ctx" } : undefined,
    });
    const { systemPrompt, userPrompt } = t.prompts[0];
    expect(systemPrompt).toContain("Start ONE thread per request");
    expect(systemPrompt).toContain("- start_t3_thread(");
    expect(systemPrompt).not.toMatch(/(start|continue|propose)_codex_session/);
    if (where === "general") expect(userPrompt).toContain('thread_id="thr"');
  });

  it("cannot start Codex once T3 is in use, while other clients still can see it", async () => {
    const t = setup();
    const start = vi.spyOn(t.codex, "startSession");
    const ctx: ToolExecutionContext = { source: "brain", createdPendingActions: [], spawnedCodexTasks: [] };
    const res = await t.registry.invoke("start_codex_session", { prompt: "x" }, ctx);
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("start_t3_thread") });
    expect(start).not.toHaveBeenCalled();
    expect(t.registry.getTool("start_codex_session")).toBeDefined();
  });

  it("keeps Codex workers where Toro never signed in to T3", async () => {
    const t = setup(false);
    await t.brain.handleMessage({ source: "telegram_bot", externalId: "1", text: "ciao" });
    expect(t.prompts[0].systemPrompt).toContain("- start_codex_session(");
    expect((await t.propose()).actionType).toBe("start_codex_session");
  });
});

describe("coding work proposed from a chat", () => {
  it("starts in T3 with the edited prompt, reports back and suggests the answer to the request", async () => {
    const t = setup();
    const action = await t.propose();
    expect(action.actionType).toBe("start_t3_thread");
    const payload = JSON.parse(action.payloadJson);
    expect(t.approvals.updatePendingAction(action.id, { ...payload, prompt: "Trova e correggi" }, "x")).not.toBeNull();
    const res = await t.approvals.approveAction(action.id);
    expect(res).toMatchObject({ executed: true, result: { threadId: "thr", ackActionId: expect.any(String) } });
    expect(t.mock.startThread).toHaveBeenCalledWith(expect.objectContaining({
      projectSlug: "shop", message: "Trova e correggi", clientRequestId: action.id, origin: action.id,
    }));

    const updates: T3Update[] = [];
    const suggestReply = vi.fn(async () => undefined);
    const report = createT3Reporter({
      t3: t.t3, approvalService: t.approvals, triageService: t.triage, logger: t.logger, suggestReply,
      notify: async (u) => { updates.push(u); return 9; },
    });
    const event = { threadId: "thr", origin: action.id, runId: "r" };
    await report({ ...event, type: "needs_input", status: "waiting" });
    expect(updates[0].text).toBe("request_id `q1`\n**Which database?**\n- SQLite");
    expect(suggestReply).not.toHaveBeenCalled();

    t.thread.messages = [{ from: "user", text: "go" }, { from: "agent", text: "looking" }, { from: "agent", text: "Token scaduto, corretto." }];
    await report({ ...event, type: "run_settled", status: "completed" });
    expect(updates[1]).toMatchObject({ projectSlug: "shop", text: "Token scaduto, corretto." });
    expect(suggestReply).toHaveBeenCalledWith(
      expect.objectContaining({ requester: "Barbara" }), expect.objectContaining({ actionType: "send_telegram_message", status: "pending" }), 9
    );

    await report({ ...event, type: "run_settled", status: "cancelled" });
    expect(suggestReply).toHaveBeenCalledTimes(1);
  });

  it("continues a thread of the same project only", async () => {
    const t = setup();
    const action = await t.propose(true);
    expect(action.actionType).toBe("continue_t3_thread");
    expect((await t.approvals.approveAction(action.id)).executed).toBe(true);
    expect(t.mock.sendMessage).toHaveBeenCalledWith("thr", "Trova il crash", action.id, action.id, true);
    t.thread.projectSlug = "other";
    const wrong = await t.propose(true);
    expect((await t.approvals.approveAction(wrong.id)).executed).toBe(false);
    expect(t.mock.sendMessage).toHaveBeenCalledTimes(1);
  });
});

it("a later message keeps the first origin unless it answers a new chat request", () => {
  database = createDatabase(":memory:");
  const watcher = new T3EventWatcher(database, {} as never, () => undefined);
  const origin = () => database.db.select().from(t3Threads).get()?.origin;
  watcher.track("thr", "act_1");
  watcher.track("thr", "conv_1");
  expect(origin()).toBe("act_1");
  watcher.track("thr", "act_2", true);
  expect(origin()).toBe("act_2");
});

it("fetches minimal thread metadata for needs_input and handles unlabeled questions", async () => {
  const t = setup();
  t.mock.listQuestions.mockResolvedValueOnce([{ requestId: "q2", questions: [{}] }]);
  const updates: T3Update[] = [];
  const report = createT3Reporter({
    t3: t.t3, approvalService: t.approvals, triageService: t.triage, logger: t.logger,
    notify: async (u) => { updates.push(u); return 1; },
    suggestReply: async () => undefined,
  });
  await report({ threadId: "thr", origin: "conv_1", runId: "r1", type: "needs_input", status: "waiting" });
  expect(t.mock.getThread).toHaveBeenCalledWith("thr", { limit: 1, maxChars: 1 });
  expect(updates[0].text).toBe("request_id `q2`\n**Question**");
});
