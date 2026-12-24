import type { ToroDatabase } from "../db/client.js";
import type { ConversationRow, PendingActionRow } from "../db/schema.js";
import { safeJsonParse } from "../utils/ids.js";
import { isUntouchedDraft, type ApprovalService } from "./approval.service.js";
import type { AttentionService, ReplyDraft } from "./attention.service.js";
import { emailOriginOfMessage } from "./chat-reply.js";
import { proposeChatReply, replyTextOf } from "./codex-handoff.js";
import type { ConversationService } from "./conversation.service.js";
import { emailAddresses } from "./email-headers.js";
import type { EmailService, SendEmailInput } from "./email.service.js";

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
  /** Nobody asked for it: it stands back when he already worked on a reply to this sender */
  automatic?: boolean;
  /** "Redraft": the untouched draft (action ID) he wants another version of */
  replace?: string;
}

/**
 * Generations of email replies in the order they started, and the last one stored per sender and account:
 * a slow one that started earlier must not take the place of a later one.
 */
const generations = new Map<string, { started: number; pending: number; lastStored: number }>();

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
 * A reply Toro wrote in the bot chat. It joins the sender's conversation when Toro knows the sender, so
 * it is the draft of the alert too and leaves when Edoardo answers himself, and it replaces the one Toro
 * wrote before. `together`: proposals of the same request, which only another version of the same reply replaces.
 */
export function proposeChatEmailReply(
  deps: Pick<AlertReplyDeps, "approvalService" | "conversationService"> & { emailService: EmailService },
  input: SendEmailInput,
  together: PendingActionRow[]
): { action: PendingActionRow; replaced: string[] } {
  const { approvalService, conversationService, emailService } = deps;
  const answered = emailService.findAnswered(input.accountSlug, input.inReplyTo!);
  const inReplyTo = answered?.messageId ?? input.inReplyTo;
  const sender = answered && emailAddresses(answered.fromAddr)[0];
  const conversation = sender && !conversationService.isExcluded("email", sender)
    ? conversationService.getConversationByExternalId("email", sender) : null;
  const message = conversation && inReplyTo ? conversationService.findMessage(conversation.id, inReplyTo) : null;
  const action = emailService.proposeSendEmail(
    { ...input, inReplyTo, autoDraft: input.text, sourceMessageId: message?.id }, "brain", conversation?.id
  );
  const others = together.filter((row) => safeJsonParse<SendEmailInput | null>(row.payloadJson, null)?.inReplyTo !== inReplyTo);
  const replaced = approvalService.supersedeEmailDrafts(action, others.map((row) => row.id)).map((row) => row.id);
  if (message && !approvalService.openAlertDraft(message.id)) approvalService.linkAlertDraft(message.id, action.id);
  return { action, replaced };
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
  const account = conversation.source === "email"
    ? emailOriginOfMessage(deps.conversationService.getMessage(messageId))?.accountSlug : undefined;
  const existing = () => {
    const row = deps.approvalService.getAlertDraft(messageId);
    if (!row || row.status === "expired" || row.status === "rejected") return;
    if (row.status === "pending" && row.id === options.replace && isUntouchedDraft(row)) return;
    if (row.status === "executed" && target.again) return;
    if (row.status !== "pending") throw new AlertReplyError(409, "Risposta già gestita. Verifica lo stato dell'invio.");
    if (text && replyTextOf(row) !== text) {
      throw new AlertReplyError(409, "C'è già una bozza per questo messaggio. Aprila per modificarla.");
    }
    return { actionId: row.id };
  };
  const requireNoOwnDraft = () => {
    if (options.automatic && account && deps.approvalService.hasOwnEmailDraft(conversation.id, account)) {
      throw new AlertReplyError(409, "Hai già una tua bozza per questo mittente.");
    }
  };
  deps.approvalService.expireStaleActions();
  const previous = existing();
  if (previous) return previous;
  requireNoOwnDraft();
  // Only overlapping generations need to remember which draft won.
  const sender = account && !text ? `${conversation.id}:${account}` : null;
  const generation = sender ? generations.get(sender) ?? { started: 0, pending: 0, lastStored: 0 } : null;
  const order = generation ? ++generation.started : 0;
  if (sender && generation) {
    generation.pending++;
    generations.set(sender, generation);
  }
  try {
    let stored = false;
    const draft = text ? null : await target.write();
    const reply = text ?? draft?.reply;
    if (!reply) throw new AlertReplyError(409, "Nessuna bozza disponibile.");
    const result = deps.database.sqlite.transaction(() => {
      target.recheck?.();
      const concurrent = existing();
      if (concurrent) return concurrent;
      requireNoOwnDraft();
      if (draft && generation && generation.lastStored > order) {
        throw new AlertReplyError(409, "Nel frattempo è arrivata una bozza più recente per questo mittente.");
      }
      const message = deps.conversationService.getMessage(messageId);
      if (!message) throw new AlertReplyError(410, "Il messaggio originale non è più disponibile.");
      const projects = deps.conversationService.getLinkedProjectsForConversation(conversation.id);
      const action = proposeChatReply(deps, {
        text: reply,
        mobileAlert: true,
        generated: Boolean(draft),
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
      if (draft && account) {
        deps.approvalService.supersedeEmailDrafts(action);
        stored = true;
      }
      return { actionId: action.id };
    }).immediate();
    if (stored && generation) generation.lastStored = order;
    return result;
  } finally {
    if (sender && generation && --generation.pending === 0) generations.delete(sender);
  }
}
