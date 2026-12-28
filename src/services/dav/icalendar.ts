import { createHash, randomUUID } from "node:crypto";
import ICAL from "ical.js";

/**
 * iCalendar (VTODO / VEVENT / VJOURNAL) and vCard helpers on top of ical.js.
 * Updates edit the stored item in place, so properties Toro does not know
 * (alarms, Apple/Google extensions, attendees, photos) survive a round trip.
 */

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;
type Timezone = InstanceType<typeof ICAL.Timezone>;

const PRODID = "-//Toro//Personal assistant//IT";

type TaskStatus = "open" | "completed" | "cancelled";
export type SimpleRecurrence = "none" | "daily" | "weekly" | "monthly";

export interface TaskData {
  uid: string;
  title: string;
  notes: string;
  /** ISO-8601; for a date-only DUE, 09:00 local time of that day */
  due: string | null;
  /** DUE is a date without time (all-day task) */
  /** A present but unreadable DUE must never clear a linked local date. */
  invalidDue?: true;
  dueIsDate: boolean;
  /** Date-only DUE as YYYY-MM-DD */
  dueDate: string | null;
  status: TaskStatus;
  completedAt: string | null;
  /** 1 (highest) .. 9 (lowest); null = none */
  priority: number | null;
  /** daily / weekly / monthly when the RRULE is a plain one, else "none" (see rrule) */
  recurrence: SimpleRecurrence;
  rrule: string | null;
  categories: string[];
  lastModified: string | null;
  /** X-TORO-REMINDER-ID: the Toro reminder this task mirrors */
  toroReminderId: string | null;
}

export interface TaskChanges {
  title?: string;
  notes?: string;
  /** ISO-8601 date-time, "YYYY-MM-DD" for an all-day task, or null to remove */
  due?: string | null;
  status?: TaskStatus;
  priority?: number | null;
  recurrence?: SimpleRecurrence;
  categories?: string[];
  toroReminderId?: string | null;
}

export interface EventOccurrence {
  uid: string;
  title: string;
  description: string;
  location: string;
  /** ISO-8601; YYYY-MM-DD for all-day events */
  start: string;
  /** ISO-8601; YYYY-MM-DD (exclusive) for all-day events */
  end: string;
  allDay: boolean;
  recurring: boolean;
  /** Recurrence rule of the series (RRULE) */
  rrule: string | null;
  status: string | null;
}

export interface EventChanges {
  title?: string;
  description?: string;
  location?: string;
  /** ISO-8601 date-time, or YYYY-MM-DD for all-day */
  start?: string;
  /** ISO-8601 date-time, or YYYY-MM-DD (exclusive) for all-day */
  end?: string;
  recurrence?: SimpleRecurrence;
}

interface ContactValue {
  value: string;
  types: string[];
}

export interface ContactData {
  uid: string;
  fullName: string;
  givenName: string;
  familyName: string;
  emails: ContactValue[];
  phones: ContactValue[];
  organization: string;
  birthday: string | null;
  note: string;
  addresses: string[];
}

export interface ContactChanges {
  fullName?: string;
  givenName?: string;
  familyName?: string;
  emails?: ContactValue[];
  phones?: ContactValue[];
  organization?: string;
  birthday?: string | null;
  note?: string;
}

/** A VJOURNAL: a note (no DTSTART) or a journal entry (with DTSTART), as jtx Board writes them. */
export interface JournalData {
  uid: string;
  title: string;
  /** All DESCRIPTIONs joined (RFC 5545 allows several in a VJOURNAL) */
  body: string;
  categories: string[];
  /** DTSTART: YYYY-MM-DD for a date, ISO-8601 for a date-time; null = a plain note */
  date: string | null;
  invalidDate?: true;
  /** DRAFT / FINAL / CANCELLED, or null when unset */
  status: "draft" | "final" | "cancelled" | null;
  createdAt: string | null;
  lastModified: string | null;
  /** X-TORO-NOTE-ID: the Toro note this journal mirrors */
  toroNoteId: string | null;
}

interface JournalChanges {
  title?: string;
  body?: string;
  categories?: string[];
  /** YYYY-MM-DD, ISO-8601 date-time, or null to remove */
  date?: string | null;
  toroNoteId?: string | null;
}

