import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bot, HttpError } from "grammy";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { PendingActionRow } from "../src/db/schema.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailPasswordLinks } from "../src/services/email-password-links.js";
import { EmailService, type EmailTransportAdapter } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ChatContextService } from "../src/services/chat-context.service.js";
import { ImportanceRulesStore } from "../src/services/importance-rules.js";
import { LinkService } from "../src/services/link.service.js";
import { AttachmentService } from "../src/services/attachment.service.js";
import { ProjectModeService } from "../src/services/project-mode.service.js";
import {
  ALERTS_TOPIC_NAME,
  GENERAL_TOPIC_NAME,
  JOBS_TOPIC_NAME,
  REMINDERS_TOPIC_NAME,
  TelegramTopicsService,
  buildTelegramTopicLink,
  projectTopicKey,
  type TelegramTopicsApi,
} from "../src/services/telegram-topics.service.js";
import { TelegramBotService, type TelegramBotDeps } from "../src/bot/telegram.bot.js";
import { createWorkerProgressReporter, downloadTelegramFile } from "../src/bot/project-mode.helpers.js";
import { TOPIC_BUTTONS } from "../src/bot/topic-keyboards.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { BrainService } from "../src/services/brain.service.js";
import type { TelegramUserService } from "../src/services/telegram-user.service.js";
import { withOperations } from "./operations-fixture.js";

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function callText(c: ApiCall): string {
  const p = c.payload;
  if (typeof p.text === "string") return p.text;
  const rich = p.rich_message as { markdown?: string; html?: string } | undefined;
  return String(rich?.markdown ?? rich?.html ?? "");
}

function isSendCall(c: ApiCall): boolean {
  return c.method === "sendMessage" || c.method === "sendRichMessage";
}

function createMockBot(options: {
  initialTopicsEnabled?: boolean;
  initialTopicSidebar?: boolean;
  initialAllowsUserTopics?: boolean;
  allowSetMySettings?: boolean;
  staleThreadIds?: Set<number>;
} = {}) {
  let topicsEnabled = options.initialTopicsEnabled ?? true;
  let topicSidebar = options.initialTopicSidebar ?? false;
  let allowsUsersToCreateTopics = options.initialAllowsUserTopics ?? true;
  const allowSetMySettings = options.allowSetMySettings ?? true;
  const staleThreadIds = options.staleThreadIds ?? new Set<number>();
  let nextThreadId = 100;
  let nextMessageId = 1000;
  const calls: ApiCall[] = [];

  const bot = new Bot("123456:TEST_TOKEN", {
    botInfo: {
      id: 999,
      is_bot: true,
      first_name: "Toro",
      username: "toro_test_bot",
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: topicsEnabled,
      allows_users_to_create_topics: allowsUsersToCreateTopics,
      has_topic_sidebar: topicSidebar,
      can_manage_bots: false,
      supports_join_request_queries: false,
      supports_guest_queries: false,
      needs_inline_query_location: false,
    },
  });

  // Don't start long-polling in tests
  vi.spyOn(bot, "start").mockResolvedValue(undefined);
  vi.spyOn(bot, "stop").mockResolvedValue(undefined);

  bot.api.config.use(async (_prev, method, payload) => {
    const p = (payload ?? {}) as Record<string, unknown>;
    calls.push({ method, payload: p });

    if (method === "getMe") {
      return {
        ok: true,
        result: {
          id: 999,
          is_bot: true,
          first_name: "Toro",
          username: "toro_test_bot",
          can_join_groups: false,
          can_read_all_group_messages: false,
          supports_inline_queries: false,
          can_connect_to_business: false,
          has_main_web_app: false,
          has_topics_enabled: topicsEnabled,
          allows_users_to_create_topics: true,
          has_topic_sidebar: false,
          can_manage_bots: false,
          supports_join_request_queries: false,
          supports_guest_queries: false,
          needs_inline_query_location: false,
        },
      } as never;
    }

    if (method === "setMySettings") {
      if (!allowSetMySettings) {
        return {
          ok: false,
          error_code: 400,
          description: "Bad Request: method not allowed",
        } as never;
      }
      if (typeof p.has_topics_enabled === "boolean") {
        topicsEnabled = p.has_topics_enabled;
      }
      if (typeof p.has_topic_sidebar === "boolean") {
        topicSidebar = p.has_topic_sidebar;
      }
      if (typeof p.allows_users_to_create_topics === "boolean") {
        allowsUsersToCreateTopics = p.allows_users_to_create_topics;
      }
      return { ok: true, result: true } as never;
    }

    if (method === "createForumTopic") {
      if (!topicsEnabled) {
        return {
          ok: false,
          error_code: 400,
          description: "Bad Request: the chat is not a forum",
        } as never;
      }
      const threadId = ++nextThreadId;
      return {
        ok: true,
        result: {
          message_thread_id: threadId,
          name: String(p.name ?? ""),
          icon_color: Number(p.icon_color ?? 0x6fb9f0),
        },
      } as never;
    }

    if (method === "sendMessage" || method === "sendRichMessage") {
      const tid = typeof p.message_thread_id === "number" ? p.message_thread_id : undefined;
      if (tid !== undefined && staleThreadIds.has(tid)) {
        return {
          ok: false,
          error_code: 400,
          description: "Bad Request: message thread not found",
        } as never;
      }
      const messageId = ++nextMessageId;
      const rich = p.rich_message as { markdown?: string; html?: string } | undefined;
      const text = String(p.text ?? rich?.markdown ?? rich?.html ?? "");
      return {
        ok: true,
        result: {
          message_id: messageId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(p.chat_id), type: "private" },
          text,
          ...(tid !== undefined ? { message_thread_id: tid, is_topic_message: true } : {}),
        },
      } as never;
    }

    return { ok: true, result: true } as never;
  });

  return { bot, calls };
}

async function flushAsync(ms = 30) {
  await new Promise((r) => setTimeout(r, ms));
}

describe("TelegramTopicsService", () => {
  let database: ToroDatabase | undefined;

  afterEach(() => {
    database?.close();
    database = undefined;
  });

  it("persists reminders and project topics, deduplicates concurrent creates, and recreates stale ones", async () => {
    database = createDatabase(":memory:");
    const logger = createLogger("silent");
    const service = new TelegramTopicsService(database, logger);

    let seq = 50;
    const createForumTopic = vi.fn(async (_chatId: number | string, name: string) => {
      await new Promise((r) => setTimeout(r, 10));
      return { message_thread_id: ++seq, name };
    });
    const deleteForumTopic = vi.fn(async () => true as const);
    const api: TelegramTopicsApi = { createForumTopic, deleteForumTopic };

    // Concurrent calls for the same topic only call Telegram once
    const [r1, r2] = await Promise.all([
      service.ensureRemindersTopic(api, 42),
      service.ensureRemindersTopic(api, 42),
    ]);
    expect(createForumTopic).toHaveBeenCalledTimes(1);
    expect(r1.topic.threadId).toBe(51);
    expect(r2.topic.threadId).toBe(51);
    expect(r1.created).toBe(true);
    expect(r2.created).toBe(false);

    // Sync creates General + project topics and reuses existing Reminders topic
    const synced = await service.syncTopics(api, 42, [
      {
        id: "p1",
        slug: "shop-app",
        name: "Shop App",
        rootPath: "/tmp/shop",
        description: "",
        defaultSandbox: "danger-full-access",
        defaultWorktree: false,
        createdAt: "",
        updatedAt: "",
      },
    ]);
    expect(synced.general.created).toBe(true);
    expect(synced.general.topic.name).toBe(GENERAL_TOPIC_NAME);
    expect(synced.reminders.created).toBe(false);
    expect(synced.alerts.created).toBe(true);
    expect(synced.alerts.topic.name).toBe(ALERTS_TOPIC_NAME);
    expect(synced.jobs.created).toBe(true);
    expect(synced.jobs.topic.name).toBe(JOBS_TOPIC_NAME);
    expect(synced.projects).toHaveLength(1);
    expect(synced.projects[0].created).toBe(true);
    expect(synced.projects[0].topic.name).toBe("📂 Shop App");

    // Reverse lookup by thread ID + sorted listing (General, Reminders, Alerts, Jobs, then projects)
    expect(service.getTopicByThreadId(42, 51)?.kind).toBe("reminders");
    expect(service.getTopicByThreadId(42, 52)?.kind).toBe("general");
    expect(service.getTopicByThreadId(42, 53)?.kind).toBe("alerts");
    expect(service.getTopicByThreadId(42, 54)?.kind).toBe("jobs");
    expect(service.getTopicByThreadId(42, 55)?.projectSlug).toBe("shop-app");
    expect(service.listTopics(42).map((t) => t.topicKey)).toEqual([
      "general",
      "reminders",
      "alerts",
      "jobs",
      "project:shop-app",
    ]);
    expect(buildTelegramTopicLink("@toro_bot", 54)).toBe("https://t.me/toro_bot/54");

    // Recreate replaces stale thread ID
    const fresh = await service.recreateFixedTopic(api, 42, "reminders");
    expect(fresh.created).toBe(true);
    expect(fresh.topic.threadId).toBe(56);
    expect(service.getTopicByKey(42, "reminders")?.threadId).toBe(56);
    expect(service.getTopicByThreadId(42, 51)).toBeNull();
    expect(service.getTopicByKey(42, "reminders")?.name).toBe(REMINDERS_TOPIC_NAME);

    // Explicit delete removes both Telegram topic and DB row
    const deleted = await service.deleteTopic(api, 42, projectTopicKey("shop-app"));
    expect(deleted?.projectSlug).toBe("shop-app");
    expect(deleteForumTopic).toHaveBeenCalledWith(42, 55);
    expect(service.getTopicByKey(42, projectTopicKey("shop-app"))).toBeNull();
  });
});

