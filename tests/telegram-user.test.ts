import { afterEach, describe, expect, it, vi } from "vitest";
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
});