// ---------------------------------------------------------------- shared

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function parseComponent(text: string): Component {
  return new ICAL.Component(ICAL.parse(text) as unknown as unknown[]);
}

/** Registers the VTIMEZONEs of a calendar so TZID times convert correctly. */
function registerTimezones(calendar: Component): void {
  for (const vtz of calendar.getAllSubcomponents("vtimezone")) {
    const tzid = vtz.getFirstPropertyValue("tzid");
    if (typeof tzid === "string" && !ICAL.TimezoneService.has(tzid)) {
      ICAL.TimezoneService.register(vtz);
    }
  }
}

function stringValue(comp: Component, name: string): string {
  const v = comp.getFirstPropertyValue(name);
  return v === null || v === undefined ? "" : String(v);
}

/** Null for a date nobody can read, too: one broken item must not stop a sync or a list. */
function timeValue(comp: Component, name: string): Time | null {
  try {
    const v = comp.getFirstPropertyValue(name);
    return v instanceof ICAL.Time ? v : null;
  } catch {
    return null;
  }
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function dateString(t: Time): string {
  return `${t.year}-${pad(t.month)}-${pad(t.day)}`;
}

/** 09:00 local time of an all-day date: when a reminder for that day fires. */
export function morningOf(date: Time | string): string {
  const [y, m, d] =
    typeof date === "string" ? date.split("-").map(Number) : [date.year, date.month, date.day];
  return new Date(y!, m! - 1, d!, 9, 0, 0, 0).toISOString();
}

function toIso(t: Time): string {
  return t.toJSDate().toISOString();
}

function utcTime(iso: string): Time {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date-time: ${iso}`);
  return ICAL.Time.fromJSDate(d, true);
}

function timeFromInput(value: string): Time {
  return DATE_ONLY.test(value) ? ICAL.Time.fromDateString(value) : utcTime(value);
}

function nowUtc(): Time {
  return ICAL.Time.fromJSDate(new Date(), true);
}

function setText(comp: Component, name: string, value: string | undefined): void {
  if (value === undefined) return;
  if (value.trim() === "") comp.removeAllProperties(name);
  else comp.updatePropertyWithValue(name, value);
}

/** The frequency of a rule that says nothing else: "yearly" for FREQ=YEARLY, null for "every 2 weeks". */
export function plainFrequency(rrule: string | null): string | null {
  const parts = rrule?.split(";") ?? [];
  if (!parts.every((p) => /^(FREQ|WKST)=|^INTERVAL=1$/.test(p))) return null;
  return parts.find((p) => p.startsWith("FREQ="))?.slice("FREQ=".length).toLowerCase() ?? null;
}

function simpleRecurrence(rrule: string | null): SimpleRecurrence {
  const frequency = plainFrequency(rrule);
  return frequency === "daily" || frequency === "weekly" || frequency === "monthly" ? frequency : "none";
}

function setRecurrence(comp: Component, recurrence: SimpleRecurrence | undefined): void {
  if (recurrence === undefined) return;
  comp.removeAllProperties("rrule");
  if (recurrence !== "none") {
    comp.addPropertyWithValue("rrule", ICAL.Recur.fromString(`FREQ=${recurrence.toUpperCase()}`));
  }
}

function newCalendar(): Component {
  const cal = new ICAL.Component(["vcalendar", [], []]);
  cal.updatePropertyWithValue("prodid", PRODID);
  cal.updatePropertyWithValue("version", "2.0");
  return cal;
}

/** The master component (no RECURRENCE-ID) of the first item of a kind. */
function masterOf(calendar: Component, kind: "vtodo" | "vevent" | "vjournal"): Component | null {
  const all = calendar.getAllSubcomponents(kind);
  return all.find((c) => !c.hasProperty("recurrence-id")) ?? all[0] ?? null;
}

function touch(comp: Component): void {
  const now = nowUtc();
  comp.updatePropertyWithValue("dtstamp", now);
  comp.updatePropertyWithValue("last-modified", now);
  const seq = Number(comp.getFirstPropertyValue("sequence") ?? 0);
  comp.updatePropertyWithValue("sequence", Number.isFinite(seq) ? seq + 1 : 1);
}

/** Safe object file name for a UID. */
export function objectFileName(uid: string, extension: "ics" | "vcf"): string {
  const safe = uid.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return `${safe || randomUUID()}.${extension}`;
}

// ---------------------------------------------------------------- tasks

export function parseTask(text: string): TaskData | null {
  let calendar: Component;
  try {
    calendar = parseComponent(text);
  } catch {
    return null;
  }
  registerTimezones(calendar);
  const todo = masterOf(calendar, "vtodo");
  if (!todo) return null;

  const due = timeValue(todo, "due");
  const statusRaw = stringValue(todo, "status").toUpperCase();
  const completed = timeValue(todo, "completed");
  const status: TaskStatus =
    statusRaw === "COMPLETED" || (completed && statusRaw !== "NEEDS-ACTION" && statusRaw !== "IN-PROCESS")
      ? "completed"
      : statusRaw === "CANCELLED"
        ? "cancelled"
        : "open";
  const rruleValue = todo.getFirstPropertyValue("rrule");
  const rrule = rruleValue instanceof ICAL.Recur ? rruleValue.toString() : null;
  const priorityRaw = Number(todo.getFirstPropertyValue("priority") ?? 0);
  const lastModified = timeValue(todo, "last-modified") ?? timeValue(todo, "dtstamp");

  return {
    uid: stringValue(todo, "uid"),
    title: stringValue(todo, "summary"),
    notes: stringValue(todo, "description"),
    due: due ? (due.isDate ? morningOf(due) : toIso(due)) : null,
    ...(!due && todo.hasProperty("due") ? { invalidDue: true as const } : {}),
    dueIsDate: Boolean(due?.isDate),
    dueDate: due?.isDate ? dateString(due) : null,
    status,
    completedAt: completed ? toIso(completed) : null,
    priority: Number.isFinite(priorityRaw) && priorityRaw > 0 ? priorityRaw : null,
    recurrence: simpleRecurrence(rrule),
    rrule,
    categories: todo
      .getAllProperties("categories")
      .flatMap((p) => p.getValues().map(String))
      .filter(Boolean),
    lastModified: lastModified ? toIso(lastModified) : null,
    toroReminderId: stringValue(todo, "x-toro-reminder-id") || null,
  };
}

/** New VTODO (existing = null) or the stored one with the changes applied. */
export function buildTask(existing: string | null, uid: string, changes: TaskChanges): string {
  const calendar = existing ? parseComponent(existing) : newCalendar();
  let todo = masterOf(calendar, "vtodo");
  if (!todo) {
    todo = new ICAL.Component("vtodo");
    todo.updatePropertyWithValue("uid", uid);
    todo.updatePropertyWithValue("created", nowUtc());
    calendar.addSubcomponent(todo);
  }

  if (changes.title !== undefined) todo.updatePropertyWithValue("summary", changes.title);
  setText(todo, "description", changes.notes);

  if (changes.due !== undefined) {
    const current = timeValue(todo, "due");
    if (changes.due === null) {
      todo.removeAllProperties("due");
    } else {
      const nextDue = timeFromInput(changes.due);
      if (current?.isDate && !DATE_ONLY.test(changes.due) && morningOf(current) === toIso(nextDue)) {
        // Unchanged all-day task: keep it date-only instead of turning it into 09:00
      } else {
        todo.removeAllProperties("due");
        todo.addPropertyWithValue("due", nextDue);
        // DTSTART after DUE is invalid: drop a stale one
        const start = timeValue(todo, "dtstart");
        if (start && start.compare(nextDue) > 0) todo.removeAllProperties("dtstart");
      }
    }
  }

  if (changes.status !== undefined) {
    todo.removeAllProperties("completed");
    todo.removeAllProperties("percent-complete");
    if (changes.status === "completed") {
      todo.updatePropertyWithValue("status", "COMPLETED");
      todo.updatePropertyWithValue("completed", nowUtc());
      todo.updatePropertyWithValue("percent-complete", 100);
    } else if (changes.status === "cancelled") {
      todo.updatePropertyWithValue("status", "CANCELLED");
    } else {
      todo.updatePropertyWithValue("status", "NEEDS-ACTION");
    }
  }

  if (changes.priority !== undefined) {
    if (changes.priority === null || changes.priority === 0) todo.removeAllProperties("priority");
    else todo.updatePropertyWithValue("priority", Math.min(9, Math.max(1, Math.round(changes.priority))));
  }

  if (changes.categories !== undefined) {
    todo.removeAllProperties("categories");
    if (changes.categories.length > 0) {
      const prop = new ICAL.Property("categories");
      prop.setValues(changes.categories);
      todo.addProperty(prop);
    }
  }

  setRecurrence(todo, changes.recurrence);

  if (changes.toroReminderId !== undefined) {
    if (changes.toroReminderId) todo.updatePropertyWithValue("x-toro-reminder-id", changes.toroReminderId);
    else todo.removeAllProperties("x-toro-reminder-id");
  }

  touch(todo);
  return calendar.toString() + "\r\n";
}

// ---------------------------------------------------------------- journals (notes)

function categoriesOf(comp: Component): string[] {
  return comp
    .getAllProperties("categories")
    .flatMap((p) => p.getValues().map(String))
    .map((c) => c.trim())
    .filter(Boolean);
}

function journalDateOf(comp: Component): string | null {
  const start = timeValue(comp, "dtstart");
  if (!start) return null;
  return start.isDate ? dateString(start) : toIso(start);
}

/** A journal date as Toro stores it: YYYY-MM-DD, or a normalized ISO date-time. */
export function normalizeJournalDate(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const v = value.trim();
  if (DATE_ONLY.test(v)) return v;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${value}`);
  return d.toISOString();
}

