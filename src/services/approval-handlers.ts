import { execFile } from "node:child_process";
import { childEnvironment } from "../utils/child-env.js";
import { promisify } from "node:util";
import type { PendingActionRow } from "../db/schema.js";
import type { AiProvider } from "../providers/ai-provider.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage } from "../utils/text.js";
import type { ApprovalService } from "./approval.service.js";
import {
  draftReplyFromCodex,
  parseOrigin,
  proposeChatReply,
  sessionOrigin,
  type CodexCompletion,
  type CodexOrigin,
} from "./codex-handoff.js";
import type { CodexExecutionResult, CodexService } from "./codex.service.js";
import type { ConversationService } from "./conversation.service.js";
import { platformOfSource } from "./link.service.js";
import type { GoalPriority, MemoryCategory, MemoryService } from "./memory.service.js";
import { reminderInputFromPayload } from "./reminder.service.js";
import type { MessageHumanizerService } from "./style/message-humanizer.service.js";
import type { T3Service } from "./t3/t3.service.js";

/** Where a new worktree of this checkout starts from. */
async function currentBranch(rootPath: string): Promise<string> {
  const { stdout } = await promisify(execFile)("git", ["-C", rootPath, "rev-parse", "--abbrev-ref", "HEAD"], { env: childEnvironment(), timeout: 10_000 });
  return stdout.trim();
}

interface ApprovalHandlerDeps {
  approvalService: ApprovalService;
  conversationService: ConversationService;
  memoryService: MemoryService;
  codexService: CodexService;
  aiProvider: AiProvider;
  logger: Logger;
  // The daemon wires these after registration. Read them when the action runs.
  getT3?: () => T3Service | null;
  getMessageHumanizer?: () => MessageHumanizerService | null;
  notifyCodexCompletion?: (completion: CodexCompletion) => Promise<void> | undefined;
}

