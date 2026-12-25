/**
 * Runs the real src/index.ts, src/mcp-stdio.ts or src/cli.ts with a recorded stand-in for every start and stop, so
 * that nothing connects to anything. The database, the API server and the stdio transport are the real ones.
 * tests/entry-points.test.ts chooses the entry, the events that fail or never end, such as "start mcp", and whether the
 * Telegram account is logged in.
 */
import { appendFileSync } from "node:fs";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import Database from "better-sqlite3";
import { TelegramClient } from "telegram";
import { Dispatcher } from "../../src/automations/dispatcher.js";
import { TelegramBotService } from "../../src/bot/telegram.bot.js";
import { McpHubService } from "../../src/mcp/hub.service.js";
import { CodexCliProvider } from "../../src/providers/codex-cli-provider.js";
import { ApprovalService } from "../../src/services/approval.service.js";
import { AttentionService } from "../../src/services/attention.service.js";
import { ChatContextService } from "../../src/services/chat-context.service.js";
import { DavStorageWatcher } from "../../src/services/dav/storage-watcher.js";
import { EmailListenerService } from "../../src/services/email-listener.service.js";
import { NoteSyncService } from "../../src/services/note-sync.service.js";
import { PushService } from "../../src/services/push.service.js";
import { ReminderTaskSyncService } from "../../src/services/reminder-task-sync.service.js";
import { RetentionService } from "../../src/services/retention.service.js";
import { SchedulerService } from "../../src/services/scheduler.service.js";
import { SenderContactService } from "../../src/services/sender-contact.service.js";
import { MessageHumanizerService } from "../../src/services/style/message-humanizer.service.js";
import { T3EventWatcher } from "../../src/services/t3/events.js";
import { TelegramUserService } from "../../src/services/telegram-user.service.js";
import { TriageService } from "../../src/services/triage.service.js";
import { WhatsAppService } from "../../src/services/whatsapp.service.js";

const { TEST_ENTRY, TEST_EVENTS = "", TEST_FAIL = "", TEST_HANG = "", TEST_LOGGED_IN, TORO_DB_PATH } = process.env;
const failing = new Set(TEST_FAIL.split(","));
const hanging = new Set(TEST_HANG.split(","));
const record = (event: string) => appendFileSync(TEST_EVENTS, event + "\n");
const failIfAsked = (event: string) => {
  if (failing.has(event)) throw new Error(`${event}: failed on purpose`);
};

/** Takes a moment, so that an overlap with the next event would show. `work` is the real start, if it runs at all. */
async function slowly(event: string, work?: () => Promise<void>): Promise<void> {
  record(event);
  if (hanging.has(event)) await new Promise(() => setInterval(() => undefined, 1_000));
  await delay(5);
  failIfAsked(event);
  await work?.();
  record(`${event}: done`);
}

let sameTurn = false;
/** Most services start without waiting. "turn ends" shows which of them start before anything else can run. */
function atOnce(event: string): void {
  if (!sameTurn) {
    sameTurn = true;
    setImmediate(() => { sameTurn = false; record("turn ends"); });
  }
  record(event);
  failIfAsked(event);
}

type Lifecycle = { start?: unknown; stop: unknown };
const standIn = (name: string, service: { prototype: object }, start: typeof slowly | typeof atOnce | null) => {
  const target = service.prototype as Lifecycle;
  if (start) target.start = () => start(`start ${name}`);
  target.stop = () => slowly(`stop ${name}`);
};

standIn("senderContacts", SenderContactService, atOnce);
standIn("mcp", McpHubService, slowly);
standIn("telegramBot", TelegramBotService, slowly);
standIn("telegramUser", TelegramUserService, slowly);
const startTelegramUser = TelegramUserService.prototype.start;
TelegramUserService.prototype.start = async function () {
  await startTelegramUser.call(this);
  return TEST_LOGGED_IN === "true";
};
TelegramUserService.prototype.listDialogs = async () => [
  { externalId: "7", conversationId: "c7", title: "Anna", chatType: "private", username: null, linkedProjects: [] },
];
TelegramUserService.prototype.syncChatHistory = async (chatId, limit) => {
  record(`sync ${JSON.stringify([chatId, limit])}`);
  return { conversationId: "c7", title: "Anna", syncedCount: 3 };
};
// Nothing may get this far
TelegramClient.prototype.connect = async () => {
  record("connect to Telegram");
  throw new Error("A test must never connect to Telegram");
};
standIn("whatsapp", WhatsAppService, slowly);
standIn("t3Watcher", T3EventWatcher, atOnce);
standIn("push", PushService, atOnce);
standIn("scheduler", SchedulerService, atOnce);
standIn("automations", Dispatcher, atOnce);
standIn("reminderTasks", ReminderTaskSyncService, atOnce);
standIn("notes", NoteSyncService, atOnce);
standIn("davWatcher", DavStorageWatcher, null);
standIn("triage", TriageService, atOnce);
standIn("attention", AttentionService, atOnce);
standIn("chatContext", ChatContextService, atOnce);
standIn("email", EmailListenerService, atOnce);
standIn("retention", RetentionService, atOnce);
standIn("humanizer", MessageHumanizerService, atOnce);

// The hub does this in its constructor
const { registerHandler } = ApprovalService.prototype;
ApprovalService.prototype.registerHandler = function (type, handler) {
  if (type === "external_mcp_tool") record("build mcp");
  registerHandler.call(this, type, handler);
};

// Only the automations ask for this during startup, right before they are built
CodexCliProvider.prototype.healthCheck = async () => {
  record("build automations");
  return { ok: false, details: "" };
};

const { listen, close } = http.Server.prototype;
http.Server.prototype.listen = function (this: http.Server, ...args: unknown[]) {
  record("start api");
  this.once("listening", () => record("start api: done"));
  return Reflect.apply(listen, this, args);
} as typeof listen;
http.Server.prototype.close = function (this: http.Server, ...args: unknown[]) {
  record("stop api");
  this.once("close", () => record("stop api: done"));
  return Reflect.apply(close, this, args);
} as typeof close;

if (TEST_ENTRY === "mcp-stdio") {
  const { connect, close: disconnect } = McpServer.prototype;
  McpServer.prototype.connect = function (transport) {
    return slowly("start server", () => connect.call(this, transport));
  };
  McpServer.prototype.close = async function () {
    await slowly("stop server");
    await disconnect.call(this);
  };
}

const closeDatabase = Database.prototype.close;
Database.prototype.close = function () {
  // The automation queue has a file of its own
  if (this.name === TORO_DB_PATH) record("stop database");
  return closeDatabase.call(this);
};

await import(`../../src/${TEST_ENTRY}.ts`);