export function parseJournal(text: string): JournalData | null {
  let calendar: Component;
  try {
    calendar = parseComponent(text);
  } catch {
    return null;
  }
  registerTimezones(calendar);
  const journal = masterOf(calendar, "vjournal");
  if (!journal) return null;

  const statusRaw = stringValue(journal, "status").toUpperCase();
  const date = journalDateOf(journal);
  const created = timeValue(journal, "created");
  const lastModified = timeValue(journal, "last-modified") ?? timeValue(journal, "dtstamp");
  return {
    uid: stringValue(journal, "uid"),
    title: stringValue(journal, "summary"),
    body: journal
      .getAllProperties("description")
      .map((p) => String(p.getFirstValue() ?? ""))
      .filter((d) => d.trim() !== "")
      .join("\n\n"),
    categories: categoriesOf(journal),
    date,
    ...(!date && journal.hasProperty("dtstart") ? { invalidDate: true as const } : {}),
    status: statusRaw === "DRAFT" ? "draft" : statusRaw === "FINAL" ? "final" : statusRaw === "CANCELLED" ? "cancelled" : null,
    createdAt: created ? toIso(created) : null,
    lastModified: lastModified ? toIso(lastModified) : null,
    toroNoteId: stringValue(journal, "x-toro-note-id") || null,
  };
}

