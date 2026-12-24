import type { Context } from "grammy";
import type { ProjectRow, TelegramTopicRow } from "../db/schema.js";
import type { StoredAttachment } from "../services/attachment.service.js";
import type { BrainService, BrainStatusEvent, BrainTurnResult } from "../services/brain.service.js";
import type { JobHandle, JobTrackerService } from "../services/job-tracker.service.js";
import type { Logger } from "../utils/logger.js";
import { createWorkerProgressReporter, type PendingAttachmentBuffer } from "./project-mode.helpers.js";
import { extractToolTarget, formatTurnStatus, type TurnProgressState } from "./tool-status.js";

interface IncomingTurn {
  ctx: Context;
  chatId: number;
  threadId?: number;
  text: string;
  newAttachments: StoredAttachment[];
}

interface QueuedBrainTurn extends IncomingTurn {
  abortController: AbortController;
  job: JobHandle;
  statusMessage: Promise<number | null> | null;
  cancelledBeforeStart: boolean;
}

export interface TurnDelivery {
  chatId: number;
  threadId?: number;
  project: ProjectRow | null;
  inProjectTopic: boolean;
  progress: ReturnType<typeof createWorkerProgressReporter> | null;
}

type TurnTarget = Pick<Parameters<BrainService["handleMessage"]>[0], "externalId" | "title" | "projectMode">;

interface TurnDeps {
  brainService: BrainService;
  logger: Logger;
  jobTracker: JobTrackerService;
  pendingAttachments: PendingAttachmentBuffer;
  resolveContextScope(chatId: number, threadId?: number): { project: ProjectRow | null; topic: TelegramTopicRow | null };
  brainTurnTarget(chatId: number, project: ProjectRow | null, topic: TelegramTopicRow | null): TurnTarget;
  syncPinnedProjectBanner(chatId: number, project: ProjectRow, threadId?: number): Promise<void>;
  sendStatus(chatId: number, html: string, threadId?: number): Promise<number | null>;
  editStatus(chatId: number, id: number, html: string): Promise<boolean>;
  deliver(result: BrainTurnResult, to: TurnDelivery): Promise<void>;
}

/** Serialize turns per chat and topic. Other topics and the bot's commands stay responsive. */
export class TelegramBrainTurns {
  private readonly chatTurnQueues = new Map<string, QueuedBrainTurn[]>();
  private readonly activeChatTurns = new Set<string>();

  constructor(private readonly deps: TurnDeps) {}

  enqueue(input: IncomingTurn, scopeKey: string): void {
    const { ctx, chatId, threadId, text } = input;
    const { project } = this.deps.resolveContextScope(chatId, threadId);
    const isBusy =
      this.activeChatTurns.has(scopeKey) || (this.chatTurnQueues.get(scopeKey)?.length ?? 0) > 0;
    const abortController = new AbortController();

    const item: QueuedBrainTurn = {
      ...input,
      abortController,
      job: undefined as never,
      statusMessage: null,
      cancelledBeforeStart: false,
    };

    item.job = this.deps.jobTracker.startJob({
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
              this.deps.pendingAttachments.restore(scopeKey, item.newAttachments);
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
      item.statusMessage = this.deps.sendStatus(
        chatId,
        "<p>⏳ Queued behind your current request… <i>(use /jobs to see progress)</i></p>",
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
      item.statusMessage = this.deps.sendStatus(chatId, initialHtml, threadId).catch(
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
          await this.runBrainTurn(next, chatKey);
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

  private startStatus(item: QueuedBrainTurn, project: ProjectRow | null) {
    const { ctx, chatId, threadId, job } = item;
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
            if (id !== null) await this.deps.editStatus(chatId, id, html).catch(() => false);
            return id;
          })
        : this.deps.sendStatus(chatId, html, threadId).catch(() => null);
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

    const onStatus = (event: BrainStatusEvent) => {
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
    };
    return { heartbeatInterval, clearStatus, onStatus };
  }

  /** One brain turn: a text message, or files sent with a caption. Project subtopics & project mode scope it. */
  private async runBrainTurn(item: QueuedBrainTurn, scopeKey: string): Promise<void> {
    const { ctx, chatId, threadId, text, newAttachments, abortController, job } = item;
    const threadOpt = threadId !== undefined ? { message_thread_id: threadId } : {};
    const { project, topic } = this.deps.resolveContextScope(chatId, threadId);
    const inProjectTopic = Boolean(project && topic?.kind === "project");
    const turn = this.deps.brainTurnTarget(chatId, project, topic);
    // Files sent earlier without a caption ride along with this message.
    const attachments = [...this.deps.pendingAttachments.take(scopeKey), ...newAttachments];
    if (project && attachments.length > 0) void this.deps.syncPinnedProjectBanner(chatId, project, threadId);
    const progress = project
      ? createWorkerProgressReporter(ctx.api, chatId, { messageThreadId: threadId })
      : null;

    const typingInterval = setInterval(() => {
      void ctx.api.sendChatAction(chatId, "typing", threadOpt).catch(() => undefined);
    }, 4500);
    void ctx.api.sendChatAction(chatId, "typing", threadOpt).catch(() => undefined);

    const { heartbeatInterval, clearStatus, onStatus } = this.startStatus(item, project);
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
        onStatus,
      });
      brainCompleted = true;

      clearInterval(heartbeatInterval);
      await clearStatus();
      if (!job.isFinished()) job.complete();

      await this.deps.deliver(result, { chatId, threadId, project, inProjectTopic, progress });
    } catch (err) {
      clearInterval(heartbeatInterval);
      await clearStatus();
      const msg = err instanceof Error ? err.message : String(err);
      if (abortController.signal.aborted) {
        if (!job.isFinished()) job.cancel("Cancelled by user");
        await ctx.reply("⏹ Request cancelled.").catch(() => undefined);
      } else {
        if (!job.isFinished()) job.fail(msg);
        if (!brainCompleted) this.deps.pendingAttachments.restore(scopeKey, attachments);
        this.deps.logger.error({ err }, "Failed handling Telegram text message");
        await ctx.reply(`Error: ${msg}`).catch(() => undefined);
      }
    } finally {
      clearInterval(heartbeatInterval);
      clearInterval(typingInterval);
    }
  }
}
