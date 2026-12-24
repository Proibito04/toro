import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context, InlineKeyboard } from "grammy";
import type { WAMessage } from "@whiskeysockets/baileys";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { attentionItems } from "../src/db/schema.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import {
  AttentionService,
  buildChatDeepLink,
  type AttentionDigestNotification,
  type AttentionNotification,
} from "../src/services/attention.service.js";
import { ImportanceRulesStore } from "../src/services/importance-rules.js";
import { ChatContextService } from "../src/services/chat-context.service.js";
import { extractTelegramMessageContent } from "../src/services/telegram-user.service.js";
import { WhatsAppService, extractWhatsAppMessageText } from "../src/services/whatsapp.service.js";
import { TriageService } from "../src/services/triage.service.js";
import { TriageQueueStore } from "../src/services/triage-queue.js";
import { CodexService } from "../src/services/codex.service.js";
import { AlertsBoardController, type AlertsBoardPort } from "../src/bot/alerts-board.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";

const logger = createLogger("silent");
const MIN = 60_000;
const HOUR = 60 * MIN;
/** 2026-12-16 11:00 Europe/Rome (10:00 UTC) — well outside quiet hours */
const DAYTIME = Date.parse("2026-12-16T10:00:00.000Z");

interface MockMsg {
  id: number;
  html: string;
  keyboard?: InlineKeyboard;
  deleted?: boolean;
}

function buttonLabels(kb?: InlineKeyboard): string[] {
  if (!kb) return [];
  return kb.inline_keyboard.flat().map((b) => b.text);
}

function buttonUrls(kb?: InlineKeyboard): string[] {
  if (!kb) return [];
  return kb.inline_keyboard
    .flat()
    .map((b) => ("url" in b ? b.url : null))
    .filter((u): u is string => Boolean(u));
}

