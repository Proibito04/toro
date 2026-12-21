import type { Logger } from "../utils/logger.js";
import type { ApprovalService } from "./approval.service.js";
import type { AttentionService } from "./attention.service.js";

/**
 * Once Edoardo has answered a chat himself (from his phone, a reaction, or by closing its
 * alert), Toro stops offering the replies it drafted for that chat earlier, everywhere:
 * Telegram, the ⚙️ Jobs dashboard and the Android app all read the same queue.
 */
export function dismissDraftsWhenHandled(
  attention: AttentionService,
  approvals: ApprovalService,
  logger: Logger
): () => void {
  return attention.onChatHandled((event) => {
    const dismissed = approvals.dismissChatDrafts(
      { source: event.conversation.source, externalId: event.conversation.externalId },
      {
        at: event.at,
        reason: event.how === "dismissed" ? "alert_dismissed" : "answered_in_chat",
        ownText: event.text,
      }
    );
    if (dismissed.length === 0) return;
    const what = event.how === "dismissed" ? "closed its alert" : event.how === "reacted" ? "reacted" : "replied";
    logger.info(
      `[drafts] dismissed ${dismissed.length} reply draft(s) for "${event.conversation.title}": you ${what}`
    );
  });
}