/** New VJOURNAL (existing = null) or the stored one with the changes applied. */
export function buildJournal(existing: string | null, uid: string, changes: JournalChanges): string {
  const calendar = existing ? parseComponent(existing) : newCalendar();
  let journal = masterOf(calendar, "vjournal");
  if (!journal) {
    journal = new ICAL.Component("vjournal");
    journal.updatePropertyWithValue("uid", uid);
    journal.updatePropertyWithValue("created", nowUtc());
    calendar.addSubcomponent(journal);
  }

  setText(journal, "summary", changes.title);

  if (changes.body !== undefined) {
    // One DESCRIPTION holding the whole body (parseJournal joined any extra ones)
    journal.removeAllProperties("description");
    if (changes.body.trim() !== "") journal.addPropertyWithValue("description", changes.body);
  }

  if (changes.categories !== undefined) {
    journal.removeAllProperties("categories");
    const values = changes.categories.map((c) => c.trim()).filter(Boolean);
    if (values.length > 0) {
      const prop = new ICAL.Property("categories");
      prop.setValues(values);
      journal.addProperty(prop);
    }
  }

  if (changes.date !== undefined) {
    const wanted = normalizeJournalDate(changes.date);
    // Unchanged: keep the stored DTSTART as it is (its TZID, its date-only form)
    if (wanted !== journalDateOf(journal)) {
      journal.removeAllProperties("dtstart");
      if (wanted) journal.addPropertyWithValue("dtstart", timeFromInput(wanted));
    }
  }

  if (changes.toroNoteId !== undefined) {
    if (changes.toroNoteId) journal.updatePropertyWithValue("x-toro-note-id", changes.toroNoteId);
    else journal.removeAllProperties("x-toro-note-id");
  }

  touch(journal);
  return calendar.toString() + "\r\n";
}

