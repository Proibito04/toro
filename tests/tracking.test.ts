import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { whatsAppMediaDirectory } from "../src/services/whatsapp-media.js";
import type { WAMessage } from "@whiskeysockets/baileys";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { attentionItems } from "../src/db/schema.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { EmailService } from "../src/services/email.service.js";
import { LinkService } from "../src/services/link.service.js";
import { AttentionService } from "../src/services/attention.service.js";
import { ChatContextService, type ContextNotification } from "../src/services/chat-context.service.js";
import { DEFAULT_IMPORTANCE_RULES, ImportanceRulesStore } from "../src/services/importance-rules.js";
import { RetentionService } from "../src/services/retention.service.js";
import { TriageService } from "../src/services/triage.service.js";
import { TriageQueueStore } from "../src/services/triage-queue.js";
import { WhatsAppService } from "../src/services/whatsapp.service.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

const START = Date.parse("2026-12-16T10:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function setup(database: ToroDatabase) {
  const config = loadConfig({
    TORO_DB_PATH: ":memory:",
    ATTENTION_VIP_WHATSAPP: "",
    ATTENTION_FOLLOWUP_MINUTES: "60,360",
    CONTEXT_IDLE_MS: String(20 * MIN),
    CONTEXT_MIN_INTERVAL_MS: String(HOUR),
    RETENTION_DAYS: "90",
  });
  const logger = createLogger("silent");
  const convSvc = new ConversationService(database);
  const memSvc = new MemoryService(database);
  const approvalSvc = new ApprovalService(database);
  const codexSvc = new CodexService(database, convSvc, config, logger);
  const rules = new ImportanceRulesStore(database);
  let clock = START;
  const now = () => clock;

  const calls: StructuredCompletionParams[] = [];
  let reply: (p: StructuredCompletionParams) => unknown = (p) => ({
    chats: [...p.userPrompt.matchAll(/=== (C\d+):/g)].map((m) => ({
      chat: m[1],
      context: `contesto ${m[1]}`,
      alerts: [],
      reminders: [],
    })),
  });
  const ai: AiProvider = {
    name: "mock",
    healthCheck: async () => ({ ok: true, details: "ok" }),
    completeStructured: vi.fn(async (p: StructuredCompletionParams) => {
      calls.push(p);
      return reply(p);
    }) as unknown as AiProvider["completeStructured"],
  };

  const attention = new AttentionService(config, database, convSvc, ai, logger, now);
  // Registers the create_reminder approval handler
  const triage = new TriageService(
    config,
    ai,
    convSvc,
    memSvc,
    codexSvc,
    approvalSvc,
    logger,
    new TriageQueueStore(database, config.TRIAGE_WINDOW_MS)
  );
  const context = new ChatContextService(config, database, convSvc, ai, approvalSvc, rules, logger, attention, now);
  const notes: ContextNotification[] = [];
  context.setNotifier(async (n) => {
    notes.push(n);
  });

  const chat = (source: "whatsapp" | "telegram_user", chatType: string, title: string, externalId = title) =>
    convSvc.getOrCreateConversation({ source, externalId, chatType: chatType as "dm", title });
  const say = (
    conv: ReturnType<typeof chat>,
    content: string,
    atMs: number,
    sender = "Marco",
    role: "member" | "user" = "member"
  ) =>
    convSvc.appendMessage({
      conversationId: conv.id,
      role,
      senderName: role === "user" ? "Me" : sender,
      content,
      sentAt: new Date(START + atMs).toISOString(),
    }).message;

  return {
    config,
    convSvc,
    memSvc,
    approvalSvc,
    codexSvc,
    rules,
    ai,
    calls,
    attention,
    triage,
    context,
    notes,
    chat,
    say,
    setClock: (ms: number) => {
      clock = START + ms;
    },
    setReply: (fn: (p: StructuredCompletionParams) => unknown) => {
      reply = fn;
    },
    now,
  };
}

