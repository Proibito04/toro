import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bot, InlineKeyboard, Keyboard } from "grammy";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import type { PendingActionRow, ReminderRow } from "../db/schema.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { BrainService } from "../services/brain.service.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { EmailService } from "../services/email.service.js";
import type { MemoryService } from "../services/memory.service.js";
import {
  platformLabel,
  platformOfSource,
  type LinkedResult,
  type LinkOutcome,
  type LinkRequestView,
  type LinkService,
} from "../services/link.service.js";
import type { TelegramUserService } from "../services/telegram-user.service.js";
import type { TriageNotification, TriageService } from "../services/triage.service.js";
import { describeMonitoredChats } from "../services/triage-queue.js";
import {
  JobTrackerService,
  formatJobsReport,
  type JobHandle,
  type PendingTriageWindowSummary,
} from "../services/job-tracker.service.js";
import type { McpHubService } from "../mcp/hub.service.js";
import type { Logger } from "../utils/logger.js";
import { chunkTelegramMessage, markdownToTelegramHtml } from "./formatters.js";
import type { Context } from "grammy";
import type { AttachmentService, StoredAttachment } from "../services/attachment.service.js";
import type { ProjectModeService } from "../services/project-mode.service.js";
import type { ProjectRow } from "../db/schema.js";
import {
  MediaGroupCollector,
  PendingAttachmentBuffer,
  TELEGRAM_MAX_DOWNLOAD_BYTES,
  buildProjectModeKeyboard,
  createWorkerProgressReporter,
  downloadTelegramFile,
  parseProjectModeShortcut,
  type IncomingTelegramFile,
} from "./project-mode.helpers.js";
import {
  extractToolTarget,
  formatTurnStatus,
  type TurnProgressState,
} from "./tool-status.js";

function readCodexDefaultConfig(): { model: string | null; reasoningEffort: string | null } {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), ".codex", "config.toml"), "utf8");
    const modelMatch = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
    const effortMatch = raw.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
    return {
      model: modelMatch ? modelMatch[1] : null,
      reasoningEffort: effortMatch ? effortMatch[1] : null,
    };
  } catch {
    return { model: null, reasoningEffort: null };
  }
}

export interface TelegramBotDeps {
  config: AppConfig;
  database: ToroDatabase;
  logger: Logger;
  brainService: BrainService;
  conversationService: ConversationService;
  memoryService: MemoryService;
  emailService: EmailService;
  codexService: CodexService;
  approvalService: ApprovalService;
  telegramUserService: TelegramUserService;
  linkService?: LinkService;
  mcpHub?: McpHubService;
  /** `/project <name>` mode: chat scoped to one project, with its own context and Codex workers */
  projectModeService?: ProjectModeService;
  /** Stores photos/files sent to the bot so the brain and Codex workers can use them */
  attachmentService?: AttachmentService;
  /** Live registry of active & recent jobs for `/jobs` and `/cancel` */
  jobTracker?: JobTrackerService;
  /** Optional triage service so `/jobs` can show monitored chats waiting to be triaged */
  triageService?: TriageService;
}

/**
 * The "/" menu Telegram shows for this bot. Telegram stores it server-side per bot token,
 * so it is overwritten on every start to keep it in step with the handlers registered below
 * (and to clear menus left by any other app that used the same token).
 */
export const TORO_BOT_COMMANDS: ReadonlyArray<{ command: string; description: string }> = [
  { command: "jobs", description: "See what Toro is currently doing" },
  { command: "cancel", description: "Cancel a running job (/cancel [job_id])" },
  { command: "project", description: "Enter project mode (/project <name>)" },
  { command: "exit", description: "Leave project mode" },
  { command: "clear", description: "Clear Toro's chat context (keeps Telegram messages)" },
  { command: "briefing", description: "Reminders, goals, unread emails, Codex sessions" },
  { command: "pending", description: "Pending permission requests" },
  { command: "codex", description: "Run Codex (/codex <project> <prompt>)" },
  { command: "reply", description: "Continue a Codex session (/reply <id> <prompt>)" },
  { command: "sessions", description: "Recent Codex sessions" },
  { command: "projects", description: "Registered projects" },
  { command: "emails", description: "Sync and show unread emails" },
  { command: "reminders", description: "Pending reminders" },
  { command: "goals", description: "Active goals" },
  { command: "memory", description: "Search memories (/memory <query>)" },
  { command: "chats", description: "Your Telegram chats" },
  { command: "wa", description: "Your WhatsApp chats" },
  { command: "link", description: "Link a chat to a project (/link <chat> | <project>)" },
  { command: "links", description: "Chat ⇄ project links" },
  { command: "unlink", description: "Remove a link (/unlink <link_id>)" },
  { command: "mcps", description: "Connected MCP servers" },
  { command: "model", description: "Active AI models" },
  { command: "help", description: "How to use Toro" },
];

interface QueuedBrainTurn {
  ctx: Context;
  chatId: number;
  text: string;
  newAttachments: StoredAttachment[];
  abortController: AbortController;
  job: JobHandle;
  statusMessage: Promise<number | null> | null;
  cancelledBeforeStart: boolean;
}

export class TelegramBotService {
  private readonly pendingAttachments = new PendingAttachmentBuffer();
  private readonly mediaGroups = new MediaGroupCollector<IncomingTelegramFile>();
  private readonly jobTracker: JobTrackerService;
  private readonly chatTurnQueues = new Map<string, QueuedBrainTurn[]>();
  private readonly activeChatTurns = new Set<string>();
  private bot: Bot | null = null;
  private botUserId: string | null = null;
  private running = false;

  constructor(private readonly deps: TelegramBotDeps) {
    this.jobTracker = deps.jobTracker ?? new JobTrackerService();
  }

  getBotUserId(): string | null {
    return this.botUserId;
  }

  getOwnerChatId(): string | null {
    return (
      this.deps.config.TELEGRAM_OWNER_CHAT_ID ||
      this.deps.database.getSetting("telegram_owner_chat_id") ||
      null
    );
  }

  private rememberOwnerChatId(chatId: number | string): void {
    const str = String(chatId);
    if (!this.getOwnerChatId()) {
      this.deps.database.setSetting("telegram_owner_chat_id", str);
      this.deps.logger.info({ ownerChatId: str }, "Saved Telegram owner chat ID");
    }
  }

  async start(): Promise<boolean> {
    const token = this.deps.config.TELEGRAM_BOT_TOKEN;
    if (!token) {
      this.deps.logger.warn("TELEGRAM_BOT_TOKEN not set; Telegram bot disabled.");
      return false;
    }

    const bot = new Bot(token);
    this.bot = bot;

    // Only accept private 1-on-1 messages (bot is never meant to be used inside groups)
    bot.use(async (ctx, next) => {
      if (ctx.chat && ctx.chat.type !== "private") {
        return;
      }
      if (ctx.chat?.id) {
        this.rememberOwnerChatId(ctx.chat.id);
      }
      await next();
    });

    this.registerProjectModeCommands(bot);
    this.registerCommands(bot);
    this.registerCallbacks(bot);
    this.registerTextHandler(bot);
    this.registerAttachmentHandler(bot);

    bot.catch((err) => {
      this.deps.logger.error({ err: err.error }, "Telegram bot error");
    });

    const me = await bot.api.getMe();
    this.botUserId = String(me.id);
    this.deps.telegramUserService.setIgnoredBotUserId(this.botUserId);
    await this.syncCommandMenu(bot);

    const ownerChatId = this.getOwnerChatId();
    if (ownerChatId && this.deps.projectModeService?.getActiveProject(ownerChatId)) {
      void this.syncPinnedProjectBanner(ownerChatId);
    }

    this.running = true;
    void bot.start({
      onStart: () => {
        this.deps.logger.info({ username: me.username, botId: me.id }, "Telegram private bot started");
      },
    });
    return true;
  }

  async stop(): Promise<void> {
    if (this.bot && this.running) {
      this.running = false;
      await this.bot.stop();
    }
  }

