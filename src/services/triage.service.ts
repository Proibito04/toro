import type { AppConfig } from "../config/env.js";
import type {
  ConversationRow,
  MessageRow,
  PendingActionRow,
  ProjectLinkRow,
  ProjectRow,
  TriageRunRow,
} from "../db/schema.js";
import type { AiProvider } from "../providers/ai-provider.js";
import { formatLocalNow } from "../utils/ids.js";
import type { Logger } from "../utils/logger.js";
import type { ApprovalService, PendingActionType } from "./approval.service.js";
import type { CodexService } from "./codex.service.js";
import type { ConversationService } from "./conversation.service.js";
import type { MemoryCategory, MemoryService, GoalPriority } from "./memory.service.js";
import type { TriageQueueStore } from "./triage-queue.js";
import type { JobTrackerService } from "./job-tracker.service.js";

export interface TriageNotification {
  verdict: "notify_only" | "propose_actions";
  project: ProjectRow;
  conversation: ConversationRow;
  summary: string;
  reason: string;
  groupId: string | null;
  actions: PendingActionRow[];
  /** How many new messages the window collected */
  messageCount: number;
  windowStartedAt: string;
}

interface TriageBatch {
  conversation: ConversationRow;
  project: ProjectRow;
  link: ProjectLinkRow;
  messages: MessageRow[];
  windowStartedAt: string;
}

interface OpenWindow {
  timer: NodeJS.Timeout;
  dueAt: number;
}

interface RawTriageProposal {
  type:
    | "save_memory"
    | "create_reminder"
    | "create_goal"
    | "start_codex_session"
    | "continue_codex_session";
  title: string;
  details: string;
  category: string;
  due_at: string;
  priority: "low" | "medium" | "high";
  session_id: string;
  use_worktree: boolean;
}

interface TriageDecision {
  verdict: "ignore" | "notify_only" | "propose_actions";
  reason: string;
  summary: string;
  proposals: RawTriageProposal[];
}

const TRIAGE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "reason", "summary", "proposals"],
  properties: {
    verdict: {
      type: "string",
      enum: ["ignore", "notify_only", "propose_actions"],
    },
    reason: { type: "string" },
    summary: { type: "string" },
    proposals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "type",
          "title",
          "details",
          "category",
          "due_at",
          "priority",
          "session_id",
          "use_worktree",
        ],
        properties: {
          type: {
            type: "string",
            enum: [
              "save_memory",
              "create_reminder",
              "create_goal",
              "start_codex_session",
              "continue_codex_session",
            ],
          },
          title: { type: "string" },
          details: { type: "string" },
          category: { type: "string" },
          due_at: { type: "string" },
          priority: { type: "string", enum: ["low", "medium", "high"] },
          session_id: { type: "string" },
          use_worktree: { type: "boolean" },
        },
      },
    },
  },
};