// ---------------------------------------------------------------- events

function occurrenceFrom(
  event: InstanceType<typeof ICAL.Event>,
  start: Time,
  end: Time,
  recurring: boolean,
  rrule: string | null
): EventOccurrence {
  const allDay = start.isDate;
  return {
    uid: event.uid ?? "",
    title: event.summary ?? "",
    description: event.description ?? "",
    location: event.location ?? "",
    start: allDay ? dateString(start) : toIso(start),
    end: allDay ? dateString(end) : toIso(end),
    allDay,
    recurring,
    rrule,
    status: stringValue(event.component, "status") || null,
  };
}

/** Occurrences of the events of one calendar object that overlap [rangeStart, rangeEnd). */
export function expandEvents(text: string, rangeStart: Date, rangeEnd: Date, maxOccurrences = 500): EventOccurrence[] {
  const out: EventOccurrence[] = [];
  try {
    collectOccurrences(parseComponent(text), rangeStart, rangeEnd, maxOccurrences, out);
  } catch {
    // An event nobody can read must not hide the others of the list
  }
  return out;
}

function collectOccurrences(
  calendar: Component, rangeStart: Date, rangeEnd: Date, maxOccurrences: number, out: EventOccurrence[]
): void {
  registerTimezones(calendar);
  const vevents = calendar.getAllSubcomponents("vevent");
  const master = vevents.find((c) => !c.hasProperty("recurrence-id"));
  const startMs = rangeStart.getTime();
  const endMs = rangeEnd.getTime();
  // The second half also takes an event without a duration that is exactly at the start
  const overlaps = (s: Time, e: Time) => {
    const from = s.toJSDate().getTime();
    return from < endMs && (from >= startMs || e.toJSDate().getTime() > startMs);
  };

  if (!master) {
    // Only overridden instances were returned
    for (const comp of vevents) {
      const ev = new ICAL.Event(comp);
      if (overlaps(ev.startDate, ev.endDate)) out.push(occurrenceFrom(ev, ev.startDate, ev.endDate, true, null));
    }
    return;
  }

  const event = new ICAL.Event(master);
  const moved = vevents.filter((comp) => comp !== master).map((comp) => new ICAL.Event(comp));
  for (const exception of moved) event.relateException(exception);

  if (!event.isRecurring()) {
    const end = event.endDate ?? event.startDate;
    if (overlaps(event.startDate, end)) out.push(occurrenceFrom(event, event.startDate, end, false, null));
    return;
  }

  const rruleValue = master.getFirstPropertyValue("rrule");
  const rrule = rruleValue instanceof ICAL.Recur ? rruleValue.toString() : null;
  const iterator = event.iterator();
  let next: Time | null;
  let guard = 0;
  while ((next = iterator.next()) && guard++ < 5000) {
    if (next.toJSDate().getTime() >= endMs) break;
    const details = event.getOccurrenceDetails(next);
    if (overlaps(details.startDate, details.endDate)) {
      out.push(occurrenceFrom(details.item, details.startDate, details.endDate, true, rrule));
      if (out.length >= maxOccurrences) return;
    }
  }
  // Occurrences brought forward into the range: the rule has them after its end, where the loop stopped
  for (const exception of moved) {
    if (out.length >= maxOccurrences) return;
    if (exception.recurrenceId.toJSDate().getTime() < endMs || !overlaps(exception.startDate, exception.endDate)) continue;
    out.push(occurrenceFrom(exception, exception.startDate, exception.endDate, true, rrule));
  }
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

interface ClockChange {
  /** Local time before the change */
  month: number;
  weekday: number;
  /** 1 = the first of the month, -1 = the last */
  week: number;
  hour: number;
  minute: number;
  /** Minutes east of UTC */
  from: number;
  to: number;
}

function clockChanges(year: number): ClockChange[] {
  const offset = (at: number) => -new Date(at).getTimezoneOffset();
  const found: ClockChange[] = [];
  let to = offset(Date.UTC(year, 0, 1));
  for (let at = Date.UTC(year, 0, 1); at < Date.UTC(year + 1, 0, 1); at += 1800_000) {
    const from = to;
    to = offset(at);
    if (from === to) continue;
    const local = new Date(at + from * 60_000);
    const day = local.getUTCDate();
    const daysInMonth = new Date(Date.UTC(year, local.getUTCMonth() + 1, 0)).getUTCDate();
    found.push({
      month: local.getUTCMonth() + 1, weekday: local.getUTCDay(), week: day + 7 > daysInMonth ? -1 : Math.ceil(day / 7),
      hour: local.getUTCHours(), minute: local.getUTCMinutes(), from, to,
    });
  }
  return found;
}

let localZone: { name: string; zone: Timezone | null } | null = null;

/** The server's zone, when its clocks change by a yearly rule. Null = UTC keeps the local hour, or no simple rule. */
function localTimezone(): Timezone | null {
  const name = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (localZone?.name !== name) localZone = { name, zone: buildTimezone(name) };
  return localZone.zone;
}

function buildTimezone(name: string): Timezone | null {
  const year = new Date().getFullYear();
  const changes = clockChanges(year);
  const rule = JSON.stringify(changes);
  if (changes.length === 0 || [1, 2, 3, 4, 5].some((ahead) => JSON.stringify(clockChanges(year + ahead)) !== rule)) return null;

  const lines = changes.flatMap(({ month, weekday, week, hour, minute, from, to }) => {
    // The rule counts from 1970, as phones and servers write it
    const edge = new Date(Date.UTC(1970, week < 0 ? month : month - 1, week < 0 ? 0 : 1 + 7 * (week - 1)));
    const shift = week < 0 ? -((edge.getUTCDay() - weekday + 7) % 7) : (weekday - edge.getUTCDay() + 7) % 7;
    const kind = to > from ? "DAYLIGHT" : "STANDARD";
    const utcOffset = (min: number) => `${min < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(min) / 60))}${pad(Math.abs(min) % 60)}`;
    return [
      `BEGIN:${kind}`, `DTSTART:1970${pad(month)}${pad(edge.getUTCDate() + shift)}T${pad(hour)}${pad(minute)}00`,
      `TZOFFSETFROM:${utcOffset(from)}`, `TZOFFSETTO:${utcOffset(to)}`,
      `RRULE:FREQ=YEARLY;BYMONTH=${month};BYDAY=${week}${WEEKDAYS[weekday]}`, `END:${kind}`,
    ];
  });
  return new ICAL.Timezone(parseComponent(["BEGIN:VTIMEZONE", `TZID:${name}`, ...lines, "END:VTIMEZONE"].join("\r\n")));
}

function setEventTime(vevent: Component, name: "dtstart" | "dtend", time: Time, zone: Timezone | null): void {
  vevent.removeAllProperties(name);
  const local = zone && !time.isDate ? time.convertToZone(zone) : null;
  const property = vevent.addPropertyWithValue(name, local ?? time);
  if (local) property.setParameter("tzid", zone!.tzid);
}

export function buildEvent(existing: string | null, uid: string, changes: EventChanges): string {
  const calendar = existing ? parseComponent(existing) : newCalendar();
  let vevent = masterOf(calendar, "vevent");
  const wasRecurring = vevent?.hasProperty("rrule");
  if (!vevent) {
    if (!changes.start) throw new Error("A new event needs a start");
    vevent = new ICAL.Component("vevent");
    vevent.updatePropertyWithValue("uid", uid);
    vevent.updatePropertyWithValue("created", nowUtc());
    calendar.addSubcomponent(vevent);
  }

  if (changes.title !== undefined) vevent.updatePropertyWithValue("summary", changes.title);
  setText(vevent, "description", changes.description);
  setText(vevent, "location", changes.location);

  if (changes.start !== undefined || changes.end !== undefined) {
    const oldStart = timeValue(vevent, "dtstart");
    const oldEnd = timeValue(vevent, "dtend");
    const start = changes.start !== undefined ? timeFromInput(changes.start) : oldStart;
    if (!start) throw new Error("The event has no start");
    let end: Time;
    if (changes.end !== undefined) {
      end = timeFromInput(changes.end);
    } else if (oldStart && oldEnd && oldStart.isDate === start.isDate) {
      // Moving the start keeps the duration
      end = start.clone();
      end.addDuration(oldEnd.subtractDate(oldStart));
    } else {
      end = start.clone();
      if (start.isDate) end.day += 1;
      else end.hour += 1;
    }
    if (start.isDate !== end.isDate) throw new Error("Start and end must both be dates (all-day) or both date-times");
    if (end.compare(start) <= 0) throw new Error("The event must end after it starts");
    vevent.removeAllProperties("duration");
    // The zone the phone gave it stays
    const zone = oldStart?.zone && oldStart.zone !== ICAL.Timezone.utcTimezone && oldStart.zone !== ICAL.Timezone.localTimezone
      ? oldStart.zone : null;
    setEventTime(vevent, "dtstart", start, zone);
    setEventTime(vevent, "dtend", end, zone);
  }

  setRecurrence(vevent, changes.recurrence);
  // Existing series keep their time basis so EXDATE and RECURRENCE-ID still match.
  if (!wasRecurring && vevent.hasProperty("rrule")) keepLocalHour(calendar, vevent);
  touch(vevent);
  return calendar.toString() + "\r\n";
}

/** Repeated in UTC, a weekly 19:00 becomes 18:00 when the clocks change: it repeats in the server's zone. */
function keepLocalHour(calendar: Component, vevent: Component): void {
  const start = timeValue(vevent, "dtstart");
  const zone = start && !start.isDate && start.zone === ICAL.Timezone.utcTimezone ? localTimezone() : null;
  if (!start || !zone) return;
  const end = timeValue(vevent, "dtend");
  if (!calendar.getAllSubcomponents("vtimezone").some((c) => c.getFirstPropertyValue("tzid") === zone.tzid)) {
    calendar.addSubcomponent(parseComponent(zone.component.toString()));
  }
  setEventTime(vevent, "dtstart", start, zone);
  if (end) setEventTime(vevent, "dtend", end, zone);
}

// ---------------------------------------------------------------- contacts

function typesOf(prop: InstanceType<typeof ICAL.Property>): string[] {
  const raw = prop.getParameter("type");
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .flatMap((t) => String(t).split(","))
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t && t !== "internet" && t !== "pref" && t !== "voice");
}

