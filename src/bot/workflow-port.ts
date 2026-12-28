import type { Context, InlineKeyboard } from "grammy";
import { PLAIN_MAX_LEN, richHtmlToPlainText } from "./rich.js";

/** What the workflow screens share: where they go, what they show and what the bot lends them. */

export interface Place {
  chatId: number | string;
  threadId?: number;
}

export interface WorkflowView {
  html: string;
  keyboard?: InlineKeyboard;
  /** The same thing in the web app: a button, or the printed address where Telegram refuses the button */
  link?: { text: string; url: string };
}

/** The bot has already checked that the owner is asking. */
export interface WorkflowPort {
  send(to: Place, view: WorkflowView): Promise<number | null>;
  edit(to: Place, messageId: number, view: WorkflowView): Promise<boolean>;
  removeButtons(to: Place, messageId: number): Promise<void>;
  /** Exactly this text, without formatting */
  sendText(to: Place, text: string): Promise<void>;
  /** Exactly these bytes */
  sendFile(to: Place, file: { filename: string; content: Buffer }, caption?: string): Promise<void>;
  /** The next text in this chat is for a workflow: other questions waiting for one are dropped */
  claimText(to: Place): void;
  /** claimText, with Telegram's reply box already open */
  askText(to: Place, prompt: string, placeholder: string): Promise<void>;
  /** The owner's private chat with Toro. `deliver` may run twice if its topic was deleted. */
  toOwner<T>(deliver: (to: Place) => Promise<T>): Promise<T>;
  /** Until untracked, the message is taken down when the proposal is decided anywhere else */
  trackCard(to: Place, messageId: number, actionId: string): void;
  untrackCard(to: Place, messageId: number): void;
}

export function placeKey({ chatId, threadId }: Place): string {
  return `${chatId}:${threadId ?? ""}`;
}

export interface Tap {
  to: Place;
  messageId: number;
  act: string;
  args: string[];
  /** Telegram shows only the first one */
  toast(text?: string, alert?: boolean): Promise<void>;
}

export function readTap(ctx: Context, threadId?: number): Tap | null {
  const chatId = ctx.chat?.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  const [, act = "", ...args] = (ctx.callbackQuery?.data ?? "").split(":");
  if (chatId === undefined || messageId === undefined) return null;
  return {
    to: { chatId, threadId }, messageId, act, args,
    toast: async (text, alert = false) => {
      await ctx.answerCallbackQuery(text ? { text: text.slice(0, 180), show_alert: alert } : undefined).catch(() => undefined);
    },
  };
}

/** Redraws a message, or sends the view again when it can no longer be edited. */
export async function showAt(
  port: WorkflowPort, to: Place, messageId: number | null, view: WorkflowView
): Promise<number | null> {
  if (messageId !== null && (await port.edit(to, messageId, view))) return messageId;
  return port.send(to, view);
}

/** Room for the address that `link` prints when it cannot be a button */
const PLAIN_BUDGET = PLAIN_MAX_LEN - 200;

export function fitsPlain(html: string): boolean {
  return richHtmlToPlainText(html).length <= PLAIN_BUDGET;
}

/** The fullest version that would still go out as an ordinary message. */
export function fullestThatFits(sizes: number[], render: (size: number) => string): string {
  let html = "";
  for (const size of sizes) {
    html = render(size);
    if (fitsPlain(html)) break;
  }
  return html;
}

/** Keep lines and words together where possible. Joining the pieces restores the original text. */
export function pieces(text: string, size: number): string[] {
  const result: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const line = rest.lastIndexOf("\n", size - 1) + 1;
    const word = rest.lastIndexOf(" ", size - 1) + 1;
    // Never between the two halves of an emoji
    const at = line || word || (/[\uD800-\uDBFF]/.test(rest[size - 1]!) ? size - 1 : size);
    result.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return [...result, rest];
}

/** Puts blocks into as few messages as possible. A block longer than a message must be cut before. */
export function paginate(blocks: string[]): string[] {
  const pages: string[] = [];
  for (const block of blocks.filter(Boolean)) {
    const joined = pages.length ? `${pages.at(-1)}\n${block}` : block;
    if (pages.length && fitsPlain(joined)) pages[pages.length - 1] = joined;
    else pages.push(block);
  }
  return pages;
}
