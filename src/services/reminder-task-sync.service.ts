import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { reminders, type ReminderRow } from "../db/schema.js";
import type { Logger } from "../utils/logger.js";
import { errorMessage } from "../utils/text.js";
import { assertCalendarLinks, type CalendarService } from "./calendar.service.js";
import { DavError, hrefKey, indexResources, parsedOnce, type DavCollection, type DavObject } from "./dav/dav-client.js";
import { buildTask, objectFileName, parseTask, plainFrequency, type TaskData } from "./dav/icalendar.js";
import { PhoneSyncLoop, type PhoneSyncOptions } from "./phone-sync-loop.js";
import { isOpenReminder, REMINDER_RECURRENCES, type ReminderRecurrence, type ReminderService } from "./reminder.service.js";

/** Two-way VTODO sync. Categories are fields on the task, including its project. */
interface SyncedFields {
  categories: string[];
  title: string;
  notes: string;
  due: string;
  done: boolean;
  recurrence: ReminderRecurrence;
}

interface ReminderTaskSyncReport {
  skipped: boolean;
  pulled: number;
  imported: number;
  cancelled: number;
  pushed: number;
  created: number;
  deleted: number;
  errors: string[];
}

interface RemoteTask extends DavObject {
  list: DavCollection;
  readonly task: TaskData | null;
}

function isoSeconds(value: string | null): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  d.setUTCMilliseconds(0);
  return d.toISOString();
}

/** Nobody can choose such a value, for example "yearly", in Toro now. Another rule on its task comes from the phone. */
const isOlderRecurrence = (r: ReminderRow) => !REMINDER_RECURRENCES.includes(r.recurrence as ReminderRecurrence);

export function fieldsOfReminder(r: ReminderRow): SyncedFields {
  return {
    categories: r.categories,
    title: r.title,
    notes: r.notes ?? "",
    due: isoSeconds(r.dueAt),
    done: r.status === "done",
    recurrence: r.recurrence as ReminderRecurrence,
  };
}

