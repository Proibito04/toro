import { Bot } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { TelegramBotService, TORO_BOT_COMMANDS, type TelegramBotDeps } from "../src/bot/telegram.bot.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const registrationOrder = [
  "project", "exit", "start", "model", "help", "clear", "jobs", "automations", "status", "password",
  "cancel", "briefing", "projects", "chats", "context", "ignore", "ignored", "rules", "mcps", "wa",
  "link", "links", "unlink", "codex", "reply", "sessions", "session", "emails", "reminders", "alerts",
  "goals", "memory", "pending", "topics",
];
const menuOrder = [
  "status", "password", "jobs", "cancel", "automations", "project", "topics", "exit", "clear", "briefing",
  "pending", "codex", "reply", "sessions", "session", "projects", "emails", "reminders", "alerts", "goals",
  "memory", "chats", "wa", "context", "link", "links", "unlink", "ignore", "ignored", "rules", "mcps", "model", "help",
];

describe("Telegram command menu", () => {
  it("only lists commands that have a handler", () => {
    const table = TelegramBotService.commands;
    const handled = new Set(table.filter(c => typeof c.handler === "function").map(c => c.command));
    expect([...handled]).toEqual(registrationOrder);
    const missing = TORO_BOT_COMMANDS.map((c) => c.command).filter((c) => !handled.has(c));
    expect(missing).toEqual([]);
    expect(TORO_BOT_COMMANDS.map(c => c.command)).toEqual(menuOrder);
    expect(table.filter(c => c.menuOrder === null).map(c => c.command)).toEqual(["start"]);
    for (const entry of table) {
      if (entry.menuOrder === null) continue;
      expect(TORO_BOT_COMMANDS[entry.menuOrder - 1]).toEqual({ command: entry.command, description: entry.description });
    }
  });

  it("meets Telegram's limits for commands and descriptions", () => {
    expect(TORO_BOT_COMMANDS.length).toBeLessThanOrEqual(100);
    for (const { command, description } of TORO_BOT_COMMANDS) {
      expect(command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(description.length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(256);
    }
    expect(new Set(TORO_BOT_COMMANDS.map((c) => c.command)).size).toBe(TORO_BOT_COMMANDS.length);
  });

  it.each(["42", undefined])("registers in middleware order and replaces the correct scopes for owner %s", async owner => {
    const info = { id: 999, is_bot: true, first_name: "Bot", username: "test_bot" };
    const bot = new Bot("123456:TEST", { botInfo: info as never });
    const register = vi.spyOn(bot, "command");
    vi.spyOn(bot, "start").mockResolvedValue(undefined);
    vi.spyOn(bot, "stop").mockResolvedValue(undefined);
    const menu: unknown[] = [];
    bot.api.config.use(async (_next, method, payload) => {
      if (method.endsWith("MyCommands")) menu.push([method, payload]);
      return { ok: true, result: method === "getMe" ? info : true } as never;
    });
    const database = createDatabase(":memory:");
    const exit = vi.fn(() => null);
    const service = new TelegramBotService(withOperations({
      config: loadConfig({ TORO_DB_PATH: ":memory:", TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: owner }),
      database, logger: createLogger("silent"), createBot: () => bot,
      conversationService: new ConversationService(database), memoryService: new MemoryService(database),
      approvalService: new ApprovalService(database), telegramUserService: { setIgnoredBotUserId: vi.fn() },
      projectModeService: { getActiveProject: () => null, exit },
    } as unknown as TelegramBotDeps));
    try {
      await service.start();
      expect(register.mock.calls).toEqual(registrationOrder.map(name => [name, expect.any(Function)]));
      expect(menu).toEqual([
        ["deleteMyCommands", { scope: { type: "all_group_chats" } }],
        ["deleteMyCommands", { scope: { type: "all_chat_administrators" } }],
        ["deleteMyCommands", { scope: { type: "all_private_chats" } }],
        ...(owner ? [["deleteMyCommands", { scope: { type: "chat", chat_id: owner } }]] : []),
        ["setMyCommands", { scope: { type: "default" }, commands: TORO_BOT_COMMANDS }],
      ]);

      let id = 0;
      const say = (text: string, who = 42) => bot.handleUpdate({ update_id: ++id, message: {
        message_id: id, date: 1, chat: { id: who, type: "private", first_name: "Test" },
        from: { id: who, is_bot: false, first_name: "Test" }, text,
        entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
      } });
      for (const text of ["/project off", "/project exit", "/project STOP", "/project esci", "/exit", "/exit@test_bot"]) {
        exit.mockClear();
        await say(text);
        expect(exit).toHaveBeenCalledExactlyOnceWith(42);
      }
      exit.mockClear();
      await say("/exit", 7);
      await say("/exit@different_bot");
      expect(exit).not.toHaveBeenCalled();
    } finally {
      await service.stop();
      database.close();
    }
  });
});
