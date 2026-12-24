import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bot, HttpError, InlineKeyboard, InputFile, Keyboard } from "grammy";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import type { PendingActionRow, ReminderRow } from "../db/schema.js";
import {
  actionVersion, CODING_ACTIONS, isCodingAction, plainFileName, type ActionCard, type ApprovalService,
} from "../services/approval.service.js";
import type { BrainService } from "../services/brain.service.js";
import type { CodexExecutionResult, CodexService } from "../services/codex.service.js";
import type { T3Update } from "../services/t3/reports.js";
import type { ConversationService } from "../services/conversation.service.js";
import { senderLabel } from "../services/sender-contact.service.js";
import type { EmailService } from "../services/email.service.js";
import type { EmailPasswordLinks } from "../services/email-password-links.js";
import type { ServiceStatusService } from "../services/service-status.service.js";
import { buildServiceStatusView } from "./service-status.view.js";
import type { MemoryService } from "../services/memory.service.js";
import {
  platformLabel,
  platformOfSource,
  sourceLabel,
  type LinkedResult,
  type LinkOutcome,
  type LinkRequestView,
  type LinkService,
} from "../services/link.service.js";
import type { TelegramUserService } from "../services/telegram-user.service.js";
import type { TriageNotification, TriageService } from "../services/triage.service.js";
import type {
  AttentionDigestNotification,
  AttentionNotification,
  AttentionService,
} from "../services/attention.service.js";
import {
  buildChatContextView,
  type ChatContextService,
  type ChatContextView,
  type ContextNotification,
} from "../services/chat-context.service.js";
import type { ImportanceRulesStore } from "../services/importance-rules.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import { outgoingChannel, outgoingPreview, recordDraftEdit, restyleDraft, stillGenerated } from "../services/outgoing-draft.js";
import {
  parseOrigin,
  replyTextOf,
  sessionOrigin,
  type CodexCompletion,
  type CodexOrigin,
} from "../services/codex-handoff.js";
import { formatDuration } from "../utils/time.js";
import { describeMonitoredChats } from "../services/triage-queue.js";
import {
  JobTrackerService,
  formatActionTypeLabel,
  formatJobsReport,
  jobsApprovalPreview,
  type JobHandle,
  type PendingTriageWindowSummary,
} from "../services/job-tracker.service.js";
import type { McpHubService } from "../mcp/hub.service.js";
import { pickChat } from "../tools/chat-match.js";
import { ChatgptRequestError, type ChatgptRequestService } from "../services/chatgpt-request.service.js";
import type { Logger } from "../utils/logger.js";
import { chunkTelegramMessage, markdownToTelegramHtml } from "./formatters.js";
import {
  PLAIN_MAX_LEN,
  RICH_MAX_LEN,
  escapeRichHtml,
  gitSummaryMarkdown,
  isMessageNotModifiedError,
  literalMarkdown,
  prepareRichMarkdown,
  richBlocksToPlainText,
  richHtmlToPlainText,
} from "./rich.js";
import type { CommandContext, Context, Filter } from "grammy";
import type { AttachmentService, StoredAttachment } from "../services/attachment.service.js";
import type { ProjectModeService } from "../services/project-mode.service.js";
import type { ProjectRow, TelegramTopicRow } from "../db/schema.js";
import {
  TelegramTopicsService,
  buildTelegramTopicLink,
  isStaleThreadError,
  isTopicsUnsupportedError,
  projectTopicKey,
  type EnsureTopicResult,
  type FixedTopicKind,
} from "../services/telegram-topics.service.js";
import { formatCategories } from "./reminder-board.view.js";
import { ReminderListCatalog } from "../services/reminder-lists.js";
import { ReminderBoardController } from "./reminder-board.js";
import { AlertsBoardController } from "./alerts-board.js";
import type { Controls } from "../automations/contracts.js";
import { PrivateOrigin } from "../automations/login/access.js";
import type { WorkflowMonitor } from "../automations/workflow/monitor.js";
import type { WorkflowStudio } from "../automations/workflow/studio.js";
import { AutomationBoardController } from "./automation-board.js";
import type { ActionLookup } from "./workflow-changes.js";
import { WorkflowDraftsController } from "./workflow-drafts.js";
import type { WorkflowPort, WorkflowView } from "./workflow-port.js";
import { WorkflowRunsController } from "./workflow-runs.js";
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
  buildAlertsTopicKeyboard,
  buildGeneralTopicKeyboard,
  buildJobsTopicKeyboard,
  buildKeyboardForTopic,
  buildProjectTopicKeyboard,
  buildRemindersTopicKeyboard,
  parseTopicShortcut,
} from "./topic-keyboards.js";
import {
  extractToolTarget,
  formatTurnStatus,
  type TurnProgressState,
} from "./tool-status.js";

/** Bot API limits for files a bot sends, and for their captions. */
const MAX_BOT_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_CAPTION_LENGTH = 1024;
const POLL_RETRY_MS = 30_000;

/** `/codex` and `/reply`: a prompt often starts on its own line. */
const TARGET_AND_PROMPT = /^(\S+)\s+([\s\S]+)$/;

const SHORT_LABEL: Record<string, string> = { telegram_user: "TG", whatsapp: "WA", email: "Email" };

function agentOf(action: PendingActionRow): "T3" | "Codex" {
  return action.actionType.endsWith("_t3_thread") ? "T3" : "Codex";
}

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
  /** Important-only notifications; handles the "Stop reminders" button */
  attentionService?: AttentionService;
  /** Edoardo's general rule of what is important (/rules) */
  importanceRules?: ImportanceRulesStore;
  /** Per-chat running context service (/context) */
  chatContextService?: ChatContextService;
  /** Manages Telegram private-chat subtopics (fixed Reminders + one per followed project) */
  topicsService?: TelegramTopicsService;
  /** Reminder categories for the board */
  reminderLists?: ReminderListCatalog;
  /** Outgoing personal-style humanizer middleware */
  messageHumanizer?: MessageHumanizerService;
  /** Absent = no "Ask ChatGPT" button */
  chatgptRequests?: ChatgptRequestService;
  /** Live check of everything Toro depends on (/status) */
  serviceStatus?: ServiceStatusService;
  /** One-time pages to set an email password (/password) */
  emailPasswordLinks?: EmailPasswordLinks;
  /** Saved automations (/automations). They also need TELEGRAM_OWNER_CHAT_ID to be set. */
  automations?: Controls;
  /** Workflow drafts: chat, JSON, review and publication. Needs `automations` and `workflowMonitor`. */
  workflowStudio?: WorkflowStudio;
  /** Workflow runs: live checklist, questions and approvals. Needs `automations` and `workflowStudio`. */
  workflowMonitor?: WorkflowMonitor;
  /** Optional Bot factory override (used in tests) */
  createBot?: (token: string) => Bot;
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

interface SendOptions {
  throwOnStaleThread?: boolean;
  /** Collects the id of every message sent (one per chunk) */
  sentIds?: number[];
}

interface CallbackTap {
  ctx: Filter<Context, "callback_query:data">;
  chatId: number;
  threadId?: number;
  cardMessageId?: number;
  prefix: string;
  arg1?: string;
  arg2?: string;
  arg3?: string;
}

/** Returning undefined lets a disabled or incomplete button get the default answer. */
type CallbackHandler = (tap: CallbackTap) => Promise<unknown> | undefined;

/** Buttons that decide the proposals on the card they sit on. */
const CARD_DECISION_PREFIXES = new Set(["act_ok", "act_no", "grp_all", "grp_info", "grp_codex", "grp_no", "cx_go", "rp_send"]);

function approvalButton(action: PendingActionRow) {
  return `${action.id}:${actionVersion(action).slice(0, 20)}`;
}

function groupVersion(actions: PendingActionRow[]) {
  return createHash("sha256").update(actions.map(actionVersion).sort().join(".")).digest("base64url").slice(0, 20);
}

/** `text` is Markdown and code-built; the names come from the chat. */
function replyHeading(text: string, origin: CodexOrigin, chatTitle: string | undefined, end: string): string {
  return `${text} ${literalMarkdown(origin.requester ?? "them")} in "${literalMarkdown(chatTitle ?? "the chat")}"${end}`;
}