  async sendMarkdown(
    chatId: number | string,
    markdownText: string,
    replyMarkup?: InlineKeyboard | Keyboard | { remove_keyboard: true }
  ): Promise<number | null> {
    if (!this.bot) return null;
    const chunks = chunkTelegramMessage(markdownText);
    let firstMessageId: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const html = markdownToTelegramHtml(chunks[i]);
      try {
        const sent = await this.bot.api.sendMessage(chatId, html, {
          parse_mode: "HTML",
          reply_markup: isLast ? replyMarkup : undefined,
        });
        if (firstMessageId === null) firstMessageId = sent.message_id;
      } catch (err) {
        this.deps.logger.warn(
          { err },
          "Telegram HTML parse failed; falling back to plain text for chunk"
        );
        const sent = await this.bot.api.sendMessage(chatId, chunks[i], {
          reply_markup: isLast ? replyMarkup : undefined,
        });
        if (firstMessageId === null) firstMessageId = sent.message_id;
      }
    }
    return firstMessageId;
  }

  async sendOwnerMessage(text: string, keyboard?: InlineKeyboard): Promise<void> {
    if (!this.bot) return;
    const ownerChatId = this.getOwnerChatId();
    if (!ownerChatId) {
      this.deps.logger.warn(
        "Cannot push Telegram notification yet: send /start to your bot once so Toro knows your chat ID."
      );
      return;
    }

    await this.sendMarkdown(ownerChatId, text, keyboard);
  }

  async sendTriageNotification(notification: TriageNotification): Promise<void> {
    const count = notification.messageCount;
    const header = `[${notification.project.slug}] Update in "${notification.conversation.title}"${
      count > 0 ? ` (${count} new message${count === 1 ? "" : "s"})` : ""
    }`;
    const lines = [header, "", notification.summary];

    if (notification.actions.length > 0) {
      lines.push("", "Proposed actions:");
      notification.actions.forEach((a, idx) => {
        lines.push(`${idx + 1}. ${a.previewText}`);
      });
    }

    const kb = new InlineKeyboard();
    if (notification.groupId && notification.actions.length > 0) {
      const hasInfo = notification.actions.some((a) =>
        ["save_memory", "create_reminder", "create_goal"].includes(a.actionType)
      );
      const hasCodex = notification.actions.some((a) =>
        ["start_codex_session", "continue_codex_session"].includes(a.actionType)
      );

      kb.text("Approve All", `grp_all:${notification.groupId}`);
      if (hasCodex && hasInfo) {
        kb.row()
          .text("Run Codex Only", `grp_codex:${notification.groupId}`)
          .text("Save Info Only", `grp_info:${notification.groupId}`);
      }
      kb.row().text("Dismiss", `grp_no:${notification.groupId}`);
    }

    await this.sendOwnerMessage(lines.join("\n"), notification.actions.length > 0 ? kb : undefined);
  }

  async sendReminderAlert(reminder: ReminderRow): Promise<void> {
    const text = [
      `Reminder due: ${reminder.title}`,
      ...(reminder.notes ? [`Notes: ${reminder.notes}`] : []),
      `Scheduled: ${reminder.dueAt}`,
    ].join("\n");

    const kb = new InlineKeyboard()
      .text("Done", `rem_done:${reminder.id}`)
      .text("Snooze 1h", `rem_snz:${reminder.id}:60`)
      .text("Tomorrow", `rem_snz:${reminder.id}:1440`);

    await this.sendOwnerMessage(text, kb);
  }

  private formatActionButtonLabel(action: PendingActionRow, index: number): string {
    const labels: Record<string, string> = {
      send_telegram_message: "Send Telegram Reply",
      send_whatsapp_message: "Send WhatsApp Reply",
      send_email: "Send Email",
      start_codex_session: "Run Codex",
      continue_codex_session: "Resume Codex",
      save_memory: "Save Memory",
      create_reminder: "Set Reminder",
      create_goal: "Create Goal",
      external_mcp_tool: "Run External MCP Tool",
    };
    return `${index + 1}. ${labels[action.actionType] ?? action.actionType}`;
  }

  private async sendPendingActionPrompt(chatId: number | string, action: PendingActionRow) {
    if (!this.bot) return;
    const kb = new InlineKeyboard()
      .text("Confirm", `act_ok:${action.id}`)
      .text("Cancel", `act_no:${action.id}`);

    await this.sendMarkdown(
      chatId,
      `**Proposed next step** (\`${action.actionType}\`):\n\n${action.previewText}\n\n_(Tap a button or reply naturally in chat.)_`,
      kb
    );
  }

  private async sendGroupedPendingActionsPrompt(
    chatId: number | string,
    groupId: string,
    actions: PendingActionRow[]
  ) {
    if (!this.bot) return;
    const lines = ["**Proposed next steps:**", ""];
    actions.forEach((a, idx) => {
      lines.push(`${idx + 1}. ${a.previewText}`);
    });
    lines.push("", "_(Tap a button below, or just reply naturally like 'yes do both' or 'only #1'.)_");

    const kb = new InlineKeyboard();
    kb.text("Approve All", `grp_all:${groupId}`);
    for (let i = 0; i < actions.length; i++) {
      kb.row().text(this.formatActionButtonLabel(actions[i], i), `act_ok:${actions[i].id}`);
    }
    kb.row().text("Dismiss All", `grp_no:${groupId}`);

    await this.sendMarkdown(chatId, lines.join("\n"), kb);
  }

  // ===================== CHAT <-> PROJECT LINKING =====================

  private buildLinkChoicePrompt(view: LinkRequestView): { text: string; keyboard: InlineKeyboard } {
    const kb = new InlineKeyboard();
    const lines: string[] = [];
    const clip = (label: string) => (label.length > 48 ? `${label.slice(0, 47)}…` : label);

    if (view.needs.includes("chat")) {
      lines.push(`**Which chat do you mean by "${view.chatQuery}"?**`, "");
      view.chatCandidates.forEach((c, i) => {
        const linked = c.linkedProjects.length > 0 ? ` → ${c.linkedProjects.join(", ")}` : "";
        lines.push(`${i + 1}. ${platformLabel(c.platform)} · **${c.title}** (${c.chatType})${linked}`);
        const short = c.platform === "telegram" ? "TG" : "WA";
        kb.text(clip(`${i + 1}. ${short} · ${c.title}`), `lk:${view.id}:c:${i + 1}`).row();
      });
      if (view.needs.includes("project")) {
        lines.push("", `_Next I'll ask about the project "${view.projectQuery}"._`);
      }
    } else {
      if (view.chosenChat) {
        lines.push(`Chat: ${platformLabel(view.chosenChat.platform)} · **${view.chosenChat.title}**`, "");
      }
      lines.push(
        view.projectNoMatch
          ? `**No project matches "${view.projectQuery}". Which one do you mean?**`
          : `**Which project do you mean by "${view.projectQuery}"?**`,
        ""
      );
      view.projectCandidates.forEach((p, i) => {
        lines.push(
          `${i + 1}. **${p.slug}** — \`${p.rootPath}\`${p.registered ? "" : " _(folder, will be registered)_"}`
        );
        kb.text(clip(`${i + 1}. ${p.slug}${p.registered ? "" : " (new)"}`), `lk:${view.id}:p:${i + 1}`).row();
      });
    }
    lines.push("", "_(Tap an option, or just reply e.g. \"the 2nd one\".)_");
    kb.text("Cancel", `lk:${view.id}:x`);
    return { text: lines.join("\n"), keyboard: kb };
  }

  private formatLinkedConfirmation(res: LinkedResult): string {
    const chat = `${platformLabel(res.chat.platform)} "${res.chat.title}"`;
    return [
      res.alreadyLinked
        ? `**Already linked** — ${chat} ⇄ project **${res.project.slug}** (updated).`
        : `**Linked** — ${chat} ⇄ project **${res.project.slug}**. I'll remember it.`,
      `- Project path: \`${res.project.rootPath}\`${res.projectRegistered ? " _(just registered)_" : ""}`,
      `- Auto-triage: ${res.link.autoTriage ? "on (new messages in this chat are checked for the project)" : "off (context only)"}`,
      ...(res.link.triageInstructions ? [`- Notes: ${res.link.triageInstructions}`] : []),
      `- Remove with \`/unlink ${res.link.id}\``,
    ].join("\n");
  }

  private async sendLinkChoicePrompt(chatId: number | string, view: LinkRequestView): Promise<void> {
    const { text, keyboard } = this.buildLinkChoicePrompt(view);
    await this.sendMarkdown(chatId, text, keyboard);
  }

  private async editMarkdown(
    chatId: number | string,
    messageId: number,
    markdownText: string,
    keyboard?: InlineKeyboard
  ): Promise<void> {
    if (!this.bot) return;
    try {
      await this.bot.api.editMessageText(chatId, messageId, markdownToTelegramHtml(markdownText), {
        parse_mode: "HTML",
        reply_markup: keyboard,
      });
    } catch {
      await this.bot.api
        .editMessageText(chatId, messageId, markdownText, { reply_markup: keyboard })
        .catch(() => this.sendMarkdown(chatId, markdownText, keyboard));
    }
  }

  private botConversationId(chatId: number | string): string {
    return this.deps.conversationService.getOrCreateConversation({
      source: "telegram_bot",
      externalId: String(chatId),
      chatType: "bot",
      title: "Toro Private Bot",
    }).id;
  }

  /** Keeps the brain's chat history in sync with button-driven link changes. */
  private recordInBotHistory(chatId: number | string, text: string): void {
    this.deps.conversationService.appendMessage({
      conversationId: this.botConversationId(chatId),
      role: "assistant",
      senderName: "Toro",
      content: text,
    });
  }

  private async replyWithLinkOutcome(chatId: number | string, outcome: LinkOutcome): Promise<void> {
    if (outcome.status === "linked") {
      const text = this.formatLinkedConfirmation(outcome);
      this.recordInBotHistory(chatId, text);
      await this.sendMarkdown(chatId, text);
    } else if (outcome.status === "needs_choice") {
      await this.sendLinkChoicePrompt(chatId, outcome.request);
    } else {
      await this.sendMarkdown(chatId, `Not linked: ${outcome.hint}`);
    }
  }

  private async handleLinkCallback(
    ctx: { chat?: { id: number }; callbackQuery: { message?: { message_id: number } } } & {
      answerCallbackQuery: (o?: { text?: string }) => Promise<unknown>;
    },
    data: string
  ): Promise<void> {
    const [, requestId, kind, choice] = data.split(":");
    const chatId = ctx.chat?.id;
    const messageId = ctx.callbackQuery.message?.message_id;
    const linkService = this.deps.linkService;
    if (!linkService || !chatId || !requestId) {
      await ctx.answerCallbackQuery({ text: "Linking not available" });
      return;
    }

    if (kind === "x") {
      const cancelled = linkService.cancelRequest(requestId);
      await ctx.answerCallbackQuery({ text: cancelled ? "Cancelled" : "Already handled" });
      const text = cancelled ? "Link request cancelled." : "This link request was already handled.";
      if (cancelled) this.recordInBotHistory(chatId, text);
      if (messageId) await this.editMarkdown(chatId, messageId, text);
      return;
    }

    try {
      const outcome = await linkService.resolveRequest(
        requestId,
        kind === "c" ? { chat: choice } : { project: choice }
      );
      if (outcome.status === "linked") {
        await ctx.answerCallbackQuery({ text: "Linked" });
        const text = this.formatLinkedConfirmation(outcome);
        this.recordInBotHistory(chatId, text);
        if (messageId) await this.editMarkdown(chatId, messageId, text);
        else await this.sendMarkdown(chatId, text);
      } else {
        await ctx.answerCallbackQuery({ text: "Got it" });
        const { text, keyboard } = this.buildLinkChoicePrompt(outcome.request);
        if (messageId) await this.editMarkdown(chatId, messageId, text, keyboard);
        else await this.sendMarkdown(chatId, text, keyboard);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.answerCallbackQuery({ text: msg.slice(0, 180) });
      if (messageId) await this.editMarkdown(chatId, messageId, `Link request not applied: ${msg}`);
    }
  }

  /** Replace the bot's "/" menu with Toro's commands and drop menus set for other scopes. */
  private async syncCommandMenu(bot: Bot): Promise<void> {
    try {
      // The bot ignores groups, so a group menu only advertises commands that do nothing.
      for (const type of ["all_group_chats", "all_chat_administrators", "all_private_chats"] as const) {
        await bot.api.deleteMyCommands({ scope: { type } });
      }
      const owner = this.getOwnerChatId();
      if (owner) await bot.api.deleteMyCommands({ scope: { type: "chat", chat_id: owner } });
      await bot.api.setMyCommands([...TORO_BOT_COMMANDS], { scope: { type: "default" } });
      this.deps.logger.info({ count: TORO_BOT_COMMANDS.length }, "Telegram command menu updated");
    } catch (err) {
      this.deps.logger.warn({ err }, "Could not update the Telegram command menu");
    }
  }

  private registerCommands(bot: Bot): void {
    bot.command("start", async (ctx) => {
      await this.sendMarkdown(
        ctx.chat.id,
        [
          "**Toro is ready** — just chat with me naturally, no `/commands` needed.",
          "",
          "**Examples:**",
          '- "Read the messages I received in the work group"',
          '- "Check my emails about the invoice and remind me tomorrow at 9am"',
          '- "Fix the checkout bug on shop-app with Codex"',
          '- "Check what docker containers are running on my computer"',
          "",
          "**Project mode:** `/project <name>` scopes the chat to one project (its code, memories, linked chats, Codex workers; send screenshots/files too). `/exit` to leave.",
          "",
          "_(Optional shortcuts: `/clear`, `/jobs`, `/cancel`, `/briefing`, `/model`, `/projects`, `/chats`, `/emails`, `/reminders`, `/goals`, `/sessions`, `/pending`)_",
        ].join("\n")
      );
    });

    bot.command("model", async (ctx) => {
      const codexDefaults = readCodexDefaultConfig();
      const brainModel =
        this.deps.config.CODEX_BRAIN_MODEL ||
        `${codexDefaults.model ?? "codex-default"} (from ~/.codex/config.toml)`;
      const workModel =
        this.deps.config.CODEX_WORK_MODEL ||
        `${codexDefaults.model ?? "codex-default"} (from ~/.codex/config.toml)`;
      const workEffort = codexDefaults.reasoningEffort ?? "default";

      await this.sendMarkdown(
        ctx.chat.id,
        [
          "### Active Models (ChatGPT Subscription via Codex CLI)",
          `- **Chat / Triage Brain**: \`${brainModel}\` (reasoning effort: \`${this.deps.config.CODEX_BRAIN_REASONING_EFFORT}\`)`,
          `- **Codex Work Sessions**: \`${workModel}\` (reasoning effort: \`${workEffort}\`, sandbox: \`${this.deps.config.CODEX_DEFAULT_SANDBOX}\`)`,
          "",
          "Override anytime in `.env` with `CODEX_BRAIN_MODEL`, `CODEX_BRAIN_REASONING_EFFORT`, or `CODEX_WORK_MODEL`.",
        ].join("\n")
      );
    });

    bot.command("help", async (ctx) => {
      await this.sendMarkdown(
        ctx.chat.id,
        "Send any normal message to chat with Toro (it automatically picks the right tools). Use `/clear` to reset Toro's conversation context without deleting your Telegram messages, `/jobs` to see what Toro is doing, and `/cancel` to stop a stuck job. `/project <name>` enters project mode (chat scoped to one project, Codex workers, attachments), `/exit` leaves it. Shortcuts: `/clear`, `/jobs`, `/cancel`, `/briefing`, `/model`, `/projects`, `/chats`, `/link`, `/links`, `/codex`, `/reply`, `/sessions`, `/emails`, `/reminders`, `/goals`, `/memory`, `/pending`."
      );
    });

    bot.command("clear", async (ctx) => {
      const chatId = ctx.chat.id;
      const project = this.deps.projectModeService?.getActiveProject(chatId) ?? null;
      const target = this.brainTurnTarget(chatId, project);
      const conv = this.deps.conversationService.getConversationByExternalId(
        "telegram_bot",
        target.externalId
      );
      const clearedMessages = conv
        ? this.deps.conversationService.clearConversationMessages(conv.id)
        : 0;
      const clearedAttachments = this.pendingAttachments.take(chatId).length;

      if (project && clearedAttachments > 0) {
        void this.syncPinnedProjectBanner(chatId);
      }

      if (clearedMessages === 0 && clearedAttachments === 0) {
        await this.sendMarkdown(
          chatId,
          project
            ? `Conversation context for **${project.slug}** is already empty.`
            : "Conversation context is already empty."
        );
        return;
      }

      const clearedParts = [
        clearedMessages > 0
          ? `${clearedMessages} message${clearedMessages === 1 ? "" : "s"}`
          : null,
        clearedAttachments > 0
          ? `${clearedAttachments} waiting attachment${clearedAttachments === 1 ? "" : "s"}`
          : null,
      ].filter(Boolean);

      await this.sendMarkdown(
        chatId,
        project
          ? `🧹 Cleared conversation context for **${project.slug}** (${clearedParts.join(", ")}). Your Telegram messages, project memories, and Codex sessions are untouched.`
          : `🧹 Cleared conversation context (${clearedParts.join(", ")}). Your Telegram messages and saved memories are untouched.`
      );
    });

    bot.command("jobs", async (ctx) => {
      const { text, keyboard } = this.buildJobsView(ctx.chat.id);
      await this.sendMarkdown(ctx.chat.id, text, keyboard);
    });

    bot.command("cancel", async (ctx) => {
      const arg = (ctx.match ?? "").trim();
      if (!arg) {
        const cancellable = this.jobTracker.listActive().filter((j) => j.canCancel);
        if (cancellable.length === 0) {
          await ctx.reply("No active cancellable jobs right now.");
          return;
        }
        if (cancellable.length === 1) {
          const res = this.jobTracker.cancelJob(cancellable[0].id);
          await this.sendMarkdown(
            ctx.chat.id,
            res.ok
              ? `⏹ Cancelled **${cancellable[0].title}** (\`${cancellable[0].id}\`).`
              : `Could not cancel: ${res.reason ?? "unknown error"}`
          );
          return;
        }
        const { text, keyboard } = this.buildJobsView(ctx.chat.id);
        await this.sendMarkdown(
          ctx.chat.id,
          `Multiple jobs are running. Pick one to cancel or run \`/cancel <job_id>\`:\n\n${text}`,
          keyboard
        );
        return;
      }

      // Allow cancelling either by job ID (`job_...`) or directly by Codex session ID (`cdx_...`).
      const res = this.jobTracker.cancelJob(arg);
      if (res.ok) {
        await this.sendMarkdown(
          ctx.chat.id,
          `⏹ Cancelled **${res.job?.title ?? arg}** (\`${arg}\`).`
        );
        return;
      }

      if (arg.startsWith("cdx_")) {
        const matchingJob = this.jobTracker
          .listActive()
          .find((j) => j.meta?.sessionId === arg);
        if (matchingJob) {
          const r2 = this.jobTracker.cancelJob(matchingJob.id);
          if (r2.ok) {
            await this.sendMarkdown(
              ctx.chat.id,
              `⏹ Cancelled Codex session \`${arg}\` (\`${matchingJob.id}\`).`
            );
            return;
          }
        }
        if (this.deps.codexService.cancelSession(arg)) {
          await this.sendMarkdown(ctx.chat.id, `⏹ Cancelled Codex session \`${arg}\`.`);
          return;
        }
      }

      await ctx.reply(res.reason ?? `Job not found: ${arg}`);
    });

    bot.command("briefing", async (ctx) => {
      const reminders = this.deps.memoryService.listReminders({ status: "pending", limit: 8 });
      const goals = this.deps.memoryService.listGoals({ status: "active", limit: 8 });
      const unread = this.deps.emailService.listEmails({ unreadOnly: true, limit: 5 });
      const sessions = this.deps.codexService.listSessions({ limit: 5 });

      const text = [
        "### Toro Briefing",
        "",
        `**Pending Reminders (${reminders.length}):**`,
        reminders.length > 0
          ? reminders.map((r) => `- \`${r.id}\` ${r.dueAt} — ${r.title}`).join("\n")
          : "- None",
        "",
        `**Active Goals (${goals.length}):**`,
        goals.length > 0
          ? goals.map((g) => `- (${g.priority}) ${g.title}`).join("\n")
          : "- None",
        "",
        `**Unread Emails (${unread.length}):**`,
        unread.length > 0
          ? unread.map((e) => `- [${e.accountSlug}] **${e.subject}** — ${e.fromAddr}`).join("\n")
          : "- None cached",
        "",
        `**Recent Codex Sessions (${sessions.length}):**`,
        sessions.length > 0
          ? sessions.map((s) => `- \`${s.id}\` (${s.projectSlug}, ${s.status}) ${s.title}`).join("\n")
          : "- None",
      ].join("\n");

      await this.sendMarkdown(ctx.chat.id, text);
    });

    bot.command("projects", async (ctx) => {
      const list = this.deps.codexService.listProjects();
      if (list.length === 0) {
        await ctx.reply(
          "No projects registered yet. Add one via CLI (`npm run cli -- project add <slug> <path>`) or ask me in chat."
        );
        return;
      }
      const links = this.deps.conversationService.listProjectLinks();
      const lines = list.map((p) => {
        const linkedChats = links
          .filter((l) => l.project.id === p.id)
          .map((l) => l.conversation?.title ?? l.link.conversationId);
        const linkNote = linkedChats.length > 0 ? `\n  Linked chats: ${linkedChats.join(", ")}` : "";
        return `- ${p.slug} (${p.name})\n  Path: ${p.rootPath}\n  Sandbox: ${p.defaultSandbox}${p.defaultWorktree ? " (worktree)" : ""}${linkNote}`;
      });
      await ctx.reply(lines.join("\n\n"));
    });

    bot.command("chats", async (ctx) => {
      const dialogs = await this.deps.telegramUserService.listDialogs(25);
      if (dialogs.length === 0) {
        await ctx.reply(
          "No personal Telegram chats found yet. Run `npm run cli -- telegram login` to connect your personal account."
        );
        return;
      }
      const lines = dialogs.map((d) => {
        const linked = d.linkedProjects.length > 0 ? ` -> [${d.linkedProjects.join(", ")}]` : "";
        return `- ${d.externalId} | (${d.chatType}) ${d.title}${linked}`;
      });
      for (const chunk of chunkTelegramMessage(`Your Telegram chats:\n\n${lines.join("\n")}`)) {
        await ctx.reply(chunk);
      }
    });

    bot.command("mcps", async (ctx) => {
      const servers = this.deps.mcpHub?.listServers() ?? [];
      if (servers.length === 0) {
        await this.sendMarkdown(
          ctx.chat.id,
          "No external MCP servers configured yet. Add them in `mcp-servers.json` or via `npm run cli -- mcp add ...`."
        );
        return;
      }
      const lines = servers.map(
        (s) =>
          `- **${s.name}** (\`${s.transport}\`, \`${s.status}\`) — ${s.toolCount} tool(s)${s.error ? `\n  Error: ${s.error}` : ""}`
      );
      await this.sendMarkdown(ctx.chat.id, `### Aggregated MCP Servers\n\n${lines.join("\n")}`);
    });

    bot.command("wa", async (ctx) => {
      const waConvs = this.deps.conversationService.listConversations({
        source: "whatsapp",
        limit: 25,
      });
      if (waConvs.length === 0) {
        await this.sendMarkdown(
          ctx.chat.id,
          "No WhatsApp chats synced yet. Run `npm run cli -- whatsapp login` to scan the QR code."
        );
        return;
      }
      const lines = waConvs.map((c) => {
        const linked = this.deps.conversationService
          .getLinkedProjectsForConversation(c.id)
          .map((l) => l.project.slug);
        const linkNote = linked.length > 0 ? ` → [${linked.join(", ")}]` : "";
        return `- \`${c.externalId}\` | (${c.chatType}) **${c.title}**${linkNote}`;
      });
      await this.sendMarkdown(ctx.chat.id, `### Your WhatsApp Chats\n\n${lines.join("\n")}`);
    });

    bot.command("link", async (ctx) => {
      const raw = (ctx.match ?? "").trim();
      let parts: string[];
      if (raw.includes("|")) {
        parts = raw.split("|").map((p) => p.trim());
      } else {
        const words = raw.split(/\s+/).filter(Boolean);
        parts = words.length >= 2 ? [words[0], words[1], words.slice(2).join(" ")] : words;
      }
      const [chatQuery, projectQuery, notes] = parts;
      if (!chatQuery || !projectQuery) {
        await this.sendMarkdown(
          ctx.chat.id,
          "Usage: `/link <chat> <project>` or `/link Chat Name | project name | optional notes`.\nOr just write \"collega la chat X al progetto Y\"."
        );
        return;
      }
      if (!this.deps.linkService) {
        await ctx.reply("Chat/project linking is not available.");
        return;
      }
      try {
        const outcome = await this.deps.linkService.requestLink({
          chatQuery,
          projectQuery,
          notes: notes || null,
          sourceConversationId: this.botConversationId(ctx.chat.id),
        });
        await this.replyWithLinkOutcome(ctx.chat.id, outcome);
      } catch (err) {
        await ctx.reply(`Link error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    bot.command("links", async (ctx) => {
      const links = this.deps.conversationService.listProjectLinks();
      if (links.length === 0) {
        await this.sendMarkdown(
          ctx.chat.id,
          "No chat ⇄ project links yet. Write e.g. \"collega il gruppo Dev Team al progetto toro\"."
        );
        return;
      }
      const bySlug = new Map<string, string[]>();
      for (const l of links) {
        const c = l.conversation;
        const platform = c ? platformOfSource(c.source) : null;
        const label = c ? `${platform ? platformLabel(platform) : c.source} · **${c.title}**` : l.link.conversationId;
        const line = `- ${label}${l.link.autoTriage ? "" : " _(context only)_"} — \`${l.link.id}\``;
        bySlug.set(l.project.slug, [...(bySlug.get(l.project.slug) ?? []), line]);
      }
      const text = [...bySlug.entries()]
        .map(([slug, lines]) => `**${slug}**\n${lines.join("\n")}`)
        .join("\n\n");
      await this.sendMarkdown(ctx.chat.id, `### Chat ⇄ Project Links\n\n${text}\n\n_Remove with /unlink <link_id>_`);
    });

    bot.command("unlink", async (ctx) => {
      const linkId = (ctx.match ?? "").trim();
      if (!linkId) {
        await ctx.reply("Usage: /unlink <link_id>");
        return;
      }
      const removed = this.deps.conversationService.unlinkProjectLink(linkId);
      await ctx.reply(removed ? `Removed link ${linkId}.` : `Link not found: ${linkId}`);
    });

    bot.command("codex", async (ctx) => {
      const raw = (ctx.match ?? "").trim();
      const activeProject = this.deps.projectModeService?.getActiveProject(ctx.chat.id) ?? null;
      if (activeProject && raw) {
        // Project mode: `/codex <prompt>` always targets the active project.
        const firstWord = raw.split(/\s+/)[0].toLowerCase();
        const prompt = firstWord === activeProject.slug ? raw.slice(firstWord.length).trim() : raw;
        if (prompt) {
          await this.startProjectWorker(ctx, activeProject, prompt);
          return;
        }
      }
      const firstSpace = raw.indexOf(" ");
      if (firstSpace === -1) {
        await ctx.reply("Usage: /codex <project_slug|host> <prompt>");
        return;
      }
      const projectSlug = raw.slice(0, firstSpace).trim();
      const prompt = raw.slice(firstSpace + 1).trim();
      await ctx.reply(`Starting Codex on "${projectSlug}"...`);

      void this.deps.codexService
        .startSession({ projectSlug, prompt })
        .then(async (res) => {
          const diff = res.gitDiffStat ? `\n\n**Git summary:**\n\`\`\`\n${res.gitDiffStat}\n\`\`\`` : "";
          const out = `**Codex finished** (\`${res.session.id}\`, exit \`${res.exitCode}\`):\n\n${res.responseText}${diff}`;
          await this.sendMarkdown(ctx.chat.id, out);
        })
        .catch(async (err) => {
          await ctx.reply(
            `Codex error on "${projectSlug}": ${err instanceof Error ? err.message : String(err)}`
          );
        });
    });

    bot.command("reply", async (ctx) => {
      const raw = (ctx.match ?? "").trim();
      const firstSpace = raw.indexOf(" ");
      if (firstSpace === -1) {
        await ctx.reply("Usage: /reply <session_id> <prompt>");
        return;
      }
      const sessionId = raw.slice(0, firstSpace).trim();
      const prompt = raw.slice(firstSpace + 1).trim();
      await ctx.reply(`Resuming Codex session ${sessionId}...`);

      void this.deps.codexService
        .continueSession({ sessionId, prompt })
        .then(async (res) => {
          const diff = res.gitDiffStat ? `\n\n**Git summary:**\n\`\`\`\n${res.gitDiffStat}\n\`\`\`` : "";
          const out = `**Codex resumed** (\`${res.session.id}\`, exit \`${res.exitCode}\`):\n\n${res.responseText}${diff}`;
          await this.sendMarkdown(ctx.chat.id, out);
        })
        .catch(async (err) => {
          await ctx.reply(
            `Codex resume error: ${err instanceof Error ? err.message : String(err)}`
          );
        });
    });

    bot.command("sessions", async (ctx) => {
      const sessions = this.deps.codexService.listSessions({ limit: 12 });
      if (sessions.length === 0) {
        await ctx.reply("No Codex sessions yet.");
        return;
      }
      const lines = sessions.map(
        (s) => `- ${s.id} | ${s.projectSlug} | ${s.status} | ${s.title}`
      );
      await ctx.reply(`Recent Codex sessions:\n\n${lines.join("\n")}`);
    });

    bot.command("emails", async (ctx) => {
      const slug = (ctx.match ?? "").trim() || undefined;
      await ctx.reply(slug ? `Syncing email account "${slug}"...` : "Syncing email accounts...");
      const job = this.jobTracker.startJob({
        kind: "email",
        title: slug ? `Sync emails (${slug})` : "Sync all email accounts",
        phase: "Connecting to IMAP…",
        meta: { chatId: String(ctx.chat.id) },
      });
      // Run asynchronously so `/jobs` stays responsive if IMAP is slow.
      void (async () => {
        try {
          if (slug) {
            await this.deps.emailService.syncAccount(slug, { limit: 15 });
          } else {
            await this.deps.emailService.syncAllAccounts(15);
          }
          job.complete();
          const list = this.deps.emailService.listEmails({ accountSlug: slug, limit: 10 });
          if (list.length === 0) {
            await ctx.reply("No emails found.");
            return;
          }
          const lines = list.map(
            (e) =>
              `- [${e.accountSlug}] ${e.isRead ? "" : "(UNREAD) "}${e.subject}\n  From: ${e.fromAddr} | id: ${e.id}`
          );
          for (const chunk of chunkTelegramMessage(lines.join("\n\n"))) {
            await ctx.reply(chunk);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          job.fail(msg);
          await ctx.reply(`Email sync error: ${msg}`);
        }
      })();
    });

    bot.command("reminders", async (ctx) => {
      const list = this.deps.memoryService.listReminders({ status: "pending", limit: 15 });
      if (list.length === 0) {
        await ctx.reply("No pending reminders.");
        return;
      }
      const lines = list.map((r) => `- [${r.id}] ${r.dueAt} — ${r.title}`);
      await ctx.reply(`Pending reminders:\n\n${lines.join("\n")}`);
    });

    bot.command("goals", async (ctx) => {
      const list = this.deps.memoryService.listGoals({ status: "active", limit: 15 });
      if (list.length === 0) {
        await ctx.reply("No active goals.");
        return;
      }
      const lines = list.map(
        (g) => `- [${g.id}] (${g.priority}) ${g.title}${g.targetDate ? ` (due ${g.targetDate})` : ""}`
      );
      await ctx.reply(`Active goals:\n\n${lines.join("\n")}`);
    });

    bot.command("memory", async (ctx) => {
      const q = (ctx.match ?? "").trim();
      const list = q
        ? this.deps.memoryService.searchMemories(q, { limit: 10 })
        : this.deps.memoryService.listMemories({ limit: 10 });
      if (list.length === 0) {
        await ctx.reply("No matching memories.");
        return;
      }
      const lines = list.map((m) => `- (${m.category}) ${m.title}: ${m.content}`);
      for (const chunk of chunkTelegramMessage(lines.join("\n\n"))) {
        await ctx.reply(chunk);
      }
    });

    bot.command("pending", async (ctx) => {
      const pending = this.deps.approvalService.listPendingActions(10);
      if (pending.length === 0) {
        await ctx.reply("No pending permission requests.");
        return;
      }
      for (const act of pending) {
        await this.sendPendingActionPrompt(ctx.chat.id, act);
      }
    });
  }

  private registerCallbacks(bot: Bot): void {
    bot.on("callback_query:data", async (ctx) => {
      const data = ctx.callbackQuery.data;
      const [prefix, arg1, arg2] = data.split(":");

      if (prefix === "jobs") {
        await this.handleJobsCallback(ctx, arg1, arg2);
        return;
      }

      if (prefix === "lk") {
        await this.handleLinkCallback(ctx, data);
        return;
      }

      if (prefix === "prj" || prefix === "prj_exit") {
        await ctx.answerCallbackQuery().catch(() => undefined);
        if (prefix === "prj_exit") {
          await this.leaveProjectMode(ctx.chat?.id ?? ctx.from.id);
        } else if (arg1) {
          await this.enterProjectMode(ctx.chat?.id ?? ctx.from.id, arg1);
        }
        return;
      }

      try {
        if (prefix === "act_ok" && arg1) {
          const res = await this.deps.approvalService.approveAction(arg1);
          await ctx.answerCallbackQuery({ text: res.executed ? "Approved & executed" : res.error });
          await ctx.reply(
            res.executed
              ? `Approved (${res.action.actionType}):\n${res.action.previewText}`
              : `Could not execute: ${res.error}`
          );
          return;
        }

        if (prefix === "act_no" && arg1) {
          this.deps.approvalService.rejectAction(arg1);
          await ctx.answerCallbackQuery({ text: "Cancelled" });
          await ctx.reply(`Cancelled action ${arg1}.`);
          return;
        }

        if (prefix === "grp_all" && arg1) {
          const results = await this.deps.approvalService.approveGroup(arg1);
          await ctx.answerCallbackQuery({ text: `Executed ${results.length} action(s)` });
          const summary = results
            .map((r) => `- ${r.action.actionType}: ${r.executed ? "OK" : r.error}`)
            .join("\n");
          await ctx.reply(`Approved all:\n${summary || "(already handled)"}`);
          return;
        }

        if (prefix === "grp_info" && arg1) {
          const results = await this.deps.approvalService.approveGroupByTypes(
            arg1,
            ["save_memory", "create_reminder", "create_goal"],
            true
          );
          await ctx.answerCallbackQuery({ text: "Saved info" });
          const summary = results
            .map((r) => `- ${r.action.actionType}: ${r.executed ? "OK" : r.error}`)
            .join("\n");
          await ctx.reply(`Saved info (Codex skipped):\n${summary || "(already handled)"}`);
          return;
        }

        if (prefix === "grp_codex" && arg1) {
          const results = await this.deps.approvalService.approveGroupByTypes(
            arg1,
            ["start_codex_session", "continue_codex_session"],
            true
          );
          await ctx.answerCallbackQuery({ text: "Started Codex" });
          const summary = results
            .map((r) => `- ${r.action.actionType}: ${r.executed ? "Started" : r.error}`)
            .join("\n");
          await ctx.reply(`Codex launched:\n${summary || "(already handled)"}`);
          return;
        }

        if (prefix === "grp_no" && arg1) {
          const count = this.deps.approvalService.rejectGroup(arg1);
          await ctx.answerCallbackQuery({ text: "Dismissed" });
          await ctx.reply(count > 0 ? `Dismissed ${count} proposal(s).` : "Already handled.");
          return;
        }

        if (prefix === "rem_done" && arg1) {
          const res = this.deps.memoryService.completeReminder(arg1);
          await ctx.answerCallbackQuery({ text: res ? "Marked done" : "Not found" });
          if (res?.nextReminder) {
            await ctx.reply(
              `Done: "${res.completed.title}". Next recurring reminder set for ${res.nextReminder.dueAt}.`
            );
          } else if (res) {
            await ctx.reply(`Marked done: "${res.completed.title}".`);
          }
          return;
        }

        if (prefix === "rem_snz" && arg1 && arg2) {
          const mins = Number(arg2) || 60;
          const updated = this.deps.memoryService.snoozeReminder(arg1, mins);
          await ctx.answerCallbackQuery({ text: updated ? `Snoozed ${mins}m` : "Not found" });
          if (updated) {
            await ctx.reply(`Snoozed "${updated.title}" until ${updated.dueAt}.`);
          }
          return;
        }

        await ctx.answerCallbackQuery();
      } catch (err) {
        this.deps.logger.error({ err, data }, "Callback query handler failed");
        await ctx.answerCallbackQuery({ text: "Error handling action" }).catch(() => undefined);
        await ctx.reply(`Action error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  // ===================== PROJECT MODE =====================

  /** Where a brain turn goes: the normal bot chat, or the active project's own chat. */
  private brainTurnTarget(
    chatId: number | string,
    project: ProjectRow | null
  ): {
    externalId: string;
    title?: string;
    projectMode?: {
      project: ProjectRow;
      buildContext: (args: { conversationId: string; query: string }) => Promise<string>;
    };
  } {
    const pms = this.deps.projectModeService;
    if (!project || !pms) return { externalId: String(chatId) };
    return {
      externalId: pms.conversationExternalId(chatId, project.slug),
      title: `Project ${project.slug}`,
      projectMode: {
        project,
        buildContext: (args) => pms.buildContext(project, args),
      },
    };
  }

  /** Keeps worker results in the project chat history so follow-ups have them. */
  private recordWorkerResult(
    conversationId: string,
    label: string,
    res: { session: { id: string }; exitCode: number; responseText: string; gitDiffStat: string | null }
  ): void {
    const body = res.responseText.length > 3000 ? `${res.responseText.slice(0, 3000)}…` : res.responseText;
    this.deps.conversationService.appendMessage({
      conversationId,
      role: "assistant",
      senderName: "Codex worker",
      content: `[Codex worker ${label} | session ${res.session.id} | exit ${res.exitCode}]\n${body}${res.gitDiffStat ? `\n[Git summary]\n${res.gitDiffStat}` : ""}`,
    });
  }

  /** Silently edits the pinned project-mode status banner without sending a fallback message. */
  private async editPinnedProjectBanner(
    chatId: number | string,
    messageId: number,
    markdownText: string
  ): Promise<boolean> {
    if (!this.bot) return false;
    try {
      await this.bot.api.editMessageText(chatId, messageId, markdownToTelegramHtml(markdownText), {
        parse_mode: "HTML",
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("message is not modified")) return true;
      try {
        await this.bot.api.editMessageText(chatId, messageId, markdownText);
        return true;
      } catch (err2) {
        const msg2 = err2 instanceof Error ? err2.message : String(err2);
        if (msg2.toLowerCase().includes("message is not modified")) return true;
        return false;
      }
    }
  }

  private async unpinProjectBanner(chatId: number | string, messageId?: number): Promise<void> {
    if (!this.bot || !messageId) return;
    await this.bot.api.unpinChatMessage(chatId, messageId).catch(() => undefined);
  }

  private async pinProjectBanner(
    chatId: number | string,
    messageId: number,
    previousPinnedId?: number
  ): Promise<boolean> {
    if (!this.bot) return false;
    if (previousPinnedId && previousPinnedId !== messageId) {
      await this.unpinProjectBanner(chatId, previousPinnedId);
    }
    try {
      await this.bot.api.pinChatMessage(chatId, messageId, { disable_notification: true });
      return true;
    } catch (err) {
      this.deps.logger.warn({ err, chatId: String(chatId) }, "Could not pin project mode banner");
      return false;
    }
  }

  /** Refreshes the pinned top status bar in place if this chat is in project mode. */
  private async syncPinnedProjectBanner(chatId: number | string): Promise<void> {
    const pms = this.deps.projectModeService;
    if (!pms || !this.bot) return;
    const state = pms.getState(chatId);
    const project = pms.getActiveProject(chatId);
    if (!state?.pinnedMessageId || !project) return;
    try {
      const snapshot = await pms.getStatusSnapshot(project, {
        waitingAttachments: this.pendingAttachments.count(chatId),
      });
      const text = await pms.describeForEntry(project, { snapshot });
      await this.editPinnedProjectBanner(chatId, state.pinnedMessageId, text);
    } catch (err) {
      this.deps.logger.debug({ err }, "Skipping pinned project banner refresh");
    }
  }

  /** Shows fresh project status in chat, updates the pinned top bar, and refreshes the bottom bar. */
  private async showProjectStatus(chatId: number | string, project: ProjectRow): Promise<void> {
    const pms = this.deps.projectModeService;
    if (!pms) return;
    const state = pms.getState(chatId);
    const snapshot = await pms.getStatusSnapshot(project, {
      waitingAttachments: this.pendingAttachments.count(chatId),
    });
    const summary = await pms.describeForEntry(project, { snapshot });
    const keyboard = buildProjectModeKeyboard(project.slug, snapshot.git?.branch);

    const sentId = await this.sendMarkdown(chatId, summary, keyboard);

    if (state?.pinnedMessageId) {
      const edited = await this.editPinnedProjectBanner(chatId, state.pinnedMessageId, summary);
      if (!edited && sentId !== null) {
        if (await this.pinProjectBanner(chatId, sentId)) {
          pms.setPinnedMessageId(chatId, sentId);
        }
      }
    } else if (sentId !== null) {
      if (await this.pinProjectBanner(chatId, sentId)) {
        pms.setPinnedMessageId(chatId, sentId);
      }
    }
  }

  private async enterProjectMode(
    chatId: number | string,
    query: string,
    explicitPath?: string
  ): Promise<void> {
    const pms = this.deps.projectModeService;
    if (!pms) {
      await this.sendMarkdown(chatId, "Project mode is not available in this setup.");
      return;
    }

    let resolved: ReturnType<ProjectModeService["resolveProject"]>;
    try {
      resolved = query.trim()
        ? pms.resolveProject(query, explicitPath)
        : { status: "not_found", options: pms.listOptions() };
    } catch (err) {
      await this.sendMarkdown(
        chatId,
        `Could not open project "${query}": ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    if (resolved.status !== "found") {
      const active = pms.getActiveProject(chatId);
      const options = resolved.options.slice(0, 20);
      const kb = new InlineKeyboard();
      options.forEach((o, i) => {
        const prefix = active?.slug === o.slug ? "📂 " : o.registered ? "" : "+ ";
        kb.text(`${prefix}${o.slug}`, `prj:${o.slug}`.slice(0, 64));
        if (i % 2 === 1) kb.row();
      });
      if (active) {
        if (options.length % 2 === 1) kb.row();
        kb.text("🚪 Exit project mode", "prj_exit");
      }
      const intro = !query.trim()
        ? options.length > 0
          ? active
            ? `Currently in **${active.slug}**. Pick a project to switch to:`
            : "Which project do you want to work on?"
          : "No projects found. Register a folder with `/project <name> <path>`."
        : resolved.status === "ambiguous"
          ? `More than one project matches "${query}". Which one?`
          : `No project called "${query}". Pick one, or register a folder with \`/project <name> <path>\`.`;
      await this.sendMarkdown(
        chatId,
        `${intro}${options.some((o) => !o.registered) ? "\n_(+ = folder not registered yet: it gets registered when you pick it)_" : ""}`,
        options.length > 0 || active ? kb : undefined
      );
      return;
    }

    const { project, newlyRegistered } = resolved;
    const previous = pms.getState(chatId);
    if (!newlyRegistered && previous?.projectSlug === project.slug && previous.pinnedMessageId) {
      await this.showProjectStatus(chatId, project);
      return;
    }

    pms.enter(chatId, project);
    const snapshot = await pms.getStatusSnapshot(project, {
      waitingAttachments: this.pendingAttachments.count(chatId),
    });
    const notes = [
      newlyRegistered ? `_Registered \`${project.rootPath}\` as project \`${project.slug}\`._` : null,
      previous && previous.projectSlug !== project.slug
        ? `_Switched from \`${previous.projectSlug}\`._`
        : null,
    ].filter((n): n is string => Boolean(n));
    const summary = await pms.describeForEntry(project, { snapshot, notes });
    const keyboard = buildProjectModeKeyboard(project.slug, snapshot.git?.branch);

    const sentId = await this.sendMarkdown(chatId, summary, keyboard);
    if (sentId !== null) {
      if (await this.pinProjectBanner(chatId, sentId, previous?.pinnedMessageId)) {
        pms.setPinnedMessageId(chatId, sentId);
      }
    } else if (previous?.pinnedMessageId) {
      await this.unpinProjectBanner(chatId, previous.pinnedMessageId);
    }
  }

  /** `/codex <prompt>` in project mode: worker on the active project, with any waiting files. */
  private async startProjectWorker(ctx: Context, project: ProjectRow, prompt: string): Promise<void> {
    const chatId = ctx.chat!.id;
    const attachments = this.pendingAttachments.take(chatId);
    const target = this.brainTurnTarget(chatId, project);
    const conv = this.deps.conversationService.getOrCreateConversation({
      source: "telegram_bot",
      externalId: target.externalId,
      chatType: "bot",
      title: target.title ?? `Project ${project.slug}`,
    });
    const label = `${project.slug}: ${prompt.slice(0, 50)}`;
    const progress = createWorkerProgressReporter(ctx.api, chatId);

    this.deps.conversationService.appendMessage({
      conversationId: conv.id,
      role: "user",
      senderName: "Edoardo",
      content: `/codex ${prompt}${attachments.length > 0 ? `\n[Attached: ${attachments.map((a) => a.path).join(", ")}]` : ""}`,
    });
    await this.sendMarkdown(
      chatId,
      `Starting a Codex worker on **${project.slug}**${attachments.length > 0 ? ` with ${attachments.length} attachment(s)` : ""}...`
    );

    const sessionPromise = this.deps.codexService.startSession({
      projectSlug: project.slug,
      prompt,
      attachments: attachments.map((a) => a.path),
      onProgress: (u) => progress.update(label, u),
    });
    void this.syncPinnedProjectBanner(chatId);

    void sessionPromise
      .finally(() => progress.finish(label))
      .then(async (res) => {
        this.recordWorkerResult(conv.id, label, res);
        const diff = res.gitDiffStat ? `\n\n**Git summary:**\n\`\`\`\n${res.gitDiffStat}\n\`\`\`` : "";
        await this.sendMarkdown(
          chatId,
          `**Codex finished** (${label}, session \`${res.session.id}\`, exit \`${res.exitCode}\`):\n\n${res.responseText}${diff}`
        );
        void this.syncPinnedProjectBanner(chatId);
      })
      .catch(async (err) => {
        await ctx.reply(`Codex error on "${project.slug}": ${err instanceof Error ? err.message : String(err)}`);
        void this.syncPinnedProjectBanner(chatId);
      });
  }

  private async leaveProjectMode(chatId: number | string): Promise<void> {
    const prev = this.deps.projectModeService?.exit(chatId) ?? null;
    if (prev?.pinnedMessageId) {
      await this.unpinProjectBanner(chatId, prev.pinnedMessageId);
    }
    await this.sendMarkdown(
      chatId,
      prev
        ? `Left project mode for **${prev.projectSlug}**. Back to the normal assistant.`
        : "You are not in project mode. Use `/project <name>` to enter it.",
      { remove_keyboard: true }
    );
  }

  /** Handles taps on the persistent project-mode bottom bar buttons before normal chat routing. */
  private async handleProjectModeShortcut(chatId: number | string, text: string): Promise<boolean> {
    const action = parseProjectModeShortcut(text);
    if (!action) return false;
    const pms = this.deps.projectModeService;
    if (!pms) return false;

    if (action === "exit") {
      await this.leaveProjectMode(chatId);
      return true;
    }
    if (action === "switch") {
      await this.enterProjectMode(chatId, "");
      return true;
    }
    // action === "status"
    const active = pms.getActiveProject(chatId);
    if (!active) {
      await this.sendMarkdown(
        chatId,
        "You are not in project mode. Use `/project <name>` to enter it.",
        { remove_keyboard: true }
      );
      return true;
    }
    await this.showProjectStatus(chatId, active);
    return true;
  }

  private registerProjectModeCommands(bot: Bot): void {
    bot.command("project", async (ctx) => {
      const pms = this.deps.projectModeService;
      const parts = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
      if (!pms) {
        await ctx.reply("Project mode is not available in this setup.");
        return;
      }

      if (parts.length === 0) {
        const active = pms.getActiveProject(ctx.chat.id);
        if (active) {
          await this.showProjectStatus(ctx.chat.id, active);
          return;
        }
        await this.enterProjectMode(ctx.chat.id, ""); // no name: project picker
        return;
      }

      if (["off", "exit", "stop", "esci"].includes(parts[0].toLowerCase()) && parts.length === 1) {
        await this.leaveProjectMode(ctx.chat.id);
        return;
      }

      // `/project <name> [path]` — a path (starting with / or ~) registers the folder under that name.
      const pathIdx = parts.findIndex((p, i) => i > 0 && /^[/~]/.test(p));
      const name = (pathIdx === -1 ? parts : parts.slice(0, pathIdx)).join(" ");
      const explicitPath = pathIdx === -1 ? undefined : parts.slice(pathIdx).join(" ");
      await this.enterProjectMode(ctx.chat.id, name, explicitPath);
    });

    bot.command("exit", async (ctx) => {
      await this.leaveProjectMode(ctx.chat.id);
    });
  }

  private registerAttachmentHandler(bot: Bot): void {
    bot.on(["message:photo", "message:document"], async (ctx) => {
      const msg = ctx.message;
      const caption = (msg.caption ?? "").trim();
      let file: IncomingTelegramFile;
      if (msg.photo && msg.photo.length > 0) {
        const largest = msg.photo[msg.photo.length - 1];
        file = {
          fileId: largest.file_id,
          fileName: `photo-${largest.file_unique_id}.jpg`,
          mimeType: "image/jpeg",
          sizeBytes: largest.file_size,
        };
      } else if (msg.document) {
        file = {
          fileId: msg.document.file_id,
          fileName: msg.document.file_name ?? `file-${msg.document.file_unique_id}`,
          mimeType: msg.document.mime_type,
          sizeBytes: msg.document.file_size,
        };
      } else {
        return;
      }

      if (msg.media_group_id) {
        this.mediaGroups.add(`${ctx.chat.id}:${msg.media_group_id}`, file, caption, (files, text) => {
          void this.handleIncomingFiles(ctx, files, text);
        });
        return;
      }
      await this.handleIncomingFiles(ctx, [file], caption);
    });
  }

  private async handleIncomingFiles(
    ctx: Context,
    files: IncomingTelegramFile[],
    caption: string
  ): Promise<void> {
    const chatId = ctx.chat!.id;
    const attachmentService = this.deps.attachmentService;
    const token = this.deps.config.TELEGRAM_BOT_TOKEN;
    if (!attachmentService || !token) {
      await ctx.reply("Attachments are not enabled in this setup.");
      return;
    }

    const project = this.deps.projectModeService?.getActiveProject(chatId) ?? null;
    const scope = project?.slug ?? "general";
    const saved: StoredAttachment[] = [];
    const failures: string[] = [];

    for (const f of files) {
      if (f.sizeBytes && f.sizeBytes > TELEGRAM_MAX_DOWNLOAD_BYTES) {
        failures.push(`${f.fileName}: larger than 20 MB (Telegram bot download limit)`);
        continue;
      }
      try {
        const data = await downloadTelegramFile(ctx.api, token, f.fileId);
        saved.push(attachmentService.save({ scope, fileName: f.fileName, data, mimeType: f.mimeType }));
      } catch (err) {
        this.deps.logger.warn({ err, fileName: f.fileName }, "Failed to download Telegram attachment");
        failures.push(`${f.fileName}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (failures.length > 0) {
      await ctx.reply(`Could not save:\n${failures.map((x) => `- ${x}`).join("\n")}`);
    }
    if (saved.length === 0) return;

    if (caption && !caption.startsWith("/")) {
      this.enqueueBrainTurn(ctx, caption, saved);
      return;
    }

    const waiting = this.pendingAttachments.add(chatId, saved);
    const where = project ? ` for **${project.slug}**` : "";
    await this.sendMarkdown(
      chatId,
      `📎 Saved ${saved.map((a) => `\`${a.fileName}\``).join(", ")}${where}. Tell me what to do with ${waiting.length > 1 ? `these ${waiting.length} files` : "it"}.`
    );
    if (project) void this.syncPinnedProjectBanner(chatId);
  }

  private buildJobsView(chatId?: number | string): { text: string; keyboard: InlineKeyboard } {
    const active = this.jobTracker.listActive();
    const recent = this.jobTracker.listRecent(5);
    let pendingTriageWindows: PendingTriageWindowSummary[] = [];
    if (this.deps.triageService) {
      pendingTriageWindows = describeMonitoredChats(
        this.deps.conversationService,
        this.deps.triageService.queue,
        { monitoringOnly: true }
      )
        .filter((m) => m.pending_messages > 0)
        .map((m) => ({
          projectSlug: m.project,
          chatTitle: m.chat?.title ?? m.link_id,
          platform: m.chat?.platform,
          messageCount: m.pending_messages,
          nextCheckAt: m.next_check_at,
        }));
    }
    const pendingApprovalsCount = this.deps.approvalService.listPendingActions(20).length;
    const activeProjectSlug =
      chatId !== undefined
        ? (this.deps.projectModeService?.getActiveProject(chatId)?.slug ?? null)
        : null;
    const text = formatJobsReport({
      active,
      recent,
      pendingTriageWindows,
      pendingApprovalsCount,
      activeProjectSlug,
    });

    const kb = new InlineKeyboard().text("🔄 Refresh", "jobs:refresh");
    const cancellable = active.filter((j) => j.canCancel).slice(0, 4);
    for (const j of cancellable) {
      const shortLabel = j.title.length > 28 ? `${j.title.slice(0, 27)}…` : j.title;
      kb.row().text(`⏹ Cancel ${shortLabel}`, `jobs:cancel:${j.id}`);
    }
    return { text, keyboard: kb };
  }

  private async handleJobsCallback(
    ctx: Context,
    action: string | undefined,
    jobId: string | undefined
  ): Promise<void> {
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    const messageId = ctx.callbackQuery?.message?.message_id;

    if (action === "cancel" && jobId) {
      const res = this.jobTracker.cancelJob(jobId);
      await ctx
        .answerCallbackQuery({ text: res.ok ? "Cancelled" : (res.reason ?? "Could not cancel").slice(0, 180) })
        .catch(() => undefined);
    } else {
      await ctx.answerCallbackQuery({ text: "Refreshed" }).catch(() => undefined);
    }

    if (!chatId) return;
    const { text, keyboard } = this.buildJobsView(chatId);
    if (messageId) {
      await this.editMarkdown(chatId, messageId, text, keyboard);
    } else {
      await this.sendMarkdown(chatId, text, keyboard);
    }
  }

  private registerTextHandler(bot: Bot): void {
    bot.on("message:text", async (ctx) => {
      const text = ctx.message.text.trim();
      if (!text || text.startsWith("/")) return;
      if (await this.handleProjectModeShortcut(ctx.chat.id, text)) return;
      // Dispatch asynchronously so grammY stays responsive to `/jobs`, `/cancel`,
      // and inline buttons while a brain turn is thinking or running tools.
      this.enqueueBrainTurn(ctx, text);
    });
  }

  private enqueueBrainTurn(
    ctx: Context,
    text: string,
    newAttachments: StoredAttachment[] = []
  ): void {
    const chatId = ctx.chat!.id;
    const chatKey = String(chatId);
    const project = this.deps.projectModeService?.getActiveProject(chatId) ?? null;
    const isBusy =
      this.activeChatTurns.has(chatKey) || (this.chatTurnQueues.get(chatKey)?.length ?? 0) > 0;
    const abortController = new AbortController();

    const item: QueuedBrainTurn = {
      ctx,
      chatId,
      text,
      newAttachments,
      abortController,
      job: undefined as never,
      statusMessage: null,
      cancelledBeforeStart: false,
    };

    item.job = this.jobTracker.startJob({
      kind: "brain",
      title: project ? `[${project.slug}] ${text}` : `Chat: ${text}`,
      status: isBusy ? "queued" : "running",
      phase: isBusy
        ? "Queued behind current request…"
        : project
          ? `Loading ${project.slug} context…`
          : "Thinking…",
      meta: {
        chatId: chatKey,
        projectSlug: project?.slug,
      },
      cancel: () => {
        abortController.abort();
        const queue = this.chatTurnQueues.get(chatKey);
        if (queue) {
          const idx = queue.indexOf(item);
          if (idx !== -1) {
            queue.splice(idx, 1);
            item.cancelledBeforeStart = true;
            if (item.newAttachments.length > 0) {
              this.pendingAttachments.restore(chatId, item.newAttachments);
            }
            const pendingMsg = item.statusMessage;
            item.statusMessage = null;
            if (pendingMsg) {
              void pendingMsg.then((id) =>
                id !== null ? ctx.api.deleteMessage(chatId, id).catch(() => undefined) : undefined
              );
            }
          }
        }
      },
    });

    if (isBusy) {
      item.statusMessage = ctx.api
        .sendMessage(
          chatId,
          "⏳ Queued behind your current request… <i>(use /jobs to see progress)</i>",
          { parse_mode: "HTML" }
        )
        .then((m) => m.message_id)
        .catch(() => null);
    } else {
      const now = Date.now();
      const initialHtml = formatTurnStatus(
        {
          phaseIcon: project ? "📂" : "🤔",
          phase: project ? `Loading ${project.slug} context…` : "Thinking…",
          phaseStartedAt: now,
          turnStartedAt: now,
          steps: [],
          projectSlug: project?.slug,
        },
        now
      );
      item.statusMessage = ctx.api
        .sendMessage(chatId, initialHtml, { parse_mode: "HTML" })
        .then((m) => m.message_id)
        .catch(() => null);
    }

    const queue = this.chatTurnQueues.get(chatKey) ?? [];
    queue.push(item);
    this.chatTurnQueues.set(chatKey, queue);
    void this.drainChatQueue(chatKey);
  }

  private async drainChatQueue(chatKey: string): Promise<void> {
    if (this.activeChatTurns.has(chatKey)) return;
    this.activeChatTurns.add(chatKey);
    try {
      while (true) {
        const queue = this.chatTurnQueues.get(chatKey);
        const next = queue?.shift();
        if (!next) {
          this.chatTurnQueues.delete(chatKey);
          break;
        }
        if (next.cancelledBeforeStart || next.abortController.signal.aborted) {
          if (!next.job.isFinished()) next.job.cancel("Cancelled");
          continue;
        }
        await this.runBrainTurn(next);
      }
    } finally {
      this.activeChatTurns.delete(chatKey);
    }
  }

  /** One brain turn: a text message, or files sent with a caption. Project mode scopes it. */
  private async runBrainTurn(item: QueuedBrainTurn): Promise<void> {
    const { ctx, chatId, text, newAttachments, abortController, job } = item;
    const project = this.deps.projectModeService?.getActiveProject(chatId) ?? null;
    const turn = this.brainTurnTarget(chatId, project);
    // Files sent earlier without a caption ride along with this message.
    const attachments = [...this.pendingAttachments.take(chatId), ...newAttachments];
    if (project && attachments.length > 0) void this.syncPinnedProjectBanner(chatId);
    const progress = project ? createWorkerProgressReporter(ctx.api, chatId) : null;

    const typingInterval = setInterval(() => {
      void ctx.api.sendChatAction(chatId, "typing").catch(() => undefined);
    }, 4500);
    void ctx.api.sendChatAction(chatId, "typing").catch(() => undefined);

    const turnStartedAt = Date.now();
    const statusState: TurnProgressState = {
      phaseIcon: project ? "📂" : "🤔",
      phase: project ? `Loading ${project.slug} context…` : "Thinking…",
      phaseStartedAt: turnStartedAt,
      turnStartedAt,
      steps: [],
      projectSlug: project?.slug,
    };

    // Status message showing live turn progress; updates are serialized so they apply in order.
    let statusMessage: Promise<number | null> | null = item.statusMessage;
    item.statusMessage = null;
    let lastRenderedHtml = "";
    let statusCleared = false;

    const pushStatus = () => {
      if (statusCleared) return;
      const html = formatTurnStatus(statusState);
      if (html === lastRenderedHtml) return;
      lastRenderedHtml = html;
      statusMessage = statusMessage
        ? statusMessage.then(async (id) => {
            if (statusCleared) return id;
            if (id !== null) {
              await ctx.api
                .editMessageText(chatId, id, html, { parse_mode: "HTML" })
                .catch(() => undefined);
            }
            return id;
          })
        : ctx.api
            .sendMessage(chatId, html, { parse_mode: "HTML" })
            .then((m) => m.message_id)
            .catch(() => null);
    };

    const clearStatus = async () => {
      statusCleared = true;
      const pending = statusMessage;
      statusMessage = null;
      const id = pending ? await pending : null;
      if (id !== null) await ctx.api.deleteMessage(chatId, id).catch(() => undefined);
    };

    // Push immediately in case the turn just transitioned from "queued" to "running".
    job.setPhase(statusState.phase, "running");
    pushStatus();

    const heartbeatInterval = setInterval(() => {
      pushStatus();
    }, 8000);

    try {
      const senderName =
        [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(" ").trim() ||
        ctx.from?.username ||
        "Edoardo";

      const result = await this.deps.brainService.handleMessage({
        source: "telegram_bot",
        externalId: turn.externalId,
        title: turn.title,
        text,
        senderName,
        attachments,
        projectMode: turn.projectMode,
        signal: abortController.signal,
        jobHandle: job,
        onCodexProgress: progress?.update,
        onStatus: (event) => {
          const now = Date.now();
          if (event.type === "context_start") {
            statusState.phaseIcon = "📂";
            statusState.phase = `Loading ${event.projectSlug ?? "project"} context…`;
            statusState.phaseStartedAt = now;
          } else if (event.type === "thinking") {
            statusState.phaseIcon = "🤔";
            statusState.phase = event.afterTools
              ? `Analyzing results (step ${event.step})…`
              : "Thinking…";
            statusState.phaseStartedAt = now;
          } else if (event.type === "tool_start") {
            statusState.steps.push({
              toolName: event.name,
              target: extractToolTarget(event.args),
              status: "running",
              startedAt: now,
            });
          } else if (event.type === "tool_end") {
            for (let i = statusState.steps.length - 1; i >= 0; i--) {
              const s = statusState.steps[i];
              if (s.toolName === event.name && s.status === "running") {
                s.status = event.ok ? "done" : "failed";
                s.finishedAt = now;
                s.error = event.error;
                break;
              }
            }
          } else if (event.type === "finalizing") {
            statusState.phaseIcon = "✍️";
            statusState.phase = "Writing final reply…";
            statusState.phaseStartedAt = now;
          }
          pushStatus();
        },
      });

      clearInterval(heartbeatInterval);
      await clearStatus();
      if (!job.isFinished()) job.complete();

      await this.sendMarkdown(
        chatId,
        project ? `📂 **${project.slug}**\n${result.reply}` : result.reply
      );
      if (project) void this.syncPinnedProjectBanner(chatId);

      if (result.pendingActions.length > 1 && result.pendingGroupId) {
        await this.sendGroupedPendingActionsPrompt(
          chatId,
          result.pendingGroupId,
          result.pendingActions
        );
      } else {
        for (const pending of result.pendingActions) {
          await this.sendPendingActionPrompt(chatId, pending);
        }
      }

      for (const view of result.linkRequests) {
        await this.sendLinkChoicePrompt(chatId, view);
      }

      for (const task of result.spawnedCodexTasks) {
        void task.promise
          .finally(() => progress?.finish(task.label))
          .then(async (res) => {
            if (project) this.recordWorkerResult(result.conversationId, task.label, res);
            const diff = res.gitDiffStat ? `\n\n**Git summary:**\n\`\`\`\n${res.gitDiffStat}\n\`\`\`` : "";
            const msg = `**Codex finished** (${task.label}, session \`${res.session.id}\`, exit \`${res.exitCode}\`):\n\n${res.responseText}${diff}`;
            await this.sendMarkdown(chatId, msg);
            if (project) void this.syncPinnedProjectBanner(chatId);
          })
          .catch(async (err) => {
            await ctx.api.sendMessage(
              chatId,
              `Codex failed (${task.label}): ${err instanceof Error ? err.message : String(err)}`
            );
            if (project) void this.syncPinnedProjectBanner(chatId);
          });
      }
    } catch (err) {
      clearInterval(heartbeatInterval);
      await clearStatus();
      const msg = err instanceof Error ? err.message : String(err);
      if (abortController.signal.aborted) {
        if (!job.isFinished()) job.cancel("Cancelled by user");
        await ctx.reply("⏹ Request cancelled.").catch(() => undefined);
      } else {
        if (!job.isFinished()) job.fail(msg);
        this.pendingAttachments.restore(chatId, attachments);
        this.deps.logger.error({ err }, "Failed handling Telegram text message");
        await ctx.reply(`Error: ${msg}`).catch(() => undefined);
      }
    } finally {
      clearInterval(heartbeatInterval);
      clearInterval(typingInterval);
    }
  }
}