describe("Blacklist", () => {
  let database: ToroDatabase;
  afterEach(() => database?.close());

  it("keeps downloads if disabling a project link rolls back the exclusion", ({ onTestFinished }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "toro-exclusion-"));
    onTestFinished(() => fs.rmSync(root, { force: true, recursive: true }));
    database = createDatabase(path.join(root, "fixture.db"));
    const t = setup(database);
    const group = t.chat("whatsapp", "group", "Team");
    const project = t.codexSvc.registerProject({ slug: "demo", rootPath: root });
    t.convSvc.linkConversationToProject({ projectId: project.id, conversationId: group.id });
    const dir = whatsAppMediaDirectory(database.sqlite.name);
    fs.mkdirSync(dir, { recursive: true });
    const savedPath = path.join(dir, "attachment.txt");
    fs.writeFileSync(savedPath, "test");
    t.convSvc.appendMessage({ conversationId: group.id, role: "member", content: "file",
      metadata: { media: { type: "documentMessage", mediaKey: "test", savedPath } } });
    database.sqlite.exec(`
      CREATE TRIGGER reject_unlink BEFORE UPDATE ON project_links
      BEGIN SELECT RAISE(ABORT, 'link failed'); END;
    `);
    expect(() => t.convSvc.excludeChat(group.id)).toThrow(expect.objectContaining({ cause: expect.objectContaining({ message: "link failed" }) }));
    expect(t.convSvc.getMessages(group.id)).toHaveLength(1);
    expect(fs.readFileSync(savedPath, "utf8")).toBe("test");
    database.sqlite.exec("DROP TRIGGER reject_unlink");
    t.convSvc.excludeChat(group.id);
    expect(fs.existsSync(savedPath)).toBe(false);
  });

  it("forgets a blacklisted chat, stops storing it, and can track it again", () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const group = t.chat("whatsapp", "group", "GAMES CLUB", "120000000000000001@g.us");
    t.say(group, "gg", 0);
    t.convSvc.getOrCreateConversation({ source: "whatsapp", externalId: group.externalId });
    const project = t.codexSvc.registerProject({ slug: "toro", rootPath: os.tmpdir() });
    t.convSvc.linkConversationToProject({ projectId: project.id, conversationId: group.id, autoTriage: true });
    t.attention.onIncoming({
      platform: "whatsapp",
      conversation: group,
      message: t.say(group, "@Edo ci sei?", 1000),
      fromMe: false,
      mentionsMe: true,
      monitored: false,
    });
    expect(database.db.select().from(attentionItems).all()).toMatchObject([
      { conversationId: group.id, status: "pending" },
    ]);

    const res = t.convSvc.excludeChat(group.id);
    expect(res).toMatchObject({ alreadyExcluded: false, deletedMessages: 2, monitoringStopped: ["toro"] });
    expect(t.convSvc.getMessages(group.id)).toHaveLength(0);
    expect(database.db.select().from(attentionItems).all()).toHaveLength(0);
    expect(t.convSvc.listProjectLinks()[0].link.autoTriage).toBe(false);
    expect(t.convSvc.excludeChat(group.id).alreadyExcluded).toBe(true);

    const triage = new TriageService(
      t.config,
      t.ai,
      t.convSvc,
      t.memSvc,
      t.codexSvc,
      t.approvalSvc,
      createLogger("silent"),
      new TriageQueueStore(database, t.config.TRIAGE_WINDOW_MS)
    );
    const wa = new WhatsAppService(t.config, t.convSvc, triage, createLogger("silent"), t.attention);
    const msg = (id: string) =>
      ({
        key: { remoteJid: group.externalId, participant: "39333@s.whatsapp.net", id, fromMe: false },
        pushName: "Marco",
        messageTimestamp: Math.floor(START / 1000),
        message: { conversation: "nuovo messaggio" },
      }) as WAMessage;
    expect(wa.ingestMessage(msg("w1"), true)).toBe(false);
    expect(t.convSvc.getMessages(group.id)).toHaveLength(0);

    t.convSvc.includeChat(res.exclusion.id);
    expect(t.convSvc.isExcluded("whatsapp", group.externalId)).toBe(false);
    expect(wa.ingestMessage(msg("w2"), true)).toBe(true);
    triage.stop();
  });
});

