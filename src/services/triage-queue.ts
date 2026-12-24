import { and, asc, desc, eq, getTableColumns, sql } from "drizzle-orm";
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
  /** Fresh messages and earlier failed batches have independent timers. */
  windowStartedAt: string | null;
  firstMessageId: string | null;
  retryAt: number | null;
}

export interface TriageClaim {
  linkId: string;
  leaseId: string;
  attempt: number;
  retryAt: number | null;
  windowStartedAt: string;
  messages: MessageRow[];
}

interface RunOutcome {
  verdict: TriageRunVerdict;
  summary?: string;
  reason?: string;
  groupId?: string | null;
}

export const TRIAGE_LEASE_MS = 120_000;

const PENDING = `SELECT link_id AS linkId, COUNT(*) AS count,
  MIN(enqueued_at) FILTER (WHERE lease_id IS NULL AND retry_at IS NULL) AS windowStartedAt,
  (SELECT message_id FROM triage_queue
   WHERE link_id = q.link_id AND lease_id IS NULL AND retry_at IS NULL
   ORDER BY enqueued_at, rowid LIMIT 1) AS firstMessageId,
  MIN(retry_at) FILTER (WHERE lease_id IS NULL) AS retryAt
  FROM triage_queue AS q`;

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

  /** Snapshot this message's window before a peer can claim it and open another. */
  enqueue(linkId: string, messageId: string, enqueuedAt: string = nowIso()): PendingWindow | null {
    const { sqlite } = this.database;
    return sqlite.transaction(() => {
      const { changes } = sqlite.prepare(`INSERT OR IGNORE INTO triage_queue (link_id, message_id, enqueued_at)
        VALUES (?, ?, ?)`).run(linkId, messageId, enqueuedAt);
      // A repeated tag on a leased or delayed message cannot shorten the fresh window.
      if (!changes && !sqlite.prepare(`SELECT 1 FROM triage_queue WHERE link_id = ? AND message_id = ?
        AND lease_id IS NULL AND retry_at IS NULL`).get(linkId, messageId)) return null;
      return this.pendingWindow(linkId);
    }).immediate();
  }

  pendingWindows(): PendingWindow[] {
    return this.database.sqlite.prepare(`${PENDING} GROUP BY link_id`).all() as PendingWindow[];
  }

  pendingWindow(linkId: string): PendingWindow | null {
    const row = this.database.sqlite
      .prepare(`${PENDING} WHERE link_id = ? GROUP BY link_id`)
      .get(linkId) as PendingWindow | undefined;
    return row ?? null;
  }

  /** An interrupted call isn't a confirmed failure. Resume the same attempt, already due. */
  releaseExpired(): void {
    this.database.sqlite.prepare(`UPDATE triage_queue
      SET lease_id = NULL, retry_at = lease_until, lease_until = NULL, attempts = attempts - 1
      WHERE lease_until <= ?`).run(Date.now());
  }

  /** A manual flush can close a fresh window early, but never bypass a retry delay. */
  claim(linkId: string, kind?: "fresh" | "retry", firstMessageId?: string): TriageClaim | null {
    const { sqlite } = this.database;
    return sqlite.transaction(() => {
      const now = Date.now();
      // NULL retry_at sorts first so a manual check closes the open window first.
      const batch = sqlite.prepare(`SELECT batch_id AS batchId, attempts, retry_at AS retryAt,
          enqueued_at AS windowStartedAt, message_id AS firstMessageId
        FROM triage_queue WHERE link_id = @linkId AND lease_id IS NULL
          AND ((@fresh AND retry_at IS NULL) OR (@retry AND retry_at <= @now))
        ORDER BY retry_at, enqueued_at, rowid LIMIT 1`)
        .get({ linkId, now, fresh: Number(kind !== "retry"), retry: Number(kind !== "fresh") }) as
        { batchId: string | null; attempts: number; retryAt: number | null; windowStartedAt: string; firstMessageId: string } | undefined;
      // A peer may have claimed this timer's window. Never let it take the next one.
      if (!batch || (firstMessageId !== undefined && firstMessageId !== batch.firstMessageId)) return null;

      // Only fresh rows share a null batch ID. Keep the ID across retries and expired leases,
      // even when separate windows have identical attempt counts and deadlines.
      const batchId = batch.batchId ?? newId("tbatch");
      const leaseId = newId("tlease");
      sqlite.prepare(`UPDATE triage_queue SET batch_id = ?, lease_id = ?, lease_until = ?, attempts = attempts + 1
        WHERE link_id = ? AND lease_id IS NULL AND batch_id IS ? AND attempts = ? AND retry_at IS ?`)
        .run(batchId, leaseId, now + TRIAGE_LEASE_MS, linkId, batch.batchId, batch.attempts, batch.retryAt);

      const rows = this.database.db
        .select(getTableColumns(messages))
        .from(triageQueue)
        .innerJoin(messages, eq(messages.id, triageQueue.messageId))
        .where(and(eq(triageQueue.linkId, linkId), eq(triageQueue.leaseId, leaseId)))
        .orderBy(asc(messages.sentAt), asc(messages.createdAt))
        .all();
      return {
        linkId, leaseId, attempt: batch.attempts + 1, retryAt: batch.retryAt,
        messages: rows, windowStartedAt: batch.windowStartedAt,
      };
    }).immediate();
  }

  owns(claim: TriageClaim): boolean {
    const count = this.database.sqlite.prepare(`SELECT COUNT(*) FROM triage_queue
      WHERE link_id = ? AND lease_id = ? AND lease_until > ?`)
      .pluck().get(claim.linkId, claim.leaseId, Date.now());
    return count === claim.messages.length;
  }

  renew(claim: TriageClaim): boolean {
    const now = Date.now();
    return this.database.sqlite.prepare(`UPDATE triage_queue SET lease_until = ?
      WHERE link_id = ? AND lease_id = ? AND lease_until > ?`)
      .run(now + TRIAGE_LEASE_MS, claim.linkId, claim.leaseId, now).changes === claim.messages.length;
  }

  retry(claim: TriageClaim, delayMs: number): void {
    const now = Date.now();
    this.database.sqlite.prepare(`UPDATE triage_queue SET lease_id = NULL, lease_until = NULL, retry_at = ?
      WHERE link_id = ? AND lease_id = ? AND lease_until > ?`)
      .run(now + delayMs, claim.linkId, claim.leaseId, now);
  }

  /** Called inside finish so a late decision cannot move the chat's open draft backwards. */
  hasNewerAlert(messageId: string): boolean {
    return !!this.database.sqlite.prepare(`SELECT 1 FROM messages AS candidate
      JOIN attention_items AS a ON a.conversation_id = candidate.conversation_id AND a.status = 'open'
      JOIN messages AS target ON target.id = a.message_id
      WHERE candidate.id = ? AND (target.sent_at, target.created_at, target.rowid)
        > (candidate.sent_at, candidate.created_at, candidate.rowid) LIMIT 1`).get(messageId);
  }

  /** Apply local writes only while we still own every row. A null result discards a disabled window. */
  finish(claim: TriageClaim, apply: () => RunOutcome | null): TriageRunRow | null {
    const { sqlite } = this.database;
    return sqlite.transaction(() => {
      if (!this.owns(claim)) return null;
      const outcome = apply();
      const run = outcome && this.recordRun({
        ...outcome, linkId: claim.linkId, messageCount: claim.messages.length, windowStartedAt: claim.windowStartedAt,
      });
      const deleted = sqlite.prepare("DELETE FROM triage_queue WHERE link_id = ? AND lease_id = ?")
        .run(claim.linkId, claim.leaseId);
      if (deleted.changes !== claim.messages.length) throw new Error("Triage batch changed during completion");
      return run;
    }).immediate();
  }

  drop(linkId: string): number {
    return this.database.db.delete(triageQueue).where(eq(triageQueue.linkId, linkId)).run().changes;
  }

  recordRun(input: RunOutcome & {
    linkId: string;
    messageCount: number;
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
    const next = Math.min(
      win?.windowStartedAt ? Date.parse(win.windowStartedAt) + store.windowMs : Infinity,
      win?.retryAt ?? Infinity
    );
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
      next_check_at: Number.isFinite(next) ? new Date(next).toISOString() : null,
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
