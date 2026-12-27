import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, inArray, isNotNull, lte, sql, type SQL } from "drizzle-orm";
import { reminderRecurrence, type ReminderRecurrence } from "../contracts/reminder.js";
import type { ToroDatabase } from "../db/client.js";
import { chatExclusions, conversations, goals, messages, projects, reminders, type ReminderRow } from "../db/schema.js";
import { categoryKey, normalizeCategories, selectCategories } from "./categories.js";
import { AppError, InvalidInputError, NotFoundError } from "../utils/errors.js";
import { newId, nowIso } from "../utils/ids.js";
import { senderLabel, type ChatMessage, type SenderContactService } from "./sender-contact.service.js";
import type { ConversationService } from "./conversation.service.js";

/**
 * Edoardo's reminders, i.e. his TODOs: a title, an optional due time (Toro pings on Telegram
 * when it is due), categories, and where it came from. The Telegram board, the REST API and the
 * MCP/brain tools all go through this service; every change is announced to listeners
 * (the board redraws, the CalDAV sync pushes it to the phone).
 */

type ReminderStatus = "pending" | "notified" | "done" | "cancelled";
export type { ReminderRecurrence };
/** me = Edoardo in a Telegram chat with Toro · app = his phone's task app · toro = proposed by Toro */
export type ReminderSource = "me" | "app" | "toro" | "whatsapp" | "telegram" | "email" | "api" | "mcp";
/** "open" = pending or notified (not done, not deleted) */
export type ReminderStatusFilter = ReminderStatus | "open" | "all";

export const REMINDER_RECURRENCES: readonly ReminderRecurrence[] = reminderRecurrence.options;
export const OPEN_STATUSES: ReminderStatus[] = ["pending", "notified"];

interface ReminderInput {
  title: string;
  /** ISO-8601; null/undefined = no date */
  dueAt?: string | null;
  notes?: string;
  recurrence?: ReminderRecurrence;
  categories?: string[];
  /** Legacy primary category */
  listSlug?: string | null;
  projectId?: string | null;
  goalId?: string | null;
  source?: ReminderSource;
  sourceLabel?: string | null;
  sourceConversationId?: string | null;
  sourceMessageId?: string | null;
  contactId?: string | null;
}

interface ReminderPatch {
  title?: string;
  /** null removes the date */
  dueAt?: string | null;
  notes?: string;
  recurrence?: ReminderRecurrence;
  categories?: string[];
  listSlug?: string | null;
  projectId?: string | null;
  goalId?: string | null;
}

interface ReminderFilter {
  status?: ReminderStatusFilter;
  contactId?: string;
  category?: string | null;
  /** Legacy category filter */
  listSlug?: string | null;
  projectId?: string;
  /** Only reminders due before this ISO time (undated ones excluded) */
  dueBefore?: string;
  /** true = only dated, false = only undated */
  dated?: boolean;
  query?: string;
  limit?: number;
}

type ReminderChangeKind = "created" | "updated" | "completed" | "reopened" | "deleted" | "restored" | "notified" | "external";

export interface ReminderChange {
  kind: ReminderChangeKind;
  reminderId: string | null;
  /** local = made in this process by Edoardo/Toro; sync = applied from the phone by the CalDAV sync */
  origin: "local" | "sync";
}

/** Bad input (empty title, unreadable date, unknown project or goal): a 400 over the API */
export class ReminderInputError extends InvalidInputError {}

class ReminderNotFoundError extends NotFoundError {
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
  return nextOccurrence(isoDate, recurrence, after, null)?.dueAt ?? null;
}

// Count local calendar days so a change of UTC offset doesn't shift the reminder's wall time.
function localDay(date: Date): number {
  return Math.floor((date.getTime() - date.getTimezoneOffset() * 60_000) / 86_400_000);
}

function nextOccurrence(isoDate: string, recurrence: ReminderRecurrence, after: number, anchor: number | null) {
  if (recurrence === "none") return null;
  const start = new Date(isoDate);
  const reference = new Date(after);
  if (Number.isNaN(start.getTime()) || Number.isNaN(reference.getTime())) return null;

  // Jump directly to the current period, always advancing at least once for early completions.
  const day = recurrence === "monthly" ? anchor ?? start.getDate() : null;
  const interval = recurrence === "weekly" ? 7 : 1;
  const elapsed = day !== null
    ? (reference.getFullYear() - start.getFullYear()) * 12 + reference.getMonth() - start.getMonth()
    : Math.floor((localDay(reference) - localDay(start)) / interval);
  const occurrence = (period: number) => {
    const date = new Date(start);
    if (day !== null) {
      const month = start.getMonth() + period;
      const end = new Date(start);
      end.setMonth(month + 1, 0);
      date.setMonth(month, Math.min(day, end.getDate()));
    } else {
      date.setDate(start.getDate() + period * interval);
    }
    return date;
  };
  const period = Math.max(1, elapsed);
  let next = occurrence(period);
  if (next.getTime() <= after) next = occurrence(period + 1);
  return { dueAt: next.toISOString(), anchor: day !== null && day > next.getDate() ? day : null };
}

