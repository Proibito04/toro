import { and, asc, desc, eq, inArray, isNotNull, lte, sql, type SQL } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { chatExclusions, conversations, messages, projects, reminders, type ReminderRow } from "../db/schema.js";
import { newId, nowIso } from "../utils/ids.js";
import { senderLabel, type ChatMessage, type SenderContactService } from "./sender-contact.service.js";
import type { ConversationService } from "./conversation.service.js";

/**
 * Edoardo's reminders, i.e. his TODOs: a title, an optional due time (Toro pings on Telegram
 * when it is due), a task list, and where it came from. The Telegram board, the REST API and the
 * MCP/brain tools all go through this service; every change is announced to listeners
 * (the board redraws, the CalDAV sync pushes it to the phone).
 */

export type ReminderStatus = "pending" | "notified" | "done" | "cancelled";
export type ReminderRecurrence = "none" | "daily" | "weekly" | "monthly";
/** me = Edoardo in a Telegram chat with Toro · app = his phone's task app · toro = proposed by Toro */
export type ReminderSource = "me" | "app" | "toro" | "whatsapp" | "telegram" | "email" | "api" | "mcp";
/** "open" = pending or notified (not done, not deleted) */
export type ReminderStatusFilter = ReminderStatus | "open" | "all";

export const REMINDER_RECURRENCES: readonly ReminderRecurrence[] = ["none", "daily", "weekly", "monthly"];
const OPEN_STATUSES: ReminderStatus[] = ["pending", "notified"];

export interface ReminderInput {
  title: string;
  /** ISO-8601; null/undefined = no date */
  dueAt?: string | null;
  notes?: string;
  recurrence?: ReminderRecurrence;
  /** Task list slug; null/undefined = default list (or the project's list when projectId is set) */
  listSlug?: string | null;
  projectId?: string | null;
  goalId?: string | null;
  source?: ReminderSource;
  sourceLabel?: string | null;
  sourceConversationId?: string | null;
  sourceMessageId?: string | null;
  contactId?: string | null;
}

export interface ReminderPatch {
  title?: string;
  /** null removes the date */
  dueAt?: string | null;
  notes?: string;
  recurrence?: ReminderRecurrence;
  listSlug?: string | null;
  projectId?: string | null;
}

export interface ReminderFilter {
  status?: ReminderStatusFilter;
  contactId?: string;
  /** undefined = every list; null = the default list */
  listSlug?: string | null;
  projectId?: string;
  /** Only reminders due before this ISO time (undated ones excluded) */
  dueBefore?: string;
  /** true = only dated, false = only undated */
  dated?: boolean;
  query?: string;
  limit?: number;
}

export type ReminderChangeKind = "created" | "updated" | "completed" | "reopened" | "deleted" | "restored" | "notified" | "external";

export interface ReminderChange {
  kind: ReminderChangeKind;
  reminderId: string | null;
  /** local = made in this process by Edoardo/Toro; sync = applied from the phone by the CalDAV sync */
  origin: "local" | "sync";
}

/** Bad input (empty title, unreadable date): a 400 over the API */
export class ReminderInputError extends Error {
  readonly statusCode = 400;
}

export class ReminderNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(id: string) {
    super(`Reminder not found: ${id}`);
  }
}

/** Normalizes an ISO date-time; throws on garbage so bad input never reaches the table. */
export function normalizeDueAt(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ReminderInputError(`Invalid date-time: ${value}`);
  return d.toISOString();
}

export function advanceRecurrence(isoDate: string, recurrence: ReminderRecurrence, after = Date.now()): string | null {
  if (recurrence === "none") return null;
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return null;
  // Step at least once, then until the next occurrence is in the future (an overdue daily
  // reminder completed three days late goes to tomorrow, not to yesterday)
  for (let i = 0; i < 1000; i++) {
    if (recurrence === "daily") d.setDate(d.getDate() + 1);
    else if (recurrence === "weekly") d.setDate(d.getDate() + 7);
    else d.setMonth(d.getMonth() + 1);
    if (d.getTime() > after) break;
  }
  return d.toISOString();
}

export function isOpenReminder(r: Pick<ReminderRow, "status">): boolean {
  return r.status === "pending" || r.status === "notified";
}

