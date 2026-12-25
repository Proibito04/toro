import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Bot, type InputFile } from "grammy";
import { afterEach, expect, vi } from "vitest";
import { approvedSiteDescriptor } from "../src/automations/browser/sites.js";
import { AutomationControls } from "../src/automations/controls.js";
import { installedRegistry } from "../src/automations/handlers.js";
import { ExternalActionApprovals } from "../src/automations/shared/action-approvals.js";
import { SiteRegistry } from "../src/automations/shared/sites.js";
import { AutomationStore } from "../src/automations/store.js";
import {
  WorkflowEngine, WorkflowRecoveryStore, WorkflowStepApprovals, type WorkflowServices,
} from "../src/automations/workflow/index.js";
import { WorkflowMonitor } from "../src/automations/workflow/monitor.js";
import { WorkflowStudio } from "../src/automations/workflow/studio.js";
import { richHtmlToPlainText } from "../src/bot/rich.js";
import { TelegramBotService, type TelegramBotDeps } from "../src/bot/telegram.bot.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { PendingActionRow } from "../src/db/schema.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

export const OWNER = 42;
export const JID = "393330000001@s.whatsapp.net";
export const WEB = "https://toro.example.test";
export const PDF = Buffer.from("%PDF-1.7\nSynthetic report\n%%EOF");
export const EXAMPLES = [
  "weekly-summary", "attachment-archive", "calendar-briefing", "retrieve-document", "site-alert", "deliver-document",
];
export const example = (name: string): string =>
  readFileSync(new URL(`../docs/workflows/${name}.json`, import.meta.url), "utf8");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ------------------------------------------------------------------ Telegram

export interface Call { method: string; payload: Record<string, any> }
export interface Button { text: string; callback_data?: string; url?: string }
export interface Message {
  id: number;
  chat: string;
  thread?: number;
  /** What the owner reads */
  text: string;
  html?: string;
  buttons: Button[];
  file?: { name: string; content: Buffer; caption?: string };
}
export interface Pressed { data: string; message: number }

const TAGS = new Set(["a", "b", "i", "blockquote", "br", "code", "h1", "h2", "h3", "h4", "li", "ol", "p", "pre", "ul"]);

function htmlProblem(html: string): string | undefined {
  if (html.length > 32_768) return "message is too long";
  const open: string[] = [];
  let problem: string | undefined;
  const rest = html.replace(/<(\/?)([a-z][a-z0-9-]*)\s*\/?>/g, (_tag, closing: string, tag: string) => {
    if (!TAGS.has(tag)) problem ??= `unsupported tag ${tag}`;
    if (tag === "br") return "";
    if (!closing) open.push(tag);
    else if (open.pop() !== tag) problem ??= `unexpected closing tag ${tag}`;
    return "";
  });
  if (/[<>]|&(?!(?:lt|gt|quot|amp);)/.test(rest)) problem ??= "unescaped character";
  return problem ?? (open.length ? `unclosed tag ${open.at(-1)}` : undefined);
}

function plainProblem(text: string, max: number): string | undefined {
  return text.trim() ? text.length > max ? "message is too long" : undefined : "message text is empty";
}

/** What Telegram refuses, so that a screen that breaks its rules fails the test instead of being resent as plain text. */
function apiProblem({ method, payload }: Call): string | undefined {
  for (const { text, callback_data: data, url } of (payload.reply_markup?.inline_keyboard ?? []).flat() as Button[]) {
    if (!text) return "button text is empty";
    if ((data === undefined) === (url === undefined)) return "a button needs exactly one action";
    if (data !== undefined && (!data || Buffer.byteLength(data) > 64)) return `BUTTON_DATA_INVALID ${data}`;
  }
  if (payload.reply_markup?.input_field_placeholder?.length > 64) return "placeholder is too long";
  const html = payload.rich_message?.html ?? payload.text?.html;
  if (html !== undefined) return htmlProblem(html) ?? plainProblem(richHtmlToPlainText(html), 32_768);
  if (typeof payload.text === "string" && method !== "answerCallbackQuery") return plainProblem(payload.text, 4096);
  if (payload.caption?.length > 1024) return "message caption is too long";
  return method === "answerCallbackQuery" && payload.text?.length > 200 ? "MESSAGE_TOO_LONG" : undefined;
}

