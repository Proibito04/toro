import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config/env.js";
import { DavClient, DavError, sameHref, type DavCollection, type DavObject } from "./dav/dav-client.js";
import {
  buildEvent,
  buildTask,
  expandEvents,
  objectFileName,
  parseTask,
  type EventChanges,
  type EventOccurrence,
  type SimpleRecurrence,
  type TaskChanges,
  type TaskData,
  type TaskStatus,
} from "./dav/icalendar.js";

/**
 * One CalDAV calendar on Radicale for events, tasks and notes.
 * Ids of events and tasks are their server paths (e.g. /edoardo/main/abc.ics).
 */

export interface CalendarSummary {
  id: string;
  slug: string;
  name: string;
  components: string[];
  color: string | null;
  isTaskList: boolean;
  /** Accepts VJOURNAL */
  isNotebook: boolean;
  isReminderList: boolean;
  isDefaultEventCalendar: boolean;
}

export interface TaskItem extends TaskData {
  id: string;
  list: string;
  listSlug: string;
  /** Tasks with a due time are also Telegram reminders */
  isReminder: boolean;
}

export interface EventItem extends EventOccurrence {
  id: string;
  calendar: string;
  calendarSlug: string;
}

export interface StoredObject extends DavObject {
  collection: DavCollection;
}

const COLLECTIONS_TTL_MS = 30_000;

export function collectionSlug(collection: Pick<DavCollection, "href">): string {
  const path = decodeURIComponent(new URL(collection.href, "http://x").pathname);
  return path.replace(/\/+$/, "").split("/").pop() ?? path;
}

/** Switching calendars must never look like deleting every linked item on the phone. */
export function assertCalendarLinks(calendar: DavCollection, hrefs: (string | null)[]): void {
  if (hrefs.some((href) => href && !sameHref(calendar.href, href.replace(/[^/]+$/, "")))) {
    throw new Error("Existing links point outside CALDAV_CALENDAR. Migrate the old collections before syncing.");
  }
}

function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

/** All three are needed: with an empty password every call would fail with 401. */
export function isDavConfigured(config: Pick<AppConfig, "CALDAV_URL" | "CALDAV_USERNAME" | "CALDAV_PASSWORD">): boolean {
  return Boolean(config.CALDAV_URL && config.CALDAV_USERNAME && config.CALDAV_PASSWORD);
}

export function createDavClient(config: AppConfig, fetchImpl?: typeof fetch): DavClient {
  if (!isDavConfigured(config)) {
    throw new Error("Calendar/contacts are not configured: set CALDAV_URL, CALDAV_USERNAME and CALDAV_PASSWORD in .env");
  }
  return new DavClient({
    baseUrl: config.CALDAV_URL!,
    username: config.CALDAV_USERNAME!,
    password: config.CALDAV_PASSWORD ?? "",
    fetchImpl,
  });
}

export class CalendarService {
  private collectionsCache: { at: number; value: DavCollection[] } | null = null;

  constructor(
    readonly client: DavClient,
    private readonly options: { calendar?: string } = {}
  ) {}

  async listCollections(force = false): Promise<DavCollection[]> {
    if (!force && this.collectionsCache && Date.now() - this.collectionsCache.at < COLLECTIONS_TTL_MS) {
      return this.collectionsCache.value;
    }
    const value = (await this.client.listCollections()).filter((c) => c.kind === "calendar");
    this.collectionsCache = { at: Date.now(), value };
    return value;
  }

  invalidate(): void {
    this.collectionsCache = null;
  }

  /** All three kinds share one existing calendar. Never guess between matches or create a missing one. */
  async primaryCalendar(force = false): Promise<DavCollection> {
    const all = await this.listCollections(force);
    const wanted = this.options.calendar?.trim();
    const supportsAll = (c: DavCollection) => ["VEVENT", "VTODO", "VJOURNAL"].every((type) => c.components.includes(type));
    const exact = wanted ? all.filter((c) => collectionSlug(c) === wanted || sameHref(c.href, wanted)) : [];
    const matches = !wanted ? all.filter(supportsAll)
      : exact.length ? exact : all.filter((c) => c.displayName.toLowerCase() === wanted.toLowerCase());
    if (matches.length !== 1 || !supportsAll(matches[0]!)) {
      throw new Error(`Set CALDAV_CALENDAR to one existing calendar supporting VEVENT, VTODO and VJOURNAL (requested: ${wanted || "auto"}).`);
    }
    return matches[0]!;
  }

  async resolveCollection(query: string | undefined, component: "VEVENT" | "VTODO"): Promise<DavCollection> {
    const primary = await this.primaryCalendar();
    const q = query?.trim();
    if (q && !sameHref(primary.href, q) && collectionSlug(primary) !== q && primary.displayName.toLowerCase() !== q.toLowerCase()) {
      throw new Error(`Only "${primary.displayName}" is configured for ${component}. Use categories to organize items.`);
    }
    return primary;
  }

