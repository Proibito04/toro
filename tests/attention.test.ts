import { afterEach, describe, expect, it, vi } from "vitest";
import { inArray } from "drizzle-orm";
import os from "node:os";
import { Writable } from "node:stream";
import type { WAMessage } from "@whiskeysockets/baileys";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { attentionItems } from "../src/db/schema.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import {
  AttentionService,
  type AttentionNotification,
} from "../src/services/attention.service.js";
import { TriageService, type TriageNotification } from "../src/services/triage.service.js";
import { TriageQueueStore } from "../src/services/triage-queue.js";
import { WhatsAppService } from "../src/services/whatsapp.service.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";

const START = Date.parse("2026-12-16T10:00:00.000Z");
const MIN = 60_000;
const BURST = MIN;

function setup(database: ToroDatabase, overrides: Record<string, string> = {}) {
  const config = loadConfig({
    TORO_DB_PATH: ":memory:",
    ATTENTION_VIP_WHATSAPP: "Sam,Alex Taylor",
    ATTENTION_BURST_MS: String(BURST),
    ATTENTION_FOLLOWUP_MINUTES: "60,360",
    TRIAGE_WINDOW_MS: String(5 * MIN),
    ...overrides,
  });
  const logLines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(String(chunk));
      cb();
    },
  });
  const logger = createLogger("info", sink);
  const convSvc = new ConversationService(database);

  let clock = START;
  const calls: StructuredCompletionParams[] = [];
  let decision: Record<string, unknown> = { needs_reply: true, kind: "question", summary: "Ti chiede se domani ci sei" };
  const aiMock: AiProvider = {
    name: "mock",
    healthCheck: async () => ({ ok: true, details: "ok" }),
    completeStructured: vi.fn(async (params: StructuredCompletionParams) => {
      calls.push(params);
      return decision;
    }) as unknown as AiProvider["completeStructured"],
  };

  const attention = new AttentionService(config, database, convSvc, aiMock, logger, () => clock);
  const notes: AttentionNotification[] = [];
  attention.setNotifier(async (n) => {
    notes.push(n);
  });

  const chat = (source: "whatsapp" | "telegram_user", chatType: string, title: string, externalId = title) =>
    convSvc.getOrCreateConversation({ source, externalId, chatType: chatType as "dm", title });

  /** A live message arriving now; `fromMe` = Edoardo writing. */
  const receive = (
    conversation: ReturnType<typeof chat>,
    content: string,
    opts: { sender?: string; fromMe?: boolean; mentionsMe?: boolean; monitored?: boolean } = {}
  ) => {
    const message = convSvc.appendMessage({
      conversationId: conversation.id,
      role: opts.fromMe ? "user" : "member",
      senderName: opts.fromMe ? "Me" : (opts.sender ?? conversation.title),
      content,
      sentAt: new Date(clock).toISOString(),
    }).message;
    attention.onIncoming({
      platform: conversation.source === "whatsapp" ? "whatsapp" : "telegram",
      conversation,
      message,
      fromMe: Boolean(opts.fromMe),
      mentionsMe: Boolean(opts.mentionsMe),
      monitored: Boolean(opts.monitored),
    });
    return message;
  };

  /** Moves the clock to START + ms and runs the sweep. */
  const at = async (ms: number) => {
    clock = START + ms;
    await attention.tick();
  };

  return {
    config,
    convSvc,
    attention,
    // Pending timers are not visible on the board yet. Check them as well as open alerts.
    activeItems: () => database.db.select().from(attentionItems)
      .where(inArray(attentionItems.status, ["pending", "open"])).all(),
    aiMock,
    calls,
    notes,
    logLines,
    chat,
    receive,
    at,
    setDecision: (d: Record<string, unknown>) => {
      decision = d;
    },
    setClock: (ms: number) => {
      clock = START + ms;
    },
  };
}

