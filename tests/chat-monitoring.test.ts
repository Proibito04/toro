import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { AttentionService } from "../src/services/attention.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { EmailService } from "../src/services/email.service.js";
import { LinkService } from "../src/services/link.service.js";
import { TriageService, type TriageNotification } from "../src/services/triage.service.js";
import { describeMonitoredChats, TriageQueueStore } from "../src/services/triage-queue.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

const WINDOW_MS = 1000;

const proposal = {
  verdict: "propose_actions", reason: "Release date", summary: "Release on Friday",
  needs_reply: true, reply_message_number: 1,
  proposals: [{ type: "save_memory", title: "Release", details: "Friday", category: "project" }],
};

function temporaryDbPath() {
  const dir = mkdtempSync(join(os.tmpdir(), "toro-triage-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  return join(dir, "test.db");
}

function nextDelay(service: TriageService, linkId: string): number {
  const delay = Date.parse(service.nextCheckAt(linkId)!) - Date.now();
  expect(delay).toBeGreaterThan(0);
  return delay;
}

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

  function observeChanges(t: ReturnType<typeof setup>) {
    const attention = new AttentionService(t.config, database, t.convSvc, t.aiMock, createLogger("silent"));
    t.triageSvc.setAttentionTracker(attention);
    const events: Array<{ kind: string; itemId?: string; inTransaction: boolean; pending: number; runs: number }> = [];
    const record = (kind: string, itemId?: string) => events.push({
      kind, itemId, inTransaction: database.sqlite.inTransaction,
      pending: t.approvalSvc.listPendingActions().length, runs: t.triageSvc.queue.listRuns().length,
    });
    attention.onChange(event => record(event.kind, event.itemId));
    t.approvalSvc.onChange(() => record("approval"));
    return { attention, events };
  }

  it("upgrades an existing queue in place and preserves its messages across repeated startup", () => {
    const path = temporaryDbPath();
    const old = new Database(path);
    old.exec(`CREATE TABLE triage_queue (link_id TEXT NOT NULL, message_id TEXT NOT NULL,
      enqueued_at TEXT NOT NULL, PRIMARY KEY (link_id, message_id));
      INSERT INTO triage_queue VALUES ('link', 'message', '2026-01-02')`);
    old.close();
    createDatabase(path).close();
    database = createDatabase(path);
    expect(database.sqlite.prepare("SELECT * FROM triage_queue").get()).toMatchObject({
      message_id: "message", enqueued_at: "2026-01-02", attempts: 0, lease_id: null, lease_until: null, retry_at: null, batch_id: null,
    });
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
    const claim = queue.claim(link.id)!;
    expect(claim.messages).toEqual([earlier, later]);
    expect(claim.windowStartedAt).toBe("2026-01-02");
    expect(queue.claim(link.id)).toBeNull();
    expect(queue.finish(claim, () => ({ verdict: "ignore" }))).toMatchObject({
      messageCount: 2, windowStartedAt: "2026-01-02",
    });
    expect(queue.claim(link.id)).toBeNull();
    expect(queue.pendingWindow(link.id)).toBeNull();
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
    expect(t.triageSvc.queue.pendingWindows()).toEqual([]);
  });

  it("retries a failed evaluation automatically after a durable delay, even across a restart", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    vi.mocked(t.aiMock.completeStructured).mockRejectedValueOnce(new Error("codex timeout"));
    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("deploy rotto") });

    expect(await t.triageSvc.flushAll()).toEqual([]);
    expect(t.triageSvc.queue.pendingWindow(t.link.id)?.count).toBe(1);
    expect(t.triageSvc.queue.listRuns()).toEqual([]);
    expect(t.notifications).toHaveLength(0);
    const delay = nextDelay(t.triageSvc, t.link.id);
    expect(describeMonitoredChats(t.convSvc, t.triageSvc.queue)[0].next_check_at)
      .toBe(t.triageSvc.nextCheckAt(t.link.id));
    t.triageSvc.stop();
    const restarted = t.makeTriage();
    restarted.start();
    expect(await restarted.flushLink(t.link.id)).toBeNull();
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(t.aiMock.completeStructured).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.aiMock.completeStructured).toHaveBeenCalledTimes(2);
    expect(t.calls[0].userPrompt).toContain("deploy rotto");
    expect(restarted.queue.listRuns()).toMatchObject([{ verdict: "notify_only", messageCount: 1 }]);
    expect(restarted.queue.pendingWindows()).toEqual([]);
    restarted.stop();
  });

  it("backs off longer, records just the third failure and alerts the owner once", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    const service = t.triageSvc;
    vi.mocked(t.aiMock.completeStructured).mockRejectedValue(new Error("codex timeout"));
    service.setNotifier(async n => {
      t.notifications.push(n);
      throw new Error("possibly sent");
    });
    service.queue.enqueue(t.link.id, t.say("deploy rotto").id);
    await service.flushAll();
    const first = nextDelay(service, t.link.id);
    await vi.advanceTimersByTimeAsync(first);
    const second = nextDelay(service, t.link.id);
    expect(second).toBeGreaterThan(first);
    await vi.advanceTimersByTimeAsync(second - 1);
    expect(t.aiMock.completeStructured).toHaveBeenCalledTimes(2);
    expect(service.queue.listRuns()).toEqual([]);
    expect(t.notifications).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(service.queue.listRuns()).toMatchObject([{ verdict: "error", reason: "codex timeout", messageCount: 1 }]);
    expect(t.notifications).toMatchObject([{
      verdict: "error", groupId: null,
      conversation: t.convSvc.getConversationById(t.conv.id), project: t.project, summary: expect.stringMatching(/failed.*3/i),
      actions: [], replyMessage: null, attentionItemId: null,
    }]);
    expect(JSON.stringify(t.notifications)).not.toContain("codex timeout");
    expect(service.queue.pendingWindows()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.aiMock.completeStructured).toHaveBeenCalledTimes(3);
    expect(t.notifications).toHaveLength(1);
  });

  it("recovers messages after the database closes mid-evaluation and the lease expires", async () => {
    vi.useFakeTimers();
    const path = temporaryDbPath();
    database = createDatabase(path);
    const t = setup(database);
    vi.mocked(t.aiMock.completeStructured).mockReturnValueOnce(new Promise(() => {}));
    t.triageSvc.queue.enqueue(t.link.id, t.say("still here").id);
    void t.triageSvc.flushLink(t.link.id);
    expect(t.aiMock.completeStructured).toHaveBeenCalledOnce();
    t.triageSvc.stop();
    database.close();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    database = createDatabase(path);
    const restarted = setup(database);
    restarted.triageSvc.start();
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(restarted.aiMock.completeStructured).toHaveBeenCalledOnce();
    expect(restarted.calls[0].userPrompt).toContain("still here");
    expect(restarted.triageSvc.queue.listRuns()).toMatchObject([{ messageCount: 1 }]);
    expect(restarted.triageSvc.queue.pendingWindows()).toEqual([]);
    restarted.triageSvc.stop();
  });

  it("keeps a live lease exclusive across two connections and leaves mid-call arrivals for the next window", async () => {
    vi.useFakeTimers();
    const path = temporaryDbPath();
    database = createDatabase(path);
    const t = setup(database);
    const peer = createDatabase(path);
    onTestFinished(() => peer.close());
    const other = setup(peer);
    const response = Promise.withResolvers<typeof proposal>();
    vi.mocked(t.aiMock.completeStructured).mockReturnValueOnce(response.promise);
    t.triageSvc.queue.enqueue(t.link.id, t.say("first").id);
    const running = t.triageSvc.flushLink(t.link.id);
    other.triageSvc.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await other.triageSvc.flushLink(t.link.id)).toBeNull();
    expect(other.aiMock.completeStructured).not.toHaveBeenCalled();
    expect(peer.sqlite.prepare("SELECT attempts FROM triage_queue").get()).toEqual({ attempts: 1 });
    const later = other.say("later");
    other.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: later });
    response.resolve(proposal);
    expect(await running).toMatchObject({ messageCount: 1 });
    expect(t.triageSvc.queue.pendingWindow(t.link.id)?.count).toBe(1);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(other.notifications.map(n => n.replyMessage?.id)).toEqual([later.id]);
    expect(t.triageSvc.queue.pendingWindows()).toEqual([]);
    other.triageSvc.stop();
  });

  it.each(["local", "external"])("re-arms a stale peer timer for %s arrivals in the next window", async source => {
    vi.useFakeTimers();
    const path = temporaryDbPath();
    database = createDatabase(path);
    const t = setup(database);
    const peer = createDatabase(path);
    onTestFinished(() => peer.close());
    const other = setup(peer);
    const response = Promise.withResolvers<typeof proposal>();
    vi.mocked(t.aiMock.completeStructured).mockReturnValueOnce(response.promise);
    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: t.say("first") });
    await vi.advanceTimersByTimeAsync(800);
    other.triageSvc.start(); // Adopts the original window before the first worker claims it.
    await vi.advanceTimersByTimeAsync(990);
    expect(t.aiMock.completeStructured).toHaveBeenCalledOnce();
    const later = other.say("later");
    if (source === "local") {
      other.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: later });
      expect(nextDelay(other.triageSvc, t.link.id)).toBe(WINDOW_MS);
    } else {
      t.triageSvc.queue.enqueue(t.link.id, later.id);
    }
    await vi.advanceTimersByTimeAsync(10); // The adopted timer would fire now.
    expect(other.aiMock.completeStructured).not.toHaveBeenCalled();
    expect(nextDelay(other.triageSvc, t.link.id)).toBe(WINDOW_MS - 10);
    response.resolve(proposal);
    await vi.advanceTimersByTimeAsync(WINDOW_MS - 11);
    expect(other.aiMock.completeStructured).not.toHaveBeenCalled();
    expect(t.triageSvc.queue.pendingWindow(t.link.id)?.count).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(other.notifications.map(n => n.replyMessage?.id)).toEqual([later.id]);
    expect(t.triageSvc.queue.pendingWindows()).toEqual([]);
    other.triageSvc.stop();
  });

  it("keeps a tagged timer tied to its first message even when two windows start in the same millisecond", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    t.config.ATTENTION_BURST_MS = 500;
    t.triageSvc.enqueueMessage({
      conversation: t.conv, project: t.project, link: t.link, message: t.say("urgent"), mentionsMe: true,
    });
    expect(nextDelay(t.triageSvc, t.link.id)).toBe(500);
    const peer = t.makeTriage();
    await peer.flushLink(t.link.id);
    const later = t.say("later");
    peer.queue.enqueue(t.link.id, later.id);
    await vi.advanceTimersByTimeAsync(WINDOW_MS - 1);
    expect(t.aiMock.completeStructured).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual([later.id]);
  });

  it("binds a tag to its window before a peer replaces it between enqueue and scheduling", async () => {
    vi.useFakeTimers();
    const path = temporaryDbPath();
    database = createDatabase(path);
    const t = setup(database);
    t.config.ATTENTION_BURST_MS = 500;
    const peer = createDatabase(path);
    onTestFinished(() => peer.close());
    const other = new TriageQueueStore(peer, WINDOW_MS);
    const tagged = t.say("urgent");
    const later = t.say("later");
    const queue = t.triageSvc.queue;
    const enqueue = queue.enqueue.bind(queue);
    vi.spyOn(queue, "enqueue").mockImplementationOnce((...args) => {
      const result = enqueue(...args);
      const original = other.claim(t.link.id)!;
      expect(original.messages).toEqual([tagged]);
      other.enqueue(t.link.id, later.id);
      other.finish(original, () => ({ verdict: "ignore" }));
      return result;
    });
    t.triageSvc.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: tagged, mentionsMe: true });
    await vi.advanceTimersByTimeAsync(WINDOW_MS - 1);
    expect(t.aiMock.completeStructured).not.toHaveBeenCalled();
    expect(queue.pendingWindow(t.link.id)?.firstMessageId).toBe(later.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual([later.id]);
  });

  it.each(["claimed", "delayed"])("does not apply a duplicate %s tag to a fresh window", async state => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    t.config.ATTENTION_BURST_MS = 500;
    const queue = t.triageSvc.queue;
    const tagged = t.say("tagged");
    queue.enqueue(t.link.id, tagged.id);
    const old = queue.claim(t.link.id)!;
    if (state === "delayed") queue.retry(old, 30_000);
    const later = t.say("later");
    const input = { conversation: t.conv, project: t.project, link: t.link };
    t.triageSvc.enqueueMessage({ ...input, message: later });
    t.triageSvc.enqueueMessage({ ...input, message: tagged, mentionsMe: true });
    expect(nextDelay(t.triageSvc, t.link.id)).toBe(WINDOW_MS);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual([later.id]);
    expect(queue.pendingWindow(t.link.id)?.count).toBe(1);
  });

  it.each(["success", "failure"])("ignores an expired worker's late %s after another connection reclaims the rows", async result => {
    vi.useFakeTimers();
    const path = temporaryDbPath();
    database = createDatabase(path);
    const t = setup(database);
    const { events } = observeChanges(t);
    const peer = createDatabase(path);
    onTestFinished(() => peer.close());
    const other = setup(peer);
    const old = Promise.withResolvers<typeof proposal>();
    const current = Promise.withResolvers<typeof proposal>();
    vi.mocked(t.aiMock.completeStructured).mockReturnValueOnce(old.promise);
    vi.mocked(other.aiMock.completeStructured).mockReturnValueOnce(current.promise);
    t.triageSvc.queue.enqueue(t.link.id, t.say("review?").id);
    const stale = t.triageSvc.flushLink(t.link.id);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    other.triageSvc.start();
    const running = other.triageSvc.flushLink(t.link.id);
    expect(other.aiMock.completeStructured).toHaveBeenCalledOnce();
    if (result === "success") old.resolve(proposal);
    else old.reject(new Error("late failure"));
    expect(await stale).toBeNull();
    expect(events).toEqual([]);
    expect(t.notifications).toEqual([]);
    expect(t.approvalSvc.listPendingActions()).toEqual([]);
    expect(t.triageSvc.queue.listRuns()).toEqual([]);
    expect(await t.triageSvc.flushLink(t.link.id)).toBeNull();
    current.resolve(proposal);
    expect(await running).toMatchObject({ verdict: "propose_actions" });
    expect(other.notifications).toHaveLength(1);
    expect(t.approvalSvc.listPendingActions()).toHaveLength(1);
    expect(t.triageSvc.queue.pendingWindows()).toEqual([]);
    other.triageSvc.stop();
  });

  it("keeps new messages separate from a batch on its last attempt", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    const service = t.triageSvc;
    const ai = vi.mocked(t.aiMock.completeStructured);
    ai.mockRejectedValueOnce(new Error("one")).mockRejectedValueOnce(new Error("two"))
      .mockRejectedValueOnce(new Error("three")).mockRejectedValueOnce(new Error("new first failure"));
    service.queue.enqueue(t.link.id, t.say("old").id);
    await service.flushAll();
    await vi.advanceTimersByTimeAsync(nextDelay(service, t.link.id));
    await vi.advanceTimersByTimeAsync(nextDelay(service, t.link.id) - 1);
    const fresh = t.say("new");
    service.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: fresh });
    await vi.advanceTimersByTimeAsync(1);
    expect(service.queue.listRuns()).toMatchObject([{ verdict: "error", reason: "three", messageCount: 1 }]);
    expect(service.queue.pendingWindow(t.link.id)?.count).toBe(1);
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(ai).toHaveBeenCalledTimes(4);
    expect(service.queue.listRuns()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(nextDelay(service, t.link.id));
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual([undefined, fresh.id]);
    expect(service.queue.pendingWindows()).toEqual([]);
  });

  it("suppresses a stale positive retry when the owner answered during backoff", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database, proposal);
    const attention = new AttentionService(t.config, database, t.convSvc, t.aiMock, createLogger("silent"));
    t.triageSvc.setAttentionTracker(attention);
    vi.mocked(t.aiMock.completeStructured).mockRejectedValueOnce(new Error("offline"));
    t.triageSvc.queue.enqueue(t.link.id, t.say("Can we release?").id);
    await t.triageSvc.flushAll();
    await vi.advanceTimersByTimeAsync(1);
    t.convSvc.appendMessage({ conversationId: t.conv.id, role: "user", content: "Already released." });
    await vi.advanceTimersByTimeAsync(nextDelay(t.triageSvc, t.link.id));
    expect(t.calls[0].userPrompt).toContain("Already released.");
    expect(t.triageSvc.queue.listRuns()).toMatchObject([{ verdict: "silent" }]);
    expect(t.approvalSvc.listPendingActions()).toEqual([]);
    expect(database.sqlite.prepare("SELECT id FROM attention_items WHERE status IN ('pending', 'open')").all()).toEqual([]);
    expect(attention.listBoardEntries().waiting).toEqual([]);
    expect(t.notifications).toEqual([]);
    expect(t.triageSvc.queue.pendingWindows()).toEqual([]);
  });

  it.each([1, 3])("checks owner replies against the selected question (#%i) in a retried window", async question => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database, { ...proposal, reply_message_number: question });
    const attention = new AttentionService(t.config, database, t.convSvc, t.aiMock, createLogger("silent"));
    t.triageSvc.setAttentionTracker(attention);
    t.triageSvc.queue.enqueue(t.link.id, t.say("Can we release?").id);
    await vi.advanceTimersByTimeAsync(1);
    t.convSvc.appendMessage({ conversationId: t.conv.id, role: "user", content: "Already released." });
    await vi.advanceTimersByTimeAsync(1);
    const later = t.say("Can you check the logs too?");
    t.triageSvc.queue.enqueue(t.link.id, later.id);
    vi.mocked(t.aiMock.completeStructured).mockRejectedValueOnce(new Error("offline"));
    await t.triageSvc.flushAll();
    await vi.advanceTimersByTimeAsync(nextDelay(t.triageSvc, t.link.id));
    const expected = question === 3 ? [later.id] : [];
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual(expected);
    expect(database.sqlite.prepare("SELECT message_id FROM attention_items WHERE status IN ('pending', 'open')").pluck().all()).toEqual(expected);
    expect(attention.listBoardEntries().waiting.map(entry => entry.item.messageId)).toEqual(expected);
    expect(t.approvalSvc.listPendingActions()).toHaveLength(expected.length);
  });

  it.each([0, 2, 99, 1])("avoids an answered tag when choosing a fallback for reply index %i", async index => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database, { ...proposal, reply_message_number: index });
    const { attention } = observeChanges(t);
    const tagged = t.convSvc.appendMessage({
      conversationId: t.conv.id, role: "member", content: "Can we release?", metadata: { mentionsMe: true },
    }).message;
    t.triageSvc.queue.enqueue(t.link.id, tagged.id);
    await vi.advanceTimersByTimeAsync(1);
    t.convSvc.appendMessage({ conversationId: t.conv.id, role: "user", content: "Already released." });
    await vi.advanceTimersByTimeAsync(1);
    const later = t.say("Can you check the logs too?");
    t.triageSvc.queue.enqueue(t.link.id, later.id);
    await t.triageSvc.flushAll();
    expect(t.calls[0].userPrompt).toContain("[tags Edoardo]: Can we release?");
    // A valid, explicitly selected question must still be suppressed after the owner answered it.
    const expected = index === 1 ? [] : [later.id];
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual(expected);
    expect(attention.listBoardEntries().waiting.map(entry => entry.item.messageId)).toEqual(expected);
    expect(t.approvalSvc.listPendingActions().map(a => JSON.parse(a.payloadJson).sourceMessageId)).toEqual(expected);
  });

  it.each([0, 500])("runs fresh messages now when an earlier batch is due in %i ms", async remaining => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    vi.mocked(t.aiMock.completeStructured).mockRejectedValueOnce(new Error("offline"));
    const old = t.say("old");
    t.triageSvc.queue.enqueue(t.link.id, old.id);
    await t.triageSvc.flushAll();
    const delay = nextDelay(t.triageSvc, t.link.id);
    t.triageSvc.stop();
    await vi.advanceTimersByTimeAsync(delay - remaining);
    const service = t.makeTriage();
    service.setNotifier(async n => { t.notifications.push(n); });
    service.start();
    const fresh = t.say("fresh");
    service.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message: fresh });
    expect(await service.flushLink(t.link.id)).toMatchObject({ messageCount: 1 });
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual([fresh.id]);
    if (remaining > 0) {
      expect(await service.flushAll()).toEqual([]);
      await vi.advanceTimersByTimeAsync(remaining - 1);
      expect(t.notifications).toHaveLength(1);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual([fresh.id, old.id]);
    expect(service.queue.pendingWindows()).toEqual([]);
    service.stop();
  });

  it.each(["manual", "retry last", "retry first"])("keeps the newer alert and draft across two connections (%s)", async order => {
    vi.useFakeTimers();
    const path = temporaryDbPath();
    database = createDatabase(path);
    const t = setup(database, { ...proposal, summary: "Alpha" });
    const { attention } = observeChanges(t);
    const peer = createDatabase(path);
    onTestFinished(() => peer.close());
    const other = setup(peer, { ...proposal, summary: "Beta" });
    other.triageSvc.setAttentionTracker(new AttentionService(other.config, peer, other.convSvc, other.aiMock, createLogger("silent")));
    other.triageSvc.setNotifier(async n => { t.notifications.push(n); });
    const ai = vi.mocked(t.aiMock.completeStructured).mockRejectedValueOnce(new Error("offline"));
    const old = t.say("Question Alpha", "Alpha");
    t.triageSvc.queue.enqueue(t.link.id, old.id);
    await t.triageSvc.flushLink(t.link.id);
    const delay = nextDelay(t.triageSvc, t.link.id);
    t.triageSvc.stop();
    await vi.advanceTimersByTimeAsync(delay);

    const held = Promise.withResolvers<typeof proposal>();
    if (order !== "manual") ai.mockReturnValueOnce(held.promise);
    const retry = order === "manual" ? null : t.triageSvc.flushLink(t.link.id);
    const fresh = other.say("Question Beta", "Beta");
    other.triageSvc.queue.enqueue(t.link.id, fresh.id);
    if (order === "retry first") {
      held.resolve({ ...proposal, summary: "Alpha" });
      await retry;
    }
    expect(await other.triageSvc.flushLink(t.link.id)).toMatchObject({ summary: "Beta", messageCount: 1 });
    if (order === "manual") await t.triageSvc.flushLink(t.link.id);
    if (order === "retry last") {
      held.resolve({ ...proposal, summary: "Alpha" });
      await retry;
    }
    const ids = order === "retry first" ? [old.id, fresh.id] : [fresh.id, old.id];
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual(ids);
    expect(t.triageSvc.queue.pendingWindows()).toEqual([]);
    const { waiting } = attention.listBoardEntries();
    expect(waiting).toHaveLength(1);
    ai.mockResolvedValueOnce({ reply: "Checking now" });
    const draft = await attention.draftReply(waiting[0].item.id);
    expect({ item: waiting[0].item, draft }).toMatchObject({
      item: { messageId: fresh.id, summary: "Beta" },
      draft: { targetMessageId: fresh.id, requester: "Beta" },
    });
    if (order !== "retry first") expect(t.notifications[1].attentionItemId).toBeNull();
    other.triageSvc.stop();
  });

  function taggedRequest(priorOwner?: "before" | "tied") {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-15T10:00:00Z")); // Both follow-ups are outside quiet hours.
    database = createDatabase(":memory:");
    const decision = { ...proposal, verdict: "notify_only", summary: "Alpha", proposals: [] };
    const t = setup(database, decision);
    const { attention, events } = observeChanges(t);
    if (priorOwner) {
      t.convSvc.appendMessage({
        conversationId: t.conv.id, role: "user", content: "OK",
        sentAt: new Date(Date.now() - (priorOwner === "before" ? 1_000 : 0)).toISOString(),
      });
    }
    const alpha = t.convSvc.appendMessage({
      conversationId: t.conv.id, role: "member", senderName: "Alpha", content: "@Edoardo, release?", metadata: { mentionsMe: true },
    }).message;
    t.triageSvc.queue.enqueue(t.link.id, alpha.id);
    const ai = vi.mocked(t.aiMock.completeStructured);
    const flush = () => t.triageSvc.flushLink(t.link.id);
    const checkBeta = async (mentionsMe = false) => {
      await vi.advanceTimersByTimeAsync(1_000);
      const beta = t.convSvc.appendMessage({
        conversationId: t.conv.id, role: "member", senderName: "Beta", content: "Logs?", metadata: { mentionsMe },
      }).message;
      t.triageSvc.queue.enqueue(t.link.id, beta.id);
      ai.mockResolvedValueOnce({ ...decision, summary: "Beta" });
      await flush();
      return beta;
    };
    const followups: Array<[string, number]> = [];
    attention.setNotifier(async n => { followups.push([n.kind, (Date.now() - Date.parse(alpha.sentAt)) / 60_000]); });
    const retry = () => vi.advanceTimersByTimeAsync(nextDelay(t.triageSvc, t.link.id));
    return { t, attention, events, alpha, decision, ai, flush, checkBeta, followups, retry };
  }

  it.each(["tag first", "tag last", "retry last"])("keeps the unanswered tag's history and reminders with the newer draft (%s)", async order => {
    const { t, attention, events, alpha, decision, ai, flush, checkBeta, followups, retry } = taggedRequest();
    let release!: () => void;
    if (order === "tag last") ai.mockReturnValueOnce(new Promise(resolve => { release = () => resolve(decision); }));
    if (order === "retry last") ai.mockRejectedValueOnce(new Error("offline"));
    const running = flush();
    if (order !== "tag last") await running;
    const beta = await checkBeta();
    if (order === "tag last") {
      release();
      await running;
    }
    if (order === "retry last") await retry();

    const { waiting } = attention.listBoardEntries();
    expect(waiting).toHaveLength(1);
    const { item, messages } = waiting[0];
    const tag = [alpha.id, "Alpha", order === "tag first" ? item.id : null];
    const newer = [beta.id, "Beta", item.id];
    expect(t.notifications.map(n => [n.replyMessage?.id, n.summary, n.attentionItemId]))
      .toEqual(order === "tag first" ? [tag, newer] : [newer, tag]);
    ai.mockResolvedValueOnce({ reply: "Checking now" });
    expect(await attention.draftReply(item.id)).toMatchObject({ targetMessageId: beta.id, requester: "Beta" });
    expect(item).toMatchObject({ messageId: beta.id, summary: "Beta" });
    expect.soft(messages.map(m => m.id)).toEqual([alpha.id, beta.id]);
    expect.soft(item).toMatchObject({
      priority: "urgent", firstMessageAt: alpha.sentAt, dueAt: new Date(Date.parse(alpha.sentAt) + 60 * 60_000).toISOString(),
    });
    expect.soft(events).toMatchObject([
      { kind: "created", itemId: item.id, inTransaction: false, runs: 1 },
      { kind: "updated", itemId: item.id, inTransaction: false, runs: 2 },
    ]);
    for (const minute of [59, 60, 359, 360, 361]) {
      vi.setSystemTime(Date.parse(alpha.sentAt) + minute * 60_000);
      await attention.tick();
    }
    expect(followups).toEqual([["followup", 60], ["followup", 360]]);
  });

  it("leaves the newer alert normal when the owner answered the older tag during backoff", async () => {
    const { t, attention, events, ai, flush, checkBeta, followups, retry } = taggedRequest();
    ai.mockRejectedValueOnce(new Error("offline"));
    await flush();
    await vi.advanceTimersByTimeAsync(1);
    t.convSvc.appendMessage({ conversationId: t.conv.id, role: "user", content: "Released." });
    const beta = await checkBeta();
    await retry();
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual([beta.id]);
    expect(events.map(e => e.kind)).toEqual(["created"]);
    expect(attention.listBoardEntries().waiting).toMatchObject([{
      item: { messageId: beta.id, priority: "normal", firstMessageAt: beta.sentAt, dueAt: null },
      messages: [{ id: beta.id }],
    }]);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    await attention.tick();
    expect(followups).toEqual([]);
  });

  it.each(["scheduled", "missing", "exhausted"])("keeps reminder progress when a late tag arrives with the next step %s", async state => {
    const { t, attention, alpha, ai, flush, checkBeta, followups } = taggedRequest();
    ai.mockRejectedValueOnce(new Error("offline"));
    await flush();
    const beta = await checkBeta(true);
    t.triageSvc.stop(); // The retry remains queued while the first reminder for Beta fires.
    const id = t.notifications[0].attentionItemId!;
    const at = (minute: number) => Date.parse(alpha.sentAt) + minute * 60_000;
    vi.setSystemTime(at(61));
    await attention.tick();
    const progress = attention.getItem(id)!;
    expect(progress).toMatchObject({ followupsSent: 1, dueAt: new Date(Date.parse(beta.sentAt) + 360 * 60_000).toISOString() });
    if (state !== "scheduled") {
      attention.snooze(id, new Date(at(120)).toISOString());
      expect(attention.unsnooze(id)).toMatchObject({ dueAt: null, snoozedUntil: null, followupsSent: 1 });
    }
    if (state === "exhausted") t.config.resolvedFollowupMinutes = [60];

    await flush();
    const dueAt = state === "scheduled" ? progress.dueAt : null;
    expect.soft(attention.getItem(id)).toMatchObject({
      messageId: beta.id, summary: "Beta", firstMessageAt: alpha.sentAt, followupsSent: 1, dueAt,
    });
    expect(t.notifications[1]).toMatchObject({ replyMessage: { id: alpha.id }, attentionItemId: null });
    await attention.tick();
    expect(followups).toEqual([["followup", 61]]);
    vi.setSystemTime(at(361));
    await attention.tick();
    expect.soft(followups.map(([, minute]) => minute)).toEqual(state === "scheduled" ? [61, 361] : [61]);
    expect(attention.getItem(id)).toMatchObject({
      dueAt: null, status: state === "scheduled" ? "done" : "open", followupsSent: state === "scheduled" ? 2 : 1,
    });
  });

  it.each([
    ["automatic wake", "first"], ["automatic wake", "last"],
    ["manual unsnooze", "first"], ["manual unsnooze", "last"],
  ])("keeps a cleared urgent schedule after %s when Alpha finishes %s", async (wake, order) => {
    const { t, attention, events, alpha, ai, flush, checkBeta, followups } = taggedRequest();
    if (order === "last") ai.mockRejectedValueOnce(new Error("offline"));
    await flush();
    const beta = await checkBeta(true);
    t.triageSvc.stop(); // Resume any queued retry only after the snooze ends.
    const id = t.notifications[0].attentionItemId!;
    const at = (minute: number) => Date.parse(alpha.sentAt) + minute * 60_000;
    vi.setSystemTime(at(61));
    await attention.tick();
    expect(followups).toEqual([["followup", 61]]);
    attention.snooze(id, new Date(at(180)).toISOString());
    if (wake === "manual unsnooze") {
      vi.setSystemTime(at(120));
      attention.unsnooze(id);
    } else {
      vi.setSystemTime(at(181));
      await attention.tick();
    }
    const expected = wake === "manual unsnooze" ? [["followup", 61]] : [["followup", 61], ["followup", 181]];
    const cleared = { status: "open", priority: "urgent", dueAt: null, snoozedUntil: null, followupsSent: 1 };
    expect(followups).toEqual(expected);
    expect(attention.getItem(id)).toMatchObject(cleared);

    events.length = 0;
    if (order === "last") await flush();
    expect(events).toMatchObject(order === "last" ? [{ kind: "updated", itemId: id, inTransaction: false, runs: 2 }] : []);
    expect(t.notifications.map(n => [n.replyMessage?.id, n.attentionItemId])).toEqual(order === "last"
      ? [[beta.id, id], [alpha.id, null]] : [[alpha.id, id], [beta.id, id]]);
    expect.soft(attention.getItem(id)).toMatchObject({
      ...cleared, firstMessageAt: alpha.sentAt, messageId: beta.id, summary: "Beta",
    });
    for (const minute of [361, 421, 721]) {
      vi.setSystemTime(at(minute));
      await attention.tick();
    }
    expect.soft(followups).toEqual(expected);
    expect(attention.getItem(id)).toMatchObject(cleared);
    ai.mockResolvedValueOnce({ reply: "Checking now" });
    expect(await attention.draftReply(id)).toMatchObject({ targetMessageId: beta.id, requester: "Beta" });
  });

  it("keeps an even earlier waiting start when a late tag upgrades a newer alert", async () => {
    const { t, attention, alpha, ai, flush, checkBeta, retry } = taggedRequest();
    const first = t.say("First?", "First", new Date(Date.parse(alpha.sentAt) - 1_000).toISOString());
    const id = attention.trackNotified({ conversation: t.conv, message: first, summary: "First", priority: "normal" })!;
    ai.mockRejectedValueOnce(new Error("offline"));
    await flush();
    const beta = await checkBeta();
    await retry();
    expect(attention.getItem(id)).toMatchObject({
      messageId: beta.id, summary: "Beta", priority: "urgent", firstMessageAt: first.sentAt,
    });
    expect(attention.getBoardEntry(id)?.messages.map(m => m.id)).toEqual([first.id, alpha.id, beta.id]);
  });

  it.each(["INSERT ON triage_runs", "DELETE ON triage_queue"])("preserves the snooze and publishes a late tag only after recovery from failed %s", async statement => {
    const { t, attention, events, alpha, ai, flush, checkBeta, followups, retry } = taggedRequest();
    ai.mockRejectedValueOnce(new Error("offline"));
    await flush();
    const beta = await checkBeta();
    const id = t.notifications[0].attentionItemId!;
    const until = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    const snoozed = attention.snooze(id, until);
    events.length = 0;
    database.sqlite.exec(`CREATE TEMP TRIGGER fail_tag BEFORE ${statement} BEGIN SELECT RAISE(ABORT, 'fail'); END`);
    await retry();
    expect(attention.getItem(id)).toEqual(snoozed);
    expect(events).toEqual([]);
    expect(t.notifications).toHaveLength(1);
    database.sqlite.exec("DROP TRIGGER fail_tag");
    await retry();
    expect(t.notifications[1]).toMatchObject({ replyMessage: { id: alpha.id }, attentionItemId: null });
    expect.soft(events).toMatchObject([{ kind: "updated", itemId: id, inTransaction: false, runs: 2 }]);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await attention.tick();
    expect(followups).toEqual([]);
    expect(attention.listBoardEntries()).toMatchObject({ waiting: [], snoozed: [{
      item: { id, messageId: beta.id, summary: "Beta", priority: "urgent", firstMessageAt: alpha.sentAt, snoozedUntil: until, dueAt: until },
    }] });
  });

  describe.each(["normal", "urgent"])("late tag with %s priority for Beta", priority => {
    const urgent = priority === "urgent";

    it.each(["before", "tied", "after"] as const)("keeps Beta unanswered (owner timestamp %s relative to Alpha)", async when => {
      const { t, attention, events, alpha, ai, flush, checkBeta, followups, retry } = taggedRequest(when === "after" ? undefined : when);
      ai.mockRejectedValueOnce(new Error("offline"));
      await flush();
      await vi.advanceTimersByTimeAsync(1_000);
      if (when === "after") t.convSvc.appendMessage({ conversationId: t.conv.id, role: "user", content: "Answered Alpha." });
      const beta = await checkBeta(urgent);
      const id = t.notifications[0].attentionItemId!;
      events.length = 0;
      await retry();

      const suppressed = when === "after";
      const reminders = urgent || !suppressed;
      const updated = when === "before" || (when === "tied" && !urgent);
      expect(t.notifications.map(n => [n.replyMessage?.id, n.attentionItemId]))
        .toEqual(suppressed ? [[beta.id, id]] : [[beta.id, id], [alpha.id, null]]);
      expect.soft(events).toMatchObject(updated ? [{ kind: "updated", itemId: id, inTransaction: false, runs: 2 }] : []);
      expect.soft(attention.getItem(id)).toMatchObject({
        messageId: beta.id, summary: "Beta", status: "open", priority: reminders ? "urgent" : "normal",
        firstMessageAt: when === "before" ? alpha.sentAt : beta.sentAt,
        dueAt: reminders ? new Date(Date.parse(urgent ? beta.sentAt : alpha.sentAt) + 60 * 60_000).toISOString() : null,
      });
      ai.mockResolvedValueOnce({ reply: "Checking now" });
      expect(await attention.draftReply(id)).toMatchObject({ targetMessageId: beta.id, requester: "Beta" });
      for (const minute of [61, 361]) {
        vi.setSystemTime(Date.parse(alpha.sentAt) + minute * 60_000);
        await attention.tick();
      }
      expect.soft(followups).toEqual(reminders ? [["followup", 61], ["followup", 361]] : []);
      expect(attention.getItem(id)?.status).toBe(reminders ? "done" : "open");
    });

    it.each([2, 4, 31])("compares Gamma at second %i with the snooze at 3, even after Alpha retries at 30", async second => {
      const { t, attention, events, alpha, decision, ai, flush, checkBeta } = taggedRequest();
      ai.mockRejectedValueOnce(new Error("offline"));
      await flush();
      const beta = await checkBeta(urgent);
      const id = t.notifications[0].attentionItemId!;
      const start = Date.parse(alpha.sentAt);
      const until = new Date(start + 3 * 60 * 60_000).toISOString();
      setTimeout(() => attention.snooze(id, until), 2_000); // Beta arrived at second 1.
      await vi.advanceTimersByTimeAsync((second - 1) * 1_000);
      const gamma = t.convSvc.appendMessage({
        conversationId: t.conv.id, role: "member", senderName: "Gamma", content: "Ready?", metadata: { mentionsMe: true },
      }).message;
      t.triageSvc.queue.enqueue(t.link.id, gamma.id);
      await vi.advanceTimersByTimeAsync((300 - second) * 1_000);
      expect.soft(attention.getItem(id)).toMatchObject({
        priority: "urgent", firstMessageAt: alpha.sentAt, messageId: beta.id, summary: "Beta",
        updatedAt: new Date(start + 3_000).toISOString(), snoozedUntil: until, dueAt: until, followupsSent: 0,
      });
      expect(events).toMatchObject([
        { kind: "created", inTransaction: false, runs: 1 },
        { kind: "snoozed", inTransaction: false, runs: 1 },
        { kind: "updated", inTransaction: false, runs: 2 },
      ]);
      ai.mockResolvedValueOnce({ ...decision, summary: "Gamma" });
      await flush();
      const hidden = second < 3;
      const { waiting, snoozed } = attention.listBoardEntries();
      expect.soft([waiting.length, snoozed.length]).toEqual(hidden ? [0, 1] : [1, 0]);
      expect(attention.getItem(id)).toMatchObject({
        messageId: gamma.id, summary: "Gamma", priority: "urgent", snoozedUntil: hidden ? until : null,
      });
      expect(events.at(-1)).toMatchObject({ kind: "updated", itemId: id, inTransaction: false, runs: 3 });
      ai.mockResolvedValueOnce({ reply: "Checking now" });
      expect(await attention.draftReply(id)).toMatchObject({ targetMessageId: gamma.id, requester: "Gamma" });
    });
  });

  describe.each(["short", "default"])("late tag with the %s reminder schedule", schedule => {
    it.each(["on time", "downtime", "normal upgrade"])("keeps the active deadlines and waiting history (%s)", async mode => {
      const { t, attention, alpha, decision, ai, flush } = taggedRequest();
      if (schedule === "short") t.config.resolvedFollowupMinutes = [1, 2];
      const start = Date.parse(alpha.sentAt);
      const iso = (second: number) => new Date(start + second * 1_000).toISOString();
      const tick = async (second: number) => {
        vi.setSystemTime(start + second * 1_000);
        await attention.tick();
      };
      const pings: number[] = [];
      attention.setNotifier(async n => { if (n.kind === "followup") pings.push((Date.now() - start) / 1_000); });

      // Alpha starts at second 1 and finishes at 80. Beta arrives at 65 and is evaluated at 66.
      let release!: () => void;
      ai.mockReturnValueOnce(new Promise(resolve => { release = () => resolve(decision); }));
      await vi.advanceTimersByTimeAsync(1_000);
      const pending = flush();
      await vi.advanceTimersByTimeAsync(64_000);
      const upgrade = mode === "normal upgrade";
      const beta = t.convSvc.appendMessage({
        conversationId: t.conv.id, role: "member", senderName: "Beta", content: "Logs?", metadata: { mentionsMe: !upgrade },
      }).message;
      t.triageSvc.queue.enqueue(t.link.id, beta.id);
      ai.mockResolvedValueOnce({ ...decision, summary: "Beta" });
      await vi.advanceTimersByTimeAsync(1_000);
      await flush();
      const id = t.notifications[0].attentionItemId!;
      const anchor = upgrade ? 0 : 65;
      const first = anchor + (schedule === "short" ? 60 : 3_600);
      const second = anchor + (schedule === "short" ? 120 : 21_600);
      expect(attention.getItem(id)).toMatchObject({
        firstMessageAt: beta.sentAt, notifiedAt: iso(66), dueAt: upgrade ? null : iso(first), followupsSent: 0,
      });
      await vi.advanceTimersByTimeAsync(14_000);
      release();
      await pending;
      expect(attention.getItem(id)).toMatchObject({
        priority: "urgent", firstMessageAt: alpha.sentAt, messageId: beta.id, summary: "Beta", dueAt: iso(first), followupsSent: 0,
      });
      expect(attention.getBoardEntry(id)?.messages.map(m => m.id)).toEqual([alpha.id, beta.id]);
      ai.mockResolvedValueOnce({ reply: "Checking now" });
      expect(await attention.draftReply(id)).toMatchObject({ targetMessageId: beta.id, requester: "Beta" });

      if (mode === "downtime") {
        await tick(second + 15);
        expect(pings).toEqual([second + 15]);
      } else {
        if (first > 80) await tick(first - 1);
        expect(pings).toEqual([]);
        const firstTick = Math.max(first, 80);
        await tick(firstTick);
        expect.soft(attention.getItem(id)).toMatchObject({ status: "open", followupsSent: 1, dueAt: iso(second) });
        await tick(second - 1);
        expect.soft(pings).toEqual([firstTick]);
        await tick(second);
        expect.soft(pings).toEqual([firstTick, second]);
      }
      expect(attention.getItem(id)).toMatchObject({ status: "done", followupsSent: 2, dueAt: null });
    });
  });

  it.each(["Beta", "Gamma"])("keeps the third deadline after a retry between pings when the draft targets %s", async target => {
    const { t, attention, alpha, decision, ai, flush, checkBeta } = taggedRequest();
    t.config.resolvedFollowupMinutes = [1, 2, 4];
    ai.mockRejectedValueOnce(new Error("offline"));
    await flush();
    t.triageSvc.stop(); // Resume Alpha only after Beta's first reminder.
    await vi.advanceTimersByTimeAsync(64_000);
    const beta = await checkBeta(true);
    const id = t.notifications[0].attentionItemId!;
    const start = Date.parse(alpha.sentAt);
    const at = (second: number) => vi.setSystemTime(start + second * 1_000);
    const pings: Array<[number, string | null]> = [];
    attention.setNotifier(async n => { pings.push([(Date.now() - start) / 1_000, n.senderName]); });
    at(125);
    await attention.tick();
    const progress = attention.getItem(id)!;
    expect(progress).toMatchObject({ followupsSent: 1, dueAt: new Date(start + 185_000).toISOString() });
    at(151);
    await flush();
    expect(attention.getItem(id)).toMatchObject({
      messageId: beta.id, firstMessageAt: alpha.sentAt, followupsSent: 1, dueAt: progress.dueAt,
    });
    if (target === "Gamma") {
      at(160);
      t.triageSvc.queue.enqueue(t.link.id, t.say("Posted?", "Gamma").id);
      ai.mockResolvedValueOnce({ ...decision, summary: "Gamma" });
      await flush();
    }
    at(185);
    await attention.tick();
    expect.soft(attention.getItem(id)).toMatchObject({ followupsSent: 2, dueAt: new Date(start + 305_000).toISOString() });
    for (const second of [240, 304, 305]) {
      at(second);
      await attention.tick();
    }
    expect(pings).toEqual([[125, "Beta"], [185, target], [305, target]]);
    expect(attention.getItem(id)).toMatchObject({ status: "done", followupsSent: 3, dueAt: null });
  });

  it.each([
    ["one window", [240]],
    ["quiet hours", [190, 250]],
    ["prior upgrade", [130, 170]],
    ["overnight retries", [22_090]],
  ] as const)("preserves follow-ups with %s", async (mode, expected) => {
    vi.useFakeTimers();
    const overnight = mode === "overnight retries";
    const oneWindow = mode === "one window";
    const upgrade = mode === "prior upgrade";
    const start = Date.parse(overnight ? "2026-03-15T02:22:00Z" : "2026-03-15T10:00:00Z");
    vi.setSystemTime(start);
    database = createDatabase(":memory:");
    const t = setup(database, { ...proposal, verdict: "notify_only", summary: "Check", proposals: [] });
    Object.assign(t.config, loadConfig({
      TORO_DB_PATH: ":memory:", TZ: "UTC", T3_URL: "off", CODEX_APP_SERVER_SOCKET: "off",
      ...(!overnight && {
        TRIAGE_WINDOW_MS: oneWindow ? "180000" : "1000",
        ATTENTION_FOLLOWUP_MINUTES: oneWindow ? "2,4" : upgrade ? "1,2" : "1,3",
        ATTENTION_QUIET_HOURS: oneWindow ? "10:01-10:04" : upgrade ? "off" : "10:01-10:03",
      }),
    }));
    const triage = t.makeTriage();
    const attention = new AttentionService(t.config, database, t.convSvc, t.aiMock, createLogger("silent"));
    triage.setAttentionTracker(attention);
    triage.setNotifier(async n => { t.notifications.push(n); });
    const pings: number[] = [];
    attention.setNotifier(async n => { if (n.kind === "followup") pings.push((Date.now() - start) / 1_000); });

    const ai = vi.mocked(t.aiMock.completeStructured);
    const respond = ai.getMockImplementation()!;
    const alphaCalls: number[] = [];
    ai.mockImplementation(async params => {
      const batch = params.userPrompt.split("NEW messages from this window to evaluate (").at(-1)!;
      if (batch.includes("Question Alpha")) {
        alphaCalls.push((Date.now() - start) / 1_000);
        if (overnight && alphaCalls.length <= 2) {
          await new Promise(resolve => setTimeout(resolve, 80_000));
          throw new Error("offline");
        }
        if (!oneWindow && !overnight) await new Promise(resolve => setTimeout(resolve, 79_000));
      }
      return respond(params);
    });
    const add = (senderName: string, mentionsMe = true) => {
      const message = t.convSvc.appendMessage({
        conversationId: t.conv.id, role: "member", senderName, content: "Question " + senderName, metadata: { mentionsMe },
      }).message;
      triage.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message, mentionsMe });
    };
    const at = (second: number) => vi.advanceTimersByTimeAsync(start + second * 1_000 - Date.now());
    try {
      triage.start();
      add("Alpha");
      attention.start();
      if (upgrade) {
        await at(50);
        add("Beta", false);
      }
      await at(overnight ? 305 : oneWindow ? 120 : 65);
      add(upgrade ? "Gamma" : "Beta");
      await at(overnight ? 22_500 : 400);
      expect(alphaCalls).toEqual(overnight ? [300, 410, 610] : oneWindow ? [180] : [1]);
      expect(t.notifications.map(n => n.replyMessage?.senderName))
        .toEqual(oneWindow ? ["Alpha"] : upgrade ? ["Beta", "Gamma", "Alpha"] : ["Beta", "Alpha"]);
      if (oneWindow) expect(triage.queue.listRuns()).toMatchObject([{ messageCount: 2 }]);
      expect(pings).toEqual(expected);
    } finally {
      attention.stop();
      triage.stop();
    }
  });

  it("adds a nullable follow-up start without changing existing alerts on upgrade or reopen", () => {
    const path = temporaryDbPath();
    const old = new Database(path);
    old.exec(`CREATE TABLE attention_items (
      id TEXT PRIMARY KEY, conversation_id TEXT, message_id TEXT, status TEXT, reason TEXT, priority TEXT,
      summary TEXT, first_message_at TEXT, due_at TEXT, snoozed_until TEXT, notified_at TEXT,
      ping_message_id INTEGER, followups_sent INTEGER, created_at TEXT, updated_at TEXT
    );
    INSERT INTO attention_items VALUES ('existing', 'chat', 'request', 'open', 'monitored', 'urgent', 'Waiting',
      '2026-03-15T10:00:00.000Z', '2026-03-15T16:00:00.000Z', NULL, '2026-03-15T10:01:00.000Z',
      42, 1, '2026-03-15T10:01:00.000Z', '2026-03-15T11:00:00.000Z')`);
    const before = old.prepare("SELECT * FROM attention_items").get() as Record<string, unknown>;
    old.close();
    createDatabase(path).close();
    database = createDatabase(path);
    expect(database.sqlite.prepare("SELECT * FROM attention_items").all()).toEqual([{ ...before, followup_started_at: null }]);
  });

  it.each(["urgent", "normal"])("keeps the original schedule through two late tags, quiet hours and restart (%s target)", async priority => {
    vi.useFakeTimers();
    const start = Date.parse("2026-03-15T10:00:00Z");
    vi.setSystemTime(start);
    const at = (second: number) => vi.advanceTimersByTimeAsync(start + second * 1_000 - Date.now());
    const iso = (second: number) => new Date(start + second * 1_000).toISOString();
    const path = temporaryDbPath();
    database = createDatabase(path);
    const decision = { ...proposal, verdict: "notify_only", summary: "Gamma", proposals: [] };
    const t = setup(database, decision);
    t.config.TZ = "UTC";
    t.config.resolvedQuietHours = { startMin: 601, endMin: 603 };
    t.config.resolvedFollowupMinutes = [1, 3];
    const { attention } = observeChanges(t);
    const ai = vi.mocked(t.aiMock.completeStructured);
    const evaluate = (senderName: string, mentionsMe = true) => {
      const { message } = t.convSvc.appendMessage({
        conversationId: t.conv.id, role: "member", senderName, content: "Question " + senderName, metadata: { mentionsMe },
      });
      t.triageSvc.queue.enqueue(t.link.id, message.id);
      return t.triageSvc.flushLink(t.link.id);
    };
    // Gamma finishes first. Beta extends the wait to second 25, then Alpha to second 0.
    ai.mockReturnValueOnce(new Promise(resolve => setTimeout(() => resolve({ ...decision, summary: "Alpha" }), 80_000)));
    const alpha = evaluate("Alpha");
    await at(25);
    ai.mockReturnValueOnce(new Promise(resolve => setTimeout(() => resolve({ ...decision, summary: "Beta" }), 50_000)));
    const beta = evaluate("Beta");
    await at(65);
    const urgent = priority === "urgent";
    await evaluate("Gamma", urgent);
    const id = t.notifications[0].attentionItemId!;
    const schedule = urgent ? 65 : 25;
    await at(75);
    await beta;
    expect.soft(attention.getItem(id)).toMatchObject({
      firstMessageAt: iso(25), followupStartedAt: urgent ? iso(65) : null, dueAt: iso(schedule + 60),
    });
    await at(80);
    await alpha;
    expect.soft(attention.getItem(id)).toMatchObject({
      firstMessageAt: iso(0), followupStartedAt: iso(schedule), dueAt: iso(schedule + 60),
    });
    await at(130);
    await attention.tick();
    expect(attention.getItem(id)?.dueAt).toBe(iso(190));
    t.triageSvc.stop();
    database.close();

    database = createDatabase(path);
    const resumed = new AttentionService(t.config, database, new ConversationService(database), t.aiMock, createLogger("silent"));
    const pings: number[] = [];
    resumed.setNotifier(async n => { if (n.kind === "followup") pings.push((Date.now() - start) / 1_000); });
    expect.soft(resumed.getItem(id)).toMatchObject({ followupStartedAt: iso(schedule), summary: "Gamma", dueAt: iso(190) });
    expect(resumed.getBoardEntry(id)?.messages.map(m => m.senderName)).toEqual(["Alpha", "Beta", "Gamma"]);
    ai.mockResolvedValueOnce({ reply: "Checking now" });
    expect(await resumed.draftReply(id)).toMatchObject({ targetMessageId: t.notifications[0].replyMessage?.id, requester: "Gamma" });
    await at(190);
    await resumed.tick();
    expect.soft(resumed.getItem(id)).toMatchObject({ status: "open", followupsSent: 1, dueAt: iso(schedule + 180) });
    await at(schedule + 180);
    await resumed.tick();
    expect(pings).toEqual([190, schedule + 180]);
    expect(resumed.getItem(id)).toMatchObject({ status: "done", followupsSent: 2, dueAt: null });
  });

  describe.each([true, false])("late Alpha result (tagged: %s)", tagged => {
    it.each([
      ["VIP promotion before merge", [22_090]],
      ["VIP promotion after merge", [130, 190]],
      ["new question after automatic wake", [130, 230, 250]],
      ["new question after manual unsnooze", [230, 250]],
    ] as const)("keeps Beta's reminder schedule through %s", async (mode, expected) => {
      vi.useFakeTimers();
      const overnight = mode === "VIP promotion before merge";
      const held = mode === "VIP promotion after merge";
      const vip = overnight || held;
      const start = Date.parse(overnight ? "2026-03-15T02:22:00Z" : "2026-03-15T10:00:00Z");
      vi.setSystemTime(start);
      const at = (second: number) => vi.advanceTimersByTimeAsync(start + second * 1_000 - Date.now());
      const iso = (second: number) => new Date(start + second * 1_000).toISOString();
      database = createDatabase(":memory:");
      const decision = { ...proposal, verdict: "notify_only", proposals: [] };
      const t = setup(database, decision);
      t.config.TZ = "UTC";
      if (vip) t.config.resolvedVipTelegram = ["Beta"];
      if (overnight) t.config.TRIAGE_WINDOW_MS = 300_000;
      else {
        t.config.resolvedQuietHours = null;
        t.config.resolvedFollowupMinutes = held ? [1, 2] : [1, 3];
        if (held) t.config.ATTENTION_BURST_MS = 40_000;
      }
      const triage = t.makeTriage();
      const attention = new AttentionService(t.config, database, t.convSvc, t.aiMock, createLogger("silent"));
      triage.setAttentionTracker(attention);
      const pings: number[] = [];
      attention.setNotifier(async n => { if (n.kind === "followup") pings.push((Date.now() - start) / 1_000); });
      const add = (senderName: string, mentionsMe = true) => {
        const { message } = t.convSvc.appendMessage({
          conversationId: t.conv.id, role: "member", senderName, content: "Question " + senderName, metadata: { mentionsMe },
        });
        triage.enqueueMessage({ conversation: t.conv, project: t.project, link: t.link, message, mentionsMe });
        attention.onIncoming({ platform: "telegram", conversation: t.conv, message, fromMe: false, monitored: true, mentionsMe });
      };
      // Alpha finishes at 80, or fails twice and retries at 151 (612 overnight).
      const ai = vi.mocked(t.aiMock.completeStructured);
      const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      if (held) ai.mockImplementationOnce(async () => { await wait(79_000); return decision; });
      else {
        const fail = async () => { if (overnight) await wait(81_000); throw new Error("offline"); };
        ai.mockImplementationOnce(fail).mockImplementationOnce(fail);
      }
      try {
        triage.start();
        add("Alpha", tagged);
        attention.start();
        const beta = overnight ? 305 : 65;
        await at(beta);
        add("Beta");
        await at(overnight ? 608 : 68);
        const { item } = attention.listBoardEntries().waiting[0];
        expect(item).toMatchObject({ reason: "monitored", firstMessageAt: iso(beta), priority: "urgent" });
        if (vip) {
          await at(overnight ? 611 : 81);
          expect(attention.getItem(item.id)).toMatchObject({
            reason: overnight ? "vip" : "monitored", firstMessageAt: iso(held && tagged ? 0 : beta), dueAt: item.dueAt,
          });
          await at(overnight ? 613 : 111);
        } else {
          attention.snooze(item.id, iso(128));
          if (mode === "new question after manual unsnooze") {
            await at(127);
            attention.unsnooze(item.id);
          }
          await at(152);
          expect(attention.getItem(item.id)).toMatchObject({ dueAt: null, snoozedUntil: null });
          await at(161);
          add("Gamma");
          await at(163);
        }
        expect(attention.listBoardEntries().waiting).toMatchObject([{
          senderName: vip ? "Beta" : "Gamma", reason: vip ? "vip" : "monitored",
          item: { id: item.id, firstMessageAt: iso(tagged ? 0 : beta), dueAt: vip ? item.dueAt : iso(221) },
        }]);
        await at(overnight ? 22_500 : 400);
        expect(pings).toEqual(expected);
        expect(attention.getItem(item.id)).toMatchObject({
          status: "done", dueAt: null, followupsSent: 2, followupStartedAt: tagged ? iso(beta) : null,
        });
      } finally {
        attention.stop();
        triage.stop();
      }
    });
  });

  it.each(["failure", "expiry"])("re-evaluates 1 and 60 messages separately after simultaneous %s", async mode => {
    vi.useFakeTimers();
    const path = temporaryDbPath();
    database = createDatabase(path);
    const t = setup(database);
    const peer = createDatabase(path);
    onTestFinished(() => peer.close());
    const other = setup(peer);
    const first = Promise.withResolvers<never>();
    const second = Promise.withResolvers<never>();
    vi.mocked(t.aiMock.completeStructured).mockReturnValueOnce(first.promise);
    vi.mocked(other.aiMock.completeStructured).mockReturnValueOnce(second.promise);
    const old = t.say("Question Alpha", "Alpha");
    t.triageSvc.queue.enqueue(t.link.id, old.id);
    const a = t.triageSvc.flushLink(t.link.id);
    for (let i = 1; i <= 60; i++) {
      const message = other.say(`Beta ${i}`, "Beta", new Date(Date.now() + i).toISOString());
      other.triageSvc.queue.enqueue(t.link.id, message.id);
    }
    const b = other.triageSvc.flushLink(t.link.id);
    expect(t.aiMock.completeStructured).toHaveBeenCalledOnce();
    expect(other.aiMock.completeStructured).toHaveBeenCalledOnce();
    if (mode === "expiry") {
      t.triageSvc.stop();
      other.triageSvc.stop();
    }
    first.reject(new Error("offline"));
    second.reject(new Error("offline"));
    expect(await Promise.all([a, b])).toEqual([null, null]);
    t.triageSvc.stop();
    other.triageSvc.stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    t.triageSvc.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(t.triageSvc.queue.listRuns().map(r => r.messageCount).sort((a, b) => a - b)).toEqual([1, 60]);
    const windows = t.calls.map(c => c.userPrompt.split("NEW messages from this window to evaluate (")[1]);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toContain("Question Alpha");
    expect(windows[0]).not.toContain("Beta");
    expect(windows[1]).not.toContain("Question Alpha");
    expect(windows[1].match(/Beta \d+/g)).toEqual(Array.from({ length: 60 }, (_, i) => `Beta ${i + 1}`));
    expect(windows.join("")).not.toContain("omitted");
    expect(t.notifications.map(n => n.messageCount)).toEqual([1, 60]);
    expect(t.triageSvc.queue.pendingWindows()).toEqual([]);
    t.triageSvc.stop();
  });

  it("still caps a single oversized window at the latest 60 messages", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    for (let i = 0; i <= 60; i++) {
      const message = t.say(`Line ${i}`, "Alpha", new Date(Date.now() + i).toISOString());
      t.triageSvc.queue.enqueue(t.link.id, message.id);
    }
    expect(await t.triageSvc.flushLink(t.link.id)).toMatchObject({ messageCount: 61 });
    const window = t.calls[0].userPrompt.split("NEW messages from this window to evaluate (")[1];
    expect(window).toContain("61, oldest 1 omitted");
    expect(window).not.toContain("Line 0");
    expect(window).toContain("Line 60");
  });

  it("keeps distinct attempt counts when two failed windows become due together", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    const service = t.triageSvc;
    const ai = vi.mocked(t.aiMock.completeStructured).mockRejectedValue(new Error("offline"));
    service.queue.enqueue(t.link.id, t.say("old").id);
    await service.flushAll();
    const first = nextDelay(service, t.link.id);
    await vi.advanceTimersByTimeAsync(first);
    const second = nextDelay(service, t.link.id);
    await vi.advanceTimersByTimeAsync(second - first);
    const fresh = t.say("fresh");
    service.queue.enqueue(t.link.id, fresh.id);
    await service.flushAll();
    // Both rows are eligible at the same instant, on attempts 3 and 2 respectively.
    await vi.advanceTimersByTimeAsync(first + 1);
    expect(ai).toHaveBeenCalledTimes(5);
    expect(service.queue.listRuns()).toMatchObject([{ messageCount: 1, verdict: "error" }]);
    expect(database.sqlite.prepare("SELECT message_id, attempts FROM triage_queue").all())
      .toEqual([{ message_id: fresh.id, attempts: 2 }]);
    ai.mockResolvedValueOnce(proposal);
    await vi.advanceTimersByTimeAsync(nextDelay(service, t.link.id));
    expect(t.notifications.map(n => n.replyMessage?.id)).toEqual([undefined, fresh.id]);
  });

  it("fences an expired lease even before recovery and does not count a crash as a failed evaluation", () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database);
    const queue = t.triageSvc.queue;
    queue.enqueue(t.link.id, t.say("still waiting").id);
    const claim = queue.claim(t.link.id)!;
    const batch = database.sqlite.prepare("SELECT batch_id FROM triage_queue").pluck();
    const id = batch.get();
    expect(id).toBeTruthy();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(queue.renew(claim)).toBe(false);
    const apply = vi.fn(() => ({ verdict: "ignore" as const }));
    expect(queue.finish(claim, apply)).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    queue.retry(claim, 60_000);
    queue.releaseExpired();
    const recovered = queue.claim(t.link.id)!;
    expect(recovered).toMatchObject({ attempt: 1, messages: claim.messages });
    expect(recovered.leaseId).not.toBe(claim.leaseId);
    expect(batch.get()).toBe(id);
    queue.retry(recovered, 1_000);
    vi.setSystemTime(Date.now() + 1_000);
    const retried = queue.claim(t.link.id)!;
    expect(retried).toMatchObject({ attempt: 2, messages: claim.messages });
    expect(retried.leaseId).not.toBe(recovered.leaseId);
    expect(batch.get()).toBe(id);
  });

  it.each(["INSERT ON triage_runs", "DELETE ON triage_queue"])("rolls back the run, proposals and queue changes on a failed %s", async statement => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database, proposal);
    const { attention, events } = observeChanges(t);
    t.triageSvc.queue.enqueue(t.link.id, t.say("release?").id);
    database.sqlite.exec(`CREATE TEMP TRIGGER fail_record BEFORE ${statement}
      BEGIN SELECT RAISE(ABORT, 'record failed'); END`);
    expect(await t.triageSvc.flushAll()).toEqual([]);
    expect(t.notifications).toEqual([]);
    expect(t.approvalSvc.listPendingActions()).toEqual([]);
    expect(t.triageSvc.queue.listRuns()).toEqual([]);
    expect(t.triageSvc.queue.pendingWindow(t.link.id)?.count).toBe(1);
    expect(attention.listBoardEntries().waiting).toEqual([]);
    expect(events).toEqual([]);
    database.sqlite.exec("DROP TRIGGER fail_record");
    await vi.advanceTimersByTimeAsync(nextDelay(t.triageSvc, t.link.id));
    expect(t.approvalSvc.listPendingActions()).toHaveLength(1);
    expect(t.notifications).toHaveLength(1);
    expect(t.triageSvc.queue.pendingWindows()).toEqual([]);
    expect(events).toMatchObject([
      { kind: "created", itemId: attention.listBoardEntries().waiting[0].item.id, inTransaction: false, pending: 1, runs: 1 },
      { kind: "approval", inTransaction: false, pending: 1, runs: 1 },
    ]);
  });

  it("publishes an updated alert and its approvals only after committing the decision", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database, proposal);
    const { attention, events } = observeChanges(t);
    const id = attention.trackNotified({ conversation: t.conv, message: t.say("old"), summary: "original" })!;
    expect(events.map(e => e.kind)).toEqual(["created"]);
    events.length = 0;
    await vi.advanceTimersByTimeAsync(1);
    const later = t.say("release?");
    t.triageSvc.queue.enqueue(t.link.id, later.id);
    await t.triageSvc.flushAll();
    expect(attention.getItem(id)).toMatchObject({ messageId: later.id, summary: proposal.summary });
    expect(events).toMatchObject([
      { kind: "updated", itemId: id, inTransaction: false, pending: 1, runs: 1 },
      { kind: "approval", inTransaction: false, pending: 1, runs: 1 },
    ]);
  });

  it("discards rolled-back alert updates and approval events even when the third attempt records an error", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database, proposal);
    const { attention, events } = observeChanges(t);
    const original = t.say("original");
    const id = attention.trackNotified({ conversation: t.conv, message: original, summary: "untouched" })!;
    events.length = 0;
    await vi.advanceTimersByTimeAsync(1);
    t.triageSvc.queue.enqueue(t.link.id, t.say("release?").id);
    database.sqlite.exec(`CREATE TEMP TRIGGER fail_decision BEFORE INSERT ON triage_runs
      WHEN NEW.verdict != 'error' BEGIN SELECT RAISE(ABORT, 'record failed'); END`);
    await t.triageSvc.flushAll();
    await vi.advanceTimersByTimeAsync(nextDelay(t.triageSvc, t.link.id));
    await vi.advanceTimersByTimeAsync(nextDelay(t.triageSvc, t.link.id));
    expect(t.triageSvc.queue.listRuns()).toMatchObject([{ verdict: "error", reason: "record failed" }]);
    expect(attention.getItem(id)).toMatchObject({ messageId: original.id, summary: "untouched" });
    expect(t.approvalSvc.listPendingActions()).toEqual([]);
    expect(events).toEqual([]);
    expect(t.notifications).toMatchObject([{ verdict: "error", actions: [], replyMessage: null, attentionItemId: null }]);
  });

  it("keeps ordinary attention and approval observers synchronous", () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const { attention, events } = observeChanges(t);
    const input = { conversation: t.conv, message: t.say("release?"), summary: "release" };
    attention.trackNotified(input);
    expect(events.map(e => e.kind)).toEqual(["created"]);
    attention.trackNotified({ ...input, summary: "Friday" });
    expect(events.map(e => e.kind)).toEqual(["created", "updated"]);
    t.approvalSvc.createActionBatch([{ actionType: "save_memory", payload: { title: "Friday" }, previewText: "Friday" }]);
    expect(events.map(e => e.kind)).toEqual(["created", "updated", "approval"]);
  });

  it("commits before delivery and never repeats proposals or a possibly sent notification", async () => {
    vi.useFakeTimers();
    database = createDatabase(":memory:");
    const t = setup(database, proposal);
    const atDelivery: string[] = [];
    t.triageSvc.setNotifier(async n => {
      t.notifications.push(n);
      atDelivery.push(...t.triageSvc.queue.listRuns().map(r => r.verdict));
      throw new Error("possibly sent");
    });
    t.triageSvc.queue.enqueue(t.link.id, t.say("release?").id);
    expect(await t.triageSvc.flushAll()).toMatchObject([{ verdict: "propose_actions" }]);
    expect(atDelivery).toEqual(["propose_actions"]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await t.triageSvc.flushAll()).toEqual([]);
    expect(t.aiMock.completeStructured).toHaveBeenCalledOnce();
    expect(t.approvalSvc.listPendingActions()).toHaveLength(1);
    expect(t.notifications).toHaveLength(1);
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
    const registry = new ToolRegistry(withOperations({
      conversationService: t.convSvc,
      memoryService: t.memSvc,
      emailService: new EmailService(database, approvalSvc, createLogger("silent")),
      codexService: t.codexSvc,
      approvalService: approvalSvc,
      linkService: linkSvc,
      triageService: t.triageSvc,
    }));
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
