import type { PendingActionRow } from "../db/schema.js";
import { clip } from "../utils/text.js";
import type { ConversationService } from "./conversation.service.js";
import type { MessageHumanizerService } from "./style/message-humanizer.service.js";
import type { StylePlatform, StyleRegister } from "./style/types.js";

type DraftServices = {
  conversationService: ConversationService;
  messageHumanizer?: MessageHumanizerService;
};

export function outgoingChannel(actionType: string): StylePlatform | undefined {
  switch (actionType) {
    case "send_email": return "email";
    case "send_whatsapp_message": return "whatsapp";
    case "send_telegram_message": return "telegram";
  }
}

/** Preserve destination and every attachment line in the preview when changing only the body. */
export function outgoingPreview(action: PendingActionRow, payload: Record<string, unknown>, text: string) {
  const lines = action.previewText.split("\n");
  if (action.actionType === "send_email") {
    const body = lines.indexOf("Body:");
    const headers = body >= 0 ? lines.slice(0, body + 1)
      : [`Send email to ${String(payload.to ?? "")}`, `Subject: ${String(payload.subject ?? "")}`, "Body:"];
    return [...headers, clip(text, 600, { append: "ellipsis" })].join("\n");
  }
  return `${lines[0]}\n"${text}"`;
}

/** Another version of a text Toro wrote is still Toro's: a newer draft may replace it too. */
export function stillGenerated(payload: Record<string, unknown>, text: string) {
  return typeof payload.autoDraft === "string" && payload.autoDraft === payload.text ? { autoDraft: text } : {};
}

export async function restyleDraft(
  deps: DraftServices, action: PendingActionRow, payload: Record<string, unknown>, variation = true
) {
  const platform = outgoingChannel(action.actionType);
  if (!platform || !deps.messageHumanizer) throw new Error("Personalizzazione non disponibile.");
  const chat = action.sourceConversationId ? deps.conversationService.getConversationById(action.sourceConversationId) : null;
  const current = String(payload.text ?? "");
  const originalText = String(payload.originalText ?? current);
  const result = await deps.messageHumanizer.humanize({
    text: originalText,
    platform,
    conversationId: chat?.id ?? action.sourceConversationId,
    externalChatId: typeof payload.externalChatId === "string" ? payload.externalChatId
      : typeof payload.jid === "string" ? payload.jid : null,
    chatTitle: chat?.title,
    chatType: chat?.chatType,
    recipient: typeof payload.to === "string" ? payload.to : null,
    subject: typeof payload.subject === "string" ? payload.subject : null,
    variationHint: variation
      ? `Provide a fresh natural variation in Edoardo's voice, phrased differently from: "${current.slice(0, 200)}"`
      : undefined,
  });
  return {
    ...payload, text: result.text, originalText, styledText: result.text, humanized: result.changed,
    register: result.register, showingOriginal: false, ...stillGenerated(payload, result.text),
  };
}

export function recordDraftEdit(
  deps: DraftServices, action: PendingActionRow, payload: Record<string, unknown>, finalText: string
) {
  const platform = outgoingChannel(action.actionType);
  const previous = String(payload.text ?? "");
  if (!platform || !deps.messageHumanizer || !previous.trim() || previous.trim() === finalText.trim()) return;
  const chat = action.sourceConversationId ? deps.conversationService.getConversationById(action.sourceConversationId) : null;
  deps.messageHumanizer.recordEdit({
    platform,
    register: typeof payload.register === "string" ? payload.register as StyleRegister : undefined,
    conversationId: chat?.id ?? action.sourceConversationId,
    chatTitle: chat?.title ?? String(payload.to ?? ""),
    contextSummary: typeof payload.subject === "string" ? `Subject: ${payload.subject}` : "",
    rawDraft: String(payload.originalText ?? previous),
    humanizedDraft: previous,
    finalText,
  });
}