describe("Important-only notifications (attention)", () => {
  let database: ToroDatabase;

  afterEach(() => {
    vi.useRealTimers();
    database?.close();
  });

  it("VIP on WhatsApp: one ping per burst without asking the AI, then reminders at 1h and 6h", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const alex = t.chat("whatsapp", "dm", "Alex Taylor", "10000000000001@lid");

    t.receive(alex, "ehi");
    t.setClock(10_000);
    t.receive(alex, "ci sei stasera?");
    expect(t.logLines.join("")).toContain("[timer] started: Alex Taylor wrote to you (WhatsApp private chat)");

    await t.at(30_000);
    expect(t.notes).toHaveLength(0); // still collecting

    await t.at(BURST);
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toMatchObject({ kind: "new", reason: "vip", platform: "WhatsApp" });
    expect(t.notes[0].messages.map((m) => m.content)).toEqual(["ehi", "ci sei stasera?"]);
    expect(t.aiMock.completeStructured).not.toHaveBeenCalled();
    expect(t.logLines.join("")).toContain('[timer] started: 1h reminder for \\"Alex Taylor\\"');

    await t.at(59 * MIN);
    expect(t.notes).toHaveLength(1);
    await t.at(60 * MIN);
    expect(t.notes).toHaveLength(2);
    expect(t.notes[1]).toMatchObject({ kind: "followup", reason: "vip" });
    expect(t.notes[1].waitingMs).toBe(60 * MIN);

    await t.at(6 * 60 * MIN);
    expect(t.notes).toHaveLength(3);
    expect(t.notes[2].waitingMs).toBe(6 * 60 * MIN);

    await t.at(48 * 60 * MIN);
    expect(t.notes).toHaveLength(3); // only two reminders
    expect(t.activeItems()).toHaveLength(0);
  });

  it("answering cancels the reminders (also when the reply was not seen live)", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const alex = t.chat("whatsapp", "dm", "Alex Taylor");
    t.receive(alex, "mi chiami?");
    await t.at(BURST);
    expect(t.notes).toHaveLength(1);

    t.setClock(20 * MIN);
    t.receive(alex, "ti chiamo dopo", { fromMe: true });
    expect(t.logLines.join("")).toContain('[timer] cancelled: you replied in \\"Alex Taylor\\"');
    await t.at(60 * MIN);
    expect(t.notes).toHaveLength(1);

    // A reply stored without going through onIncoming (e.g. sent via Toro) is found in the DB.
    const sam = t.chat("whatsapp", "dm", "Sam Bianchi");
    t.setClock(2 * 60 * MIN);
    t.receive(sam, "allora?");
    await t.at(2 * 60 * MIN + BURST);
    expect(t.notes).toHaveLength(2);
    t.convSvc.appendMessage({
      conversationId: sam.id,
      role: "user",
      content: "arrivo",
      sentAt: new Date(START + 2 * 60 * MIN + 5 * MIN).toISOString(),
    });
    await t.at(3 * 60 * MIN);
    expect(t.notes).toHaveLength(2);
    expect(t.activeItems()).toHaveLength(0);
  });

  it("does not reopen an alert answered while the classifier is working", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const chat = t.chat("telegram_user", "dm", "Luca");
    t.receive(chat, "riesci alle 18?");
    vi.mocked(t.aiMock.completeStructured).mockImplementationOnce(async () => {
      t.receive(chat, "ok", { fromMe: true });
      return { needs_reply: true, kind: "meeting", summary: "Ci sei?" } as never;
    });
    await t.at(BURST);
    expect(t.aiMock.completeStructured).toHaveBeenCalledOnce();
    expect(t.activeItems()).toEqual([]);
    expect(t.notes).toEqual([]);
  });

  it("private messages: only questions, requests and meeting proposals, as the AI confirms", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const luca = t.chat("telegram_user", "dm", "Luca");

    t.receive(luca, "ahaha bella");
    expect(t.activeItems()).toHaveLength(0); // no timer for chatter

    t.receive(luca, "domani ci vediamo per il progetto");
    t.setDecision({ needs_reply: false, kind: "none", summary: "" });
    await t.at(BURST);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].userPrompt).toContain("ci vediamo per il progetto");
    expect(t.calls[0].userPrompt).toContain("ahaha bella"); // earlier message as context
    expect(t.notes).toHaveLength(0);
    expect(t.logLines.join("")).toContain("nothing in \\\"Luca\\\" needs your answer");

    t.setDecision({ needs_reply: true, kind: "meeting", summary: "Ti propone di vedervi alle 18" });
    t.setClock(10 * MIN);
    t.receive(luca, "riesci alle 18?");
    await t.at(10 * MIN + BURST);
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toMatchObject({ reason: "question", summary: "Ti propone di vedervi alle 18" });

    // VIP names only apply to WhatsApp
    const samTg = t.chat("telegram_user", "dm", "Sam");
    t.receive(samTg, "ok");
    expect(t.activeItems().filter((i) => i.conversationId === samTg.id)).toHaveLength(0);
  });

  it("groups: only tags/replies to me count, and monitored chats are left to Smart Triage", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const trip = t.chat("whatsapp", "group", "Viaggio");
    const lab = t.chat("telegram_user", "group", "Demo Lab");

    t.receive(trip, "chi prenota il volo?", { sender: "Marco" });
    expect(t.activeItems()).toHaveLength(0);

    t.receive(lab, "@Edoardo puoi provare?", { sender: "Barbara", mentionsMe: true, monitored: true });
    expect(t.activeItems()).toHaveLength(0);

    t.receive(trip, "@Edoardo prenoti tu?", { sender: "Marco", mentionsMe: true });
    await t.at(BURST);
    expect(t.calls[0].userPrompt).toContain("tags Edoardo or replies to him");
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toMatchObject({ reason: "mention", senderName: "Marco" });

    // A VIP who tags me in a group still pings without the AI
    const callsBefore = t.calls.length;
    t.setClock(5 * MIN);
    t.receive(trip, "@Edoardo rispondi", { sender: "Alex Taylor", mentionsMe: true });
    await t.at(5 * MIN + BURST);
    expect(t.calls.length).toBe(callsBefore);
    expect(t.notes[1]).toMatchObject({ reason: "vip", kind: "new" });
  });

  it("after downtime sends only the latest overdue reminder, and the button stops them", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const alex = t.chat("whatsapp", "dm", "Alex Taylor");
    t.receive(alex, "hai visto?");
    await t.at(BURST);

    await t.at(7 * 60 * MIN); // the Pi was off from 0:01 to 7:00
    expect(t.notes).toHaveLength(2);
    expect(t.notes[1].waitingMs).toBe(7 * 60 * MIN);
    expect(t.activeItems()).toHaveLength(0);

    t.setClock(8 * 60 * MIN);
    t.receive(alex, "??");
    await t.at(8 * 60 * MIN + BURST);
    expect(t.notes).toHaveLength(3);
    expect(t.attention.dismiss(t.notes[2].itemId)).toBe(true);
    await t.at(10 * 60 * MIN);
    expect(t.notes).toHaveLength(3);
  });

  it("a failed AI check still notifies a tag instead of losing it", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    vi.mocked(t.aiMock.completeStructured).mockRejectedValueOnce(new Error("codex timeout"));
    const trip = t.chat("whatsapp", "group", "Viaggio");
    t.receive(trip, "@Edoardo ci sei?", { sender: "Marco", mentionsMe: true });
    await t.at(BURST);
    expect(t.notes).toHaveLength(1);
  });

  it("reads a question that arrives while the AI judges the messages before it", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const chat = t.chat("telegram_user", "dm", "Luca");
    t.receive(chat, "domani ci vediamo tutti da Marco");
    vi.mocked(t.aiMock.completeStructured).mockImplementationOnce(async () => {
      t.setClock(BURST + 20_000);
      t.receive(chat, "ah, riesci a portare il proiettore?");
      return { needs_reply: false, kind: "none", summary: "" } as never;
    });
    await t.at(BURST);
    expect(t.notes).toEqual([]);

    // It starts its own window, as if it had come right after the check
    await t.at(BURST + 20_000 + BURST);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].userPrompt.split("NEW messages")[1]).toContain("proiettore");
    expect(t.calls[0].userPrompt.split("NEW messages")[1]).not.toContain("da Marco");
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0].messages.map((m) => m.content)).toEqual(["ah, riesci a portare il proiettore?"]);

    // Chatter during a check does not start one
    vi.mocked(t.aiMock.completeStructured).mockImplementationOnce(async () => {
      t.receive(other, "ahaha");
      return { needs_reply: false, kind: "none", summary: "" } as never;
    });
    const other = t.chat("telegram_user", "dm", "Marta");
    t.receive(other, "ci vediamo domani");
    await t.at(10 * MIN);
    expect(t.activeItems().filter((i) => i.conversationId === other.id)).toEqual([]);
  });

  it("keeps an alert on the board for 72 hours after it was snoozed or asked again", async () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const HOUR = 60 * MIN;
    const ask = async (title: string, ms: number) => {
      const chat = t.chat("telegram_user", "dm", title);
      t.setClock(ms);
      t.receive(chat, "riesci a mandarmi il file?");
      await t.at(ms + BURST);
      return chat;
    };
    const open = () => t.activeItems().map((i) => i.conversationId);

    const snoozed = await ask("Luca", 0);
    const again = await ask("Marta", 0);
    const untouched = await ask("Paolo", 0);
    const item = t.attention.listBoardEntries().waiting.find((e) => e.item.conversationId === snoozed.id)!.item;
    t.attention.snooze(item.id, new Date(START + 100 * HOUR).toISOString());
    await ask("Marta", 70 * HOUR);

    await t.at(73 * HOUR);
    expect(open()).toEqual(expect.arrayContaining([snoozed.id, again.id]));
    expect(open()).not.toContain(untouched.id);

    await t.at(100 * HOUR);
    await t.at(100 * HOUR + MIN);
    expect(t.attention.getItem(item.id)).toMatchObject({ status: "open", snoozedUntil: null });
    await t.at(173 * HOUR);
    expect(open()).toEqual([]);
  });
});