/** The owner's chats, as Telegram would show them. */
class Telegram {
  readonly calls: Call[] = [];
  readonly toasts: string[] = [];
  readonly messages: Message[] = [];
  /** Rules broken by the bot. Checked at the end of every test. */
  readonly broken: string[] = [];
  /** Returns the description of an error that Telegram should answer with */
  refuse: (call: Call) => string | undefined = () => undefined;
  readonly uploads = new Map<string, Buffer>();
  private lastId = 1000;
  private topics = 0;
  constructor(private readonly info: object) {}

  nextId(): number { return ++this.lastId; }

  private async read(file: InputFile): Promise<Buffer> {
    const raw = await file.toRaw();
    if (!(raw instanceof Uint8Array)) throw new Error("Expected the bytes of a document");
    return Buffer.from(raw);
  }

  async answer(method: string, payload: Call["payload"]) {
    const call = { method, payload };
    this.calls.push(call);
    const failed = (description: string) => ({ ok: false, error_code: 400, description: `Bad Request: ${description}` });
    const refused = this.refuse(call);
    if (refused) return failed(refused);
    const problem = apiProblem(call);
    if (problem) {
      this.broken.push(`${method}: ${problem}`);
      return failed(problem);
    }
    const buttons: Button[] = (payload.reply_markup?.inline_keyboard ?? []).flat();
    const html = payload.rich_message?.html ?? payload.text?.html;
    const text = html === undefined ? String(payload.rich_message?.markdown ?? payload.text?.markdown ?? payload.text ?? "") : richHtmlToPlainText(html);
    const at = this.messages.findIndex(({ id }) => id === payload.message_id);
    switch (method) {
      case "getMe": return { ok: true, result: this.info };
      case "getFile": return { ok: true, result: { file_id: payload.file_id, file_path: payload.file_id } };
      case "createForumTopic": return { ok: true, result: { message_thread_id: 100 + ++this.topics, name: payload.name } };
      case "answerCallbackQuery":
        if (payload.text) this.toasts.push(payload.text);
        return { ok: true, result: true };
      case "sendMessage":
      case "sendRichMessage":
      case "sendDocument": {
        const message: Message = { id: this.nextId(), chat: String(payload.chat_id), thread: payload.message_thread_id, text, html, buttons };
        if (method === "sendDocument") {
          message.file = { name: payload.document.filename, content: await this.read(payload.document), caption: payload.caption };
        }
        this.messages.push(message);
        return { ok: true, result: { message_id: message.id } };
      }
      case "editMessageText": {
        const old = this.messages[at];
        if (!old) return failed("message to edit not found");
        if (old.text === text && JSON.stringify(old.buttons) === JSON.stringify(buttons)) return failed("message is not modified");
        Object.assign(old, { text, html, buttons });
        return { ok: true, result: true };
      }
      case "editMessageReplyMarkup":
        if (at < 0) return failed("message to edit not found");
        this.messages[at]!.buttons = buttons;
        return { ok: true, result: true };
      case "deleteMessage":
        if (at < 0) return failed("message to delete not found");
        this.messages.splice(at, 1);
        return { ok: true, result: true };
      default: return { ok: true, result: true };
    }
  }
}

// ------------------------------------------------------------------ outside world

function testSites(): SiteRegistry {
  const sites = new SiteRegistry();
  sites.registerTestSite({
    ...approvedSiteDescriptor({
      siteId: "records", origin: "http://127.0.0.1:49123", accounts: ["MEMBER-01"], entryRoute: "home",
      routes: { home: "/account", reports: "/reports" }, loginPaths: ["/login", "/mfa"],
      documents: { route: "reports", pathPrefix: "/pdf/", numberPrefix: "DOC" },
      filters: [], assets: [], accountSelector: "[data-account]",
    }),
    checkAvailability: undefined,
  });
  return sites;
}