describe("TelegramBotService subtopics integration", () => {
  let database: ToroDatabase | undefined;
  let tmpDir: string | undefined;

  afterEach(() => {
    database?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    database = undefined;
    tmpDir = undefined;
  });

  function setupBot(opts: {
    initialTopicsEnabled?: boolean;
    allowSetMySettings?: boolean;
    staleThreadIds?: Set<number>;
    emailTransport?: EmailTransportAdapter;
  } = {}) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-topics-"));
    const projectsDir = path.join(tmpDir, "projects");
    const shopRoot = path.join(projectsDir, "shop-app");
    const otherRoot = path.join(projectsDir, "other-app");
    fs.mkdirSync(shopRoot, { recursive: true });
    fs.mkdirSync(otherRoot, { recursive: true });

    database = createDatabase(":memory:");
    const config = loadConfig({
      TORO_DB_PATH: ":memory:",
      TORO_PROJECTS_DIRS: projectsDir,
      TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
      TELEGRAM_OWNER_CHAT_ID: "42",
    });
    const logger = createLogger("silent");
    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger, opts.emailTransport);
    const codexService = new CodexService(database, conversationService, config, logger);
    const attachmentService = new AttachmentService(path.join(tmpDir, "attachments"));
    const projectModeService = new ProjectModeService({
      config,
      database,
      codexService,
      conversationService,
      memoryService,
      approvalService,
      attachmentService,
      logger,
    });
    const topicsService = new TelegramTopicsService(database, logger);

    const brainCalls: Array<Parameters<BrainService["handleMessage"]>[0]> = [];
    const brainService = {
      handleMessage: vi.fn(async (input: Parameters<BrainService["handleMessage"]>[0]) => {
        brainCalls.push(input);
        return {
          conversationId: "conv_mock",
          reply: `Handled: ${input.text}`,
          toolCallsExecuted: [],
          pendingActions: [],
          pendingGroupId: null,
          spawnedCodexTasks: [],
          linkRequests: [],
        };
      }),
    };

    const telegramUserService = {
      setIgnoredBotUserId: vi.fn(),
      isConnected: () => false,
      listDialogs: async () => [],
    } as unknown as TelegramUserService;

    const { bot, calls } = createMockBot(opts);
    const botService = new TelegramBotService(withOperations({
      config,
      database,
      logger,
      brainService: brainService as unknown as BrainService,
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      telegramUserService,
      projectModeService,
      attachmentService,
      topicsService,
      createBot: () => bot,
    }));

    conversationService.setOnProjectLinked((projectId) => {
      void botService.ensureProjectTopicById(projectId);
    });

    return {
      database,
      conversationService,
      memoryService,
      approvalService,
      emailService,
      codexService,
      projectModeService,
      topicsService,
      brainService,
      brainCalls,
      bot,
      calls,
      botService,
      shopRoot,
      otherRoot,
    };
  }

  it("prj opens the topic, prj_exit keeps it open, top_sync lists it and top_del closes it", async () => {
    const s = setupBot();
    s.codexService.registerProject({ slug: "shop", rootPath: s.shopRoot });
    await s.botService.start();
    await flushAsync();
    const press = async (data: string, threadId?: number) => {
      s.calls.length = 0;
      await s.bot.handleUpdate({ update_id: 1, callback_query: {
        id: "cb", chat_instance: "x", data, from: { id: 42, is_bot: false, first_name: "Test" },
        message: { message_id: 789, date: 1, chat: { id: 42, type: "private", first_name: "Test" }, text: "Projects",
          ...(threadId && { is_topic_message: true, message_thread_id: threadId }) },
      } } as never);
      return s.calls.filter(c => c.method === "answerCallbackQuery").map(c => c.payload.text);
    };
    const projectTopic = () => s.topicsService.getTopicByKey(42, projectTopicKey("shop"));
    expect(await press("prj:shop")).toEqual([undefined]);
    expect(s.calls[0].method).toBe("answerCallbackQuery");
    const { threadId } = projectTopic()!;
    expect(await press("prj_exit", threadId)).toEqual([undefined]);
    const reply = s.calls.find(isSendCall)!;
    expect(reply.payload.message_thread_id).toBe(threadId);
    expect(callText(reply)).toContain("subtopic stays open for **shop**");

    const view = vi.spyOn(s.codexService, "getSessionWithRuns").mockResolvedValue(null);
    const cancel = vi.spyOn(s.codexService, "cancelSession").mockResolvedValue(true);
    for (const prefix of ["cx_more", "cx_stop", "cx_show"]) {
      expect(await press(`${prefix}:foreign:turn`, threadId)).toEqual(["Codex session not found in this project."]);
      expect(s.calls.some(isSendCall)).toBe(false);
    }
    expect(view).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    expect(await press("top_sync")).toEqual(["Syncing topics…"]);
    expect(s.calls[0].method).toBe("answerCallbackQuery");
    const card = () => s.calls.find(c => c.method === "editMessageText" && c.payload.message_id === 789)!;
    expect(JSON.stringify(card().payload.reply_markup)).toContain("top_del:shop");
    expect(await press("top_del:shop")).toEqual(["Closed shop"]);
    expect(s.calls.findIndex(c => c.method === "deleteForumTopic")).toBeLessThan(
      s.calls.findIndex(c => c.method === "answerCallbackQuery")
    );
    expect(s.calls.find(c => c.method === "deleteForumTopic")?.payload.message_thread_id).toBe(threadId);
    expect(projectTopic()).toBeNull();
    expect(JSON.stringify(card().payload.reply_markup)).not.toContain("top_del:shop");
    expect(await press("top_del:shop")).toEqual(["Already closed"]);
    await s.botService.stop();
  });

  it("shows the service status and hands out the password page, never asking for it in the chat", async () => {
    const s = setupBot();
    s.emailService.addAccount({
      slug: "uni", emailAddress: "me@uni.test", imapHost: "i.test", smtpHost: "s.test", username: "me", password: "old",
    });
    const id = s.emailService.listAccounts()[0].id;
    const deps = (s.botService as unknown as { deps: Record<string, unknown> }).deps;
    deps.serviceStatus = { check: async () => [
      { name: "uni", group: "email", state: "down", detail: "Cannot send: password refused", passwordAccountId: id },
    ] };
    deps.emailPasswordLinks = new EmailPasswordLinks(s.emailService, "https://toro.test");
    await s.botService.start();
    await flushAsync();
    s.calls.length = 0;
    const from = { id: 42, is_bot: false, first_name: "Test" };
    const chat = { id: 42, type: "private" as const, first_name: "Test" };
    await s.bot.handleUpdate({ update_id: 1, message: {
      message_id: 1, date: 1, chat, from, text: "/status", entities: [{ type: "bot_command", offset: 0, length: 7 }],
    } });
    await flushAsync();
    const edit = s.calls.find((c) => c.method === "editMessageText")!;
    expect(JSON.stringify(edit.payload)).toContain("Cannot send: password refused");
    expect(JSON.stringify(edit.payload.reply_markup)).toContain(`st:pw:${id}`);

    s.calls.length = 0;
    await s.bot.handleUpdate({ update_id: 2, callback_query: {
      id: "cb", from, chat_instance: "x", data: `st:pw:${id}`, message: { message_id: 5, date: 1, chat, text: "x" },
    } } as never);
    const sent = s.calls.filter(isSendCall);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0].payload.reply_markup)).toMatch(/https:\/\/toro\.test\/email-password\/[\w-]{43}"/);
    expect(s.brainCalls).toEqual([]);
  });

  it("posts T3 results in the project's topic and keeps them in the history the assistant reads", async () => {
    const s = setupBot();
    await s.botService.start();
    const project = s.codexService.registerProject({ slug: "shop", rootPath: s.shopRoot });
    const { topic } = (await s.topicsService.ensureProjectTopic(s.bot.api, 42, project))!;
    s.calls.length = 0;
    const asked = s.conversationService.getOrCreateConversation({ source: "telegram_bot", externalId: "42", chatType: "bot", title: "Bot" });
    const update = { threadId: "thr", title: "Login", projectSlug: "shop", conversationId: asked.id };
    expect(await s.botService.sendT3Update({ ...update, kind: "run_settled", status: "completed", text: "Token fixed" })).toBe(topic.threadId);
    await s.botService.sendT3Update({ ...update, kind: "needs_input", status: "waiting", text: "Which database?" });
    const [done, question] = s.calls.filter(isSendCall);
    expect(done.payload.message_thread_id).toBe(topic.threadId);
    expect(callText(done)).toContain("Token fixed");
    expect(callText(question)).toContain("needs your answer");
    const projectChat = s.conversationService.getOrCreateConversation({
      source: "telegram_bot", externalId: s.projectModeService.conversationExternalId(42, "shop"), chatType: "bot", title: "x",
    });
    for (const id of [asked.id, projectChat.id]) {
      const history = s.conversationService.getMessages(id, 5).map((m) => m.content).join("\n");
      expect(history).toContain("thread_id thr");
      expect(history).toContain("Which database?");
    }
  });

  it("only lets the owner view shared turns and stop the specific active turn", async () => {
    const s = setupBot();
    await s.botService.start();
    await flushAsync();
    s.calls.length = 0;
    const project = s.codexService.registerProject({ slug: "shop", rootPath: s.shopRoot });
    const session = {
      id: "cdx_123456789012", projectId: project.id, projectSlug: project.slug,
      codexThreadId: "desktop-thread", backend: "external" as const, cwd: s.shopRoot,
      title: "Shared project", status: "running", sandboxMode: "inherit",
      useWorktree: false, worktreePath: null, lastPrompt: "", lastResponse: "",
      conversationId: null, originJson: null, createdAt: "", updatedAt: "",
    };
    const list = vi.spyOn(s.codexService, "listSharedSessions").mockResolvedValue([session]);
    const turnId = "01a284b8-183f-7d23-8191-c1e63db7402e";
    vi.spyOn(s.codexService, "getSessionWithRuns").mockResolvedValue({
      session, project, runs: [], turnId,
      turns: [{ id: turnId, prompt: "From Desktop", responseText: "Checking", status: "inProgress", durationMs: null }],
    });
    const send = (id: number, text: string) => s.bot.handleUpdate({
      update_id: id,
      message: {
        message_id: id, date: Math.floor(Date.now() / 1000),
        chat: { id, type: "private", first_name: "Test" },
        from: { id, is_bot: false, first_name: "Test" },
        text, entities: [{ type: "bot_command", offset: 0, length: text.length }],
      },
    });
    await send(77, "/sessions");
    expect(list).not.toHaveBeenCalled();
    await send(42, "/sessions");
    expect(JSON.stringify(s.calls.at(-1)?.payload.reply_markup)).toContain("Shared project");
    await send(42, "/session");
    const message = s.calls.filter(isSendCall).at(-1)!;
    expect(callText(message)).toContain("From Desktop");
    expect(callText(message)).toContain("Checking");
    const stop = `cx_stop:${session.id}:${turnId}`;
    expect(Buffer.byteLength(stop)).toBeLessThanOrEqual(64);
    expect(JSON.stringify(message.payload.reply_markup)).toContain(stop);
    expect(JSON.stringify(message.payload.reply_markup)).not.toContain("cx_more");
    const cancel = vi.spyOn(s.codexService, "cancelSession").mockResolvedValue(true);
    const press = (data: string) => s.bot.handleUpdate({
      update_id: 482,
      callback_query: {
        id: "cb_stop", chat_instance: "test", data,
        from: { id: 42, is_bot: false, first_name: "Test" },
        message: { message_id: 987, date: 1, chat: { id: 42, type: "private", first_name: "Test" }, text: "Stop" },
      },
    });
    await press(`cx_stop:${session.id}`);
    expect(cancel).not.toHaveBeenCalled();
    await press(stop);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(session.id, turnId);
    await s.botService.stop();
  });

  it("does not approve a stale inline message after the phone changes the draft", async () => {
    const s = setupBot();
    await s.botService.start();
    await flushAsync();
    const send = vi.fn(async () => ({ ok: true }));
    s.approvalService.registerHandler("send_whatsapp_message", send);
    const action = s.approvalService.createPendingAction({
      actionType: "send_whatsapp_message", payload: { jid: "123@g.us", text: "Ciao" }, previewText: "Ciao",
    });
    await s.botService.syncJobsTopicDashboard(42);
    const callbacks = JSON.stringify(s.calls.at(-1)?.payload.reply_markup);
    const callback = callbacks.match(new RegExp(`jobs:ok:${action.id}:[A-Za-z0-9_-]+`))?.[0];
    expect(callback).toBeTruthy();
    expect(Buffer.byteLength(callback!)).toBeLessThanOrEqual(64);
    s.approvalService.updatePendingAction(action.id, { jid: "123@g.us", text: "Ci vediamo" }, "Ci vediamo");
    await s.bot.handleUpdate({
      update_id: 483,
      callback_query: {
        id: "cb_stale", chat_instance: "test", data: callback!,
        from: { id: 42, is_bot: false, first_name: "Test" },
        message: { message_id: 988, date: 1, chat: { id: 42, type: "private", first_name: "Test" }, text: "Ciao" },
      },
    });
    expect(send).not.toHaveBeenCalled();
    expect(s.approvalService.getAction(action.id)?.status).toBe("pending");
    await s.botService.stop();
  });

  it("takes a reply card down once Edoardo answers the chat himself, but not a card its own buttons answered", async () => {
    const s = setupBot();
    await s.botService.start();
    await flushAsync();
    const jid = "393331112222@s.whatsapp.net";
    const stale = s.approvalService.createPendingAction({
      actionType: "send_whatsapp_message", payload: { jid, text: "Sì, ci sono" }, previewText: "Sì, ci sono",
    });
    const kept = s.approvalService.createPendingAction({
      actionType: "save_memory", payload: { title: "Nota" }, previewText: "Nota",
    });
    const bot = s.botService as unknown as {
      sendPendingActionPrompt(chatId: number, action: typeof stale): Promise<void>;
    };
    await bot.sendPendingActionPrompt(42, stale);
    await bot.sendPendingActionPrompt(42, kept);
    const cardOf = (id: string) =>
      s.database.sqlite.prepare("SELECT message_id FROM action_cards WHERE action_id = ?").pluck().get(id) as number;
    const staleCard = cardOf(stale.id);
    const keptCard = cardOf(kept.id);
    expect(staleCard).toBeGreaterThan(0);
    expect(keptCard).toBeGreaterThan(0);

    await s.bot.handleUpdate({
      update_id: 484,
      callback_query: {
        id: "cb_own", chat_instance: "test", data: `act_no:${kept.id}`,
        from: { id: 42, is_bot: false, first_name: "Test" },
        message: { message_id: keptCard, date: 1, chat: { id: 42, type: "private", first_name: "Test" }, text: "Nota" },
      },
    });
    // He replied from his phone
    s.approvalService.dismissChatDrafts(
      { source: "whatsapp", externalId: jid },
      { at: new Date(Date.now() + 1000).toISOString(), reason: "answered_in_chat" }
    );

    const deleted = () => s.calls.filter((c) => c.method === "deleteMessage").map((c) => Number(c.payload.message_id));
    await vi.waitFor(() => expect(deleted()).toContain(staleCard), { timeout: 3000 });
    expect(deleted()).not.toContain(keptCard);
    await s.botService.stop();
  });

  it("takes a replaced email draft off its card, also when the card is shared or still being sent", async () => {
    const s = setupBot();
    await s.botService.start();
    await flushAsync();
    const reply = (text: string) => s.approvalService.createPendingAction({
      actionType: "send_email", previewText: text,
      payload: { accountSlug: "home", to: "ada@friends.test", inReplyTo: "<1@mail.test>", text, autoDraft: text },
    });
    const bot = s.botService as unknown as {
      sendPendingActionPrompt(chatId: number, action: PendingActionRow): Promise<void>;
      sendGroupedPendingActionsPrompt(chatId: number, groupId: string, actions: PendingActionRow[]): Promise<void>;
    };
    const cardOf = (id: string) =>
      s.database.sqlite.prepare("SELECT message_id FROM action_cards WHERE action_id = ?").pluck().get(id) as number;
    const press = (data: string, message_id: number) => s.bot.handleUpdate({
      update_id: message_id,
      callback_query: {
        id: `cb_${message_id}`, chat_instance: "test", data, from: { id: 42, is_bot: false, first_name: "Test" },
        message: { message_id, date: 1, chat: { id: 42, type: "private", first_name: "Test" }, text: "Card" },
      },
    });
    const sent = vi.fn(async () => ({ ok: true }));
    const saved = vi.fn(async () => ({ ok: true }));
    s.approvalService.registerHandler("send_email", sent);
    s.approvalService.registerHandler("save_memory", saved);

    const old = reply("Old draft");
    const note = s.approvalService.createPendingAction({
      actionType: "save_memory", payload: { title: "Fence" }, previewText: "Fence is blue",
    });
    const groupId = s.approvalService.assignGroupToActions([old.id, note.id]);
    await bot.sendGroupedPendingActionsPrompt(42, groupId, s.approvalService.listGroupActions(groupId));
    const shared = cardOf(old.id);
    const current = reply("New draft");
    s.approvalService.supersedeEmailDrafts(current);
    const edit = () => s.calls.filter((c) => c.method === "editMessageText" && c.payload.message_id === shared).at(-1);
    await vi.waitFor(() => expect(edit()).toBeTruthy(), { timeout: 3000 });
    expect(JSON.stringify(edit()!.payload)).toContain("Fence is blue");
    expect(JSON.stringify(edit()!.payload)).not.toContain("Old draft");
    const markup = JSON.stringify(edit()!.payload.reply_markup);
    expect(markup).not.toContain(old.id);
    await press(/grp_all:[^"]+/.exec(markup)![0], shared);
    expect(saved).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();

    // Replaced before Telegram had the card: nothing else changes afterwards, and it still goes
    const newest = reply("Newest draft");
    s.approvalService.supersedeEmailDrafts(newest);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await bot.sendPendingActionPrompt(42, current);
    const late = cardOf(current.id);
    expect(late).toBeGreaterThan(0);
    await vi.waitFor(() => expect(
      s.calls.some((c) => c.method === "deleteMessage" && c.payload.message_id === late)
    ).toBe(true), { timeout: 3000 });

    // Showing the original wording is not an edit: a newer draft still replaces it
    const styled = s.approvalService.updatePendingAction(newest.id, {
      ...JSON.parse(newest.payloadJson), originalText: "Raw wording",
    }, newest.previewText)!;
    await press(`rp_orig:${styled.id}`, 5000);
    expect(JSON.parse(s.approvalService.getAction(styled.id)!.payloadJson).text).toBe("Raw wording");
    s.approvalService.supersedeEmailDrafts(reply("Last draft"));
    expect(s.approvalService.getAction(styled.id)?.status).toBe("rejected");
    await s.botService.stop();
  });

  it("triages the opted-in mailbox locally and shows its alerts only in a requested briefing", async () => {
    let read = false;
    const sendMessage = vi.fn();
    const s = setupBot({
      emailTransport: {
        testConnection: vi.fn(),
        sendMessage,
        fetchMessages: async (account) => {
          const mail = {
            uid: 7, fromAddr: "team@example.test", toAddrs: account.emailAddress,
            subject: "Review", textBody: "Puoi verificare il preventivo?",
            sentAt: "2026-03-02T10:00:00Z", isRead: read, isFlagged: false,
          };
          if (account.slug !== "fifth") return [mail];
          return [
            { ...mail, subject: "Approval", sentAt: "2026-03-01T10:00:00Z" },
            { ...mail, uid: 8, subject: "Scadenza", textBody: "" },
            { ...mail, uid: 9, subject: "Flagged", textBody: "", isFlagged: true },
            { ...mail, uid: 10, subject: "Newsletter", textBody: "News" },
          ];
        },
      },
    });
    for (const slug of ["one", "two", "three", "four", "fifth"]) {
      const account = s.emailService.addAccount({
        slug, emailAddress: slug + "@example.test", username: slug,
        imapHost: "imap.example.test", smtpHost: "smtp.example.test", password: "fixture",
      });
      if (slug === "fifth") s.database.setSetting(`email_triage:${account.id}`, "[]");
    }
    await s.botService.start();
    await flushAsync();
    s.calls.length = 0;
    const results = await s.emailService.syncAllAccounts();
    expect(results).toHaveLength(5);
    expect(results.every((r) => !("error" in r))).toBe(true);
    await s.emailService.syncAccount("fifth");
    const alerts = s.emailService.listBriefingEmails().filter((m) => m.priority);
    expect(alerts.map((m) => m.subject).sort()).toEqual(["Approval", "Flagged", "Scadenza"]);
    expect(alerts.every((m) => m.accountSlug === "fifth")).toBe(true);
    expect(s.emailService.listEmails()).toHaveLength(8);
    expect(s.calls.filter(isSendCall)).toHaveLength(0);

    await s.bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 11, date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Test" },
        from: { id: 42, is_bot: false, first_name: "Test" },
        text: "/briefing", entities: [{ type: "bot_command", offset: 0, length: 9 }],
      },
    });
    const briefing = s.calls.filter(isSendCall).map(callText).join("");
    expect(briefing).toContain("🔔 [fifth]");
    expect(briefing).toContain("Approval");
    expect(briefing).not.toContain("preventivo");
    read = true;
    await s.emailService.syncAccount("fifth");
    expect(s.emailService.listBriefingEmails().some((m) => m.priority)).toBe(false);
    expect(s.brainCalls).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
    await s.botService.stop();
  });

  it("auto-enables topics, opens Reminders + followed project topics, routes notifications, and scopes messages inside project topics", async () => {
    const s = setupBot({ initialTopicsEnabled: false, allowSetMySettings: true });

    // Register and link shop-app so it is a currently followed project
    const shop = s.codexService.registerProject({
      slug: "shop-app",
      name: "Shop App",
      rootPath: s.shopRoot,
    });
    const groupConv = s.conversationService.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-1001",
      chatType: "group",
      title: "Shop Dev Team",
    });
    s.conversationService.linkConversationToProject({
      projectId: shop.id,
      conversationId: groupConv.id,
    });

    await s.botService.start();
    // The pinned banner waits for the Git snapshot and the project's session list.
    await vi.waitFor(() => {
      expect(s.topicsService.getTopicByKey(42, projectTopicKey("shop-app"))?.pinnedMessageId).toBeTruthy();
    });

    // Auto-enabled via setMySettings with sidebar enabled & allows_users_to_create_topics: false
    expect(await s.botService.openProjectTopicForOwner(shop)).toMatchObject({ created: false, topicName: "📂 Shop App" });
    expect(
      s.calls.some(
        (c) =>
          c.method === "setMySettings" &&
          c.payload.has_topics_enabled === true &&
          c.payload.has_topic_sidebar === true &&
          c.payload.allows_users_to_create_topics === false
      )
    ).toBe(true);
    const generalTopic = s.topicsService.getGeneralTopic(42)!;
    const remindersTopic = s.topicsService.getTopicByKey(42, "reminders")!;
    const alertsTopic = s.topicsService.getTopicByKey(42, "alerts")!;
    const jobsTopic = s.topicsService.getTopicByKey(42, "jobs")!;
    const shopTopic = s.topicsService.getTopicByKey(42, projectTopicKey("shop-app"))!;
    expect(generalTopic).not.toBeNull();
    expect(remindersTopic).not.toBeNull();
    expect(jobsTopic).not.toBeNull();
    expect(shopTopic).not.toBeNull();
    expect(generalTopic.name).toBe(GENERAL_TOPIC_NAME);
    expect(remindersTopic.name).toBe(REMINDERS_TOPIC_NAME);
    expect(alertsTopic.name).toBe(ALERTS_TOPIC_NAME);
    expect(jobsTopic.name).toBe(JOBS_TOPIC_NAME);
    expect(jobsTopic.pinnedMessageId).not.toBeNull();
    expect(shopTopic.name).toBe("📂 Shop App");
    expect(shopTopic.pinnedMessageId).not.toBeNull();

    // Linking a second project auto-opens its subtopic immediately
    const other = s.codexService.registerProject({
      slug: "other-app",
      name: "Other App",
      rootPath: s.otherRoot,
    });
    const waConv = s.conversationService.getOrCreateConversation({
      source: "whatsapp",
      externalId: "123@g.us",
      chatType: "group",
      title: "Other Chat",
    });
    s.conversationService.linkConversationToProject({
      projectId: other.id,
      conversationId: waConv.id,
    });
    await flushAsync();
    const otherTopic = s.topicsService.getTopicByKey(42, projectTopicKey("other-app"))!;
    expect(otherTopic).not.toBeNull();
    expect(otherTopic.name).toBe("📂 Other App");

    // 1. Scheduled reminder alert -> Reminders subtopic
    s.calls.length = 0;
    const reminder = s.memoryService.reminders.create({
      title: "Pay invoice",
      dueAt: new Date().toISOString(),
    });
    await s.botService.sendReminderAlert(reminder);
    const remSend = s.calls.find((c) => isSendCall(c) && callText(c).includes("Pay invoice"));
    expect(remSend?.payload.message_thread_id).toBe(remindersTopic.threadId);

    // 2. Attention follow-up alert -> Alerts subtopic
    s.calls.length = 0;
    await s.botService.sendAttentionNotification({
      itemId: "att_1",
      kind: "followup",
      reason: "question",
      priority: "normal",
      silent: false,
      platform: "WhatsApp",
      conversation: waConv,
      senderName: "Luca",
      messages: [{ senderName: "Luca", content: "Ci sei alle 18?", sentAt: new Date().toISOString() }],
      summary: "Chiede se ci sei alle 18",
      waitingMs: 3600_000,
    });
    const attSend = s.calls.find((c) => isSendCall(c) && callText(c).includes("Still unanswered"));
    expect(attSend?.payload.message_thread_id).toBe(alertsTopic.threadId);

    // 3. Context alert -> Alerts subtopic
    s.calls.length = 0;
    await s.botService.sendContextNotification({
      conversation: waConv,
      platform: "WhatsApp",
      alerts: [
        {
          text: "Deadline Friday",
          needsReply: false,
          message: {
            id: "m1",
            conversationId: waConv.id,
            externalMsgId: null,
            role: "member",
            senderId: null,
            senderName: "Sara",
            contact: { id: "/book/sara.vcf", name: "Sara Rossi", organization: "Studio" },
            content: "Consegna venerdi",
            metadataJson: null,
            sentAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
          },
        },
      ],
      actions: [],
      groupId: null,
      attentionItemId: null,
    });
    const ctxSend = s.calls.find((c) => isSendCall(c) && callText(c).includes("Deadline Friday"));
    expect(ctxSend?.payload.message_thread_id).toBe(alertsTopic.threadId);
    expect(callText(ctxSend!)).toContain("Sara Rossi (Studio)");
    expect(callText(ctxSend!)).not.toContain("sara.vcf");

    // 4. Project triage notification -> Shop App subtopic
    s.calls.length = 0;
    await s.botService.sendTriageNotification({
      verdict: "notify_only",
      project: shop,
      conversation: groupConv,
      summary: "Checkout throws 500",
      reason: "bug",
      groupId: null,
      actions: [],
      messageCount: 1,
      windowStartedAt: new Date().toISOString(),
      replyMessage: null,
      attentionItemId: null,
    });
    const triSend = s.calls.find((c) => isSendCall(c) && callText(c).includes("Checkout throws 500"));
    expect(triSend?.payload.message_thread_id).toBe(shopTopic.threadId);

    // 5. Codex completion for project -> Shop App subtopic; host -> Generale subtopic
    s.calls.length = 0;
    await s.botService.sendCodexCompletion({
      kind: "failed",
      projectSlug: "shop-app",
      sessionId: "cdx_1",
      title: "Fix Stripe",
      error: "boom",
    });
    const cxProjSend = s.calls.find((c) => isSendCall(c) && callText(c).includes("Fix Stripe"));
    expect(cxProjSend?.payload.message_thread_id).toBe(shopTopic.threadId);

    s.calls.length = 0;
    await s.botService.sendCodexCompletion({
      kind: "failed",
      projectSlug: "host",
      sessionId: "cdx_2",
      title: "Check disk",
      error: "boom",
    });
    const cxHostSend = s.calls.find((c) => isSendCall(c) && callText(c).includes("Check disk"));
    expect(cxHostSend?.payload.message_thread_id).toBe(generalTopic.threadId);

    // 6. Writing directly inside Shop App subtopic scopes brain automatically (no /project needed!)
    s.calls.length = 0;
    s.brainCalls.length = 0;
    await s.bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Edoardo" },
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        message_thread_id: shopTopic.threadId,
        is_topic_message: true,
        text: "Why is checkout failing?",
      },
    });
    await flushAsync(50);

    expect(s.brainCalls).toHaveLength(1);
    expect(s.brainCalls[0].projectMode?.project.slug).toBe("shop-app");
    expect(s.brainCalls[0].externalId).toBe("42:project:shop-app");
    const replyInTopic = s.calls.find(
      (c) => isSendCall(c) && callText(c).includes("Handled: Why is checkout failing?")
    );
    expect(replyInTopic?.payload.message_thread_id).toBe(shopTopic.threadId);
    // Inside a project topic, no redundant 📂 shop-app prefix
    expect(callText(replyInTopic!)).not.toContain("📂");

    // 7. Writing inside Reminders subtopic uses reminders conversation and stays in Reminders topic
    s.calls.length = 0;
    s.brainCalls.length = 0;
    await s.bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Edoardo" },
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        message_thread_id: remindersTopic.threadId,
        is_topic_message: true,
        text: "What reminders do I have?",
      },
    });
    await flushAsync(50);

    expect(s.brainCalls).toHaveLength(1);
    expect(s.brainCalls[0].projectMode).toBeUndefined();
    expect(s.brainCalls[0].externalId).toBe("42:topic:reminders");
    const remReply = s.calls.find(
      (c) => isSendCall(c) && callText(c).includes("Handled: What reminders do I have?")
    );
    expect(remReply?.payload.message_thread_id).toBe(remindersTopic.threadId);

    // 8. /exit inside a project subtopic keeps the topic always open
    s.calls.length = 0;
    await s.bot.handleUpdate({
      update_id: 3,
      message: {
        message_id: 12,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Edoardo" },
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        message_thread_id: shopTopic.threadId,
        is_topic_message: true,
        text: "/exit",
        entities: [{ offset: 0, length: 5, type: "bot_command" }],
      },
    });
    await flushAsync();
    expect(s.topicsService.getTopicByKey(42, projectTopicKey("shop-app"))).not.toBeNull();
    const exitReply = s.calls.find(
      (c) => isSendCall(c) && callText(c).includes("stays open")
    );
    expect(exitReply?.payload.message_thread_id).toBe(shopTopic.threadId);

    // 9. /project shop-app from General chat replies with a deep link to the open subtopic
    s.calls.length = 0;
    await s.bot.handleUpdate({
      update_id: 4,
      message: {
        message_id: 13,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Edoardo" },
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        text: "/project shop-app",
        entities: [{ offset: 0, length: 8, type: "bot_command" }],
      },
    });
    await flushAsync();
    const projReply = s.calls.find(
      (c) => isSendCall(c) && callText(c).includes("already open")
    );
    expect(projReply?.payload.message_thread_id).toBeUndefined();
    expect(JSON.stringify(projReply?.payload.reply_markup)).toContain(
      `https://t.me/toro_test_bot/${shopTopic.threadId}`
    );

    // 10. Normal message inside Generale subtopic stays in Generale (never leaks into projects or opens new topics)
    s.calls.length = 0;
    s.brainCalls.length = 0;
    await s.bot.handleUpdate({
      update_id: 5,
      message: {
        message_id: 14,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Edoardo" },
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        message_thread_id: generalTopic.threadId,
        is_topic_message: true,
        text: "Ciao Toro, come va?",
      },
    });
    await flushAsync(50);
    expect(s.calls.some((c) => c.method === "createForumTopic")).toBe(false);
    expect(s.brainCalls).toHaveLength(1);
    expect(s.brainCalls[0].projectMode).toBeUndefined();
    expect(s.brainCalls[0].externalId).toBe("42");
    const generalReply = s.calls.find(
      (c) => isSendCall(c) && callText(c).includes("Handled: Ciao Toro, come va?")
    );
    expect(generalReply?.payload.message_thread_id).toBe(generalTopic.threadId);

    // 11. /clear clears ONLY the single topic; /clear all clears General + Reminders + projects
    const genConv = s.conversationService.getOrCreateConversation({
      source: "telegram_bot",
      externalId: "42",
      chatType: "bot",
      title: "Toro Private Bot",
    });
    const projConv = s.conversationService.getOrCreateConversation({
      source: "telegram_bot",
      externalId: "42:project:shop-app",
      chatType: "bot",
      title: "Project shop-app",
    });
    s.conversationService.appendMessage({ conversationId: genConv.id, role: "user", content: "gen msg" });
    s.conversationService.appendMessage({ conversationId: projConv.id, role: "user", content: "proj msg" });

    // /clear inside shop-app only clears shop-app, leaving Generale untouched
    await s.bot.handleUpdate({
      update_id: 6,
      message: {
        message_id: 15,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Edoardo" },
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        message_thread_id: shopTopic.threadId,
        is_topic_message: true,
        text: "/clear",
        entities: [{ offset: 0, length: 6, type: "bot_command" }],
      },
    });
    await flushAsync();
    expect(s.conversationService.getMessages(projConv.id)).toHaveLength(0);
    expect(s.conversationService.getMessages(genConv.id)).toHaveLength(1);

    // /clear all clears every topic's context
    s.conversationService.appendMessage({ conversationId: projConv.id, role: "user", content: "proj msg 2" });
    await s.bot.handleUpdate({
      update_id: 7,
      message: {
        message_id: 16,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Edoardo" },
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        message_thread_id: generalTopic.threadId,
        is_topic_message: true,
        text: "/clear all",
        entities: [{ offset: 0, length: 6, type: "bot_command" }],
      },
    });
    await flushAsync();
    expect(s.conversationService.getMessages(genConv.id)).toHaveLength(0);
    expect(s.conversationService.getMessages(projConv.id)).toHaveLength(0);

    // 12. Brain tool `open_project_topic` opens a project's subtopic directly from natural language
    const registry = new ToolRegistry(withOperations({
      conversationService: s.conversationService,
      memoryService: s.memoryService,
      emailService: new EmailService(s.database, new ApprovalService(s.database), createLogger("silent")),
      codexService: s.codexService,
      approvalService: new ApprovalService(s.database),
      projectModeService: s.projectModeService,
      openProjectTopic: (project) => s.botService.openProjectTopicForOwner(project),
    }));
    const opened = (await registry.invoke(
      "open_project_topic",
      { project: "shop-app" },
      { source: "brain", createdPendingActions: [], spawnedCodexTasks: [] }
    )) as { ok: boolean; data: { status: string; projectSlug: string; topicUrl: string | null } };
    expect(opened.ok).toBe(true);
    expect(opened.data.status).toBe("opened");
    expect(opened.data.projectSlug).toBe("shop-app");
    expect(opened.data.topicUrl).toBe(`https://t.me/toro_test_bot/${shopTopic.threadId}`);
  });

  it("recreates a deleted topic automatically when Telegram reports message thread not found", async () => {
    const staleThreadIds = new Set<number>();
    const s = setupBot({ initialTopicsEnabled: true, staleThreadIds });
    await s.botService.start();
    await flushAsync();

    const original = s.topicsService.getTopicByKey(42, "reminders")!;
    expect(original).not.toBeNull();

    // Simulate Edoardo manually deleting the Reminders topic in Telegram
    staleThreadIds.add(original.threadId);
    s.calls.length = 0;

    const reminder = s.memoryService.reminders.create({
      title: "Call dentist",
      dueAt: new Date().toISOString(),
    });
    await s.botService.sendReminderAlert(reminder);

    const recreated = s.topicsService.getTopicByKey(42, "reminders")!;
    expect(recreated.threadId).not.toBe(original.threadId);
    const delivered = s.calls.find(
      (c) =>
        isSendCall(c) &&
        callText(c).includes("Call dentist") &&
        c.payload.message_thread_id === recreated.threadId
    );
    expect(delivered).toBeDefined();
  });

  it("shows pending approvals in the ⚙️ Jobs dashboard and updates proposal cards in-place on approve/reject", async () => {
    const s = setupBot({ initialTopicsEnabled: true });
    s.approvalService.registerHandler("save_memory", async (payload) => ({ saved: payload.title }));
    await s.botService.start();
    await flushAsync();

    const jobsTopic = s.topicsService.getTopicByKey(42, "jobs")!;
    expect(jobsTopic).not.toBeNull();
    expect(jobsTopic.pinnedMessageId).not.toBeNull();

    // Create two pending actions -> syncJobsTopicDashboard shows them with inline Approve/Reject buttons
    const act1 = s.approvalService.createPendingAction({
      actionType: "save_memory",
      payload: { title: "Stripe key rotation" },
      previewText: "Remember to rotate Stripe keys",
    });
    const act2 = s.approvalService.createPendingAction({
      actionType: "save_memory",
      payload: { title: "Ignore me" },
      previewText: "Temporary draft note",
    });

    s.calls.length = 0;
    await s.botService.syncJobsTopicDashboard(42);
    const dashEdit = s.calls.find(
      (c) => c.method === "editMessageText" && c.payload.message_id === jobsTopic.pinnedMessageId
    );
    expect(dashEdit).toBeDefined();
    expect(callText(dashEdit!)).toContain("Pending approval");
    expect(callText(dashEdit!)).toContain("Remember to rotate Stripe keys");
    expect(JSON.stringify(dashEdit?.payload.reply_markup)).toContain(`jobs:ok:${act1.id}`);
    expect(JSON.stringify(dashEdit?.payload.reply_markup)).toContain(`jobs:no:${act1.id}`);

    // Approving act1 directly from the ⚙️ Jobs dashboard executes it and updates the dashboard in-place
    s.calls.length = 0;
    await s.bot.handleUpdate({
      update_id: 20,
      callback_query: {
        id: "cb_jobs_ok",
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        chat_instance: "inst",
        data: `jobs:ok:${act1.id}`,
        message: {
          message_id: jobsTopic.pinnedMessageId!,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 42, type: "private", first_name: "Edoardo" },
          message_thread_id: jobsTopic.threadId,
          is_topic_message: true,
          text: "Jobs dashboard",
        },
      },
    });
    await flushAsync();
    expect(s.approvalService.getAction(act1.id)?.status).toBe("executed");
    const toastOk = s.calls.find((c) => c.method === "answerCallbackQuery");
    expect(String(toastOk?.payload.text)).toContain("Approved");
    // No separate clutter reply message sent; dashboard was edited in-place
    expect(s.calls.filter(isSendCall)).toHaveLength(0);
    expect(s.calls.some((c) => c.method === "editMessageText")).toBe(true);

    // Rejecting act2 from its proposal card edits the card in-place and removes buttons (no "Cancelled action act_..." spam)
    s.calls.length = 0;
    await s.bot.handleUpdate({
      update_id: 21,
      callback_query: {
        id: "cb_act_no",
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        chat_instance: "inst",
        data: `act_no:${act2.id}`,
        message: {
          message_id: 555,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 42, type: "private", first_name: "Edoardo" },
          text: "⏳ Save Memory\n\nTemporary draft note\n\n(Tap a button or reply naturally in chat.)",
        },
      },
    });
    await flushAsync();
    expect(s.approvalService.getAction(act2.id)?.status).toBe("rejected");
    expect(s.calls.filter(isSendCall)).toHaveLength(0);
    const cardEdit = s.calls.find((c) => c.method === "editMessageText" && c.payload.message_id === 555);
    expect(cardEdit).toBeDefined();
    expect(callText(cardEdit!)).toContain("❌ **Rejected**");
    expect(callText(cardEdit!)).not.toContain("(Tap a button");
    expect((cardEdit?.payload.reply_markup as { inline_keyboard?: unknown[] })?.inline_keyboard).toEqual([]);

    // Tapping the ⚙️ Jobs bottom button inside the Jobs topic sends the live jobs view without calling the brain
    s.calls.length = 0;
    s.brainCalls.length = 0;
    await s.bot.handleUpdate({
      update_id: 22,
      message: {
        message_id: 600,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 42, type: "private", first_name: "Edoardo" },
        from: { id: 42, is_bot: false, first_name: "Edoardo" },
        message_thread_id: jobsTopic.threadId,
        is_topic_message: true,
        text: TOPIC_BUTTONS.jobs,
      },
    });
    await flushAsync();
    expect(s.brainCalls).toHaveLength(0);
    const jobsSnap = s.calls.find(
      (c) => isSendCall(c) && callText(c).includes("Toro activity") && c.payload.message_thread_id === jobsTopic.threadId
    );
    expect(jobsSnap).toBeDefined();
  });

  it("falls back cleanly to single-chat mode when Threaded Mode is disabled", async () => {
    const s = setupBot({ initialTopicsEnabled: false, allowSetMySettings: false });
    await s.botService.start();
    await flushAsync();

    expect(await s.botService.syncOwnerTopics()).toEqual({
      general: null, reminders: null, alerts: null, jobs: null, projects: [],
    });
    expect(s.topicsService.listTopics(42)).toEqual([]);

    s.calls.length = 0;
    const reminder = s.memoryService.reminders.create({
      title: "Fallback reminder",
      dueAt: new Date().toISOString(),
    });
    await s.botService.sendReminderAlert(reminder);

    const sent = s.calls.find(
      (c) => isSendCall(c) && callText(c).includes("Fallback reminder")
    );
    expect(sent).toBeDefined();
    expect(sent?.payload.message_thread_id).toBeUndefined();
  });

  /** Started bot whose API refuses every message that `refuse` matches. `errors` is what Toro logged. */
  async function botRefusing(refuse: RegExp) {
    const s = setupBot();
    const errors: string[] = [];
    const { logger } = (s.botService as unknown as { deps: { logger: { error: (...args: unknown[]) => void } } }).deps;
    logger.error = (_data, message) => { errors.push(String(message)); };
    s.bot.api.config.use(async (prev, method, payload, signal) =>
      isSendCall({ method, payload: payload as never }) && refuse.test(callText({ method, payload: payload as never }))
        ? { ok: false, error_code: 403, description: "Forbidden" } as never
        : prev(method, payload, signal));
    await s.botService.start();
    await flushAsync();
    s.calls.length = 0;
    let update = 0;
    const write = async (text: string, threadId?: number) => {
      await s.bot.handleUpdate({ update_id: ++update, message: {
        message_id: update, date: 1, text, from: { id: 42, is_bot: false, first_name: "Test" }, chat: { id: 42, type: "private", first_name: "Test" },
        entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0].length }] : [],
        ...(threadId !== undefined ? { message_thread_id: threadId, is_topic_message: true as const } : {}),
      } });
      await flushAsync();
    };
    return { ...s, errors, write };
  }

  it.each(["/context", "ctx_view", "ctx_refresh"])("reports a failed context refresh once via %s", async (entry) => {
    const s = await botRefusing(/never/);
    const deps = (s.botService as unknown as { deps: TelegramBotDeps }).deps;
    const completeStructured = vi.fn().mockRejectedValue(new Error("private provider details"));
    deps.linkService = new LinkService(s.database, s.conversationService, s.codexService);
    deps.chatContextService = new ChatContextService(
      deps.config, s.database, s.conversationService,
      { name: "test", healthCheck: vi.fn(), completeStructured },
      s.approvalService, new ImportanceRulesStore(s.database), deps.logger
    );
    const { id } = s.conversationService.getOrCreateConversation({
      source: "telegram_user", externalId: "555", title: "Launch", chatType: "group",
    });
    s.conversationService.setConversationContext(id, { context: "Stale summary" });
    s.conversationService.appendMessage({ conversationId: id, role: "member", content: "News" });

    if (entry === "/context") {
      await s.write("/context Launch", 17);
    } else {
      await s.bot.handleUpdate({ update_id: 1, callback_query: {
        id: "cb", from: { id: 42, is_bot: false, first_name: "Test" }, chat_instance: "x", data: `${entry}:${id}`,
        message: { message_id: 5, date: 1, chat: { id: 42, type: "private", first_name: "Test" }, text: "Context" },
      } } as never);
    }

    expect(completeStructured).toHaveBeenCalledOnce();
    const replies = s.calls.filter(isSendCall);
    expect(replies.map(callText)).toEqual([
      entry === "/context" ? "Chat context refresh failed." : "Action error: Chat context refresh failed.",
    ]);
    if (entry === "/context") expect(replies[0].payload.message_thread_id).toBe(17);
    expect(JSON.stringify(replies)).not.toMatch(/Stale summary|private provider details/);
  });

  it("logs a Codex or mail outcome it cannot deliver, instead of stopping Toro", async () => {
    const s = await botRefusing(/error/i);
    vi.spyOn(s.codexService, "startSession").mockRejectedValue(new Error("no such folder"));
    vi.spyOn(s.codexService, "continueSession").mockRejectedValue(new Error("no such session"));
    vi.spyOn(s.emailService, "syncAllAccounts").mockRejectedValue(new Error("offline"));
    await s.write("/codex host hello");
    await s.write("/reply cdx_1 go on");
    await s.write("/emails");
    expect(s.errors).toEqual([
      "Could not report a Codex run in Telegram", "Could not report a Codex run in Telegram", "Could not show the synced emails",
    ]);
  });

  it("does not call a finished Codex run failed when its result cannot be delivered", async () => {
    const s = await botRefusing(/Codex finished/);
    const finished = Promise.resolve({ session: { id: "cdx_1" }, exitCode: 0, responseText: "done", gitDiffStat: null });
    s.brainService.handleMessage.mockResolvedValueOnce({
      conversationId: "conv_mock", reply: "Started", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null,
      spawnedCodexTasks: [{ label: "host: hello", promise: finished }], linkRequests: [],
    } as never);
    await s.write("start it");
    expect(s.errors).toEqual(["Could not report a Codex run in Telegram"]);
    expect(s.calls.filter(isSendCall).map(callText).join()).not.toContain("failed");
  });

  it("asks Telegram for messages again after it was refused, until it is stopped", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const s = setupBot({ initialTopicsEnabled: false, allowSetMySettings: false });
      const start = vi.mocked(s.bot.start).mockRejectedValue(new Error("409: Conflict: terminated by other getUpdates request"));
      await s.botService.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(start).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(start).toHaveBeenCalledTimes(2);
      await s.botService.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells how a Codex run ended also when the reply that announced it was lost", async () => {
    const s = await botRefusing(/^Started$/);
    const finished = Promise.resolve({ session: { id: "cdx_1" }, exitCode: 0, responseText: "all green", gitDiffStat: null });
    s.brainService.handleMessage.mockResolvedValueOnce({
      conversationId: "conv_mock", reply: "Started", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null,
      spawnedCodexTasks: [{ label: "host: hello", promise: finished }], linkRequests: [],
    } as never);
    await s.write("start it");
    expect(s.calls.filter(isSendCall).map(callText).join("\n")).toContain("all green");
  });

  it.each(["brain", "send"])("restores attachments only after a brain failure (%s fails)", async (failure) => {
    const s = await botRefusing(failure === "send" ? /^Handled: process/ : /never/);
    if (failure === "brain") s.brainService.handleMessage.mockRejectedValueOnce(new Error("brain offline"));
    s.bot.api.config.use(async (prev, method, payload, signal) =>
      method === "getFile" ? { ok: true, result: { file_path: "documents/test.txt" } } as never
        : prev(method, payload, signal));
    const upload = (id: number, caption?: string) => s.bot.handleUpdate({
      update_id: id, message: {
        message_id: id, date: 1, caption, from: { id: 42, is_bot: false, first_name: "Test" },
        chat: { id: 42, type: "private", first_name: "Test" },
        document: { file_id: String(id), file_unique_id: String(id), file_name: `${id}.txt` },
      },
    });
    vi.stubGlobal("fetch", async () => new Response("test file"));
    try {
      await upload(10);
      await upload(11, "process");
    } finally {
      vi.unstubAllGlobals();
    }
    await vi.waitFor(() => expect(s.errors).toContain("Failed handling Telegram text message"));
    await s.write("next");
    const calls = s.brainService.handleMessage.mock.calls;
    expect(calls).toHaveLength(2);
    const attachments = calls[0][0].attachments;
    expect(attachments?.map(a => a.fileName)).toEqual([
      expect.stringMatching(/^\d{8}-\d{6}-10\.txt$/), expect.stringMatching(/^\d{8}-\d{6}-11\.txt$/),
    ]);
    expect(calls[1][0].attachments).toEqual(failure === "brain" ? attachments : []);
  });

  it("runs topics independently and restores a cancelled queued upload only to its own topic", async () => {
    const s = await botRefusing(/never/);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    s.brainService.handleMessage.mockImplementationOnce(async input => {
      input.onStatus?.({ type: "tool_start", step: 1, name: "read_messages", args: { query: "Test chat" } });
      input.onStatus?.({ type: "tool_end", step: 1, name: "read_messages", ok: true, durationMs: 1 });
      await gate;
      return { conversationId: "c", reply: "Finished", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null,
        spawnedCodexTasks: [], linkRequests: [] };
    });
    const texts = () => s.brainService.handleMessage.mock.calls.map(([input]) => input.text);
    try {
      await s.write("Hold", 7);
      const edits = s.calls.filter(c => c.method === "editMessageText" && callText(c).includes("Test chat"));
      expect(edits.map(callText)).toEqual([expect.stringContaining("Reading messages"), expect.stringContaining("Read messages")]);
      expect(edits[0].payload.message_id).toBe(edits[1].payload.message_id);
      s.bot.api.config.use(async (prev, method, payload, signal) =>
        method === "getFile" ? { ok: true, result: { file_path: "documents/test.txt" } } as never
          : prev(method, payload, signal));
      vi.stubGlobal("fetch", async () => new Response("test file"));
      await s.bot.handleUpdate({ update_id: 50, message: {
        message_id: 50, date: 1, caption: "Queued file", is_topic_message: true, message_thread_id: 7,
        chat: { id: 42, type: "private", first_name: "Test" }, from: { id: 42, is_bot: false, first_name: "Test" },
        document: { file_id: "file", file_unique_id: "file", file_name: "test.txt" },
      } });
      await s.write("/jobs", 7);
      const jobs = s.calls.filter(isSendCall).at(-1)!;
      const keys = jobs.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
      const cancel = keys.inline_keyboard.flat().find(b => b.text.includes("Queued file"))!;
      expect(cancel.callback_data).toMatch(/^jobs:cancel:job_/);
      await s.write(`/cancel ${cancel.callback_data.split(":")[2]}`, 7);
      await s.write("Next", 7);
      await s.write("Independent", 8);
      expect(texts()).toEqual(["Hold", "Independent"]);
      expect(s.brainCalls[0].attachments).toEqual([]);
      expect(s.calls.find(c => callText(c) === "Handled: Independent")?.payload.message_thread_id).toBe(8);
    } finally {
      vi.unstubAllGlobals();
      release();
      await flushAsync();
      await s.botService.stop();
    }
    expect(texts()).toEqual(["Hold", "Independent", "Next"]);
    expect(s.brainCalls[1].attachments?.map(a => a.fileName)).toEqual([expect.stringMatching(/-test\.txt$/)]);
    expect(s.calls.find(c => callText(c) === "Handled: Next")?.payload.message_thread_id).toBe(7);
    expect(s.errors).toEqual([]);
  });

  it("goes on with the next message after one that could not even start", async () => {
    const s = await botRefusing(/never/);
    const inner = s.botService as unknown as { brainTurnTarget: () => unknown };
    vi.spyOn(inner, "brainTurnTarget").mockImplementationOnce(() => { throw new Error("database is locked"); });
    let release = () => {};
    s.brainService.handleMessage.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { conversationId: "c", reply: "second", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null, spawnedCodexTasks: [], linkRequests: [] };
    });
    await s.write("first");
    expect(s.errors).toEqual(["A Telegram request could not start"]);
    expect(s.calls.filter(isSendCall).map(callText).join("\n")).toContain("database is locked");
    await s.write("second");
    release();
    await flushAsync();
    expect(s.calls.filter(isSendCall).map(callText)).toContain("second");
  });

  it("takes a Codex prompt that starts on its own line", async () => {
    const s = await botRefusing(/never/);
    const start = vi.spyOn(s.codexService, "startSession").mockRejectedValue(new Error("not in a test"));
    const resume = vi.spyOn(s.codexService, "continueSession").mockRejectedValue(new Error("not in a test"));
    await s.write("/codex host\nFix the login\nand the tests");
    await s.write("/reply cdx_1\nGo on");
    await s.write("/codex host");
    expect(start.mock.calls).toEqual([[{ projectSlug: "host", prompt: "Fix the login\nand the tests" }]]);
    expect(resume.mock.calls).toEqual([[{ sessionId: "cdx_1", prompt: "Go on" }]]);
  });

  it("lists more projects than fit in one message", async () => {
    const s = await botRefusing(/never/);
    for (let i = 0; i < 60; i++) s.codexService.registerProject({ slug: `project-${i}`, rootPath: s.shopRoot });
    s.calls.length = 0;
    await s.write("/projects");
    const sent = s.calls.filter(isSendCall).map(callText);
    expect(sent.every((text) => text.length <= 4096)).toBe(true);
    for (let i = 0; i < 60; i++) expect(sent.join("\n")).toContain(`- project-${i} (`);
  });

  it("clears the alerts chat with all the others, and stays in it on /exit", async () => {
    const s = await botRefusing(/never/);
    const alerts = s.conversationService.getOrCreateConversation({
      source: "telegram_bot", externalId: "42:topic:alerts", chatType: "bot", title: "Alerts",
    });
    s.conversationService.appendMessage({ conversationId: alerts.id, role: "user", content: "who is waiting?" });
    const topic = (await s.topicsService.ensureAlertsTopic(s.bot.api, 42))!.topic;
    s.calls.length = 0;
    await s.write("/exit", topic.threadId);
    expect(s.calls.filter(isSendCall).map(callText).join()).toContain("fixed **🔔 Alerts** subtopic");
    expect(JSON.stringify(s.calls)).not.toContain("remove_keyboard");
    await s.write("/clear all");
    expect(s.conversationService.getMessages(alerts.id, 5)).toEqual([]);
  });

  describe("without a network when Toro starts", () => {
    const offline = () => new HttpError("Network request for 'getMe' failed!", new Error("ENOTFOUND"));
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    afterEach(() => { vi.useRealTimers(); });

    it("connects by itself once Telegram answers", async () => {
      const s = setupBot();
      const getMe = vi.spyOn(s.bot.api, "getMe").mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline());
      expect(await s.botService.start()).toBe(true);
      expect(s.botService.isReady()).toBe(false);
      expect(s.bot.start).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.bot.start).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.bot.start).toHaveBeenCalledTimes(1);
      expect(s.botService.isReady()).toBe(true);
      const asked = getMe.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(getMe).toHaveBeenCalledTimes(asked);
      await s.botService.stop();
    });

    it("does not come back after it was stopped", async () => {
      const s = setupBot();
      const getMe = vi.spyOn(s.bot.api, "getMe").mockRejectedValue(offline());
      await s.botService.start();
      await s.botService.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(getMe).toHaveBeenCalledTimes(1);
    });

    it("still reports a token that Telegram refuses", async () => {
      const s = setupBot();
      vi.spyOn(s.bot.api, "getMe").mockRejectedValue(new Error("401: Unauthorized"));
      await expect(s.botService.start()).rejects.toThrow("Unauthorized");
    });
  });
});

describe("files and progress of a project chat", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("gives up on a download that stalls", async () => {
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error));
    }));
    const api = { getFile: async () => ({ file_path: "documents/a.pdf" }) };
    await expect(downloadTelegramFile(api as never, "123:TEST", "file", 20)).rejects.toThrow(/timeout/i);
  });

  it("shows the last five steps of a worker", async () => {
    const edits: string[] = [];
    const api = {
      sendMessage: async () => ({ message_id: 1 }),
      editMessageText: async (_chat: number, _id: number, text: string) => { edits.push(text); },
      deleteMessage: async () => true,
    };
    const progress = createWorkerProgressReporter(api as never, 42, { minEditIntervalMs: 0 });
    for (let i = 1; i <= 8; i++) progress.update("host: hello", `step ${i}`);
    await vi.waitFor(() => expect(edits).toHaveLength(1));
    expect(edits[0].match(/step \d/g)).toEqual(["step 4", "step 5", "step 6", "step 7", "step 8"]);
    await progress.finish("host: hello");
  });
});
