import { and, asc, eq, inArray, lte } from "drizzle-orm";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import {
  attentionItems,
  type AttentionItemRow,
  type ConversationRow,
  type MessageRow,
} from "../db/schema.js";
import type { AiProvider } from "../providers/ai-provider.js";
import { formatLocalNow, newId } from "../utils/ids.js";
import type { Logger } from "../utils/logger.js";
import { formatClock, formatDuration } from "../utils/time.js";
import type { ConversationService } from "./conversation.service.js";
import { platformLabel, platformOfSource } from "./link.service.js";
import { ASK_PATTERN } from "./attention-patterns.js";
import { ImportanceRulesStore } from "./importance-rules.js";
import { senderLabel, type ChatMessage } from "./sender-contact.service.js";

/**
 * Why a message may need Edoardo:
 * - vip: a WhatsApp contact from ATTENTION_VIP_WHATSAPP wrote to him (always notified)
 * - mention: someone tagged him / replied to him in a group (AI checks it needs an answer)
 * - question: a private chat message that looks like a question, request or meeting proposal (AI checks)
 * - monitored: Smart Triage flagged it in a monitored chat (it already notified; only follow-ups here)
 * - context: the chat context update found it (it already notified; only follow-ups here)
 */
export type AttentionReason = "vip" | "mention" | "question" | "monitored" | "context";

export interface IncomingChatMessage {
  platform: "telegram" | "whatsapp";
  conversation: ConversationRow;
  message: MessageRow;
  fromMe: boolean;
  /** The message tags Edoardo or replies to one of his messages */
  mentionsMe: boolean;
  senderIsBot?: boolean;
  /** A monitored chat: Smart Triage reads it and decides there itself */
  monitored: boolean;
}

export interface AttentionNotification {
  itemId: string;
  kind: "new" | "followup";
  reason: AttentionReason;
  /** "Telegram" | "WhatsApp" */
  platform: string;
  conversation: ConversationRow;
  /** Who wrote the waiting message(s) */
  senderName: string | null;
  /** The waiting messages, oldest first */
  messages: Array<{ senderName: string | null; content: string; sentAt: string }>;
  /** What the AI says is asked (empty for VIP pings) */
  summary: string;
  /** Since the first unanswered message */
  waitingMs: number;
}

interface AttentionDecision {
  needs_reply: boolean;
  kind: "question" | "request" | "meeting" | "none";
  summary: string;
}

const ATTENTION_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["needs_reply", "kind", "summary"],
  properties: {
    needs_reply: { type: "boolean" },
    kind: { type: "string", enum: ["question", "request", "meeting", "none"] },
    summary: { type: "string" },
  },
};

