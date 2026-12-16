import { and, desc, eq } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import {
  conversations,
  messages,
  projectLinks,
  projects,
  type ConversationRow,
  type MessageRow,
  type ProjectLinkRow,
  type ProjectRow,
} from "../db/schema.js";
import { toSafeFtsQuery } from "../db/fts.js";
import { newId, nowIso } from "../utils/ids.js";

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
  constructor(private readonly database: ToroDatabase) {}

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

  getMessages(conversationId: string, limit: number = 30): MessageRow[] {
    const rows = this.database.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.sentAt), desc(messages.createdAt))
      .limit(limit)
      .all();
    return rows.reverse();
  }

  /** Deletes stored messages for one conversation (FTS synced by trigger) without touching the chat itself. */
  clearConversationMessages(conversationId: string): number {
    const res = this.database.db
      .delete(messages)
      .where(eq(messages.conversationId, conversationId))
      .run();
    if (res.changes > 0) {
      this.database.db
        .update(conversations)
        .set({ summary: null, updatedAt: nowIso() })
        .where(eq(conversations.id, conversationId))
        .run();
    }
    return res.changes;
  }

  getRecentMessagesAcrossAll(limit: number = 30): ConversationSearchHit[] {
    const stmt = this.database.sqlite.prepare(`
      SELECT
        m.id AS messageId,
        m.conversation_id AS conversationId,
        c.title AS conversationTitle,
        c.source AS source,
        m.sender_name AS senderName,
        m.role AS role,
        m.content AS content,
        m.sent_at AS sentAt
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      ORDER BY m.sent_at DESC, m.created_at DESC
      LIMIT ?
    `);
    return stmt.all(limit) as ConversationSearchHit[];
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
      return this.database.sqlite.prepare(sql).all(...params) as ConversationSearchHit[];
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

      return this.database.db
        .select()
        .from(projectLinks)
        .where(eq(projectLinks.id, existing.id))
        .get()!;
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