export function parseContact(text: string): ContactData | null {
  let card: Component;
  try {
    card = parseComponent(text);
  } catch {
    return null;
  }
  if (card.name !== "vcard") return null;
  const n = card.getFirstPropertyValue("n");
  const nParts = Array.isArray(n) ? n.map((p) => (Array.isArray(p) ? p.join(" ") : String(p ?? ""))) : [];
  const org = card.getFirstPropertyValue("org");
  const bday = card.getFirstPropertyValue("bday");
  const fullName =
    stringValue(card, "fn") || [nParts[1], nParts[0]].filter(Boolean).join(" ").trim() || "(senza nome)";

  return {
    uid: stringValue(card, "uid"),
    fullName,
    givenName: nParts[1] ?? "",
    familyName: nParts[0] ?? "",
    emails: card
      .getAllProperties("email")
      .map((p) => ({ value: String(p.getFirstValue() ?? "").trim(), types: typesOf(p) }))
      .filter((e) => e.value),
    phones: card
      .getAllProperties("tel")
      .map((p) => ({ value: String(p.getFirstValue() ?? "").replace(/^tel:/i, "").trim(), types: typesOf(p) }))
      .filter((e) => e.value),
    organization: Array.isArray(org) ? org.filter(Boolean).join(", ") : org ? String(org) : "",
    birthday: bday ? String(bday).slice(0, 10) : null,
    note: stringValue(card, "note"),
    addresses: card
      .getAllProperties("adr")
      .map((p) => {
        const v = p.getFirstValue();
        const parts = Array.isArray(v) ? v.flat().map(String) : [String(v ?? "")];
        return parts.filter((s) => s.trim()).join(", ");
      })
      .filter(Boolean),
  };
}