const RANK: Record<AttentionReason, number> = { question: 1, context: 1, mention: 2, monitored: 2, vip: 3 };
const SWEEP_INTERVAL_MS = 10_000;
const CONTEXT_MESSAGES = 10;
const MAX_WAITING_MESSAGES = 8;
const MAX_CHARS = 600;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function words(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** User part of a WhatsApp JID or phone number: "393331234567", "10000000000001". */
function idDigits(value: string): string {
  return value.split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
}

/**
 * Decides which chat messages are worth a notification, collects them per chat for a short
 * window, and reminds Edoardo when he still has not answered after ATTENTION_FOLLOWUP_MINUTES.
 * Everything lives in `attention_items`, so restarts lose neither windows nor reminders.
 */
export class AttentionService {
  private sweepTimer: NodeJS.Timeout | null = null;
  private notifier: ((notification: AttentionNotification) => Promise<void>) | null = null;
  private ticking = false;
  private readonly rules: ImportanceRulesStore;

  constructor(
    private readonly config: AppConfig,
    private readonly database: ToroDatabase,
    private readonly conversationService: ConversationService,
    private readonly aiProvider: AiProvider,
    private readonly logger: Logger,
    /** Clock, replaceable in tests */
    private readonly now: () => number = Date.now
  ) {
    this.rules = new ImportanceRulesStore(database);
  }

  setNotifier(fn: (notification: AttentionNotification) => Promise<void>): void {
    this.notifier = fn;
  }

  get followupMinutes(): number[] {
    return this.config.resolvedFollowupMinutes;
  }

  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => void this.tick(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
    void this.tick();
    const vip = this.config.resolvedVipWhatsApp;
    this.logger.info(
      `Attention monitor started: VIP on WhatsApp = ${vip.length > 0 ? vip.join(", ") : "(none)"}; ` +
        `reminders after ${this.followupMinutes.map((m) => formatDuration(m * 60_000)).join(", ") || "(off)"} without an answer`
    );
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /** Every live chat message goes through here (Telegram personal account and WhatsApp). */
  onIncoming(input: IncomingChatMessage): void {
    const { conversation, message } = input;
    if (input.fromMe) {
      this.markAnswered(conversation, message.sentAt);
      return;
    }
    if (input.senderIsBot || conversation.chatType === "channel") return;

    const isDm = conversation.chatType === "dm";
    let reason: AttentionReason | null = null;
    if (input.platform === "whatsapp" && (isDm || input.mentionsMe) && this.isVip(conversation, message)) {
      reason = "vip";
    } else if (input.monitored) {
      return; // Smart Triage reads the whole window of a monitored chat
    } else if (!isDm && input.mentionsMe) {
      reason = "mention";
    } else if (isDm && ASK_PATTERN.test(message.content)) {
      reason = "question";
    }
    if (!reason) return;
    this.openWindow(conversation, message, reason);
  }

  /**
   * Smart Triage or the chat context update told Edoardo about a message that needs his answer:
   * only the follow-up reminders are left to do. Returns the item id (for "Stop reminders").
   */
  trackNotified(input: {
    conversation: ConversationRow;
    message: MessageRow;
    summary: string;
    reason?: "monitored" | "context";
  }): string | null {
    const first = this.followupMinutes[0];
    const open = this.findItem(input.conversation.id, "open");
    if (open) {
      this.update(open.id, { summary: input.summary, messageId: input.message.id });
      return open.id;
    }
    if (first === undefined) return null;

    const id = newId("att");
    const dueMs = Date.parse(input.message.sentAt) + first * 60_000;
    this.insert({
      id,
      conversationId: input.conversation.id,
      messageId: input.message.id,
      status: "open",
      reason: input.reason ?? "monitored",
      summary: input.summary,
      firstMessageAt: input.message.sentAt,
      dueAt: new Date(dueMs).toISOString(),
      followupsSent: 0,
    });
    this.logFollowupStarted(input.conversation, first, dueMs);
    return id;
  }

  /** "Stop reminders" button. */
  dismiss(itemId: string): boolean {
    const row = this.database.db.select().from(attentionItems).where(eq(attentionItems.id, itemId)).get();
    if (!row || (row.status !== "open" && row.status !== "pending")) return false;
    this.update(itemId, { status: "dismissed", dueAt: null });
    this.logger.info(`[timer] stopped: you dismissed the reminders for "${this.chatTitle(row.conversationId)}"`);
    return true;
  }

  listActive(): AttentionItemRow[] {
    return this.database.db
      .select()
      .from(attentionItems)
      .where(inArray(attentionItems.status, ["pending", "open"]))
      .orderBy(asc(attentionItems.dueAt))
      .all();
  }

  /** Closes due windows and sends due follow-ups. Called every 10s by start(); tests call it directly. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = this.database.db
        .select()
        .from(attentionItems)
        .where(
          and(
            inArray(attentionItems.status, ["pending", "open"]),
            lte(attentionItems.dueAt, new Date(this.now()).toISOString())
          )
        )
        .orderBy(asc(attentionItems.dueAt))
        .all();
      for (const item of due) {
        try {
          if (item.status === "pending") await this.closeWindow(item);
          else await this.followUp(item);
        } catch (err) {
          this.logger.error({ err, itemId: item.id }, "Attention check failed");
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  // ---------------------------------------------------------------------------

  private openWindow(conversation: ConversationRow, message: MessageRow, reason: AttentionReason): void {
    const pending = this.findItem(conversation.id, "pending");
    if (pending) {
      // The open window already collects every message of this chat until it closes.
      if (RANK[reason] > RANK[pending.reason as AttentionReason]) this.update(pending.id, { reason, messageId: message.id });
      return;
    }
    const dueMs = this.now() + this.config.ATTENTION_BURST_MS;
    this.insert({
      id: newId("att"),
      conversationId: conversation.id,
      messageId: message.id,
      status: "pending",
      reason,
      summary: "",
      firstMessageAt: message.sentAt,
      dueAt: new Date(dueMs).toISOString(),
      followupsSent: 0,
    });
    const why =
      reason === "vip"
        ? `${message.senderName ?? "VIP"} wrote to you`
        : reason === "mention"
          ? `${message.senderName ?? "someone"} tagged you`
          : `${message.senderName ?? "someone"} may be asking you something`;
    const where =
      conversation.chatType === "dm"
        ? `(${this.platformName(conversation)} private chat)`
        : `in "${conversation.title}" (${this.platformName(conversation)})`;
    this.logger.info(
      `[timer] started: ${why} ${where} — collecting messages, check at ${formatClock(dueMs, this.config.TZ)} (in ${formatDuration(this.config.ATTENTION_BURST_MS)})`
    );
  }

  private async closeWindow(item: AttentionItemRow): Promise<void> {
    const conversation = this.conversationService.getConversationById(item.conversationId);
    if (!conversation) {
      this.update(item.id, { status: "ignored", dueAt: null });
      return;
    }
    if (this.hasAnswered(conversation.id, item.firstMessageAt)) {
      this.update(item.id, { status: "answered", dueAt: null });
      this.logger.info(`[timer] closed: you already answered in "${conversation.title}", no notification`);
      return;
    }

    const recent = this.conversationService.getMessages(conversation.id, MAX_WAITING_MESSAGES + CONTEXT_MESSAGES + 20);
    const waiting = recent
      .filter((m) => m.role !== "user" && m.sentAt >= item.firstMessageAt)
      .slice(-MAX_WAITING_MESSAGES);
    const request = item.messageId ? this.conversationService.getMessage(item.messageId) : null;
    if (request && !waiting.some((m) => m.id === request.id)) waiting.unshift(request);
    const earlier = recent.filter((m) => m.sentAt < item.firstMessageAt).slice(-CONTEXT_MESSAGES);
    if (waiting.length === 0) {
      this.update(item.id, { status: "ignored", dueAt: null });
      return;
    }

    let summary = "";
    if (item.reason !== "vip") {
      const decision = await this.classify(conversation, item.reason as AttentionReason, earlier, waiting);
      if (!decision.needs_reply) {
        this.update(item.id, { status: "ignored", dueAt: null });
        this.logger.info(
          `[timer] closed: nothing in "${conversation.title}" needs your answer (${waiting.length} message(s) checked)`
        );
        return;
      }
      summary = decision.summary;
    }

    // One reminder chain per chat: a chat already waiting for you keeps its original timers.
    const open = this.findItem(conversation.id, "open");
    let itemId = item.id;
    let firstMessageAt = item.firstMessageAt;
    if (open) {
      this.update(open.id, {
        summary,
        messageId: item.messageId,
        reason: RANK[item.reason as AttentionReason] > RANK[open.reason as AttentionReason] ? item.reason : open.reason,
      });
      this.database.db.delete(attentionItems).where(eq(attentionItems.id, item.id)).run();
      itemId = open.id;
      firstMessageAt = open.firstMessageAt;
      this.logger.info(
        `[timer] "${conversation.title}" was already waiting for you: next reminder stays at ${open.dueAt ? formatClock(Date.parse(open.dueAt), this.config.TZ) : "—"}`
      );
    } else {
      const first = this.followupMinutes[0];
      const dueMs = first !== undefined ? Date.parse(item.firstMessageAt) + first * 60_000 : null;
      this.update(item.id, {
        status: dueMs === null ? "done" : "open",
        summary,
        dueAt: dueMs === null ? null : new Date(dueMs).toISOString(),
      });
      if (first !== undefined && dueMs !== null) this.logFollowupStarted(conversation, first, dueMs);
    }

    await this.notify({
      itemId,
      kind: "new",
      reason: item.reason as AttentionReason,
      conversation,
      waiting,
      request,
      summary,
      waitingMs: this.now() - Date.parse(firstMessageAt),
    });
  }

  private async followUp(item: AttentionItemRow): Promise<void> {
    const conversation = this.conversationService.getConversationById(item.conversationId);
    if (!conversation) {
      this.update(item.id, { status: "done", dueAt: null });
      return;
    }
    if (this.hasAnswered(conversation.id, item.firstMessageAt)) {
      this.update(item.id, { status: "answered", dueAt: null });
      this.logger.info(`[timer] cancelled: you answered in "${conversation.title}"`);
      return;
    }

    const steps = this.followupMinutes;
    const waitingMs = this.now() - Date.parse(item.firstMessageAt);
    // After downtime several reminders can be overdue at once: send only the latest one.
    let index = item.followupsSent;
    while (index + 1 < steps.length && steps[index + 1] * 60_000 <= waitingMs) index++;

    const request = item.messageId ? this.conversationService.getMessage(item.messageId) : null;
    const waiting = this.conversationService
      .getMessages(conversation.id, MAX_WAITING_MESSAGES + 20)
      .filter((m) => m.role !== "user" && m.sentAt >= item.firstMessageAt)
      .slice(-MAX_WAITING_MESSAGES);

    const next = index + 1;
    if (next < steps.length) {
      const dueMs = Date.parse(item.firstMessageAt) + steps[next] * 60_000;
      this.update(item.id, { followupsSent: next, dueAt: new Date(dueMs).toISOString() });
      this.logger.info(
        `[timer] fired: ${formatDuration(waitingMs)} without your answer in "${conversation.title}", reminding you`
      );
      this.logFollowupStarted(conversation, steps[next], dueMs);
    } else {
      this.update(item.id, { status: "done", followupsSent: next, dueAt: null });
      this.logger.info(
        `[timer] fired: ${formatDuration(waitingMs)} without your answer in "${conversation.title}", last reminder`
      );
    }

    await this.notify({
      itemId: item.id,
      kind: "followup",
      reason: item.reason as AttentionReason,
      conversation,
      // Other people may have spoken in the group since the request.
      waiting: request && conversation.chatType !== "dm" ? [request] : waiting,
      request,
      summary: item.summary,
      waitingMs,
    });
  }

  private async classify(
    conversation: ConversationRow,
    reason: AttentionReason,
    earlier: ChatMessage[],
    waiting: ChatMessage[]
  ): Promise<AttentionDecision> {
    const platform = this.platformName(conversation);
    const line = (m: ChatMessage, n?: number) => {
      const who = m.role === "user" ? "Edoardo (me)" : (senderLabel(m) ?? "someone");
      return `${n !== undefined ? `#${n} ` : ""}[${m.sentAt}] ${who}: ${clip(m.content, MAX_CHARS)}`;
    };

    const systemPrompt = [
      "You decide whether chat messages need a reply from Edoardo, the owner of this account. He only wants a notification when something really needs him.",
      "needs_reply=true only when someone directly asks Edoardo a question, asks whether he can do something, or proposes or asks to meet (a time, a call, a place).",
      "needs_reply=false for chatter, greetings, thanks, jokes, links or news without a question, rhetorical questions, and questions meant for someone else.",
      "kind: question | request | meeting, or none when needs_reply=false.",
      "summary: one short line in the language of the chat saying what is asked of Edoardo (empty when needs_reply=false).",
      "",
      this.rules.promptBlock(),
    ].join("\n");

    const userPrompt = [
      `Current time: ${formatLocalNow(this.config.TZ)}`,
      `Chat: "${conversation.title}" (${platform} ${conversation.chatType === "dm" ? "private chat with Edoardo" : "group"})`,
      ...(reason === "mention" ? ["At least one new message tags Edoardo or replies to him."] : []),
      ...(conversation.summary ? [`Context of this chat: ${conversation.summary}`] : []),
      "",
      "Earlier messages (context only):",
      earlier.length > 0 ? earlier.map((m) => line(m)).join("\n") : "(none)",
      "",
      "NEW messages to decide on:",
      waiting.map((m, i) => line(m, i + 1)).join("\n"),
    ].join("\n");

    try {
      return await this.aiProvider.completeStructured<AttentionDecision>({
        systemPrompt,
        userPrompt,
        jsonSchema: ATTENTION_JSON_SCHEMA,
        schemaName: "attention_decision",
        timeoutMs: 90_000,
      });
    } catch (err) {
      // It already passed the tag / question gate: better one notification too many than a missed question.
      this.logger.warn({ err, chat: conversation.title }, "Attention AI check failed; notifying anyway");
      return { needs_reply: true, kind: "question", summary: "" };
    }
  }

  private async notify(input: {
    itemId: string;
    kind: "new" | "followup";
    reason: AttentionReason;
    conversation: ConversationRow;
    waiting: ChatMessage[];
    request: ChatMessage | null;
    summary: string;
    waitingMs: number;
  }): Promise<void> {
    if (!this.notifier) return;
    const request = input.request ?? input.waiting[0];
    await this.notifier({
      itemId: input.itemId,
      kind: input.kind,
      reason: input.reason,
      platform: this.platformName(input.conversation),
      conversation: input.conversation,
      senderName: request ? senderLabel(request) : null,
      messages: input.waiting.map((m) => ({
        senderName: senderLabel(m),
        content: clip(m.content, MAX_CHARS),
        sentAt: m.sentAt,
      })),
      summary: input.summary,
      waitingMs: input.waitingMs,
    });
  }

  private markAnswered(conversation: ConversationRow, sentAt: string): void {
    const res = this.database.db
      .update(attentionItems)
      .set({ status: "answered", dueAt: null, updatedAt: new Date(this.now()).toISOString() })
      .where(
        and(
          eq(attentionItems.conversationId, conversation.id),
          inArray(attentionItems.status, ["pending", "open"]),
          lte(attentionItems.firstMessageAt, sentAt)
        )
      )
      .run();
    if (res.changes > 0) {
      this.logger.info(`[timer] cancelled: you replied in "${conversation.title}"`);
    }
  }

  private hasAnswered(conversationId: string, sinceIso: string): boolean {
    return Boolean(
      this.database.sqlite
        .prepare(
          `SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'user' AND sent_at > ? LIMIT 1`
        )
        .get(conversationId, sinceIso)
    );
  }

  private isVip(conversation: ConversationRow, message: MessageRow): boolean {
    const vip = this.config.resolvedVipWhatsApp;
    if (vip.length === 0) return false;
    const contact = this.conversationService.senderContacts?.resolve(conversation.source, message);
    const names = [contact?.name, message.senderName, conversation.chatType === "dm" ? conversation.title : null]
      .filter((n): n is string => Boolean(n))
      .map(words);
    const ids = [message.senderId, conversation.chatType === "dm" ? conversation.externalId : null]
      .filter((n): n is string => Boolean(n))
      .map(idDigits)
      .filter(Boolean);

    return vip.some((entry) => {
      const compact = entry.replace(/[\s+()-]/g, "");
      if (/^\d{6,}(:\d+)?(@[a-z.]+)?$/i.test(compact)) {
        // A number or JID; "333 1234567" also matches "393331234567@s.whatsapp.net"
        const digits = idDigits(compact);
        return ids.some((id) => id.endsWith(digits));
      }
      const wanted = words(entry);
      return wanted.length > 0 && names.some((have) => wanted.every((w) => have.includes(w)));
    });
  }

  private logFollowupStarted(conversation: ConversationRow, minutes: number, dueMs: number): void {
    this.logger.info(
      `[timer] started: ${formatDuration(minutes * 60_000)} reminder for "${conversation.title}" at ${formatClock(dueMs, this.config.TZ)} unless you answer first`
    );
  }

  private platformName(conversation: ConversationRow): string {
    const platform = platformOfSource(conversation.source);
    return platform ? platformLabel(platform) : conversation.source;
  }

  private chatTitle(conversationId: string): string {
    return this.conversationService.getConversationById(conversationId)?.title ?? conversationId;
  }

  private findItem(conversationId: string, status: "pending" | "open"): AttentionItemRow | null {
    return (
      this.database.db
        .select()
        .from(attentionItems)
        .where(and(eq(attentionItems.conversationId, conversationId), eq(attentionItems.status, status)))
        .get() ?? null
    );
  }

  private insert(row: Omit<AttentionItemRow, "createdAt" | "updatedAt">): void {
    const ts = new Date(this.now()).toISOString();
    this.database.db
      .insert(attentionItems)
      .values({ ...row, createdAt: ts, updatedAt: ts })
      .run();
  }

  private update(id: string, patch: Partial<Omit<AttentionItemRow, "id" | "createdAt">>): void {
    this.database.db
      .update(attentionItems)
      .set({ ...patch, updatedAt: new Date(this.now()).toISOString() })
      .where(eq(attentionItems.id, id))
      .run();
  }
}
