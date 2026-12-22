import type { ConversationRow, EmailCacheRow, MessageRow } from "../db/schema.js";
import { safeJsonParse } from "../utils/ids.js";
import type { PendingActionType } from "./approval.service.js";
import { EMAIL_DRAFT_TTL_MINUTES, emailPreview } from "./email.service.js";
import { acceptsReplies, emailAddresses, replySubject, type EmailHeaders } from "./email-headers.js";
import { platformLabel, platformOfSource } from "./link.service.js";

/** Where the reply to an email goes. Kept with the stored message, so nobody can change it later. */
export interface EmailOrigin {
  emailId: string;
  accountSlug: string;
  accountAddress: string;
  to: string;
  subject: string;
  messageId: string | null;
  references: string | null;
  /** False for no-reply senders and automatic notices */
  canReply: boolean;
}

export function emailOriginOf(
  mail: Pick<EmailCacheRow, "id" | "fromAddr" | "replyTo" | "subject" | "messageId" | "threadRefs">,
  account: { slug: string; emailAddress: string },
  headers: EmailHeaders = {}
): EmailOrigin | null {
  // Bare addresses: a display name with a comma would turn into a second recipient
  const replyTo = emailAddresses(mail.replyTo);
  const to = (replyTo.length > 0 ? replyTo : emailAddresses(mail.fromAddr)).slice(0, 5).join(", ");
  if (!to) return null;
  return {
    emailId: mail.id,
    accountSlug: account.slug,
    accountAddress: account.emailAddress,
    to,
    subject: mail.subject,
    messageId: mail.messageId,
    references: mail.threadRefs,
    canReply: acceptsReplies({ fromAddr: mail.fromAddr, headers: { ...headers, replyTo: mail.replyTo ?? undefined } }),
  };
}

export function emailOriginOfMessage(message: Pick<MessageRow, "metadataJson"> | null | undefined): EmailOrigin | null {
  return safeJsonParse<{ email?: EmailOrigin }>(message?.metadataJson, {}).email ?? null;
}

export interface DraftStyle {
  originalText?: string;
  humanized?: boolean;
  register?: string;
}

export interface ReplyAction {
  actionType: PendingActionType;
  payload: Record<string, unknown>;
  previewText: string;
  ttlMinutes: number;
}

function styleMeta(style?: DraftStyle) {
  if (style?.originalText === undefined) return {};
  return {
    originalText: style.originalText,
    humanized: Boolean(style.humanized),
    ...(style.register ? { register: style.register } : {}),
  };
}

export function emailReplyAction(origin: EmailOrigin, text: string, style?: DraftStyle): ReplyAction {
  const mail = { to: origin.to, subject: replySubject(origin.subject), text };
  return {
    actionType: "send_email",
    payload: {
      accountSlug: origin.accountSlug,
      ...mail,
      ...(origin.messageId ? { inReplyTo: origin.messageId } : {}),
      ...(origin.references ? { references: origin.references } : {}),
      ...styleMeta(style),
    },
    previewText: emailPreview({ slug: origin.accountSlug, emailAddress: origin.accountAddress }, mail),
    ttlMinutes: EMAIL_DRAFT_TTL_MINUTES,
  };
}

/**
 * The proposal that answers `message` in its own conversation. The recipient always comes from
 * what Toro stored, never from the caller. Null for conversations Toro cannot write to.
 */
export function chatReplyAction(
  conversation: ConversationRow,
  message: MessageRow | null,
  text: string,
  options: { requester?: string | null; style?: DraftStyle } = {}
): ReplyAction | null {
  if (conversation.source === "email") {
    const origin = emailOriginOfMessage(message);
    return origin && emailReplyAction(origin, text, options.style);
  }
  const platform = platformOfSource(conversation.source);
  if (!platform) return null;
  return {
    actionType: platform === "telegram" ? "send_telegram_message" : "send_whatsapp_message",
    payload: {
      ...(platform === "telegram" ? { externalChatId: conversation.externalId } : { jid: conversation.externalId }),
      text,
      ...styleMeta(options.style),
      ...(platform === "telegram" && message?.externalMsgId ? { replyToMsgId: message.externalMsgId } : {}),
    },
    previewText: `Reply to ${options.requester ?? "them"} in "${conversation.title}" (${platformLabel(platform)}):\n${text}`,
    ttlMinutes: 24 * 60,
  };
}