export function registerApprovalHandlers(deps: ApprovalHandlerDeps) {
  const { approvalService, conversationService, memoryService, codexService, aiProvider, logger } = deps;

  /** The answer to the chat request behind finished coding work, waiting for Send / Edit / Skip. */
  async function draftOriginReply(
    origin: CodexOrigin,
    response: string,
    failed: boolean,
    link: { projectId: string | null; proposalId: string; sessionId: string }
  ): Promise<PendingActionRow | null> {
    const conv = conversationService.getConversationById(origin.conversationId);
    const chatTitle = conv?.title ?? "";
    const rawText = await draftReplyFromCodex(aiProvider, { origin, chatTitle, codexResponse: response, failed });
    const plat = conv ? platformOfSource(conv.source) : null;
    const messageHumanizer = deps.getMessageHumanizer?.();
    const styled =
      messageHumanizer && rawText
        ? await messageHumanizer.humanize({
            text: rawText,
            platform: plat ?? "telegram",
            conversationId: origin.conversationId,
            chatTitle,
            chatType: conv?.chatType ?? null,
          })
        : null;
    return proposeChatReply(
      { approvalService, conversationService },
      {
        origin,
        projectId: link.projectId,
        replyLink: { proposalId: link.proposalId, sessionId: link.sessionId, phase: "reply" },
        text: styled ? styled.text : rawText,
        ...(styled ? { originalText: rawText, humanized: styled.changed, register: styled.register } : {}),
      }
    );
  }

  async function reportCodexFinished(
    projectSlug: string,
    res: CodexExecutionResult,
    origin: CodexOrigin | null,
    proposalId: string
  ): Promise<void> {
    let replyAction: CodexCompletion["replyAction"] = null;
    if (origin) {
      try {
        replyAction = await draftOriginReply(origin, res.responseText, res.exitCode !== 0, {
          projectId: res.session.projectId, proposalId, sessionId: res.session.id,
        });
      } catch (err) {
        logger.warn({ err, sessionId: res.session.id }, "Could not draft the chat reply from Codex's result");
      }
    }
    logger.info(
      { sessionId: res.session.id, exitCode: res.exitCode },
      `[codex] finished "${res.session.title}" on ${projectSlug}${replyAction ? ", reply suggested" : ""}`
    );
    await deps.notifyCodexCompletion?.({
      kind: "finished",
      projectSlug,
      sessionId: res.session.id,
      title: res.session.title,
      result: res,
      error: null,
      origin,
      replyAction,
    });
  }

  /** One persistent draft for all clients, visible immediately while the worker runs. */
  function proposeAcknowledgement(action: PendingActionRow, sessionId: string, origin: CodexOrigin | null) {
    if (!origin?.ackReply) return null;
    const request = conversationService.getMessage(origin.messageId);
    if (request && conversationService.hasOwnMessageAfter(origin.conversationId, request.sentAt)) {
      logger.info(
        { sessionId },
        `[codex] no acknowledgment proposed: you already answered ${origin.requester ?? "them"} in the chat`
      );
      return null;
    }
    try {
      return proposeChatReply(
        { approvalService, conversationService },
        {
          origin,
          text: origin.ackReply,
          projectId: action.projectId,
          replyLink: { proposalId: action.id, sessionId, phase: "ack" },
        }
      )?.id ?? null;
    } catch (err) {
      // An unavailable chat must not turn a successfully launched session into a retry.
      logger.warn({ err, sessionId }, "Could not propose a chat acknowledgment");
      return null;
    }
  }

  async function reportCodexFailed(
    projectSlug: string,
    title: string | null,
    sessionId: string | null,
    err: unknown,
    origin: CodexOrigin | null
  ): Promise<void> {
    const error = errorMessage(err);
    logger.warn({ sessionId, error }, `[codex] failed on ${projectSlug}`);
    await deps.notifyCodexCompletion?.({
      kind: "failed",
      projectSlug,
      sessionId,
      title,
      result: null,
      error,
      origin,
      replyAction: null,
    });
  }

  function requireT3(): T3Service {
    const t3 = deps.getT3?.();
    if (!t3) throw new Error("T3 is turned off (T3_URL=off).");
    return t3;
  }

  approvalService.registerHandler("save_memory", async (payload) => {
    return memoryService.saveMemory({
      title: String(payload.title ?? "Note"),
      content: String(payload.content ?? ""),
      category: (payload.category as MemoryCategory) || "project",
      projectId: (payload.projectId as string | null) ?? null,
      sourceConversationId: (payload.sourceConversationId as string | null) ?? null,
    });
  });

  approvalService.registerHandler("create_reminder", async (payload) =>
    memoryService.reminders.create(reminderInputFromPayload(payload))
  );

  approvalService.registerHandler("create_goal", async (payload) => {
    return memoryService.createGoal({
      title: String(payload.title ?? "Goal"),
      description: String(payload.description ?? ""),
      priority: (payload.priority as GoalPriority) || "medium",
      projectId: (payload.projectId as string | null) ?? null,
    });
  });

  // T3 runs the work and the T3 watcher reports it; the proposal's id leads back to the chat request
  approvalService.registerHandler("start_t3_thread", async (payload, action) => {
    if (typeof payload.prompt !== "string") throw new Error("T3 proposal expired. Please propose again.");
    const t3 = requireT3();
    const projectSlug = String(payload.projectSlug ?? "");
    const project = codexService.getProjectBySlug(projectSlug);
    if (!project || project.id !== action.projectId) throw new Error("Il progetto della proposta è cambiato.");
    const title = String(payload.title || payload.prompt.slice(0, 70));
    const run = await t3.startThread({
      projectSlug,
      title,
      message: payload.prompt,
      worktree: payload.useWorktree ? { baseRef: await currentBranch(project.rootPath) } : undefined,
      clientRequestId: action.id,
      origin: action.id,
    });
    const ackActionId = proposeAcknowledgement(action, run.threadId, parseOrigin(payload.origin));
    return { started: true, projectSlug, title, threadId: run.threadId, link: run.link, ackActionId };
  });

  approvalService.registerHandler("continue_t3_thread", async (payload, action) => {
    const t3 = requireT3();
    const threadId = String(payload.sessionId ?? "");
    const thread = await t3.getThread(threadId, { limit: 1 });
    const project = action.projectId ? codexService.getProjectById(action.projectId) : null;
    if (!project || thread.projectSlug !== project.slug) {
      throw new Error("Il thread non appartiene al progetto della proposta.");
    }
    const origin = parseOrigin(payload.origin);
    await t3.sendMessage(threadId, String(payload.prompt ?? ""), action.id, action.id, origin !== null);
    const ackActionId = proposeAcknowledgement(action, threadId, origin);
    return { continued: true, projectSlug: project.slug, title: thread.title, threadId, ackActionId };
  });

  approvalService.registerHandler("start_codex_session", async (payload, action) => {
    const projectSlug = String(payload.projectSlug ?? "host");
    if (action.projectId && codexService.getProjectBySlug(projectSlug)?.id !== action.projectId) {
      throw new Error("Il progetto della proposta è cambiato.");
    }
    const prompt = String(payload.prompt ?? "");
    const title = typeof payload.title === "string" ? payload.title : undefined;
    const useWorktree = Boolean(payload.useWorktree);
    const attachments = Array.isArray(payload.attachments)
      ? payload.attachments.map(String)
      : undefined;
    const origin = parseOrigin(payload.origin);

    // Runs in the background so the Telegram button answers at once; resolves when the
    // session exists (its id goes back to Edoardo) or when starting it fails.
    const session = await new Promise<{ id: string; title: string }>((resolve, reject) => {
      let createdId: string | null = null;
      codexService
        .startSession({
          projectSlug,
          prompt,
          title,
          useWorktree,
          attachments,
          origin: origin ?? undefined,
          onSessionCreated: (s) => {
            createdId = s.id;
            resolve({ id: s.id, title: s.title });
          },
        })
        .then(
          (res) => {
            resolve({ id: res.session.id, title: res.session.title });
            return reportCodexFinished(projectSlug, res, origin, action.id);
          },
          (err) => {
            // Failing before the session exists is the approval's own error: no second message
            if (!createdId) return reject(err);
            return reportCodexFailed(projectSlug, title ?? null, createdId, err, origin);
          }
        )
        .catch((err) => logger.error({ err }, "Codex completion notification failed"));
    });

    logger.info(
      { sessionId: session.id, projectSlug },
      `[codex] started "${session.title}" on ${projectSlug}${origin ? ` for ${origin.requester ?? "a chat request"}` : ""}`
    );
    const ackActionId = proposeAcknowledgement(action, session.id, origin);
    return { started: true, projectSlug, title: session.title, sessionId: session.id, ackActionId };
  });

  approvalService.registerHandler("continue_codex_session", async (payload, action) => {
    const sessionId = String(payload.sessionId ?? "");
    const prompt = String(payload.prompt ?? "");
    const attachments = Array.isArray(payload.attachments)
      ? payload.attachments.map(String)
      : undefined;
    const session = codexService.getSession(sessionId);
    if (!session) throw new Error(`Codex session not found: ${sessionId}`);
    if (action.projectId && action.projectId !== session.projectId) {
      throw new Error("La sessione non appartiene al progetto della proposta.");
    }
    // A follow-up of work that answers a chat request answers it too
    const newRequest = parseOrigin(payload.origin);
    const origin = newRequest ?? sessionOrigin(session);
    const projectSlug = session.projectId
      ? (codexService.getProjectById(session.projectId)?.slug ?? "project")
      : "host";

    // Do not suggest "I'm working on it" when the thread is busy or unavailable.
    await new Promise<void>((resolve, reject) => {
      let started = false;
      const onRunStarted = () => { started = true; resolve(); };
      codexService
        .continueSession({ sessionId, prompt, attachments, origin: newRequest ?? undefined, onRunStarted })
        .then(
          (res) => {
            resolve();
            return reportCodexFinished(projectSlug, res, origin, action.id);
          },
          (err) => started ? reportCodexFailed(projectSlug, session.title, sessionId, err, origin) : reject(err)
        )
        .catch((err) => logger.error({ err }, "Codex completion notification failed"));
    });

    const ackActionId = proposeAcknowledgement(action, sessionId, newRequest);
    return { continued: true, sessionId, projectSlug, title: session.title, ackActionId };
  });

  return { draftOriginReply };
}
