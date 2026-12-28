import { afterEach, describe, expect, it, vi } from "vitest";
import { Api } from "telegram";
import { returnBigInt } from "telegram/Helpers.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { AttentionService } from "../src/services/attention.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { TelegramUserService } from "../src/services/telegram-user.service.js";
import type { TriageService } from "../src/services/triage.service.js";
import { createLogger } from "../src/utils/logger.js";

describe("TelegramUserService", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("matches @selfUsername on word boundaries only and avoids prefix false positives", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const conversations = new ConversationService(database);
    const onIncoming = vi.fn();
    const triage = { enqueueMessage: vi.fn() } as unknown as TriageService;
    const attention = { onIncoming } as unknown as AttentionService;
    const tg = new TelegramUserService(config, database, conversations, triage, createLogger("silent"), attention);

    Object.assign(tg, { selfUsername: "edo" });
    const chat = { title: "Team", className: "Chat" };
    const sender = { id: 42, firstName: "Marco", className: "User" };
    const send = (id: number, message: string) =>
      (tg as unknown as { handleIncomingMessage(e: unknown): Promise<void> }).handleIncomingMessage({
        message: {
          id,
          chatId: -100,
          message,
          out: false,
          mentioned: false,
          date: 1766000000,
          getChat: async () => chat,
          getSender: async () => sender,
        },
      });

    await send(1, "Ciao @edoardo, come va?");
    await send(2, "scrivi a test@edo");
    await send(3, "Ciao @EDO, ci sei?");
    await send(4, "@edo");

    expect(onIncoming.mock.calls.map((c) => c[0].mentionsMe)).toEqual([false, false, true, true]);
  });

  it("ignores invalid replyToMsgId values when sending", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const conversations = new ConversationService(database);
    const tg = new TelegramUserService(config, database, conversations, {} as TriageService, createLogger("silent"));
    const sendMessage = vi.fn(async () => ({ id: 99 }));
    Object.assign(tg, {
      connected: true,
      selfUserId: "1",
      client: { getEntity: async () => ({ id: 2 }), sendMessage },
    });

    await tg.sendMessage({ externalChatId: "2", text: "Hi", replyToMsgId: "-5" });
    await tg.sendMessage({ externalChatId: "2", text: "Hi 2", replyToMsgId: "1.5" });
    await tg.sendMessage({ externalChatId: "2", text: "Hi 3", replyToMsgId: "42" });

    expect(sendMessage.mock.calls.map((c) => c[1].replyTo)).toEqual([undefined, undefined, 42]);
  });

  const service = (attention: Partial<AttentionService> = {}, triage: Partial<TriageService> = {}) => {
    database = createDatabase(":memory:");
    const conversations = new ConversationService(database);
    const tg = new TelegramUserService(loadConfig({ TORO_DB_PATH: ":memory:" }), database, conversations,
      triage as TriageService, createLogger("silent"), attention as AttentionService);
    Object.assign(tg, { selfUserId: "1" });
    return {
      conversations,
      tg: tg as unknown as {
        handleIncomingMessage(e: unknown): Promise<void>;
        handleReactions(update: unknown): void;
        syncChatHistory: TelegramUserService["syncChatHistory"];
        sendMessage: TelegramUserService["sendMessage"];
      },
    };
  };

  it("counts only a new reaction of Edoardo, not someone else's next to his old one", () => {
    const markAnsweredByExternalId = vi.fn();
    const { tg } = service({ markAnsweredByExternalId });
    const like = new Api.ReactionEmoji({ emoticon: "👍" });
    const user = (id: number) => new Api.PeerUser({ userId: returnBigInt(id) });
    const react = (mine: boolean, recent?: Array<{ from: number; date: number }>) => tg.handleReactions(new Api.UpdateMessageReactions({
      peer: user(42), msgId: 7,
      reactions: new Api.MessageReactions({
        results: [new Api.ReactionCount({ reaction: like, count: 2, ...(mine ? { chosenOrder: 0 } : {}) })],
        recentReactions: recent?.map((r) => new Api.MessagePeerReaction({ peerId: user(r.from), date: r.date, reaction: like, my: r.from === 1 })),
      }),
    }));

    react(false, [{ from: 42, date: 1766000100 }]);
    react(true, [{ from: 42, date: 1766000200 }, { from: 43, date: 1766000190 }]);
    expect(markAnsweredByExternalId).not.toHaveBeenCalled();
    // The date is of his own reaction, so a question asked after it keeps waiting
    react(true, [{ from: 42, date: 1766000200 }, { from: 1, date: 1766000000 }]);
    expect(markAnsweredByExternalId).toHaveBeenLastCalledWith("telegram_user", "42", new Date(1766000000_999).toISOString());
    // A chat that hides who reacted: his reaction may be the new one
    react(true);
    expect(markAnsweredByExternalId).toHaveBeenCalledTimes(2);
  });

  it("keeps what it knows of a chat that Telegram cannot describe now, and drops one ignored meanwhile", async () => {
    const onIncoming = vi.fn();
    const { tg, conversations } = service({ onIncoming });
    const team = conversations.getOrCreateConversation({ source: "telegram_user", externalId: "-100", chatType: "group", title: "Team", username: "team" });
    const message = (id: number, chatId: number, getSender = async (): Promise<unknown> => ({ id: 42, firstName: "Marco" })) => ({
      message: { id, chatId, message: "ci siete?", out: false, date: 1766000000, getChat: async () => { throw new Error("flood"); }, getSender },
    });
    await tg.handleIncomingMessage(message(1, -100));
    expect(conversations.getConversationById(team.id)).toMatchObject({ title: "Team", chatType: "group", username: "team" });
    expect(onIncoming.mock.calls[0][0].conversation.chatType).toBe("group");
    await tg.handleIncomingMessage(message(2, -1001234567890));
    await tg.handleIncomingMessage(message(3, 77));
    expect(["-1001234567890", "77"].map((id) => conversations.getConversationByExternalId("telegram_user", id)?.chatType)).toEqual(["supergroup", "dm"]);

    await tg.handleIncomingMessage(message(4, -100, async () => {
      conversations.excludeChat(team.id);
      return { id: 42 };
    }));
    expect(conversations.getMessages(team.id)).toEqual([]);
    expect(onIncoming).toHaveBeenCalledTimes(3);
  });

  it("tells the alerts about answers found by a history sync, and marks a message of Toro stored by its echo", async () => {
    const onIncoming = vi.fn();
    const { tg, conversations } = service({ onIncoming });
    const history = [
      { id: 12, out: true, message: "arrivo alle 8", date: 1766000100, getSender: async () => null },
      { id: 11, out: false, message: "a che ora arrivi?", date: 1766000000, getSender: async () => ({ id: 42, firstName: "Luca" }) },
    ];
    const chat = conversations.getOrCreateConversation({ source: "telegram_user", externalId: "42", chatType: "dm", title: "Luca" });
    Object.assign(tg, {
      connected: true,
      client: {
        getEntity: async () => ({ firstName: "Luca" }),
        getMessages: async () => history,
        sendMessage: async () => {
          // Telegram can deliver the new message before the call returns
          conversations.appendMessage({ conversationId: chat.id, externalMsgId: "13", role: "user", content: "ok" });
          return { id: 13 };
        },
      },
    });
    await tg.syncChatHistory("42");
    await tg.syncChatHistory("42");
    expect(onIncoming.mock.calls.map(([c]) => [c.message.content, c.fromMe])).toEqual([["arrivo alle 8", true]]);

    await tg.sendMessage({ externalChatId: "42", text: "ok" });
    expect(JSON.parse(conversations.findMessage(chat.id, "13")?.metadataJson ?? "{}")).toEqual({ sentByToroApproved: true });
    expect(JSON.parse(onIncoming.mock.calls.at(-1)![0].message.metadataJson)).toEqual({ sentByToroApproved: true });
  });
});