/** Slug of the task list that holds a project's reminders. */
export function projectListSlug(projectSlug: string): string {
  return `project-${projectSlug}`;
}

export function projectSlugOfList(listSlug: string | null | undefined): string | null {
  return listSlug?.startsWith("project-") ? listSlug.slice("project-".length) || null : null;
}

/** Where a reminder proposed from a chat comes from, e.g. { whatsapp, "WhatsApp · Mario Rossi" }. */
export function reminderSourceOfConversation(
  conversation: { source: string; title: string | null; chatType?: string },
  message?: Pick<ChatMessage, "senderName" | "contact" | "role"> & { id?: string }
): {
  source: ReminderSource;
  sourceLabel: string;
  sourceMessageId: string | null;
  contactId: string | null;
} {
  const source: ReminderSource = conversation.source === "whatsapp" ? "whatsapp" : "telegram";
  const platform = source === "whatsapp" ? "WhatsApp" : "Telegram";
  const incoming = message?.role === "member" ? message : null;
  const who = incoming && senderLabel(incoming);
  const group = conversation.chatType !== "dm" && conversation.title !== who ? conversation.title : null;
  return {
    source,
    sourceLabel: [platform, who || conversation.title, who && group].filter(Boolean).join(" · "),
    sourceMessageId: incoming?.id ?? null,
    contactId: incoming?.contact?.id ?? null,
  };
}

/** Only Toro's stored incoming messages can supply a reminder's chat and sender. */
export function reminderSourceOfMessage(conversations: ConversationService | undefined, id: string) {
  const message = typeof id === "string" && conversations?.getMessage(id);
  const chat = message && conversations?.getConversationById(message.conversationId);
  if (!message || !chat || message.role !== "member" || (chat.source !== "telegram_user" && chat.source !== "whatsapp")) {
    throw new ReminderInputError("Choose a stored incoming WhatsApp or Telegram message.");
  }
  return { sourceConversationId: chat.id, ...reminderSourceOfConversation(chat, message) };
}

/** Reminder input carried by a create_reminder approval (triage, chat context, propose_reminder). */
export function reminderInputFromPayload(payload: Record<string, unknown>): ReminderInput {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  const recurrence = REMINDER_RECURRENCES.includes(payload.recurrence as ReminderRecurrence)
    ? (payload.recurrence as ReminderRecurrence)
    : "none";
  return {
    title: str(payload.title) ?? "Reminder",
    notes: str(payload.notes) ?? "",
    dueAt: str(payload.dueAt),
    recurrence,
    listSlug: str(payload.listSlug),
    projectId: str(payload.projectId),
    source: (str(payload.source) as ReminderSource | null) ?? "toro",
    sourceLabel: str(payload.sourceLabel),
    sourceConversationId: str(payload.sourceConversationId),
    sourceMessageId: str(payload.sourceMessageId),
    contactId: str(payload.contactId),
  };
}

export class ReminderService {
  private readonly listeners = new Set<(change: ReminderChange) => void>();

  constructor(private readonly database: ToroDatabase, private readonly senders?: SenderContactService) {}

  onChange(listener: (change: ReminderChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Announce a change (also used by the sync after writing rows directly). */
  notify(change: ReminderChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // a broken listener must not break a reminder write
      }
    }
  }

  /** A project's reminders live in its own list ("project-<slug>"), so the phone shows them apart. */
  private resolveListAndProject(listSlug: string | null, projectId: string | null): {
    listSlug: string | null;
    projectId: string | null;
  } {
    const listProject = projectSlugOfList(listSlug);
    if (listProject) {
      const project = this.database.db.select().from(projects).where(eq(projects.slug, listProject)).get();
      return { listSlug, projectId: project?.id ?? projectId };
    }
    if (!listSlug && projectId) {
      const project = this.database.db.select().from(projects).where(eq(projects.id, projectId)).get();
      return { listSlug: project ? projectListSlug(project.slug) : null, projectId };
    }
    return { listSlug, projectId: listSlug ? null : projectId };
  }

