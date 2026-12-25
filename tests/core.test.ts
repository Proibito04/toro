import { Bot } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { TelegramBotService, type TelegramBotDeps } from "../src/bot/telegram.bot.js";
import { loadConfig } from "../src/config/env.js";
import { createCore, startServices, stopServices, type RunningService } from "../src/core.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { SenderContactService } from "../src/services/sender-contact.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";

const OWNER = 42;
const logger = createLogger("silent");
const config = loadConfig({
  TORO_DB_PATH: ":memory:", TORO_API_KEY: "", TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: String(OWNER),
  CALDAV_URL: "http://127.0.0.1:9", CALDAV_USERNAME: "test", CALDAV_PASSWORD: "test",
});

let database: ToroDatabase;
beforeEach(() => { database = createDatabase(":memory:"); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  database.close();
});

describe("createCore", () => {
  it.each([["a server", { logger }], ["the CLI", undefined]])("starts nothing for %s (M1)", (_who, server) => {
    vi.useFakeTimers();
    const start = vi.spyOn(SenderContactService.prototype, "start");
    const request = vi.spyOn(globalThis, "fetch");
    const writes = () => database.sqlite.prepare("SELECT total_changes()").pluck().get();
    const before = writes();
    const core = createCore(config, database, server);
    // Only a process that stays open looks up senders and has the calendar at hand
    expect([core.senderContacts, core.calendarService, core.contactService].map(Boolean)).toEqual(Array(3).fill(!!server));
    expect(start).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(writes()).toBe(before);
  });

  it("gives REST, the tools and the bot the same operations", async () => {
    const core = createCore(config, database, { logger });
    const complete = vi.spyOn(core.reminderOperations.complete, "run");
    const createNote = vi.spyOn(core.noteOperations.create, "run");
    const toolRegistry = new ToolRegistry(core);
    const app = createApiServer({ ...core, config, toolRegistry, brainService: {} as never });

    const bot = new Bot("123456:TEST", { botInfo: { id: 999, is_bot: true, first_name: "Toro", username: "toro_test_bot" } as never });
    vi.spyOn(bot, "start").mockResolvedValue(undefined);
    vi.spyOn(bot, "stop").mockResolvedValue(undefined);
    // No request leaves the process
    bot.api.config.use(async (_next, method) => ({ ok: true, result: method.startsWith("send") ? { message_id: 1 } : true }) as never);
    const telegram = new TelegramBotService({
      ...core, config, brainService: {}, telegramUserService: { setIgnoredBotUserId: () => undefined }, createBot: () => bot,
    } as unknown as TelegramBotDeps);
    await telegram.start();
    try {
      const newId = () => core.memoryService.reminders.create({ title: "Call Rossi" }).id;
      const from = { id: OWNER, is_bot: false, first_name: "Test" };
      const tap = (data: string, update_id: number) => bot.handleUpdate({ update_id, callback_query: {
        id: "cb", from, chat_instance: "x", data,
        message: { message_id: 5, date: 1, chat: { id: OWNER, type: "private", first_name: "Test" }, text: "x" },
      } } as never);
      const invoke = (name: string, args: Record<string, unknown>) =>
        toolRegistry.invoke(name, args, { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] });

      const ids = { api: newId(), mcp: newId(), board: newId(), ping: newId() };
      expect((await app.inject({ method: "POST", url: `/api/reminders/${ids.api}/complete` })).statusCode).toBe(200);
      expect(await invoke("complete_reminder", { id: ids.mcp })).toMatchObject({ ok: true });
      await tap(`ri:d:${ids.board}`, 1);
      await tap(`rem_done:${ids.ping}`, 2);
      expect(complete.mock.calls.map(([input, ctx]) => [input.id, ctx.source])).toEqual([
        [ids.api, "api"], [ids.mcp, "mcp"], [ids.board, "telegram"], [ids.ping, "telegram"],
      ]);

      expect((await app.inject({ method: "POST", url: "/api/notes", payload: { title: "Bike" } })).statusCode).toBe(201);
      expect(await invoke("create_note", { title: "Car" })).toMatchObject({ ok: true });
      expect(createNote.mock.calls.map(([input, ctx]) => [input.title, ctx.source])).toEqual([["Bike", "api"], ["Car", "mcp"]]);
    } finally {
      await telegram.stop();
      await app.close();
    }
  });
});

describe("the list of running services (M2)", () => {
  const list = (events: string[], failing: string[] = []): RunningService<"database" | "hub" | "api" | "sync">[] => {
    const event = (text: string) => {
      events.push(text);
      if (failing.includes(text)) throw new Error(text);
    };
    const later = async (text: string) => { await Promise.resolve(); event(text); };
    return [
      { name: "database", stop: () => event("stop database") },
      { name: "hub", start: () => later("start hub"), stop: () => later("stop hub") },
      { name: "api", start: () => event("start api"), stop: () => later("stop api") },
      { name: "sync", start: () => event("start sync"), stop: () => event("stop sync") },
    ];
  };

  it("starts in order, in one or in two parts, and stops in reverse", async () => {
    const events: string[] = [];
    const services = list(events);
    await startServices(services, { until: "api" });
    expect(events).toEqual(["start hub"]);
    await startServices(services, { from: "api" });
    expect(events).toEqual(["start hub", "start api", "start sync"]);
    events.length = 0;
    await startServices(services);
    expect(events).toEqual(["start hub", "start api", "start sync"]);
    events.length = 0;
    expect(await stopServices(services, logger)).toBe(true);
    expect(events).toEqual(["stop sync", "stop api", "stop hub", "stop database"]);
  });

  it("keeps an older stop order", async () => {
    const events: string[] = [];
    await stopServices(list(events), logger, ["hub", "sync", "api", "database"]);
    expect(events).toEqual(["stop hub", "stop sync", "stop api", "stop database"]);
  });

  it("starts services that need no wait before anything else can run", async () => {
    const events: string[] = [];
    void startServices(list(events), { from: "api" });
    expect(events).toEqual(["start api", "start sync"]);
  });

  it("does not start the services after one that fails, and stops the others when a stop fails", async () => {
    const events: string[] = [];
    const services = list(events, ["start api", "stop sync", "stop hub"]);
    await expect(startServices(services)).rejects.toThrow("start api");
    expect(events).toEqual(["start hub", "start api"]);
    events.length = 0;
    const error = vi.fn();
    expect(await stopServices(services, { error })).toBe(false);
    expect(events).toEqual(["stop sync", "stop api", "stop hub", "stop database"]);
    expect(error.mock.calls.map(([details]) => details.service)).toEqual(["sync", "hub"]);
  });

  it("refuses a name that is not in the list", async () => {
    const events: string[] = [];
    const services = list(events).filter(({ name }) => name !== "api");
    await expect(startServices(services, { until: "api" })).rejects.toThrow("Not in the list of services: api");
    expect(events).toEqual([]);
  });
});
