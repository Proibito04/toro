import type { InlineKeyboard } from "grammy";

/** Operations shared by the pinned Reminders and Alerts boards. Each board owns a separate pin. */
export interface BoardPort {
  ownerChatId(): string | null;
  sendHtml(chatId: number | string, html: string, keyboard?: InlineKeyboard, threadId?: number): Promise<number | null>;
  editHtml(chatId: number | string, messageId: number, html: string, keyboard?: InlineKeyboard): Promise<boolean>;
  deleteMessage(chatId: number | string, messageId: number): Promise<void>;
  pin(chatId: number | string, messageId: number, previousId?: number): Promise<boolean>;
  getPinnedBoardId(chatId: number | string): number | null;
  setPinnedBoardId(chatId: number | string, messageId: number): void;
  /** Opens Telegram's reply box with a prompt; returns the prompt's message id */
  askText(chatId: number | string, threadId: number | undefined, prompt: string, placeholder: string): Promise<number | null>;
}