function createHarness(
  database: ToroDatabase,
  overrides: Record<string, string> = {},
  startMs = DAYTIME
) {
  let clock = startMs;
  const now = () => clock;
  const config = loadConfig({
    TORO_DB_PATH: ":memory:",
    TZ: "Europe/Rome",
    ATTENTION_VIP_WHATSAPP: "Alex",
    ATTENTION_VIP_TELEGRAM: "@elena_vip,Carlo Rossi",
    ATTENTION_BURST_MS: String(MIN),
    ATTENTION_FOLLOWUP_MINUTES: "60,360",
    ATTENTION_QUIET_HOURS: "22:30-08:30",
    ATTENTION_DIGEST_HOURS: "13:00,19:00",
    ...overrides,
  });

  const convSvc = new ConversationService(database);
  const memSvc = new MemoryService(database);
  const approvalSvc = new ApprovalService(database);
  const sentTelegram: Array<{ externalChatId: string; text: string; replyToMsgId?: string }> = [];
  const sentWhatsApp: Array<{ jid: string; text: string }> = [];
  approvalSvc.registerHandler("send_telegram_message", async (payload) => {
    sentTelegram.push({
      externalChatId: String(payload.externalChatId ?? ""),
      text: String(payload.text ?? ""),
      replyToMsgId: typeof payload.replyToMsgId === "string" ? payload.replyToMsgId : undefined,
    });
    return { sent: true };
  });
  approvalSvc.registerHandler("send_whatsapp_message", async (payload) => {
    sentWhatsApp.push({
      jid: String(payload.jid ?? ""),
      text: String(payload.text ?? ""),
    });
    return { sent: true };
  });

  let classifyResult: Record<string, unknown> = {
    needs_reply: true,
    kind: "question",
    summary: "Chiede se ci sei stasera",
  };
  let draftResult = "Ciao! Sì ci sono, ti aggiorno a breve.";
  const aiCalls: StructuredCompletionParams[] = [];
  const aiMock: AiProvider = {
    name: "mock",
    healthCheck: async () => ({ ok: true, details: "ok" }),
    completeStructured: vi.fn(async (p: StructuredCompletionParams) => {
      aiCalls.push(p);
      if (p.schemaName === "attention_reply_draft") {
        return { reply: draftResult };
      }
      return classifyResult;
    }) as unknown as AiProvider["completeStructured"],
  };

  const attention = new AttentionService(config, database, convSvc, aiMock, logger, now);

  // Mock Telegram port
  let nextMsgId = 100;
  let pinnedId: number | null = null;
  let digestId: number | null = null;
  const messages = new Map<number, MockMsg>();
  const prompts: Array<{ id: number; prompt: string }> = [];

  const port: AlertsBoardPort = {
    ownerChatId: () => "42",
    sendToAlerts: async (html, keyboard) => {
      const id = ++nextMsgId;
      messages.set(id, { id, html, keyboard });
      return { messageId: id, threadId: 77 };
    },
    sendHtml: async (_chatId, html, keyboard) => {
      const id = ++nextMsgId;
      messages.set(id, { id, html, keyboard });
      return id;
    },
    editHtml: async (_chatId, messageId, html, keyboard) => {
      const existing = messages.get(messageId);
      if (!existing || existing.deleted) return false;
      existing.html = html;
      existing.keyboard = keyboard;
      return true;
    },
    deleteMessage: async (_chatId, messageId) => {
      const existing = messages.get(messageId);
      if (existing) existing.deleted = true;
    },
    pin: async () => true,
    getPinnedBoardId: () => pinnedId,
    setPinnedBoardId: (_chatId, id) => {
      pinnedId = id;
    },
    getDigestMessageId: () => digestId,
    setDigestMessageId: (_chatId, id) => {
      digestId = id;
    },
    askText: async (_chatId, _threadId, prompt) => {
      const id = ++nextMsgId;
      messages.set(id, { id, html: prompt });
      prompts.push({ id, prompt });
      return id;
    },
  };

  const board = new AlertsBoardController({
    database,
    attentionService: attention,
    conversationService: convSvc,
    reminderService: memSvc.reminders,
    approvalService: approvalSvc,
    logger,
    port,
    now: () => new Date(clock),
  });

  const notifications: AttentionNotification[] = [];
  const digests: AttentionDigestNotification[] = [];
  attention.setNotifier(async (n) => {
    notifications.push(n);
    await board.handleNotification(n);
  });
  attention.setDigestNotifier(async (d) => {
    digests.push(d);
    await board.sendDigest(d);
  });

  const tap = async (messageId: number, data: string, threadId = 77) => {
    const toasts: string[] = [];
    const ctx = {
      chat: { id: 42 },
      from: { id: 42 },
      callbackQuery: { data, message: { message_id: messageId } },
      answerCallbackQuery: vi.fn(async (arg?: { text?: string }) => {
        if (arg?.text) toasts.push(arg.text);
      }),
    } as unknown as Context;
    await board.handleCallback(ctx, threadId);
    return toasts;
  };

  const chat = (
    source: "whatsapp" | "telegram_user",
    chatType: "dm" | "group" | "supergroup",
    title: string,
    externalId: string,
    username?: string
  ) =>
    convSvc.getOrCreateConversation({
      source,
      externalId,
      chatType,
      title,
      username: username ?? null,
    });

  const receive = (
    conversation: ReturnType<typeof chat>,
    content: string,
    opts: { sender?: string; fromMe?: boolean; mentionsMe?: boolean; externalMsgId?: string } = {}
  ) => {
    const message = convSvc.appendMessage({
      conversationId: conversation.id,
      externalMsgId: opts.externalMsgId ?? null,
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
      monitored: false,
    });
    return message;
  };

  return {
    config,
    convSvc,
    memSvc,
    approvalSvc,
    attention,
    board,
    aiCalls,
    notifications,
    digests,
    messages,
    prompts,
    sentTelegram,
    sentWhatsApp,
    getPinnedId: () => pinnedId,
    getDigestId: () => digestId,
    chat,
    receive,
    tap,
    setClock: (ms: number) => {
      clock = ms;
    },
    advance: async (deltaMs: number) => {
      clock += deltaMs;
      await attention.tick();
    },
    setClassify: (res: Record<string, unknown>) => {
      classifyResult = res;
    },
    setDraft: (reply: string) => {
      draftResult = reply;
    },
  };
}