describe("90-day retention", () => {
  let database: ToroDatabase;
  afterEach(() => database?.close());

  it("deletes old messages and empty old chats, keeps links, the blacklist and recent data", () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const old = t.chat("telegram_user", "dm", "Vecchio amico");
    const mixed = t.chat("whatsapp", "group", "Viaggio");
    const linked = t.chat("telegram_user", "group", "Demo Lab");
    const ignored = t.chat("telegram_user", "channel", "Spam");
    const project = t.codexSvc.registerProject({ slug: "tirocinio", rootPath: os.tmpdir() });
    t.convSvc.linkConversationToProject({ projectId: project.id, conversationId: linked.id });
    const exclusion = t.convSvc.excludeChat(ignored.id).exclusion;

    t.say(old, "ciao", -100 * DAY);
    t.say(mixed, "vecchio", -95 * DAY);
    t.say(mixed, "nuovo", -1 * DAY);
    t.say(linked, "vecchio", -120 * DAY);
    database.sqlite
      .prepare(`UPDATE conversations SET summary = 'x', summary_until = ?, updated_at = ?`)
      .run(new Date(START - 120 * DAY).toISOString(), new Date(START - 100 * DAY).toISOString());

    const result = new RetentionService(t.config, database, createLogger("silent"), t.now).run();
    expect(result.messages).toBe(3);
    expect(t.convSvc.getConversationById(old.id)).toBeNull(); // empty and old: gone
    expect(t.convSvc.getConversationById(ignored.id)).toBeNull();
    expect(t.convSvc.isExcluded("telegram_user", ignored.externalId)).toBe(true); // blacklist survives
    expect(t.convSvc.listExclusions()[0].id).toBe(exclusion.id);
    expect(t.convSvc.getMessages(mixed.id).map((m) => m.content)).toEqual(["nuovo"]);
    expect(t.convSvc.getConversationById(mixed.id)?.summary).toBe("x");
    const lab = t.convSvc.getConversationById(linked.id);
    expect(lab).not.toBeNull(); // linked to a project: kept
    expect(lab?.summary).toBeNull(); // but its context went with its messages
  });
});