  /** Resolve current names and manual corrections without editing tasks or triggering calendar sync.
   * Legacy reminders identify a chat only. Only a DM has a single possible counterpart.
   */
  private withSenders(rows: ReminderRow[]): ReminderRow[] {
    const senders = this.senders;
    if (!senders?.ready) return rows;
    const ids = rows.filter((r) => r.sourceConversationId)
      .map((r) => r.id);
    if (!ids.length) return rows;
    const sources = this.database.db.select({
      id: reminders.id, source: conversations.source, chatType: conversations.chatType,
      externalId: conversations.externalId, title: conversations.title,
      messageId: messages.id, senderId: messages.senderId, senderName: messages.senderName,
    }).from(reminders)
      .innerJoin(conversations, eq(reminders.sourceConversationId, conversations.id))
      .leftJoin(messages, eq(reminders.sourceMessageId, messages.id))
      .leftJoin(chatExclusions, and(eq(conversations.source, chatExclusions.source), eq(conversations.externalId, chatExclusions.externalId)))
      .where(and(
        inArray(reminders.id, ids),
        inArray(conversations.source, ["whatsapp", "telegram_user"]),
        sql`${chatExclusions.id} IS NULL`
      )).all();
    const byId = new Map(sources.map((source) => [source.id, source]));
    return rows.map((row) => {
      const chat = byId.get(row.id);
      if (!chat) return row;
      if (!chat.messageId && (chat.chatType !== "dm" || row.contactId)) return row;
      const senderId = chat.messageId ? chat.senderId : chat.externalId;
      const contact = senders.resolve(chat.source, { role: "member", senderId });
      if (!contact && !row.contactId) return row;
      const origin = reminderSourceOfConversation(chat, {
        role: "member", senderName: chat.senderName, contact,
      });
      return { ...row, contactId: contact?.id ?? null, sourceLabel: origin.sourceLabel };
    });
  }

  get(id: string): ReminderRow | null {
    const row = this.database.db.select().from(reminders).where(eq(reminders.id, id)).get();
    return row ? this.withSenders([row])[0] : null;
  }

  require(id: string): ReminderRow {
    const row = this.get(id);
    if (!row) throw new ReminderNotFoundError(id);
    return row;
  }