export function buildContact(existing: string | null, uid: string, changes: ContactChanges): string {
  let card: Component;
  if (existing) {
    card = parseComponent(existing);
  } else {
    card = new ICAL.Component("vcard");
    card.updatePropertyWithValue("version", "3.0");
    card.updatePropertyWithValue("prodid", PRODID);
    card.updatePropertyWithValue("uid", uid);
  }

  let nameParts: string[] | null = null;
  if (changes.givenName !== undefined || changes.familyName !== undefined || !card.hasProperty("n")) {
    const current = card.getFirstPropertyValue("n");
    const parts = Array.isArray(current) ? current.map((p) => String(p ?? "")) : ["", "", "", "", ""];
    while (parts.length < 5) parts.push("");
    if (changes.familyName !== undefined) parts[0] = changes.familyName;
    if (changes.givenName !== undefined) parts[1] = changes.givenName;
    if (!parts[0] && !parts[1] && changes.fullName) {
      const words = changes.fullName.trim().split(/\s+/);
      parts[1] = words.slice(0, -1).join(" ") || words[0] || "";
      parts[0] = words.length > 1 ? words[words.length - 1]! : "";
    }
    nameParts = parts;
    card.removeAllProperties("n");
    const prop = new ICAL.Property("n", card);
    prop.setValue(parts as unknown as string);
    card.addProperty(prop);
  }

  const fullName =
    changes.fullName ??
    (changes.givenName !== undefined || changes.familyName !== undefined
      ? [nameParts?.[1], nameParts?.[0]].filter(Boolean).join(" ")
      : undefined);
  if (fullName !== undefined && fullName.trim()) card.updatePropertyWithValue("fn", fullName.trim());
  if (!card.hasProperty("fn")) card.updatePropertyWithValue("fn", "(senza nome)");

  const setValues = (name: "email" | "tel", values: ContactValue[] | undefined) => {
    if (values === undefined) return;
    card.removeAllProperties(name);
    for (const v of values) {
      if (!v.value.trim()) continue;
      const prop = new ICAL.Property(name, card);
      prop.setValue(v.value.trim());
      const types = v.types.map((t) => t.toUpperCase()).filter(Boolean);
      if (name === "email") types.unshift("INTERNET");
      if (types.length > 0) prop.setParameter("type", types.length === 1 ? types[0]! : types);
      card.addProperty(prop);
    }
  };
  setValues("email", changes.emails);
  setValues("tel", changes.phones);

  setText(card, "org", changes.organization);
  setText(card, "note", changes.note);
  if (changes.birthday !== undefined) {
    card.removeAllProperties("bday");
    if (changes.birthday) card.updatePropertyWithValue("bday", changes.birthday);
  }
  card.updatePropertyWithValue("rev", nowUtc().toString().replace(/[-:]/g, ""));
  return card.toString() + "\r\n";
}