describe("Chat context for every tracked chat", () => {
  let database: ToroDatabase;
  afterEach(() => database?.close());

  it("drops delayed context and findings after a chat is ignored or manually edited", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const first = t.chat("whatsapp", "dm", "First");
    const other = t.chat("telegram_user", "dm", "Second");
    t.say(first, "old", -30 * MIN);
    t.say(other, "also old", -31 * MIN);
    t.setReply(async () => {
      t.convSvc.excludeChat(first.id);
      await t.context.updateChatContext(other.id, { context: "edited" });
      return { chats: ["C1", "C2"].map(chat => ({ chat, context: "stale", alerts: [],
        reminders: [{ title: "stale", notes: "", due_at: new Date(START + HOUR).toISOString() }] })) };
    });
    expect(await t.context.sweep()).toBe(0);
    expect(t.calls).toHaveLength(1);
    expect(t.context.getContext(first.id)?.context).toBeNull();
    expect(t.context.listContexts().map(c => [c.context, c.newMessages])).toEqual([["edited", 0]]);
    expect(t.notes).toEqual([]);
    expect(t.approvalSvc.listPendingActions()).toEqual([]);
  });

  it("updates quiet or busy chats together in one AI call, then only with what is new", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const trip = t.chat("whatsapp", "group", "Viaggio");
    const luca = t.chat("telegram_user", "dm", "Luca");
    const busy = t.chat("telegram_user", "supergroup", "Dev Chat");
    const live = t.chat("telegram_user", "group", "Calcetto");
    const ignored = t.chat("whatsapp", "group", "Meme");
    t.convSvc.excludeChat(ignored.id);

    t.say(trip, "partiamo il 3 gennaio", -40 * MIN);
    t.say(luca, "ci sentiamo", -30 * MIN);
    for (let i = 0; i < 20; i++) t.say(busy, `msg ${i}`, -i * 1000);
    t.say(live, "chi viene stasera", -2 * MIN); // still active: waits

    expect(await t.context.sweep()).toBe(3);
    expect(t.calls).toHaveLength(1);
    const prompt = t.calls[0].userPrompt;
    expect(prompt).toContain('"Viaggio"');
    expect(prompt).toContain('"Luca"');
    expect(prompt).toContain('"Dev Chat"');
    expect(prompt).not.toContain("Calcetto");
    expect(prompt).not.toContain("Meme");
    expect(t.calls[0].systemPrompt).toContain(DEFAULT_IMPORTANCE_RULES.split("\n")[1]);
    expect(t.convSvc.getConversationById(trip.id)?.summary).toMatch(/^contesto C\d$/);

    // Nothing new: no call. New message before the 1h interval: still waits.
    expect(await t.context.sweep()).toBe(0);
    t.say(trip, "ho preso i biglietti", 1 * MIN);
    t.setClock(30 * MIN);
    await t.context.sweep();
    expect(t.calls.filter((c) => c.userPrompt.includes("Viaggio"))).toHaveLength(1);

    t.setClock(2 * HOUR);
    await t.context.sweep();
    const second = t.calls[t.calls.length - 1].userPrompt;
    expect(second).toContain("Context so far: contesto");
    expect(second).toContain("ho preso i biglietti");
    expect(second).not.toContain("partiamo il 3 gennaio");
  });

  it("keeps updating and notifying the other chats when one notification fails", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const first = t.chat("whatsapp", "dm", "First");
    const second = t.chat("telegram_user", "dm", "Second");
    t.say(first, "one", -30 * MIN);
    t.say(second, "two", -31 * MIN);
    t.setReply(() => ({
      chats: ["C1", "C2"].map(chat => ({
        chat, context: `Summary ${chat}`, reminders: [],
        alerts: [{ message_number: 1, needs_reply: false, text: "News" }],
      })),
    }));
    t.context.setNotifier(async notification => {
      t.notes.push(notification);
      if (notification.conversation.id === first.id) throw new Error("Telegram unavailable");
    });

    expect(await t.context.sweep()).toBe(2);
    expect(t.calls).toHaveLength(1);
    expect(t.notes.map(n => n.conversation.id)).toEqual([first.id, second.id]);
    expect(t.context.getContext(first.id)).toMatchObject({ context: "Summary C1", newMessages: 0 });
    expect(t.context.getContext(second.id)).toMatchObject({ context: "Summary C2", newMessages: 0 });
    t.setClock(2 * HOUR);
    expect(await t.context.sweep()).toBe(0);
    expect(t.notes).toHaveLength(2);
  });

  it("alerts by the rule, proposes future reminders and arms the 1h follow-up", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    t.rules.set("Avvisami se qualcuno parla di esami.");
    const uni = t.chat("whatsapp", "group", "Università");
    t.say(uni, "ieri festa", -20 * HOUR);
    t.say(uni, "l'esame di Edoardo è spostato a venerdì, puoi confermare?", -25 * MIN, "Giulia");
    t.say(uni, "ok io ci sono", -24 * MIN, "Me", "user");
    t.setReply(() => ({
      chats: [
        {
          chat: "C1",
          context: "Gruppo dell'università: esame spostato a venerdì.",
          alerts: [
            { message_number: 1, needs_reply: false, text: "festa (vecchio)" },
            { message_number: 2, needs_reply: true, text: "Esame spostato a venerdì: conferma" },
            { message_number: 3, needs_reply: false, text: "mio messaggio" },
            { message_number: 9, needs_reply: false, text: "inesistente" },
          ],
          reminders: [
            { title: "Esame", due_at: "2026-12-18T09:00:00Z", notes: "dal gruppo Università" },
            { title: "Passato", due_at: "2026-12-01T09:00:00Z", notes: "" },
          ],
        },
      ],
    }));

    await t.context.sweep();
    expect(t.calls[0].systemPrompt).toContain("Avvisami se qualcuno parla di esami.");
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0].alerts.map((a) => a.text)).toEqual(["Esame spostato a venerdì: conferma"]);
    expect(t.notes[0].actions.map((a) => a.actionType)).toEqual(["create_reminder"]);

    // Approving the proposal creates the reminder
    await t.approvalSvc.approveGroup(t.notes[0].groupId!);
    expect(t.memSvc.reminders.list({}).map((r) => r.title)).toContain("Esame");

    // The alert that needs an answer gets the 1h reminder
    expect(t.notes[0].attentionItemId).toBeTruthy();
    expect(t.attention.getItem(t.notes[0].attentionItemId!)).toMatchObject({ reason: "context", status: "open" });
  });

  it("does not ask for an answer he gave while the AI was reading, nor repeat old reminders on a rebuild", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const luca = t.chat("whatsapp", "dm", "Luca");
    t.say(luca, "mi confermi la cena?", -25 * MIN, "Luca");
    const finding = (message_number: number, title: string) => ({ title, notes: "", message_number,
      due_at: new Date(START + 48 * HOUR).toISOString() });
    t.setReply(() => {
      t.say(luca, "confermo!", 0, "Me", "user");
      return { chats: [{ chat: "C1", context: "Cena", reminders: [finding(1, "Cena")], alerts: [
        { message_number: 1, needs_reply: true, text: "Conferma la cena" },
      ] }] };
    });
    await t.context.sweep();
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toMatchObject({ alerts: [], attentionItemId: null });
    expect(t.notes[0].actions).toHaveLength(1);
    expect(database.db.select().from(attentionItems).all()).toEqual([]);

    // A rebuild reads the covered messages again: only the new one can bring a reminder
    t.say(luca, "e domenica pranzo da me", 5 * MIN, "Luca");
    t.setClock(10 * MIN);
    t.setReply(() => ({ chats: [{ chat: "C1", context: "Cena e pranzo", alerts: [],
      reminders: [finding(1, "Cena"), finding(3, "Pranzo")] }] }));
    await t.context.refreshChat(luca.id, { force: true });
    expect(t.calls.at(-1)?.userPrompt).toContain("mi confermi la cena?");
    expect(t.notes.at(-1)?.actions.map((a) => JSON.parse(a.payloadJson).title)).toEqual(["Pranzo"]);
  });

  it("monitored chats only get their context here, and a failed call backs off", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const lab = t.chat("telegram_user", "group", "Demo Lab");
    const project = t.codexSvc.registerProject({ slug: "tirocinio", rootPath: os.tmpdir() });
    t.convSvc.linkConversationToProject({ projectId: project.id, conversationId: lab.id, autoTriage: true });
    t.say(lab, "@Edoardo puoi?", -30 * MIN, "Barbara");
    t.setReply(() => ({
      chats: [{ chat: "C1", context: "Lab", alerts: [{ message_number: 1, needs_reply: true, text: "x" }], reminders: [] }],
    }));
    await t.context.sweep();
    expect(t.calls[0].userPrompt).toContain("[monitored: context only]");
    expect(t.notes).toHaveLength(0);
    expect(t.convSvc.getConversationById(lab.id)?.summary).toBe("Lab");

    const other = t.chat("telegram_user", "dm", "Luca");
    t.say(other, "ciao", -30 * MIN);
    vi.mocked(t.ai.completeStructured).mockRejectedValueOnce(new Error("codex timeout"));
    expect(await t.context.sweep()).toBe(0);
    const callsAfterFailure = t.calls.length;
    await t.context.sweep(); // within the interval: no retry storm
    expect(t.calls.length).toBe(callsAfterFailure);
    t.setClock(2 * HOUR);
    expect(await t.context.sweep()).toBe(1);
  });
});