  create(input: ReminderInput, origin: ReminderChange["origin"] = "local"): ReminderRow {
    const title = input.title.trim();
    if (!title) throw new ReminderInputError("A reminder needs a title");
    const ts = nowIso();
    const { listSlug, projectId } = this.resolveListAndProject(input.listSlug ?? null, input.projectId ?? null);
    // A proposal can outlive its message (retention or ignoring a chat).
    const source = input.sourceMessageId && input.sourceConversationId
      ? this.database.sqlite.prepare(`
          SELECT c.id, m.id AS messageId FROM conversations c
          LEFT JOIN messages m ON m.conversation_id = c.id AND m.id = ? AND m.role = 'member'
          WHERE c.id = ?
        `).get(input.sourceMessageId, input.sourceConversationId) as { id: string; messageId: string | null } | undefined
      : undefined;
    const row: ReminderRow = {
      id: newId("rem"),
      title,
      notes: input.notes?.trim() ?? "",
      dueAt: normalizeDueAt(input.dueAt),
      status: "pending",
      recurrence: input.recurrence ?? "none",
      listSlug,
      source: input.source ?? "me",
      sourceLabel: input.sourceLabel ?? null,
      goalId: input.goalId ?? null,
      projectId,
      sourceConversationId: (input.sourceMessageId ? source?.id : input.sourceConversationId) ?? null,
      sourceMessageId: source?.messageId ?? null,
      contactId: input.contactId ?? null,
      notifiedAt: null,
      completedAt: null,
      taskHref: null,
      taskEtag: null,
      taskSyncedHash: null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(reminders).values(row).run();
    this.notify({ kind: "created", reminderId: row.id, origin });
    return row;
  }

  list(filter: ReminderFilter = {}): ReminderRow[] {
    const conditions: SQL[] = [];
    const status = filter.status ?? "all";
    if (status === "open") conditions.push(inArray(reminders.status, OPEN_STATUSES));
    else if (status !== "all") conditions.push(eq(reminders.status, status));
    if (filter.listSlug === null) conditions.push(sql`${reminders.listSlug} IS NULL`);
    else if (filter.listSlug !== undefined) conditions.push(eq(reminders.listSlug, filter.listSlug));
    if (filter.projectId) conditions.push(eq(reminders.projectId, filter.projectId));
    if (filter.contactId) conditions.push(sql`(${reminders.sourceConversationId} IS NOT NULL OR ${reminders.contactId} IS NOT NULL)`);
    if (filter.dueBefore) conditions.push(lte(reminders.dueAt, normalizeDueAt(filter.dueBefore)!));
    if (filter.dated === true) conditions.push(isNotNull(reminders.dueAt));
    if (filter.dated === false) conditions.push(sql`${reminders.dueAt} IS NULL`);
    const base = this.database.db.select().from(reminders);
    const query = conditions.length > 0 ? base.where(and(...conditions)) : base;
    const ordered =
      status === "done"
        ? query.orderBy(desc(reminders.completedAt), desc(reminders.updatedAt))
        : // Dated first (soonest first), then undated (newest first)
          query.orderBy(sql`${reminders.dueAt} IS NULL`, asc(reminders.dueAt), desc(reminders.createdAt));
    const limit = filter.limit ?? 100;
    const text = filter.query?.trim().toLowerCase();
    if (!filter.contactId && !text) return this.withSenders(ordered.limit(limit).all());
    // Apply the limit after matching current CardDAV names, including older DM reminders.
    return this.withSenders(ordered.all()).filter((r) =>
      (!filter.contactId || r.contactId === filter.contactId) &&
      (!text || [r.title, r.notes, r.sourceLabel].some((s) => s?.toLowerCase().includes(text)))
    ).slice(0, limit);
  }

  /** Open reminders whose due time has come (the scheduler pings them). */
  getDue(referenceIso: string = nowIso()): ReminderRow[] {
    return this.withSenders(this.database.db
      .select()
      .from(reminders)
      .where(and(eq(reminders.status, "pending"), isNotNull(reminders.dueAt), lte(reminders.dueAt, referenceIso)))
      .orderBy(asc(reminders.dueAt))
      .all());
  }

  markNotified(id: string): ReminderRow | null {
    const ts = nowIso();
    this.database.db
      .update(reminders)
      .set({ status: "notified", notifiedAt: ts, updatedAt: ts })
      .where(eq(reminders.id, id))
      .run();
    const row = this.get(id);
    if (row) this.notify({ kind: "notified", reminderId: id, origin: "local" });
    return row;
  }

  update(id: string, patch: ReminderPatch, origin: ReminderChange["origin"] = "local"): ReminderRow {
    const existing = this.require(id);
    const set: Partial<ReminderRow> = { updatedAt: nowIso() };
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (!title) throw new ReminderInputError("A reminder needs a title");
      set.title = title;
    }
    if (patch.notes !== undefined) set.notes = patch.notes.trim();
    if (patch.recurrence !== undefined) set.recurrence = patch.recurrence;
    if (patch.listSlug !== undefined || patch.projectId !== undefined) {
      // Moving to a project's list makes it that project's, and the other way round
      const resolved = this.resolveListAndProject(
        patch.listSlug !== undefined ? patch.listSlug : patch.projectId !== undefined ? null : existing.listSlug,
        patch.projectId !== undefined ? patch.projectId : patch.listSlug !== undefined ? null : existing.projectId
      );
      set.listSlug = resolved.listSlug;
      set.projectId = resolved.projectId;
    }
    if (patch.dueAt !== undefined) {
      const dueAt = normalizeDueAt(patch.dueAt);
      set.dueAt = dueAt;
      // A new time means a new ping
      if (dueAt !== existing.dueAt && existing.status === "notified") {
        set.status = "pending";
        set.notifiedAt = null;
      }
    }
    this.database.db.update(reminders).set(set).where(eq(reminders.id, id)).run();
    this.notify({ kind: "updated", reminderId: id, origin });
    return this.require(id);
  }

