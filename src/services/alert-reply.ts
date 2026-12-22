import type { ToroDatabase } from "../db/client.js";
import type { ConversationRow } from "../db/schema.js";
import type { ApprovalService } from "./approval.service.js";
import type { AttentionService, ReplyDraft } from "./attention.service.js";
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

export interface ReplyOptions {
  /** What Edoardo wrote; omitted = drafted by the AI */
  text?: string;
  automatic?: boolean;
}

/** The one reply waiting for approval for an alert. Android, Telegram and the email listener share it. */
export async function proposeAlertReply(
  deps: AlertReplyDeps, itemId: string, options: ReplyOptions = {}
): Promise<{ actionId: string }> {
  const { conversation, item, messages, senderName } = requireOpenAlert(deps, itemId);
  const messageId = item.messageId ?? messages.at(-1)?.id;
  if (!messageId) throw new AlertReplyError(410, "Il messaggio originale non è più disponibile.");
  return proposeReply(deps, {
    conversation, messageId, requester: senderName,
    write: () => deps.attentionService.draftReply(item.id),
    // A new message, dismissal, or a concurrent draft may arrive during the AI call.
    recheck: () => void requireOpenAlert(deps, item.id, item.messageId),
  }, options);
}

/**
 * The one reply waiting for approval for a stored message, so it never gets two drafts, wherever he
 * asks for it. `again` allows a new one after an earlier reply was sent.
 */
export async function proposeReply(
  deps: AlertReplyDeps,
  target: {
    conversation: ConversationRow;
    messageId: string;
    requester: string | null;
    write: () => Promise<ReplyDraft | null>;
    recheck?: () => void;
    again?: boolean;
  },
  options: ReplyOptions = {}
): Promise<{ actionId: string }> {
  const { text } = options;
  const { conversation, messageId } = target;
  const existing = () => {
    const row = deps.approvalService.getAlertDraft(messageId);
    if (!row || row.status === "expired" || row.status === "rejected") return;
    if (row.status === "executed" && target.again) return;
    if (row.status !== "pending") throw new AlertReplyError(409, "Risposta già gestita. Verifica lo stato dell'invio.");
    if (text && replyTextOf(row) !== text) {
      throw new AlertReplyError(409, "C'è già una bozza per questo messaggio. Aprila per modificarla.");
    }
    return { actionId: row.id };
  };
  deps.approvalService.expireStaleActions();
  const previous = existing();
  if (previous) return previous;
  const draft = text ? null : await target.write();
  const reply = text ?? draft?.reply;
  if (!reply) throw new AlertReplyError(409, "Nessuna bozza disponibile.");
  return deps.database.sqlite.transaction(() => {
    target.recheck?.();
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
        conversationId: conversation.id, messageId, requester: target.requester,
        request: message.content, ackReply: "",
      },
      projectId: projects.length === 1 ? projects[0].project.id : undefined,
    });
    if (!action) throw new AlertReplyError(409, "La chat non accetta risposte.");
    deps.approvalService.linkAlertDraft(messageId, action.id);
    return { actionId: action.id };
  }).immediate();
}
