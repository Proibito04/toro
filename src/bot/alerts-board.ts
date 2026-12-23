import { InlineKeyboard, type Context } from "grammy";
import type { ToroDatabase } from "../db/client.js";
import { proposeAlertReply } from "../services/alert-reply.js";
import { actionVersion, isUntouchedDraft, type ApprovalService } from "../services/approval.service.js";
import type {
  AttentionBoardEntry,
  AttentionChangeEvent,
  AttentionDigestNotification,
  AttentionNotification,
  AttentionService,
} from "../services/attention.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import { chatReplyAction, emailOriginOfMessage } from "../services/chat-reply.js";
import { replyTextOf } from "../services/codex-handoff.js";
import { outgoingChannel } from "../services/outgoing-draft.js";
import { reminderSourceOfConversation, type ReminderService } from "../services/reminder.service.js";
import { ChatgptRequestError, type ChatgptRequestService } from "../services/chatgpt-request.service.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import type { Logger } from "../utils/logger.js";
import {
  renderAlertDetail,
  renderAlertDrafting,
  renderAlertReplyPreview,
  renderAlertsBoard,
  renderAskChatgpt,
  renderDigestPing,
  renderMutedView,
  renderSnoozedView,
  renderUrgentPingCard,
} from "./alerts-board.view.js";

/**
 * The 🔔 Alerts interactive experience in Telegram:
 * - one pinned live board showing only currently waiting chats (auto-clears when you reply);
 * - instant push pings ONLY for urgent items (VIPs & @mentions), auto-deleted once handled;
 * - one calm scheduled digest ping when items are waiting (replaces previous digest, auto-deleted when empty);
 * - in-place detail view, AI Draft (✍️), Manual Reply (💬), Snooze (⏰), Move to TODO (📌), Done (✅), Mute (🔕).
 */

export interface AlertsBoardPort {
  ownerChatId(): string | null;
  /** Sends rich HTML into the 🔔 Alerts topic (creating it if needed) */
  sendToAlerts(html: string, keyboard?: InlineKeyboard): Promise<{ messageId: number | null; threadId?: number }>;
  sendHtml(chatId: number | string, html: string, keyboard?: InlineKeyboard, threadId?: number): Promise<number | null>;
  editHtml(chatId: number | string, messageId: number, html: string, keyboard?: InlineKeyboard): Promise<boolean>;
  deleteMessage(chatId: number | string, messageId: number): Promise<void>;
  pin(chatId: number | string, messageId: number, previousId?: number): Promise<boolean>;
  getPinnedBoardId(chatId: number | string): number | null;
  setPinnedBoardId(chatId: number | string, messageId: number): void;
  getDigestMessageId(chatId: number | string): number | null;
  setDigestMessageId(chatId: number | string, messageId: number | null): void;
  /** Opens Telegram's reply box with a prompt; returns the prompt's message id */
  askText(chatId: number | string, threadId: number | undefined, prompt: string, placeholder: string): Promise<number | null>;
}

interface ReplyPreview {
  mode: "reply";
  itemId: string;
  sourceMessageId: string | null;
  draftText: string;
  draftSource: "ai" | "manual";
  aiOriginalDraft?: string;
  /** The stored draft this preview shows: once that is replaced, changed or settled, the preview goes */
  actionId?: string;
  error?: string;
}

type BoardState =
  | { type: "board"; mode: "list" | "snoozed" | "muted" }
  | { type: "board"; mode: "item" | "drafting"; itemId: string }
  | ({ type: "board" } & ReplyPreview)
  | { type: "ping"; mode: "compact" | "item" | "drafting"; itemId: string }
  | ({ type: "ping" } & ReplyPreview);

interface PendingReplyInput {
  itemId: string;
  sourceMessageId: string | null;
  draftSource: "ai" | "manual";
  aiOriginalDraft?: string;
  target: { chatId: number | string; messageId: number };
  promptMessageId: number | null;
  expiresAt: number;
}

const MAX_STATES = 300;
const INPUT_TTL_MS = 15 * 60_000;