export function isOpenReminder(r: Pick<ReminderRow, "status">): boolean {
  return r.status === "pending" || r.status === "notified";
}

/** Legacy alias for a project's task category. */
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
  const source: ReminderSource =
    conversation.source === "whatsapp" || conversation.source === "email" ? conversation.source : "telegram";
  const platform = { whatsapp: "WhatsApp", email: "Email", telegram: "Telegram" }[source];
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
  if (!message || !chat || message.role !== "member" || !["telegram_user", "whatsapp", "email"].includes(chat.source)) {
    throw new ReminderInputError("Choose a stored incoming WhatsApp, Telegram or email message.");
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
    categories: Array.isArray(payload.categories) ? payload.categories.filter((s): s is string => typeof s === "string") : [],
    listSlug: str(payload.listSlug),
    projectId: str(payload.projectId),
    source: (str(payload.source) as ReminderSource | null) ?? "toro",
    sourceLabel: str(payload.sourceLabel),
    sourceConversationId: str(payload.sourceConversationId),
    sourceMessageId: str(payload.sourceMessageId),
    contactId: str(payload.contactId),
  };
}

/** What the owner reads before he approves a proposed reminder. */
export function reminderProposalPreview(payload: Record<string, unknown>): string {
  const { dueAt, recurrence } = reminderInputFromPayload(payload);
  const when = [dueAt, recurrence !== "none" && `repeats ${recurrence}`].filter(Boolean).join(", ");
  return `TODO${when ? ` (${when})` : ""}: ${String(payload.title)}`;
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

  private classification(input: ReminderPatch, current?: ReminderRow) {
    if (input.categories !== undefined && (!Array.isArray(input.categories) || !input.categories.every((v) => typeof v === "string"))) {
      throw new ReminderInputError("categories must be an array of strings");
    }
    const { categories, slug, projectId } = selectCategories(this.database.sqlite, "task",
      { categories: input.categories, slug: input.listSlug, projectId: input.projectId },
      current && { categories: current.categories, slug: current.listSlug, projectId: current.projectId }
    );
    // Clearing the project of a saved reminder means no project. A category that is also the name of another
    // project stays a category. A new reminder has nothing to clear, so its categories can still choose one.
    if (current && input.projectId === null) {
      return { categories, listSlug: categories[0] ? categoryKey(categories[0]) : null, projectId: null };
    }
    return { categories, listSlug: slug, projectId };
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

  /**
   * A project can be removed while a chat, the board or a waiting proposal still holds its id. The reminder
   * would then lose its project without anyone noticing.
   */
  requireProject(id: string): void {
    if (!this.database.db.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).get()) {
      throw new ReminderInputError("Unknown project. It may have been removed.");
    }
  }

  /** Without this check SQLite answers "FOREIGN KEY constraint failed". */
  private checkGoal(id: string | null | undefined): void {
    if (id == null) return;
    if (!this.database.db.select({ id: goals.id }).from(goals).where(eq(goals.id, id)).get()) {
      throw new ReminderInputError("Unknown goal. Use an id from list_goals.");
    }
  }

  /**
   * Refuses a contact id that nobody knows. Contacts live in the address book, not in this database, and its
   * cached copy can miss a new one: it is read again before refusing. A contact that a saved reminder carries
   * needs no address book, so it stays valid after its card is deleted and while the server is offline.
   */
  async requireContact(id: string): Promise<void> {
    const known = () => this.senders?.has(id) ||
      this.database.db.select({ id: reminders.id }).from(reminders).where(eq(reminders.contactId, id)).get() !== undefined;
    if (known()) return;
    const answered = await this.senders?.refresh();
    if (known()) return;
    if (!answered) throw new AppError("The address book cannot be reached, so this contact cannot be checked.", 503);
    throw new ReminderInputError("Unknown contact. Use an id from search_contacts.");
  }

  create(input: ReminderInput, origin: ReminderChange["origin"] = "local"): ReminderRow {
    const title = input.title.trim();
    if (!title) throw new ReminderInputError("A reminder needs a title");
    if (input.projectId != null) this.requireProject(input.projectId);
    this.checkGoal(input.goalId);
    const ts = nowIso();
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
      ...this.classification(input),
      source: input.source ?? "me",
      sourceLabel: input.sourceLabel ?? null,
      goalId: input.goalId ?? null,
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
    // An unknown project is an error (D2), not a project without reminders
    if (filter.projectId !== undefined) this.requireProject(filter.projectId);
    const conditions: SQL[] = [];
    const status = filter.status ?? "all";
    if (status === "open") conditions.push(inArray(reminders.status, OPEN_STATUSES));
    else if (status !== "all") conditions.push(eq(reminders.status, status));
    const category = filter.category !== undefined ? filter.category : projectSlugOfList(filter.listSlug) ?? filter.listSlug;
    if (category === null || category === "") conditions.push(sql`json_array_length(${reminders.categories}) = 0`);
    else if (category) conditions.push(sql`EXISTS (SELECT 1 FROM json_each(${reminders.categories}) WHERE category_key(value) = ${categoryKey(category)})`);
    if (filter.projectId !== undefined) conditions.push(eq(reminders.projectId, filter.projectId));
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
      (!text || [r.title, r.notes, r.sourceLabel, ...r.categories].some((s) => s?.toLowerCase().includes(text)))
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

  markNotified(id: string, expectedDueAt?: string): ReminderRow | null {
    const ts = nowIso();
    // Earlier deliveries can take longer than a poll interval. Claim only the
    // occurrence we selected, even when another process has edited it.
    const row = this.database.db
      .update(reminders)
      .set({ status: "notified", notifiedAt: ts, updatedAt: ts })
      .where(and(eq(reminders.id, id), eq(reminders.status, "pending"),
        expectedDueAt === undefined ? undefined : eq(reminders.dueAt, expectedDueAt)))
      .returning().get();
    if (!row) return null;
    this.notify({ kind: "notified", reminderId: id, origin: "local" });
    return this.withSenders([row])[0];
  }

  update(id: string, patch: ReminderPatch, origin: ReminderChange["origin"] = "local"): ReminderRow {
    const existing = this.require(id);
    if (patch.projectId != null) this.requireProject(patch.projectId);
    const set: Partial<ReminderRow> = { updatedAt: nowIso() };
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (!title) throw new ReminderInputError("A reminder needs a title");
      set.title = title;
    }
    if (patch.notes !== undefined) set.notes = patch.notes.trim();
    if (patch.recurrence !== undefined) set.recurrence = patch.recurrence;
    if (patch.goalId !== undefined) {
      this.checkGoal(patch.goalId);
      set.goalId = patch.goalId;
    }
    // The sync sends the categories with every edit. The same ones must not link a project that was cleared.
    const sameCategories = origin === "sync" && patch.categories !== undefined &&
      isDeepStrictEqual(normalizeCategories(patch.categories), existing.categories);
    if ((patch.categories !== undefined && !sameCategories) || patch.listSlug !== undefined || patch.projectId !== undefined) {
      Object.assign(set, this.classification(patch, existing));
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
    // Completing a recurring task and handing off its DAV identity are one write.
    const result = this.database.sqlite.transaction(() => {
      const existing = this.require(id);
      if (existing.status === "done") return { completed: existing, nextReminder: null, changed: false };
      const nextReminder = this.finishOccurrence(existing);
      return { completed: this.require(id), nextReminder, changed: true };
    }).immediate();
    if (result.changed) this.notify({ kind: "completed", reminderId: id, origin });
    return { completed: result.completed, nextReminder: result.nextReminder };
  }

  private finishOccurrence(existing: ReminderRow): ReminderRow | null {
    const { id } = existing;
    const ts = nowIso();
    const { anchor } = this.database.db
      .update(reminders)
      .set({ status: "done", completedAt: ts, updatedAt: ts })
      .where(eq(reminders.id, id))
      .returning({ anchor: sql<number | null>`monthly_anchor_day`.mapWith(Number) }).get()!;

    let nextReminder: ReminderRow | null = null;
    const occurrence = existing.dueAt
      ? nextOccurrence(existing.dueAt, existing.recurrence as ReminderRecurrence, Date.now(), anchor)
      : null;
    if (occurrence) {
      const next: ReminderRow = {
        ...existing,
        id: newId("rem"),
        dueAt: occurrence.dueAt,
        status: "pending",
        notifiedAt: null,
        completedAt: null,
        createdAt: ts,
        updatedAt: ts,
      };
      this.database.db.insert(reminders).values(next).run();
      if (occurrence.anchor !== null) {
        this.database.sqlite.prepare("UPDATE reminders SET monthly_anchor_day = ? WHERE id = ?")
          .run(occurrence.anchor, next.id);
      }
      if (existing.taskHref) {
        this.database.db
          .update(reminders)
          .set({ taskHref: null, taskEtag: null, taskSyncedHash: null })
          .where(eq(reminders.id, id))
          .run();
      }
      nextReminder = this.require(next.id);
    }
    return nextReminder;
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

  /** Each open task is counted once in every category it belongs to. */
  categoriesInUse(): Array<{ name: string | null; open: number }> {
    return this.database.sqlite.prepare(`
      SELECT min(j.value) AS name, count(*) AS open
      FROM reminders r LEFT JOIN json_each(r.categories_json) j
      WHERE r.status IN ('pending', 'notified')
      GROUP BY CASE WHEN j.value IS NOT NULL THEN category_key(j.value) END
      ORDER BY name COLLATE NOCASE
    `).all() as Array<{ name: string | null; open: number }>;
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
