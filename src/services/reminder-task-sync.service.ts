import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { reminders, type ReminderRow } from "../db/schema.js";
import type { Logger } from "../utils/logger.js";
import { collectionSlug, type CalendarService } from "./calendar.service.js";
import { DavError, sameHref, type DavCollection, type DavObject } from "./dav/dav-client.js";
import { buildTask, objectFileName, parseTask, type TaskData } from "./dav/icalendar.js";
import { displayNameForNewList } from "./reminder-lists.js";
import { isOpenReminder, type ReminderRecurrence, type ReminderService } from "./reminder.service.js";

/**
 * Two-way sync between Toro reminders (TODOs) and the task lists on the CalDAV server,
 * i.e. the task app on Edoardo's phone.
 *
 * - Every open reminder is a task in its list (default list, a project's list, or any other).
 * - Completing, moving, renaming or deleting the task on the phone updates the reminder.
 * - A task added on the phone in any list becomes a reminder (with or without a due time).
 * - A recurring reminder is one repeating task: completing it moves it to the next occurrence.
 *
 * Remote changes are seen through ETags, local ones through a hash of the synced fields.
 * When both changed since the last sync the newer edit wins (task LAST-MODIFIED vs updatedAt).
 *
 * Cost: a sync first compares the lists' ctags and the reminders' last update time; only when
 * one changed are the lists downloaded. Local changes sync right away (change events), phone
 * changes as soon as Radicale writes them (watching its storage folder), or at the next check.
 */

interface SyncedFields {
  title: string;
  notes: string;
  due: string;
  done: boolean;
  recurrence: ReminderRecurrence;
}

export interface ReminderTaskSyncReport {
  skipped: boolean;
  pulled: number;
  imported: number;
  cancelled: number;
  pushed: number;
  created: number;
  moved: number;
  deleted: number;
  errors: string[];
}

interface RemoteTask extends DavObject {
  list: DavCollection;
}

function isoSeconds(value: string | null): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  d.setUTCMilliseconds(0);
  return d.toISOString();
}

function fieldsOfReminder(r: ReminderRow): SyncedFields {
  return {
    title: r.title,
    notes: r.notes ?? "",
    due: isoSeconds(r.dueAt),
    done: r.status === "done",
    recurrence: r.recurrence as ReminderRecurrence,
  };
}

function fieldsOfTask(t: TaskData): SyncedFields {
  return {
    title: t.title,
    notes: t.notes,
    due: isoSeconds(t.due),
    done: t.status === "completed",
    recurrence: t.recurrence,
  };
}

export function hashFields(fields: SyncedFields): string {
  return createHash("sha1").update(JSON.stringify(fields)).digest("hex");
}

function emptyReport(skipped = false): ReminderTaskSyncReport {
  return { skipped, pulled: 0, imported: 0, cancelled: 0, pushed: 0, created: 0, moved: 0, deleted: 0, errors: [] };
}

function changedCount(r: ReminderTaskSyncReport): number {
  return r.pulled + r.imported + r.cancelled + r.pushed + r.created + r.moved + r.deleted;
}

export interface ReminderTaskSyncOptions {
  intervalMs: number;
  /** Slug of the default list (reminders with listSlug null live there) */
  defaultListSlug: string;
  /** Radicale storage folder to watch for instant phone changes (optional) */
  watchDir?: string;
}