  /**
   * Marks a reminder done. A recurring one with a date gets its next occurrence as a new
   * reminder, which takes over the phone task (one repeating task on the phone).
   */
  complete(id: string, origin: ReminderChange["origin"] = "local"): { completed: ReminderRow; nextReminder: ReminderRow | null } {
    const existing = this.require(id);
    if (existing.status === "done") return { completed: existing, nextReminder: null };
    const ts = nowIso();
    this.database.db
      .update(reminders)
      .set({ status: "done", completedAt: ts, updatedAt: ts })
      .where(eq(reminders.id, id))
      .run();

    let nextReminder: ReminderRow | null = null;
    const nextDue = existing.dueAt
      ? advanceRecurrence(existing.dueAt, existing.recurrence as ReminderRecurrence)
      : null;
    if (nextDue) {
      const next: ReminderRow = {
        ...existing,
        id: newId("rem"),
        dueAt: nextDue,
        status: "pending",
        notifiedAt: null,
        completedAt: null,
        createdAt: ts,
        updatedAt: ts,
      };
      this.database.db.insert(reminders).values(next).run();
      if (existing.taskHref) {
        this.database.db
          .update(reminders)
          .set({ taskHref: null, taskEtag: null, taskSyncedHash: null })
          .where(eq(reminders.id, id))
          .run();
      }
      nextReminder = this.require(next.id);
    }
    this.notify({ kind: "completed", reminderId: id, origin });
    return { completed: this.require(id), nextReminder };
  }

  reopen(id: string, origin: ReminderChange["origin"] = "local"): ReminderRow {
    const existing = this.require(id);
    if (isOpenReminder(existing)) return existing;
    this.database.db
      .update(reminders)
      .set({ status: "pending", completedAt: null, notifiedAt: null, updatedAt: nowIso() })
      .where(eq(reminders.id, id))
      .run();
    this.notify({ kind: existing.status === "cancelled" ? "restored" : "reopened", reminderId: id, origin });
    return this.require(id);
  }

  /** Moves the due time minutes after now (or after the due time when that is later). */
  snooze(id: string, minutes: number): ReminderRow {
    const existing = this.require(id);
    const due = existing.dueAt ? new Date(existing.dueAt).getTime() : Date.now();
    const base = Math.max(Date.now(), Number.isNaN(due) ? Date.now() : due);
    return this.snoozeUntil(id, new Date(base + minutes * 60_000).toISOString());
  }

  snoozeUntil(id: string, dueAtIso: string): ReminderRow {
    const existing = this.require(id);
    const dueAt = normalizeDueAt(dueAtIso);
    if (!dueAt) throw new ReminderInputError("Snooze needs a time");
    this.database.db
      .update(reminders)
      .set({
        dueAt,
        status: existing.status === "done" || existing.status === "cancelled" ? existing.status : "pending",
        notifiedAt: null,
        updatedAt: nowIso(),
      })
      .where(eq(reminders.id, id))
      .run();
    this.notify({ kind: "updated", reminderId: id, origin: "local" });
    return this.require(id);
  }

  /** Deletes a reminder (kept as cancelled, so restore() can undo it; the phone task is removed). */
  delete(id: string, origin: ReminderChange["origin"] = "local"): ReminderRow {
    this.require(id);
    this.database.db
      .update(reminders)
      .set({ status: "cancelled", updatedAt: nowIso() })
      .where(eq(reminders.id, id))
      .run();
    this.notify({ kind: "deleted", reminderId: id, origin });
    return this.require(id);
  }

  restore(id: string): ReminderRow {
    return this.reopen(id);
  }

  /** Lists that hold open reminders, with counts (null = default list). */
  listsInUse(): Array<{ listSlug: string | null; open: number }> {
    const rows = this.database.db
      .select({ listSlug: reminders.listSlug, open: sql<number>`count(*)` })
      .from(reminders)
      .where(inArray(reminders.status, OPEN_STATUSES))
      .groupBy(reminders.listSlug)
      .all();
    return rows.map((r) => ({ listSlug: r.listSlug, open: Number(r.open) }));
  }

  /** Latest change time of any reminder: lets another process (stdio MCP) be noticed. */
  lastUpdatedAt(): string | null {
    const row = this.database.db
      .select({ at: sql<string | null>`max(${reminders.updatedAt})` })
      .from(reminders)
      .get();
    return row?.at ?? null;
  }
}