/** Splits a multi-contact .vcf export (e.g. Google Contacts) into single vCards. */
export function splitVcards(text: string): string[] {
  const unix = text.replace(/\r\n/g, "\n");
  const out: string[] = [];
  const re = /^BEGIN:VCARD\s*$[\s\S]*?^END:VCARD\s*$/gim;
  for (const match of unix.matchAll(re)) out.push(match[0].replace(/\n/g, "\r\n") + "\r\n");
  return out;
}

/**
 * Gives a vCard a UID when it has none. The UID is derived from the content, so
 * importing the same export twice overwrites instead of duplicating.
 */
export function ensureContactUid(vcard: string): { uid: string; vcard: string } {
  const existing = /^UID[;:](?:[^:\r\n]*:)?(.+)$/im.exec(vcard)?.[1]?.trim();
  if (existing) return { uid: existing, vcard };
  const uid = `toro-${createHash("sha1").update(vcard).digest("hex").slice(0, 24)}`;
  return { uid, vcard: vcard.replace(/^END:VCARD\s*$/im, `UID:${uid}\r\nEND:VCARD`) };
}

/** Digits of a phone number without the leading international prefix noise, for matching. */
export function phoneDigits(value: string): string {
  return value.replace(/\D/g, "").replace(/^00/, "");
}