describe("Alerts Board v2 & low-noise Attention", () => {
  let database: ToroDatabase;
  afterEach(() => {
    database?.close();
  });

  it.each(["phone", "telegram"])("shares the same WhatsApp alert decision across clients when %s sends first", async (first) => {
    database = createDatabase(":memory:");
    const h = createHarness(database);
    await h.board.syncBoards();
    const boardId = h.getPinnedId()!;
    const chat = h.chat("whatsapp", "dm", "Ada", "123@s.whatsapp.net");
    const message = h.receive(chat, "Ci sei?");
    await h.advance(MIN);
    await h.board.syncBoards();
    const id = h.attention.listBoardEntries().waiting[0].item.id;
    await h.tap(boardId, `ai:o:${id}`);
    await h.tap(boardId, `ai:rp:${id}`);
    expect(await h.board.consumeInput(42, 77, "Risposta da Telegram")).toBe(true);

    const action = h.approvalSvc.createPendingAction({
      actionType: "send_whatsapp_message", sourceConversationId: chat.id,
      payload: { jid: chat.externalId, text: "Risposta da Android" }, previewText: "WhatsApp",
    });
    h.approvalSvc.linkAlertDraft(message.id, action.id);
    const send = () => h.tap(boardId, `ai:sd:${id}`);
    if (first === "phone") {
      expect((await h.approvalSvc.approveAction(action.id)).executed).toBe(true);
      await send();
    } else {
      await Promise.all([send(), send()]);
      expect((await h.approvalSvc.approveAction(action.id)).executed).toBe(false);
    }
    expect(h.sentWhatsApp).toEqual([{
      jid: chat.externalId, text: first === "phone" ? "Risposta da Android" : "Risposta da Telegram",
    }]);
  });

  it("instant-pings ONLY VIPs (Telegram & WhatsApp) and @mentions, while normal DMs & voice notes update the board silently", async () => {
    database = createDatabase(":memory:");
    const h = createHarness(database);
    await h.board.syncBoards();
    const boardId = h.getPinnedId()!;
    expect(h.messages.get(boardId)?.html).toContain("All caught up ✨");

    // 1. Normal Telegram DM question -> silent on board, NO push ping card
    const luca = h.chat("telegram_user", "dm", "Luca", "555111", "luca_dev");
    h.receive(luca, "Ehi, confermami se domani ci sei");
    await h.advance(MIN);
    await h.board.syncBoards();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({ reason: "question", priority: "normal", silent: true });
    // Still only the pinned board message exists (zero extra ping messages!)
    expect(h.messages.size).toBe(1);
    expect(h.messages.get(boardId)?.html).toContain("Waiting on you · 1");
    expect(h.messages.get(boardId)?.html).toContain("Luca");

    // 2. Telegram DM voice note -> captured without AI call, silent on board
    const callsBeforeVoice = h.aiCalls.length;
    const giulia = h.chat("telegram_user", "dm", "Giulia", "555222");
    h.receive(giulia, "[voice note]");
    await h.advance(MIN);
    await h.board.syncBoards();

    expect(h.aiCalls.length).toBe(callsBeforeVoice); // no AI needed for pure voice note
    expect(h.messages.size).toBe(1); // still zero ping cards!
    expect(h.messages.get(boardId)?.html).toContain("Waiting on you · 2");
    expect(h.messages.get(boardId)?.html).toContain("Ti ha mandato un vocale");

    // 3. Telegram VIP (by @username) -> instant ping card (no AI) + Urgent section on board
    const callsBeforeVip = h.aiCalls.length;
    const elena = h.chat("telegram_user", "dm", "Elena", "555333", "elena_vip");
    h.receive(elena, "ci sei?");
    await h.advance(MIN);
    await h.board.syncBoards();

    expect(h.aiCalls.length).toBe(callsBeforeVip);
    expect(h.notifications[2]).toMatchObject({ reason: "vip", priority: "urgent", silent: false });
    expect(h.messages.size).toBe(2); // board + 1 instant ping card
    const pingId = h.attention.getItem(h.notifications[2].itemId)!.pingMessageId!;
    expect(pingId).toBeGreaterThan(boardId);
    expect(h.messages.get(pingId)?.html).toContain("Elena");
    expect(buttonLabels(h.messages.get(pingId)?.keyboard)).toEqual(
      expect.arrayContaining(["↗️ Open", "✍️ Draft", "💬 Reply", "⏰ 2h", "📌 TODO", "✅ Done"])
    );
    expect(buttonUrls(h.messages.get(pingId)?.keyboard)).toEqual(["https://t.me/elena_vip"]);
    expect(h.messages.get(boardId)?.html).toContain("🔥 Urgent");

    // 4. Answering with a photo auto-deletes the ping card and removes Elena from the board!
    h.board.start();
    h.receive(elena, "[photo]", { fromMe: true });
    await vi.waitFor(() => {
      expect(h.messages.get(pingId)?.deleted).toBe(true);
    });
    await h.board.syncBoards();
    expect(h.messages.get(boardId)?.html).not.toContain("Elena");
    expect(h.messages.get(boardId)?.html).toContain("Waiting on you · 2");
    h.board.stop();
  });

  it("supports quiet hours (22:30-08:30) and single self-replacing calm digests (13:00 / morning)", async () => {
    database = createDatabase(":memory:");
    // Start at 23:00 Europe/Rome (22:00 UTC) — inside quiet hours
    const night = Date.parse("2026-12-16T22:00:00.000Z");
    const h = createHarness(database, {}, night);
    await h.board.syncBoards();
    const boardId = h.getPinnedId()!;

    // VIP writes at 23:00 -> silent on board, NO push ping during quiet hours!
    const elena = h.chat("telegram_user", "dm", "Elena", "555333", "elena_vip");
    h.receive(elena, "chiamami domattina");
    await h.advance(MIN);
    await h.board.syncBoards();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].silent).toBe(true);
    expect(h.messages.size).toBe(1); // only pinned board, zero night buzzes!
    expect(h.messages.get(boardId)?.html).toContain("Elena");

    // Move to 08:35 Europe/Rome (07:35 UTC) -> morning wakeup digest fires once
    h.setClock(Date.parse("2026-12-17T07:35:00.000Z"));
    await h.attention.tick();
    expect(h.digests).toHaveLength(1);
    expect(h.digests[0].reason).toBe("morning");
    const morningDigestId = h.getDigestId()!;
    expect(h.messages.get(morningDigestId)?.html).toContain("Overnight waiting · 1");

    // Next tick in same window doesn't duplicate digest
    await h.advance(MIN);
    expect(h.digests).toHaveLength(1);

    // Move to 13:05 Europe/Rome (12:05 UTC) -> scheduled digest replaces the morning digest!
    h.setClock(Date.parse("2026-12-17T12:05:00.000Z"));
    await h.attention.tick();
    expect(h.digests).toHaveLength(2);
    expect(h.digests[1].reason).toBe("scheduled");
    expect(h.messages.get(morningDigestId)?.deleted).toBe(true);
    const noonDigestId = h.getDigestId()!;
    expect(noonDigestId).not.toBe(morningDigestId);

    // Answering clears inbox -> syncBoards automatically deletes the lingering digest ping
    h.receive(elena, "ti chiamo ora", { fromMe: true });
    await h.board.syncBoards();
    expect(h.messages.get(noonDigestId)?.deleted).toBe(true);
    expect(h.getDigestId()).toBeNull();
    expect(h.messages.get(boardId)?.html).toContain("All caught up ✨");
  });

  it("supports in-place AI Draft (✍️), Edit (✏️), Manual Reply (💬), Send (📤), Snooze (⏰), TODO (📌), and Mute (🔕)", async () => {
    database = createDatabase(":memory:");
    const h = createHarness(database);
    await h.board.syncBoards();
    const boardId = h.getPinnedId()!;

    // Seed two waiting items: Telegram supergroup mention + WhatsApp DM
    const devGroup = h.chat("telegram_user", "supergroup", "Demo Lab", "-100123456789");
    h.receive(devGroup, "@edo puoi fare deploy?", { sender: "Barbara", mentionsMe: true, externalMsgId: "88" });
    const marco = h.chat("whatsapp", "dm", "Marco", "393331234567@s.whatsapp.net");
    h.receive(marco, "Ci vediamo alle 20?", { sender: "Marco" });
    await h.advance(MIN);
    await h.board.syncBoards();

    const { waiting } = h.attention.listBoardEntries();
    expect(waiting).toHaveLength(2);
    const barbaraItem = waiting.find((e) => e.conversation.id === devGroup.id)!;
    const marcoItem = waiting.find((e) => e.conversation.id === marco.id)!;

    // 1. Open detail view of Barbara's mention right inside the pinned board
    await h.tap(boardId, `ai:o:${barbaraItem.item.id}`);
    expect(h.messages.get(boardId)?.html).toContain("Demo Lab");
    expect(h.messages.get(boardId)?.html).toContain("puoi fare deploy?");
    expect(buttonUrls(h.messages.get(boardId)?.keyboard)).toEqual(["https://t.me/c/123456789/88"]);

    // 2. Tap ✍️ Draft -> drafts reply via AI and renders preview in-place
    h.setDraft("Certo Barbara, faccio il deploy tra 10 minuti!");
    await h.tap(boardId, `ai:dr:${barbaraItem.item.id}`);
    expect(h.messages.get(boardId)?.html).toContain("Draft reply");
    expect(h.messages.get(boardId)?.html).toContain("faccio il deploy tra 10 minuti!");

    // 3. Tap ✏️ Edit -> prompts for edited text, consumes input (deletes prompt), redraws preview
    await h.tap(boardId, `ai:ed:${barbaraItem.item.id}`);
    expect(h.prompts).toHaveLength(1);
    const promptId = h.prompts[0].id;
    expect(await h.board.consumeInput(42, 77, "Faccio il deploy subito!")).toBe(true);
    expect(h.messages.get(promptId)?.deleted).toBe(true);
    expect(h.messages.get(boardId)?.html).toContain("Faccio il deploy subito!");

    // 4. Tap 📤 Send -> sends via approvalService with replyToMsgId, closes alert, returns to list!
    await h.tap(boardId, `ai:sd:${barbaraItem.item.id}`);
    expect(h.sentTelegram).toEqual([
      { externalChatId: "-100123456789", text: "Faccio il deploy subito!", replyToMsgId: "88" },
    ]);
    expect(h.attention.getItem(barbaraItem.item.id)?.status).toBe("answered");
    expect(h.messages.get(boardId)?.html).toContain("Waiting on you · 1");

    // 5. Open Marco on WhatsApp -> manual 💬 Reply -> confirm & send
    await h.tap(boardId, `ai:o:${marcoItem.item.id}`);
    expect(buttonUrls(h.messages.get(boardId)?.keyboard)).toEqual(["https://wa.me/393331234567"]);
    await h.tap(boardId, `ai:rp:${marcoItem.item.id}`);
    expect(await h.board.consumeInput(42, 77, "Perfetto alle 20!")).toBe(true);
    expect(h.messages.get(boardId)?.html).toContain("Reply ready");
    await h.tap(boardId, `ai:sd:${marcoItem.item.id}`);
    expect(h.sentWhatsApp).toEqual([{ jid: "393331234567@s.whatsapp.net", text: "Perfetto alle 20!" }]);
    expect(h.messages.get(boardId)?.html).toContain("All caught up ✨");

    // 6. Snooze & Wake + Move to TODO (📌)
    const sara = h.chat("telegram_user", "dm", "Sara", "555444");
    h.receive(sara, "Mi mandi il PDF?");
    await h.advance(MIN);
    const saraItem = h.attention.listBoardEntries().waiting[0];

    await h.tap(boardId, `ai:sz:${saraItem.item.id}:120`);
    expect(h.attention.listBoardEntries().waiting).toHaveLength(0);
    expect(h.attention.listBoardEntries().snoozed).toHaveLength(1);
    expect(h.messages.get(boardId)?.html).toContain("1 snoozed");

    // Open snoozed view & wake back up
    await h.tap(boardId, "ab:snz");
    expect(h.messages.get(boardId)?.html).toContain("Snoozed · 1");
    await h.tap(boardId, `ai:us:${saraItem.item.id}`);
    expect(h.attention.listBoardEntries().waiting).toHaveLength(1);

    // Move to TODO -> creates reminder in ReminderService and clears alert
    await h.tap(boardId, `ai:td:${saraItem.item.id}`);
    expect(h.attention.listBoardEntries().waiting).toHaveLength(0);
    const todos = h.memSvc.reminders.list({ status: "open" });
    expect(todos).toHaveLength(1);
    expect(todos[0].title).toContain("Sara");
    expect(todos[0].source).toBe("telegram");

    // 7. Soft Mute (🔕) keeps chat tracked (messages stay!) but stops future alerts & context alerts
    const noisy = h.chat("whatsapp", "group", "Calcetto", "120363000999@g.us");
    h.receive(noisy, "@Edo giochi giovedì?", { sender: "Paolo", mentionsMe: true });
    await h.advance(MIN);
    const noisyItem = h.attention.listBoardEntries().waiting[0];
    await h.tap(boardId, `ai:mt:${noisyItem.item.id}`);

    expect(h.attention.isMuted(noisy)).toBe(true);
    expect(h.convSvc.isExcluded("whatsapp", noisy.externalId)).toBe(false);
    expect(h.convSvc.getMessages(noisy.id)).toHaveLength(1); // messages preserved!

    // New mention in muted group is ignored
    h.receive(noisy, "@Edo allora?", { sender: "Paolo", mentionsMe: true });
    await h.advance(MIN);
    expect(h.attention.listBoardEntries().waiting).toHaveLength(0);

    // ChatContextService still updates context summary but skips alerts for muted chat
    const rules = new ImportanceRulesStore(database);
    const ctxAi: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async () => ({
        chats: [
          {
            chat: "C1",
            context: "Organizzazione partita di giovedì.",
            alerts: [{ message_number: 1, needs_reply: true, text: "Chiedono se giochi" }],
            reminders: [],
          },
        ],
      })) as unknown as AiProvider["completeStructured"],
    };
    const ctxSvc = new ChatContextService(
      h.config,
      database,
      h.convSvc,
      ctxAi,
      h.approvalSvc,
      rules,
      logger,
      h.attention,
      () => DAYTIME + 3 * HOUR
    );
    const ctxNotes: unknown[] = [];
    ctxSvc.setNotifier(async (n) => {
      ctxNotes.push(n);
    });
    await ctxSvc.refreshChat(noisy.id, { force: true });
    expect(h.convSvc.getConversationById(noisy.id)?.summary).toBe("Organizzazione partita di giovedì.");
    expect(ctxNotes).toHaveLength(0); // no alert for muted chat!

    // Unmute from Muted view
    await h.tap(boardId, "ab:mut");
    expect(h.messages.get(boardId)?.html).toContain("Calcetto");
    const muteId = h.attention.listMuted()[0].id;
    await h.tap(boardId, `ab:um:${muteId}`);
    expect(h.attention.isMuted(noisy)).toBe(false);
  });

  it("shows the whole reply before it is sent, or says how much is missing", async () => {
    database = createDatabase(":memory:");
    const h = createHarness(database);
    await h.board.syncBoards();
    const boardId = h.getPinnedId()!;
    h.receive(h.chat("whatsapp", "dm", "Ada", "123@s.whatsapp.net"), "Come è andata?");
    await h.advance(MIN);
    await h.board.syncBoards();
    const itemId = h.attention.listBoardEntries().waiting[0].item.id;

    const type = async (text: string) => {
      await h.tap(boardId, `ai:rp:${itemId}`);
      expect(await h.board.consumeInput(42, 77, text)).toBe(true);
      return h.messages.get(boardId)!.html;
    };
    const fits = await type(`${"a".repeat(3000)} FINE`);
    expect(fits).toContain(" FINE</blockquote>");
    expect(fits).not.toContain("not shown");
    expect(await type("b".repeat(4000))).toContain("501 more characters are not shown");
  });

  it("extracts non-text placeholders on Telegram & WhatsApp and clears alerts on outgoing WhatsApp reactions", () => {
    expect(extractTelegramMessageContent({ message: "hello" })).toBe("hello");
    expect(extractTelegramMessageContent({ message: "", voice: {} })).toBe("[voice note]");
    expect(extractTelegramMessageContent({ message: "", videoNote: {} })).toBe("[video note]");
    expect(extractTelegramMessageContent({ message: "", photo: {} })).toBe("[photo]");
    expect(extractTelegramMessageContent({ message: "", sticker: {} })).toBe("[sticker]");
    expect(extractTelegramMessageContent({ message: "", document: {}, file: { name: "invoice.pdf" } })).toBe(
      "[file: invoice.pdf]"
    );
    expect(extractTelegramMessageContent({ message: "" })).toBe("");

    expect(
      extractWhatsAppMessageText({
        key: { remoteJid: "1@s.whatsapp.net" },
        message: { audioMessage: { ptt: true } },
      } as WAMessage)
    ).toBe("[voice note]");
    expect(
      extractWhatsAppMessageText({
        key: { remoteJid: "1@s.whatsapp.net" },
        message: { documentMessage: { fileName: "report.pdf" } },
      } as WAMessage)
    ).toBe("[file: report.pdf]");

    // Outgoing WhatsApp 👍 reaction clears an active alert
    database = createDatabase(":memory:");
    const h = createHarness(database);
    const codexSvc = new CodexService(database, h.convSvc, h.config, logger);
    const triage = new TriageService(
      h.config,
      { name: "m", healthCheck: async () => ({ ok: true, details: "" }), completeStructured: vi.fn() } as AiProvider,
      h.convSvc,
      h.memSvc,
      codexSvc,
      h.approvalSvc,
      logger,
      new TriageQueueStore(database, h.config.TRIAGE_WINDOW_MS)
    );
    const wa = new WhatsAppService(h.config, h.convSvc, triage, logger, h.attention);

    const jid = "393339999999@s.whatsapp.net";
    const conv = h.chat("whatsapp", "dm", "Alex", jid);
    h.receive(conv, "ci sei?");
    const items = () => database.db.select().from(attentionItems).all();
    expect(items()).toMatchObject([{ conversationId: conv.id, status: "pending" }]);

    const reacted = wa.ingestMessage(
      {
        key: { remoteJid: jid, id: "rx1", fromMe: true },
        messageTimestamp: Math.floor((DAYTIME + 30_000) / 1000),
        message: { reactionMessage: { text: "👍" } },
      } as WAMessage,
      false
    );
    expect(reacted).toBe(false); // reaction not stored as message clutter
    expect(items()).toMatchObject([{ conversationId: conv.id, status: "answered" }]);
    triage.stop();
  });

  it("builds safe HTTPS deep links and never emits unsafe tg://user links", () => {
    const base = {
      id: "c1",
      triageEnabled: false,
      lastSyncedMsgId: null,
      summary: null,
      summaryUntil: null,
      summaryUpdatedAt: null,
      createdAt: "",
      updatedAt: "",
    };
    expect(
      buildChatDeepLink({
        ...base,
        source: "telegram_user",
        externalId: "12345",
        chatType: "dm",
        title: "Anna",
        username: "anna_k",
      })
    ).toBe("https://t.me/anna_k");
    expect(
      buildChatDeepLink({
        ...base,
        source: "telegram_user",
        externalId: "12345",
        chatType: "dm",
        title: "NoUsername",
        username: null,
      })
    ).toBeNull();
    expect(
      buildChatDeepLink(
        {
          ...base,
          source: "telegram_user",
          externalId: "-1009876543",
          chatType: "supergroup",
          title: "Private Group",
          username: null,
        },
        { externalMsgId: "42" }
      )
    ).toBe("https://t.me/c/9876543/42");
    expect(
      buildChatDeepLink({
        ...base,
        source: "whatsapp",
        externalId: "393331234567@s.whatsapp.net",
        chatType: "dm",
        title: "Marco",
        username: null,
      })
    ).toBe("https://wa.me/393331234567");
  });
});