function quoteLines(text: string): string {
  return text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

type BotCommandContext = CommandContext<Context>;

type TelegramCommand = {
  command: string;
  handler: (this: TelegramBotService, ctx: BotCommandContext, bot: Bot) => Promise<void>;
} & ({ menuOrder: number; description: string } | { menuOrder: null });

interface QueuedBrainTurn {
  ctx: Context;
  chatId: number;
  threadId?: number;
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
  /** The next text Edoardo sends is a new Codex prompt, a reply text or a follow-up (by chat/topic) */
  private readonly pendingInputs = new Map<
    string,
    { kind: "codex_prompt" | "reply" | "codex_followup"; id: string; version?: string; threadId?: number; expiresAt: number }
  >();
  private bot: Bot | null = null;
  private botUserId: string | null = null;
  private botUsername: string | null = null;
  private topicsEnabled = false;
  private running = false;
  private stopped = false;
  /** Set while Telegram could not be reached at start and Toro will try again */
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private jobsSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private cardRetireTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubJobsListeners: Array<() => void> = [];
  /** ⏰ Reminders: pinned live board, TODO cards and quick add (no AI in the loop) */
  private reminderBoard: ReminderBoardController | null = null;
  /** 🔔 Alerts: pinned live waiting-on-you board, urgent VIP/mention pings, draft & manual reply */
  private alertsBoard: AlertsBoardController | null = null;
  /** Workflow runs with their questions and approvals, and workflow drafts */
  private readonly workflows: { runs: WorkflowRunsController; drafts: WorkflowDraftsController; actions: ActionLookup } | null;
  /** `/automations`: saved automations and their history */
  private readonly automationBoard: AutomationBoardController | null;
  /** Telegram refused a button to the web app's address, so it is printed instead */
  private webButtonsRefused = false;

  constructor(private readonly deps: TelegramBotDeps) {
    const { automations, workflowStudio, workflowMonitor } = deps;
    this.jobTracker = deps.jobTracker ?? new JobTrackerService();
    this.workflows = automations && workflowStudio && workflowMonitor
      ? this.createWorkflows(automations, workflowStudio, workflowMonitor) : null;
    this.automationBoard = automations ? this.createAutomationBoard(automations) : null;
  }

  getOwnerChatId(): string | null {
    return (
      this.deps.config.TELEGRAM_OWNER_CHAT_ID ||
      this.deps.database.getSetting("telegram_owner_chat_id") ||
      null
    );
  }

  /**
   * Automations and browser tasks act on real accounts, so the owner must be named in the configuration.
   * The chat ID saved from the first /start is not enough for them.
   */
  private isTrustedOwner(ctx: Context): boolean {
    const owner = this.deps.config.TELEGRAM_OWNER_CHAT_ID;
    return Boolean(owner) && String(ctx.chat?.id) === owner && String(ctx.from?.id) === owner;
  }

  /** The private chat named in the configuration. A workflow shows its messages, files and questions only there. */
  private workflowOwner(): string | null {
    const owner = this.deps.config.TELEGRAM_OWNER_CHAT_ID ?? "";
    // Groups and channels have negative IDs or a @name
    return /^[1-9]\d*$/.test(owner) ? owner : null;
  }

  private rememberOwnerChatId(chatId: number | string): void {
    const str = String(chatId);
    if (!this.getOwnerChatId()) {
      this.deps.database.setSetting("telegram_owner_chat_id", str);
      this.deps.logger.info({ ownerChatId: str }, "Saved Telegram owner chat ID");
      if (this.topicsEnabled) {
        void this.syncOwnerTopics(str);
      }
    }
  }

  /** Extracts the Telegram forum topic thread ID when a message/callback came from a topic. */
  private extractThreadId(ctx: {
    msg?: { is_topic_message?: boolean; message_thread_id?: number };
  }): number | undefined {
    const msg = ctx.msg;
    if (msg?.is_topic_message && typeof msg.message_thread_id === "number") {
      return msg.message_thread_id;
    }
    return undefined;
  }

  /** Isolates per-topic transient state (attachments, turn queue, pending inputs) by chat + thread. */
  private threadScopeKey(chatId: number | string, threadId?: number): string {
    return threadId !== undefined ? `${chatId}:t:${threadId}` : String(chatId);
  }

  private resolveTopic(chatId: number | string, threadId?: number): TelegramTopicRow | null {
    if (threadId === undefined || !this.deps.topicsService) return null;
    return this.deps.topicsService.getTopicByThreadId(chatId, threadId);
  }

  /**
   * Resolves the active scope for an incoming message/command/callback:
   * - Inside a project subtopic -> always scoped to that project (no `/project` needed)
   * - Inside the Reminders subtopic -> reminders scope (never leaks General-chat project mode)
   * - In General chat -> falls back to legacy `/project` mode if active
   */
  private resolveContextScope(
    chatId: number | string,
    threadId?: number
  ): { project: ProjectRow | null; topic: TelegramTopicRow | null } {
    const topic = this.resolveTopic(chatId, threadId);
    if (topic) {
      if (topic.kind === "project" && topic.projectSlug) {
        const project = this.deps.codexService.getProjectBySlug(topic.projectSlug);
        return { project, topic };
      }
      return { project: null, topic };
    }
    if (threadId === undefined) {
      return {
        project: this.deps.projectModeService?.getActiveProject(chatId) ?? null,
        topic: null,
      };
    }
    return { project: null, topic: null };
  }

  /** Distinct projects currently followed (have linked chats, plus any legacy active project). */
  private collectFollowedProjects(chatId: number | string): ProjectRow[] {
    const bySlug = new Map<string, ProjectRow>();
    for (const link of this.deps.conversationService.listProjectLinks()) {
      bySlug.set(link.project.slug, link.project);
    }
    const legacyActive = this.deps.projectModeService?.getActiveProject(chatId);
    if (legacyActive) {
      bySlug.set(legacyActive.slug, legacyActive);
    }
    return [...bySlug.values()];
  }

  /** Returns the persistent bottom button bar for the topic a message belongs to, if any. */
  private topicKeyboardFor(
    chatId: number | string,
    threadId?: number,
    branch?: string | null
  ): Keyboard | undefined {
    const topic = this.resolveTopic(chatId, threadId);
    if (!topic) return undefined;
    return buildKeyboardForTopic(topic, { branch });
  }

  private async postGeneralTopicIntro(chatId: number | string, threadId: number): Promise<void> {
    await this.sendMarkdown(
      chatId,
      [
        "**Chat Generale**",
        "Usa questo topic come chat principale con Toro (qui non compaiono i messaggi dei progetti né dei reminders).",
        "Quando vuoi lavorare su un progetto scrivi es. *\"apri il progetto toro\"* o usa i pulsanti qui sotto.",
      ].join("\n"),
      buildGeneralTopicKeyboard(),
      threadId
    );
  }

  private async postRemindersTopicIntro(chatId: number | string, threadId: number): Promise<void> {
    await this.sendMarkdown(
      chatId,
      [
        "**⏰ Reminders** — your TODOs, the same as on your phone.",
        "Write a TODO here and it is added right away: *chiamare Rossi domani 15* · *latte #spesa* · *palestra ogni lunedì 19*. Several lines add several TODOs.",
        "The pinned list updates by itself. A question ending with **?** goes to Toro.",
      ].join("\n"),
      buildRemindersTopicKeyboard(),
      threadId
    );
  }

  private async postAlertsTopicIntro(chatId: number | string, threadId: number): Promise<void> {
    await this.sendMarkdown(
      chatId,
      [
        "**🔔 Alerts** — live waiting-on-you board pinned here.",
        "Instant pings only for **VIPs** and **@mentions**; everything else updates the board quietly (with calm daytime check-ins). Tap any number to open, draft/send a reply, snooze, move to **⏰ Reminders**, or mute a chat.",
      ].join("\n"),
      buildAlertsTopicKeyboard(),
      threadId
    );
  }

  private async postFixedTopicIntro(chatId: number | string, kind: FixedTopicKind, threadId: number): Promise<void> {
    if (kind === "general") await this.postGeneralTopicIntro(chatId, threadId);
    else if (kind === "reminders") await this.postRemindersTopicIntro(chatId, threadId);
    else if (kind === "alerts") await this.postAlertsTopicIntro(chatId, threadId);
    else await this.postJobsTopicIntro(chatId, threadId);
  }

  /** Opens (or reopens after a deletion in Telegram) a fixed topic, posting its intro when new. */
  private async ensureFixedTopicFor(
    chatId: number | string,
    kind: FixedTopicKind,
    recreate: boolean
  ): Promise<EnsureTopicResult> {
    const topics = this.deps.topicsService!;
    const res = recreate
      ? await topics.recreateFixedTopic(this.bot!.api, chatId, kind)
      : await topics.ensureFixedTopic(this.bot!.api, chatId, kind);
    if (res.created) await this.postFixedTopicIntro(chatId, kind, res.topic.threadId);
    return res;
  }

  /** The thread of a fixed topic, or nothing where topics cannot be used. */
  private async fixedTopicThread(chatId: number | string, kind: FixedTopicKind, recreate: boolean): Promise<number | undefined> {
    if (!this.topicsEnabled || !this.deps.topicsService) return undefined;
    try {
      return (await this.ensureFixedTopicFor(chatId, kind, recreate)).topic.threadId;
    } catch (err) {
      if (isTopicsUnsupportedError(err)) this.topicsEnabled = false;
      this.deps.logger.warn({ err, target: kind }, "Cannot open the subtopic; falling back to General chat");
      return undefined;
    }
  }

  /** Rich HTML into a fixed topic (falls back to the main chat without topics). */
  private async sendHtmlToFixedTopic(
    chatId: number | string,
    kind: FixedTopicKind,
    html: string,
    keyboard?: InlineKeyboard
  ): Promise<{ messageId: number | null; threadId?: number }> {
    if (!this.bot || !this.topicsEnabled || !this.deps.topicsService) {
      return { messageId: await this.sendRichHtml(chatId, html, keyboard) };
    }
    try {
      const { topic } = await this.ensureFixedTopicFor(chatId, kind, false);
      try {
        return { messageId: await this.sendRichHtml(chatId, html, keyboard, topic.threadId), threadId: topic.threadId };
      } catch (err) {
        if (!isStaleThreadError(err)) throw err;
        const fresh = await this.ensureFixedTopicFor(chatId, kind, true);
        return {
          messageId: await this.sendRichHtml(chatId, html, keyboard, fresh.topic.threadId),
          threadId: fresh.topic.threadId,
        };
      }
    } catch (err) {
      this.deps.logger.warn({ err, target: kind }, "Failed routing message to subtopic; falling back to General chat");
      return { messageId: await this.sendRichHtml(chatId, html, keyboard) };
    }
  }

  private createReminderBoard(): ReminderBoardController {
    const reminderService = this.deps.memoryService.reminders;
    const reminderLists =
      this.deps.reminderLists ??
      new ReminderListCatalog(reminderService);
    const boardKey = (chatId: number | string) => `telegram_reminder_board:${chatId}`;
    return new ReminderBoardController({
      reminderService,
      conversationService: this.deps.conversationService,
      reminderLists,
      approvalService: this.deps.approvalService,
      codexService: this.deps.codexService,
      logger: this.deps.logger,
      port: {
        ownerChatId: () => this.getOwnerChatId(),
        sendToReminders: async (html, keyboard) => {
          const chatId = this.getOwnerChatId();
          if (!chatId) return { messageId: null };
          return this.sendHtmlToFixedTopic(chatId, "reminders", html, keyboard);
        },
        sendHtml: (chatId, html, keyboard, threadId) => this.sendRichHtml(chatId, html, keyboard, threadId),
        editHtml: (chatId, messageId, html, keyboard) => this.editRichHtml(chatId, messageId, html, keyboard),
        deleteMessage: async (chatId, messageId) => {
          await this.bot?.api.deleteMessage(chatId, messageId).catch(() => undefined);
        },
        pin: (chatId, messageId, previousId) => this.pinProjectBanner(chatId, messageId, previousId),
        getPinnedBoardId: (chatId) => {
          const value = Number(this.deps.database.getSetting(boardKey(chatId)));
          return Number.isInteger(value) && value > 0 ? value : null;
        },
        setPinnedBoardId: (chatId, messageId) => this.deps.database.setSetting(boardKey(chatId), String(messageId)),
        askText: async (chatId, threadId, prompt, placeholder) => {
          if (!this.bot) return null;
          // Otherwise the text could go out as the reply or prompt that was asked for before
          this.dropQuestions(chatId, threadId);
          const sent = await this.bot.api.sendMessage(chatId, prompt, {
            ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
            reply_markup: { force_reply: true, input_field_placeholder: placeholder.slice(0, 64) },
          });
          return sent.message_id;
        },
        projectOfThread: (chatId, threadId) => {
          const topic = this.resolveTopic(chatId, threadId);
          return topic?.kind === "project" && topic.projectSlug
            ? this.deps.codexService.getProjectBySlug(topic.projectSlug)
            : null;
        },
      },
    });
  }

  private createAlertsBoard(): AlertsBoardController | null {
    const attentionService = this.deps.attentionService;
    if (!attentionService) return null;
    const boardKey = (chatId: number | string) => `telegram_alerts_board:${chatId}`;
    const digestKey = (chatId: number | string) => `telegram_alerts_digest:${chatId}`;
    return new AlertsBoardController({
      database: this.deps.database,
      attentionService,
      conversationService: this.deps.conversationService,
      reminderService: this.deps.memoryService.reminders,
      approvalService: this.deps.approvalService,
      messageHumanizer: this.deps.messageHumanizer,
      chatgptRequests: this.deps.chatgptRequests,
      logger: this.deps.logger,
      port: {
        ownerChatId: () => this.getOwnerChatId(),
        sendToAlerts: async (html, keyboard) => {
          const chatId = this.getOwnerChatId();
          if (!chatId) return { messageId: null };
          return this.sendHtmlToFixedTopic(chatId, "alerts", html, keyboard);
        },
        sendHtml: (chatId, html, keyboard, threadId) => this.sendRichHtml(chatId, html, keyboard, threadId),
        editHtml: (chatId, messageId, html, keyboard) => this.editRichHtml(chatId, messageId, html, keyboard),
        deleteMessage: async (chatId, messageId) => {
          await this.bot?.api.deleteMessage(chatId, messageId).catch(() => undefined);
        },
        pin: (chatId, messageId, previousId) => this.pinProjectBanner(chatId, messageId, previousId),
        getPinnedBoardId: (chatId) => {
          const value = Number(this.deps.database.getSetting(boardKey(chatId)));
          return Number.isInteger(value) && value > 0 ? value : null;
        },
        setPinnedBoardId: (chatId, messageId) => this.deps.database.setSetting(boardKey(chatId), String(messageId)),
        getDigestMessageId: (chatId) => {
          const value = Number(this.deps.database.getSetting(digestKey(chatId)));
          return Number.isInteger(value) && value > 0 ? value : null;
        },
        setDigestMessageId: (chatId, messageId) =>
          this.deps.database.setSetting(digestKey(chatId), messageId ? String(messageId) : ""),
        askText: async (chatId, threadId, prompt, placeholder) => {
          if (!this.bot) return null;
          // Otherwise the text could go out as the reply or prompt that was asked for before
          this.dropQuestions(chatId, threadId);
          const sent = await this.bot.api.sendMessage(chatId, prompt, {
            ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
            reply_markup: { force_reply: true, input_field_placeholder: placeholder.slice(0, 64) },
          });
          return sent.message_id;
        },
      },
    });
  }

  private createAutomationBoard(controls: Controls): AutomationBoardController {
    return new AutomationBoardController({
      controls,
      timeZone: this.deps.config.TZ,
      workflows: this.workflows ?? undefined,
      port: {
        sendHtml: (chatId, html, keyboard, threadId) => this.sendRichHtml(chatId, html, keyboard, threadId),
        editHtml: (chatId, messageId, html, keyboard) => this.editRichHtml(chatId, messageId, html, keyboard),
        askText: async (chatId, threadId, prompt, placeholder) => {
          // Otherwise the JSON could go out as the reply or prompt that was asked for before
          this.dropQuestions(chatId, threadId);
          await this.bot?.api.sendMessage(chatId, prompt, {
            ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
            reply_markup: { force_reply: true, input_field_placeholder: placeholder },
          });
        },
      },
    });
  }

  /** Every question that waits for a text in this chat, workflow chats included. */
  private dropQuestions(chatId: number | string, threadId?: number): void {
    this.pendingInputs.delete(this.threadScopeKey(chatId, threadId));
    this.reminderBoard?.cancelInput(chatId, threadId);
    this.alertsBoard?.cancelInput(chatId, threadId);
    this.automationBoard?.cancelInput(chatId, threadId);
    this.dropWorkflowQuestions(chatId, threadId);
  }

  private dropWorkflowQuestions(chatId: number | string, threadId?: number): void {
    this.workflows?.runs.cancelInput({ chatId, threadId });
    this.workflows?.drafts.cancelInput({ chatId, threadId });
  }

  private createWorkflows(controls: Controls, studio: WorkflowStudio, monitor: WorkflowMonitor) {
    const { config, database, logger } = this.deps;
    // A changed owner must never continue editing a checklist in the previous owner's chat.
    const ownerSetting = (key: string) => `${key}:${this.workflowOwner()}`;
    // The catalog does not change while Toro runs, and reading it checks every integration
    let catalog: Map<string, { label: string; aiAssisted: boolean }> | undefined;
    const actions: ActionLookup = (id) =>
      (catalog ??= new Map(studio.catalog().actions.map((action) => [action.id, action]))).get(id);
    const shared = {
      controls, port: this.createWorkflowPort(), logger, actions,
      webOrigin: new PrivateOrigin(config.TORO_PRIVATE_URL ?? "").origin,
    };
    return {
      actions,
      runs: new WorkflowRunsController({
        ...shared, monitor,
        settings: {
          get: (key) => database.getSetting(ownerSetting(key)),
          set: (key, value) => database.setSetting(ownerSetting(key), value),
        },
      }),
      drafts: new WorkflowDraftsController({ ...shared, studio, timeZone: config.TZ }),
    };
  }

  private createWorkflowPort(): WorkflowPort {
    const api = () => {
      if (!this.bot) throw new Error("The Telegram bot is not running.");
      return this.bot.api;
    };
    const inThread = (threadId?: number) => (threadId !== undefined ? { message_thread_id: threadId } : {});
    const claimText: WorkflowPort["claimText"] = ({ chatId, threadId }) => this.dropQuestions(chatId, threadId);
    return {
      claimText,
      send: async ({ chatId, threadId }, view) => {
        const sent = await this.withWebLink(view, (html, keyboard) => this.sendRichHtml(chatId, html, keyboard, threadId));
        return sent === false ? null : sent;
      },
      edit: ({ chatId }, messageId, view) =>
        this.withWebLink(view, (html, keyboard) => this.editRichHtml(chatId, messageId, html, keyboard)),
      removeButtons: async ({ chatId }, messageId) => {
        await api().editMessageReplyMarkup(chatId, messageId, { reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
      },
      sendText: async ({ chatId, threadId }, text) => {
        await api().sendMessage(chatId, text, { ...inThread(threadId), link_preview_options: { is_disabled: true } });
      },
      sendFile: async ({ chatId, threadId }, { filename, content }, caption) => {
        if (content.length > MAX_BOT_DOCUMENT_BYTES) {
          throw new Error(`Telegram bots can send files up to ${MAX_BOT_DOCUMENT_BYTES / (1024 * 1024)} MiB.`);
        }
        await api().sendDocument(chatId, new InputFile(content, plainFileName(filename)), {
          ...inThread(threadId), caption, disable_content_type_detection: true,
        });
      },
      askText: async (to, prompt, placeholder) => {
        claimText(to);
        await api().sendMessage(to.chatId, prompt, {
          ...inThread(to.threadId),
          reply_markup: { force_reply: true, input_field_placeholder: placeholder },
        });
      },
      toOwner: async (deliver) => {
        const chatId = this.workflowOwner();
        if (!chatId) throw new Error("TELEGRAM_OWNER_CHAT_ID must be a private chat.");
        try {
          return await deliver({ chatId, threadId: await this.fixedTopicThread(chatId, "general", false) });
        } catch (err) {
          if (!isStaleThreadError(err)) throw err;
          return deliver({ chatId, threadId: await this.fixedTopicThread(chatId, "general", true) });
        }
      },
      trackCard: ({ chatId }, messageId, actionId) => this.trackCard(chatId, [messageId], [actionId], "delete"),
      untrackCard: ({ chatId }, messageId) => this.deps.approvalService.untrackCard(String(chatId), messageId),
    };
  }

  /** Telegram may refuse a button to a private host name. Then the address is printed, so it can still be copied. */
  private async withWebLink<T>(
    { html, keyboard, link }: WorkflowView,
    show: (html: string, keyboard?: InlineKeyboard) => Promise<T | false>
  ): Promise<T | false> {
    if (!link) return show(html, keyboard);
    if (!this.webButtonsRefused) {
      const rows = [...(keyboard?.inline_keyboard ?? []), [InlineKeyboard.url(link.text, link.url)]];
      const shown = await show(html, new InlineKeyboard(rows.filter((row) => row.length > 0))).catch((err) => {
        if (isStaleThreadError(err)) throw err;
        return false as const;
      });
      if (shown !== false) return shown;
    }
    const shown = await show(`${html}\n<p>${escapeRichHtml(link.text)}: <code>${escapeRichHtml(link.url)}</code></p>`, keyboard);
    if (shown !== false) this.webButtonsRefused = true;
    return shown;
  }

  /** 🔔 Alerts / `/alerts`: posts & pins the live board in Alerts, or opens a live view here. */
  private async showAlerts(chatId: number | string, threadId?: number): Promise<void> {
    const board = this.alertsBoard;
    if (!board) {
      await this.sendMarkdown(chatId, "No active alerts monitor.", undefined, threadId);
      return;
    }
    const topic = this.resolveTopic(chatId, threadId);
    if (topic?.kind === "alerts" || !this.topicsEnabled) {
      await board.postBoard(chatId);
      return;
    }
    await board.sendBoardHere(chatId, threadId);
  }

  /** ⏰ Reminders / `/reminders`: the board where it is useful (re-posted and pinned in its topic). */
  private async showReminders(chatId: number | string, threadId?: number): Promise<void> {
    const board = this.reminderBoard;
    if (!board) {
      await this.sendRemindersList(chatId, threadId);
      return;
    }
    const topic = this.resolveTopic(chatId, threadId);
    if (topic?.kind === "project" && topic.projectSlug) {
      const project = this.deps.codexService.getProjectBySlug(topic.projectSlug);
      if (project) {
        await board.sendProjectView(chatId, project, threadId);
        return;
      }
    }
    if (topic?.kind === "reminders" || !this.topicsEnabled) {
      await board.postBoard(chatId);
      return;
    }
    await board.sendBoardHere(chatId, threadId);
  }

  /** In ⏰ Reminders a written line is a new TODO; a question (ending with ?) goes to Toro. */
  private async handleRemindersTopicText(chatId: number, text: string, threadId?: number): Promise<boolean> {
    if (!this.reminderBoard) return false;
    if (this.resolveTopic(chatId, threadId)?.kind !== "reminders") return false;
    if (/\?\s*$/.test(text) || /^toro\b/i.test(text)) return false;
    await this.reminderBoard.quickAdd(chatId, threadId, text);
    return true;
  }

  private async postJobsTopicIntro(chatId: number | string, threadId: number): Promise<void> {
    await this.sendMarkdown(
      chatId,
      "**⚙️ Jobs** — dashboard live qui sotto (usa i pulsanti in basso per aprire Jobs o vedere i pending).",
      buildJobsTopicKeyboard(),
      threadId
    );
  }

  private async postProjectTopicBanner(
    chatId: number | string,
    project: ProjectRow,
    topic: TelegramTopicRow,
    notes: string[] = []
  ): Promise<void> {
    const pms = this.deps.projectModeService;
    if (!pms) return;
    const scopeKey = this.threadScopeKey(chatId, topic.threadId);
    const snapshot = await pms.getStatusSnapshot(project, {
      waitingAttachments: this.pendingAttachments.count(scopeKey),
    });
    const summary = await pms.describeForEntry(project, { snapshot, notes, inTopic: true });
    const sentId = await this.sendMarkdown(
      chatId,
      summary,
      buildProjectTopicKeyboard(project.slug, snapshot.git?.branch),
      topic.threadId
    );
    if (sentId !== null && (await this.pinProjectBanner(chatId, sentId, topic.pinnedMessageId ?? undefined))) {
      this.deps.topicsService?.setPinnedMessageId(chatId, topic.topicKey, sentId);
    }
  }

  private async ensureProjectTopicForChat(
    chatId: number | string,
    project: ProjectRow,
    notes: string[] = []
  ): Promise<EnsureTopicResult | null> {
    if (!this.bot || !this.topicsEnabled || !this.deps.topicsService) return null;
    try {
      const res = await this.deps.topicsService.ensureProjectTopic(this.bot.api, chatId, project);
      if (res.created) {
        await this.postProjectTopicBanner(chatId, project, res.topic, notes);
      }
      return res;
    } catch (err) {
      if (isTopicsUnsupportedError(err)) {
        this.topicsEnabled = false;
        this.deps.logger.warn(
          { err },
          "Private-chat topics are not enabled on this bot; falling back to single-chat mode"
        );
        return null;
      }
      this.deps.logger.warn(
        { err, project: project.slug },
        "Failed to ensure Telegram project subtopic"
      );
      return null;
    }
  }

  /** Opens a project's subtopic for the owner chat (used when a chat gets linked or work starts on a project). */
  async ensureProjectTopicById(projectId: string): Promise<TelegramTopicRow | null> {
    const ownerChatId = this.getOwnerChatId();
    if (!ownerChatId || !this.bot || !this.topicsEnabled || !this.deps.topicsService) return null;
    const project = this.deps.codexService.getProjectById(projectId);
    if (!project) return null;
    const res = await this.ensureProjectTopicForChat(ownerChatId, project);
    return res?.topic ?? null;
  }

  /** Opens (or reuses) a project's subtopic for the owner chat and returns its deep link. */
  async openProjectTopicForOwner(project: ProjectRow): Promise<{
    topicName: string;
    topicUrl: string | null;
    threadId: number;
    created: boolean;
  } | null> {
    const ownerChatId = this.getOwnerChatId();
    if (!ownerChatId || !this.bot || !this.topicsEnabled || !this.deps.topicsService) return null;
    const res = await this.ensureProjectTopicForChat(ownerChatId, project);
    if (!res) return null;
    return {
      topicName: res.topic.name,
      topicUrl: buildTelegramTopicLink(this.botUsername, res.topic.threadId),
      threadId: res.topic.threadId,
      created: res.created,
    };
  }

  /** Debounced live refresh of the pinned ⚙️ Jobs topic dashboard whenever jobs or approvals change. */
  private scheduleJobsDashboardSync(delayMs = 1000): void {
    if (!this.bot || !this.topicsEnabled || !this.deps.topicsService || !this.getOwnerChatId()) return;
    if (this.jobsSyncTimer) return;
    this.jobsSyncTimer = setTimeout(() => {
      this.jobsSyncTimer = null;
      void this.syncJobsTopicDashboard();
    }, delayMs);
    this.jobsSyncTimer.unref?.();
  }

  /** Refreshes (or posts & pins) the live ⚙️ Jobs dashboard inside the Jobs subtopic. */
  async syncJobsTopicDashboard(chatId?: number | string): Promise<void> {
    const targetChatId = chatId ?? this.getOwnerChatId();
    if (!targetChatId || !this.bot || !this.topicsEnabled || !this.deps.topicsService) return;
    try {
      const { topic } = await this.deps.topicsService.ensureJobsTopic(this.bot.api, targetChatId);
      const { html, keyboard } = this.buildJobsView(targetChatId);

      if (topic.pinnedMessageId) {
        const edited = await this.editRichHtml(targetChatId, topic.pinnedMessageId, html, keyboard);
        if (edited) return;
      }

      const postFresh = async (threadId: number, topicKey: string) => {
        const sentId = await this.sendRichHtml(targetChatId, html, keyboard, threadId);
        if (sentId !== null) {
          await this.pinProjectBanner(targetChatId, sentId, topic.pinnedMessageId ?? undefined);
          this.deps.topicsService?.setPinnedMessageId(targetChatId, topicKey, sentId);
        }
      };

      try {
        await postFresh(topic.threadId, topic.topicKey);
      } catch (err) {
        if (isStaleThreadError(err)) {
          const fresh = await this.deps.topicsService.recreateJobsTopic(this.bot.api, targetChatId);
          await postFresh(fresh.topic.threadId, fresh.topic.topicKey);
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (isTopicsUnsupportedError(err)) {
        this.topicsEnabled = false;
      } else {
        this.deps.logger.debug({ err }, "Skipping ⚙️ Jobs dashboard sync");
      }
    }
  }

  /** Ensures the fixed subtopics (Generale, Reminders, Alerts, Jobs) plus one per followed project are open. */
  async syncOwnerTopics(chatId?: number | string): Promise<{
    general: TelegramTopicRow | null;
    reminders: TelegramTopicRow | null;
    alerts: TelegramTopicRow | null;
    jobs: TelegramTopicRow | null;
    projects: TelegramTopicRow[];
  }> {
    const targetChatId = chatId ?? this.getOwnerChatId();
    if (!targetChatId || !this.bot || !this.topicsEnabled || !this.deps.topicsService) {
      return { general: null, reminders: null, alerts: null, jobs: null, projects: [] };
    }
    try {
      const followed = this.collectFollowedProjects(targetChatId);
      const synced = await this.deps.topicsService.syncTopics(
        this.bot.api,
        targetChatId,
        followed
      );
      if (synced.general.created) {
        await this.postGeneralTopicIntro(targetChatId, synced.general.topic.threadId);
      }
      if (synced.reminders.created) {
        await this.postRemindersTopicIntro(targetChatId, synced.reminders.topic.threadId);
      }
      if (synced.alerts.created) {
        await this.postAlertsTopicIntro(targetChatId, synced.alerts.topic.threadId);
      }
      if (synced.jobs.created) {
        await this.postJobsTopicIntro(targetChatId, synced.jobs.topic.threadId);
      }
      await this.syncJobsTopicDashboard(targetChatId);
      this.reminderBoard?.scheduleSync(0);
      this.alertsBoard?.scheduleSync(0);
      for (const entry of synced.projects) {
        if (entry.created) {
          await this.postProjectTopicBanner(targetChatId, entry.project, entry.topic);
        }
      }
      return {
        general: synced.general.topic,
        reminders: synced.reminders.topic,
        alerts: synced.alerts.topic,
        jobs: synced.jobs.topic,
        projects: synced.projects.map((p) => p.topic),
      };
    } catch (err) {
      if (isTopicsUnsupportedError(err)) {
        this.topicsEnabled = false;
        this.deps.logger.warn(
          { err },
          "Private-chat topics are not enabled on this bot. Enable Threaded Mode in @BotFather to use subtopics."
        );
      } else {
        this.deps.logger.warn({ err }, "Failed syncing Telegram subtopics");
      }
      return { general: null, reminders: null, alerts: null, jobs: null, projects: [] };
    }
  }

  isReady(): boolean {
    return this.running && !this.stopped;
  }

  /** A configured bot may still be waiting for connectivity. Use isReady for delivery checks. */
  async start(): Promise<boolean> {
    const token = this.deps.config.TELEGRAM_BOT_TOKEN;
    if (!token) {
      this.deps.logger.warn("TELEGRAM_BOT_TOKEN not set; Telegram bot disabled.");
      return false;
    }

    const bot = this.deps.createBot ? this.deps.createBot(token) : new Bot(token);
    this.bot = bot;

    // Project transcripts and controls belong to the owner's private chat.
    bot.use(async (ctx, next) => {
      if (ctx.chat?.type !== "private") return;
      const owner = this.getOwnerChatId();
      if (owner && String(ctx.chat.id) !== owner) return;
      this.rememberOwnerChatId(ctx.chat.id);
      await next();
    });

    this.registerCommands(bot);
    this.registerCallbacks(bot);
    this.registerTextHandler(bot);
    this.registerAttachmentHandler(bot);

    bot.catch((err) => {
      this.deps.logger.error({ err: err.error }, "Telegram bot error");
    });

    this.stopped = false;
    await this.connect(bot).catch((err) => {
      // Telegram refused the bot itself: asking again changes nothing
      if (!(err instanceof HttpError)) throw err;
      this.connectLater(bot, err);
    });
    return true;
  }

  /** Without a network yet, as after a power cut, Toro must not stay without its bot until the next restart. */
  private connectLater(bot: Bot, reason: unknown): void {
    if (this.stopped || bot !== this.bot) return;
    this.deps.logger.warn({ err: reason }, "Telegram cannot be reached; trying again in 30 seconds");
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      void this.connect(bot).catch((err) => {
        if (this.stopped) return;
        if (err instanceof HttpError) this.connectLater(bot, err);
        else this.deps.logger.error({ err }, "Failed starting Telegram bot");
      });
    }, POLL_RETRY_MS);
    this.connectTimer.unref?.();
  }

  private async connect(bot: Bot): Promise<void> {
    let me = await bot.api.getMe();
    if (this.stopped || bot !== this.bot) return;
    this.botUserId = String(me.id);
    this.botUsername = me.username ?? null;
    this.deps.telegramUserService.setIgnoredBotUserId(this.botUserId);
    await this.syncCommandMenu(bot);

    // Enable private-chat subtopics (Threaded Mode) with sidebar enabled and user topic creation DISABLED
    // so only Toro opens subtopics (fixed Generale + Reminders + project subtopics).
    if (this.deps.topicsService) {
      if (
        (!me.has_topics_enabled || !me.has_topic_sidebar || me.allows_users_to_create_topics) &&
        typeof bot.api.setMySettings === "function"
      ) {
        try {
          await bot.api.setMySettings({
            has_topics_enabled: true,
            has_topic_sidebar: true,
            allows_users_to_create_topics: false,
          });
          me = await bot.api.getMe();
        } catch (err) {
          this.deps.logger.warn(
            { err },
            "Could not auto-configure Telegram private-chat topics; configure Threaded Mode in @BotFather -> Bot Settings -> Threaded Mode"
          );
        }
      }
      this.topicsEnabled = Boolean(me.has_topics_enabled);
      if (this.topicsEnabled) {
        this.deps.logger.info(
          {
            hasTopicSidebar: me.has_topic_sidebar,
            allowsUsersToCreateTopics: me.allows_users_to_create_topics,
          },
          "Telegram private-chat subtopics (Threaded Mode) enabled"
        );
      }
    }

    if (this.stopped || bot !== this.bot) return;

    const ownerChatId = this.getOwnerChatId();
    if (ownerChatId) {
      if (this.topicsEnabled) {
        void this.syncOwnerTopics(ownerChatId);
      } else if (this.deps.projectModeService?.getActiveProject(ownerChatId)) {
        void this.syncPinnedProjectBanner(ownerChatId);
      }
    }

    // Keep the ⚙️ Jobs dashboard updated live as jobs and pending approvals change
    for (const unsub of this.unsubJobsListeners) unsub();
    this.unsubJobsListeners = [
      this.jobTracker.onChange(() => this.scheduleJobsDashboardSync()),
      this.deps.approvalService.onChange(() => this.scheduleJobsDashboardSync(500)),
      // Approval cards leave the chat once their drafts are handled anywhere else
      this.deps.approvalService.onChange(() => this.scheduleCardRetire()),
    ];
    this.scheduleCardRetire();
    this.reminderBoard?.stop();
    this.reminderBoard = this.createReminderBoard();
    this.reminderBoard.start();
    this.alertsBoard?.stop();
    this.alertsBoard = this.createAlertsBoard();
    this.alertsBoard?.start();
    if (this.workflowOwner()) this.workflows?.runs.start();

    this.running = true;
    void this.poll(bot, () => {
      this.deps.logger.info({ username: me.username, botId: me.id }, "Telegram private bot started");
    });
  }

  /** grammY stops asking for messages when Telegram refuses it, for example while another process uses the same bot. */
  private async poll(bot: Bot, onStart: () => void): Promise<void> {
    while (this.running && this.bot === bot) {
      try {
        await bot.start({ onStart });
        return;
      } catch (err) {
        this.deps.logger.error({ err }, "Telegram stopped sending messages; trying again in 30 seconds");
        await new Promise<void>((resolve) => { setTimeout(resolve, POLL_RETRY_MS).unref?.(); });
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.jobsSyncTimer) {
      clearTimeout(this.jobsSyncTimer);
      this.jobsSyncTimer = null;
    }
    if (this.cardRetireTimer) {
      clearTimeout(this.cardRetireTimer);
      this.cardRetireTimer = null;
    }
    for (const unsub of this.unsubJobsListeners) unsub();
    this.unsubJobsListeners = [];
    this.reminderBoard?.stop();
    this.alertsBoard?.stop();
    this.workflows?.runs.stop();
    if (this.bot && this.running) {
      this.running = false;
      await this.bot.stop();
    }
  }

  private get richEnabled(): boolean {
    return this.deps.config.TELEGRAM_RICH_MESSAGES !== false;
  }

  /**
   * Sends Markdown (LLM replies and Markdown-built prompts) as Telegram rich messages.
   * A refused rich send falls back to the legacy HTML path for that chunk.
   */
  async sendMarkdown(
    chatId: number | string,
    markdownText: string,
    replyMarkup?: InlineKeyboard | Keyboard | { remove_keyboard: true },
    threadId?: number,
    options?: SendOptions
  ): Promise<number | null> {
    if (!this.bot) return null;
    if (!this.richEnabled) {
      return this.sendLegacyMarkdown(chatId, markdownText, replyMarkup, threadId, options);
    }
    const chunks = chunkTelegramMessage(markdownText, RICH_MAX_LEN);
    const threadOpt = threadId !== undefined ? { message_thread_id: threadId } : {};
    let firstMessageId: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const markup = i === chunks.length - 1 ? replyMarkup : undefined;
      let messageId: number | null;
      try {
        const sent = await this.bot.api.sendRichMessage(
          chatId,
          { markdown: prepareRichMarkdown(chunks[i]) },
          { ...threadOpt, reply_markup: markup }
        );
        messageId = sent.message_id;
        options?.sentIds?.push(messageId);
      } catch (err) {
        if (options?.throwOnStaleThread && (isStaleThreadError(err) || isTopicsUnsupportedError(err))) {
          throw err;
        }
        this.deps.logger.warn({ err }, "Telegram rich message refused; falling back to legacy HTML");
        messageId = await this.sendLegacyMarkdown(chatId, chunks[i], markup, threadId, options);
      }
      if (firstMessageId === null) firstMessageId = messageId;
    }
    return firstMessageId;
  }

  /** Rich HTML built by code templates (jobs report, turn status). Falls back to plain text. */
  private async sendRichHtml(
    chatId: number | string,
    html: string,
    replyMarkup?: InlineKeyboard,
    threadId?: number
  ): Promise<number | null> {
    if (!this.bot) return null;
    const threadOpt = threadId !== undefined ? { message_thread_id: threadId } : {};
    if (this.richEnabled) {
      try {
        const sent = await this.bot.api.sendRichMessage(
          chatId,
          { html },
          { ...threadOpt, reply_markup: replyMarkup }
        );
        return sent.message_id;
      } catch (err) {
        this.deps.logger.warn({ err }, "Telegram rich HTML refused; falling back to plain text");
      }
    }
    const sent = await this.bot.api.sendMessage(chatId, richHtmlToPlainText(html), {
      ...threadOpt,
      reply_markup: replyMarkup,
    });
    return sent.message_id;
  }

  /** Edits a message with rich HTML; returns false only when every attempt failed. */
  private async editRichHtml(
    chatId: number | string,
    messageId: number,
    html: string,
    keyboard?: InlineKeyboard
  ): Promise<boolean> {
    if (!this.bot) return false;
    if (this.richEnabled) {
      try {
        await this.bot.api.editMessageText(chatId, messageId, { html }, { reply_markup: keyboard });
        return true;
      } catch (err) {
        if (isMessageNotModifiedError(err)) return true;
      }
    }
    try {
      await this.bot.api.editMessageText(chatId, messageId, richHtmlToPlainText(html), {
        reply_markup: keyboard,
      });
      return true;
    } catch (err) {
      return isMessageNotModifiedError(err);
    }
  }

  /** Edits a message with Markdown as a rich message; returns false when the rich edit failed. */
  private async editRichMarkdown(
    chatId: number | string,
    messageId: number,
    markdownText: string,
    keyboard?: InlineKeyboard
  ): Promise<boolean> {
    if (!this.bot || !this.richEnabled) return false;
    try {
      await this.bot.api.editMessageText(
        chatId,
        messageId,
        { markdown: prepareRichMarkdown(markdownText.slice(0, RICH_MAX_LEN)) },
        { reply_markup: keyboard }
      );
      return true;
    } catch (err) {
      return isMessageNotModifiedError(err);
    }
  }

  /** Pre-rich-messages path: Telegram HTML in 3,600-character chunks, plain text if HTML is refused. */
  private async sendLegacyMarkdown(
    chatId: number | string,
    markdownText: string,
    replyMarkup?: InlineKeyboard | Keyboard | { remove_keyboard: true },
    threadId?: number,
    options?: SendOptions
  ): Promise<number | null> {
    if (!this.bot) return null;
    const chunks = chunkTelegramMessage(markdownText);
    const threadOpt = threadId !== undefined ? { message_thread_id: threadId } : {};
    let firstMessageId: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const html = markdownToTelegramHtml(chunks[i]);
      try {
        const sent = await this.bot.api.sendMessage(chatId, html, {
          parse_mode: "HTML",
          ...threadOpt,
          reply_markup: isLast ? replyMarkup : undefined,
        });
        options?.sentIds?.push(sent.message_id);
        if (firstMessageId === null) firstMessageId = sent.message_id;
      } catch (err) {
        if (options?.throwOnStaleThread && (isStaleThreadError(err) || isTopicsUnsupportedError(err))) {
          throw err;
        }
        this.deps.logger.warn(
          { err },
          "Telegram HTML parse failed; falling back to plain text for chunk"
        );
        const sent = await this.bot.api.sendMessage(chatId, chunks[i], {
          ...threadOpt,
          reply_markup: isLast ? replyMarkup : undefined,
        });
        options?.sentIds?.push(sent.message_id);
        if (firstMessageId === null) firstMessageId = sent.message_id;
      }
    }
    return firstMessageId;
  }

  /**
   * Sends a message into a managed subtopic (fixed Generale, fixed Reminders, or a specific Project).
   * Automatically creates the topic if missing, recreates it if deleted in Telegram,
   * and falls back cleanly to root chat if Threaded Mode is not enabled.
   */
  private async sendToTopic(
    chatId: number | string,
    target: { kind: "general" } | { kind: "reminders" } | { kind: "alerts" } | { kind: "project"; project: ProjectRow },
    markdownText: string,
    replyMarkup?: InlineKeyboard | Keyboard | { remove_keyboard: true },
    sentIds?: number[]
  ): Promise<{ messageId: number | null; threadId?: number }> {
    if (!this.bot) return { messageId: null };
    if (!this.topicsEnabled || !this.deps.topicsService) {
      const messageId = await this.sendMarkdown(chatId, markdownText, replyMarkup, undefined, { sentIds });
      return { messageId };
    }

    const ensure = async (recreate: boolean): Promise<EnsureTopicResult> => {
      if (target.kind !== "project") return this.ensureFixedTopicFor(chatId, target.kind, recreate);
      const res = recreate
        ? await this.deps.topicsService!.recreateProjectTopic(this.bot!.api, chatId, target.project)
        : await this.deps.topicsService!.ensureProjectTopic(this.bot!.api, chatId, target.project);
      if (res.created) {
        await this.postProjectTopicBanner(chatId, target.project, res.topic);
      }
      return res;
    };

    const targetLabel = target.kind === "project" ? target.project.slug : target.kind;

    try {
      const { topic } = await ensure(false);
      try {
        const messageId = await this.sendMarkdown(
          chatId,
          markdownText,
          replyMarkup,
          topic.threadId,
          { throwOnStaleThread: true, sentIds }
        );
        return { messageId, threadId: topic.threadId };
      } catch (err) {
        if (isStaleThreadError(err)) {
          this.deps.logger.warn(
            { err, target: targetLabel },
            "Saved Telegram topic no longer exists; recreating it"
          );
          const fresh = await ensure(true);
          const messageId = await this.sendMarkdown(
            chatId,
            markdownText,
            replyMarkup,
            fresh.topic.threadId,
            { sentIds }
          );
          return { messageId, threadId: fresh.topic.threadId };
        }
        throw err;
      }
    } catch (err) {
      if (isTopicsUnsupportedError(err)) {
        this.topicsEnabled = false;
        this.deps.logger.warn(
          { err },
          "Private-chat topics unavailable; falling back to General chat"
        );
      } else {
        this.deps.logger.warn(
          { err, target: targetLabel },
          "Failed routing message to subtopic; falling back to General chat"
        );
      }
      const messageId = await this.sendMarkdown(chatId, markdownText, replyMarkup, undefined, { sentIds });
      return { messageId };
    }
  }

  async sendOwnerMessage(text: string, keyboard?: InlineKeyboard, threadId?: number): Promise<void> {
    if (!this.bot) return;
    const ownerChatId = this.getOwnerChatId();
    if (!ownerChatId) {
      this.deps.logger.warn(
        "Cannot push Telegram notification yet: send /start to your bot once so Toro knows your chat ID."
      );
      return;
    }

    if (threadId === undefined && this.topicsEnabled && this.deps.topicsService) {
      await this.sendToTopic(ownerChatId, { kind: "general" }, text, keyboard);
      return;
    }
    await this.sendMarkdown(ownerChatId, text, keyboard, threadId);
  }

  /**
   * Sends the owner a file in a fixed topic (Generale unless told otherwise), or in the main chat without
   * topics. `sent` is false when there is no bot or no owner chat yet.
   */
  async sendOwnerDocument(input: {
    data: Buffer;
    fileName: string;
    caption?: string;
    topicKind?: FixedTopicKind;
  }): Promise<{ messageId: number | null; sent: boolean }> {
    const { data, topicKind = "general" } = input;
    // InputFile would also read a path or a URL
    if (!Buffer.isBuffer(data) || data.length === 0) throw new Error("Expected the bytes of a non-empty document");
    if (data.length > MAX_BOT_DOCUMENT_BYTES) {
      throw new Error(`Telegram bots can send files up to ${MAX_BOT_DOCUMENT_BYTES / (1024 * 1024)} MiB`);
    }
    const fileName = plainFileName(input.fileName);
    const text = input.caption?.trim() ?? "";
    const caption = text.length > MAX_CAPTION_LENGTH ? `${text.slice(0, MAX_CAPTION_LENGTH - 1)}…` : text;

    const { bot } = this;
    if (!bot) return { messageId: null, sent: false };
    const ownerChatId = this.getOwnerChatId();
    if (!ownerChatId) {
      this.deps.logger.warn(
        "Cannot send a Telegram document yet: send /start to your bot once so Toro knows your chat ID."
      );
      return { messageId: null, sent: false };
    }

    const send = async (threadId?: number) => {
      const message = await bot.api.sendDocument(ownerChatId, new InputFile(data, fileName), {
        ...(caption ? { caption } : {}),
        ...(threadId ? { message_thread_id: threadId } : {}),
      });
      return { messageId: message.message_id, sent: true };
    };

    try {
      return await send(await this.fixedTopicThread(ownerChatId, topicKind, false));
    } catch (err) {
      // Telegram refused the topic, so nothing arrived. After any other error the file may be there: no second copy.
      if (isStaleThreadError(err)) return send(await this.fixedTopicThread(ownerChatId, topicKind, true));
      if (!isTopicsUnsupportedError(err)) throw err;
      this.topicsEnabled = false;
      return send();
    }
  }

  /**
   * Delivers a workflow's message to the owner named in the configuration, as plain text and only once.
   * It throws when Telegram may not have it: the workflow, not this method, decides what happens next.
   */
  async sendWorkflowText(text: string): Promise<{ messageId: number; sent: true }> {
    const owner = this.workflowOwner();
    if (!this.bot || !owner) throw new Error("Telegram needs a running bot, and a private chat in TELEGRAM_OWNER_CHAT_ID.");
    if (!text.trim() || text.length > PLAIN_MAX_LEN) {
      throw new Error(`A Telegram message has between 1 and ${PLAIN_MAX_LEN} characters.`);
    }
    const { message_id: messageId } = await this.bot.api.sendMessage(owner, text, {
      // Telegram would open the links in someone else's text to preview them
      link_preview_options: { is_disabled: true },
    });
    return { messageId, sent: true };
  }

  private async sendOwnerTopicMessage(
    target: { kind: "general" } | { kind: "reminders" } | { kind: "alerts" } | { kind: "project"; project: ProjectRow },
    text: string,
    keyboard?: InlineKeyboard,
    sentIds?: number[]
  ): Promise<{ messageId: number | null; threadId?: number }> {
    if (!this.bot) return { messageId: null };
    const ownerChatId = this.getOwnerChatId();
    if (!ownerChatId) {
      this.deps.logger.warn(
        "Cannot push Telegram notification yet: send /start to your bot once so Toro knows your chat ID."
      );
      return { messageId: null };
    }
    return this.sendToTopic(ownerChatId, target, text, keyboard, sentIds);
  }

  async sendTriageNotification(notification: TriageNotification): Promise<void> {
    if (notification.verdict === "error") {
      const chat = literalMarkdown(notification.conversation.title);
      const project = literalMarkdown(notification.project.slug);
      await this.sendOwnerTopicMessage(
        { kind: "project", project: notification.project },
        `**Smart triage failed after 3 attempts** in "${chat}" [${project}]\n\nPlease check the chat manually.`
      );
      return;
    }
    const reply = notification.replyMessage;
    const who = reply && senderLabel(reply);
    const where = notification.conversation.chatType === "dm" && reply?.contact
      ? (notification.conversation.source === "whatsapp" ? " on WhatsApp" : " on Telegram")
      : ` in "${literalMarkdown(notification.conversation.title)}"`;
    const header = `**${literalMarkdown(who ?? "Someone")}** needs your answer${where} [${notification.project.slug}]`;
    const lines = [header, "", literalMarkdown(notification.summary)];
    if (reply) {
      lines.push("", quoteLines(literalMarkdown(reply.content)));
    }

    const codex = notification.actions.filter((a) => isCodingAction(a.actionType));
    const info = notification.actions.filter((a) => !isCodingAction(a.actionType));
    if (info.length > 0) {
      lines.push("", "Proposed:");
      info.forEach((a, idx) => lines.push(`${idx + 1}. ${literalMarkdown(a.previewText)}`));
    }
    codex.forEach((a, idx) => {
      const payload = JSON.parse(a.payloadJson) as { prompt?: string; title?: string; sessionId?: string };
      const what =
        a.actionType === "continue_codex_session"
          ? `Codex can continue session \`${payload.sessionId ?? "?"}\``
          : a.actionType === "continue_t3_thread"
            ? "T3 can continue its thread"
            : `${agentOf(a)} can work on it`;
      lines.push(
        "",
        `**${what}${codex.length > 1 ? ` (${idx + 1})` : ""}:** ${literalMarkdown(payload.title ?? "")}`,
        "```",
        String(payload.prompt ?? "").replace(/`{3}/g, "` ` `"),
        "```"
      );
    });

    const kb = new InlineKeyboard();
    codex.forEach((a, idx) => {
      const n = codex.length > 1 ? ` ${idx + 1}` : "";
      kb.text(`Start ${agentOf(a)}${n}`, `cx_go:${approvalButton(a)}`).text(`Edit prompt${n}`, `cx_edit:${a.id}`).row();
    });
    if (notification.groupId && info.length > 0) {
      kb.text(codex.length > 0 ? "Save info" : "Approve", `grp_info:${notification.groupId}:${groupVersion(info)}`);
    }
    if (notification.groupId && notification.actions.length > 0) {
      kb.text("Dismiss", `grp_no:${notification.groupId}`);
    }
    if (notification.attentionItemId) {
      kb.row().text("Stop reminders", `att_done:${notification.attentionItemId}`);
    }
    const hasButtons = notification.actions.length > 0 || notification.attentionItemId !== null;

    const sentIds: number[] = [];
    await this.sendOwnerTopicMessage(
      { kind: "project", project: notification.project },
      lines.join("\n"),
      hasButtons ? kb : undefined,
      sentIds
    );
    const ownerChatId = this.getOwnerChatId();
    if (ownerChatId) this.trackCard(ownerChatId, sentIds, notification.actions.map((a) => a.id), "strip");
  }

  private buildReplySuggestionKeyboard(action: PendingActionRow): InlineKeyboard {
    const payload = JSON.parse(action.payloadJson) as {
      text?: string;
      originalText?: string;
      showingOriginal?: boolean;
    };
    const kb = new InlineKeyboard()
      .text("Send", `rp_send:${approvalButton(action)}`)
      .text("Edit", `rp_edit:${action.id}`)
      .text("Skip", `act_no:${action.id}`);
    const hasOriginalDiff =
      typeof payload.originalText === "string" &&
      payload.originalText.trim().length > 0 &&
      payload.originalText.trim() !== (payload.text ?? "").trim();
    if (this.deps.messageHumanizer || hasOriginalDiff || payload.showingOriginal) {
      kb.row();
      if (this.deps.messageHumanizer) {
        kb.text("🔄 Restyle", `rp_restyle:${action.id}`);
      }
      if (hasOriginalDiff || payload.showingOriginal) {
        kb.text(payload.showingOriginal ? "✨ Styled" : "📄 Original", `rp_orig:${action.id}`);
      }
    }
    if (this.deps.chatgptRequests) kb.row().text("🤖 Ask ChatGPT", `gpt:${action.id}`);
    return kb;
  }

  /** A suggested chat reply with Send / Edit / Restyle / Original / Skip. */
  private async sendReplySuggestion(
    chatId: number | string,
    heading: string,
    action: PendingActionRow,
    threadId?: number
  ): Promise<void> {
    const kb = this.buildReplySuggestionKeyboard(action);
    const sentIds: number[] = [];
    await this.sendMarkdown(chatId, `${heading}\n\n${quoteLines(literalMarkdown(replyTextOf(action)))}`, kb, threadId, { sentIds });
    this.trackCard(chatId, sentIds, [action.id], "delete");
  }

  /** Remembers which Telegram messages show buttons for these proposals. */
  private trackCard(chatId: number | string, messageIds: number[], actionIds: string[], mode: ActionCard["mode"]): void {
    if (actionIds.length === 0) return;
    try {
      for (const messageId of messageIds) {
        this.deps.approvalService.trackCard({ chatId: String(chatId), messageId, mode }, actionIds);
      }
      // A draft can be replaced while its card is on the way to Telegram
      if (actionIds.some((id) => this.deps.approvalService.getAction(id)?.status !== "pending")) this.scheduleCardRetire();
    } catch (err) {
      this.deps.logger.warn({ err }, "Could not track an approval card");
    }
  }

  private scheduleCardRetire(delayMs = 800): void {
    if (this.cardRetireTimer) return;
    this.cardRetireTimer = setTimeout(() => {
      this.cardRetireTimer = null;
      void this.retireSettledCards();
    }, delayMs);
    this.cardRetireTimer.unref?.();
  }

  /**
   * Takes down approval cards whose proposals were decided in the app, dismissed because
   * Edoardo already answered the chat himself, or expired. A card that cannot be deleted
   * any more (older than 48h) or that also carries other news loses its buttons instead.
   */
  private async retireSettledCards(): Promise<void> {
    const bot = this.bot;
    if (!bot) return;
    let cards: ActionCard[];
    let trimmed: ReturnType<ApprovalService["takeTrimmedCards"]>;
    try {
      cards = this.deps.approvalService.takeSettledCards();
      trimmed = this.deps.approvalService.takeTrimmedCards();
    } catch (err) {
      this.deps.logger.warn({ err }, "Could not read settled approval cards");
      return;
    }
    for (const card of cards) {
      if (card.mode === "delete") {
        const deleted = await bot.api.deleteMessage(card.chatId, card.messageId).then(() => true, () => false);
        if (deleted) continue;
      }
      await bot.api
        .editMessageReplyMarkup(card.chatId, card.messageId, { reply_markup: { inline_keyboard: [] } })
        .catch(() => undefined);
    }
    for (const { chatId, messageId, pendingIds } of trimmed) {
      const actions = pendingIds.flatMap((id) => this.deps.approvalService.getAction(id) ?? [])
        .filter((row) => row.status === "pending");
      const groupId = actions[0]?.groupId;
      if (!groupId) continue; // settled meanwhile: the next round takes the card down
      const { text, keyboard } = this.buildGroupedPrompt(groupId, actions);
      if (await this.editRichMarkdown(chatId, messageId, text, keyboard)) continue;
      await bot.api
        .editMessageText(chatId, messageId, markdownToTelegramHtml(text), { parse_mode: "HTML", reply_markup: keyboard })
        .catch(() => undefined);
    }
  }

  /** End of a Codex run Edoardo approved: result, buttons, and the suggested answer for the chat. */
  async sendCodexCompletion(c: CodexCompletion): Promise<void> {
    const ownerChatId = this.getOwnerChatId();
    if (!this.bot || !ownerChatId) return;
    const kb = new InlineKeyboard();
    if (c.sessionId) kb.text("Show session", `cx_show:${c.sessionId}`).text("Continue", `cx_more:${c.sessionId}`);
    const project =
      c.projectSlug && c.projectSlug !== "host"
        ? this.deps.codexService.getProjectBySlug(c.projectSlug)
        : null;

    if (c.kind === "failed" || !c.result) {
      const failText = `**Codex failed** on ${c.projectSlug}${c.title ? `: ${c.title}` : ""}\n\n${c.error ?? "unknown error"}`;
      if (project) {
        await this.sendToTopic(ownerChatId, { kind: "project", project }, failText, c.sessionId ? kb : undefined);
      } else {
        await this.sendToTopic(ownerChatId, { kind: "general" }, failText, c.sessionId ? kb : undefined);
      }
      return;
    }
    const r = c.result;
    const took = r.run.durationMs ? `, ${formatDuration(r.run.durationMs)}` : "";
    const diff = gitSummaryMarkdown(r.gitDiffStat);
    const body = r.responseText.length > 3000 ? `${r.responseText.slice(0, 3000)}…` : r.responseText;
    const doneText = `**Codex finished** on ${c.projectSlug}: ${r.session.title} (exit ${r.exitCode}${took})\n\n${body}${diff}`;
    const sent = project
      ? await this.sendToTopic(ownerChatId, { kind: "project", project }, doneText, kb)
      : await this.sendToTopic(ownerChatId, { kind: "general" }, doneText, kb);
    const targetThreadId = sent.threadId;

    if (c.replyAction && c.origin) {
      const chat = this.deps.conversationService.getConversationById(c.origin.conversationId);
      await this.sendReplySuggestion(
        ownerChatId,
        replyHeading("**Suggested answer** for", c.origin, chat?.title, ":"),
        c.replyAction,
        targetThreadId
      );
    }
  }

  /** Result or question of a T3 thread, in its project's topic and in the chat history the brain reads. */
  async sendT3Update(u: T3Update): Promise<number | undefined> {
    const ownerChatId = this.getOwnerChatId();
    if (!this.bot || !ownerChatId) return undefined;
    const project = u.projectSlug ? this.deps.codexService.getProjectBySlug(u.projectSlug) : null;
    const what = u.kind === "needs_input" ? "needs your answer" : u.status === "completed" ? "finished" : u.status;
    const body = u.text.length > 3000 ? `${u.text.slice(0, 3000)}…` : u.text;
    const icon = u.kind === "needs_input" ? "❓" : u.status === "completed" ? "✅" : "⚠️";
    const sent = await this.sendToTopic(
      ownerChatId,
      project ? { kind: "project", project } : { kind: "general" },
      [
        `${icon} **T3 ${what}** on ${u.projectSlug ?? "this computer"}: ${u.title}`,
        body || "(no final message: open the thread in T3)",
        ...(u.kind === "needs_input" ? ["_Answer here in chat or in T3._"] : []),
      ].join("\n\n")
    );

    const externalId = project && this.deps.projectModeService
      ? this.deps.projectModeService.conversationExternalId(ownerChatId, project.slug)
      : String(ownerChatId);
    const shownIn = this.deps.conversationService.getOrCreateConversation({
      source: "telegram_bot", externalId, chatType: "bot", title: project ? `Project ${project.slug}` : "Toro Private Bot",
    }).id;
    for (const conversationId of new Set([shownIn, u.conversationId ?? shownIn])) {
      if (!this.deps.conversationService.getConversationById(conversationId)) continue;
      this.deps.conversationService.appendMessage({
        conversationId,
        role: "assistant",
        senderName: "T3",
        content: `[T3 ${what} | thread_id ${u.threadId} | ${u.title}]\n${body}`,
      });
    }
    // The pinned card names the latest work: without this it would still say "running"
    if (project) void this.syncPinnedProjectBanner(ownerChatId, project, sent.threadId);
    return sent.threadId;
  }

  /** The suggested answer to the person whose request T3 worked on. */
  async sendT3ReplySuggestion(origin: CodexOrigin, action: PendingActionRow, topicId?: number): Promise<void> {
    const ownerChatId = this.getOwnerChatId();
    if (!this.bot || !ownerChatId) return;
    const chat = this.deps.conversationService.getConversationById(origin.conversationId);
    await this.sendReplySuggestion(
      ownerChatId,
      replyHeading("**Suggested answer** for", origin, chat?.title, ":"),
      action,
      topicId
    );
  }

  /** Approve a coding proposal: start it, update the card (or post status), and offer the quick reply. */
  private async startCodexProposal(
    chatId: number | string,
    actionId: string,
    threadId?: number,
    sourceCtx?: Context,
    version?: string
  ): Promise<void> {
    const action = this.deps.approvalService.getAction(actionId);
    if (!action || action.status !== "pending") {
      const statusText = action
        ? `ℹ️ **Already ${action.status}**`
        : "ℹ️ **Proposal expired or not found**";
      if (sourceCtx) {
        await this.updateCallbackMessageStatus(sourceCtx, statusText);
      } else {
        await this.sendMarkdown(chatId, "This proposal was already handled or has expired.", undefined, threadId);
      }
      return;
    }
    const agent = agentOf(action);
    const res = await this.deps.approvalService.approveAction(actionId, version);
    if (!res.executed) {
      const failText = `⚠️ **Could not start ${agent}:** ${res.error}`;
      if (sourceCtx) {
        await this.updateCallbackMessageStatus(sourceCtx, failText);
      } else {
        await this.sendMarkdown(chatId, failText, undefined, threadId);
      }
      return;
    }
    const out = (res.result ?? {}) as { sessionId?: string; projectSlug?: string; title?: string; ackActionId?: string };
    const onT3 = agent === "T3";
    const kb = onT3 ? undefined : new InlineKeyboard().text("📊 Progress", "cx_jobs");
    if (out.sessionId) kb?.text("👁 Show session", `cx_show:${out.sessionId}`);
    if (sourceCtx) {
      const footer = [
        `🚀 **${agent} started** on **${out.projectSlug ?? "project"}**${out.sessionId ? ` · \`${out.sessionId}\`` : ""}`,
        onT3 ? "_Follow it in T3. The result and any question arrive here._" : "_Follow progress in ⚙️ Jobs or tap below._",
      ].join("\n");
      await this.updateCallbackMessageStatus(sourceCtx, footer, kb);
    } else {
      await this.sendMarkdown(
        chatId,
        [
          `🚀 **${agent} is working** on ${out.projectSlug ?? "the project"}: ${out.title ?? ""}`,
          out.sessionId ? `Session \`${out.sessionId}\`.` : "",
          onT3
            ? "Follow it in T3; when it is done you get the result and a suggested answer here."
            : "Follow it with /jobs or the buttons; when it is done you get the result and a suggested answer.",
        ]
          .filter(Boolean)
          .join("\n"),
        kb,
        threadId
      );
    }

    const origin = parseOrigin((JSON.parse(action.payloadJson) as { origin?: unknown }).origin);
    if (!origin || !out.ackActionId) return;
    let replyAction = this.deps.approvalService.getAction(out.ackActionId);
    if (!replyAction || replyAction.status !== "pending") return;
    const chat = this.deps.conversationService.getConversationById(origin.conversationId);
    if (this.deps.messageHumanizer && replyTextOf(replyAction) === origin.ackReply) {
      // The phone may have already edited or handled the same draft while styling.
      const payload = await restyleDraft(this.deps, replyAction, JSON.parse(replyAction.payloadJson), false);
      const styled = this.deps.approvalService.updatePendingAction(
        replyAction.id, payload, outgoingPreview(replyAction, payload, payload.text), actionVersion(replyAction)
      );
      replyAction = styled ?? this.deps.approvalService.getAction(replyAction.id);
    }
    if (replyAction?.status === "pending") {
      await this.sendReplySuggestion(
        chatId,
        replyHeading("**Reply now** to", origin, chat?.title, "?"),
        replyAction,
        threadId
      );
    }
  }

  /** Ask for a text with Telegram's reply box already open; the answer lands in consumePendingInput. */
  private async askForInput(
    chatId: number | string,
    kind: "codex_prompt" | "reply" | "codex_followup",
    id: string,
    intro: string,
    prefill: string | null,
    placeholder: string,
    threadId?: number,
    version?: string
  ): Promise<void> {
    if (!this.bot) return;
    this.dropQuestions(chatId, threadId);
    const key = this.threadScopeKey(chatId, threadId);
    const pending = { kind, id, version, threadId, expiresAt: Date.now() + 15 * 60_000 };
    this.pendingInputs.set(key, pending);
    try {
      await this.sendMarkdown(chatId, intro, new InlineKeyboard().text("Cancel", "in_cancel"), threadId);
      await this.bot.api.sendMessage(chatId, prefill?.trim() || placeholder, {
        ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
        reply_markup: { force_reply: true, input_field_placeholder: placeholder.slice(0, 64) },
      });
    } catch (err) {
      // Another question may have taken its place while Telegram was responding.
      if (this.pendingInputs.get(key) === pending) this.pendingInputs.delete(key);
      throw err;
    }
  }

  /** The text Edoardo sent after Edit prompt / Edit / Continue. True when it was consumed. */
  private async consumePendingInput(chatId: number, text: string, threadId?: number): Promise<boolean> {
    const key = this.threadScopeKey(chatId, threadId);
    const pending = this.pendingInputs.get(key);
    if (!pending) return false;
    this.pendingInputs.delete(key);
    if (pending.expiresAt < Date.now()) return false;

    if (pending.kind === "codex_prompt") {
      const action = this.deps.approvalService.getAction(pending.id);
      if (!action || action.status !== "pending") {
        await this.sendMarkdown(
          chatId,
          "That proposal was already handled or has expired.",
          undefined,
          threadId
        );
        return true;
      }
      const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
      const updated = this.deps.approvalService.updatePendingAction(
        action.id,
        { ...payload, prompt: text },
        `${formatActionTypeLabel(action.actionType)}: ${String(payload.title ?? "")}\nPrompt: ${text}`,
        pending.version
      );
      if (updated) await this.startCodexProposal(chatId, action.id, threadId, undefined, actionVersion(updated));
      else await this.sendMarkdown(chatId, "Draft changed or already handled.", undefined, threadId);
      return true;
    }

    if (pending.kind === "reply") {
      const action = this.deps.approvalService.getAction(pending.id);
      if (!action || action.status !== "pending") {
        await this.sendMarkdown(
          chatId,
          "That reply was already sent, skipped or expired.",
          undefined,
          threadId
        );
        return true;
      }
      const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
      const updated = this.deps.approvalService.updatePendingAction(
        action.id, { ...payload, text }, outgoingPreview(action, payload, text), pending.version
      );
      if (!updated) {
        await this.sendMarkdown(chatId, "Draft changed or already handled.", undefined, threadId);
        return true;
      }
      recordDraftEdit(this.deps, action, payload, text);
      await this.sendChatReply(chatId, action.id, threadId, undefined, actionVersion(updated));
      return true;
    }

    // codex_followup: same path as any approved Codex follow-up (result + suggested answer)
    const action = this.deps.approvalService.createPendingAction({
      actionType: "continue_codex_session",
      sourceConversationId: this.botConversationId(chatId),
      payload: { sessionId: pending.id, prompt: text },
      previewText: `Continue Codex session ${pending.id}: ${text}`,
      requestedBy: "brain",
      ttlMinutes: 10,
    });
    const res = await this.deps.approvalService.approveAction(action.id);
    await this.sendMarkdown(
      chatId,
      res.executed
        ? `**Codex continues** session \`${pending.id}\`. You get the result when it is done.`
        : `Could not continue: ${res.error}`,
      res.executed
        ? new InlineKeyboard().text("Progress", "cx_jobs").text("Show session", `cx_show:${pending.id}`)
        : undefined,
      threadId
    );
    return true;
  }

  private async sendChatReply(
    chatId: number | string,
    actionId: string,
    threadId?: number,
    sourceCtx?: Context,
    version?: string
  ): Promise<void> {
    const res = await this.deps.approvalService.approveAction(actionId, version);
    const where = res.action?.previewText.split("\n")[0].replace(/^Reply to /, "").replace(/:$/, "") ?? "";
    const statusText = res.executed
      ? `📤 **Sent**${where ? ` (${literalMarkdown(where)})` : ""}`
      : `⚠️ **Not sent:** ${res.error}`;
    if (sourceCtx) {
      await this.updateCallbackMessageStatus(sourceCtx, statusText);
    } else {
      await this.sendMarkdown(chatId, statusText, undefined, threadId);
    }
  }

  /**
   * Edits the message an inline button belonged to in-place, appending a clean status line
   * and removing (or replacing) the old action buttons so proposals never stay clickable twice.
   */
  private async updateCallbackMessageStatus(
    ctx: Context,
    statusFooter: string,
    nextKeyboard?: InlineKeyboard
  ): Promise<void> {
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    const threadId = this.extractThreadId(ctx);
    const msg = ctx.callbackQuery?.message;
    const messageId = msg?.message_id;
    if (!chatId) return;

    const rawText = msg && "text" in msg && typeof msg.text === "string" ? msg.text
      : msg && "rich_message" in msg && msg.rich_message ? richBlocksToPlainText(msg.rich_message.blocks) : "";
    const cleanedBase = rawText
      .replace(/\n*\(Tap a button[^)]*\)\s*$/i, "")
      .trim();
    const updatedMarkdown = cleanedBase
      ? `${literalMarkdown(cleanedBase)}\n\n---\n${statusFooter}`
      : statusFooter;
    const markup = nextKeyboard ?? new InlineKeyboard([]);

    if (messageId) {
      await this.editMarkdown(chatId, messageId, updatedMarkdown, markup, threadId);
    } else {
      await this.sendMarkdown(chatId, statusFooter, nextKeyboard, threadId);
    }
  }

  /**
   * Shows a decision on its card. A card that several proposals share keeps the buttons of those still
   * open, so deciding one does not hide the others.
   */
  private async closeCard(ctx: Context, footer: string, keyboard?: InlineKeyboard, group?: string): Promise<void> {
    const message = ctx.callbackQuery?.message;
    const buttons = message && "reply_markup" in message ? message.reply_markup?.inline_keyboard.flat() ?? [] : [];
    const groupId = group
      ?? buttons.flatMap((b) => ("callback_data" in b && /^grp_all:([^:]+):/.exec(b.callback_data)?.[1]) || [])[0];
    const open = groupId ? this.groupOnCard(groupId).filter((row) => row.status === "pending") : [];
    if (!message || !groupId || open.length === 0) return this.updateCallbackMessageStatus(ctx, footer, keyboard);

    const { text, keyboard: rest } = this.buildGroupedPrompt(groupId, open);
    const rows = [...(keyboard?.inline_keyboard ?? []), ...rest.inline_keyboard].filter((row) => row.length > 0);
    const { id: chatId } = message.chat;
    const sentIds: number[] = [];
    await this.editMarkdown(
      chatId, message.message_id, `${footer}\n\n${text}`, new InlineKeyboard(rows), this.extractThreadId(ctx), { sentIds }
    );
    this.trackCard(chatId, sentIds.length ? sentIds : [message.message_id], open.map((row) => row.id), "delete");
  }

  private sessionInScope(chatId: number | string, threadId: number | undefined, id: string): boolean {
    const { project } = this.resolveContextScope(chatId, threadId);
    return !project || this.deps.codexService.getSession(id)?.projectId === project.id;
  }

  /** Show the latest conversation, including turns started in Codex. */
  private async buildSessionView(sessionId: string): Promise<{ text: string; keyboard: InlineKeyboard } | null> {
    const data = await this.deps.codexService.getSessionWithRuns(sessionId);
    if (!data) return null;
    const { session, project, runs, turns } = data;
    const origin = sessionOrigin(session);
    const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);
    const lines = [
      `**Codex session** \`${session.id}\` · ${project?.slug ?? "host"} · ${session.status}`,
      `**${session.title}**`,
    ];
    if (origin) {
      const chat = this.deps.conversationService.getConversationById(origin.conversationId);
      lines.push(`Asked by ${origin.requester ?? "?"} in "${chat?.title ?? "?"}": ${clip(origin.request, 200)}`);
    }
    if (session.codexThreadId) {
      lines.push(`On the PC: \`cd ${session.worktreePath ?? session.cwd} && codex resume ${session.codexThreadId}\``);
    }
    const recent = turns.length ? turns : runs.slice(0, 3);
    for (const r of recent.slice().reverse()) {
      lines.push("", `**You:** ${clip(r.prompt, 600)}`);
      const state = "status" in r ? r.status : r.finishedAt ? `exit ${r.exitCode ?? "?"}` : "inProgress";
      const took = r.durationMs ? `, ${formatDuration(r.durationMs)}` : "";
      const label = state === "inProgress" ? "working…" : state;
      lines.push(`**Codex** (${label}${took}) ${clip(r.responseText, 1500)}`);
    }
    const kb = new InlineKeyboard();
    if (session.status === "running") {
      const turnId = data.turnId ?? turns.find((t) => t.status === "inProgress")?.id;
      if (turnId) kb.text("Stop", `cx_stop:${session.id}:${turnId}`);
    } else {
      kb.text("Continue", `cx_more:${session.id}`);
    }
    kb.text("Refresh", `cx_show:${session.id}`);
    return { text: lines.join("\n"), keyboard: kb };
  }

  /** VIP messages, tags, direct questions and the "still unanswered" reminders. */
  async sendAttentionNotification(n: AttentionNotification): Promise<void> {
    if (this.alertsBoard) {
      await this.alertsBoard.handleNotification(n);
      return;
    }
    const who = n.senderName ?? "Someone";
    const where =
      n.conversation.chatType === "dm" ? n.platform : `**${n.conversation.title}** · ${n.platform}`;
    let header: string;
    if (n.kind === "followup") {
      header = `Still unanswered after ${formatDuration(n.waitingMs)}: **${who}** in ${where}`;
    } else if (n.reason === "vip") {
      header = `**${who}** wrote to you on ${where}`;
    } else if (n.reason === "mention") {
      header = `**${who}** tagged you in ${where}`;
    } else {
      header = `**${who}** is asking you something on ${where}`;
    }

    const isGroup = n.conversation.chatType !== "dm";
    const shown = n.kind === "followup" ? n.messages.slice(-3) : n.messages;
    const body = shown
      .map((m) => {
        const content = clipText(m.content, 600);
        return isGroup ? `**${m.senderName ?? "?"}:** ${content}` : content;
      })
      .join("\n");
    const lines = [header];
    if (n.summary) lines.push("", n.summary);
    if (body) lines.push("", quoteLines(body));

    const kb = new InlineKeyboard()
      .text("🔕 Stop alerts", `att_done:${n.itemId}`)
      .text("Ignore this chat", `ign:${n.conversation.id}`);
    await this.sendOwnerTopicMessage({ kind: "alerts" }, lines.join("\n"), kb);
  }

  /** Calm daytime or morning check-in digest of waiting chats (replaces previous digest ping). */
  async sendAttentionDigest(digest: AttentionDigestNotification): Promise<void> {
    if (this.alertsBoard) {
      await this.alertsBoard.sendDigest(digest);
    }
  }

  /** Alerts (to 🔔 Alerts) and TODO proposals (cards in ⏰ Reminders) found while updating a chat's context. */
  async sendContextNotification(n: ContextNotification): Promise<void> {
    const board = this.reminderBoard;
    if (board) {
      for (const action of n.actions) await board.sendProposalCard(action);
      if (n.alerts.length === 0) return;
    }
    // Live Alerts board is active: ChatContextService already tracked alerts on AttentionService silently.
    if (this.alertsBoard) {
      this.alertsBoard.scheduleSync(0);
      return;
    }
    const isDm = n.conversation.chatType === "dm";
    const dmSender = isDm && n.alerts[0]?.message.contact ? senderLabel(n.alerts[0].message) : null;
    const chat = `**${dmSender ?? n.conversation.title}**`;
    const anyNeedsReply = n.alerts.some((a) => a.needsReply);
    const mixed = anyNeedsReply && !n.alerts.every((a) => a.needsReply);
    let header: string;
    if (isDm) header = anyNeedsReply ? `${chat} needs your answer` : `Important from ${chat}`;
    else header = anyNeedsReply ? `You need to answer in ${chat}` : `Important in ${chat}`;
    const lines = [`${header} · ${n.platform}`];
    for (const a of n.alerts) {
      // The header already says it when every alert is the same kind; label them only when mixed.
      const label = mixed ? (a.needsReply ? "*Needs your answer:* " : "*FYI:* ") : "";
      const content = clipText(a.message.content, 600);
      // In a DM the sender is the chat itself: no need to repeat the name in the quote.
      const quoted = isDm ? content : `**${senderLabel(a.message) ?? "?"}:** ${content}`;
      lines.push("", `${label}${a.text}`, quoteLines(quoted));
    }
    if (board && n.actions.length > 0) {
      lines.push("", `💡 ${n.actions.length === 1 ? "1 TODO to approve" : `${n.actions.length} TODOs to approve`} in ⏰ Reminders`);
    } else if (n.actions.length > 0) {
      lines.push("", "**Proposed TODOs:**");
      n.actions.forEach((a, i) => lines.push(`${i + 1}. ${a.previewText}`));
    }

    const kb = new InlineKeyboard();
    if (!board && n.groupId && n.actions.length > 0) {
      kb.text(n.actions.length > 1 ? "Add reminders" : "Add reminder", `grp_all:${n.groupId}`).text(
        "Dismiss",
        `grp_no:${n.groupId}`
      );
      kb.row();
    }
    if (n.attentionItemId) kb.text("🔕 Stop alerts", `att_done:${n.attentionItemId}`);
    kb.text("Ignore this chat", `ign:${n.conversation.id}`);
    await this.sendOwnerTopicMessage({ kind: "alerts" }, lines.join("\n"), kb);
  }

  /** Fetch/refresh and display the running context of a single chat. */
  private async showChatContext(
    chatId: number,
    conversationId: string,
    options?: { force?: boolean; threadId?: number; fromCommand?: boolean }
  ): Promise<void> {
    const threadId = options?.threadId;
    const conv = this.deps.conversationService.getConversationById(conversationId);
    if (!conv) {
      await this.sendMarkdown(chatId, `Chat not found: \`${conversationId}\`.`, undefined, threadId);
      return;
    }
    if (this.deps.conversationService.isExcluded(conv.source, conv.externalId)) {
      await this.sendMarkdown(
        chatId,
        `**${conv.title}** is blacklisted: Toro does not track or keep context for it.`,
        undefined,
        threadId
      );
      return;
    }
    let view: ChatContextView | null = null;
    if (this.deps.chatContextService) {
      try {
        view = await this.deps.chatContextService.refreshChat(conv.id, {
          syncLatest: true,
          force: options?.force ?? false,
        });
      } catch (err) {
        if (!options?.fromCommand) throw err; // Inline callbacks have their own error reply.
        this.deps.logger.error({ err, conversationId }, "Failed to refresh chat context for /context");
        await this.sendMarkdown(chatId, "Chat context refresh failed.", undefined, threadId);
        return;
      }
    }
    const data = view ?? buildChatContextView(this.deps.conversationService, conv);
    const meta: string[] = [`${data.platform} · ${data.chatType}`];
    if (data.updatedAt) meta.push(`updated ${data.updatedAt}`);
    if (data.newMessages > 0) meta.push(`${data.newMessages} unread in context`);
    const lines = [
      `### Context · ${data.title}`,
      `_${meta.join(" · ")}_`,
      "",
      data.context ? data.context : "_No context available yet (no stored messages)._",
    ];
    const kb = new InlineKeyboard().text("🔄 Refresh context", `ctx_refresh:${data.conversationId}`);
    await this.sendMarkdown(chatId, lines.join("\n"), kb, threadId);
  }

  /** Blacklist a chat and say what it removed, with an undo button. */
  private async ignoreChat(chatId: number, conversationId: string, threadId?: number): Promise<void> {
    const res = this.deps.conversationService.excludeChat(conversationId);
    const label = `"${res.conversation.title}" (${sourceLabel(res.conversation.source)})`;
    const lines = [
      res.alreadyExcluded
        ? `${label} was already ignored.`
        : `Not tracking ${label} anymore: no messages, context or alerts from it. Deleted ${res.deletedMessages} stored message(s).`,
    ];
    if (res.monitoringStopped.length > 0) {
      lines.push(`Monitoring for ${res.monitoringStopped.join(", ")} is off too (the project link stays).`);
    }
    await this.sendMarkdown(
      chatId,
      lines.join("\n"),
      new InlineKeyboard().text("Undo", `unign:${res.exclusion.id}`),
      threadId
    );
  }

  async sendReminderAlert(reminder: ReminderRow): Promise<void> {
    if (this.reminderBoard) {
      await this.reminderBoard.sendDueCard(reminder);
      return;
    }
    const text = [
      `Reminder due: ${reminder.title}`,
      ...(reminder.sourceLabel ? [`🔗 ${reminder.sourceLabel}`] : []),
      ...(reminder.categories.length ? [formatCategories(reminder.categories)] : []),
      ...(reminder.notes ? [`Notes: ${reminder.notes}`] : []),
      `Scheduled: ${reminder.dueAt ?? "no date"}`,
    ].join("\n");

    const kb = new InlineKeyboard()
      .text("Done", `rem_done:${reminder.id}`)
      .text("Snooze 1h", `rem_snz:${reminder.id}:60`)
      .text("Tomorrow", `rem_snz:${reminder.id}:1440`);

    await this.sendOwnerTopicMessage({ kind: "reminders" }, text, kb);
  }

  private formatActionButtonLabel(action: PendingActionRow, index: number): string {
    return `${index + 1}. ${formatActionTypeLabel(action.actionType)}`;
  }

  private async sendPendingActionPrompt(
    chatId: number | string,
    action: PendingActionRow,
    threadId?: number
  ) {
    if (!this.bot) return;
    if (action.requestedBy === "automation") {
      // Only its own card may show what it sends, and decide it
      const shown = String(chatId) === this.workflowOwner()
        && (await this.workflows?.runs.openProposal({ chatId, threadId }, action.id));
      if (!shown) await this.sendMarkdown(chatId, "**✋ An automation is waiting for your decision.** Open it in the web app.", undefined, threadId);
      return;
    }
    if (action.actionType === "create_reminder" && this.reminderBoard) {
      await this.reminderBoard.sendProposalCard(action, { chatId, threadId });
      return;
    }
    const { text, keyboard } = this.buildActionPrompt(action);
    const sentIds: number[] = [];
    await this.sendMarkdown(chatId, text, keyboard, threadId, { sentIds });
    this.trackCard(chatId, sentIds, [action.id], "delete");
  }

  /** One proposal, word for word, with its buttons. */
  private buildActionPrompt(action: PendingActionRow): { text: string; keyboard: InlineKeyboard } {
    const keyboard = new InlineKeyboard()
      .text("✅ Approve", `act_ok:${approvalButton(action)}`)
      .text("❌ Reject", `act_no:${action.id}`);

    if (outgoingChannel(action.actionType)) {
      const payload = JSON.parse(action.payloadJson) as {
        text?: string;
        originalText?: string;
        showingOriginal?: boolean;
      };
      const hasOriginalDiff =
        typeof payload.originalText === "string" &&
        payload.originalText.trim().length > 0 &&
        payload.originalText.trim() !== (payload.text ?? "").trim();
      keyboard.row().text("✏️ Edit", `rp_edit:${action.id}`);
      if (this.deps.messageHumanizer) {
        keyboard.text("🔄 Restyle", `rp_restyle:${action.id}`);
      }
      if (hasOriginalDiff || payload.showingOriginal) {
        keyboard.text(payload.showingOriginal ? "✨ Styled" : "📄 Original", `rp_orig:${action.id}`);
      }
    }
    return {
      text: `**⏳ ${formatActionTypeLabel(action.actionType)}**\n\n${literalMarkdown(action.previewText)}\n\n_(Tap a button or reply naturally in chat.)_`,
      keyboard,
    };
  }

  private async sendGroupedPendingActionsPrompt(
    chatId: number | string,
    groupId: string,
    actions: PendingActionRow[],
    threadId?: number
  ) {
    if (!this.bot) return;
    const { text, keyboard } = this.buildGroupedPrompt(groupId, actions);
    const sentIds: number[] = [];
    await this.sendMarkdown(chatId, text, keyboard, threadId, { sentIds });
    this.trackCard(chatId, sentIds, actions.map((a) => a.id), "delete");
  }

  /** `actions`: what is still to decide. Approve All also covers the version of the rest of the group. */
  private buildGroupedPrompt(groupId: string, actions: PendingActionRow[]): { text: string; keyboard: InlineKeyboard } {
    const lines = ["**⏳ Proposed next steps:**", ""];
    actions.forEach((a, idx) => {
      lines.push(`${idx + 1}. **${formatActionTypeLabel(a.actionType)}** — ${literalMarkdown(a.previewText)}`);
    });
    lines.push("", "_(Tap a button below, or just reply naturally like 'yes do both' or 'only #1'.)_");

    const group = this.groupOnCard(groupId).map((row) => actions.find((shown) => shown.id === row.id) ?? row);
    const kb = new InlineKeyboard();
    kb.text("✅ Approve All", `grp_all:${groupId}:${groupVersion(group)}`).text("❌ Dismiss All", `grp_no:${groupId}`);
    for (let i = 0; i < actions.length; i++) {
      kb.row().text(`✅ ${this.formatActionButtonLabel(actions[i], i)}`, `act_ok:${approvalButton(actions[i])}`);
    }

    return { text: lines.join("\n"), keyboard: kb };
  }

  /** In threaded mode reminders have their own cards and are not part of the grouped one. */
  private groupOnCard(groupId: string): PendingActionRow[] {
    const actions = this.deps.approvalService.listGroupActions(groupId);
    return this.reminderBoard ? actions.filter((row) => row.actionType !== "create_reminder") : actions;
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

  private async sendLinkChoicePrompt(
    chatId: number | string,
    view: LinkRequestView,
    threadId?: number
  ): Promise<void> {
    const { text, keyboard } = this.buildLinkChoicePrompt(view);
    await this.sendMarkdown(chatId, text, keyboard, threadId);
  }

  private async editMarkdown(
    chatId: number | string,
    messageId: number,
    markdownText: string,
    keyboard?: InlineKeyboard,
    threadId?: number,
    /** For the message sent when this one can no longer be edited */
    options?: SendOptions
  ): Promise<void> {
    if (!this.bot) return;
    const replace = async () => {
      await this.sendMarkdown(chatId, markdownText, keyboard, threadId, options);
      await this.bot?.api.editMessageReplyMarkup(chatId, messageId, { reply_markup: { inline_keyboard: [] } })
        .catch(() => undefined);
    };
    // An approval button must follow the entire draft, even when it needs several messages.
    if (markdownText.length > (this.richEnabled ? RICH_MAX_LEN : PLAIN_MAX_LEN)) return replace();
    if (await this.editRichMarkdown(chatId, messageId, markdownText, keyboard)) return;
    try {
      await this.bot.api.editMessageText(chatId, messageId, markdownToTelegramHtml(markdownText), {
        parse_mode: "HTML",
        reply_markup: keyboard,
      });
    } catch (err) {
      if (isMessageNotModifiedError(err)) return;
      await this.bot.api
        .editMessageText(chatId, messageId, markdownText, { reply_markup: keyboard })
        .catch(replace);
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

  private async replyWithLinkOutcome(
    chatId: number | string,
    outcome: LinkOutcome,
    threadId?: number
  ): Promise<void> {
    if (outcome.status === "linked") {
      const topicRes = await this.ensureProjectTopicForChat(chatId, outcome.project);
      const topicUrl = topicRes
        ? buildTelegramTopicLink(this.botUsername, topicRes.topic.threadId)
        : null;
      const text = [
        this.formatLinkedConfirmation(outcome),
        ...(topicUrl ? [`- Project subtopic: ${topicUrl}`] : []),
      ].join("\n");
      this.recordInBotHistory(chatId, text);
      await this.sendMarkdown(chatId, text, undefined, threadId);
    } else if (outcome.status === "needs_choice") {
      await this.sendLinkChoicePrompt(chatId, outcome.request, threadId);
    } else {
      await this.sendMarkdown(chatId, `Not linked: ${outcome.hint}`, undefined, threadId);
    }
  }

  private async handleLinkCallback(
    ctx: {
      chat?: { id: number };
      msg?: { is_topic_message?: boolean; message_thread_id?: number };
      callbackQuery: { message?: { message_id: number } };
    } & {
      answerCallbackQuery: (o?: { text?: string }) => Promise<unknown>;
    },
    data: string
  ): Promise<void> {
    const [, requestId, kind, choice] = data.split(":");
    const chatId = ctx.chat?.id;
    const threadId = this.extractThreadId(ctx);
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
      if (messageId) await this.editMarkdown(chatId, messageId, text, undefined, threadId);
      return;
    }

    try {
      const outcome = await linkService.resolveRequest(
        requestId,
        kind === "c" ? { chat: choice } : { project: choice }
      );
      if (outcome.status === "linked") {
        await ctx.answerCallbackQuery({ text: "Linked" });
        const topicRes = await this.ensureProjectTopicForChat(chatId, outcome.project);
        const topicUrl = topicRes
          ? buildTelegramTopicLink(this.botUsername, topicRes.topic.threadId)
          : null;
        const text = [
          this.formatLinkedConfirmation(outcome),
          ...(topicUrl ? [`- Project subtopic: ${topicUrl}`] : []),
        ].join("\n");
        this.recordInBotHistory(chatId, text);
        if (messageId) await this.editMarkdown(chatId, messageId, text, undefined, threadId);
        else await this.sendMarkdown(chatId, text, undefined, threadId);
      } else {
        await ctx.answerCallbackQuery({ text: "Got it" });
        const { text, keyboard } = this.buildLinkChoicePrompt(outcome.request);
        if (messageId) await this.editMarkdown(chatId, messageId, text, keyboard, threadId);
        else await this.sendMarkdown(chatId, text, keyboard, threadId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.answerCallbackQuery({ text: msg.slice(0, 180) });
      if (messageId) {
        await this.editMarkdown(chatId, messageId, `Link request not applied: ${msg}`, undefined, threadId);
      }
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

  /**
   * Register in middleware order. Telegram shows the same commands in menuOrder, except /start.
   * Each handler receives the bot it was registered on, including when /topics rechecks its settings.
   */
  static readonly commands: readonly TelegramCommand[] = [
    {
      command: "project", handler: this.prototype.commandProject, menuOrder: 6,
      description: "Open or inspect a project subtopic (/project <name>)",
    },
    {
      command: "exit", handler: this.prototype.commandExit, menuOrder: 8,
      description: "Leave project mode (in General chat)",
    },
    { command: "start", handler: this.prototype.commandStart, menuOrder: null },
    { command: "model", handler: this.prototype.commandModel, menuOrder: 32, description: "Active AI models" },
    { command: "help", handler: this.prototype.commandHelp, menuOrder: 33, description: "How to use Toro" },
    {
      command: "clear", handler: this.prototype.commandClear, menuOrder: 9,
      description: "Clear Toro's chat context (keeps Telegram messages)",
    },
    { command: "jobs", handler: this.prototype.commandJobs, menuOrder: 3, description: "See what Toro is currently doing" },
    {
      command: "automations", handler: this.prototype.commandAutomations, menuOrder: 5,
      description: "Automations: create, review, run, pause, history",
    },
    { command: "status", handler: this.prototype.commandStatus, menuOrder: 1, description: "Check that every service works" },
    {
      command: "password", handler: this.prototype.commandPassword, menuOrder: 2,
      description: "Set a new password for an email account",
    },
    {
      command: "cancel", handler: this.prototype.commandCancel, menuOrder: 4,
      description: "Cancel a running job (/cancel [job_id])",
    },
    {
      command: "briefing", handler: this.prototype.commandBriefing, menuOrder: 10,
      description: "Reminders, goals, unread emails, Codex sessions",
    },
    { command: "projects", handler: this.prototype.commandProjects, menuOrder: 16, description: "Registered projects" },
    { command: "chats", handler: this.prototype.commandChats, menuOrder: 22, description: "Your Telegram chats" },
    {
      command: "context", handler: this.prototype.commandContext, menuOrder: 24,
      description: "Read & update a chat's context (/context <chat>)",
    },
    {
      command: "ignore", handler: this.prototype.commandIgnore, menuOrder: 28,
      description: "Stop tracking a chat (/ignore <name>, or pick from the busiest)",
    },
    {
      command: "ignored", handler: this.prototype.commandIgnored, menuOrder: 29,
      description: "Blacklisted chats (tap to track again)",
    },
    {
      command: "rules", handler: this.prototype.commandRules, menuOrder: 30,
      description: "What is important to you (/rules <new rule>)",
    },
    { command: "mcps", handler: this.prototype.commandMcps, menuOrder: 31, description: "Connected MCP servers" },
    { command: "wa", handler: this.prototype.commandWa, menuOrder: 23, description: "Your WhatsApp chats" },
    {
      command: "link", handler: this.prototype.commandLink, menuOrder: 25,
      description: "Link a chat to a project (/link <chat> | <project>)",
    },
    { command: "links", handler: this.prototype.commandLinks, menuOrder: 26, description: "Chat ⇄ project links" },
    {
      command: "unlink", handler: this.prototype.commandUnlink, menuOrder: 27,
      description: "Remove a link (/unlink <link_id>)",
    },
    {
      command: "codex", handler: this.prototype.commandCodex, menuOrder: 12,
      description: "Run Codex (/codex <project> <prompt>)",
    },
    {
      command: "reply", handler: this.prototype.commandReply, menuOrder: 13,
      description: "Continue a Codex session (/reply <id> <prompt>)",
    },
    {
      command: "sessions", handler: this.prototype.commandSessions, menuOrder: 14,
      description: "Recent Codex sessions (tap to read, continue or stop)",
    },
    {
      command: "session", handler: this.prototype.commandSession, menuOrder: 15,
      description: "Read a Codex session (/session [id], default the latest)",
    },
    { command: "emails", handler: this.prototype.commandEmails, menuOrder: 17, description: "Sync and show unread emails" },
    { command: "reminders", handler: this.prototype.commandReminders, menuOrder: 18, description: "Pending reminders" },
    {
      command: "alerts", handler: this.prototype.commandAlerts, menuOrder: 19,
      description: "Live waiting-on-you alerts board",
    },
    { command: "goals", handler: this.prototype.commandGoals, menuOrder: 20, description: "Active goals" },
    {
      command: "memory", handler: this.prototype.commandMemory, menuOrder: 21,
      description: "Search memories (/memory <query>)",
    },
    { command: "pending", handler: this.prototype.commandPending, menuOrder: 11, description: "Pending permission requests" },
    {
      command: "topics", handler: this.prototype.commandTopics, menuOrder: 7,
      description: "List & sync Reminders and project subtopics",
    },
  ];

  private registerCommands(bot: Bot): void {
    for (const { command, handler } of TelegramBotService.commands) {
      bot.command(command, (ctx) => handler.call(this, ctx, bot));
    }
  }

  private async commandProject(ctx: BotCommandContext): Promise<void> {
    const pms = this.deps.projectModeService;
    const threadId = this.extractThreadId(ctx);
    const parts = (ctx.match ?? "").trim().split(/\s+/).filter(Boolean);
    if (!pms) {
      await ctx.reply("Project mode is not available in this setup.");
      return;
    }

    if (parts.length === 0) {
      const active = this.resolveContextScope(ctx.chat.id, threadId).project;
      if (active) {
        await this.showProjectStatus(ctx.chat.id, active, threadId);
        return;
      }
      await this.enterProjectMode(ctx.chat.id, "", undefined, threadId); // no name: project picker
      return;
    }

    if (["off", "exit", "stop", "esci"].includes(parts[0].toLowerCase()) && parts.length === 1) {
      await this.leaveProjectMode(ctx.chat.id, threadId);
      return;
    }

    // `/project <name> [path]` — a path (starting with / or ~) registers the folder under that name.
    const pathIdx = parts.findIndex((p, i) => i > 0 && /^[/~]/.test(p));
    const name = (pathIdx === -1 ? parts : parts.slice(0, pathIdx)).join(" ");
    const explicitPath = pathIdx === -1 ? undefined : parts.slice(pathIdx).join(" ");
    await this.enterProjectMode(ctx.chat.id, name, explicitPath, threadId);
  }

  private async commandExit(ctx: BotCommandContext): Promise<void> {
    await this.leaveProjectMode(ctx.chat.id, this.extractThreadId(ctx));
  }

  private async commandStart(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    if (this.topicsEnabled) {
      void this.syncOwnerTopics(ctx.chat.id);
    }
    await this.sendMarkdown(
      ctx.chat.id,
      [
        "**Toro is ready.** Write what you need, no commands required.",
        "",
        this.topicsEnabled
          ? "**To work on a project,** open its topic and write there: a question, a bug, a change. `/project <name>` opens the topic of another project."
          : "**To work on a project,** send `/project <name>`, then write a question, a bug or a change. `/exit` leaves the project.",
        '- "Fix the checkout bug and show me what changed"',
        '- "How does the login work?"',
        "",
        "**For everything else,** write here:",
        '- "Read the messages I received in the work group"',
        '- "Check my emails about the invoice and remind me tomorrow at 9am"',
        "",
        "`/help` explains the commands.",
      ].join("\n"),
      undefined,
      threadId
    );
  }

  private async commandModel(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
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
      ].join("\n"),
      undefined,
      threadId
    );
  }

  private async commandHelp(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    await this.sendMarkdown(
      ctx.chat.id,
      [
        "Write what you need in normal words: Toro picks the right tools.",
        "",
        "**Projects**",
        this.topicsEnabled
          ? "- Open the project's topic and write there. Results and questions come back in the same topic."
          : "- `/project <name>` opens a project, then just write. `/exit` leaves it.",
        this.topicsEnabled
          ? "- `/project <name>` opens another project, `/projects` lists them, `/topics` lists or syncs the topics"
          : "- `/projects` lists them",
        "- `/codex` starts a Codex session directly, `/sessions` lists them, `/reply` continues one",
        "- `/link`, `/links`: chats linked to a project",
        "",
        "**Your day**",
        "- `/reminders`, `/goals`, `/briefing`, `/emails`",
        "",
        "**Chats**",
        "- `/chats` lists them, `/context <name>` reads and updates what Toro knows about one",
        "- `/ignore <name>` stops tracking a chat, `/ignored` tracks it again, `/rules` says what is important to you",
        "",
        "**Toro**",
        "- `/jobs` shows what is running, `/cancel` stops a job, `/pending` lists what waits for your approval",
        "- `/automations` creates, reviews, runs and pauses automations, and shows their history",
        "- `/clear` resets the conversation context and keeps your messages",
        "- `/status` checks every service, `/password` updates an email account, `/model` shows the models, `/memory` searches memories",
      ].join("\n"),
      undefined,
      threadId
    );
  }

  private async commandClear(ctx: BotCommandContext): Promise<void> {
    await this.runClear(ctx.chat.id, this.extractThreadId(ctx), (ctx.match ?? "").trim());
  }

  private async commandJobs(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    const { html, keyboard } = this.buildJobsView(ctx.chat.id, threadId);
    await this.sendRichHtml(ctx.chat.id, html, keyboard, threadId);
  }

  private async commandAutomations(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    if (!this.automationBoard) {
      await this.sendMarkdown(ctx.chat.id, "Automations are not available in this setup.", undefined, threadId);
    } else if (!this.isTrustedOwner(ctx)) {
      await this.sendMarkdown(
        ctx.chat.id, "To manage automations here, set `TELEGRAM_OWNER_CHAT_ID` in `.env` and restart Toro.", undefined, threadId
      );
    } else {
      await this.automationBoard.handleCommand(ctx.chat.id, threadId, (ctx.match ?? "").trim());
    }
  }

  private async commandStatus(ctx: BotCommandContext): Promise<void> {
    this.showServiceStatus(ctx.chat.id, this.extractThreadId(ctx));
  }

  private async commandPassword(ctx: BotCommandContext): Promise<void> {
    await this.askEmailPassword(ctx.chat.id, this.extractThreadId(ctx), (ctx.match ?? "").trim());
  }

  private async commandCancel(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    this.dropQuestions(ctx.chat.id, threadId);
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
            : `Could not cancel: ${res.reason ?? "unknown error"}`,
          undefined,
          threadId
        );
        return;
      }
      const { html, keyboard } = this.buildJobsView(ctx.chat.id, threadId);
      await this.sendRichHtml(
        ctx.chat.id,
        `<p>Multiple jobs are running. Pick one to cancel or run <code>/cancel &lt;job_id&gt;</code>:</p>${html}`,
        keyboard,
        threadId
      );
      return;
    }

    if (arg.startsWith("cdx_") && !this.sessionInScope(ctx.chat.id, threadId, arg)) {
      await ctx.reply("Codex session not found in this project.");
      return;
    }

    // Allow cancelling either by job ID (`job_...`) or directly by Codex session ID (`cdx_...`).
    const res = this.jobTracker.cancelJob(arg);
    if (res.ok) {
      await this.sendMarkdown(
        ctx.chat.id,
        `⏹ Cancelled **${res.job?.title ?? arg}** (\`${arg}\`).`,
        undefined,
        threadId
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
            `⏹ Cancelled Codex session \`${arg}\` (\`${matchingJob.id}\`).`,
            undefined,
            threadId
          );
          return;
        }
      }
      if (await this.deps.codexService.cancelSession(arg)) {
        await this.sendMarkdown(
          ctx.chat.id,
          `⏹ Cancelled Codex session \`${arg}\`.`,
          undefined,
          threadId
        );
        return;
      }
    }

    await ctx.reply(res.reason ?? `Job not found: ${arg}`);
  }

  private async commandBriefing(ctx: BotCommandContext): Promise<void> {
    await this.sendBriefing(ctx.chat.id, this.extractThreadId(ctx));
  }

  private async commandProjects(ctx: BotCommandContext): Promise<void> {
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
    for (const part of chunkTelegramMessage(lines.join("\n\n"))) await ctx.reply(part);
  }

  private async commandChats(ctx: BotCommandContext): Promise<void> {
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
  }

  private async commandContext(ctx: BotCommandContext): Promise<void> {
    const query = (ctx.match ?? "").trim();
    if (!query) {
      const recent = this.deps.chatContextService
        ? this.deps.chatContextService.listContexts({ limit: 10, includeEmpty: true })
        : this.deps.conversationService
            .listTrackedConversations(10)
            .map((c) => buildChatContextView(this.deps.conversationService, c));
      if (recent.length === 0) {
        await ctx.reply("No tracked chats found yet. Use /context <chat name>.");
        return;
      }
      const kb = new InlineKeyboard();
      for (const c of recent) {
        const shortPlat = c.platform === "WhatsApp" ? "WA" : c.platform === "Telegram" ? "TG" : c.platform;
        kb.text(`${c.title} · ${shortPlat}`.slice(0, 60), `ctx_view:${c.conversationId}`).row();
      }
      await ctx.reply("Pick a chat to read & update its context (or use /context <chat name>):", {
        reply_markup: kb,
      });
      return;
    }

    let candidates = this.deps.linkService?.findChatCandidates(query) ?? [];
    if (candidates.length === 0 && this.deps.telegramUserService.isConnected()) {
      await this.deps.telegramUserService.listDialogs(100).catch(() => undefined);
      candidates = this.deps.linkService?.findChatCandidates(query) ?? [];
    }
    const pick = pickChat(candidates);
    if (pick) {
      await this.showChatContext(ctx.chat.id, pick.conversationId, {
        threadId: this.extractThreadId(ctx),
        fromCommand: true,
      });
      return;
    }
    if (candidates.length === 0) {
      await ctx.reply(`No Telegram/WhatsApp chat matches "${query}".`);
      return;
    }
    const kb = new InlineKeyboard();
    for (const c of candidates.slice(0, 8)) {
      kb.text(`${c.title} · ${platformLabel(c.platform)} (${c.chatType})`.slice(0, 60), `ctx_view:${c.conversationId}`).row();
    }
    await ctx.reply("Which chat's context do you want to read?", { reply_markup: kb });
  }

  private async commandIgnore(ctx: BotCommandContext): Promise<void> {
    const query = (ctx.match ?? "").trim();
    if (!query) {
      const since = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
      const busiest = this.deps.conversationService.mostActiveChats(since, 10);
      if (busiest.length === 0) {
        await ctx.reply("No tracked chat had messages in the last 7 days. Use /ignore <name>.");
        return;
      }
      const kb = new InlineKeyboard();
      for (const { conversation: c, messages: n } of busiest) {
        kb.text(`${c.title} · ${SHORT_LABEL[c.source] ?? c.source} · ${n}`.slice(0, 60), `ign:${c.id}`).row();
      }
      await ctx.reply("Your busiest tracked chats (messages in the last 7 days). Tap one to stop tracking it:", {
        reply_markup: kb,
      });
      return;
    }
    const candidates = this.deps.linkService?.findChatCandidates(query) ?? [];
    const pick = pickChat(candidates, true);
    if (pick) {
      await this.ignoreChat(ctx.chat.id, pick.conversationId, this.extractThreadId(ctx));
      return;
    }
    if (candidates.length === 0) {
      await ctx.reply(`No Telegram/WhatsApp chat matches "${query}".`);
      return;
    }
    const kb = new InlineKeyboard();
    for (const c of candidates.slice(0, 8)) {
      kb.text(`${c.title} · ${platformLabel(c.platform)} (${c.chatType})`.slice(0, 60), `ign:${c.conversationId}`).row();
    }
    await ctx.reply(`Which one should I stop tracking?`, { reply_markup: kb });
  }

  private async commandIgnored(ctx: BotCommandContext): Promise<void> {
    const list = this.deps.conversationService.listExclusions();
    if (list.length === 0) {
      await ctx.reply("No blacklisted chats: every chat is tracked. Use /ignore to stop tracking one.");
      return;
    }
    const kb = new InlineKeyboard();
    for (const e of list.slice(0, 40)) {
      kb.text(`Track again: ${e.title} · ${SHORT_LABEL[e.source] ?? e.source}`.slice(0, 60), `unign:${e.id}`).row();
    }
    await ctx.reply(`Blacklisted chats (${list.length}): nothing is stored or notified for them.`, {
      reply_markup: kb,
    });
  }

  private async commandRules(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    const store = this.deps.importanceRules;
    if (!store) {
      await ctx.reply("The importance rule is not available.");
      return;
    }
    const text = (ctx.match ?? "").trim();
    if (text.toLowerCase() === "reset") {
      store.reset();
      await this.sendMarkdown(ctx.chat.id, `Back to the default rule:\n\n${store.get()}`, undefined, threadId);
      return;
    }
    if (text) {
      store.set(text);
      await this.sendMarkdown(ctx.chat.id, `Saved. Every alert and chat check now follows:\n\n${store.get()}`, undefined, threadId);
      return;
    }
    await this.sendMarkdown(
      ctx.chat.id,
      [
        `**What is important to you**${store.isCustom() ? "" : " (default)"}:`,
        "",
        store.get(),
        "",
        "_Replace it with /rules <new rule>, go back with /rules reset, or just tell me \"aggiungi alla regola: ...\"._",
      ].join("\n"),
      undefined,
      threadId
    );
  }

  private async commandMcps(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    const servers = this.deps.mcpHub?.listServers() ?? [];
    if (servers.length === 0) {
      await this.sendMarkdown(
        ctx.chat.id,
        "No external MCP servers configured yet. Add them in `mcp-servers.json` or via `npm run cli -- mcp add ...`.",
        undefined,
        threadId
      );
      return;
    }
    const lines = servers.map(
      (s) =>
        `- **${s.name}** (\`${s.transport}\`, \`${s.status}\`) — ${s.toolCount} tool(s)${s.error ? `\n  Error: ${s.error}` : ""}`
    );
    await this.sendMarkdown(ctx.chat.id, `### Aggregated MCP Servers\n\n${lines.join("\n")}`, undefined, threadId);
  }

  private async commandWa(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    const waConvs = this.deps.conversationService.listConversations({
      source: "whatsapp",
      limit: 25,
    });
    if (waConvs.length === 0) {
      await this.sendMarkdown(
        ctx.chat.id,
        "No WhatsApp chats synced yet. Run `npm run cli -- whatsapp login` to scan the QR code.",
        undefined,
        threadId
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
    await this.sendMarkdown(ctx.chat.id, `### Your WhatsApp Chats\n\n${lines.join("\n")}`, undefined, threadId);
  }

  private async commandLink(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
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
        "Usage: `/link <chat> <project>` or `/link Chat Name | project name | optional notes`.\nOr just write \"collega la chat X al progetto Y\".",
        undefined,
        threadId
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
      await this.replyWithLinkOutcome(ctx.chat.id, outcome, threadId);
    } catch (err) {
      await ctx.reply(`Link error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async commandLinks(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    const links = this.deps.conversationService.listProjectLinks();
    if (links.length === 0) {
      await this.sendMarkdown(
        ctx.chat.id,
        "No chat ⇄ project links yet. Write e.g. \"collega il gruppo Dev Team al progetto toro\".",
        undefined,
        threadId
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
    await this.sendMarkdown(ctx.chat.id, `### Chat ⇄ Project Links\n\n${text}\n\n_Remove with /unlink <link_id>_`, undefined, threadId);
  }

  private async commandUnlink(ctx: BotCommandContext): Promise<void> {
    const linkId = (ctx.match ?? "").trim();
    if (!linkId) {
      await ctx.reply("Usage: /unlink <link_id>");
      return;
    }
    const removed = this.deps.conversationService.unlinkProjectLink(linkId);
    await ctx.reply(removed ? `Removed link ${linkId}.` : `Link not found: ${linkId}`);
  }

  private async commandCodex(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    const raw = (ctx.match ?? "").trim();
    const { project: activeProject } = this.resolveContextScope(ctx.chat.id, threadId);
    if (activeProject && raw) {
      // Project mode / project topic: `/codex <prompt>` always targets the active project.
      const firstWord = raw.split(/\s+/)[0].toLowerCase();
      const prompt = firstWord === activeProject.slug ? raw.slice(firstWord.length).trim() : raw;
      if (prompt) {
        await this.startProjectWorker(ctx, activeProject, prompt, threadId);
        return;
      }
    }
    const [, projectSlug, prompt] = TARGET_AND_PROMPT.exec(raw) ?? [];
    if (!projectSlug || !prompt) {
      await ctx.reply("Usage: /codex <project_slug|host> <prompt>");
      return;
    }
    await ctx.reply(`Starting Codex on "${projectSlug}"...`);

    void this.reportCodexRun(this.deps.codexService.startSession({ projectSlug, prompt }), {
      chatId: ctx.chat.id, threadId, failure: `Codex error on "${projectSlug}"`,
    });
  }

  private async commandReply(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    const raw = (ctx.match ?? "").trim();
    const [, sessionId, prompt] = TARGET_AND_PROMPT.exec(raw) ?? [];
    if (!sessionId || !prompt) {
      await ctx.reply("Usage: /reply <session_id> <prompt>");
      return;
    }
    if (!this.sessionInScope(ctx.chat.id, threadId, sessionId)) {
      await ctx.reply("Codex session not found in this project.");
      return;
    }
    await ctx.reply(`Resuming Codex session ${sessionId}...`);

    void this.reportCodexRun(this.deps.codexService.continueSession({ sessionId, prompt }), {
      chatId: ctx.chat.id, threadId, title: "Codex resumed", failure: "Codex resume error",
    });
  }

  private async commandSessions(ctx: BotCommandContext): Promise<void> {
    await this.sendSessionsList(ctx.chat.id, this.extractThreadId(ctx));
  }

  private async commandSession(ctx: BotCommandContext): Promise<void> {
    const threadId = this.extractThreadId(ctx);
    const { project } = this.resolveContextScope(ctx.chat.id, threadId);
    const id =
      (ctx.match ?? "").trim() ||
      (await this.deps.codexService.listSharedSessions({
        ...(project ? { projectSlug: project.slug } : {}),
        limit: 1,
      }))[0]?.id;
    const view = id && this.sessionInScope(ctx.chat.id, threadId, id) ? await this.buildSessionView(id) : null;
    if (!view) {
      await ctx.reply(id ? `Codex session not found: ${id}` : "No Codex sessions yet.");
      return;
    }
    await this.sendMarkdown(ctx.chat.id, view.text, view.keyboard, threadId);
  }

  private async commandEmails(ctx: BotCommandContext): Promise<void> {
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
    })().catch((err) => this.deps.logger.error({ err }, "Could not show the synced emails"));
  }

  private async commandReminders(ctx: BotCommandContext): Promise<void> {
    await this.showReminders(ctx.chat.id, this.extractThreadId(ctx));
  }

  private async commandAlerts(ctx: BotCommandContext): Promise<void> {
    await this.showAlerts(ctx.chat.id, this.extractThreadId(ctx));
  }

  private async commandGoals(ctx: BotCommandContext): Promise<void> {
    await this.sendGoalsList(ctx.chat.id, this.extractThreadId(ctx));
  }

  private async commandMemory(ctx: BotCommandContext): Promise<void> {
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
  }

  private async commandPending(ctx: BotCommandContext): Promise<void> {
    await this.sendPendingList(ctx.chat.id, this.extractThreadId(ctx));
  }

  private async commandTopics(ctx: BotCommandContext, bot: Bot): Promise<void> {
    const chatId = ctx.chat.id;
    const threadId = this.extractThreadId(ctx);
    if (!this.deps.topicsService) {
      await ctx.reply("Subtopics are not configured in this setup.");
      return;
    }
    if (!this.topicsEnabled) {
      // Re-check with Telegram in case the user enabled Threaded Mode in @BotFather after startup
      try {
        let me = await bot.api.getMe();
        if (
          (!me.has_topics_enabled || !me.has_topic_sidebar || me.allows_users_to_create_topics) &&
          typeof bot.api.setMySettings === "function"
        ) {
          await bot.api.setMySettings({
            has_topics_enabled: true,
            has_topic_sidebar: true,
            allows_users_to_create_topics: false,
          });
          me = await bot.api.getMe();
        }
        this.topicsEnabled = Boolean(me.has_topics_enabled);
      } catch {
        // still disabled
      }
    }
    if (!this.topicsEnabled) {
      await this.sendMarkdown(
        chatId,
        [
          "Private-chat subtopics are **not enabled** on this bot yet.",
          "Enable them in **@BotFather** → your bot → **Bot Settings** → **Threaded Mode**, then run `/topics` again.",
        ].join("\n"),
        undefined,
        threadId
      );
      return;
    }

    await this.syncOwnerTopics(chatId);
    const { text, keyboard } = this.buildTopicsView(chatId);
    await this.sendMarkdown(chatId, text, keyboard, threadId);
  }

  private buildTopicsView(chatId: number | string): { text: string; keyboard: InlineKeyboard } {
    const topics = this.deps.topicsService?.listTopics(chatId) ?? [];
    const lines = ["### Toro Subtopics", ""];
    const kb = new InlineKeyboard();

    if (topics.length === 0) {
      lines.push("_No subtopics open yet. Tap Sync below to create them._");
    } else {
      for (const t of topics) {
        const url = buildTelegramTopicLink(this.botUsername, t.threadId);
        const role =
          t.kind === "general"
            ? "fixed general chat"
            : t.kind === "reminders"
              ? "fixed TODOs board & reminders"
              : t.kind === "alerts"
                ? "fixed alerts (messages not to miss)"
                : t.kind === "jobs"
                ? "fixed live jobs & pending approvals"
                : `project \`${t.projectSlug}\``;
        lines.push(
          url ? `- **[${t.name}](${url})** — ${role}` : `- **${t.name}** — ${role}`
        );
      }
      lines.push(
        "",
        "_Write directly inside any project subtopic to talk about that project without `/project`. Use `/project <name>` to open another project's subtopic._"
      );
    }

    kb.text("🔄 Sync topics", "top_sync");
    for (const t of topics) {
      if (t.kind === "project" && t.projectSlug) {
        kb.row().text(`🗑 Close ${t.projectSlug}`.slice(0, 60), `top_del:${t.projectSlug}`.slice(0, 64));
      }
    }
    return { text: lines.join("\n"), keyboard: kb };
  }

  private registerCallbacks(bot: Bot): void {
    // These screens require the configured owner, even if a different chat was saved at /start.
    const screens = new Map<string, AutomationBoardController | WorkflowDraftsController | WorkflowRunsController | null | undefined>([
      ["au", this.automationBoard],
      ["wf", this.workflows?.drafts],
      ["wr", this.workflows?.runs],
    ]);
    // Boards are created on connect and replaced on reconnect. Look them up at tap time.
    const reminders = ({ ctx, threadId }: CallbackTap) => this.reminderBoard?.handleCallback(ctx, threadId);
    const alerts = ({ ctx, threadId }: CallbackTap) => this.alertsBoard?.handleCallback(ctx, threadId);
    const navigation = new Map<string, CallbackHandler>([
      ["rb", reminders], ["ri", reminders], ["rp", reminders],
      ["ab", alerts], ["ai", alerts],
      ["jobs", ({ ctx, arg1, arg2, arg3 }) => this.handleJobsCallback(ctx, arg1, arg2, arg3)],
      ["st", (tap) => this.statusCallback(tap)],
      ["lk", ({ ctx }) => this.handleLinkCallback(ctx, ctx.callbackQuery.data)],
      ["top_sync", (tap) => this.syncTopicsCallback(tap)],
      ["top_del", (tap) => tap.arg1 ? this.deleteTopicCallback(tap, tap.arg1) : undefined],
      ["prj", (tap) => this.projectCallback(tap)],
      ["prj_exit", (tap) => this.projectCallback(tap)],
    ]);
    const actions = this.actionCallbacks();

    bot.on("callback_query:data", async (ctx) => {
      const data = ctx.callbackQuery.data;
      const [prefix, arg1, arg2, arg3] = data.split(":");
      const chatId = ctx.chat?.id ?? ctx.from.id;
      const threadId = this.extractThreadId(ctx);
      const cardMessageId = ctx.callbackQuery.message?.message_id;
      const tap = { ctx, chatId, threadId, cardMessageId, prefix, arg1, arg2, arg3 };
      if (screens.has(prefix)) {
        const screen = screens.get(prefix);
        if (!screen || !this.isTrustedOwner(ctx)) {
          await ctx.answerCallbackQuery({ text: "Not available" }).catch(() => undefined);
          return;
        }
        // The message is about to show something else: it stops being the live checklist of a run
        if (prefix !== "wr" && cardMessageId !== undefined) this.workflows?.runs.release({ chatId, threadId }, cardMessageId);
        await screen.handleCallback(ctx, threadId);
        return;
      }
      // A general button cannot decide what a workflow proposed. It leads to the card that shows it exactly.
      const decided = prefix === "jobs" && (arg1 === "ok" || arg1 === "no") ? arg2 : prefix === "act_ok" || prefix === "act_no" ? arg1 : undefined;
      if (decided && this.workflows && this.deps.approvalService.isWorkflowAction(decided)) {
        const opened = this.isTrustedOwner(ctx) && (await this.workflows.runs.openProposal({ chatId, threadId }, decided));
        await ctx.answerCallbackQuery({ text: opened ? "Review it on its own card" : "It is not waiting for you here" }).catch(() => undefined);
        return;
      }
      // A card answered by its own buttons rewrites itself: it is not taken down later
      if (cardMessageId !== undefined && CARD_DECISION_PREFIXES.has(prefix)) {
        this.deps.approvalService.untrackCard(String(chatId), cardMessageId);
      }

      // Navigation handles its own errors. Only actions and the default answer use the error reply below.
      const navigating = navigation.get(prefix)?.(tap);
      if (navigating) {
        await navigating;
        return;
      }

      try {
        const action = actions.get(prefix)?.(tap);
        if (action) await action;
        else await ctx.answerCallbackQuery();
      } catch (err) {
        this.deps.logger.error({ err, data }, "Callback query handler failed");
        await ctx.answerCallbackQuery({ text: "Error handling action" }).catch(() => undefined);
        await ctx.reply(`Action error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private actionCallbacks(): Map<string, CallbackHandler> {
    // A missing id falls through to the same empty answer as an unknown button.
    const withId = (handler: (tap: CallbackTap, id: string) => Promise<void>): CallbackHandler =>
      (tap) => tap.arg1 ? handler.call(this, tap, tap.arg1) : undefined;
    return new Map<string, CallbackHandler>([
      ["act_ok", withId(this.approveCallback)],
      ["act_no", withId(this.rejectCallback)],
      ["grp_all", withId(this.approveGroupCallback)],
      ["grp_info", withId(this.saveGroupInfoCallback)],
      ["grp_codex", withId(this.startGroupCodingCallback)],
      ["grp_no", withId(this.dismissGroupCallback)],
      ["cx_go", withId(this.startCodingCallback)],
      ["cx_edit", withId(this.editPromptCallback)],
      ["cx_more", withId(this.sessionCallback)],
      ["cx_show", withId(this.sessionCallback)],
      ["cx_stop", withId(this.sessionCallback)],
      ["cx_jobs", async ({ ctx, chatId, threadId }) => {
        await ctx.answerCallbackQuery();
        const { html, keyboard } = this.buildJobsView(chatId, threadId);
        await this.sendRichHtml(chatId, html, keyboard, threadId);
      }],
      ["rp_send", withId(this.sendReplyCallback)],
      ["rp_edit", withId(this.editReplyCallback)],
      ["rp_restyle", withId(this.changeDraftCallback)],
      ["rp_orig", withId(this.changeDraftCallback)],
      ["gpt", withId(this.chatgptCallback)],
      ["in_cancel", async ({ ctx, chatId, threadId }) => {
        this.dropQuestions(chatId, threadId);
        await ctx.answerCallbackQuery({ text: "Cancelled" });
      }],
      ["ctx_view", withId(this.contextCallback)],
      ["ctx_refresh", withId(this.contextCallback)],
      ["ign", withId(this.ignoreCallback)],
      ["unign", withId(this.includeCallback)],
      ["att_done", withId(this.dismissAlertCallback)],
      // Buttons of pings sent before the reminders board
      ["rem_done", withId(this.completeReminderCallback)],
      ["rem_snz", withId(this.snoozeReminderCallback)],
    ]);
  }

  private async statusCallback({ ctx, chatId, threadId, cardMessageId, arg1, arg2 }: CallbackTap): Promise<void> {
    await ctx.answerCallbackQuery(arg1 === "refresh" ? { text: "Checking…" } : undefined).catch(() => undefined);
    if (arg1 === "refresh") this.showServiceStatus(chatId, threadId, cardMessageId);
    else await this.askEmailPassword(chatId, threadId, arg2);
  }

  private async syncTopicsCallback({ ctx, chatId, threadId }: CallbackTap): Promise<void> {
    await ctx.answerCallbackQuery({ text: "Syncing topics…" }).catch(() => undefined);
    await this.syncOwnerTopics(chatId);
    const { text, keyboard } = this.buildTopicsView(chatId);
    const messageId = ctx.callbackQuery.message?.message_id;
    if (messageId) await this.editMarkdown(chatId, messageId, text, keyboard, threadId);
    else await this.sendMarkdown(chatId, text, keyboard, threadId);
  }

  private async deleteTopicCallback({ ctx, chatId, threadId }: CallbackTap, slug: string): Promise<void> {
    if (!this.bot || !this.deps.topicsService) {
      await ctx.answerCallbackQuery({ text: "Not available" }).catch(() => undefined);
      return;
    }
    const removed = await this.deps.topicsService.deleteTopic(
      this.bot.api,
      chatId,
      projectTopicKey(slug)
    );
    await ctx
      .answerCallbackQuery({ text: removed ? `Closed ${slug}` : "Already closed" })
      .catch(() => undefined);
    const { text, keyboard } = this.buildTopicsView(chatId);
    const messageId = ctx.callbackQuery.message?.message_id;
    if (messageId) await this.editMarkdown(chatId, messageId, text, keyboard, threadId);
    else await this.sendMarkdown(chatId, text, keyboard, threadId);
  }

  private async projectCallback({ ctx, chatId, threadId, prefix, arg1 }: CallbackTap): Promise<void> {
    await ctx.answerCallbackQuery().catch(() => undefined);
    if (prefix === "prj_exit") {
      await this.leaveProjectMode(chatId, threadId);
    } else if (arg1) {
      await this.enterProjectMode(chatId, arg1, undefined, threadId);
    }
  }

  private async approveCallback({ ctx, arg2 }: CallbackTap, actionId: string): Promise<void> {
    const res = await this.deps.approvalService.approveAction(actionId, arg2);
    const label = formatActionTypeLabel(res.action.actionType);
    const isCodex =
      res.action.actionType === "start_codex_session" ||
      res.action.actionType === "continue_codex_session";
    if (res.executed) {
      const out = (res.result ?? {}) as { sessionId?: string; projectSlug?: string };
      await ctx.answerCallbackQuery({
        text: isCodex ? `🚀 Started ${label}` : `✅ ${label}`,
      });
      const kb = isCodex ? new InlineKeyboard().text("📊 Progress", "cx_jobs") : undefined;
      if (isCodex && out.sessionId && kb) kb.text("👁 Show session", `cx_show:${out.sessionId}`);
      const footer = isCodex
        ? `🚀 **Approved & started** (${label}${out.sessionId ? ` · \`${out.sessionId}\`` : ""})`
        : `✅ **Approved & executed** (${label})`;
      await this.closeCard(ctx, footer, kb);
    } else {
      const error = res.error ?? "Already handled";
      await ctx.answerCallbackQuery({ text: error.slice(0, 180) });
      // An action that failed just now has a reason to show. One decided before only has a state.
      await this.closeCard(ctx, /^Action already /.test(error)
        ? `ℹ️ **Already ${res.action.status}**`
        : `⚠️ **Failed:** ${literalMarkdown(error)}`);
    }
  }

  private async rejectCallback({ ctx }: CallbackTap, actionId: string): Promise<void> {
    const existing = this.deps.approvalService.getAction(actionId);
    const wasPending = existing?.status === "pending";
    this.deps.approvalService.rejectAction(actionId);
    await ctx.answerCallbackQuery({ text: wasPending ? "❌ Rejected" : "Already handled" });
    await this.closeCard(
      ctx,
      wasPending
        ? `❌ **Rejected**${existing ? ` (${formatActionTypeLabel(existing.actionType)})` : ""}`
        : `ℹ️ **Already ${existing?.status ?? "handled"}**`
    );
  }

  private async approveGroupCallback({ ctx, arg2 }: CallbackTap, groupId: string): Promise<void> {
    const shown = arg2 ? this.groupOnCard(groupId) : this.deps.approvalService.listGroupActions(groupId);
    const open = shown.filter((row) => row.status === "pending");
    if (arg2 && open.length > 0 && groupVersion(shown) !== arg2) {
      await ctx.answerCallbackQuery({ text: "Nothing was approved: a draft changed." });
      await this.closeCard(ctx, "✏️ **A draft changed.** Nothing was approved. Check it again:", undefined, groupId);
      return;
    }
    const reviewed = open.map((row) => ({ id: row.id, version: actionVersion(row) }));
    const results = reviewed.length
      ? await this.deps.approvalService.resolveReviewedActions(reviewed, "approve", groupId)
      : [];
    if (results.length === 0) {
      await ctx.answerCallbackQuery({ text: "Already handled" });
      await this.updateCallbackMessageStatus(ctx, "ℹ️ **Already handled**");
      return;
    }
    const okCount = results.filter((r) => r.status === "executed").length;
    await ctx.answerCallbackQuery({ text: `✅ Approved ${okCount}/${results.length}` });
    const summary = results
      .map((r) => `- ${formatActionTypeLabel(r.actionType)}: ${r.status === "executed" ? "✅" : "⚠️"}`)
      .join("\n");
    await this.updateCallbackMessageStatus(ctx, `✅ **Approved (${okCount}/${results.length}):**\n${summary}`);
  }

  private async saveGroupInfoCallback(
    { ctx, chatId, cardMessageId, arg2 }: CallbackTap,
    groupId: string
  ): Promise<void> {
    const rows = this.deps.approvalService.listGroupActions(groupId);
    const open = rows.filter((row) => row.status === "pending");
    if (arg2 && open.length > 0 && groupVersion(rows.filter((row) => !isCodingAction(row.actionType))) !== arg2) {
      await ctx.answerCallbackQuery({ text: "Draft changed. Review it in /pending." });
      if (cardMessageId !== undefined) this.trackCard(chatId, [cardMessageId], open.map((row) => row.id), "strip");
      return;
    }
    const results = await this.deps.approvalService.approveGroupByTypes(
      groupId,
      ["save_memory", "create_reminder", "create_goal"],
      true
    );
    await ctx.answerCallbackQuery({ text: results.length > 0 ? "✅ Saved info" : "Already handled" });
    const summary = results
      .map((r) => `- ${formatActionTypeLabel(r.action.actionType)}: ${r.executed ? "✅" : `⚠️ ${r.error}`}`)
      .join("\n");
    await this.updateCallbackMessageStatus(
      ctx,
      results.length > 0 ? `✅ **Saved info** (coding work skipped):\n${summary}` : "ℹ️ **Already handled**"
    );
  }

  private async startGroupCodingCallback({ ctx }: CallbackTap, groupId: string): Promise<void> {
    const results = await this.deps.approvalService.approveGroupByTypes(
      groupId,
      CODING_ACTIONS,
      true
    );
    await ctx.answerCallbackQuery({ text: results.length > 0 ? "🚀 Started" : "Already handled" });
    const summary = results
      .map((r) => `- ${formatActionTypeLabel(r.action.actionType)}: ${r.executed ? "🚀 Started" : `⚠️ ${r.error}`}`)
      .join("\n");
    await this.updateCallbackMessageStatus(
      ctx,
      results.length > 0 ? `🚀 **Launched:**\n${summary}` : "ℹ️ **Already handled**",
      results.some((r) => r.executed) ? new InlineKeyboard().text("📊 Progress", "cx_jobs") : undefined
    );
  }

  private async dismissGroupCallback({ ctx }: CallbackTap, groupId: string): Promise<void> {
    const count = this.deps.approvalService.rejectGroup(groupId);
    await ctx.answerCallbackQuery({ text: count > 0 ? "❌ Dismissed" : "Already handled" });
    await this.updateCallbackMessageStatus(
      ctx,
      count > 0 ? `❌ **Dismissed** (${count} proposal${count === 1 ? "" : "s"})` : "ℹ️ **Already handled**"
    );
  }

  private async startCodingCallback({ ctx, chatId, threadId, arg2 }: CallbackTap, actionId: string): Promise<void> {
    await ctx.answerCallbackQuery({ text: "🚀 Starting…" });
    await this.startCodexProposal(chatId, actionId, threadId, ctx, arg2);
  }

  private async editPromptCallback({ ctx, chatId, threadId }: CallbackTap, actionId: string): Promise<void> {
    const action = this.deps.approvalService.getAction(actionId);
    await ctx.answerCallbackQuery();
    if (!action || action.status !== "pending") {
      await this.updateCallbackMessageStatus(
        ctx,
        `ℹ️ **Already ${action?.status ?? "handled"}**`
      );
      return;
    }
    const prompt = String((JSON.parse(action.payloadJson) as { prompt?: unknown }).prompt ?? "");
    await this.askForInput(
      chatId,
      "codex_prompt",
      action.id,
      `Send me the prompt for ${agentOf(action)}: copy the one below, change it and send it. The work starts with it right away.`,
      prompt,
      `Prompt for ${agentOf(action)}`,
      threadId,
      actionVersion(action)
    );
  }

  private async sendReplyCallback({ ctx, chatId, threadId, arg2 }: CallbackTap, actionId: string): Promise<void> {
    await ctx.answerCallbackQuery({ text: "📤 Sending…" });
    await this.sendChatReply(chatId, actionId, threadId, ctx, arg2);
  }

  private async chatgptCallback({ ctx, chatId, threadId }: CallbackTap, actionId: string): Promise<void> {
    if (!this.deps.chatgptRequests) {
      await ctx.answerCallbackQuery();
      return;
    }
    try {
      const { url } = this.deps.chatgptRequests.create("decision", actionId);
      await ctx.answerCallbackQuery();
      await this.sendMarkdown(
        chatId,
        "**Ask ChatGPT**\nIt reads the message from Toro and saves the reply you confirm as this draft. Nothing is sent until you approve it.",
        new InlineKeyboard().url("Open ChatGPT ↗️", url),
        threadId
      );
    } catch (err) {
      if (!(err instanceof ChatgptRequestError)) throw err;
      await ctx.answerCallbackQuery({ text: "Already handled" });
    }
  }

  private async editReplyCallback({ ctx, chatId, threadId }: CallbackTap, actionId: string): Promise<void> {
    const action = this.deps.approvalService.getAction(actionId);
    await ctx.answerCallbackQuery();
    if (!action || action.status !== "pending") {
      await this.updateCallbackMessageStatus(
        ctx,
        `ℹ️ **Already ${action?.status ?? "handled"}**`
      );
      return;
    }
    await this.askForInput(
      chatId,
      "reply",
      action.id,
      "Send me the reply as it should go out (copy the draft below and change it). It is sent right away.",
      replyTextOf(action),
      "Your reply",
      threadId,
      actionVersion(action)
    );
  }

  private async changeDraftCallback(
    { ctx, chatId, threadId, cardMessageId, prefix }: CallbackTap,
    actionId: string
  ): Promise<void> {
    const action = this.deps.approvalService.getAction(actionId);
    if (!action || action.status !== "pending") {
      await ctx.answerCallbackQuery({ text: `Already ${action?.status ?? "handled"}` });
      await this.updateCallbackMessageStatus(
        ctx,
        `ℹ️ **Already ${action?.status ?? "handled"}**`
      );
      return;
    }
    const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
    const currentText = typeof payload.text === "string" ? payload.text : "";
    const originalText = typeof payload.originalText === "string" ? payload.originalText : currentText;
    let nextText = currentText;
    let nextPayload: Record<string, unknown> = { ...payload };

    if (prefix === "rp_orig") {
      const showingOrig = Boolean(payload.showingOriginal);
      if (showingOrig && typeof payload.styledText === "string" && payload.styledText.trim()) {
        nextText = payload.styledText;
        nextPayload = { ...payload, text: nextText, showingOriginal: false, ...stillGenerated(payload, nextText) };
        await ctx.answerCallbackQuery({ text: "✨ Showing humanized draft" });
      } else {
        nextText = originalText;
        nextPayload = {
          ...payload,
          text: nextText,
          styledText: currentText,
          originalText,
          showingOriginal: true,
          ...stillGenerated(payload, nextText),
        };
        await ctx.answerCallbackQuery({ text: "📄 Showing original draft" });
      }
    } else {
      if (!this.deps.messageHumanizer) {
        await ctx.answerCallbackQuery({ text: "Style humanizer is not configured" });
        return;
      }
      await ctx.answerCallbackQuery({ text: "🔄 Restyling in your voice…" });
      const styled = await restyleDraft(this.deps, action, payload);
      nextPayload = styled;
      nextText = styled.text;
    }

    const nextPreview = outgoingPreview(action, nextPayload, nextText);
    const updated = this.deps.approvalService.updatePendingAction(action.id, nextPayload, nextPreview, actionVersion(action));
    // Refused when the draft changed meanwhile: then the card shows the one that waits now
    const current = updated ?? this.deps.approvalService.getAction(action.id);
    if (cardMessageId !== undefined && current?.status === "pending") {
      const { text, keyboard } = this.buildActionPrompt(current);
      const sentIds: number[] = [];
      await this.editMarkdown(chatId, cardMessageId, text, keyboard, threadId, { sentIds });
      if (sentIds.length) this.deps.approvalService.untrackCard(String(chatId), cardMessageId);
      this.trackCard(chatId, sentIds, [current.id], "delete");
    }
  }

  private async sessionCallback({ ctx, chatId, threadId, prefix, arg2 }: CallbackTap, sessionId: string): Promise<void> {
    if (!this.sessionInScope(chatId, threadId, sessionId)) {
      await ctx.answerCallbackQuery({ text: "Codex session not found in this project." });
      return;
    }
    if (prefix === "cx_more") {
      await ctx.answerCallbackQuery();
      await this.askForInput(
        chatId,
        "codex_followup",
        sessionId,
        `What should Codex do next in session \`${sessionId}\`?`,
        null,
        "Next instruction for Codex",
        threadId
      );
    } else if (prefix === "cx_show") {
      await ctx.answerCallbackQuery();
      const view = await this.buildSessionView(sessionId);
      if (!view) await ctx.reply(`Codex session not found: ${sessionId}`);
      else await this.sendMarkdown(chatId, view.text, view.keyboard, threadId);
    } else {
      // Legacy buttons with no turn ID must not stop a newer run.
      const stopped = arg2 && await this.deps.codexService.cancelSession(sessionId, arg2);
      await ctx.answerCallbackQuery({ text: stopped ? "Stopping Codex" : "Turn ended or changed, refresh the session." });
    }
  }

  private async contextCallback({ ctx, chatId, threadId, prefix }: CallbackTap, conversationId: string): Promise<void> {
    if (prefix === "ctx_refresh") {
      await ctx.answerCallbackQuery({ text: "Refreshing context…" });
      await this.showChatContext(chatId, conversationId, { force: true, threadId });
    } else {
      await ctx.answerCallbackQuery({ text: "Updating context…" });
      await this.showChatContext(chatId, conversationId, { threadId });
    }
  }

  private async ignoreCallback({ ctx, chatId, threadId }: CallbackTap, conversationId: string): Promise<void> {
    await ctx.answerCallbackQuery({ text: "Not tracking it anymore" });
    await this.ignoreChat(chatId, conversationId, threadId);
  }

  private async includeCallback({ ctx }: CallbackTap, exclusionId: string): Promise<void> {
    const entry = this.deps.conversationService.includeChat(exclusionId);
    await ctx.answerCallbackQuery({ text: entry ? "Tracking it again" : "Already tracked" });
    if (entry) await ctx.reply(`Tracking "${entry.title}" again from now on.`);
  }

  private async dismissAlertCallback({ ctx }: CallbackTap, itemId: string): Promise<void> {
    const stopped = this.deps.attentionService?.dismiss(itemId) ?? false;
    await ctx.answerCallbackQuery({
      text: stopped ? "✅ Done — no more alerts for this" : "Already answered or finished",
    });
    await this.updateCallbackMessageStatus(
      ctx,
      stopped ? "✅ **Done**" : "ℹ️ **Already handled**"
    );
  }

  private async completeReminderCallback({ ctx }: CallbackTap, reminderId: string): Promise<void> {
    const res = this.deps.memoryService.reminders.get(reminderId)
      ? this.deps.memoryService.reminders.complete(reminderId)
      : null;
    await ctx.answerCallbackQuery({ text: res ? "✅ Marked done" : "Already handled" });
    if (res?.nextReminder) {
      await this.updateCallbackMessageStatus(
        ctx,
        `✅ **Done** · Next recurring reminder: \`${res.nextReminder.dueAt}\``
      );
    } else if (res) {
      await this.updateCallbackMessageStatus(ctx, "✅ **Done**");
    } else {
      await this.updateCallbackMessageStatus(ctx, "ℹ️ **Already completed**");
    }
  }

  private async snoozeReminderCallback({ ctx, arg2 }: CallbackTap, reminderId: string): Promise<void> {
    if (!arg2) {
      await ctx.answerCallbackQuery();
      return;
    }
    const mins = Number(arg2) || 60;
    const updated = this.deps.memoryService.reminders.get(reminderId)
      ? this.deps.memoryService.reminders.snooze(reminderId, mins)
      : null;
    await ctx.answerCallbackQuery({ text: updated ? `⏰ Snoozed ${mins}m` : "Already handled" });
    if (updated) {
      await this.updateCallbackMessageStatus(ctx, `⏰ **Snoozed** until \`${updated.dueAt}\``);
    } else {
      await this.updateCallbackMessageStatus(ctx, "ℹ️ **Already handled**");
    }
  }

  // ===================== PROJECT MODE & SUBTOPICS =====================

  /** Where a brain turn goes: the active project's chat, the Reminders topic chat, or General chat. */
  private brainTurnTarget(
    chatId: number | string,
    project: ProjectRow | null,
    topic?: TelegramTopicRow | null
  ): {
    externalId: string;
    title?: string;
    projectMode?: {
      project: ProjectRow;
      buildContext: (args: { conversationId: string; query: string }) => Promise<string>;
    };
  } {
    const pms = this.deps.projectModeService;
    if (project && pms) {
      return {
        externalId: pms.conversationExternalId(chatId, project.slug),
        title: `Project ${project.slug}`,
        projectMode: {
          project,
          buildContext: (args) => pms.buildContext(project, args),
        },
      };
    }
    if (topic?.kind === "reminders") {
      return {
        externalId: `${chatId}:topic:reminders`,
        title: "Toro Reminders",
      };
    }
    if (topic?.kind === "jobs") {
      return {
        externalId: `${chatId}:topic:jobs`,
        title: "Toro Jobs",
      };
    }
    if (topic?.kind === "alerts") {
      return {
        externalId: `${chatId}:topic:alerts`,
        title: "Toro Alerts",
      };
    }
    return { externalId: String(chatId) };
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
    if (await this.editRichMarkdown(chatId, messageId, markdownText)) return true;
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

  /** Refreshes the pinned top status bar in place (either inside a project subtopic or in legacy project mode). */
  private async syncPinnedProjectBanner(
    chatId: number | string,
    projectOverride?: ProjectRow | null,
    threadId?: number
  ): Promise<void> {
    const pms = this.deps.projectModeService;
    if (!pms || !this.bot) return;

    const topic = threadId !== undefined ? this.resolveTopic(chatId, threadId) : null;
    if (topic?.kind === "project") {
      const project =
        projectOverride ??
        (topic.projectSlug ? this.deps.codexService.getProjectBySlug(topic.projectSlug) : null);
      if (!topic.pinnedMessageId || !project) return;
      try {
        const snapshot = await pms.getStatusSnapshot(project, {
          waitingAttachments: this.pendingAttachments.count(this.threadScopeKey(chatId, threadId)),
        });
        const text = await pms.describeForEntry(project, { snapshot, inTopic: true });
        await this.editPinnedProjectBanner(chatId, topic.pinnedMessageId, text);
      } catch (err) {
        this.deps.logger.debug({ err }, "Skipping pinned project topic banner refresh");
      }
      return;
    }

    const state = pms.getState(chatId);
    const project = projectOverride ?? pms.getActiveProject(chatId);
    if (!state?.pinnedMessageId || !project) return;
    try {
      const snapshot = await pms.getStatusSnapshot(project, {
        waitingAttachments: this.pendingAttachments.count(this.threadScopeKey(chatId, undefined)),
      });
      const text = await pms.describeForEntry(project, { snapshot });
      await this.editPinnedProjectBanner(chatId, state.pinnedMessageId, text);
    } catch (err) {
      this.deps.logger.debug({ err }, "Skipping pinned project banner refresh");
    }
  }

  /** Shows fresh project status in chat (or project subtopic) and updates the pinned top bar. */
  private async showProjectStatus(
    chatId: number | string,
    project: ProjectRow,
    threadId?: number
  ): Promise<void> {
    const pms = this.deps.projectModeService;
    if (!pms) return;
    const topic = threadId !== undefined ? this.resolveTopic(chatId, threadId) : null;
    const inTopic = topic?.kind === "project" && topic.projectSlug === project.slug;
    const scopeKey = this.threadScopeKey(chatId, threadId);
    const snapshot = await pms.getStatusSnapshot(project, {
      waitingAttachments: this.pendingAttachments.count(scopeKey),
    });
    const summary = await pms.describeForEntry(project, { snapshot, inTopic });
    const keyboard = inTopic
      ? buildProjectTopicKeyboard(project.slug, snapshot.git?.branch)
      : buildProjectModeKeyboard(project.slug, snapshot.git?.branch);

    const sentId = await this.sendMarkdown(chatId, summary, keyboard, threadId);

    if (inTopic && topic) {
      if (topic.pinnedMessageId) {
        const edited = await this.editPinnedProjectBanner(chatId, topic.pinnedMessageId, summary);
        if (!edited && sentId !== null) {
          if (await this.pinProjectBanner(chatId, sentId)) {
            this.deps.topicsService?.setPinnedMessageId(chatId, topic.topicKey, sentId);
          }
        }
      } else if (sentId !== null) {
        if (await this.pinProjectBanner(chatId, sentId)) {
          this.deps.topicsService?.setPinnedMessageId(chatId, topic.topicKey, sentId);
        }
      }
      return;
    }

    const state = pms.getState(chatId);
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
    explicitPath?: string,
    threadId?: number
  ): Promise<void> {
    const pms = this.deps.projectModeService;
    if (!pms) {
      await this.sendMarkdown(chatId, "Project mode is not available in this setup.", undefined, threadId);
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
        `Could not open project "${query}": ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        threadId
      );
      return;
    }

    if (resolved.status !== "found") {
      const active = this.resolveContextScope(chatId, threadId).project;
      const openSlugs = new Set(
        (this.deps.topicsService?.listTopics(chatId) ?? [])
          .filter((t) => t.kind === "project" && t.projectSlug)
          .map((t) => t.projectSlug!)
      );
      const options = resolved.options.slice(0, 20);
      const kb = new InlineKeyboard();
      options.forEach((o, i) => {
        const prefix =
          active?.slug === o.slug || openSlugs.has(o.slug) ? "📂 " : o.registered ? "" : "+ ";
        kb.text(`${prefix}${o.slug}`, `prj:${o.slug}`.slice(0, 64));
        if (i % 2 === 1) kb.row();
      });
      if (active && threadId === undefined) {
        if (options.length % 2 === 1) kb.row();
        kb.text("🚪 Exit project mode", "prj_exit");
      }
      const intro = !query.trim()
        ? options.length > 0
          ? this.topicsEnabled
            ? "Pick a project to open (or jump to) its subtopic:"
            : active
              ? `Currently in **${active.slug}**. Pick a project to switch to:`
              : "Which project do you want to work on?"
          : "No projects found. Register a folder with `/project <name> <path>`."
        : resolved.status === "ambiguous"
          ? `More than one project matches "${query}". Which one?`
          : `No project called "${query}". Pick one, or register a folder with \`/project <name> <path>\`.`;
      await this.sendMarkdown(
        chatId,
        `${intro}${options.some((o) => !o.registered) ? "\n_(+ = folder not registered yet: it gets registered when you pick it)_" : ""}`,
        options.length > 0 || (active && threadId === undefined) ? kb : undefined,
        threadId
      );
      return;
    }

    const { project, newlyRegistered } = resolved;

    // When private-chat subtopics are enabled, each project has its own always-open subtopic
    if (this.topicsEnabled && this.deps.topicsService) {
      const notes = newlyRegistered
        ? [`_Registered \`${project.rootPath}\` as project \`${project.slug}\`._`]
        : [];
      const topicRes = await this.ensureProjectTopicForChat(chatId, project, notes);
      if (topicRes) {
        if (threadId === topicRes.topic.threadId) {
          await this.showProjectStatus(chatId, project, threadId);
          return;
        }
        if (!topicRes.created) {
          void this.syncPinnedProjectBanner(chatId, project, topicRes.topic.threadId);
        }
        const url = buildTelegramTopicLink(this.botUsername, topicRes.topic.threadId);
        const kb = url ? new InlineKeyboard().url(`📂 Open ${project.name}`, url) : undefined;
        await this.sendMarkdown(
          chatId,
          [
            topicRes.created
              ? `Opened subtopic **${topicRes.topic.name}** for project \`${project.slug}\`.`
              : `Subtopic **${topicRes.topic.name}** is already open for project \`${project.slug}\`.`,
            ...(newlyRegistered ? [`_Registered \`${project.rootPath}\`._`] : []),
            "Write directly inside that subtopic anytime — no `/project` needed.",
          ].join("\n"),
          kb,
          threadId
        );
        return;
      }
    }

    // Legacy single-chat project mode fallback (when Threaded Mode is disabled)
    const previous = pms.getState(chatId);
    if (!newlyRegistered && previous?.projectSlug === project.slug && previous.pinnedMessageId) {
      await this.showProjectStatus(chatId, project);
      return;
    }

    pms.enter(chatId, project);
    const snapshot = await pms.getStatusSnapshot(project, {
      waitingAttachments: this.pendingAttachments.count(this.threadScopeKey(chatId, undefined)),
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

  /** `/codex <prompt>` in project mode or a project subtopic: worker on the active project, with any waiting files. */
  private async startProjectWorker(
    ctx: Context,
    project: ProjectRow,
    prompt: string,
    threadId?: number
  ): Promise<void> {
    const chatId = ctx.chat!.id;
    const scopeKey = this.threadScopeKey(chatId, threadId);
    const attachments = this.pendingAttachments.take(scopeKey);
    const target = this.brainTurnTarget(chatId, project);
    const conv = this.deps.conversationService.getOrCreateConversation({
      source: "telegram_bot",
      externalId: target.externalId,
      chatType: "bot",
      title: target.title ?? `Project ${project.slug}`,
    });
    const label = `${project.slug}: ${prompt.slice(0, 50)}`;
    const progress = createWorkerProgressReporter(ctx.api, chatId, { messageThreadId: threadId });

    this.deps.conversationService.appendMessage({
      conversationId: conv.id,
      role: "user",
      senderName: "Edoardo",
      content: `/codex ${prompt}${attachments.length > 0 ? `\n[Attached: ${attachments.map((a) => a.path).join(", ")}]` : ""}`,
    });
    await this.sendMarkdown(
      chatId,
      `Starting a Codex worker on **${project.slug}**${attachments.length > 0 ? ` with ${attachments.length} attachment(s)` : ""}...`,
      undefined,
      threadId
    );

    const sessionPromise = this.deps.codexService.startSession({
      projectSlug: project.slug,
      prompt,
      attachments: attachments.map((a) => a.path),
      onProgress: (u) => progress.update(label, u),
    });
    void this.syncPinnedProjectBanner(chatId, project, threadId);

    void this.reportCodexRun(sessionPromise, {
      chatId, threadId, failure: `Codex error on "${project.slug}"`,
      worker: { label, progress, project, conversationId: conv.id },
    });
  }

  /**
   * Posts how a Codex run ended in the chat it was started from. The handler returned long before, so
   * nobody else would notice a problem here: it is logged, because an unhandled one stops Toro.
   */
  private async reportCodexRun(run: Promise<CodexExecutionResult>, to: {
    chatId: number | string;
    threadId?: number;
    title?: string;
    /** What the message about an error starts with */
    failure: string;
    /** A run that belongs to a chat with Toro, and maybe to a project */
    worker?: {
      label: string;
      progress: ReturnType<typeof createWorkerProgressReporter> | null;
      project: ProjectRow | null;
      conversationId: string;
    };
  }): Promise<void> {
    const { chatId, threadId, title = "Codex finished", failure, worker } = to;
    const outcome = await run.then((res) => ({ res }), (err: unknown) => ({ err }));
    try {
      if (worker) await worker.progress?.finish(worker.label);
      if ("res" in outcome) {
        const { res } = outcome;
        if (worker?.project) this.recordWorkerResult(worker.conversationId, worker.label, res);
        const session = `${worker ? `${worker.label}, session ` : ""}\`${res.session.id}\``;
        const text = `**${title}** (${session}, exit \`${res.exitCode}\`):\n\n${res.responseText}${gitSummaryMarkdown(res.gitDiffStat)}`;
        await this.sendMarkdown(chatId, text, undefined, threadId);
      } else {
        const { err } = outcome;
        await this.bot?.api.sendMessage(
          chatId, `${failure}: ${err instanceof Error ? err.message : String(err)}`,
          threadId !== undefined ? { message_thread_id: threadId } : {}
        );
      }
    } catch (err) {
      this.deps.logger.error({ err, chatId: String(chatId) }, "Could not report a Codex run in Telegram");
    }
    if (worker?.project) void this.syncPinnedProjectBanner(chatId, worker.project, threadId);
  }

  private async leaveProjectMode(chatId: number | string, threadId?: number): Promise<void> {
    const topic = this.resolveTopic(chatId, threadId);
    if (topic?.kind === "project") {
      const general = this.deps.topicsService?.getGeneralTopic(chatId);
      const generalUrl = general ? buildTelegramTopicLink(this.botUsername, general.threadId) : null;
      await this.sendMarkdown(
        chatId,
        `This subtopic stays open for **${topic.projectSlug}** — switch to **💬 Generale** for normal chat (or use \`/topics\` if you want to close a project topic).`,
        generalUrl ? new InlineKeyboard().url("💬 Open Generale", generalUrl) : undefined,
        threadId
      );
      return;
    }
    if (topic?.kind === "general") {
      await this.sendMarkdown(
        chatId,
        "You are already in the **💬 Generale** chat (not in project mode).",
        undefined,
        threadId
      );
      return;
    }
    if (topic?.kind === "reminders") {
      await this.sendMarkdown(
        chatId,
        "This is your fixed **⏰ Reminders** subtopic — switch to **💬 Generale** for normal chat.",
        undefined,
        threadId
      );
      return;
    }
    if (topic?.kind === "alerts") {
      await this.sendMarkdown(
        chatId,
        "This is your fixed **🔔 Alerts** subtopic — switch to **💬 Generale** for normal chat.",
        undefined,
        threadId
      );
      return;
    }
    if (topic?.kind === "jobs") {
      await this.sendMarkdown(
        chatId,
        "This is your fixed **⚙️ Jobs** dashboard subtopic — switch to **💬 Generale** for normal chat.",
        undefined,
        threadId
      );
      return;
    }

    const prev = this.deps.projectModeService?.exit(chatId) ?? null;
    if (prev?.pinnedMessageId) {
      await this.unpinProjectBanner(chatId, prev.pinnedMessageId);
    }
    await this.sendMarkdown(
      chatId,
      prev
        ? `Left project mode for **${prev.projectSlug}**. Back to the normal assistant.`
        : "You are not in project mode. Use `/project <name>` to enter it.",
      { remove_keyboard: true },
      threadId
    );
  }

  /** Handles taps on the persistent project-mode bottom bar buttons before normal chat routing. */
  private async handleProjectModeShortcut(
    chatId: number | string,
    text: string,
    threadId?: number
  ): Promise<boolean> {
    const action = parseProjectModeShortcut(text);
    if (!action) return false;
    const pms = this.deps.projectModeService;
    if (!pms) return false;

    if (action === "exit") {
      await this.leaveProjectMode(chatId, threadId);
      return true;
    }
    if (action === "switch") {
      await this.enterProjectMode(chatId, "", undefined, threadId);
      return true;
    }
    // action === "status"
    const active = this.resolveContextScope(chatId, threadId).project;
    if (!active) {
      await this.sendMarkdown(
        chatId,
        "You are not in project mode. Use `/project <name>` to enter it.",
        { remove_keyboard: true },
        threadId
      );
      return true;
    }
    await this.showProjectStatus(chatId, active, threadId);
    return true;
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
          this.handleIncomingFiles(ctx, files, text).catch((err) =>
            this.deps.logger.error({ err }, "Could not handle a Telegram album"));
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
    const threadId = this.extractThreadId(ctx);
    const scopeKey = this.threadScopeKey(chatId, threadId);
    const attachmentService = this.deps.attachmentService;
    const token = this.deps.config.TELEGRAM_BOT_TOKEN;
    // The JSON of a workflow, if a draft is waiting for one here
    const [json] = files;
    if (json && files.length === 1 && token && this.workflows && this.isTrustedOwner(ctx)
      && (await this.workflows.drafts.consumeFile({ chatId, threadId }, json, () => downloadTelegramFile(ctx.api, token, json.fileId)))) return;
    if (!attachmentService || !token) {
      await ctx.reply("Attachments are not enabled in this setup.");
      return;
    }

    const { project } = this.resolveContextScope(chatId, threadId);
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

    const waiting = this.pendingAttachments.add(scopeKey, saved);
    const where = project ? ` for **${project.slug}**` : "";
    await this.sendMarkdown(
      chatId,
      `📎 Saved ${saved.map((a) => `\`${a.fileName}\``).join(", ")}${where}. Tell me what to do with ${waiting.length > 1 ? `these ${waiting.length} files` : "it"}.`,
      undefined,
      threadId
    );
    if (project) void this.syncPinnedProjectBanner(chatId, project, threadId);
  }

  private buildJobsView(
    chatId?: number | string,
    threadId?: number
  ): { html: string; keyboard: InlineKeyboard } {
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
    const pendingActions = this.deps.approvalService.listPendingActions(20);
    const activeProjectSlug =
      chatId !== undefined
        ? (this.resolveContextScope(chatId, threadId).project?.slug ?? null)
        : null;
    const html = formatJobsReport({
      active,
      recent,
      pendingTriageWindows,
      pendingActions: pendingActions.map((a) => ({
        id: a.id,
        actionType: a.actionType,
        previewText: a.requestedBy === "automation" ? "An automation is waiting for your decision" : a.previewText,
        expiresAt: a.expiresAt,
      })),
      pendingApprovalsCount: pendingActions.length,
      activeProjectSlug,
    });

    const kb = new InlineKeyboard().text("🔄 Refresh", "jobs:refresh");
    const cancellable = active.filter((j) => j.canCancel).slice(0, 4);
    for (const j of cancellable) {
      const shortLabel = j.title.length > 28 ? `${j.title.slice(0, 27)}…` : j.title;
      kb.row().text(`⏹ Cancel ${shortLabel}`, `jobs:cancel:${j.id}`);
    }
    const shownPending = pendingActions.slice(0, 4);
    shownPending.forEach((act, idx) => {
      if (act.requestedBy === "automation") {
        if (this.workflows) kb.row().text(`✋ ${idx + 1}. Review`, `wr:w:${act.id}`);
        return;
      }
      if (jobsApprovalPreview(act.previewText) !== act.previewText) {
        kb.row().text(`✋ ${idx + 1}. Review`, `jobs:review:${act.id}`);
        return;
      }
      const label = formatActionTypeLabel(act.actionType);
      const btn = `✅ ${idx + 1}. ${label}`.slice(0, 32);
      kb.row().text(btn, `jobs:ok:${approvalButton(act)}`).text("❌ Reject", `jobs:no:${act.id}`);
    });
    return { html, keyboard: kb };
  }

  /** Not awaited by the handlers: a check can take 30 seconds and the bot must keep answering. */
  private showServiceStatus(chatId: number, threadId?: number, messageId?: number): void {
    const status = this.deps.serviceStatus;
    const show = async () => {
      if (!status) {
        await this.sendMarkdown(chatId, "The service check is not available.", undefined, threadId);
        return;
      }
      const target = messageId
        ?? (await this.sendRichHtml(chatId, "<p>🩺 Checking every service…</p>", undefined, threadId));
      const { html, keyboard } = buildServiceStatusView(await status.check(), { timeZone: this.deps.config.TZ });
      if (target !== null && (await this.editRichHtml(chatId, target, html, keyboard))) return;
      await this.sendRichHtml(chatId, html, keyboard, threadId);
    };
    void show().catch((err) => this.deps.logger.error({ err }, "Could not show the service status"));
  }

  /** Sends the one-time page for an account (by id or slug), or asks which account. */
  private async askEmailPassword(chatId: number, threadId?: number, wanted?: string): Promise<void> {
    const accounts = this.deps.emailService.listAccounts();
    if (accounts.length === 0) {
      await this.sendMarkdown(chatId, "No email account is set up yet.", undefined, threadId);
      return;
    }
    const account = accounts.find((a) => a.id === wanted || a.slug === wanted?.toLowerCase());
    if (!account) {
      const pick = new InlineKeyboard();
      for (const a of accounts) pick.text(`${a.slug} · ${a.emailAddress}`.slice(0, 60), `st:pw:${a.id}`).row();
      await this.sendMarkdown(chatId, "Which email account gets a new password?", pick, threadId);
      return;
    }
    const url = this.deps.emailPasswordLinks?.create(account.slug);
    if (!url) {
      await this.sendMarkdown(
        chatId,
        `The password page needs an \`https://\` address in \`TORO_PRIVATE_URL\`. Until then, run this on the server:\n\n\`npm run cli -- email password ${account.slug}\``,
        undefined,
        threadId
      );
      return;
    }
    const text = `**New password for ${account.slug}** (${account.emailAddress})\n\nType it on the page below, not in this chat. Toro tries it first and saves it only if it works. The link lasts 15 minutes.`;
    try {
      await this.sendMarkdown(chatId, text, new InlineKeyboard().url("🔑 Open the password page", url), threadId);
    } catch {
      // Telegram may refuse a button to a private host name: the address can still be copied
      await this.sendMarkdown(chatId, `${text}\n\n\`${url}\``, undefined, threadId);
    }
  }

  async sendEmailPasswordSaved(saved: { slug: string; imapOk: boolean; smtpOk: boolean }): Promise<void> {
    const mark = (works: boolean) => (works ? "✅" : "❌");
    await this.sendOwnerMessage(
      `🔑 **New password saved for ${saved.slug}**\n- ${mark(saved.imapOk)} Reading mail\n- ${mark(saved.smtpOk)} Sending mail`,
      new InlineKeyboard().text("🩺 Check every service", "st:refresh")
    );
  }

  private async handleJobsCallback(
    ctx: Context,
    action: string | undefined,
    targetId: string | undefined,
    version?: string
  ): Promise<void> {
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    const threadId = this.extractThreadId(ctx);
    const messageId = ctx.callbackQuery?.message?.message_id;

    if (targetId && (action === "review" || action === "ok")) {
      const proposal = this.deps.approvalService.getAction(targetId);
      // Older pinned reports may still carry an Approve button beside clipped text.
      if (action === "review" || (proposal && jobsApprovalPreview(proposal.previewText) !== proposal.previewText)) {
        const pending = proposal?.status === "pending";
        await ctx.answerCallbackQuery({ text: pending ? "Review the full proposal" : "Already handled" }).catch(() => undefined);
        if (chatId && pending) await this.sendPendingActionPrompt(chatId, proposal, threadId);
        return;
      }
    }

    if (action === "cancel" && targetId) {
      const res = this.jobTracker.cancelJob(targetId);
      await ctx
        .answerCallbackQuery({ text: res.ok ? "⏹ Cancelled" : (res.reason ?? "Could not cancel").slice(0, 180) })
        .catch(() => undefined);
    } else if (action === "ok" && targetId) {
      const res = await this.deps.approvalService.approveAction(targetId, version);
      const label = formatActionTypeLabel(res.action.actionType);
      await ctx
        .answerCallbackQuery({
          text: res.executed
            ? `✅ Approved: ${label}`.slice(0, 180)
            : (res.error ?? "Could not execute").slice(0, 180),
        })
        .catch(() => undefined);
    } else if (action === "no" && targetId) {
      const existing = this.deps.approvalService.getAction(targetId);
      const wasPending = existing?.status === "pending";
      this.deps.approvalService.rejectAction(targetId);
      await ctx
        .answerCallbackQuery({
          text: wasPending
            ? `❌ Rejected${existing ? `: ${formatActionTypeLabel(existing.actionType)}` : ""}`.slice(0, 180)
            : "Already handled",
        })
        .catch(() => undefined);
    } else {
      await ctx.answerCallbackQuery({ text: "🔄 Refreshed" }).catch(() => undefined);
    }

    if (!chatId) return;
    const { html, keyboard } = this.buildJobsView(chatId, threadId);
    if (!messageId || !(await this.editRichHtml(chatId, messageId, html, keyboard))) {
      await this.sendRichHtml(chatId, html, keyboard, threadId);
    }
  }

  private async runClear(
    chatId: number | string,
    threadId?: number,
    rawArg = ""
  ): Promise<void> {
    const arg = rawArg.trim().toLowerCase();
    const kb = this.topicKeyboardFor(chatId, threadId);

    // `/clear all` clears Toro's conversation context across General, Reminders, Jobs, and all project topics.
    if (["all", "tutto", "tutti"].includes(arg)) {
      const externalIds = new Set<string>([
        String(chatId),
        `${chatId}:topic:reminders`,
        `${chatId}:topic:alerts`,
        `${chatId}:topic:jobs`,
      ]);
      const scopeKeys = new Set<string>([this.threadScopeKey(chatId, undefined)]);
      for (const t of this.deps.topicsService?.listTopics(chatId) ?? []) {
        scopeKeys.add(this.threadScopeKey(chatId, t.threadId));
        if (t.kind === "project" && t.projectSlug && this.deps.projectModeService) {
          externalIds.add(this.deps.projectModeService.conversationExternalId(chatId, t.projectSlug));
        }
      }
      const legacyProject = this.deps.projectModeService?.getActiveProject(chatId);
      if (legacyProject && this.deps.projectModeService) {
        externalIds.add(this.deps.projectModeService.conversationExternalId(chatId, legacyProject.slug));
      }

      let clearedMessages = 0;
      let clearedTopics = 0;
      for (const extId of externalIds) {
        const conv = this.deps.conversationService.getConversationByExternalId("telegram_bot", extId);
        if (!conv) continue;
        const n = this.deps.conversationService.clearConversationMessages(conv.id);
        if (n > 0) {
          clearedMessages += n;
          clearedTopics++;
        }
      }
      let clearedAttachments = 0;
      for (const key of scopeKeys) {
        clearedAttachments += this.pendingAttachments.take(key).length;
      }

      if (clearedMessages === 0 && clearedAttachments === 0) {
        await this.sendMarkdown(
          chatId,
          "Conversation context across General and all topics is already empty.",
          kb,
          threadId
        );
        return;
      }
      const parts = [
        clearedMessages > 0
          ? `${clearedMessages} message${clearedMessages === 1 ? "" : "s"} across ${clearedTopics} chat${clearedTopics === 1 ? "" : "s"}`
          : null,
        clearedAttachments > 0
          ? `${clearedAttachments} waiting attachment${clearedAttachments === 1 ? "" : "s"}`
          : null,
      ].filter(Boolean);
      await this.sendMarkdown(
        chatId,
        `🧹 Cleared conversation context across **General and all topics** (${parts.join(", ")}). Your Telegram messages, saved memories, and Codex sessions are untouched.`,
        kb,
        threadId
      );
      return;
    }

    const scopeKey = this.threadScopeKey(chatId, threadId);
    const { project, topic } = this.resolveContextScope(chatId, threadId);
    const target = this.brainTurnTarget(chatId, project, topic);
    const conv = this.deps.conversationService.getConversationByExternalId(
      "telegram_bot",
      target.externalId
    );
    const clearedMessages = conv
      ? this.deps.conversationService.clearConversationMessages(conv.id)
      : 0;
    const clearedAttachments = this.pendingAttachments.take(scopeKey).length;

    if (project && clearedAttachments > 0) {
      void this.syncPinnedProjectBanner(chatId, project, threadId);
    }

    const scopeLabel = project
      ? `**${project.slug}**`
      : topic?.kind === "reminders"
        ? "**Reminders**"
        : topic?.kind === "alerts"
          ? "**Alerts**"
          : topic?.kind === "jobs"
          ? "**Jobs**"
          : topic?.kind === "general"
            ? "**Generale**"
            : null;

    if (clearedMessages === 0 && clearedAttachments === 0) {
      await this.sendMarkdown(
        chatId,
        scopeLabel
          ? `Conversation context for ${scopeLabel} is already empty.`
          : "Conversation context is already empty.",
        kb,
        threadId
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
        ? `🧹 Cleared conversation context for **${project.slug}** (${clearedParts.join(", ")}). Other topics, Telegram messages, project memories, and Codex sessions are untouched.`
        : `🧹 Cleared conversation context${scopeLabel ? ` for ${scopeLabel}` : ""} (${clearedParts.join(", ")}). Other topics, Telegram messages, and saved memories are untouched. _(Use \`/clear all\` to clear every topic.)_`,
      kb,
      threadId
    );
  }

  private async sendBriefing(chatId: number | string, threadId?: number): Promise<void> {
    const reminders = this.deps.memoryService.reminders.list({ status: "open", limit: 8 });
    const goals = this.deps.memoryService.listGoals({ status: "active", limit: 8 });
    const unread = this.deps.emailService.listBriefingEmails();
    const sessions = await this.deps.codexService.listSharedSessions({ limit: 5 });

    const text = [
      "### Toro Briefing",
      "",
      `**Open TODOs (${reminders.length}):**`,
      reminders.length > 0
        ? reminders.map((r) => `- ${r.dueAt ? `\`${r.dueAt}\` — ` : ""}${r.title} ${formatCategories(r.categories)}`).join("\n")
        : "- None",
      "",
      `**Active Goals (${goals.length}):**`,
      goals.length > 0
        ? goals.map((g) => `- (${g.priority}) ${g.title}`).join("\n")
        : "- None",
      "",
      `**Unread Emails (${unread.length}):**`,
      unread.length > 0
        ? unread.map((e) =>
            `- ${e.priority ? "🔔 " : ""}[${e.accountSlug}] **${e.subject}** — ${e.fromAddr}`
          ).join("\n")
        : "- None cached",
      "",
      `**Recent Codex Sessions (${sessions.length}):**`,
      sessions.length > 0
        ? sessions.map((s) => `- \`${s.id}\` (${s.projectSlug}, ${s.status}) ${s.title}`).join("\n")
        : "- None",
    ].join("\n");

    await this.sendMarkdown(chatId, text, this.topicKeyboardFor(chatId, threadId), threadId);
  }

  private async sendRemindersList(chatId: number | string, threadId?: number): Promise<void> {
    const list = this.deps.memoryService.reminders.list({ status: "open", limit: 15 });
    const kb = this.topicKeyboardFor(chatId, threadId);
    if (list.length === 0) {
      await this.sendMarkdown(chatId, "No pending reminders.", kb, threadId);
      return;
    }
    const lines = list.map(
      (r) => `- ${r.dueAt ? `\`${r.dueAt}\` — ` : ""}**${r.title}** ${formatCategories(r.categories)}${r.notes ? ` _(${r.notes})_` : ""}`
    );
    await this.sendMarkdown(chatId, `### ⏰ Pending Reminders (${list.length})\n\n${lines.join("\n")}`, kb, threadId);
  }

  private async sendGoalsList(chatId: number | string, threadId?: number): Promise<void> {
    const list = this.deps.memoryService.listGoals({ status: "active", limit: 15 });
    const kb = this.topicKeyboardFor(chatId, threadId);
    if (list.length === 0) {
      await this.sendMarkdown(chatId, "No active goals.", kb, threadId);
      return;
    }
    const lines = list.map(
      (g) => `- (${g.priority}) **${g.title}**${g.targetDate ? ` _(due ${g.targetDate})_` : ""}`
    );
    await this.sendMarkdown(chatId, `### 🎯 Active Goals (${list.length})\n\n${lines.join("\n")}`, kb, threadId);
  }

  private async sendSessionsList(chatId: number | string, threadId?: number): Promise<void> {
    const { project } = this.resolveContextScope(chatId, threadId);
    const sessions = await this.deps.codexService.listSharedSessions({
      ...(project ? { projectSlug: project.slug } : {}),
      limit: 12,
    });
    if (sessions.length === 0) {
      await this.sendMarkdown(
        chatId,
        project ? `No Codex sessions yet for **${project.slug}**.` : "No Codex sessions yet.",
        this.topicKeyboardFor(chatId, threadId),
        threadId
      );
      return;
    }
    const kb = new InlineKeyboard();
    for (const s of sessions) {
      const icon = s.status === "running" ? "▶" : "·";
      kb.text(`${icon} ${s.projectSlug} · ${s.title}`.slice(0, 60), `cx_show:${s.id}`).row();
    }
    await this.sendMarkdown(
      chatId,
      project
        ? `Recent Codex sessions for **${project.slug}** (tap one to read, continue or stop):`
        : "Recent Codex sessions (tap one to read, continue or stop):",
      kb,
      threadId
    );
  }

  private async sendPendingList(chatId: number | string, threadId?: number): Promise<void> {
    const pending = this.deps.approvalService.listPendingActions(10);
    if (pending.length === 0) {
      await this.sendMarkdown(
        chatId,
        "No pending permission requests.",
        this.topicKeyboardFor(chatId, threadId),
        threadId
      );
      return;
    }
    for (const act of pending) {
      await this.sendPendingActionPrompt(chatId, act, threadId);
    }
  }

  /** Handles taps on the per-topic persistent bottom bar buttons before normal chat routing. */
  private async handleTopicShortcut(
    chatId: number | string,
    text: string,
    threadId?: number
  ): Promise<boolean> {
    const shortcut = parseTopicShortcut(text);
    if (!shortcut) return false;

    if (shortcut === "jobs") {
      const { html, keyboard } = this.buildJobsView(chatId, threadId);
      await this.sendRichHtml(chatId, html, keyboard, threadId);
      return true;
    }
    if (shortcut === "pending") {
      await this.sendPendingList(chatId, threadId);
      return true;
    }
    if (shortcut === "projects") {
      await this.enterProjectMode(chatId, "", undefined, threadId);
      return true;
    }
    if (shortcut === "briefing") {
      await this.sendBriefing(chatId, threadId);
      return true;
    }
    if (shortcut === "reminders" || shortcut === "todo") {
      await this.showReminders(chatId, threadId);
      return true;
    }
    if (shortcut === "alerts") {
      await this.showAlerts(chatId, threadId);
      return true;
    }
    if (shortcut === "goals") {
      await this.sendGoalsList(chatId, threadId);
      return true;
    }
    if (shortcut === "sessions") {
      await this.sendSessionsList(chatId, threadId);
      return true;
    }
    if (shortcut === "clear") {
      await this.runClear(chatId, threadId);
      return true;
    }
    // shortcut === "status"
    const active = this.resolveContextScope(chatId, threadId).project;
    if (active) {
      await this.showProjectStatus(chatId, active, threadId);
      return true;
    }
    return false;
  }

  private registerTextHandler(bot: Bot): void {
    bot.on("message:text", async (ctx) => {
      const text = ctx.message.text.trim();
      if (!text || text.startsWith("/")) return;
      const threadId = this.extractThreadId(ctx);
      // A button of the bottom bar arrives as text. It is never the answer to a question, and an answer may be sent on to someone.
      if (parseTopicShortcut(text) || parseProjectModeShortcut(text)) this.dropQuestions(ctx.chat.id, threadId);
      // Answer to Edit prompt / Edit reply / Continue: not a message for the brain
      if (await this.consumePendingInput(ctx.chat.id, text, threadId)) return;
      // Answer to a TODO button (✏️ Rename, 📝 Notes, ⌨️ date, ➕ New)
      if (await this.reminderBoard?.consumeInput(ctx.chat.id, threadId, text)) return;
      // Answer to an Alerts reply/edit button (💬 Reply, ✏️ Edit)
      if (await this.alertsBoard?.consumeInput(ctx.chat.id, threadId, text)) return;
      if (await this.handleTopicShortcut(ctx.chat.id, text, threadId)) return;
      // The JSON sent after ➕ New or ✏️ Edit in /automations
      if (this.isTrustedOwner(ctx) && (await this.automationBoard?.consumeInput(ctx.chat.id, threadId, text))) return;
      // The answer a workflow run waits for, or a message in the chat about a workflow draft
      if (this.workflows && this.isTrustedOwner(ctx)) {
        const here = { chatId: ctx.chat.id, threadId };
        if (await this.workflows.runs.consumeText(here, text)) return;
        if (await this.workflows.drafts.consumeText(here, text)) return;
      }
      if (await this.handleProjectModeShortcut(ctx.chat.id, text, threadId)) return;
      if (await this.handleRemindersTopicText(ctx.chat.id, text, threadId)) return;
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
    const threadId = this.extractThreadId(ctx);
    const scopeKey = this.threadScopeKey(chatId, threadId);
    const { project } = this.resolveContextScope(chatId, threadId);
    const isBusy =
      this.activeChatTurns.has(scopeKey) || (this.chatTurnQueues.get(scopeKey)?.length ?? 0) > 0;
    const abortController = new AbortController();

    const item: QueuedBrainTurn = {
      ctx,
      chatId,
      threadId,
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
        chatId: scopeKey,
        projectSlug: project?.slug,
      },
      cancel: () => {
        abortController.abort();
        const queue = this.chatTurnQueues.get(scopeKey);
        if (queue) {
          const idx = queue.indexOf(item);
          if (idx !== -1) {
            queue.splice(idx, 1);
            item.cancelledBeforeStart = true;
            if (item.newAttachments.length > 0) {
              this.pendingAttachments.restore(scopeKey, item.newAttachments);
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
      item.statusMessage = this.sendRichHtml(
        chatId,
        "<p>⏳ Queued behind your current request… <i>(use /jobs to see progress)</i></p>",
        undefined,
        threadId
      ).catch(() => null);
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
      item.statusMessage = this.sendRichHtml(chatId, initialHtml, undefined, threadId).catch(
        () => null
      );
    }

    const queue = this.chatTurnQueues.get(scopeKey) ?? [];
    queue.push(item);
    this.chatTurnQueues.set(scopeKey, queue);
    void this.drainChatQueue(scopeKey);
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
        try {
          await this.runBrainTurn(next);
        } catch (err) {
          // It handles its own errors. This one came before that, and must not hold up what is waiting behind it.
          this.deps.logger.error({ err }, "A Telegram request could not start");
          const msg = err instanceof Error ? err.message : String(err);
          if (!next.job.isFinished()) next.job.fail(msg);
          await next.ctx.reply(`Error: ${msg}`).catch(() => undefined);
        }
      }
    } finally {
      this.activeChatTurns.delete(chatKey);
    }
  }

  /** One brain turn: a text message, or files sent with a caption. Project subtopics & project mode scope it. */
  private async runBrainTurn(item: QueuedBrainTurn): Promise<void> {
    const { ctx, chatId, threadId, text, newAttachments, abortController, job } = item;
    const scopeKey = this.threadScopeKey(chatId, threadId);
    const threadOpt = threadId !== undefined ? { message_thread_id: threadId } : {};
    const { project, topic } = this.resolveContextScope(chatId, threadId);
    const inProjectTopic = Boolean(project && topic?.kind === "project");
    const turn = this.brainTurnTarget(chatId, project, topic);
    // Files sent earlier without a caption ride along with this message.
    const attachments = [...this.pendingAttachments.take(scopeKey), ...newAttachments];
    if (project && attachments.length > 0) void this.syncPinnedProjectBanner(chatId, project, threadId);
    const progress = project
      ? createWorkerProgressReporter(ctx.api, chatId, { messageThreadId: threadId })
      : null;

    const typingInterval = setInterval(() => {
      void ctx.api.sendChatAction(chatId, "typing", threadOpt).catch(() => undefined);
    }, 4500);
    void ctx.api.sendChatAction(chatId, "typing", threadOpt).catch(() => undefined);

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
            if (id !== null) await this.editRichHtml(chatId, id, html).catch(() => false);
            return id;
          })
        : this.sendRichHtml(chatId, html, undefined, threadId).catch(() => null);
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

    let brainCompleted = false;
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
      brainCompleted = true;

      clearInterval(heartbeatInterval);
      await clearStatus();
      if (!job.isFinished()) job.complete();

      try {
        await this.sendMarkdown(
          chatId,
          project && !inProjectTopic ? `📂 **${project.slug}**\n${result.reply}` : result.reply,
          this.topicKeyboardFor(chatId, threadId),
          threadId
        );
        if (project) void this.syncPinnedProjectBanner(chatId, project, threadId);

        // TODO proposals get their own cards; the rest keeps the grouped prompt
        const todoProposals = this.reminderBoard
          ? result.pendingActions.filter((a) => a.actionType === "create_reminder")
          : [];
        const otherActions = result.pendingActions.filter((a) => !todoProposals.includes(a));
        for (const pending of todoProposals) {
          await this.sendPendingActionPrompt(chatId, pending, threadId);
        }
        if (otherActions.length > 1 && result.pendingGroupId) {
          await this.sendGroupedPendingActionsPrompt(chatId, result.pendingGroupId, otherActions, threadId);
        } else {
          for (const pending of otherActions) {
            await this.sendPendingActionPrompt(chatId, pending, threadId);
          }
        }

        for (const view of result.linkRequests) {
          await this.sendLinkChoicePrompt(chatId, view, threadId);
        }
      } finally {
        // The work goes on whether or not the reply arrived, and its result must be told
        for (const task of result.spawnedCodexTasks) {
          void this.reportCodexRun(task.promise, {
            chatId, threadId, failure: `Codex failed (${task.label})`,
            worker: { label: task.label, progress, project, conversationId: result.conversationId },
          });
        }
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
        if (!brainCompleted) this.pendingAttachments.restore(scopeKey, attachments);
        this.deps.logger.error({ err }, "Failed handling Telegram text message");
        await ctx.reply(`Error: ${msg}`).catch(() => undefined);
      }
    } finally {
      clearInterval(heartbeatInterval);
      clearInterval(typingInterval);
    }
  }
}

/** Telegram stores the menu per token. Replace it on every start to reflect the registered handlers. */
export const TORO_BOT_COMMANDS: ReadonlyArray<{ command: string; description: string }> = TelegramBotService.commands
  .filter((entry) => entry.menuOrder !== null)
  .sort((a, b) => a.menuOrder - b.menuOrder)
  .map(({ command, description }) => ({ command, description }));
