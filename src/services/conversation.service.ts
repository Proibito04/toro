import { and, desc, eq } from "drizzle-orm";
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
import { newId, nowIso } from "../utils/ids.js";
import { pruneSenderPhones, trackedSenders, type ChatMessage, type SenderContact, type SenderContactService } from "./sender-contact.service.js";

export type ConversationSource =
  | "telegram_user"
  | "telegram_bot"
  | "whatsapp"
  | "api"
  | "mcp"
  | "codex";
export type ChatType = "dm" | "group" | "supergroup" | "channel" | "bot" | "codex";
export type MessageRole = "user" | "assistant" | "member" | "system" | "tool";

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
    const limit = filter?.limit ?? 50;
    if (filter?.source) {
      return this.database.db
        .select()
        .from(conversations)
        .where(eq(conversations.source, filter.source))
        .orderBy(desc(conversations.updatedAt))
        .limit(limit)
        .all();
    }
    return this.database.db
      .select()
      .from(conversations)
      .orderBy(desc(conversations.updatedAt))
      .limit(limit)
      .all();
  }

  appendMessage(input: AppendMessageInput): { message: MessageRow; inserted: boolean } {
    const ts = nowIso();
    const sentAt = input.sentAt ?? ts;

    if (input.externalMsgId) {
      const existing = this.database.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, input.conversationId),
            eq(messages.externalMsgId, input.externalMsgId)
          )
        )
        .get();
      if (existing) {
        return { message: existing, inserted: false };
      }
    }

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

    this.database.db.insert(messages).values(row).run();

    this.database.db
      .update(conversations)
      .set({
        updatedAt: ts,
        ...(input.externalMsgId ? { lastSyncedMsgId: input.externalMsgId } : {}),
      })
      .where(eq(conversations.id, input.conversationId))
      .run();

    return { message: row, inserted: true };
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

  /** Deletes stored messages for one conversation (FTS synced by trigger) without touching the chat itself. */
  clearConversationMessages(conversationId: string): number {
    const res = this.database.db
      .delete(messages)
      .where(eq(messages.conversationId, conversationId))
      .run();
    if (res.changes > 0) {
      pruneSenderPhones(this.database);
      this.database.db
        .update(conversations)
        .set({ summary: null, summaryUntil: null, summaryUpdatedAt: null, updatedAt: nowIso() })
        .where(eq(conversations.id, conversationId))
        .run();
    }
    return res.changes;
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
    const finalSummary = combined.length > maxChars ? `${combined.slice(0, maxChars)}…` : combined;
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
    return this.database.sqlite.transaction(() => {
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
      const deletedMessages = this.clearConversationMessages(conversation.id);
      const monitoringStopped: string[] = [];
      for (const { link, project } of this.getLinkedProjectsForConversation(conversation.id)) {
        if (!link.autoTriage) continue;
        this.database.db.update(projectLinks).set({ autoTriage: false }).where(eq(projectLinks.id, link.id)).run();
        monitoringStopped.push(project.slug);
      }
      return { exclusion, conversation, alreadyExcluded: Boolean(existing), deletedMessages, monitoringStopped };
    })();
  }

  /** Tracked Telegram/WhatsApp chats with the most messages since `sinceIso` (for /ignore). */
  mostActiveChats(sinceIso: string, limit: number = 10): Array<{ conversation: ConversationRow; messages: number }> {
    const rows = this.database.sqlite
      .prepare(
        `SELECT c.id AS id, COUNT(m.id) AS n
         FROM conversations c JOIN messages m ON m.conversation_id = c.id AND m.sent_at >= ?
         WHERE c.source IN ('telegram_user', 'whatsapp')
           AND NOT EXISTS (SELECT 1 FROM chat_exclusions x WHERE x.source = c.source AND x.external_id = c.external_id)
         GROUP BY c.id ORDER BY n DESC LIMIT ?`
      )
      .all(sinceIso, limit) as Array<{ id: string; n: number }>;
    return rows
      .map((r) => ({ conversation: this.getConversationById(r.id), messages: r.n }))
      .filter((r): r is { conversation: ConversationRow; messages: number } => r.conversation !== null);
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
      ) AND NOT EXISTS (SELECT 1 FROM chat_exclusions x WHERE x.source = c.source AND x.external_id = c.external_id)` : ""}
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

  getLinkedProjectsForConversation(conversationId: string): LinkedProjectInfo[] {
    const links = this.database.db
      .select()
      .from(projectLinks)
      .where(eq(projectLinks.conversationId, conversationId))
      .all();

    const results: LinkedProjectInfo[] = [];
    for (const link of links) {
      const project = this.database.db
        .select()
        .from(projects)
        .where(eq(projects.id, link.projectId))
        .get();
      if (project) {
        results.push({ link, project });
      }
    }
    return results;
  }

  listProjectLinks(projectId?: string): ProjectLinkWithDetails[] {
    const links = projectId
      ? this.database.db
          .select()
          .from(projectLinks)
          .where(eq(projectLinks.projectId, projectId))
          .all()
      : this.database.db.select().from(projectLinks).all();

    const out: ProjectLinkWithDetails[] = [];
    for (const link of links) {
      const project = this.database.db
        .select()
        .from(projects)
        .where(eq(projects.id, link.projectId))
        .get();
      if (!project) continue;
      const conversation = link.conversationId
        ? this.getConversationById(link.conversationId)
        : null;
      out.push({ link, project, conversation });
    }
    return out;
  }
}