describe("Tools: blacklist, contexts, importance rule", () => {
  let database: ToroDatabase;
  afterEach(() => database?.close());

  it("lets the brain ignore and re-track chats, read contexts and change the rule", async ({ onTestFinished }) => {
    database = createDatabase(":memory:");
    const t = setup(database);
    // list_chat_contexts checks the last 24 hours against Date.now().
    const clock = vi.spyOn(Date, "now").mockImplementation(t.now);
    onTestFinished(() => clock.mockRestore());
    const registry = new ToolRegistry(withOperations({
      conversationService: t.convSvc,
      memoryService: t.memSvc,
      emailService: new EmailService(database, t.approvalSvc, createLogger("silent")),
      codexService: t.codexSvc,
      approvalService: t.approvalSvc,
      linkService: new LinkService(database, t.convSvc, t.codexSvc),
      importanceRules: t.rules,
      chatContextService: t.context,
    }));
    const ctx: ToolExecutionContext = { source: "brain", createdPendingActions: [], spawnedCodexTasks: [] };
    const r6 = t.chat("whatsapp", "group", "GAMES CLUB");
    t.chat("telegram_user", "group", "Calcetto Martedì");
    t.chat("telegram_user", "group", "Calcetto Giovedì");
    t.say(r6, "gg", -HOUR);

    const ignored = await registry.invoke("set_chat_tracking", { tracked: false, chat_query: "games club" }, ctx);
    expect(ignored).toMatchObject({ ok: true, data: { status: "ignored", chat: "GAMES CLUB", deleted_messages: 1 } });

    const choice = await registry.invoke("set_chat_tracking", { tracked: false, chat_query: "calcetto" }, ctx);
    expect(choice).toMatchObject({ ok: true, data: { status: "needs_choice" } });

    const list = await registry.invoke("list_ignored_chats", {}, ctx);
    expect((list as { data: unknown[] }).data).toHaveLength(1);
    const back = await registry.invoke("set_chat_tracking", { tracked: true, chat_query: "games" }, ctx);
    expect(back).toMatchObject({ ok: true, data: { status: "tracked_again" } });

    const luca = t.chat("telegram_user", "dm", "Luca");
    t.say(luca, "domani alle 18?", -2 * MIN);
    // get_chat_context auto-refreshes by default when new messages exist
    const fresh = await registry.invoke("get_chat_context", { chat_query: "Luca" }, ctx);
    expect(fresh).toMatchObject({
      ok: true,
      data: { status: "found", externalId: luca.externalId, platform: "Telegram", context: "contesto C1", newMessages: 0 },
    });
    const recent = await registry.invoke("list_chat_contexts", {}, ctx);
    expect((recent as { data: Array<{ title: string }> }).data.map((c) => c.title)).toEqual(["Luca"]);

    // update_chat_context supports direct context updates (replace & append) and AI force refresh
    const manual = await registry.invoke(
      "update_chat_context",
      { chat_query: "Luca", context: "Appuntamento confermato per domani alle 18." },
      ctx
    );
    expect(manual).toMatchObject({
      ok: true,
      data: { status: "updated", updateMode: "replace", context: "Appuntamento confermato per domani alle 18." },
    });
    const appended = await registry.invoke(
      "update_chat_context",
      { conversation_id: luca.id, context: "Portare il laptop.", mode: "append" },
      ctx
    );
    expect(appended).toMatchObject({
      ok: true,
      data: {
        status: "updated",
        updateMode: "append",
        context: "Appuntamento confermato per domani alle 18.\nPortare il laptop.",
      },
    });
    const callsBeforeForce = t.calls.length;
    const forced = await registry.invoke(
      "update_chat_context",
      { conversation_id: luca.id, force: true, instructions: "evidenzia orario" },
      ctx
    );
    expect(forced).toMatchObject({
      ok: true,
      data: { status: "updated", updateMode: "ai_refresh", context: "contesto C1" },
    });
    expect(t.calls.length).toBe(callsBeforeForce + 1);
    expect(t.calls[t.calls.length - 1].userPrompt).toContain("evidenzia orario");

    await registry.invoke("set_importance_rules", { rules: "Solo esami e Alex." }, ctx);
    expect(await registry.invoke("get_importance_rules", {}, ctx)).toMatchObject({
      ok: true,
      data: { rules: "Solo esami e Alex.", custom: true },
    });
    await registry.invoke("set_importance_rules", { reset: true }, ctx);
    expect(t.rules.get()).toBe(DEFAULT_IMPORTANCE_RULES);
  });
});