type Request = { schemaName: string; userPrompt: string };

/** What the assistant answers in a chat about a draft: changed settings, and `[id, changed fields, after]` for each step. */
export function assistantEdit(
  reply: string, settings: object = {}, steps: Array<[id: string, patch: object | null, afterId?: string]> = [], summary = "Updated"
) {
  return {
    reply, summary, settingsJson: JSON.stringify(settings),
    steps: steps.map(([id, patch, afterId = null]) => ({ id, patchJson: patch && JSON.stringify(patch), afterId })),
  };
}

export interface Options {
  owner?: string;
  privateUrl?: string;
  topics?: boolean;
  /** Without workflows the bot has only the saved automations */
  workflows?: boolean;
  services?: WorkflowServices;
}

export type WorkflowBot = Awaited<ReturnType<typeof workflowBot>>;

/**
 * The bot in front of the real studio, monitor, engine, store and approvals, composed like the daemon.
 * Telegram, the AI, the other integrations and the worker's clock are the only simulated parts.
 */
export async function workflowBot(options: Options = {}) {
  const { owner = String(OWNER), privateUrl = WEB, topics = false, workflows = true } = options;
  const info = { id: 999, is_bot: true, first_name: "Toro", username: "toro_test_bot", ...(topics && {
    has_topics_enabled: true, has_topic_sidebar: true, allows_users_to_create_topics: false,
  }) };
  const telegram = new Telegram(info);
  const filesRoot = mkdtempSync(join(tmpdir(), "workflow-telegram-"));
  const database: ToroDatabase = createDatabase(":memory:");
  const unexpected = vi.fn(async (): Promise<never> => { throw new Error("Unexpected call to an integration"); });
  const ai = vi.fn(async (_request: Request): Promise<unknown> => { throw new Error("No answer prepared"); });
  const whatsapp = vi.fn(async (_payload: Record<string, unknown>, _action: PendingActionRow): Promise<unknown> =>
    ({ sent: true, messageId: "receipt" }));
  const brain = vi.fn(async (_input: { text: string }) => ({
    conversationId: "c", reply: "A general answer", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null,
    spawnedCodexTasks: [], linkRequests: [],
  }));
  // The only download: a file that the owner sent to the bot
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const content = telegram.uploads.get(String(url).split("/").at(-1)!);
    if (!content) throw new Error(`Unexpected request to ${url}`);
    return new Response(new Uint8Array(content));
  }));
  let whatsappReady = true;

  /** Everything that a restart of the daemon creates again. The database and the chat stay. */
  async function boot(configuredOwner = owner) {
    const store = new AutomationStore(database);
    const approvals = new ApprovalService(database);
    const bridge = new ExternalActionApprovals(database, store, approvals, () => true, () => false);
    const recovery = new WorkflowRecoveryStore(database.sqlite);
    const coordinator = new WorkflowStepApprovals(database, store, approvals, recovery, {
      transportReady: (type) => type === "send_whatsapp_message" && whatsappReady,
    });
    bridge.setWorkflowGate((action) => coordinator.gate(action));
    approvals.registerHandler("send_whatsapp_message", whatsapp);
    const services: WorkflowServices = {
      filesRoot, sites: testSites(), browserFactory: unexpected,
      aiProvider: { name: "test", healthCheck: async () => ({ ok: true, details: "offline" }), completeStructured: ai as never },
      whatsapp: { isConnected: () => true, sendMessage: unexpected, sendDocument: unexpected, findChatsByQuery: () => [{ externalId: JID, title: "Anna Rossi" }] },
      calendar: { listCalendars: unexpected, listEvents: async () => [], createEvent: unexpected },
      email: {
        listAccounts: () => [{ slug: "personal", displayName: "Personal", emailAddress: "me@example.test", enabled: true, listening: true }],
        listEmails: unexpected, syncAccount: unexpected, fetchOriginal: unexpected,
      } as unknown as WorkflowServices["email"],
      // As in src/index.ts
      telegram: {
        isConfigured: () => true,
        sendOwnerMessage: (text) => service.sendWorkflowText(text),
        async sendFile({ bytes, filename, caption }) {
          const { messageId } = await service.sendOwnerDocument({ data: bytes!, fileName: filename!, caption });
          return { sent: true, messageId: messageId! };
        },
      },
      ...options.services,
    };
    const engine = new WorkflowEngine({ recovery, approvals: coordinator, store, services, retryDelayMs: 0 });
    const monitor = new WorkflowMonitor(database, store, engine, approvals);
    services.pauseRequested = (id) => monitor.pauseRequested(id);
    const studio = new WorkflowStudio(database, store, engine);
    const controls = new AutomationControls(store, installedRegistry({ workflow: (ctx) => engine.execute(ctx) }));

    const bot = new Bot("123456:TEST", { botInfo: info as never });
    vi.spyOn(bot, "start").mockResolvedValue(undefined);
    vi.spyOn(bot, "stop").mockResolvedValue(undefined);
    bot.api.config.use(async (_next, method, payload) => telegram.answer(method, payload as Call["payload"]) as never);
    const { TelegramTopicsService } = await import("../src/services/telegram-topics.service.js");
    const logger = createLogger("silent");
    const service = new TelegramBotService(withOperations({
      config: loadConfig({
        TORO_DB_PATH: ":memory:", TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: configuredOwner, TORO_PRIVATE_URL: privateUrl, TZ: "Europe/Rome",
      }),
      database, logger, approvalService: approvals,
      conversationService: new ConversationService(database), memoryService: new MemoryService(database),
      brainService: { handleMessage: brain }, codexService: { getProjectBySlug: () => null }, emailService: {},
      telegramUserService: { setIgnoredBotUserId: () => undefined },
      topicsService: topics ? new TelegramTopicsService(database, logger) : undefined,
      automations: controls,
      ...(workflows && { workflowStudio: studio, workflowMonitor: monitor }),
      createBot: () => bot,
    } as unknown as TelegramBotDeps));
    await service.start();
    return { store, approvals, recovery, coordinator, services, engine, monitor, studio, controls, bot, service };
  }

  async function shutdown() {
    await t.service.stop();
    t.coordinator.dispose();
  }
  const t = Object.assign(await boot(), {
    telegram, database, filesRoot, ai, whatsapp, brain,
    setWhatsAppReady(ready: boolean) { whatsappReady = ready; },
    async restart(configuredOwner = owner) {
      await shutdown();
      Object.assign(t, await boot(configuredOwner));
    },

    // ---------------------------------------------------------------- the worker

    /** The part of the daemon that runs every second. */
    tick() {
      t.coordinator.reconcile();
      t.monitor.refresh();
    },
    /** The worker takes the next run and goes as far as it can. */
    async work() {
      const [item] = t.store.due(1);
      if (!item) throw new Error("No run is waiting for the worker");
      const claim = t.store.claim(item, 60_000)!;
      const outcome = await t.engine.execute({
        ...claim, signal: new AbortController().signal,
        guard: () => { if (!t.store.owns(claim)) throw new Error("Claim lost"); },
        checkpoint: (step) => t.store.checkpoint(claim, step),
      });
      t.store.finish(claim, outcome);
      t.tick();
      return t.store.run(item.runId).status;
    },
    /** Publishes a workflow the way the web app does. */
    async publish(checklist: object[], definition: object = {}) {
      const draft = t.studio.save({ definition: { name: "Team update", trigger: { kind: "manual" }, checklist, ...definition } });
      const { reviewId, simulation } = await t.studio.simulate(draft.id, { revision: draft.revision });
      expect(simulation.valid, JSON.stringify(simulation.validation.issues)).toBe(true);
      return t.studio.publish(draft.id, { revision: draft.revision, reviewId });
    },
    /** Publishes a workflow and starts it, also as the web app does. */
    async run(checklist: object[], definition: object = {}) {
      const { id, revision } = await t.publish(checklist, definition);
      const run = t.controls.submit(id, revision, false);
      t.tick();
      return run.id;
    },
    file(path: string, content = PDF) {
      mkdirSync(dirname(join(filesRoot, path)), { recursive: true, mode: 0o700 });
      writeFileSync(join(filesRoot, path), content, { mode: 0o600 });
    },

    // ---------------------------------------------------------------- the owner

    async say(text: string, who = OWNER, where: { chat?: object; thread?: number } = {}) {
      const command = /^\/\w+/.exec(text)?.[0];
      await t.bot.handleUpdate({ update_id: telegram.nextId(), message: {
        message_id: telegram.nextId(), date: 1, chat: where.chat ?? { id: who, type: "private", first_name: "Test" },
        from: { id: who, is_bot: false, first_name: "Test" }, text,
        ...(where.thread && { message_thread_id: where.thread, is_topic_message: true }),
        ...(command && { entities: [{ type: "bot_command", offset: 0, length: command.length }] }),
      } } as never);
    },
    async upload(name: string, content: string | Buffer, over: { mimeType?: string; size?: number; who?: number } = {}) {
      const id = `file${telegram.nextId()}`;
      const { mimeType = "application/json", who = OWNER } = over;
      telegram.uploads.set(id, Buffer.from(content));
      await t.bot.handleUpdate({ update_id: telegram.nextId(), message: {
        message_id: telegram.nextId(), date: 1, chat: { id: who, type: "private", first_name: "Test" },
        from: { id: who, is_bot: false, first_name: "Test" },
        document: { file_id: id, file_unique_id: id, file_name: name, mime_type: mimeType, file_size: over.size ?? Buffer.byteLength(content) },
      } } as never);
    },
    async press({ data, message }: Pressed, who = OWNER) {
      const { thread } = telegram.messages.find(({ id }) => id === message) ?? {};
      await t.bot.handleUpdate({ update_id: telegram.nextId(), callback_query: {
        id: "cb", from: { id: who, is_bot: false, first_name: "Test" }, chat_instance: "x", data,
        message: {
          message_id: message, date: 1, chat: { id: who, type: "private", first_name: "Test" }, text: "x",
          ...(thread && { message_thread_id: thread, is_topic_message: true }),
        },
      } } as never);
    },
    /** The newest button with this label. */
    button(label: string): Pressed {
      for (const { id, buttons } of [...telegram.messages].reverse()) {
        const data = buttons.find(({ text, callback_data }) => callback_data && text.includes(label))?.callback_data;
        if (data) return { data, message: id };
      }
      throw new Error(`No "${label}" button in:\n${t.chat()}`);
    },
    async tap(label: string) {
      const pressed = t.button(label);
      await t.press(pressed);
      return pressed;
    },
    last(): Message {
      const last = telegram.messages.at(-1);
      if (!last) throw new Error("The chat is empty");
      return last;
    },
    message(id: number): Message | undefined {
      return telegram.messages.find((message) => message.id === id);
    },
    toast(): string {
      return telegram.toasts.at(-1) ?? "";
    },
    /** Everything in the chat, for a failure message */
    chat(): string {
      return telegram.messages.map(({ id, text, buttons, file }) =>
        `#${id} ${file ? `[${file.name}] ` : ""}${text}\n   ${buttons.map((button) => `[${button.text}]`).join(" ")}`).join("\n");
    },
    until<T>(check: () => T): Promise<T> {
      return vi.waitFor(check, { timeout: 5000, interval: 10 });
    },
    /** The newest message with this text, once it is there. */
    sees(text: string | RegExp): Promise<Message> {
      return t.until(() => {
        const found = telegram.messages.findLast((message) => typeof text === "string" ? message.text.includes(text) : text.test(message.text));
        if (!found) throw new Error(`Nobody sees ${String(text)} in:\n${t.chat()}`);
        return found;
      });
    },
    labels: (message: Message): string[] => message.buttons.map(({ text }) => text),
  });
  cleanups.push(async () => {
    await shutdown();
    database.close();
    rmSync(filesRoot, { recursive: true, force: true });
    expect(telegram.broken).toEqual([]);
    expect(unexpected).not.toHaveBeenCalled();
  });
  return t;
}