const MAX_BATCH_MESSAGES = 60;
const MAX_MESSAGE_CHARS = 1500;
const HISTORY_BEFORE_BATCH = 15;
const SWEEP_INTERVAL_MS = 60_000;
const RESUME_MIN_DELAY_MS = 5_000;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export class TriageService {
  /** Open stacking windows of monitored chats in this process, by project link id */
  private readonly windows = new Map<string, OpenWindow>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private notifier: ((notification: TriageNotification) => Promise<void>) | null = null;
  private codexCompletionNotifier: ((text: string) => Promise<void>) | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly aiProvider: AiProvider,
    private readonly conversationService: ConversationService,
    private readonly memoryService: MemoryService,
    private readonly codexService: CodexService,
    private readonly approvalService: ApprovalService,
    private readonly logger: Logger,
    readonly queue: TriageQueueStore,
    private readonly jobTracker?: JobTrackerService
  ) {
    this.registerApprovalHandlers();
  }

  get windowMs(): number {
    return this.config.TRIAGE_WINDOW_MS;
  }

  setNotifier(fn: (notification: TriageNotification) => Promise<void>): void {
    this.notifier = fn;
  }

  setCodexCompletionNotifier(fn: (text: string) => Promise<void>): void {
    this.codexCompletionNotifier = fn;
  }

  /**
   * Daemon only: resume windows that were still open before a restart, and keep adopting
   * messages queued by other processes (CLI, stdio MCP) so nothing waits forever.
   */
  start(): void {
    this.adoptPendingWindows();
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.adoptPendingWindows(), SWEEP_INTERVAL_MS);
      this.sweepTimer.unref?.();
    }
  }

  /**
   * A new message of a monitored chat: persist it in the queue and, if this chat has no open
   * window yet, open one. The window is fixed (not reset by later messages), so a busy chat
   * is still triaged every TRIAGE_WINDOW_MS.
   */
  enqueueMessage(input: {
    conversation: ConversationRow;
    project: ProjectRow;
    link: ProjectLinkRow;
    message: MessageRow;
  }): void {
    this.queue.enqueue(input.link.id, input.message.id);
    if (!this.windows.has(input.link.id)) {
      this.openWindow(input.link.id, this.windowMs);
    }
  }

  /** When the open window of a link closes (this process only), as ISO string. */
  nextCheckAt(linkId: string): string | null {
    const w = this.windows.get(linkId);
    return w ? new Date(w.dueAt).toISOString() : null;
  }

  /** Close every pending window now (also those queued by other processes). */
  async flushAll(): Promise<TriageRunRow[]> {
    const linkIds = new Set([
      ...this.windows.keys(),
      ...this.queue.pendingWindows().map((w) => w.linkId),
    ]);
    const runs: TriageRunRow[] = [];
    for (const linkId of linkIds) {
      const run = await this.flushLink(linkId);
      if (run) runs.push(run);
    }
    return runs;
  }

  /** Close one link's window now and triage what it collected. Null when nothing was pending. */
  async flushLink(linkId: string): Promise<TriageRunRow | null> {
    const open = this.windows.get(linkId);
    if (open) {
      clearTimeout(open.timer);
      this.windows.delete(linkId);
    }

    const linked = this.conversationService
      .listProjectLinks()
      .find((l) => l.link.id === linkId);
    if (!linked || !linked.conversation || !linked.link.autoTriage) {
      // Monitoring was switched off (or the chat unlinked) while the window was open.
      this.queue.drop(linkId);
      return null;
    }

    const { messages: batch, windowStartedAt } = this.queue.take(linkId);
    if (batch.length === 0 || !windowStartedAt) return null;

    const entry: TriageBatch = {
      conversation: linked.conversation,
      project: linked.project,
      link: linked.link,
      messages: batch,
      windowStartedAt,
    };

    const job = this.jobTracker?.startJob({
      kind: "triage",
      title: `Triage [${entry.project.slug}]: ${entry.conversation.title}`,
      phase: `Evaluating ${batch.length} message(s)…`,
      meta: {
        projectSlug: entry.project.slug,
        conversationId: entry.conversation.id,
      },
    });

    try {
      const outcome = await this.evaluateBatch(entry);
      job?.complete(outcome.verdict);
      return this.queue.recordRun({
        linkId,
        messageCount: batch.length,
        verdict: outcome.verdict,
        summary: outcome.summary,
        reason: outcome.reason,
        groupId: outcome.groupId,
        windowStartedAt,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      job?.fail(msg);
      this.logger.error(
        { err, project: entry.project.slug, chat: entry.conversation.title },
        "Smart triage evaluation failed"
      );
      return this.queue.recordRun({
        linkId,
        messageCount: batch.length,
        verdict: "error",
        reason: msg,
        windowStartedAt,
      });
    }
  }

  stop(): void {
    for (const w of this.windows.values()) {
      clearTimeout(w.timer);
    }
    this.windows.clear();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private openWindow(linkId: string, delayMs: number): void {
    const timer = setTimeout(() => {
      void this.flushLink(linkId);
    }, delayMs);
    this.windows.set(linkId, { timer, dueAt: Date.now() + delayMs });
  }

  private adoptPendingWindows(): void {
    for (const w of this.queue.pendingWindows()) {
      if (this.windows.has(w.linkId)) continue;
      const elapsed = Date.now() - Date.parse(w.windowStartedAt);
      const minDelay = Math.min(RESUME_MIN_DELAY_MS, this.windowMs);
      this.openWindow(w.linkId, Math.max(this.windowMs - elapsed, minDelay));
    }
  }

  private formatTime(iso: string): string {
    try {
      return new Intl.DateTimeFormat("sv-SE", {
        timeZone: this.config.TZ,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  }

  private formatLine(m: MessageRow): string {
    const who = m.role === "user" ? "Edoardo (me)" : (m.senderName ?? "member");
    return `[${this.formatTime(m.sentAt)}] ${who}: ${clip(m.content, MAX_MESSAGE_CHARS)}`;
  }

  private async evaluateBatch(entry: TriageBatch): Promise<{
    verdict: "ignore" | "notify_only" | "propose_actions";
    summary: string;
    reason: string;
    groupId: string | null;
  }> {
    const batchIds = new Set(entry.messages.map((m) => m.id));
    const omitted = Math.max(0, entry.messages.length - MAX_BATCH_MESSAGES);
    const shown = entry.messages.slice(omitted);
    const firstSentAt = entry.messages[0].sentAt;

    // Context = what was said right before this window (the window itself is shown separately)
    const recentHistory = this.conversationService
      .getMessages(entry.conversation.id, entry.messages.length + HISTORY_BEFORE_BATCH + 20)
      .filter((m) => !batchIds.has(m.id) && m.sentAt <= firstSentAt)
      .slice(-HISTORY_BEFORE_BATCH);

    const recentSessions = this.codexService.listSessions({
      projectSlug: entry.project.slug,
      limit: 5,
    });
    const combinedNewText = shown.map((m) => this.formatLine(m)).join("\n");
    const memoryContext = this.memoryService.buildContextDigest(
      clip(shown.map((m) => m.content).join("\n"), 4000),
      entry.project.id
    );
    const platform = entry.conversation.source === "whatsapp" ? "WhatsApp" : "Telegram";

    const systemPrompt = [
      `You are Toro's Smart Triage Engine continuously monitoring a ${platform} chat linked to one of Edoardo's software projects.`,
      `New messages are collected over a ~${Math.round(this.windowMs / 60_000) || 1}-minute window and evaluated together: read them as one conversation snippet and write ONE summary.`,
      "Your job is to filter out noise and detect genuinely useful information, deadlines/reminders, decisions, or actionable coding/ops tasks that Codex could work on.",
      "",
      "Decision rules:",
      "- Return verdict='ignore' for casual chatter, greetings, 'ok'/'thanks', off-topic banter, or messages with zero actionable/informational value for the project.",
      "- Return verdict='notify_only' if the messages are worth knowing right away, but no specific memory/reminder/Codex action needs to be proposed.",
      "- Return verdict='propose_actions' if you recommend saving key project info/decisions (save_memory), setting a deadline/follow-up reminder (create_reminder), adding a goal (create_goal), or having Codex work on a bug/feature/investigation (start_codex_session or continue_codex_session).",
      "- Only propose start_codex_session / continue_codex_session when the messages describe a clear engineering task, bug, feature request, or investigation on this project. Prefer continue_codex_session (with its session_id) when one of the recent Codex sessions is clearly about the same topic.",
      "- Never propose a memory, reminder or goal that duplicates one already listed in the context below.",
      "- For create_reminder, set due_at to a valid ISO-8601 UTC timestamp resolved from the current local time and the message timestamps.",
      "- Write summary, titles and details in the same language as the chat messages.",
      "- For unused fields in a proposal, pass empty string '' (or 'medium' for priority, false for use_worktree).",
    ].join("\n");

    const userPrompt = [
      `Current time: ${formatLocalNow(this.config.TZ)}`,
      `Linked project: ${entry.project.slug} (${entry.project.name})`,
      `Project path: ${entry.project.rootPath}`,
      `Project description: ${entry.project.description || "(none)"}`,
      ...(entry.link.triageInstructions
        ? [`Custom triage instructions for this chat: ${entry.link.triageInstructions}`]
        : []),
      "",
      "Recent Codex sessions on this project:",
      recentSessions.length > 0
        ? recentSessions
            .map(
              (s) =>
                `- [${s.id}] (${s.status}, updated ${this.formatTime(s.updatedAt)}) ${s.title}${
                  s.lastPrompt ? ` — last prompt: ${clip(s.lastPrompt.replace(/\s+/g, " "), 200)}` : ""
                }`
            )
            .join("\n")
        : "(none)",
      "",
      memoryContext,
      "",
      `Chat: "${entry.conversation.title}" (${platform} ${entry.conversation.chatType})`,
      "Earlier messages (context only, already seen):",
      recentHistory.length > 0 ? recentHistory.map((m) => this.formatLine(m)).join("\n") : "(none)",
      "",
      `NEW messages from this window to evaluate (${entry.messages.length}${
        omitted > 0 ? `, oldest ${omitted} omitted` : ""
      }):`,
      combinedNewText,
    ].join("\n");

    const decision = await this.aiProvider.completeStructured<TriageDecision>({
      systemPrompt,
      userPrompt,
      jsonSchema: TRIAGE_JSON_SCHEMA,
      schemaName: "triage_decision",
      timeoutMs: 90_000,
    });

    this.logger.info(
      {
        project: entry.project.slug,
        chat: entry.conversation.title,
        messages: entry.messages.length,
        verdict: decision.verdict,
        proposals: decision.proposals.length,
      },
      "Completed triage for monitored chat window"
    );

    if (decision.verdict === "ignore") {
      return { verdict: "ignore", summary: decision.summary, reason: decision.reason, groupId: null };
    }

    let groupId: string | null = null;
    let actions: PendingActionRow[] = [];

    if (decision.verdict === "propose_actions" && decision.proposals.length > 0) {
      const batchItems = decision.proposals.map((p) => {
        const actionType = p.type as PendingActionType;
        const payload = this.buildProposalPayload(p, entry.project, entry.conversation);
        const previewText = this.formatProposalPreview(p, entry.project);
        return {
          actionType,
          projectId: entry.project.id,
          sourceConversationId: entry.conversation.id,
          payload,
          previewText,
          requestedBy: "triage" as const,
          ttlMinutes: 24 * 60,
        };
      });

      const batch = this.approvalService.createActionBatch(batchItems);
      groupId = batch.groupId;
      actions = batch.actions;
    }

    const verdict = actions.length > 0 ? "propose_actions" : "notify_only";
    if (this.notifier) {
      await this.notifier({
        verdict,
        project: entry.project,
        conversation: entry.conversation,
        summary: decision.summary,
        reason: decision.reason,
        groupId,
        actions,
        messageCount: entry.messages.length,
        windowStartedAt: entry.windowStartedAt,
      });
    }
    return { verdict, summary: decision.summary, reason: decision.reason, groupId };
  }

  private buildProposalPayload(
    p: RawTriageProposal,
    project: ProjectRow,
    conversation: ConversationRow
  ): Record<string, unknown> {
    switch (p.type) {
      case "save_memory":
        return {
          title: p.title,
          content: p.details,
          category: (p.category || "project") as MemoryCategory,
          projectId: project.id,
          sourceConversationId: conversation.id,
        };
      case "create_reminder":
        return {
          title: p.title,
          notes: p.details,
          dueAt: p.due_at || new Date(Date.now() + 3600_000).toISOString(),
          projectId: project.id,
          sourceConversationId: conversation.id,
        };
      case "create_goal":
        return {
          title: p.title,
          description: p.details,
          priority: (p.priority || "medium") as GoalPriority,
          projectId: project.id,
        };
      case "start_codex_session":
        return {
          projectSlug: project.slug,
          title: p.title,
          prompt: p.details,
          useWorktree: p.use_worktree || project.defaultWorktree,
        };
      case "continue_codex_session":
        return {
          sessionId: p.session_id,
          prompt: p.details,
        };
    }
  }

  private formatProposalPreview(p: RawTriageProposal, project: ProjectRow): string {
    switch (p.type) {
      case "save_memory":
        return `Save memory [${p.category || "project"}]: ${p.title} — ${p.details}`;
      case "create_reminder":
        return `Set reminder (${p.due_at || "soon"}): ${p.title}`;
      case "create_goal":
        return `Create goal (${p.priority}): ${p.title}`;
      case "start_codex_session":
        return `Run Codex on ${project.slug}${p.use_worktree ? " (worktree)" : ""}: ${p.title}\nPrompt: ${p.details}`;
      case "continue_codex_session":
        return `Continue Codex session ${p.session_id}: ${p.details}`;
    }
  }

  private registerApprovalHandlers(): void {
    this.approvalService.registerHandler("save_memory", async (payload) => {
      return this.memoryService.saveMemory({
        title: String(payload.title ?? "Note"),
        content: String(payload.content ?? ""),
        category: (payload.category as MemoryCategory) || "project",
        projectId: (payload.projectId as string | null) ?? null,
        sourceConversationId: (payload.sourceConversationId as string | null) ?? null,
      });
    });

    this.approvalService.registerHandler("create_reminder", async (payload) => {
      return this.memoryService.createReminder({
        title: String(payload.title ?? "Reminder"),
        notes: String(payload.notes ?? ""),
        dueAt: String(payload.dueAt ?? new Date(Date.now() + 3600_000).toISOString()),
        projectId: (payload.projectId as string | null) ?? null,
        sourceConversationId: (payload.sourceConversationId as string | null) ?? null,
      });
    });

    this.approvalService.registerHandler("create_goal", async (payload) => {
      return this.memoryService.createGoal({
        title: String(payload.title ?? "Goal"),
        description: String(payload.description ?? ""),
        priority: (payload.priority as GoalPriority) || "medium",
        projectId: (payload.projectId as string | null) ?? null,
      });
    });

    this.approvalService.registerHandler("start_codex_session", async (payload) => {
      const projectSlug = String(payload.projectSlug ?? "host");
      const prompt = String(payload.prompt ?? "");
      const title = typeof payload.title === "string" ? payload.title : undefined;
      const useWorktree = Boolean(payload.useWorktree);
      const attachments = Array.isArray(payload.attachments)
        ? payload.attachments.map(String)
        : undefined;

      // Launch asynchronously so Telegram callback answers immediately without timing out
      const runPromise = this.codexService.startSession({
        projectSlug,
        prompt,
        title,
        useWorktree,
        attachments,
      });

      void runPromise
        .then(async (res) => {
          if (this.codexCompletionNotifier) {
            const diffPart = res.gitDiffStat ? `\n\nGit summary:\n${res.gitDiffStat}` : "";
            await this.codexCompletionNotifier(
              `Codex finished on ${projectSlug} (session ${res.session.id}, exit ${res.exitCode}):\n\n${res.responseText}${diffPart}`
            );
          }
        })
        .catch(async (err) => {
          if (this.codexCompletionNotifier) {
            await this.codexCompletionNotifier(
              `Codex failed on ${projectSlug}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        });

      return { started: true, projectSlug, title };
    });

    this.approvalService.registerHandler("continue_codex_session", async (payload) => {
      const sessionId = String(payload.sessionId ?? "");
      const prompt = String(payload.prompt ?? "");

      const attachments = Array.isArray(payload.attachments)
        ? payload.attachments.map(String)
        : undefined;

      const runPromise = this.codexService.continueSession({ sessionId, prompt, attachments });
      void runPromise
        .then(async (res) => {
          if (this.codexCompletionNotifier) {
            const diffPart = res.gitDiffStat ? `\n\nGit summary:\n${res.gitDiffStat}` : "";
            await this.codexCompletionNotifier(
              `Codex session ${res.session.id} finished (exit ${res.exitCode}):\n\n${res.responseText}${diffPart}`
            );
          }
        })
        .catch(async (err) => {
          if (this.codexCompletionNotifier) {
            await this.codexCompletionNotifier(
              `Codex session ${sessionId} failed: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        });

      return { continued: true, sessionId };
    });
  }
}
