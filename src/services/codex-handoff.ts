import type { CodexSessionRow, PendingActionRow } from "../db/schema.js";
import type { AiProvider } from "../providers/ai-provider.js";
import type { ApprovalService, CodexReplyLink } from "./approval.service.js";
import type { CodexExecutionResult } from "./codex.service.js";
import type { ConversationService } from "./conversation.service.js";
import { platformLabel, platformOfSource } from "./link.service.js";
import type { MessageHumanizerService } from "./style/message-humanizer.service.js";

/**
 * Codex work that answers a message in a project chat ("puoi provare le verifiche?",
 * "perché il login va in crash?"). Kept on the proposal and on the Codex session, so Toro
 * can suggest the reply when Edoardo starts Codex and again when Codex is done.
 */
export interface CodexOrigin {
  conversationId: string;
  /** messages.id of the request */
  messageId: string;
  requester: string | null;
  request: string;
  /** What Edoardo can answer right away when he starts Codex (may be empty) */
  ackReply: string;
}

/** Sent to Edoardo when a Codex run he approved ends. */
export interface CodexCompletion {
  kind: "finished" | "failed";
  projectSlug: string;
  sessionId: string | null;
  title: string | null;
  result: CodexExecutionResult | null;
  error: string | null;
  origin: CodexOrigin | null;
  /** Suggested answer to the person who asked, waiting for Send / Edit / Skip */
  replyAction: PendingActionRow | null;
}

export function parseOrigin(value: unknown): CodexOrigin | null {
  const raw = typeof value === "string" ? safeParse(value) : value;
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.conversationId !== "string" || typeof o.messageId !== "string") return null;
  return {
    conversationId: o.conversationId,
    messageId: o.messageId,
    requester: typeof o.requester === "string" ? o.requester : null,
    request: typeof o.request === "string" ? o.request : "",
    ackReply: typeof o.ackReply === "string" ? o.ackReply : "",
  };
}

export function sessionOrigin(session: Pick<CodexSessionRow, "originJson"> | null): CodexOrigin | null {
  return session?.originJson ? parseOrigin(session.originJson) : null;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * A send_telegram_message / send_whatsapp_message proposal that answers the request in its
 * own chat (on Telegram as a reply to that message). Null for chats Toro cannot write to.
 */
export function proposeChatReply(
  deps: { approvalService: ApprovalService; conversationService: ConversationService },
  input: {
    origin: CodexOrigin;
    text: string;
    originalText?: string;
    humanized?: boolean;
    register?: string;
    projectId?: string | null;
    mobileAlert?: boolean;
    replyLink?: Omit<CodexReplyLink, "messageId">;
  }
): PendingActionRow | null {
  const text = input.text.trim();
  if (!text) return null;
  const conversation = deps.conversationService.getConversationById(input.origin.conversationId);
  if (!conversation || deps.conversationService.isExcluded(conversation.source, conversation.externalId)) return null;
  const platform = platformOfSource(conversation.source);
  if (!platform) return null;

  const request = deps.conversationService.getMessage(input.origin.messageId);
  if (request && request.conversationId !== conversation.id) return null;
  const styleMeta =
    input.originalText !== undefined
      ? {
          originalText: input.originalText,
          humanized: Boolean(input.humanized),
          ...(input.register ? { register: input.register } : {}),
        }
      : {};
  const payload =
    platform === "telegram"
      ? {
          externalChatId: conversation.externalId,
          text,
          ...styleMeta,
          ...(request?.externalMsgId ? { replyToMsgId: request.externalMsgId } : {}),
        }
      : { jid: conversation.externalId, text, ...styleMeta };

  return deps.approvalService.createPendingAction({
    actionType: platform === "telegram" ? "send_telegram_message" : "send_whatsapp_message",
    sourceConversationId: conversation.id,
    projectId: input.projectId,
    replyLink: input.replyLink && { ...input.replyLink, messageId: request?.id ?? null },
    payload: input.mobileAlert ? { ...payload, sourceMessageId: request?.id } : payload,
    previewText: `Reply to ${input.origin.requester ?? "them"} in "${conversation.title}" (${platformLabel(platform)}):\n${text}`,
    requestedBy: "triage",
    ttlMinutes: 24 * 60,
  });
}

/** The reply text of a send_* proposal (to show it, or to prefill an edit). */
export function replyTextOf(action: PendingActionRow): string {
  const payload = safeParse(action.payloadJson) as { text?: unknown } | null;
  return typeof payload?.text === "string" ? payload.text : "";
}

const REPLY_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["reply"],
  properties: { reply: { type: "string" } },
};

/** Drafts what Edoardo answers in the chat, from what Codex found or did. */
export async function draftReplyFromCodex(
  aiProvider: AiProvider,
  input: {
    origin: CodexOrigin;
    chatTitle: string;
    codexResponse: string;
    failed: boolean;
    platform?: "telegram" | "whatsapp";
    messageHumanizer?: MessageHumanizerService;
  }
): Promise<string> {
  const out = await aiProvider.completeStructured<{ reply: string }>({
    systemPrompt: [
      "Write the message Edoardo will send in a chat to answer a colleague's request, based on the report of Codex (his coding agent) who did the work.",
      "Use the language of the request, Edoardo's informal first-person voice, and keep it short (at most ~600 characters): the answer or the outcome, plus the one detail that matters.",
      "Do not mention Codex or AI. Do not invent results that are not in the report. If the work failed or is incomplete, say so briefly and honestly.",
      "Plain text, no markdown headings.",
    ].join("\n"),
    userPrompt: [
      `Chat: "${input.chatTitle}"`,
      `Request from ${input.origin.requester ?? "a colleague"}: ${input.origin.request}`,
      "",
      input.failed ? "Codex FAILED:" : "Codex report:",
      input.codexResponse.slice(0, 6000),
    ].join("\n"),
    jsonSchema: REPLY_SCHEMA,
    schemaName: "chat_reply",
    timeoutMs: 90_000,
  });
  const raw = out.reply.trim();
  if (raw && input.messageHumanizer) {
    const styled = await input.messageHumanizer.humanize({
      text: raw,
      platform: input.platform ?? "telegram",
      conversationId: input.origin.conversationId,
      chatTitle: input.chatTitle,
    });
    return styled.text;
  }
  return raw;
}