export class ReminderTaskSyncService {
  private timer: NodeJS.Timeout | null = null;
  private watcher: FSWatcher | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private running: Promise<ReminderTaskSyncReport> | null = null;
  private again = false;
  private dirty = true;
  private lastError: string | null = null;
  private lastCtags: string | null = null;
  private lastLocalStamp: string | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly database: ToroDatabase,
    private readonly reminderService: ReminderService,
    private readonly calendarService: CalendarService,
    private readonly logger: Logger,
    private readonly options: ReminderTaskSyncOptions
  ) {}

  start(): void {
    if (this.timer) return;
    // Local edits (Telegram buttons, tools, API) go to the phone right away
    this.unsubscribe = this.reminderService.onChange((change) => {
      if (change.origin === "local" && change.kind !== "notified") this.requestSync();
    });
    this.timer = setInterval(() => void this.syncNow().catch(() => undefined), this.options.intervalMs);
    this.startWatching();
    void this.syncNow({ force: true }).catch(() => undefined);
    this.logger.info(
      { intervalMs: this.options.intervalMs, watch: this.options.watchDir ?? null },
      "[tasks] Reminder <-> phone task sync started"
    );
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private startWatching(): void {
    const dir = this.options.watchDir;
    if (!dir) return;
    try {
      this.watcher = watch(dir, { recursive: true }, (_event, filename) => {
        // Radicale's own cache/lock files change on reads too: only real items count
        if (!filename || /\.Radicale\./.test(String(filename))) return;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          this.watchTimer = null;
          this.requestSync();
        }, 1500);
      });
      this.watcher.on("error", (err) => this.logger.warn({ err: String(err) }, "[tasks] Stopped watching Radicale storage"));
    } catch (err) {
      this.logger.warn({ err: String(err), dir }, "[tasks] Cannot watch Radicale storage: phone changes arrive at the next check");
    }
  }

  /** Sync soon (something changed); coalesces with a running sync. */
  requestSync(): void {
    this.dirty = true;
    if (this.running) {
      this.again = true;
      return;
    }
    setTimeout(() => void this.syncNow().catch(() => undefined), 300);
  }

  async syncNow(options: { force?: boolean } = {}): Promise<ReminderTaskSyncReport> {
    if (options.force) this.dirty = true;
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.runSync()
      .then((report) => {
        if (this.lastError) this.logger.info("[tasks] Phone sync working again");
        this.lastError = null;
        if (changedCount(report) > 0 || report.errors.length > 0) {
          this.logger.info({ report }, "[tasks] Reminder sync done");
        }
        return report;
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        // Log a failing server once, not every check
        if (message !== this.lastError) this.logger.warn({ err: message }, "[tasks] Reminder sync failed");
        this.lastError = message;
        this.dirty = true;
        throw err;
      })
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.requestSync();
        }
      });
    return this.running;
  }

  private setLink(id: string, link: { taskHref?: string | null; taskEtag?: string | null; taskSyncedHash?: string | null }): void {
    this.database.db.update(reminders).set(link).where(eq(reminders.id, id)).run();
  }

  private clearLink(id: string): void {
    this.setLink(id, { taskHref: null, taskEtag: null, taskSyncedHash: null });
  }

  private async taskLists(): Promise<DavCollection[]> {
    return (await this.calendarService.listCollections(true)).filter((c) => c.components.includes("VTODO"));
  }

  private ctagKey(lists: DavCollection[]): string {
    return lists
      .map((l) => `${l.href}=${l.ctag ?? Math.random()}`)
      .sort()
      .join("|");
  }

  private async runSync(): Promise<ReminderTaskSyncReport> {
    await this.calendarService.ensureReminderList();
    let lists = await this.taskLists();
    const localStamp = this.reminderService.lastUpdatedAt();
    const ctags = this.ctagKey(lists);
    if (!this.dirty && ctags === this.lastCtags && localStamp === this.lastLocalStamp) return emptyReport(true);
    const externalLocalChange = this.lastLocalStamp !== null && localStamp !== this.lastLocalStamp && !this.dirty;
    this.dirty = false;

    const report = emptyReport();
    const remote: RemoteTask[] = [];
    for (const list of lists) {
      for (const obj of await this.calendarService.listTaskObjects(list)) remote.push({ ...obj, list });
    }
    const findRemote = (href: string) => remote.find((o) => sameHref(o.href, href));
    const slugOfList = (list: DavCollection) => {
      const slug = collectionSlug(list);
      return slug === this.options.defaultListSlug ? null : slug;
    };

    // ---- 1. Pull what changed on the phone
    for (const r of this.database.db.select().from(reminders).where(isNotNull(reminders.taskHref)).all()) {
      try {
        this.pullOne(r, findRemote(r.taskHref!), slugOfList, report);
      } catch (err) {
        report.errors.push(`pull ${r.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // ---- 2. Tasks added on the phone become reminders
    const linkedNow = this.database.db.select().from(reminders).where(isNotNull(reminders.taskHref)).all();
    for (const obj of remote) {
      if (linkedNow.some((r) => sameHref(r.taskHref!, obj.href))) continue;
      try {
        this.importOne(obj, slugOfList(obj.list), report);
      } catch (err) {
        report.errors.push(`import ${obj.href}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // ---- 3. Push what changed in Toro
    for (const r of this.database.db.select().from(reminders).where(isNotNull(reminders.taskHref)).all()) {
      try {
        const obj = findRemote(r.taskHref!);
        const target = (r.listSlug ?? this.options.defaultListSlug) !== collectionSlug(obj?.list ?? { href: r.taskHref!.replace(/[^/]+$/, "") });
        if (target && isOpenReminder(r)) await this.moveRemote(r, obj, lists, report);
        else await this.pushOne(r, obj, report);
      } catch (err) {
        report.errors.push(`push ${r.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const unlinkedOpen = this.database.db
      .select()
      .from(reminders)
      .where(and(isNull(reminders.taskHref), inArray(reminders.status, ["pending", "notified"])))
      .all();
    for (const r of unlinkedOpen) {
      try {
        const list = await this.listFor(r.listSlug, lists);
        if (!lists.includes(list)) lists = [...lists, list];
        await this.createRemote(r, list, report);
      } catch (err) {
        report.errors.push(`create ${r.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Remember the state after our own writes, so they do not trigger another download
    const wrote = report.pushed + report.created + report.moved + report.deleted > 0;
    this.lastCtags = wrote ? this.ctagKey(await this.taskLists()) : ctags;
    this.lastLocalStamp = this.reminderService.lastUpdatedAt();
    if (externalLocalChange || report.pulled + report.imported + report.cancelled > 0) {
      // Rows changed outside this process's events (phone, stdio MCP): let the board redraw
      this.reminderService.notify({ kind: "external", reminderId: null, origin: "sync" });
    }
    return report;
  }

  /** The server list for a reminder's list slug, created when it does not exist yet. */
  private async listFor(listSlug: string | null, lists: DavCollection[]): Promise<DavCollection> {
    const slug = listSlug ?? this.options.defaultListSlug;
    const found = lists.find((l) => collectionSlug(l) === slug);
    if (found) return found;
    if (slug === this.options.defaultListSlug) return this.calendarService.ensureReminderList();
    const homes = await this.calendarService.client.discoverHomes();
    const href = `${homes.calendar.replace(/\/*$/, "/")}${encodeURIComponent(slug)}/`;
    await this.calendarService.client.makeCalendar(href, displayNameForNewList(slug), ["VTODO"]);
    this.calendarService.invalidate();
    const created = (await this.taskLists()).find((l) => collectionSlug(l) === slug);
    if (!created) throw new Error(`Could not create the task list "${slug}"`);
    this.logger.info({ list: created.displayName }, "[tasks] Created task list on the phone server");
    return created;
  }

  private pullOne(
    r: ReminderRow,
    obj: RemoteTask | undefined,
    slugOfList: (list: DavCollection) => string | null,
    report: ReminderTaskSyncReport
  ): void {
    if (!obj) {
      // Deleted on the phone (or moved to another list: it comes back as a new task)
      if (isOpenReminder(r)) {
        this.reminderService.delete(r.id, "sync");
        report.cancelled++;
      }
      this.clearLink(r.id);
      return;
    }
    if (obj.etag && obj.etag === r.taskEtag) return;

    const task = parseTask(obj.data);
    if (!task) return;

    // Deleted in Toro: the push step removes the task, whatever changed on it
    if (r.status === "cancelled") {
      this.setLink(r.id, { taskEtag: obj.etag });
      return;
    }

    const localChanged = Boolean(r.taskSyncedHash) && hashFields(fieldsOfReminder(r)) !== r.taskSyncedHash;
    if (localChanged) {
      const remoteTime = task.lastModified ? Date.parse(task.lastModified) : 0;
      if (Date.parse(r.updatedAt) > remoteTime) {
        // Toro's edit is newer: keep it, the push step overwrites the task
        this.setLink(r.id, { taskEtag: obj.etag });
        return;
      }
    }

    report.pulled++;
    if (task.status === "cancelled") {
      if (isOpenReminder(r)) {
        this.reminderService.delete(r.id, "sync");
        report.cancelled++;
      }
      this.clearLink(r.id);
      return;
    }

    if (task.status === "completed") {
      if (isOpenReminder(r)) {
        const res = this.reminderService.complete(r.id, "sync");
        // Recurring: the next occurrence now owns the task and gets pushed with its new due time
        const owner = res.nextReminder?.taskHref ? res.nextReminder.id : r.id;
        this.setLink(owner, { taskEtag: obj.etag, taskSyncedHash: hashFields(fieldsOfTask(task)) });
      } else {
        this.setLink(r.id, { taskEtag: obj.etag, taskSyncedHash: hashFields(fieldsOfTask(task)) });
      }
      return;
    }

    // Open task: take title, notes, due time (or none), repetition and list from it
    if (r.status === "done") this.reminderService.reopen(r.id, "sync");
    this.reminderService.update(
      r.id,
      {
        title: task.title || r.title,
        notes: task.notes,
        dueAt: task.due,
        recurrence: task.recurrence,
        listSlug: slugOfList(obj.list),
      },
      "sync"
    );
    // The reminder now matches the task: nothing to push back
    this.setLink(r.id, {
      taskEtag: obj.etag,
      taskSyncedHash: hashFields(fieldsOfReminder(this.reminderService.require(r.id))),
    });
  }

  private importOne(obj: RemoteTask, listSlug: string | null, report: ReminderTaskSyncReport): void {
    const task = parseTask(obj.data);
    if (!task || task.status !== "open") return;

    // The task still names its reminder (e.g. the link was lost): link them again
    if (task.toroReminderId) {
      const known = this.reminderService.get(task.toroReminderId);
      if (known && !known.taskHref) {
        this.setLink(known.id, { taskHref: obj.href, taskEtag: null, taskSyncedHash: hashFields(fieldsOfReminder(known)) });
        return;
      }
    }

    const reminder = this.reminderService.create(
      {
        title: task.title || "(untitled)",
        notes: task.notes,
        dueAt: task.due,
        recurrence: task.recurrence,
        listSlug,
        source: "app",
        sourceLabel: `Phone · ${obj.list.displayName}`,
      },
      "sync"
    );
    this.setLink(reminder.id, {
      taskHref: obj.href,
      taskEtag: obj.etag,
      taskSyncedHash: hashFields(fieldsOfReminder(this.reminderService.require(reminder.id))),
    });
    report.imported++;
  }

  private taskChanges(r: ReminderRow, remoteTask: TaskData | null) {
    const local = fieldsOfReminder(r);
    return {
      title: local.title,
      notes: local.notes,
      due: r.dueAt,
      status: local.done ? ("completed" as const) : ("open" as const),
      // Leave a repetition Toro cannot express (e.g. every 2 weeks) alone unless Toro's changed
      recurrence: remoteTask && remoteTask.recurrence === local.recurrence ? undefined : local.recurrence,
      toroReminderId: r.id,
    };
  }

  private async pushOne(r: ReminderRow, obj: RemoteTask | undefined, report: ReminderTaskSyncReport): Promise<void> {
    if (!obj) return; // vanished between pull and push: handled next sync
    if (r.status === "cancelled") {
      await this.calendarService.client.deleteObject(r.taskHref!, r.taskEtag ?? undefined).catch((err) => {
        if (err instanceof DavError && err.status === 412) return; // changed again: next sync
        throw err;
      });
      this.clearLink(r.id);
      report.deleted++;
      return;
    }

    const localHash = hashFields(fieldsOfReminder(r));
    if (localHash === r.taskSyncedHash) return;

    const remoteTask = parseTask(obj.data);
    const data = buildTask(obj.data, remoteTask?.uid ?? r.id, this.taskChanges(r, remoteTask));
    try {
      const etag = await this.calendarService.client.putObject(r.taskHref!, data, "text/calendar", {
        ifMatch: r.taskEtag ?? obj.etag ?? "*",
      });
      this.setLink(r.id, { taskEtag: etag, taskSyncedHash: localHash });
      report.pushed++;
    } catch (err) {
      if (err instanceof DavError && err.status === 412) return; // edited on the phone meanwhile: next sync
      if (err instanceof DavError && err.status === 404) {
        this.clearLink(r.id);
        return;
      }
      throw err;
    }
  }

  /** Moved to another list in Toro: write it in the new list, then remove it from the old one. */
  private async moveRemote(r: ReminderRow, obj: RemoteTask | undefined, lists: DavCollection[], report: ReminderTaskSyncReport): Promise<void> {
    const list = await this.listFor(r.listSlug, lists);
    const remoteTask = obj ? parseTask(obj.data) : null;
    const uid = remoteTask?.uid ?? r.id;
    const href = `${list.href.replace(/\/*$/, "/")}${objectFileName(uid, "ics")}`;
    const data = buildTask(obj?.data ?? null, uid, { ...this.taskChanges(r, remoteTask), recurrence: r.recurrence as ReminderRecurrence });
    const etag = await this.calendarService.client.putObject(href, data, "text/calendar", { overwrite: true });
    if (r.taskHref) await this.calendarService.client.deleteObject(r.taskHref).catch(() => undefined);
    this.setLink(r.id, { taskHref: href, taskEtag: etag, taskSyncedHash: hashFields(fieldsOfReminder(r)) });
    report.moved++;
  }

  private async createRemote(r: ReminderRow, list: DavCollection, report: ReminderTaskSyncReport): Promise<void> {
    const href = `${list.href.replace(/\/*$/, "/")}${objectFileName(r.id, "ics")}`;
    const local = fieldsOfReminder(r);
    const data = buildTask(null, r.id, {
      title: local.title,
      notes: local.notes,
      due: r.dueAt,
      status: "open",
      recurrence: local.recurrence,
      toroReminderId: r.id,
    });
    try {
      const etag = await this.calendarService.client.putObject(href, data, "text/calendar");
      this.setLink(r.id, { taskHref: href, taskEtag: etag, taskSyncedHash: hashFields(local) });
      report.created++;
    } catch (err) {
      // Already there (e.g. a restored database): link it, the next sync reconciles
      if (err instanceof DavError && err.status === 412) {
        this.setLink(r.id, { taskHref: href, taskEtag: null, taskSyncedHash: hashFields(local) });
        return;
      }
      throw err;
    }
  }
}