function clipTitle(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export class AlertsBoardController {
  private readonly states = new Map<string, BoardState>();
  private readonly inputs = new Map<string, PendingReplyInput>();
  private syncTimer: NodeJS.Timeout | null = null;
  private syncDueAt = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private unsubAttention: (() => void) | null = null;
  private unsubApprovals: (() => void) | null = null;
  private previewTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: {
      database: ToroDatabase;
      attentionService: AttentionService;
      conversationService: ConversationService;
      reminderService: ReminderService;
      approvalService: ApprovalService;
      messageHumanizer?: MessageHumanizerService;
      /** Absent = no "Ask ChatGPT" button */
      chatgptRequests?: ChatgptRequestService;
      logger: Logger;
      port: AlertsBoardPort;
      now?: () => Date;
    }
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  start(): void {
    this.unsubAttention?.();
    this.unsubAttention = this.deps.attentionService.onChange((event) => {
      void this.handleAttentionChange(event);
    });
    this.unsubApprovals?.();
    this.unsubApprovals = this.deps.approvalService.onChange(() => this.schedulePreviewCheck());
    // Refresh waiting ages & sections cleanly every 10 minutes
    this.tickTimer = setInterval(() => this.scheduleSync(0), 10 * 60_000);
    this.tickTimer.unref?.();
    this.scheduleSync(2500);
  }

  stop(): void {
    this.unsubAttention?.();
    this.unsubAttention = null;
    this.unsubApprovals?.();
    this.unsubApprovals = null;
    if (this.previewTimer) {
      clearTimeout(this.previewTimer);
      this.previewTimer = null;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
  }

  // ------------------------------------------------------------------ state

  private key(chatId: number | string, messageId: number): string {
    return `${chatId}:${messageId}`;
  }

  private setState(chatId: number | string, messageId: number, state: BoardState): void {
    const k = this.key(chatId, messageId);
    this.states.delete(k);
    this.states.set(k, state);
    if (this.states.size > MAX_STATES) {
      const oldest = this.states.keys().next().value;
      if (oldest) this.states.delete(oldest);
    }
  }

  private stateOf(chatId: number | string, messageId: number, itemIdHint?: string): BoardState {
    const known = this.states.get(this.key(chatId, messageId));
    if (known) return known;
    if (this.deps.port.getPinnedBoardId(chatId) === messageId) {
      return { type: "board", mode: "list" };
    }
    if (itemIdHint) {
      return { type: "ping", mode: "compact", itemId: itemIdHint };
    }
    return { type: "board", mode: "list" };
  }

  private inputKey(chatId: number | string, threadId?: number): string {
    return threadId !== undefined ? `${chatId}:t:${threadId}` : String(chatId);
  }

  cancelInput(chatId: number | string, threadId?: number): void {
    const k = this.inputKey(chatId, threadId);
    const existing = this.inputs.get(k);
    this.inputs.delete(k);
    if (existing?.promptMessageId) {
      void this.deps.port.deleteMessage(chatId, existing.promptMessageId);
    }
  }

  // ------------------------------------------------------------------ live sync & notifications

  private async handleAttentionChange(event: AttentionChangeEvent): Promise<void> {
    const chatId = this.deps.port.ownerChatId();
    if (chatId && event.pingMessageIds && event.pingMessageIds.length > 0) {
      for (const msgId of event.pingMessageIds) {
        this.states.delete(this.key(chatId, msgId));
        await this.deps.port.deleteMessage(chatId, msgId).catch(() => undefined);
      }
    }
    this.scheduleSync(600);
  }

  private schedulePreviewCheck(): void {
    if (this.previewTimer) return;
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      void this.retireObsoletePreviews().catch((err) => this.deps.logger.debug({ err }, "Skipping reply preview check"));
    }, 300);
    this.previewTimer.unref?.();
  }

  private isObsolete(state: BoardState): boolean {
    if (state.mode !== "reply" || !state.actionId) return false;
    const row = this.deps.approvalService.getAction(state.actionId);
    return row?.status !== "pending" || replyTextOf(row) !== state.draftText;
  }

  /** Previews of a draft that was replaced, changed or settled elsewhere go back to their alert. */
  private async retireObsoletePreviews(): Promise<void> {
    for (const [key, state] of [...this.states]) {
      // Checked again right before each edit: he may have tapped something meanwhile
      if (this.states.get(key) !== state || state.mode !== "reply" || !this.isObsolete(state)) continue;
      const at = key.lastIndexOf(":");
      await this.redraw(key.slice(0, at), Number(key.slice(at + 1)), { type: state.type, mode: "item", itemId: state.itemId });
    }
  }

  scheduleSync(delayMs = 800): void {
    const dueAt = Date.now() + delayMs;
    if (this.syncTimer) {
      if (dueAt >= this.syncDueAt) return;
      clearTimeout(this.syncTimer);
    }
    this.syncDueAt = dueAt;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.syncBoards().catch((err) => this.deps.logger.debug({ err }, "Skipping alerts board sync"));
    }, delayMs);
    this.syncTimer.unref?.();
  }

  async syncBoards(): Promise<void> {
    const chatId = this.deps.port.ownerChatId();
    if (!chatId) return;

    const { waiting } = this.deps.attentionService.listBoardEntries({ includeSnoozed: false });
    if (waiting.length === 0) {
      // Nothing waiting anymore: clean up any lingering digest ping
      const digestId = this.deps.port.getDigestMessageId(chatId);
      if (digestId) {
        await this.deps.port.deleteMessage(chatId, digestId).catch(() => undefined);
        this.deps.port.setDigestMessageId(chatId, null);
      }
    }

    const pinned = this.deps.port.getPinnedBoardId(chatId);
    if (pinned) {
      const state = this.stateOf(chatId, pinned);
      // If user was looking at an item that just closed/disappeared, drop back to list
      if (
        state.type === "board" &&
        (state.mode === "item" || state.mode === "reply" || state.mode === "drafting")
      ) {
        const entry = this.deps.attentionService.getBoardEntry(state.itemId);
        if (!entry || entry.item.status !== "open") {
          const reset: BoardState = { type: "board", mode: "list" };
          this.setState(chatId, pinned, reset);
          const { html, keyboard } = this.render(reset);
          const ok = await this.deps.port.editHtml(chatId, pinned, html, keyboard);
          if (!ok) await this.postBoard(chatId);
        }
        // Otherwise keep the user's open detail/reply view undisturbed
        return;
      }
      this.setState(chatId, pinned, state);
      const { html, keyboard } = this.render(state);
      const ok = await this.deps.port.editHtml(chatId, pinned, html, keyboard);
      if (!ok) await this.postBoard(chatId);
    } else {
      await this.postBoard(chatId);
    }
  }

  /** Posts a fresh Alerts board at the bottom of 🔔 Alerts and pins it (removing the previous pinned board). */
  async postBoard(chatId?: number | string): Promise<void> {
    const target = chatId ?? this.deps.port.ownerChatId();
    if (!target) return;
    const old = this.deps.port.getPinnedBoardId(target);
    const state: BoardState = { type: "board", mode: "list" };
    const { html, keyboard } = this.render(state);
    const sent = await this.deps.port.sendToAlerts(html, keyboard);
    if (sent.messageId === null) return;
    this.setState(target, sent.messageId, state);
    await this.deps.port.pin(target, sent.messageId, old ?? undefined);
    this.deps.port.setPinnedBoardId(target, sent.messageId);
    if (old && old !== sent.messageId) {
      this.states.delete(this.key(target, old));
      await this.deps.port.deleteMessage(target, old).catch(() => undefined);
    }
  }

  /** Sends a live (unpinned) board in another topic, e.g. `/alerts` in Generale. */
  async sendBoardHere(chatId: number | string, threadId?: number): Promise<void> {
    const state: BoardState = { type: "board", mode: "list" };
    const { html, keyboard } = this.render(state);
    const messageId = await this.deps.port.sendHtml(chatId, html, keyboard, threadId);
    if (messageId !== null) this.setState(chatId, messageId, state);
  }

  /**
   * Handles an AttentionService notification:
   * - Urgent (VIP / @mention) outside quiet hours: sends 1 clean ping card (replacing any prior ping for that item).
   * - Normal or quiet hours: silently refreshes the pinned board with zero buzz.
   */
  async handleNotification(n: AttentionNotification): Promise<void> {
    const chatId = this.deps.port.ownerChatId();
    if (!chatId) return;
    this.scheduleSync(0);

    if (n.silent || n.priority !== "urgent") {
      return;
    }

    const entry = this.deps.attentionService.getBoardEntry(n.itemId);
    if (!entry) return;

    // Replace any previous ping card for this same item so urgent alerts never stack
    const prevPingId = entry.item.pingMessageId;
    if (prevPingId) {
      this.states.delete(this.key(chatId, prevPingId));
      await this.deps.port.deleteMessage(chatId, prevPingId).catch(() => undefined);
    }

    const { html, keyboard } = renderUrgentPingCard(entry, n);
    const sent = await this.deps.port.sendToAlerts(html, keyboard);
    if (sent.messageId !== null) {
      this.deps.attentionService.setPingMessageId(n.itemId, sent.messageId);
      this.setState(chatId, sent.messageId, { type: "ping", mode: "compact", itemId: n.itemId });
    }
  }

  /** Sends a single calm check-in digest ping (replacing any previous digest ping). */
  async sendDigest(digest: AttentionDigestNotification): Promise<void> {
    const chatId = this.deps.port.ownerChatId();
    if (!chatId || digest.entries.length === 0) return;

    const prevDigestId = this.deps.port.getDigestMessageId(chatId);
    if (prevDigestId) {
      await this.deps.port.deleteMessage(chatId, prevDigestId).catch(() => undefined);
    }

    const { html, keyboard } = renderDigestPing(digest);
    const sent = await this.deps.port.sendToAlerts(html, keyboard);
    if (sent.messageId !== null) {
      this.deps.port.setDigestMessageId(chatId, sent.messageId);
    }
    this.scheduleSync(0);
  }

  // ------------------------------------------------------------------ rendering

  private render(state: BoardState): { html: string; keyboard: InlineKeyboard } {
    if (state.type === "board") {
      if (state.mode === "snoozed") {
        const { snoozed } = this.deps.attentionService.listBoardEntries({ includeSnoozed: true });
        return renderSnoozedView(snoozed, this.now());
      }
      if (state.mode === "muted") {
        return renderMutedView(this.deps.attentionService.listMuted());
      }
      if (state.mode === "item" || state.mode === "drafting" || state.mode === "reply") {
        const entry = this.deps.attentionService.getBoardEntry(state.itemId);
        if (entry && entry.item.status === "open") {
          if (state.mode === "drafting") return renderAlertDrafting(entry);
          if (state.mode === "reply") {
            return renderAlertReplyPreview({
              entry,
              text: state.draftText,
              source: state.draftSource,
              destination: this.emailDestination(state.sourceMessageId),
              canAskChatgpt: Boolean(this.deps.chatgptRequests),
              error: state.error,
            });
          }
          return renderAlertDetail(entry, { backToBoard: true, ...this.detailOptions(entry) });
        }
        // Item was answered or dismissed: return cleanly to main list
        const { waiting, snoozed } = this.deps.attentionService.listBoardEntries({ includeSnoozed: true });
        return renderAlertsBoard({
          waiting,
          snoozedCount: snoozed.length,
          mutedCount: this.deps.attentionService.listMuted().length,
        });
      }
      const { waiting, snoozed } = this.deps.attentionService.listBoardEntries({ includeSnoozed: true });
      return renderAlertsBoard({
        waiting,
        snoozedCount: snoozed.length,
        mutedCount: this.deps.attentionService.listMuted().length,
      });
    }

    // Ping card state
    const entry = this.deps.attentionService.getBoardEntry(state.itemId);
    if (!entry || entry.item.status !== "open") {
      return { html: "<p>✅ <i>Handled</i></p>", keyboard: new InlineKeyboard() };
    }
    if (state.mode === "drafting") return renderAlertDrafting(entry);
    if (state.mode === "reply") {
      return renderAlertReplyPreview({
        entry,
        text: state.draftText,
        source: state.draftSource,
        destination: this.emailDestination(state.sourceMessageId),
        canAskChatgpt: Boolean(this.deps.chatgptRequests),
        error: state.error,
      });
    }
    if (state.mode === "item") return renderAlertDetail(entry, { backToBoard: false, ...this.detailOptions(entry) });
    return renderUrgentPingCard(entry);
  }

  private detailOptions(entry: AttentionBoardEntry) {
    return { draftReady: Boolean(this.readyDraft(entry)), canAskChatgpt: Boolean(this.deps.chatgptRequests) };
  }

  /** The reply Toro already prepared for this alert (Android, or the email listener, asked for it). */
  private readyDraft(entry: AttentionBoardEntry): { messageId: string; text: string; actionId: string } | null {
    const messageId = entry.item.messageId ?? entry.messages.at(-1)?.id;
    const row = this.deps.approvalService.openAlertDraft(messageId);
    const text = row && replyTextOf(row);
    return messageId && row && text ? { messageId, text, actionId: row.id } : null;
  }

  /**
   * A new AI reply. For an email it is stored as the one draft of the alert, in place of the previous one,
   * so the app and the other cards follow. A stored draft he changed stays as it is until he sends this one.
   */
  private async writeDraft(entry: AttentionBoardEntry) {
    const { attentionService, approvalService } = this.deps;
    const messageId = entry.item.messageId ?? entry.messages.at(-1)?.id ?? null;
    const stored = approvalService.openAlertDraft(messageId);
    if (entry.conversation.source !== "email" || (stored && !isUntouchedDraft(stored))) {
      const drafted = await attentionService.draftReply(entry.item.id);
      return drafted && { reply: drafted.reply, targetMessageId: drafted.targetMessageId, actionId: undefined };
    }
    const { actionId } = await proposeAlertReply(this.deps, entry.item.id, { replace: stored?.id });
    return { reply: replyTextOf(approvalService.getAction(actionId)!), targetMessageId: messageId, actionId };
  }

  /** Emails can ask for the answer elsewhere (Reply-To): show where it really goes. */
  private emailDestination(messageId: string | null): string | undefined {
    const origin = emailOriginOfMessage(messageId ? this.deps.conversationService.getMessage(messageId) : null);
    return origin ? `To ${origin.to} · ${origin.subject}` : undefined;
  }

  private async redraw(chatId: number | string, messageId: number, state: BoardState): Promise<void> {
    this.setState(chatId, messageId, state);
    const { html, keyboard } = this.render(state);
    await this.deps.port.editHtml(chatId, messageId, html, keyboard);
  }

  // ------------------------------------------------------------------ typed reply input

  async consumeInput(chatId: number | string, threadId: number | undefined, text: string): Promise<boolean> {
    const k = this.inputKey(chatId, threadId);
    const pending = this.inputs.get(k);
    if (!pending) return false;
    this.inputs.delete(k);
    if (pending.expiresAt < Date.now()) return false;
    if (pending.promptMessageId) {
      await this.deps.port.deleteMessage(chatId, pending.promptMessageId).catch(() => undefined);
    }

    const entry = this.deps.attentionService.getBoardEntry(pending.itemId);
    if (!entry || entry.item.status !== "open") {
      await this.deps.port.sendHtml(chatId, "<p><i>That alert was already handled.</i></p>", undefined, threadId);
      return true;
    }

    const current = this.stateOf(pending.target.chatId, pending.target.messageId, pending.itemId);
    const nextState: BoardState =
      current.type === "ping"
        ? {
            type: "ping",
            mode: "reply",
            itemId: pending.itemId,
            sourceMessageId: pending.sourceMessageId,
            draftText: text.trim(),
            draftSource: pending.draftSource,
            aiOriginalDraft: pending.aiOriginalDraft,
          }
        : {
            type: "board",
            mode: "reply",
            itemId: pending.itemId,
            sourceMessageId: pending.sourceMessageId,
            draftText: text.trim(),
            draftSource: pending.draftSource,
            aiOriginalDraft: pending.aiOriginalDraft,
          };
    await this.redraw(pending.target.chatId, pending.target.messageId, nextState);
    return true;
  }

  // ------------------------------------------------------------------ callbacks

  async handleCallback(ctx: Context, threadId: number | undefined): Promise<boolean> {
    const data = ctx.callbackQuery?.data ?? "";
    const [prefix, act, id, arg] = data.split(":");
    if (prefix !== "ab" && prefix !== "ai") return false;

    const chatId = ctx.chat?.id ?? ctx.from?.id;
    const messageId = ctx.callbackQuery?.message?.message_id;
    if (chatId === undefined || messageId === undefined) {
      await ctx.answerCallbackQuery().catch(() => undefined);
      return true;
    }
    const toast = (text?: string) =>
      ctx.answerCallbackQuery(text ? { text: text.slice(0, 180) } : undefined).catch(() => undefined);

    try {
      if (prefix === "ab") {
        if (act === "home" || act === "ref") {
          await toast(act === "ref" ? "Refreshed" : undefined);
          await this.redraw(chatId, messageId, { type: "board", mode: "list" });
          return true;
        }
        if (act === "snz") {
          await toast();
          await this.redraw(chatId, messageId, { type: "board", mode: "snoozed" });
          return true;
        }
        if (act === "mut") {
          await toast();
          await this.redraw(chatId, messageId, { type: "board", mode: "muted" });
          return true;
        }
        if (act === "um" && id) {
          const unmuted = this.deps.attentionService.unmuteChat(id);
          await toast(unmuted ? `🔊 Unmuted ${unmuted.title}` : "Already unmuted");
          const remaining = this.deps.attentionService.listMuted();
          await this.redraw(chatId, messageId, {
            type: "board",
            mode: remaining.length > 0 ? "muted" : "list",
          });
          return true;
        }
        if (act === "post") {
          await toast();
          await this.postBoard(chatId);
          // Clean up the digest ping now that the user jumped to the board
          const digestId = this.deps.port.getDigestMessageId(chatId);
          if (digestId && digestId === messageId) {
            await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
            this.deps.port.setDigestMessageId(chatId, null);
          }
          return true;
        }
        await toast();
        return true;
      }

      // prefix === "ai"
      if (!id) {
        await toast();
        return true;
      }
      const current = this.stateOf(chatId, messageId, id);
      const isPing = current.type === "ping";

      if (act === "o") {
        const entry = this.deps.attentionService.getBoardEntry(id);
        if (!entry || entry.item.status !== "open") {
          await toast("Already handled");
          if (isPing) await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
          else await this.redraw(chatId, messageId, { type: "board", mode: "list" });
          return true;
        }
        await toast();
        await this.redraw(chatId, messageId, { type: isPing ? "ping" : "board", mode: "item", itemId: id });
        return true;
      }

      if (act === "bk") {
        await toast();
        if (isPing) {
          await this.redraw(chatId, messageId, { type: "ping", mode: "compact", itemId: id });
        } else {
          await this.redraw(chatId, messageId, { type: "board", mode: "list" });
        }
        return true;
      }

      if (act === "dn") {
        const stopped = this.deps.attentionService.dismiss(id);
        await toast(stopped ? "✅ Done" : "Already handled");
        if (isPing) {
          this.states.delete(this.key(chatId, messageId));
          await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
        } else {
          await this.redraw(chatId, messageId, { type: "board", mode: "list" });
        }
        return true;
      }

      if (act === "sz") {
        const untilIso =
          arg === "tom"
            ? this.deps.attentionService.tomorrowMorningIso()
            : new Date(this.now().getTime() + (Number(arg) || 120) * 60_000).toISOString();
        const snoozed = this.deps.attentionService.snooze(id, untilIso);
        await toast(snoozed ? (arg === "tom" ? "🌅 Snoozed until tomorrow 09:00" : "⏰ Snoozed 2h") : "Already handled");
        if (isPing) {
          this.states.delete(this.key(chatId, messageId));
          await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
        } else {
          await this.redraw(chatId, messageId, { type: "board", mode: "list" });
        }
        return true;
      }

      if (act === "us") {
        const woke = this.deps.attentionService.unsnooze(id);
        await toast(woke ? "🔔 Back on the board" : "Already handled");
        const { snoozed } = this.deps.attentionService.listBoardEntries({ includeSnoozed: true });
        await this.redraw(chatId, messageId, {
          type: "board",
          mode: snoozed.length > 0 ? "snoozed" : "list",
        });
        return true;
      }

      if (act === "mt") {
        const entry = this.deps.attentionService.getBoardEntry(id);
        if (!entry) {
          await toast("Already handled");
          if (isPing) await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
          else await this.redraw(chatId, messageId, { type: "board", mode: "list" });
          return true;
        }
        this.deps.attentionService.muteChat(entry.conversation.id);
        await toast(`🔕 Alerts muted for ${entry.conversation.title}`);
        if (isPing) {
          this.states.delete(this.key(chatId, messageId));
          await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
        } else {
          await this.redraw(chatId, messageId, { type: "board", mode: "list" });
        }
        return true;
      }

      if (act === "td") {
        const entry = this.deps.attentionService.getBoardEntry(id);
        if (!entry) {
          await toast("Already handled");
          if (isPing) await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
          else await this.redraw(chatId, messageId, { type: "board", mode: "list" });
          return true;
        }
        const who = entry.senderName ?? entry.conversation.title;
        const primaryMsg = entry.item.messageId
          ? this.deps.conversationService.getMessage(entry.item.messageId)
          : null;
        const rawSummary = entry.summary || entry.messages[entry.messages.length - 1]?.content || "";
        const title = rawSummary
          ? clipTitle(`Reply to ${who}: ${rawSummary}`, 110)
          : clipTitle(`Reply to ${who}`, 110);
        const notes = entry.messages
          .slice(-3)
          .map((m) => `${m.senderName ?? who}: ${m.content}`)
          .join("\n");

        this.deps.reminderService.create({
          title,
          notes,
          sourceConversationId: entry.conversation.id,
          ...reminderSourceOfConversation(entry.conversation, primaryMsg ?? undefined),
        });
        this.deps.attentionService.dismiss(id);
        await toast("📌 Moved to ⏰ Reminders");
        if (isPing) {
          this.states.delete(this.key(chatId, messageId));
          await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
        } else {
          await this.redraw(chatId, messageId, { type: "board", mode: "list" });
        }
        return true;
      }

      if (act === "dr") {
        const entry = this.deps.attentionService.getBoardEntry(id);
        if (!entry || entry.item.status !== "open") {
          await toast("Already handled");
          if (isPing) await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
          else await this.redraw(chatId, messageId, { type: "board", mode: "list" });
          return true;
        }
        // "Redraft" asks for a new one; the first tap shows what is already there
        const ready = current.mode === "reply" ? null : this.readyDraft(entry);
        if (ready) {
          await toast();
          await this.redraw(chatId, messageId, {
            type: isPing ? "ping" : "board", mode: "reply", itemId: id, sourceMessageId: ready.messageId,
            draftText: ready.text, draftSource: "ai", aiOriginalDraft: ready.text, actionId: ready.actionId,
          });
          return true;
        }
        await toast("✍️ Drafting reply…");
        await this.redraw(chatId, messageId, { type: isPing ? "ping" : "board", mode: "drafting", itemId: id });
        try {
          const drafted = await this.writeDraft(entry);
          if (!drafted || !drafted.reply) {
            await this.redraw(chatId, messageId, { type: isPing ? "ping" : "board", mode: "item", itemId: id });
            return true;
          }
          await this.redraw(chatId, messageId, {
            type: isPing ? "ping" : "board",
            mode: "reply",
            itemId: id,
            sourceMessageId: drafted.targetMessageId,
            draftText: drafted.reply,
            draftSource: "ai",
            aiOriginalDraft: drafted.reply,
            actionId: drafted.actionId,
          });
        } catch (err) {
          this.deps.logger.warn({ err, itemId: id }, "Failed to draft reply for alert");
          const fresh = this.deps.attentionService.getBoardEntry(id);
          if (fresh) {
            const { html, keyboard } = renderAlertDetail(fresh, {
              backToBoard: !isPing,
              ...this.detailOptions(fresh),
              statusNote: "Could not draft a reply right now — try 💬 Reply or retry.",
            });
            this.setState(chatId, messageId, { type: isPing ? "ping" : "board", mode: "item", itemId: id });
            await this.deps.port.editHtml(chatId, messageId, html, keyboard);
          }
        }
        return true;
      }

      if (act === "gpt" && this.deps.chatgptRequests) {
        let url: string;
        try {
          url = this.deps.chatgptRequests.create("alert", id).url;
        } catch (err) {
          if (!(err instanceof ChatgptRequestError)) throw err;
          await toast("Already handled");
          return true;
        }
        await toast();
        this.setState(chatId, messageId, { type: isPing ? "ping" : "board", mode: "item", itemId: id });
        const { html, keyboard } = renderAskChatgpt(url, `ai:o:${id}`);
        await this.deps.port.editHtml(chatId, messageId, html, keyboard);
        return true;
      }

      if (act === "rp" || act === "ed") {
        const entry = this.deps.attentionService.getBoardEntry(id);
        if (!entry || entry.item.status !== "open") {
          await toast("Already handled");
          if (isPing) await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
          else await this.redraw(chatId, messageId, { type: "board", mode: "list" });
          return true;
        }
        await toast();
        const existingDraft = current.mode === "reply" ? current.draftText : "";
        const targetLabel =
          entry.conversation.chatType === "dm"
            ? `${entry.senderName ?? entry.conversation.title} (${entry.platform})`
            : `"${entry.conversation.title}" (${entry.platform})`;
        const prompt =
          act === "ed" && existingDraft
            ? `Edit your reply to ${targetLabel} (you'll confirm before sending):\n\n${existingDraft}`
            : `Type your reply to ${targetLabel} (you'll confirm before sending):`;
        const promptMessageId = await this.deps.port.askText(
          chatId,
          threadId,
          prompt,
          `Reply to ${entry.conversation.title}`
        );
        this.inputs.set(this.inputKey(chatId, threadId), {
          itemId: id,
          sourceMessageId: entry.item.messageId ?? entry.messages.at(-1)?.id ?? null,
          draftSource: act === "ed" && current.mode === "reply" ? current.draftSource : "manual",
          aiOriginalDraft:
            act === "ed" && current.mode === "reply" && current.draftSource === "ai"
              ? (current.aiOriginalDraft ?? current.draftText)
              : undefined,
          target: { chatId, messageId },
          promptMessageId,
          expiresAt: Date.now() + INPUT_TTL_MS,
        });
        return true;
      }

      if (act === "sd") {
        if (current.mode !== "reply" || current.itemId !== id || !current.draftText.trim()) {
          await toast("Draft expired — tap Draft or Reply again");
          await this.redraw(chatId, messageId, { type: isPing ? "ping" : "board", mode: "item", itemId: id });
          return true;
        }
        const entry = this.deps.attentionService.getBoardEntry(id);
        if (!entry) {
          await toast("Already handled");
          if (isPing) await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
          else await this.redraw(chatId, messageId, { type: "board", mode: "list" });
          return true;
        }
        if (this.isObsolete(current)) {
          await toast("Draft changed, review the latest one.");
          await this.redraw(chatId, messageId, { type: isPing ? "ping" : "board", mode: "item", itemId: id });
          return true;
        }
        const sourceMessageId = entry.item.messageId ?? entry.messages.at(-1)?.id;
        const targetMsg = sourceMessageId && this.deps.conversationService.getMessage(sourceMessageId);
        if (!targetMsg || targetMsg.id !== current.sourceMessageId || entry.item.status !== "open") {
          await toast("Alert changed, review the latest message.");
          await this.redraw(chatId, messageId, { type: isPing ? "ping" : "board", mode: "item", itemId: id });
          return true;
        }
        const replyText = current.draftText.trim();
        const reply = chatReplyAction(entry.conversation, targetMsg, replyText, {
          requester: entry.senderName ?? entry.conversation.title,
        });
        if (!reply) {
          await toast("Cannot send to this chat");
          return true;
        }

        // From here this message settles the draft itself
        this.setState(chatId, messageId, { ...current, actionId: undefined });
        const action = this.deps.approvalService.prepareAlertReply(targetMsg.id, {
          ...reply,
          sourceConversationId: entry.conversation.id,
          payload: { ...reply.payload, sourceMessageId: targetMsg.id },
          requestedBy: "brain",
          ttlMinutes: 10,
        });
        if (!action) {
          await toast("Already handled. Check the conversation.");
          return true;
        }
        const result = this.deps.approvalService.resolveReviewedActions(
          [{ id: action.id, version: actionVersion(action) }], "approve"
        );
        const [[res]] = await Promise.all([result, toast("📤 Sending…")]);
        if (res.status !== "executed") {
          await this.redraw(chatId, messageId, {
            ...current,
            actionId: undefined,
            error: "Could not confirm delivery. Check the conversation.",
          });
          return true;
        }

        // Record PRELUDE/CIPHER style correction if Edoardo edited an AI-generated reply before sending
        if (
          this.deps.messageHumanizer &&
          current.aiOriginalDraft &&
          current.aiOriginalDraft.trim() !== replyText
        ) {
          this.deps.messageHumanizer.recordEdit({
            platform: outgoingChannel(action.actionType) ?? "whatsapp",
            conversationId: entry.conversation.id,
            chatTitle: entry.conversation.title,
            contextSummary: entry.summary || entry.messages.slice(-2).map((m) => m.content).join(" | ").slice(0, 200),
            rawDraft: current.aiOriginalDraft,
            humanizedDraft: current.aiOriginalDraft,
            finalText: replyText,
          });
        }

        // Ensure the alert closes immediately even if handler didn't trigger onIncoming
        this.deps.attentionService.markAnsweredByExternalId(
          entry.conversation.source as "telegram_user" | "whatsapp" | "email",
          entry.conversation.externalId,
          undefined,
          "toro"
        );
        if (isPing) {
          this.states.delete(this.key(chatId, messageId));
          await this.deps.port.deleteMessage(chatId, messageId).catch(() => undefined);
        } else {
          await this.redraw(chatId, messageId, { type: "board", mode: "list" });
        }
        return true;
      }

      await toast();
      return true;
    } catch (err) {
      this.deps.logger.error({ err, data }, "Alerts board callback failed");
      await toast("Action failed");
      return true;
    }
  }
}