  async listCalendars(): Promise<CalendarSummary[]> {
    const all = await this.listCollections();
    const defaultEvents = await this.primaryCalendar().catch(() => null);
    return all.map((c) => ({
      id: c.href,
      slug: collectionSlug(c),
      name: c.displayName,
      components: c.components,
      color: c.color,
      isTaskList: c.components.includes("VTODO"),
      isNotebook: c.components.includes("VJOURNAL"),
      isReminderList: Boolean(defaultEvents && sameHref(defaultEvents.href, c.href)),
      isDefaultEventCalendar: defaultEvents ? sameHref(defaultEvents.href, c.href) : false,
    }));
  }

  /** The collection an object path belongs to; refuses paths outside Edoardo's calendars. */
  async collectionOf(id: string): Promise<DavCollection> {
    const parent = this.client.objectParent(id, "ics");
    if (parent === null) throw new Error(`Not a calendar item id: ${id}`);
    const collection = await this.primaryCalendar();
    if (!sameHref(collection.href, parent)) throw new Error(`Not a calendar item id: ${id}`);
    return collection;
  }

  async getObject(id: string): Promise<StoredObject> {
    const collection = await this.collectionOf(id);
    const obj = await this.client.getObject(id);
    if (!obj) throw new Error(`Not found on the calendar server: ${id}`);
    return { ...obj, collection };
  }

  // ------------------------------------------------------------- tasks

  private toTaskItem(obj: DavObject, collection: DavCollection): TaskItem | null {
    const task = parseTask(obj.data);
    if (!task) return null;
    return {
      ...task,
      id: obj.href,
      list: collection.displayName,
      listSlug: collectionSlug(collection),
      isReminder: Boolean(task.due) && task.status === "open",
    };
  }

  /** Raw VTODO objects of one list (used by the reminder sync). */
  async listTaskObjects(list: DavCollection): Promise<DavObject[]> {
    return this.client.listCalendarObjects(list.href, "VTODO");
  }

  /** Raw VJOURNAL objects (notes, journal entries) of one notebook (used by the note sync). */
  async listJournalObjects(notebook: DavCollection): Promise<DavObject[]> {
    return this.client.listCalendarObjects(notebook.href, "VJOURNAL");
  }

  async listTasks(filter: {
    list?: string;
    status?: TaskStatus | "all";
    dueBefore?: string;
    query?: string;
    limit?: number;
  } = {}): Promise<TaskItem[]> {
    const list = await this.resolveCollection(filter.list, "VTODO");
    const status = filter.status ?? "open";
    const dueBefore = filter.dueBefore ? new Date(filter.dueBefore).getTime() : null;
    if (dueBefore !== null && Number.isNaN(dueBefore)) throw new Error("dueBefore must be an ISO-8601 date");
    const q = filter.query ? normalize(filter.query) : null;

    const items: TaskItem[] = [];
    for (const obj of await this.client.listCalendarObjects(list.href, "VTODO")) {
      const item = this.toTaskItem(obj, list);
      if (!item) continue;
      if (status !== "all" && item.status !== status) continue;
      if (dueBefore !== null && (!item.due || new Date(item.due).getTime() > dueBefore)) continue;
      if (q && !normalize(`${item.title} ${item.notes} ${item.categories.join(" ")}`).includes(q)) continue;
      items.push(item);
    }
    // Open tasks with a due date first (soonest first), then the rest by title
    items.sort((a, b) => {
      if (a.due && b.due) return a.due.localeCompare(b.due);
      if (a.due) return -1;
      if (b.due) return 1;
      return a.title.localeCompare(b.title);
    });
    return items.slice(0, filter.limit ?? 100);
  }

  async getTask(id: string): Promise<TaskItem & { etag: string | null }> {
    const obj = await this.getObject(id);
    const item = this.toTaskItem(obj, obj.collection);
    if (!item) throw new Error(`Not a task: ${id}`);
    return { ...item, etag: obj.etag };
  }

  async createTask(input: {
    title: string;
    notes?: string;
    due?: string | null;
    priority?: number | null;
    recurrence?: SimpleRecurrence;
    categories?: string[];
    list?: string;
    uid?: string;
    toroReminderId?: string | null;
  }): Promise<TaskItem & { etag: string | null }> {
    const list = await this.resolveCollection(input.list, "VTODO");
    const uid = input.uid ?? randomUUID();
    const href = `${list.href.replace(/\/*$/, "/")}${objectFileName(uid, "ics")}`;
    const data = buildTask(null, uid, {
      title: input.title,
      notes: input.notes,
      due: input.due ?? undefined,
      status: "open",
      priority: input.priority,
      recurrence: input.recurrence,
      categories: input.categories,
      toroReminderId: input.toroReminderId,
    });
    const etag = await this.client.putObject(href, data, "text/calendar");
    const item = this.toTaskItem({ href, etag, data }, list)!;
    return { ...item, etag };
  }