describe("Smart Triage + attention", () => {
  let database: ToroDatabase;

  afterEach(() => {
    vi.useRealTimers();
    database?.close();
  });

  function triageSetup(decision: Record<string, unknown>) {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    database = createDatabase(":memory:");
    const t = setup(database);
    const logger = createLogger("silent");
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const codexSvc = new CodexService(database, t.convSvc, t.config, logger);
    const aiMock: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async () => decision) as unknown as AiProvider["completeStructured"],
    };
    const triage = new TriageService(
      t.config,
      aiMock,
      t.convSvc,
      memSvc,
      codexSvc,
      approvalSvc,
      createLogger("info", new Writable({ write: (c, _e, cb) => (t.logLines.push(String(c)), cb()) })),
      new TriageQueueStore(database, t.config.TRIAGE_WINDOW_MS)
    );
    triage.setAttentionTracker(t.attention);
    const sent: TriageNotification[] = [];
    triage.setNotifier(async (n) => {
      sent.push(n);
    });
    const project = codexSvc.registerProject({ slug: "tirocinio", rootPath: os.tmpdir() });
    const lab = t.chat("telegram_user", "group", "Demo Lab");
    const link = t.convSvc.linkConversationToProject({
      projectId: project.id,
      conversationId: lab.id,
      autoTriage: true,
    });
    /** WhatsApp stores Edoardo's own messages without queueing them */
    const reply = (content: string) => t.convSvc.appendMessage({
      conversationId: lab.id, role: "user", senderName: "Me", content, sentAt: new Date().toISOString(),
    });
    const say = (content: string, sender: string, mentionsMe = false) => {
      const message = t.convSvc.appendMessage({
        conversationId: lab.id,
        role: "member",
        senderName: sender,
        content,
        sentAt: new Date().toISOString(),
        ...(mentionsMe ? { metadata: { mentionsMe: true } } : {}),
      }).message;
      triage.enqueueMessage({ conversation: lab, project, link, message, mentionsMe });
      return message;
    };
    return { t, triage, sent, say, reply, link, aiMock };
  }

  it("useful but not for me: recorded as silent, nothing sent", async () => {
    const { triage, sent, say, link } = triageSetup({
      verdict: "notify_only",
      reason: "Release date",
      summary: "Rilascio venerdì",
      proposals: [],
      needs_reply: false,
      reply_message_number: 0,
    });
    say("rilasciamo venerdì", "Barbara");
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(sent).toHaveLength(0);
    expect(triage.queue.listRuns({ linkId: link.id })[0]).toMatchObject({ verdict: "silent", summary: "Rilascio venerdì" });
    triage.stop();
  });

  it("a tag brings the check forward, notifies the message to answer and arms the 1h reminder", async () => {
    const { t, triage, sent, say, aiMock } = triageSetup({
      verdict: "notify_only",
      reason: "Direct request",
      summary: "Barbara ti chiede di provare le verifiche",
      proposals: [],
      needs_reply: true,
      reply_message_number: 2,
    });
    say("ragazzi aggiornamenti?", "Luca");
    expect(t.logLines.join("")).toContain("(first new message)");
    vi.advanceTimersByTime(10_000);
    const asked = say("@Edoardo puoi provare quelle verifiche?", "Barbara", true);
    expect(t.logLines.join("")).toContain("you were tagged, check moved earlier");

    await vi.advanceTimersByTimeAsync(BURST);
    expect(aiMock.completeStructured).toHaveBeenCalledTimes(1);
    const prompt = vi.mocked(aiMock.completeStructured).mock.calls[0][0].userPrompt;
    expect(prompt).toContain("#2 ");
    expect(prompt).toContain("Barbara [tags Edoardo]");
    expect(sent).toHaveLength(1);
    expect(sent[0].replyMessage?.id).toBe(asked.id);
    expect(sent[0].attentionItemId).toBeTruthy();

    // Reminder counts from the message, through the attention sweep
    await t.at(10_000 + 60 * MIN);
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]).toMatchObject({ kind: "followup", reason: "monitored", senderName: "Barbara" });
    triage.stop();
  });

  it("shows the AI what Edoardo wrote in the window, and stays silent if he answers while it reads", async () => {
    const decision = {
      verdict: "propose_actions",
      reason: "Direct request",
      summary: "Barbara ti chiede di provare le verifiche",
      proposals: [{ type: "create_goal", title: "Provare le verifiche", details: "", priority: "medium", category: "", due_at: "", session_id: "", use_worktree: false }],
      needs_reply: true,
      reply_message_number: 3,
    };
    const { t, triage, sent, say, reply, link, aiMock } = triageSetup(decision);
    say("puoi provare le verifiche?", "Barbara");
    vi.advanceTimersByTime(10_000);
    reply("sì, ci guardo dopo pranzo");
    vi.advanceTimersByTime(10_000);
    const last = say("grazie! e il deploy lo fai tu?", "Barbara");
    await vi.advanceTimersByTimeAsync(5 * MIN);
    const prompt = vi.mocked(aiMock.completeStructured).mock.calls[0][0].userPrompt.split("NEW messages")[1];
    expect(prompt).toMatch(/#1 .*puoi provare[^]*#2 .*Edoardo \(me\): sì, ci guardo[^]*#3 .*il deploy/);
    expect(sent).toHaveLength(1);
    expect(sent[0].replyMessage?.id).toBe(last.id);

    vi.mocked(aiMock.completeStructured).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(20_000);
      reply("fatto");
      return { ...decision, reply_message_number: 1 } as never;
    });
    say("e i test?", "Barbara");
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(aiMock.completeStructured).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
    expect(triage.queue.listRuns({ linkId: link.id }).map((r) => r.verdict).sort()).toEqual(["propose_actions", "silent"]);
    expect(t.activeItems().filter((i) => i.firstMessageAt > last.sentAt)).toEqual([]);
    triage.stop();
  });
});

