import { asc, desc, eq, getTableColumns, sql } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import {
  messages,
  triageQueue,
  triageRuns,
  type MessageRow,
  type TriageRunRow,
} from "../db/schema.js";
import { newId, nowIso } from "../utils/ids.js";
import type { ConversationService } from "./conversation.service.js";
import { platformLabel, platformOfSource } from "./link.service.js";

/** silent = worth knowing, but nothing needed Edoardo's answer, so nothing was sent */
export type TriageRunVerdict = "ignore" | "silent" | "notify_only" | "propose_actions" | "error";

export interface PendingWindow {
  linkId: string;
  count: number;
  /** When the first message of the still-open window was queued */
  windowStartedAt: string;
}

/**
 * DB-backed stacking area for monitored chats. Messages already live in `messages`;
 * this only remembers which of them still wait for triage, per chat<->project link.
 */
export class TriageQueueStore {
  constructor(
    private readonly database: ToroDatabase,
    /** Length of a stacking window (TRIAGE_WINDOW_MS), used to estimate when it closes */
    readonly windowMs: number
  ) {}

  enqueue(linkId: string, messageId: string, enqueuedAt: string = nowIso()): boolean {
    const res = this.database.sqlite
      .prepare(
        `INSERT OR IGNORE INTO triage_queue (link_id, message_id, enqueued_at) VALUES (?, ?, ?)`
      )
      .run(linkId, messageId, enqueuedAt);
    return res.changes > 0;
  }

  pendingWindows(): PendingWindow[] {
    return this.database.sqlite
      .prepare(
        `SELECT link_id AS linkId, COUNT(*) AS count, MIN(enqueued_at) AS windowStartedAt
         FROM triage_queue GROUP BY link_id`
      )
      .all() as PendingWindow[];
  }

  pendingWindow(linkId: string): PendingWindow | null {
    const row = this.database.sqlite
      .prepare(
        `SELECT link_id AS linkId, COUNT(*) AS count, MIN(enqueued_at) AS windowStartedAt
         FROM triage_queue WHERE link_id = ? GROUP BY link_id`
      )
      .get(linkId) as PendingWindow | undefined;
    return row ?? null;
  }

  /** Atomically removes and returns the queued messages of one link, oldest first. */
  take(linkId: string): { messages: MessageRow[]; windowStartedAt: string | null } {
    return this.database.sqlite.transaction(() => {
      const window = this.pendingWindow(linkId);
      if (!window) return { messages: [], windowStartedAt: null };

      const rows = this.database.db
        .select(getTableColumns(messages))
        .from(triageQueue)
        .innerJoin(messages, eq(messages.id, triageQueue.messageId))
        .where(eq(triageQueue.linkId, linkId))
        .orderBy(asc(messages.sentAt), asc(messages.createdAt))
        .all();
      this.drop(linkId);
      return { messages: rows, windowStartedAt: window.windowStartedAt };
    }).immediate();
  }

  drop(linkId: string): number {
    return this.database.db.delete(triageQueue).where(eq(triageQueue.linkId, linkId)).run().changes;
  }

  recordRun(input: {
    linkId: string;
    messageCount: number;
    verdict: TriageRunVerdict;
    summary?: string;
    reason?: string;
    groupId?: string | null;
    windowStartedAt: string;
  }): TriageRunRow {
    const row: TriageRunRow = {
      id: newId("trun"),
      linkId: input.linkId,
      messageCount: input.messageCount,
      verdict: input.verdict,
      summary: input.summary ?? "",
      reason: input.reason ?? "",
      groupId: input.groupId ?? null,
      windowStartedAt: input.windowStartedAt,
      createdAt: nowIso(),
    };
    this.database.db.insert(triageRuns).values(row).run();
    return row;
  }

  listRuns(filter?: { linkId?: string; limit?: number }): TriageRunRow[] {
    const limit = filter?.limit ?? 20;
    const query = this.database.db.select().from(triageRuns);
    return (filter?.linkId ? query.where(eq(triageRuns.linkId, filter.linkId)) : query)
      .orderBy(desc(triageRuns.createdAt))
      .limit(limit)
      .all();
  }

  lastRun(linkId: string): TriageRunRow | null {
    return this.listRuns({ linkId, limit: 1 })[0] ?? null;
  }

  /** One indexed seek per visible link, without reading the full run history. */
  latestRuns(linkIds: string[]): Map<string, TriageRunRow> {
    const rows = this.database.db.select().from(triageRuns).where(sql`rowid IN (
      SELECT (SELECT rowid FROM triage_runs WHERE link_id = links.value ORDER BY created_at DESC LIMIT 1)
      FROM json_each(${JSON.stringify(linkIds)}) AS links
    )`).all();
    return new Map(rows.map(row => [row.linkId, row]));
  }
}

export interface MonitoredChatView {
  link_id: string;
  project: string;
  chat: {
    platform: string;
    title: string;
    chat_type: string;
    conversation_id: string;
  } | null;
  monitoring: boolean;
  triage_instructions: string | null;
  pending_messages: number;
  next_check_at: string | null;
  last_check: {
    at: string;
    messages: number;
    verdict: string;
    summary: string;
  } | null;
}

/** Status of every chat<->project link as the monitor sees it (works from any process: DB only). */
export function describeMonitoredChats(
  conversationService: ConversationService,
  store: TriageQueueStore,
  filter?: { projectId?: string; monitoringOnly?: boolean }
): MonitoredChatView[] {
  const links = conversationService
    .listProjectLinks(filter?.projectId)
    .filter((l) => l.link.conversationId && (!filter?.monitoringOnly || l.link.autoTriage));
  if (!links.length) return [];
  const pending = new Map(store.pendingWindows().map((p) => [p.linkId, p]));
  const latest = store.latestRuns(links.map(l => l.link.id));
  return links.map(({ link, project, conversation }) => {
    const win = pending.get(link.id);
    const last = latest.get(link.id);
    const platform = conversation ? platformOfSource(conversation.source) : null;
    return {
      link_id: link.id,
      project: project.slug,
      chat: conversation
        ? {
            platform: platform ? platformLabel(platform) : conversation.source,
            title: conversation.title,
            chat_type: conversation.chatType,
            conversation_id: conversation.id,
          }
        : null,
      monitoring: link.autoTriage,
      triage_instructions: link.triageInstructions,
      pending_messages: win?.count ?? 0,
      next_check_at: win
        ? new Date(Date.parse(win.windowStartedAt) + store.windowMs).toISOString()
        : null,
      last_check: last
        ? {
            at: last.createdAt,
            messages: last.messageCount,
            verdict: last.verdict,
            summary: last.summary,
          }
        : null,
    };
  });
}
