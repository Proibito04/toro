import { and, count, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import {
  attentionItems,
  chatExclusions,
  conversations,
  messages,
  projectLinks,
  projects,
  type ChatExclusionRow,
  type ConversationRow,
  type MessageRow,
  type ProjectLinkRow,
  type ProjectRow,
} from "../db/schema.js";
import { toSafeFtsQuery } from "../db/fts.js";
import { newId, nowIso, safeJsonParse } from "../utils/ids.js";
import { clip } from "../utils/text.js";
import { pruneSenderPhones, trackedSenders, type ChatMessage, type SenderContact, type SenderContactService } from "./sender-contact.service.js";
import { deleteWhatsAppDownloads, whatsAppAttachmentSummary, type WhatsAppAttachmentSummary } from "./whatsapp-media.js";

export type ConversationSource =
  | "telegram_user"
  | "telegram_bot"
  | "whatsapp"
  /** One conversation per sender, keyed by their address (email-listener.service.ts) */
  | "email"
  | "api"
  | "mcp"
  | "codex";
export type ChatType = "dm" | "group" | "supergroup" | "channel" | "bot" | "codex";
export type MessageRole = "user" | "assistant" | "member" | "system" | "tool";

/** Conversations Toro keeps a running context of. */
export const TRACKED_SOURCES: readonly string[] = ["telegram_user", "whatsapp", "email"];

export interface ContextListOptions {
  source?: ConversationSource;
  sinceHours?: number;
  limit?: number;
  includeEmpty?: boolean;
}

export interface UpsertConversationInput {
  source: ConversationSource;
  externalId: string;
  chatType?: ChatType;
  title?: string;
  username?: string | null;
  triageEnabled?: boolean;
}

export interface AppendMessageInput {
  conversationId: string;
  role: MessageRole;
  content: string;
  externalMsgId?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  metadata?: Record<string, unknown>;
  sentAt?: string;
}

export interface ConversationSearchHit {
  messageId: string;
  conversationId: string;
  conversationTitle: string;
  source: string;
  senderName: string | null;
  contact?: SenderContact;
  role: string;
  content: string;
  sentAt: string;
}

export interface MultiMessageRecord extends ConversationSearchHit {
  externalId: string;
  chatType: string;
  externalMsgId: string | null;
  sentByToroApproved?: boolean;
  /** WhatsApp file of this message (download_whatsapp_attachment fetches it) */
  attachment?: WhatsAppAttachmentSummary;
}

export interface QueryMessagesOptions {
  conversationIds?: string[];
  sources?: ConversationSource[];
  chatTypes?: ChatType[];
  role?: "all" | "user" | "member";
  excludeToroSent?: boolean;
  contactId?: string;
  since?: string;
  until?: string;
  cursor?: string;
  limit?: number;
  perChatLimit?: number;
  groupByChat?: boolean;
}

export interface QueryMessagesResult {
  messages: MultiMessageRecord[];
  chats?: Array<{
    conversationId: string;
    externalId: string;
    title: string;
    source: string;
    chatType: string;
    messages: MultiMessageRecord[];
  }>;
  totalReturned: number;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface MessageWindow {
  messageId: string;
  conversation: {
    id: string;
    externalId: string;
    title: string;
    source: string;
    chatType: string;
  };
  target: ChatMessage;
  before: ChatMessage[];
  after: ChatMessage[];
}

export interface ReplyPairRecord {
  conversationId: string;
  externalId: string;
  chatTitle: string;
  source: string;
  chatType: string;
  contactId?: string;
  contextText: string;
  myReply: string;
  sentAt: string;
  messageIds: string[];
}

export interface ReplyPairsOptions {
  conversationId?: string;
  source?: "telegram_user" | "whatsapp" | "all";
  chatType?: "dm" | "group" | "all";
  query?: string;
  minChars?: number;
  since?: string;
  until?: string;
  limit?: number;
  cursor?: string;
  coalesceWindowMs?: number;
}

export interface ReplyPairsResult {
  pairs: ReplyPairRecord[];
  totalReturned: number;
  nextCursor: string | null;
  hasMore: boolean;
}

const MEDIA_PLACEHOLDER_RE =
  /^\[(photo|video|audio|voice note|video note|sticker|gif|location|contact|poll|file(?::[^\]]+)?)\]$/i;

export function isMediaPlaceholderText(text: string): boolean {
  return MEDIA_PLACEHOLDER_RE.test(text.trim());
}

export function isToroApprovedMetadata(metadataJson: string | null | undefined): boolean {
  if (!metadataJson) return false;
  return safeJsonParse<{ sentByToroApproved?: boolean }>(metadataJson, {}).sentByToroApproved === true;
}

function parseCursor(cursor?: string): { sentAt: string; id: string } | null {
  if (!cursor) return null;
  const idx = cursor.lastIndexOf("|");
  if (idx <= 0 || idx >= cursor.length - 1) return null;
  return { sentAt: cursor.slice(0, idx), id: cursor.slice(idx + 1) };
}

function encodeCursor(sentAt: string, id: string): string {
  return `${sentAt}|${id}`;
}

export interface LinkedProjectInfo {
  link: ProjectLinkRow;
  project: ProjectRow;
}

export interface ProjectLinkWithDetails {
  link: ProjectLinkRow;
  project: ProjectRow;
  conversation: ConversationRow | null;
}

export class ConversationService {
  private onProjectLinked: ((projectId: string) => void) | null = null;

  constructor(
    private readonly database: ToroDatabase,
    readonly senderContacts?: SenderContactService
  ) {}

  /** Registers a hook invoked whenever a chat is linked to a project. */
  setOnProjectLinked(fn: (projectId: string) => void): void {
    this.onProjectLinked = fn;
  }

  getOrCreateConversation(input: UpsertConversationInput): ConversationRow {
    const existing = this.database.db
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.source, input.source),
          eq(conversations.externalId, input.externalId)
        )
      )
      .get();

    const ts = nowIso();
    if (existing) {
      const updatedTitle = input.title && input.title.trim() ? input.title : existing.title;
      const updatedChatType = input.chatType ?? existing.chatType;
      const updatedUsername = input.username !== undefined ? input.username : existing.username;
      const updatedTriage =
        input.triageEnabled !== undefined ? input.triageEnabled : existing.triageEnabled;

      if (
        updatedTitle !== existing.title ||
        updatedChatType !== existing.chatType ||
        updatedUsername !== existing.username ||
        updatedTriage !== existing.triageEnabled
      ) {
        this.database.db
          .update(conversations)
          .set({
            title: updatedTitle,
            chatType: updatedChatType,
            username: updatedUsername,
            triageEnabled: updatedTriage,
            updatedAt: ts,
          })
          .where(eq(conversations.id, existing.id))
          .run();

        return this.getConversationById(existing.id)!;
      }
      return existing;
    }

    const row: ConversationRow = {
      id: newId("conv"),
      source: input.source,
      externalId: input.externalId,
      chatType: input.chatType ?? "dm",
      title: input.title ?? input.externalId,
      username: input.username ?? null,
      triageEnabled: input.triageEnabled ?? false,
      lastSyncedMsgId: null,
      summary: null,
      summaryUntil: null,
      summaryUpdatedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };

    this.database.db.insert(conversations).values(row).run();
    return row;
  }

  getConversationById(id: string): ConversationRow | null {
    return this.database.db.select().from(conversations).where(eq(conversations.id, id)).get() ?? null;
  }

  /** A stored message by the ID it has in its own chat or mailbox. */
  findMessage(conversationId: string, externalMsgId: string): MessageRow | null {
    return this.database.db.select().from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.externalMsgId, externalMsgId))).get() ?? null;
  }

  getConversationByExternalId(source: ConversationSource, externalId: string): ConversationRow | null {
    return (
      this.database.db
        .select()
        .from(conversations)
        .where(and(eq(conversations.source, source), eq(conversations.externalId, externalId)))
        .get() ?? null
    );
  }

  listConversations(filter?: { source?: ConversationSource; limit?: number }): ConversationRow[] {
    return this.database.db.select().from(conversations)
      .where(filter?.source ? eq(conversations.source, filter.source) : undefined)
      .orderBy(desc(conversations.updatedAt))
      .limit(filter?.limit ?? 50).all();
  }

  private trackedFilter(sources: readonly string[]) {
    return and(inArray(conversations.source, [...sources]), sql`NOT EXISTS (
      SELECT 1 FROM chat_exclusions e
      WHERE e.source = ${conversations.source} AND e.external_id = ${conversations.externalId}
    )`);
  }

  listTrackedConversations(limit: number, sources = TRACKED_SOURCES): ConversationRow[] {
    return this.database.db.select().from(conversations)
      .where(this.trackedFilter(sources))
      .orderBy(desc(conversations.updatedAt)).limit(limit).all();
  }

  /** Apply scope, exclusions and recency before the limit, including for tool callers. */
  listContextRows(options?: ContextListOptions & { orderByMessage?: boolean }, now = Date.now()) {
    const sinceIso =
      options?.sinceHours !== undefined
        ? new Date(now - options.sinceHours * 3600_000).toISOString()
        : null;
    return this.database.db.select({
      conversation: conversations,
      fresh: sql<number>`(SELECT count(*) FROM messages m
        WHERE m.conversation_id = ${conversations.id} AND m.sent_at > coalesce(${conversations.summaryUntil}, ''))`,
    }).from(conversations)
      .where(and(
        this.trackedFilter(options?.source ? [options.source] : TRACKED_SOURCES),
        options?.includeEmpty ? undefined : sql`${conversations.summary} <> ''`,
        sinceIso ? gte(conversations.summaryUpdatedAt, sinceIso) : undefined
      ))
      .orderBy(desc(options?.orderByMessage ? conversations.summaryUntil : sql`coalesce(${conversations.summaryUntil}, ${conversations.summaryUpdatedAt}, '')`),
        desc(conversations.updatedAt))
      .limit(options?.limit ?? 20).all();
  }

  appendMessage(input: AppendMessageInput): { message: MessageRow; inserted: boolean } {
    const ts = nowIso();
    const sentAt = input.sentAt ?? ts;

    const row: MessageRow = {
      id: newId("msg"),
      conversationId: input.conversationId,
      externalMsgId: input.externalMsgId ?? null,
      role: input.role,
      senderId: input.senderId ?? null,
      senderName: input.senderName ?? null,
      content: input.content,
      metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
      sentAt,
      createdAt: ts,
    };

    // Deduplication, searchable content and the sync cursor must agree after a crash.
    return this.database.sqlite.transaction(() => {
      if (row.externalMsgId !== null) {
        const existing = this.findMessage(row.conversationId, row.externalMsgId);
        if (existing) return { message: existing, inserted: false };
      }
      this.database.db.insert(messages).values(row).run();
      this.database.db.update(conversations)
        .set({ updatedAt: ts, ...(row.externalMsgId ? { lastSyncedMsgId: row.externalMsgId } : {}) })
        .where(eq(conversations.id, row.conversationId))
        .run();
      return { message: row, inserted: true };
    }).immediate();
  }

  /** Resolve at read time so a manual link also works for earlier messages and queued windows. */
  withContacts(source: string, rows: MessageRow[]): ChatMessage[] {
    const directory = this.senderContacts;
    if (!directory || (source !== "whatsapp" && source !== "telegram_user")) return rows;
    const senders = new Map<string, SenderContact | undefined>();
    return rows.map((row) => {
      if (row.role !== "member" || !row.senderId) return row;
      if (!senders.has(row.senderId)) senders.set(row.senderId, directory.resolve(source, row));
      const contact = senders.get(row.senderId);
      return contact ? { ...row, contact } : row;
    });
  }

  directContact(chat: ConversationRow): SenderContact | undefined {
    if (!this.senderContacts || chat.chatType !== "dm" || this.isExcluded(chat.source, chat.externalId)) return;
    return this.senderContacts.resolve(chat.source, { role: "member", senderId: chat.externalId });
  }

  getMessage(id: string): ChatMessage | null {
    const row = this.database.db.select().from(messages).where(eq(messages.id, id)).get();
    if (!row) return null;
    const conversation = this.getConversationById(row.conversationId);
    if (!conversation || this.isExcluded(conversation.source, conversation.externalId)) return null;
    return this.withContacts(conversation.source, [row])[0];
  }

  getMessages(conversationId: string, limit: number = 30): ChatMessage[] {
    const rows = this.database.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.sentAt), desc(messages.createdAt))
      .limit(limit)
      .all();
    rows.reverse();
    return this.senderContacts
      ? this.withContacts(this.getConversationById(conversationId)?.source ?? "", rows)
      : rows;
  }

  /**
   * Stores a message Toro sent for Edoardo. The platform can deliver its echo first: that row gets the
   * mark too, or the message would pass for one he wrote himself.
   */
  appendSentByToro(input: Omit<AppendMessageInput, "role">): MessageRow {
    const metadata = { sentByToroApproved: true, ...input.metadata };
    const { message, inserted } = this.appendMessage({ ...input, role: "user", metadata });
    if (inserted) return message;
    this.mergeMessageMetadata(message.id, metadata);
    return this.getMessage(message.id) ?? message;
  }

  /** Shallow-merges keys into a message's metadata (e.g. where its WhatsApp file was downloaded). */
  mergeMessageMetadata(messageId: string, patch: Record<string, unknown>): void {
    const row = this.database.db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!row) return;
    const current = safeJsonParse<Record<string, unknown>>(row.metadataJson ?? "{}", {});
    this.database.db
      .update(messages)
      .set({ metadataJson: JSON.stringify({ ...current, ...patch }) })
      .where(eq(messages.id, messageId))
      .run();
  }

  /**
   * Deletes stored messages for one conversation (FTS synced by trigger) without touching the chat itself.
   * WhatsApp files downloaded from them are deleted too.
   */
  clearConversationMessages(conversationId: string): number {
    const cleared = this.database.sqlite.transaction(() => this.clearMessageRows(conversationId)).immediate();
    deleteWhatsAppDownloads(this.database.sqlite.name, cleared.downloads);
    return cleared.count;
  }

  /** Only unlink downloads once the entire change (including any exclusion) commits. */
  private clearMessageRows(conversationId: string) {
    const downloads = this.database.sqlite
      .prepare(`SELECT metadata_json AS metadataJson FROM messages WHERE conversation_id = ? AND metadata_json LIKE '%"savedPath"%'`)
      .all(conversationId) as Array<{ metadataJson: string | null }>;
    const res = this.database.db
      .delete(messages)
      .where(eq(messages.conversationId, conversationId))
      .run();
    if (res.changes > 0) pruneSenderPhones(this.database);
    // The context can outlive its messages (retention): it is forgotten either way
    this.database.db
      .update(conversations)
      .set({ summary: null, summaryUntil: null, summaryUpdatedAt: null, updatedAt: nowIso() })
      .where(and(eq(conversations.id, conversationId), res.changes > 0 ? undefined
        : or(isNotNull(conversations.summary), isNotNull(conversations.summaryUntil))))
      .run();
    return { count: res.changes, downloads: downloads.map(d => d.metadataJson) };
  }

  /** Number of stored messages newer than the current context watermark. */
  countFreshContextMessages(conversationId: string, summaryUntil: string | null): number {
    const row = this.database.sqlite
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND sent_at > ?`)
      .get(conversationId, summaryUntil ?? "") as { n: number };
    return row.n;
  }

  /** Timestamp (`sent_at`) of the newest stored message in a conversation, if any. */
  getLatestMessageSentAt(conversationId: string): string | null {
    const row = this.database.sqlite
      .prepare(`SELECT MAX(sent_at) AS lastAt FROM messages WHERE conversation_id = ?`)
      .get(conversationId) as { lastAt: string | null } | undefined;
    return row?.lastAt ?? null;
  }

  /** True when Edoardo wrote in the conversation after `sinceIso` (from any device, or through Toro). */
  hasOwnMessageAfter(conversationId: string, sinceIso: string): boolean {
    return Boolean(
      this.database.sqlite
        .prepare(`SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'user' AND sent_at > ? LIMIT 1`)
        .get(conversationId, sinceIso)
    );
  }

  /** Directly updates (replaces or appends to) a conversation's stored running context. */
  setConversationContext(
    conversationId: string,
    input: {
      context: string;
      mode?: "replace" | "append";
      coversUntil?: string | null;
      updatedAt?: string;
      maxChars?: number;
    }
  ): ConversationRow | null {
    const existing = this.getConversationById(conversationId);
    if (!existing) return null;

    const trimmed = input.context.trim();
    if (!trimmed) {
      throw new Error("Context text cannot be empty.");
    }

    const combined =
      input.mode === "append" && existing.summary?.trim()
        ? `${existing.summary.trim()}\n${trimmed}`
        : trimmed;
    const maxChars = input.maxChars ?? 4000;
    const finalSummary = clip(combined, maxChars, { append: "ellipsis" });
    const ts = input.updatedAt ?? nowIso();
    const summaryUntil =
      input.coversUntil !== undefined ? input.coversUntil : existing.summaryUntil;

    this.database.db
      .update(conversations)
      .set({
        summary: finalSummary,
        summaryUntil,
        summaryUpdatedAt: ts,
        updatedAt: ts,
      })
      .where(eq(conversations.id, conversationId))
      .run();

    return this.getConversationById(conversationId);
  }

  // ===================== BLACKLIST (chats Edoardo does not want tracked) =====================

  isExcluded(source: string, externalId: string): boolean {
    return Boolean(
      this.database.sqlite
        .prepare(`SELECT 1 FROM chat_exclusions WHERE source = ? AND external_id = ?`)
        .get(source, externalId)
    );
  }

  getExclusion(source: string, externalId: string): ChatExclusionRow | null {
    return (
      this.database.db
        .select()
        .from(chatExclusions)
        .where(and(eq(chatExclusions.source, source), eq(chatExclusions.externalId, externalId)))
        .get() ?? null
    );
  }

  listExclusions(): ChatExclusionRow[] {
    return this.database.db.select().from(chatExclusions).orderBy(desc(chatExclusions.createdAt)).all();
  }

  /**
   * Stop tracking a chat: forget its stored messages, context and running timers, and switch
   * off Smart Triage on its project links (the links stay, as context only).
   */
  excludeChat(conversationId: string): {
    exclusion: ChatExclusionRow;
    conversation: ConversationRow;
    alreadyExcluded: boolean;
    deletedMessages: number;
    monitoringStopped: string[];
  } {
    const conversation = this.getConversationById(conversationId);
    if (!conversation) throw new Error(`Conversation not found: ${conversationId}`);
    const { downloads, ...result } = this.database.sqlite.transaction(() => {
      const existing = this.getExclusion(conversation.source, conversation.externalId);
      const exclusion: ChatExclusionRow = existing ?? {
        id: newId("excl"),
        source: conversation.source,
        externalId: conversation.externalId,
        title: conversation.title,
        chatType: conversation.chatType,
        createdAt: nowIso(),
      };
      if (!existing) this.database.db.insert(chatExclusions).values(exclusion).run();

      this.database.db.delete(attentionItems).where(eq(attentionItems.conversationId, conversation.id)).run();
      const { count: deletedMessages, downloads } = this.clearMessageRows(conversation.id);
      const monitoringStopped: string[] = [];
      for (const { link, project } of this.getLinkedProjectsForConversation(conversation.id)) {
        if (!link.autoTriage) continue;
        this.database.db.update(projectLinks).set({ autoTriage: false }).where(eq(projectLinks.id, link.id)).run();
        monitoringStopped.push(project.slug);
      }
      return { exclusion, conversation, alreadyExcluded: Boolean(existing), deletedMessages, monitoringStopped, downloads };
    }).immediate();
    deleteWhatsAppDownloads(this.database.sqlite.name, downloads);
    return result;
  }

  /** Tracked Telegram/WhatsApp chats with the most messages since `sinceIso` (for /ignore). */
  mostActiveChats(sinceIso: string, limit: number = 10): Array<{ conversation: ConversationRow; messages: number }> {
    return this.database.db.select({ conversation: conversations, messages: count() })
      .from(conversations)
      .innerJoin(messages, eq(messages.conversationId, conversations.id))
      .leftJoin(chatExclusions, and(eq(chatExclusions.source, conversations.source),
        eq(chatExclusions.externalId, conversations.externalId)))
      .where(and(gte(messages.sentAt, sinceIso), inArray(conversations.source, ["telegram_user", "whatsapp"]),
        isNull(chatExclusions.id)))
      .groupBy(conversations.id).orderBy(desc(count())).limit(limit).all();
  }

  /** Track a blacklisted chat again (from now on: deleted messages do not come back). */
  includeChat(exclusionId: string): ChatExclusionRow | null {
    const row = this.database.db.select().from(chatExclusions).where(eq(chatExclusions.id, exclusionId)).get();
    if (!row) return null;
    this.database.db.delete(chatExclusions).where(eq(chatExclusions.id, exclusionId)).run();
    return row;
  }

  private searchHits(rows: unknown[]): ConversationSearchHit[] {
    return (rows as Array<ConversationSearchHit & { senderId: string | null }>).map(({ senderId, ...hit }) => {
      const contact = this.senderContacts?.resolve(hit.source, { senderId, role: hit.role });
      return contact ? { ...hit, contact } : hit;
    });
  }

  /** Chats only: emails have their own tools, and strangers write them. */
  getRecentMessagesAcrossAll(limit: number = 30, contactId?: string): ConversationSearchHit[] {
    // Resolve each distinct sender once, before applying the limit, so a busy
    // unrelated group cannot push a contact's messages out of the results.
    const params: (string | number)[] = [];
    if (contactId) {
      if (!this.senderContacts) return [];
      const matches = trackedSenders(this.database).filter(({ source, senderId }) =>
        this.senderContacts?.resolve(source, { role: "member", senderId })?.id === contactId
      );
      if (!matches.length) return [];
      params.push(JSON.stringify(matches));
    }
    const stmt = this.database.sqlite.prepare(`
      SELECT
        m.id AS messageId,
        m.conversation_id AS conversationId,
        c.title AS conversationTitle,
        c.source AS source,
        m.sender_id AS senderId,
        m.sender_name AS senderName,
        m.role AS role,
        m.content AS content,
        m.sent_at AS sentAt
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      ${contactId ? `WHERE m.role = 'member' AND (c.source, m.sender_id) IN (
        SELECT json_extract(value, '$.source'), json_extract(value, '$.senderId') FROM json_each(?)
      ) AND NOT EXISTS (SELECT 1 FROM chat_exclusions x WHERE x.source = c.source AND x.external_id = c.external_id)` : "WHERE c.source != 'email'"}
      ORDER BY m.sent_at DESC, m.created_at DESC
      LIMIT ?
    `);
    return this.searchHits(stmt.all(...params, limit));
  }

  searchConversations(
    query: string,
    options?: { conversationId?: string; source?: string; limit?: number }
  ): ConversationSearchHit[] {
    const limit = options?.limit ?? 20;
    const ftsQuery = toSafeFtsQuery(query, "AND") ?? toSafeFtsQuery(query, "OR");
    if (!ftsQuery) return [];

    const runQuery = (matchExpr: string): ConversationSearchHit[] => {
      const clauses = ["messages_fts MATCH ?"];
      const params: unknown[] = [matchExpr];
      if (options?.conversationId) {
        clauses.push("m.conversation_id = ?");
        params.push(options.conversationId);
      }
      if (options?.source) {
        clauses.push("c.source = ?");
        params.push(options.source);
      } else if (!options?.conversationId) {
        clauses.push("c.source != 'email'"); // search_emails covers them
      }
      params.push(limit);

      const sql = `
        SELECT
          m.id AS messageId,
          m.conversation_id AS conversationId,
          c.title AS conversationTitle,
          c.source AS source,
          m.sender_id AS senderId,
          m.sender_name AS senderName,
          m.role AS role,
          m.content AS content,
          m.sent_at AS sentAt
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.message_id
        JOIN conversations c ON c.id = m.conversation_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY bm25(messages_fts), m.sent_at DESC
        LIMIT ?
      `;
      return this.searchHits(this.database.sqlite.prepare(sql).all(...params));
    };

    const hits = runQuery(ftsQuery);
    if (hits.length > 0) return hits;

    const relaxed = toSafeFtsQuery(query, "OR");
    if (relaxed && relaxed !== ftsQuery) {
      return runQuery(relaxed);
    }
    return [];
  }

  /**
   * Flexible, paginated multi-message reader across one, several, or all chats.
   * Excludes blacklisted chats automatically.
   */
  queryMessages(options: QueryMessagesOptions = {}): QueryMessagesResult {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const sources: ConversationSource[] =
      options.sources && options.sources.length > 0 ? options.sources : ["telegram_user", "whatsapp"];

    const clauses: string[] = [
      `NOT EXISTS (SELECT 1 FROM chat_exclusions x WHERE x.source = c.source AND x.external_id = c.external_id)`,
    ];
    const params: unknown[] = [];

    if (options.conversationIds && options.conversationIds.length > 0) {
      const ids = [...new Set(options.conversationIds)];
      clauses.push(`m.conversation_id IN (${ids.map(() => "?").join(", ")})`);
      params.push(...ids);
    } else {
      clauses.push(`c.source IN (${sources.map(() => "?").join(", ")})`);
      params.push(...sources);
    }

    if (options.chatTypes && options.chatTypes.length > 0) {
      const types = [...new Set(options.chatTypes)];
      clauses.push(`c.chat_type IN (${types.map(() => "?").join(", ")})`);
      params.push(...types);
    }

    if (options.role && options.role !== "all") {
      clauses.push(`m.role = ?`);
      params.push(options.role);
    }

    if (options.excludeToroSent) {
      clauses.push(`(m.metadata_json IS NULL OR m.metadata_json NOT LIKE '%"sentByToroApproved":true%')`);
    }

    if (options.contactId) {
      if (!this.senderContacts) {
        return { messages: [], ...(options.groupByChat ? { chats: [] } : {}), totalReturned: 0, nextCursor: null, hasMore: false };
      }
      const matches = trackedSenders(this.database).filter(
        ({ source, senderId }) =>
          this.senderContacts?.resolve(source, { role: "member", senderId })?.id === options.contactId
      );
      if (matches.length === 0) {
        return { messages: [], ...(options.groupByChat ? { chats: [] } : {}), totalReturned: 0, nextCursor: null, hasMore: false };
      }
      clauses.push(
        `((c.source, m.sender_id) IN (SELECT json_extract(value, '$.source'), json_extract(value, '$.senderId') FROM json_each(?))
          OR (c.chat_type = 'dm' AND (c.source, c.external_id) IN (SELECT json_extract(value, '$.source'), json_extract(value, '$.senderId') FROM json_each(?))))`
      );
      const serialized = JSON.stringify(matches);
      params.push(serialized, serialized);
    }

    if (options.since) {
      clauses.push(`m.sent_at >= ?`);
      params.push(options.since);
    }
    if (options.until) {
      clauses.push(`m.sent_at <= ?`);
      params.push(options.until);
    }

    const parsedCursor = parseCursor(options.cursor);
    if (parsedCursor) {
      clauses.push(`(m.sent_at < ? OR (m.sent_at = ? AND m.id < ?))`);
      params.push(parsedCursor.sentAt, parsedCursor.sentAt, parsedCursor.id);
    }

    const fetchLimit = limit + 1;
    const rawRows = this.database.sqlite
      .prepare(
        `SELECT
          m.id AS messageId,
          m.conversation_id AS conversationId,
          c.external_id AS externalId,
          c.title AS conversationTitle,
          c.source AS source,
          c.chat_type AS chatType,
          m.external_msg_id AS externalMsgId,
          m.sender_id AS senderId,
          m.sender_name AS senderName,
          m.role AS role,
          m.content AS content,
          m.metadata_json AS metadataJson,
          m.sent_at AS sentAt
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY m.sent_at DESC, m.id DESC
        LIMIT ?`
      )
      .all(...params, fetchLimit) as Array<{
      messageId: string;
      conversationId: string;
      externalId: string;
      conversationTitle: string;
      source: string;
      chatType: string;
      externalMsgId: string | null;
      senderId: string | null;
      senderName: string | null;
      role: string;
      content: string;
      metadataJson: string | null;
      sentAt: string;
    }>;

    const hasMore = rawRows.length > limit;
    const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor = hasMore && lastRow ? encodeCursor(lastRow.sentAt, lastRow.messageId) : null;

    const records: MultiMessageRecord[] = pageRows.map(({ senderId, metadataJson, ...row }) => {
      const contact = this.senderContacts?.resolve(row.source, { senderId, role: row.role });
      const sentByToroApproved = isToroApprovedMetadata(metadataJson);
      const attachment = row.source === "whatsapp" ? whatsAppAttachmentSummary(metadataJson) : undefined;
      return {
        ...row,
        ...(contact ? { contact } : {}),
        ...(sentByToroApproved ? { sentByToroApproved: true } : {}),
        ...(attachment ? { attachment } : {}),
      };
    });

    if (options.groupByChat) {
      const perChat = Math.max(1, Math.min(options.perChatLimit ?? limit, 200));
      const grouped = new Map<
        string,
        {
          conversationId: string;
          externalId: string;
          title: string;
          source: string;
          chatType: string;
          messages: MultiMessageRecord[];
        }
      >();
      for (const rec of records) {
        let bucket = grouped.get(rec.conversationId);
        if (!bucket) {
          bucket = {
            conversationId: rec.conversationId,
            externalId: rec.externalId,
            title: rec.conversationTitle,
            source: rec.source,
            chatType: rec.chatType,
            messages: [],
          };
          grouped.set(rec.conversationId, bucket);
        }
        if (bucket.messages.length < perChat) {
          bucket.messages.push(rec);
        }
      }
      const chats = [...grouped.values()].map((c) => ({
        ...c,
        messages: [...c.messages].reverse(),
      }));
      const flattened = chats.flatMap((c) => c.messages);
      return {
        messages: flattened,
        chats,
        totalReturned: flattened.length,
        nextCursor,
        hasMore,
      };
    }

    records.reverse();
    return {
      messages: records,
      totalReturned: records.length,
      nextCursor,
      hasMore,
    };
  }

  /** Fetches ±N surrounding messages for one or more message IDs in a single call. */
  getMessageWindows(
    messageIds: string[],
    options?: { before?: number; after?: number }
  ): MessageWindow[] {
    const beforeLimit = Math.max(0, Math.min(options?.before ?? 5, 30));
    const afterLimit = Math.max(0, Math.min(options?.after ?? 5, 30));
    const uniqueIds = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))].slice(0, 20);
    const out: MessageWindow[] = [];

    const beforeStmt = this.database.sqlite.prepare(
      `SELECT
        id, conversation_id AS conversationId, external_msg_id AS externalMsgId,
        role, sender_id AS senderId, sender_name AS senderName, content,
        metadata_json AS metadataJson, sent_at AS sentAt, created_at AS createdAt
       FROM messages
       WHERE conversation_id = ?
         AND (sent_at < ? OR (sent_at = ? AND id < ?))
       ORDER BY sent_at DESC, id DESC
       LIMIT ?`
    );
    const afterStmt = this.database.sqlite.prepare(
      `SELECT
        id, conversation_id AS conversationId, external_msg_id AS externalMsgId,
        role, sender_id AS senderId, sender_name AS senderName, content,
        metadata_json AS metadataJson, sent_at AS sentAt, created_at AS createdAt
       FROM messages
       WHERE conversation_id = ?
         AND (sent_at > ? OR (sent_at = ? AND id > ?))
       ORDER BY sent_at ASC, id ASC
       LIMIT ?`
    );

    for (const msgId of uniqueIds) {
      const targetRow = this.database.db.select().from(messages).where(eq(messages.id, msgId)).get();
      if (!targetRow) continue;
      const conv = this.getConversationById(targetRow.conversationId);
      if (!conv || this.isExcluded(conv.source, conv.externalId)) continue;

      const beforeRows =
        beforeLimit > 0
          ? (beforeStmt.all(conv.id, targetRow.sentAt, targetRow.sentAt, targetRow.id, beforeLimit) as MessageRow[]).reverse()
          : [];
      const afterRows =
        afterLimit > 0
          ? (afterStmt.all(conv.id, targetRow.sentAt, targetRow.sentAt, targetRow.id, afterLimit) as MessageRow[])
          : [];

      const [target] = this.withContacts(conv.source, [targetRow]);
      out.push({
        messageId: targetRow.id,
        conversation: {
          id: conv.id,
          externalId: conv.externalId,
          title: conv.title,
          source: conv.source,
          chatType: conv.chatType,
        },
        target,
        before: this.withContacts(conv.source, beforeRows),
        after: this.withContacts(conv.source, afterRows),
      });
    }

    return out;
  }

  /**
   * Extracts authentic (incoming context -> Edoardo's reply) pairs across personal chats,
   * skipping Toro-generated replies, blacklisted chats, and media placeholders.
   * Consecutive messages sent by Edoardo within coalesceWindowMs (default 90s) are merged.
   */
  getReplyPairs(options: ReplyPairsOptions = {}): ReplyPairsResult {
    const limit = Math.max(1, Math.min(options.limit ?? 30, 200));
    const minChars = Math.max(1, options.minChars ?? 15);
    const coalesceMs = options.coalesceWindowMs ?? 90_000;

    const clauses: string[] = [
      `m.role = 'user'`,
      `c.source IN ('telegram_user', 'whatsapp')`,
      `NOT EXISTS (SELECT 1 FROM chat_exclusions x WHERE x.source = c.source AND x.external_id = c.external_id)`,
      `(m.metadata_json IS NULL OR m.metadata_json NOT LIKE '%"sentByToroApproved":true%')`,
    ];
    const params: unknown[] = [];

    if (options.conversationId) {
      clauses.push(`m.conversation_id = ?`);
      params.push(options.conversationId);
    }
    if (options.source && options.source !== "all") {
      clauses.push(`c.source = ?`);
      params.push(options.source);
    }
    if (options.chatType === "dm") {
      clauses.push(`c.chat_type = 'dm'`);
    } else if (options.chatType === "group") {
      clauses.push(`c.chat_type IN ('group', 'supergroup')`);
    }
    if (options.since) {
      clauses.push(`m.sent_at >= ?`);
      params.push(options.since);
    }
    if (options.until) {
      clauses.push(`m.sent_at <= ?`);
      params.push(options.until);
    }

    let fromClause = `FROM messages m JOIN conversations c ON c.id = m.conversation_id`;
    if (options.query?.trim()) {
      const fts = toSafeFtsQuery(options.query, "OR");
      if (!fts) return { pairs: [], totalReturned: 0, nextCursor: null, hasMore: false };
      fromClause = `FROM messages_fts JOIN messages m ON m.id = messages_fts.message_id JOIN conversations c ON c.id = m.conversation_id`;
      clauses.unshift(`messages_fts MATCH ?`);
      params.unshift(fts);
    }

    // Edoardo's next bubbles in a chat after a given one, whatever page they are on
    const newerStmt = this.database.sqlite.prepare(
      `SELECT m.content AS content, m.sent_at AS sentAt ${fromClause}
       WHERE ${clauses.join(" AND ")} AND m.conversation_id = ? AND (m.sent_at > ? OR (m.sent_at = ? AND m.id > ?))
       ORDER BY m.sent_at ASC, m.id ASC LIMIT 5`
    );
    const newerParams = [...params];

    const parsedCursor = parseCursor(options.cursor);
    if (parsedCursor) {
      clauses.push(`(m.sent_at < ? OR (m.sent_at = ? AND m.id < ?))`);
      params.push(parsedCursor.sentAt, parsedCursor.sentAt, parsedCursor.id);
    }

    // Over-fetch raw user bubbles so coalescing + filtering still yields `limit` full pairs
    const rawLimit = Math.min(limit * 4 + 20, 1200);
    const rawRows = this.database.sqlite
      .prepare(
        `SELECT
          m.id AS id,
          m.conversation_id AS conversationId,
          c.external_id AS externalId,
          c.title AS chatTitle,
          c.source AS source,
          c.chat_type AS chatType,
          m.content AS content,
          m.sent_at AS sentAt
        ${fromClause}
        WHERE ${clauses.join(" AND ")}
        ORDER BY m.sent_at DESC, m.id DESC
        LIMIT ?`
      )
      .all(...params, rawLimit) as Array<{
      id: string;
      conversationId: string;
      externalId: string;
      chatTitle: string;
      source: string;
      chatType: string;
      content: string;
      sentAt: string;
    }>;

    // Group consecutive bubbles by conversation in chronological order
    const byConv = new Map<string, typeof rawRows>();
    for (const row of rawRows) {
      const trimmed = row.content.trim();
      if (!trimmed || isMediaPlaceholderText(trimmed)) continue;
      let list = byConv.get(row.conversationId);
      if (!list) {
        list = [];
        byConv.set(row.conversationId, list);
      }
      list.push(row);
    }

    const prevIncomingStmt = this.database.sqlite.prepare(
      `SELECT role, sender_name AS senderName, content, sent_at AS sentAt
       FROM messages
       WHERE conversation_id = ? AND sent_at < ?
       ORDER BY sent_at DESC, id DESC
       LIMIT 4`
    );

    // One reply: bubbles close in time with no message from anyone else in between
    const betweenStmt = this.database.sqlite.prepare(
      `SELECT 1 FROM messages
       WHERE conversation_id = ? AND role != 'user' AND sent_at > ? AND sent_at < ?
       LIMIT 1`
    );
    const sameReply = (convId: string, earlier: string, later: string) => {
      const gap = Date.parse(later) - Date.parse(earlier);
      return gap >= 0 && gap <= coalesceMs && !betweenStmt.get(convId, earlier, later);
    };
    // When the raw limit cut the list, older bubbles of a reply near the end may be missing
    const truncated = rawRows.length >= rawLimit;
    const oldestMs = truncated ? Date.parse(rawRows[rawRows.length - 1].sentAt) : NaN;
    const position = new Map(rawRows.map((row, i) => [row.id, i]));
    let firstIncomplete = Infinity;

    const pairs: ReplyPairRecord[] = [];
    for (const [convId, convRowsDesc] of byConv) {
      const convRows = [...convRowsDesc].reverse();
      const conv = this.getConversationById(convId);
      const direct = conv ? this.directContact(conv) : undefined;

      // Coalesce consecutive user bubbles sent within coalesceMs
      const clusters: Array<{
        firstSentAt: string;
        lastSentAt: string;
        ids: string[];
        parts: string[];
        meta: (typeof convRows)[number];
      }> = [];

      for (const row of convRows) {
        const last = clusters[clusters.length - 1];
        if (last && sameReply(convId, last.lastSentAt, row.sentAt)) {
          last.parts.push(row.content.trim());
          last.ids.push(row.id);
          last.lastSentAt = row.sentAt;
          continue;
        }
        clusters.push({
          firstSentAt: row.sentAt,
          lastSentAt: row.sentAt,
          ids: [row.id],
          parts: [row.content.trim()],
          meta: row,
        });
      }

      const newest = clusters[clusters.length - 1];
      if (parsedCursor && newest) {
        const next = (newerStmt.all(...newerParams, convId, newest.lastSentAt, newest.lastSentAt, newest.ids.at(-1)) as
          Array<{ content: string; sentAt: string }>)
          .find((m) => m.content.trim() && !isMediaPlaceholderText(m.content.trim()));
        // The end of this reply was on the page before, which already gave all of it
        if (next && sameReply(convId, newest.lastSentAt, next.sentAt)) clusters.pop();
      }
      const oldest = clusters[0];
      // Position 0 cannot wait for the next page: it would be cut there too
      const oldestEnd = oldest ? position.get(oldest.ids.at(-1)!)! : 0;
      if (truncated && oldestEnd > 0 && Date.parse(oldest.firstSentAt) - oldestMs <= coalesceMs) {
        firstIncomplete = Math.min(firstIncomplete, oldestEnd);
      }

      for (const cluster of clusters) {
        const myReply = cluster.parts.join("\n").trim();
        if (myReply.length < minChars) continue;

        const prevRows = (
          prevIncomingStmt.all(convId, cluster.firstSentAt) as Array<{
            role: string;
            senderName: string | null;
            content: string;
            sentAt: string;
          }>
        ).reverse();

        // Keep up to 3 most recent non-empty messages right before Edoardo's reply
        const contextLines: string[] = [];
        for (const p of prevRows) {
          const text = p.content.trim();
          if (!text || isMediaPlaceholderText(text)) continue;
          const who = p.role === "user" ? "Edoardo" : (p.senderName || "Other");
          contextLines.push(`${who}: ${text.slice(0, 350)}`);
        }

        pairs.push({
          conversationId: convId,
          externalId: cluster.meta.externalId,
          chatTitle: cluster.meta.chatTitle,
          source: cluster.meta.source,
          chatType: cluster.meta.chatType,
          ...(direct ? { contactId: direct.id } : {}),
          contextText: contextLines.slice(-3).join("\n"),
          myReply,
          sentAt: cluster.lastSentAt,
          messageIds: cluster.ids,
        });
      }
    }

    // Newest reply first, in the order of the bubbles that end them: the cursor continues after one of those
    const endOf = (pair: ReplyPairRecord) => position.get(pair.messageIds.at(-1)!)!;
    const complete = pairs.filter((pair) => endOf(pair) < firstIncomplete).sort((a, b) => endOf(a) - endOf(b));
    const page = complete.slice(0, limit);
    const hasMore = complete.length > limit || truncated;
    const resumeAfter = complete.length > limit ? endOf(page[page.length - 1])
      : Math.min(firstIncomplete, rawRows.length) - 1;
    const nextCursor = hasMore ? encodeCursor(rawRows[resumeAfter].sentAt, rawRows[resumeAfter].id) : null;

    return {
      pairs: page,
      totalReturned: page.length,
      nextCursor,
      hasMore,
    };
  }

  linkConversationToProject(input: {
    projectId: string;
    conversationId: string;
    autoTriage?: boolean;
    triageInstructions?: string | null;
  }): ProjectLinkRow {
    const existing = this.database.db
      .select()
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.projectId, input.projectId),
          eq(projectLinks.conversationId, input.conversationId)
        )
      )
      .get();

    if (existing) {
      this.database.db
        .update(projectLinks)
        .set({
          autoTriage: input.autoTriage ?? existing.autoTriage,
          triageInstructions:
            input.triageInstructions !== undefined
              ? input.triageInstructions
              : existing.triageInstructions,
        })
        .where(eq(projectLinks.id, existing.id))
        .run();

      this.database.db
        .update(conversations)
        .set({ triageEnabled: input.autoTriage ?? existing.autoTriage, updatedAt: nowIso() })
        .where(eq(conversations.id, input.conversationId))
        .run();

      const updated = this.database.db
        .select()
        .from(projectLinks)
        .where(eq(projectLinks.id, existing.id))
        .get()!;
      this.onProjectLinked?.(input.projectId);
      return updated;
    }

    const row: ProjectLinkRow = {
      id: newId("link"),
      projectId: input.projectId,
      conversationId: input.conversationId,
      emailFilter: null,
      autoTriage: input.autoTriage ?? true,
      triageInstructions: input.triageInstructions ?? null,
      createdAt: nowIso(),
    };

    this.database.db.insert(projectLinks).values(row).run();
    if (row.autoTriage) {
      this.database.db
        .update(conversations)
        .set({ triageEnabled: true, updatedAt: nowIso() })
        .where(eq(conversations.id, input.conversationId))
        .run();
    }
    this.onProjectLinked?.(input.projectId);
    return row;
  }

  unlinkProjectLink(linkId: string): boolean {
    const res = this.database.db
      .delete(projectLinks)
      .where(eq(projectLinks.id, linkId))
      .run();
    return res.changes > 0;
  }

  unlinkConversationFromProject(projectId: string, conversationId: string): boolean {
    const res = this.database.db
      .delete(projectLinks)
      .where(
        and(
          eq(projectLinks.projectId, projectId),
          eq(projectLinks.conversationId, conversationId)
        )
      )
      .run();
    return res.changes > 0;
  }

  /** Fetch only the slugs needed for a list, with one parameter regardless of list size. */
  withLinkedProjects<T extends { conversationId: string }>(rows: T[]): Array<T & { linkedProjects: string[] }> {
    if (!rows.length) return [];
    const ids = JSON.stringify(rows.map(row => row.conversationId));
    const links = this.database.db.select({ id: projectLinks.conversationId, slug: projects.slug })
      .from(projectLinks)
      .innerJoin(projects, eq(projects.id, projectLinks.projectId))
      .where(sql`${projectLinks.conversationId} IN (SELECT value FROM json_each(${ids}))`).all();
    const byId = new Map<string, string[]>();
    for (const { id, slug } of links) {
      if (!id) continue;
      const slugs = byId.get(id);
      if (slugs) slugs.push(slug);
      else byId.set(id, [slug]);
    }
    return rows.map(row => ({ ...row, linkedProjects: byId.get(row.conversationId) ?? [] }));
  }

  getLinkedProjectsForConversation(conversationId: string): LinkedProjectInfo[] {
    return this.database.db.select({ link: projectLinks, project: projects })
      .from(projectLinks)
      .innerJoin(projects, eq(projects.id, projectLinks.projectId))
      .where(eq(projectLinks.conversationId, conversationId))
      .all();
  }

  private projectLinkDetails() {
    return this.database.db.select({ link: projectLinks, project: projects, conversation: conversations })
      .from(projectLinks)
      .innerJoin(projects, eq(projects.id, projectLinks.projectId))
      .leftJoin(conversations, eq(conversations.id, projectLinks.conversationId));
  }

  getProjectLink(linkId: string): ProjectLinkWithDetails | undefined {
    return this.projectLinkDetails().where(eq(projectLinks.id, linkId)).get();
  }

  listProjectLinks(projectId?: string): ProjectLinkWithDetails[] {
    return this.projectLinkDetails().where(projectId ? eq(projectLinks.projectId, projectId) : undefined).all();
  }
}