describe("WhatsApp mention detection", () => {
  let database: ToroDatabase;
  afterEach(() => database?.close());

  it("flags @mentions and replies to my messages in groups, and my own messages as answers", () => {
    database = createDatabase(":memory:");
    const t = setup(database);
    const logger = createLogger("silent");
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const codexSvc = new CodexService(database, t.convSvc, t.config, logger);
    const triage = new TriageService(
      t.config,
      t.aiMock,
      t.convSvc,
      memSvc,
      codexSvc,
      approvalSvc,
      logger,
      new TriageQueueStore(database, t.config.TRIAGE_WINDOW_MS)
    );
    const onIncoming = vi.spyOn(t.attention, "onIncoming");
    const wa = new WhatsAppService(t.config, t.convSvc, triage, logger, t.attention);
    wa.setSelfJids(["393330000000:12@s.whatsapp.net", "111222333:12@lid"]);

    const group = "120363000999@g.us";
    const base = (id: string, message: WAMessage["message"], fromMe = false) =>
      ({
        key: { remoteJid: group, participant: "393331111111@s.whatsapp.net", id, fromMe },
        pushName: "Marco",
        messageTimestamp: Math.floor(START / 1000),
        message,
      }) as WAMessage;

    wa.ingestMessage(
      base("m1", { extendedTextMessage: { text: "@Edo ci sei?", contextInfo: { mentionedJid: ["111222333@lid"] } } }),
      true
    );
    wa.ingestMessage(
      base("m2", {
        extendedTextMessage: {
          text: "esatto",
          contextInfo: { participant: "393330000000@s.whatsapp.net", quotedMessage: { conversation: "x" } },
        },
      }),
      true
    );
    wa.ingestMessage(base("m3", { conversation: "ciao a tutti" }), true);
    wa.ingestMessage(base("m4", { conversation: "eccomi" }, true), false);

    const calls = onIncoming.mock.calls.map((c) => c[0]);
    expect(calls.map((c) => [c.message.content, c.mentionsMe, c.fromMe])).toEqual([
      ["@Edo ci sei?", true, false],
      ["esatto", true, false],
      ["ciao a tutti", false, false],
      ["eccomi", false, true],
    ]);
    expect(JSON.parse(calls[0].message.metadataJson ?? "{}")).toEqual({ mentionsMe: true });
  });
});