export function fieldsOfTask(t: TaskData): SyncedFields {
  return {
    categories: t.categories,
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
  return { skipped, pulled: 0, imported: 0, cancelled: 0, pushed: 0, created: 0, deleted: 0, errors: [] };
}

type ReminderTaskSyncOptions = PhoneSyncOptions;

export class ReminderTaskSyncService extends PhoneSyncLoop<ReminderTaskSyncReport> {
  private lastCtag: string | null = null;
  private lastLocalStamp: string | null = null;

  constructor(
    private readonly database: ToroDatabase,
    private readonly reminderService: ReminderService,
    private readonly calendarService: CalendarService,
    logger: Logger,
    options: ReminderTaskSyncOptions
  ) {
    super(logger, options, {
      started: "[tasks] Reminder <-> phone task sync started",
      recovered: "[tasks] Phone sync working again",
      done: "[tasks] Reminder sync done",
      failed: "[tasks] Reminder sync failed",
    });
  }

  protected subscribeLocalChanges(): () => void {
    return this.reminderService.onChange((change) => {
      if (change.origin === "local" && change.kind !== "notified") this.requestSync();
    });
  }

  protected changedCount(r: ReminderTaskSyncReport): number {
    return r.pulled + r.imported + r.cancelled + r.pushed + r.created + r.deleted;
  }

  private setLink(id: string, link: { taskHref?: string | null; taskEtag?: string | null; taskSyncedHash?: string | null }): void {
    this.database.db.update(reminders).set(link).where(eq(reminders.id, id)).run();
  }

  private clearLink(id: string): void {
    this.setLink(id, { taskHref: null, taskEtag: null, taskSyncedHash: null });
  }

  protected async runSync(): Promise<ReminderTaskSyncReport> {
    const calendar = await this.calendarService.primaryCalendar(true);
    const localStamp = this.reminderService.lastUpdatedAt();
    if (!this.dirty && calendar.ctag && calendar.ctag === this.lastCtag && localStamp === this.lastLocalStamp) return emptyReport(true);
    const externalLocalChange = this.lastLocalStamp !== null && localStamp !== this.lastLocalStamp && !this.dirty;
    this.dirty = false;

    const report = emptyReport();
    const remote: RemoteTask[] = (await this.calendarService.listTaskObjects(calendar)).map((obj) => {
      const task = parsedOnce(() => parseTask(obj.data));
      return { ...obj, list: calendar, get task() { return task(); } };
    });
    const findRemote = indexResources(remote);
    const linked = this.database.db.select().from(reminders).where(isNotNull(reminders.taskHref)).all();
    assertCalendarLinks(calendar, linked.map((r) => r.taskHref));

    // ---- 1. Pull what changed on the phone
    const linkedKeys = new Set(linked.map(row => hrefKey(row.taskHref!)));
    const claimed = new Set<string>();
    for (const r of linked) {
      try {
        let obj = findRemote(r.taskHref!);
        if (!obj) {
          // A phone app may rename the resource while keeping X-TORO-REMINDER-ID
          obj = remote.find(
            (o) => !claimed.has(o.href) && !linkedKeys.has(hrefKey(o.href)) && o.task?.toroReminderId === r.id
          );
          if (obj) {
            claimed.add(obj.href);
            this.setLink(r.id, { taskHref: obj.href, taskEtag: null });
            this.pullOne(this.reminderService.require(r.id), obj, report);
            continue;
          }
        }
        this.pullOne(r, obj, report);
      } catch (err) {
        report.errors.push(`pull ${r.id}: ${errorMessage(err)}`);
      }
    }

    // ---- 2. Tasks added on the phone become reminders
    linkedKeys.clear();
    const linkedNow = this.database.db.select({ href: reminders.taskHref }).from(reminders).where(isNotNull(reminders.taskHref)).all();
    for (const row of linkedNow) linkedKeys.add(hrefKey(row.href!));
    for (const obj of remote) {
      if (claimed.has(obj.href) || linkedKeys.has(hrefKey(obj.href))) continue;
      try {
        this.importOne(obj, report);
      } catch (err) {
        report.errors.push(`import ${obj.href}: ${errorMessage(err)}`);
      }
    }

    // Snapshot after synchronous pull/import so external edits arriving during async pushes are not missed
    const syncedLocalStamp = this.reminderService.lastUpdatedAt();

    // ---- 3. Push what changed in Toro
    for (const r of this.database.db.select().from(reminders).where(isNotNull(reminders.taskHref)).all()) {
      try {
        const obj = findRemote(r.taskHref!);
        await this.pushOne(r, obj, report);
      } catch (err) {
        report.errors.push(`push ${r.id}: ${errorMessage(err)}`);
      }
    }
    const unlinkedOpen = this.database.db
      .select()
      .from(reminders)
      .where(and(isNull(reminders.taskHref), inArray(reminders.status, ["pending", "notified"])))
      .all();
    for (const r of unlinkedOpen) {
      try {
        await this.createRemote(r, calendar, report);
      } catch (err) {
        report.errors.push(`create ${r.id}: ${errorMessage(err)}`);
      }
    }

    // A concurrent phone edit during a PUT must be seen at the next check.
    this.lastCtag = report.errors.length ? null : calendar.ctag;
    this.lastLocalStamp = syncedLocalStamp;
    if (externalLocalChange || report.pulled + report.imported + report.cancelled > 0) {
      // Rows changed outside this process's events (phone, stdio MCP): let the board redraw
      this.reminderService.notify({ kind: "external", reminderId: null, origin: "sync" });
    }
    return report;
  }

  private pullOne(
    r: ReminderRow,
    obj: RemoteTask | undefined,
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

    const task = obj.task;
    if (!task) return;
    if (task.invalidDue) throw new Error("Unreadable task due date");

    // Deleted in Toro: the push step removes the task, whatever changed on it
    if (r.status === "cancelled") {
      this.setLink(r.id, { taskEtag: obj.etag });
      return;
    }

    // A value that Toro no longer offers, such as "yearly", reads as "none". Keep it while the task says the same
    const recurrence = plainFrequency(task.rrule) === r.recurrence.toLowerCase() ? undefined : task.recurrence;
    const localChanged = Boolean(r.taskSyncedHash) && hashFields(fieldsOfReminder(r)) !== r.taskSyncedHash;
    if (localChanged) {
      const remoteTime = task.lastModified ? Date.parse(task.lastModified) : 0;
      if (Date.parse(r.updatedAt) > remoteTime) {
        // Toro's edit is newer: keep it, the push step overwrites the task. It cannot have chosen an older repetition
        if (recurrence && isOlderRecurrence(r)) this.reminderService.update(r.id, { recurrence }, "sync");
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
      // What he changed before completing it, also for the next occurrence of a recurring task. The date
      // and the repetition stay: the next occurrence is counted from them.
      this.reminderService.update(
        r.id, { title: task.title || r.title, notes: task.notes, categories: task.categories }, "sync"
      );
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

    // Open task: pull all synced fields including categories
    if (r.status === "done") this.reminderService.reopen(r.id, "sync");
    this.reminderService.update(
      r.id,
      {
        title: task.title || r.title,
        notes: task.notes,
        dueAt: task.due,
        recurrence,
        categories: task.categories,
      },
      "sync"
    );
    // The reminder now matches the task: nothing to push back
    this.setLink(r.id, {
      taskEtag: obj.etag,
      taskSyncedHash: hashFields(fieldsOfReminder(this.reminderService.require(r.id))),
    });
  }

  private importOne(obj: RemoteTask, report: ReminderTaskSyncReport): void {
    const task = obj.task;
    if (!task || task.status === "cancelled") return;

    // The task still names its reminder (e.g. the link was lost): link them again
    if (task.toroReminderId) {
      const known = this.reminderService.get(task.toroReminderId);
      if (known && !known.taskHref) {
        this.setLink(known.id, { taskHref: obj.href, taskEtag: null, taskSyncedHash: hashFields(fieldsOfReminder(known)) });
        this.pullOne(this.reminderService.require(known.id), obj, report);
        return;
      }
    }

    if (task.status !== "open") return;
    const reminder = this.reminderService.create(
      {
        title: task.title || "(untitled)",
        notes: task.notes,
        dueAt: task.due,
        recurrence: task.recurrence,
        categories: task.categories,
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
      title: local.title === remoteTask?.title ? undefined : local.title,
      notes: local.notes === remoteTask?.notes ? undefined : local.notes,
      due: remoteTask && isoSeconds(remoteTask.due) === local.due ? undefined : r.dueAt,
      categories: local.categories,
      status: remoteTask && (remoteTask.status === "completed") === local.done
        ? undefined : local.done ? ("completed" as const) : ("open" as const),
      // Leave a repetition Toro cannot express (e.g. every 2 weeks) alone unless Toro's changed
      recurrence: remoteTask && (isOlderRecurrence(r) || remoteTask.recurrence === local.recurrence) ? undefined : local.recurrence,
      toroReminderId: r.id,
    };
  }

  private async pushOne(r: ReminderRow, obj: RemoteTask | undefined, report: ReminderTaskSyncReport): Promise<void> {
    if (!obj) return; // vanished between pull and push: handled next sync
    if (r.status === "cancelled") {
      try {
        await this.calendarService.client.deleteObject(r.taskHref!, r.taskEtag ?? obj.etag ?? "*");
      } catch (err) {
        if (err instanceof DavError && err.status === 412) {
          this.dirty = true;
          return;
        }
        throw err;
      }
      this.clearLink(r.id);
      report.deleted++;
      return;
    }

    const localHash = hashFields(fieldsOfReminder(r));
    if (localHash === r.taskSyncedHash) return;

    const remoteTask = obj.task;
    if (remoteTask?.invalidDue) return;
    const data = buildTask(obj.data, remoteTask?.uid ?? r.id, this.taskChanges(r, remoteTask));
    try {
      const etag = await this.calendarService.client.putObject(r.taskHref!, data, "text/calendar", {
        ifMatch: r.taskEtag ?? obj.etag ?? "*",
      });
      this.setLink(r.id, { taskEtag: etag, taskSyncedHash: localHash });
      report.pushed++;
    } catch (err) {
      if (err instanceof DavError && err.status === 412) {
        this.dirty = true;
        return; // edited on the phone meanwhile: next sync
      }
      if (err instanceof DavError && err.status === 404) {
        this.clearLink(r.id);
        return;
      }
      throw err;
    }
  }

  private async createRemote(r: ReminderRow, list: DavCollection, report: ReminderTaskSyncReport): Promise<void> {
    const href = `${list.href.replace(/\/*$/, "/")}${objectFileName(r.id, "ics")}`;
    const local = fieldsOfReminder(r);
    const data = buildTask(null, r.id, {
      categories: local.categories,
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
        const obj = await this.calendarService.client.getObject(href);
        if (!obj || parseTask(obj.data)?.uid !== r.id) throw new Error(`Another calendar item occupies ${href}`);
        this.setLink(r.id, { taskHref: href, taskEtag: null, taskSyncedHash: hashFields(local) });
        this.dirty = true;
        return;
      }
      throw err;
    }
  }
}