  /** Applies changes to a stored task (If-Match on its ETag, so a phone edit is never overwritten blindly). */
  async updateTask(id: string, changes: TaskChanges): Promise<TaskItem & { etag: string | null }> {
    const obj = await this.getObject(id);
    const task = parseTask(obj.data);
    if (!task) throw new Error(`Not a task: ${id}`);
    const data = buildTask(obj.data, task.uid, changes);
    const etag = await this.client.putObject(id, data, "text/calendar", { ifMatch: obj.etag ?? "*" });
    const item = this.toTaskItem({ href: id, etag, data }, obj.collection)!;
    return { ...item, etag };
  }

  async deleteTask(id: string): Promise<{ deleted: string }> {
    const obj = await this.getObject(id);
    if (!parseTask(obj.data)) throw new Error(`Not a task: ${id}`);
    await this.client.deleteObject(id, obj.etag ?? undefined);
    return { deleted: id };
  }

  // ------------------------------------------------------------- events

  async listEvents(filter: { from: string; to: string; calendar?: string; query?: string; limit?: number }): Promise<EventItem[]> {
    const from = new Date(filter.from);
    const to = new Date(filter.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new Error("from/to must be ISO-8601 dates");
    if (to <= from) throw new Error("to must be after from");
    const calendar = await this.resolveCollection(filter.calendar, "VEVENT");
    const q = filter.query ? normalize(filter.query) : null;

    const items: EventItem[] = [];
    let objects: DavObject[];
    try {
      objects = await this.client.listCalendarObjects(calendar.href, "VEVENT", { start: from, end: to });
    } catch (err) {
      if (err instanceof DavError && err.status === 403) return [];
      throw err;
    }
    for (const obj of objects) {
      for (const occurrence of expandEvents(obj.data, from, to)) {
        if (q && !normalize(`${occurrence.title} ${occurrence.location} ${occurrence.description}`).includes(q)) continue;
        items.push({ ...occurrence, id: obj.href, calendar: calendar.displayName, calendarSlug: collectionSlug(calendar) });
      }
    }
    const startMs = (e: EventItem) => (e.allDay ? new Date(`${e.start}T00:00:00`).getTime() : new Date(e.start).getTime());
    items.sort((a, b) => startMs(a) - startMs(b));
    return items.slice(0, filter.limit ?? 200);
  }

  async createEvent(input: EventChanges & { title: string; start: string; calendar?: string }): Promise<EventItem> {
    const calendar = await this.resolveCollection(input.calendar, "VEVENT");
    const uid = randomUUID();
    const href = `${calendar.href.replace(/\/*$/, "/")}${objectFileName(uid, "ics")}`;
    const data = buildEvent(null, uid, input);
    await this.client.putObject(href, data, "text/calendar");
    return this.firstOccurrence(href, data, calendar);
  }

  async updateEvent(id: string, changes: EventChanges): Promise<EventItem> {
    const obj = await this.getObject(id);
    if (!obj.data.includes("BEGIN:VEVENT")) throw new Error(`Not an event: ${id}`);
    const uid = /^UID:(.+)$/m.exec(obj.data.replace(/\r\n[ \t]/g, ""))?.[1]?.trim() ?? randomUUID();
    const data = buildEvent(obj.data, uid, changes);
    await this.client.putObject(id, data, "text/calendar", { ifMatch: obj.etag ?? "*" });
    return this.firstOccurrence(id, data, obj.collection);
  }

  async deleteEvent(id: string): Promise<{ deleted: string }> {
    const obj = await this.getObject(id);
    if (!obj.data.includes("BEGIN:VEVENT")) throw new Error(`Not an event: ${id}`);
    await this.client.deleteObject(id, obj.etag ?? undefined);
    return { deleted: id };
  }

  async getEvent(id: string): Promise<EventItem> {
    const obj = await this.getObject(id);
    return this.firstOccurrence(id, obj.data, obj.collection);
  }

  private firstOccurrence(id: string, data: string, calendar: DavCollection): EventItem {
    const [first] = expandEvents(data, new Date(0), new Date("2200-01-01T00:00:00Z"), 1);
    if (!first) throw new Error(`Not an event: ${id}`);
    return { ...first, id, calendar: calendar.displayName, calendarSlug: collectionSlug(calendar) };
  }
}
