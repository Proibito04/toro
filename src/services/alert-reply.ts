import type { ToroDatabase } from "../db/client.js";
import type { ApprovalService } from "./approval.service.js";
import type { AttentionService } from "./attention.service.js";
import { proposeChatReply, replyTextOf } from "./codex-handoff.js";
import type { ConversationService } from "./conversation.service.js";

export interface AlertReplyDeps {
  database: ToroDatabase;
  attentionService: AttentionService;
  approvalService: ApprovalService;
  conversationService: ConversationService;
}

/** `statusCode` is what the mobile API answers with. */
export class AlertReplyError extends Error {
  constructor(readonly statusCode: 409 | 410, message: string) {
    super(message);
  }
}

/** The open alert, unless it was handled or a newer message arrived since `messageId`. */
export function requireOpenAlert(deps: Pick<AlertReplyDeps, "attentionService">, id: string, messageId?: string | null) {
  const entry = deps.attentionService.getBoardEntry(id);
  if (!entry || entry.item.status !== "open") throw new AlertReplyError(410, "Avviso già gestito.");
  if (messageId !== undefined && messageId !== entry.item.messageId) {
    throw new AlertReplyError(409, "È arrivato un nuovo messaggio. Riapri l'avviso.");
  }
  return entry;
}

/**
 * The one reply waiting for approval for an alert: `text` when Edoardo wrote it, otherwise drafted by
 * the AI. Android, Telegram and the email listener share it, so a message never gets two drafts.
 */
export async function proposeAlertReply(
  deps: AlertReplyDeps, itemId: string, options: { text?: string; automatic?: boolean } = {}
): Promise<{ actionId: string }> {
  const { text } = options;
  const entry = requireOpenAlert(deps, itemId);
  const { conversation, item } = entry;
  const messageId = item.messageId ?? entry.messages.at(-1)?.id;
  if (!messageId) throw new AlertReplyError(410, "Il messaggio originale non è più disponibile.");
  const existing = () => {
    const row = deps.approvalService.getAlertDraft(messageId);
    if (!row || row.status === "expired" || row.status === "rejected") return;
    if (row.status !== "pending") throw new AlertReplyError(409, "Risposta già gestita. Verifica lo stato dell'invio.");
    if (text && replyTextOf(row) !== text) {
      throw new AlertReplyError(409, "C'è già una bozza per questo messaggio. Aprila per modificarla.");
    }
    return { actionId: row.id };
  };
  deps.approvalService.expireStaleActions();
  const previous = existing();
  if (previous) return previous;
  const draft = text ? null : await deps.attentionService.draftReply(item.id);
  const reply = text ?? draft?.reply;
  if (!reply) throw new AlertReplyError(409, "Nessuna bozza disponibile.");
  // A new message, dismissal, or a concurrent draft may arrive during the AI call.
  return deps.database.sqlite.transaction(() => {
    requireOpenAlert(deps, item.id, item.messageId);
    const concurrent = existing();
    if (concurrent) return concurrent;
    const message = deps.conversationService.getMessage(messageId);
    if (!message) throw new AlertReplyError(410, "Il messaggio originale non è più disponibile.");
    const projects = deps.conversationService.getLinkedProjectsForConversation(conversation.id);
    const action = proposeChatReply(deps, {
      text: reply,
      mobileAlert: true,
      automatic: options.automatic,
      originalText: draft?.originalReply,
      humanized: draft?.humanized,
      register: draft?.register,
      origin: {
        conversationId: conversation.id, messageId, requester: entry.senderName,
        request: message.content, ackReply: "",
      },
      projectId: projects.length === 1 ? projects[0].project.id : undefined,
    });
    if (!action) throw new AlertReplyError(409, "La chat non accetta risposte.");
    deps.approvalService.linkAlertDraft(messageId, action.id);
    return { actionId: action.id };
  }).immediate();
}
