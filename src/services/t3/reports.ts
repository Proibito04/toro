import type { PendingActionRow } from "../../db/schema.js";
import type { Logger } from "../../utils/logger.js";
import { safeJsonParse } from "../../utils/ids.js";
import type { ApprovalService } from "../approval.service.js";
import { parseOrigin, type CodexOrigin } from "../codex-handoff.js";
import type { TriageService } from "../triage.service.js";
import type { T3Report } from "./events.js";
import type { T3Service } from "./t3.service.js";

/** A result or a question of a thread Toro follows, ready to show. */
export interface T3Update {
  kind: T3Report["type"];
  threadId: string;
  title: string;
  projectSlug: string | null;
  status: string;
  /** What the agent wrote last, or its questions */
  text: string;
  /** Conversation the thread was started from, when it was one */
  conversationId: string | null;
}

interface Deps {
  t3: Pick<T3Service, "getThread" | "listQuestions">;
  approvalService: Pick<ApprovalService, "getAction">;
  triageService: Pick<TriageService, "draftOriginReply">;
  logger: Logger;
  /** Shows the update; resolves to the Telegram topic it went to */
  notify: (update: T3Update) => Promise<number | undefined>;
  suggestReply: (origin: CodexOrigin, action: PendingActionRow, topicId?: number) => Promise<void>;
}

/** Turns what the watcher sees into messages for Edoardo and, for work a chat asked for, a suggested answer. */
export function createT3Reporter(deps: Deps): (event: T3Report) => Promise<void> {
  return async (event) => {
    const { threadId, origin, status } = event;
    const thread = await deps.t3.getThread(
      threadId,
      event.type === "needs_input" ? { limit: 1, maxChars: 1 } : { limit: 10, maxChars: 8000 }
    );
    // Work approved from a chat proposal has the proposal as origin
    const proposal = deps.approvalService.getAction(origin);
    const base = {
      kind: event.type,
      threadId,
      title: thread.title,
      projectSlug: thread.projectSlug,
      status,
      conversationId: origin.startsWith("conv_") ? origin : null,
    };
    if (event.type === "needs_input") {
      const requests = await deps.t3.listQuestions(threadId);
      const text = requests
        .map((r) => {
          const qs = Array.isArray(r.questions) ? r.questions.map(describeQuestion).join("\n") : "";
          return qs ? `request_id \`${r.requestId}\`\n${qs}` : `request_id \`${r.requestId}\``;
        })
        .join("\n\n");
      await deps.notify({ ...base, text: text || "It is waiting for a permission: answer it in T3." });
      return;
    }

    const answer = [...thread.messages].reverse().find((m) => m.from === "agent")?.text ?? "";
    // A failure here is retried by the watcher; past this point the update has been shown
    const topicId = await deps.notify({ ...base, text: answer });
    const request = proposal && parseOrigin(safeJsonParse<{ origin?: unknown }>(proposal.payloadJson, {}).origin);
    if (!request || !answer || !["completed", "failed"].includes(status)) return;
    try {
      const reply = await deps.triageService.draftOriginReply(request, answer, status === "failed", {
        projectId: proposal.projectId, proposalId: proposal.id, sessionId: threadId,
      });
      if (reply) await deps.suggestReply(request, reply, topicId);
    } catch (err) {
      deps.logger.warn({ err, threadId }, "Could not suggest the chat reply from T3's result");
    }
  };
}

function describeQuestion(question: Record<string, unknown>): string {
  const text = question.question ?? question.prompt ?? question.header ?? question.id ?? "Question";
  const options = Array.isArray(question.options)
    ? question.options.map((o) => `- ${typeof o === "object" && o ? String((o as { label?: unknown }).label ?? JSON.stringify(o)) : String(o)}`)
    : [];
  return [`**${String(text)}**`, ...options].join("\n");
}
