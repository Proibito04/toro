import { makeCalendar } from "./dav-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { createPersonalDataServices } from "../src/services/personal-data.js";
import { SenderContactService } from "../src/services/sender-contact.service.js";
import { DavClient } from "../src/services/dav/dav-client.js";
import { ReminderTaskSyncService } from "../src/services/reminder-task-sync.service.js";
import { buildPersonalDataTools } from "../src/tools/personal-data.tools.js";
import {
  buildContact,
  buildEvent,
  buildTask,
  ensureContactUid,
  expandEvents,
  morningOf,
  parseContact,
  parseTask,
  splitVcards,
} from "../src/services/dav/icalendar.js";

describe("iCalendar / vCard helpers", () => {
  it("requests uncompressed address books so large card reports do not crash Node's HTTP parser", async () => {
    let encoding: string | null = null;
    const client = new DavClient({
      baseUrl: "http://localhost", username: "test", password: "x",
      fetchImpl: async (_url, init) => {
        encoding = new Headers(init?.headers).get("accept-encoding");
        return new Response("<multistatus/>", { status: 207 });
      },
    });
    expect(await client.listAddressObjects("/book/")).toEqual([]);
    expect(encoding).toBe("identity");
  });

  it("builds and parses a task, keeping unknown properties on update", () => {
    const created = buildTask(null, "uid-1", {
      title: "Pagare bolletta",
      notes: "Entro venerdì",
      due: "2026-12-18T14:30:00Z",
      status: "open",
      recurrence: "monthly",
      priority: 1,
      toroReminderId: "rem_1",
    });
    const withAlarm = created.replace(
      "END:VTODO",
      "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:x\r\nEND:VALARM\r\nX-APPLE-SORT-ORDER:42\r\nEND:VTODO"
    );
    const task = parseTask(withAlarm)!;
    expect(task).toMatchObject({
      uid: "uid-1",
      title: "Pagare bolletta",
      notes: "Entro venerdì",
      due: "2026-12-18T14:30:00.000Z",
      status: "open",
      recurrence: "monthly",
      priority: 1,
      toroReminderId: "rem_1",
    });

    const done = buildTask(withAlarm, "uid-1", { status: "completed" });
    expect(parseTask(done)!.status).toBe("completed");
    expect(parseTask(done)!.completedAt).not.toBeNull();
    expect(done).toContain("BEGIN:VALARM");
    expect(done).toContain("X-APPLE-SORT-ORDER:42");
    expect(done).toContain("SEQUENCE:2");
  });

  it("treats a date-only due as 09:00 that day and keeps it date-only when unchanged", () => {
    const ics = buildTask(null, "u", { title: "Compleanno", due: "2026-12-20" });
    const task = parseTask(ics)!;
    expect(task.dueIsDate).toBe(true);
    expect(task.dueDate).toBe("2026-12-20");
    expect(task.due).toBe(morningOf("2026-12-20"));
    const renamed = buildTask(ics, "u", { title: "Compleanno Marco", due: task.due });
    expect(renamed).toMatch(/DUE;VALUE=DATE:20261220/);
  });

  it("does not report complex repetitions as simple ones", () => {
    const ics = buildTask(null, "u", { title: "x", due: "2026-12-20T10:00:00Z" }).replace(
      "END:VTODO",
      "RRULE:FREQ=WEEKLY;INTERVAL=2\r\nEND:VTODO"
    );
    const task = parseTask(ics)!;
    expect(task.recurrence).toBe("none");
    expect(task.rrule).toBe("FREQ=WEEKLY;INTERVAL=2");
  });

  it("expands recurring events with exceptions into a range", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VTIMEZONE",
      "TZID:Europe/Rome",
      "BEGIN:STANDARD",
      "DTSTART:19701025T030000",
      "TZOFFSETFROM:+0200",
      "TZOFFSETTO:+0100",
      "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:19700329T020000",
      "TZOFFSETFROM:+0100",
      "TZOFFSETTO:+0200",
      "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:standup",
      "SUMMARY:Standup",
      "DTSTART;TZID=Europe/Rome:20261214T093000",
      "DTEND;TZID=Europe/Rome:20261214T094500",
      "RRULE:FREQ=DAILY;COUNT=10",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:standup",
      "RECURRENCE-ID;TZID=Europe/Rome:20261216T093000",
      "SUMMARY:Standup (spostato)",
      "DTSTART;TZID=Europe/Rome:20261216T110000",
      "DTEND;TZID=Europe/Rome:20261216T111500",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const occ = expandEvents(ics, new Date("2026-12-15T00:00:00Z"), new Date("2026-12-18T00:00:00Z"));
    expect(occ.map((o) => [o.title, o.start])).toEqual([
      ["Standup", "2026-12-15T08:30:00.000Z"],
      ["Standup (spostato)", "2026-12-16T10:00:00.000Z"],
      ["Standup", "2026-12-17T08:30:00.000Z"],
    ]);
    expect(occ[0]!.recurring).toBe(true);
  });

  it("builds events: default 1h duration, all-day, moving start keeps duration", () => {
    const ev = buildEvent(null, "e1", { title: "Dentista", start: "2026-12-18T15:00:00+01:00" });
    const [o] = expandEvents(ev, new Date("2026-12-01"), new Date("2027-01-01"));
    expect(o).toMatchObject({ start: "2026-12-18T14:00:00.000Z", end: "2026-12-18T15:00:00.000Z", allDay: false });

    const moved = buildEvent(ev, "e1", { start: "2026-12-19T10:00:00Z" });
    const [m] = expandEvents(moved, new Date("2026-12-01"), new Date("2027-01-01"));
    expect(m).toMatchObject({ start: "2026-12-19T10:00:00.000Z", end: "2026-12-19T11:00:00.000Z" });

    const allDay = buildEvent(null, "e2", { title: "Ferie", start: "2026-12-24", end: "2026-12-27" });
    const [a] = expandEvents(allDay, new Date("2026-12-01"), new Date("2027-01-01"));
    expect(a).toMatchObject({ start: "2026-12-24", end: "2026-12-27", allDay: true });
    expect(() => buildEvent(null, "e3", { title: "x", start: "2026-12-24T10:00:00Z", end: "2026-12-24T09:00:00Z" })).toThrow();
  });

  it("parses a Google export, gives UIDs that are stable across imports, and edits contacts", () => {
    const vcf = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:Mario Rossi",
      "N:Rossi;Mario;;;",
      "item1.EMAIL;TYPE=INTERNET:mario@example.it",
      "item1.X-ABLabel:Lavoro",
      "TEL;TYPE=CELL:+39 333 123 4567",
      "ORG:Acme Srl;",
      "END:VCARD",
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:Anna",
      "UID:abc",
      "END:VCARD",
      "",
    ].join("\n");
    const cards = splitVcards(vcf);
    expect(cards).toHaveLength(2);
    const first = ensureContactUid(cards[0]!);
    expect(first.uid).toMatch(/^toro-/);
    expect(ensureContactUid(cards[0]!).uid).toBe(first.uid);
    expect(ensureContactUid(cards[1]!).uid).toBe("abc");

    const c = parseContact(first.vcard)!;
    expect(c).toMatchObject({
      fullName: "Mario Rossi",
      givenName: "Mario",
      familyName: "Rossi",
      organization: "Acme Srl",
      emails: [{ value: "mario@example.it", types: [] }],
      phones: [{ value: "+39 333 123 4567", types: ["cell"] }],
    });

    const edited = parseContact(
      buildContact(first.vcard, "", { phones: [...c.phones, { value: "02 1234", types: ["work"] }], note: "Cliente" })
    )!;
    expect(edited.phones.map((p) => p.value)).toEqual(["+39 333 123 4567", "02 1234"]);
    expect(edited.note).toBe("Cliente");
    expect(edited.emails[0]!.value).toBe("mario@example.it");

    const created = parseContact(buildContact(null, "u2", { fullName: "Luca De Santis" }))!;
    expect(created).toMatchObject({ uid: "u2", fullName: "Luca De Santis", givenName: "Luca De", familyName: "Santis" });
  });
});

/**
 * Against a real Radicale. Start a throwaway one (no auth) and point the test at it:
 *   docker run -d --rm --name radicale-test -p 127.0.0.1:5299:5232 ghcr.io/kozea/radicale:stable
 *   (with "[auth] type = none" in its config)  TORO_TEST_CALDAV_URL=http://127.0.0.1:5299 npm test
 */
const liveUrl = process.env.TORO_TEST_CALDAV_URL;

describe.skipIf(!liveUrl)("Radicale (live)", () => {
  let database: ToroDatabase;
  afterEach(() => database?.close());

  function setup() {
    database = createDatabase(":memory:");
    const config = loadConfig({
      TORO_DB_PATH: ":memory:",
      CALDAV_URL: liveUrl,
      CALDAV_CALENDAR: "",
      CALDAV_EVENT_CALENDAR: "",
      CALDAV_USERNAME: `test${Date.now()}${Math.floor(Math.random() * 1000)}`,
      CALDAV_PASSWORD: "x",
    });
    const approvalService = new ApprovalService(database);
    const memoryService = new MemoryService(database);
    const { calendarService, contactService } = createPersonalDataServices(config, approvalService);
    const sync = new ReminderTaskSyncService(database, memoryService.reminders, calendarService!, createLogger("silent"), {
      intervalMs: 60_000,
    });
    return { approvalService, memoryService, reminders: memoryService.reminders, calendarService: calendarService!, contactService: contactService!, sync };
  }

  it("syncs task categories both ways without creating lists or following other calendars", async () => {
    const { reminders, calendarService, sync } = setup();

    const homes = await calendarService.client.discoverHomes();
    await expect(sync.syncNow()).rejects.toThrow("CALDAV_CALENDAR");
    expect(await calendarService.listCalendars()).toEqual([]);
    await makeCalendar(calendarService.client, `${homes.calendar}main/`, "Main", ["VEVENT", "VTODO", "VJOURNAL"]);
    const rem = reminders.create({ title: "Chiamare il commercialista", dueAt: "2026-12-18T09:00:00Z" });
    const daily = reminders.create({ title: "Vitamine", dueAt: "2026-12-18T07:00:00Z", recurrence: "daily" });
    const undated = reminders.create({ title: "Idee regali" });
    expect((await sync.syncNow({ force: true })).created).toBe(3);
    let tasks = await calendarService.listTasks({ list: "main" });
    expect(tasks.map((t) => t.title).sort()).toEqual(["Chiamare il commercialista", "Idee regali", "Vitamine"]);
    expect(tasks.find((t) => t.title === "Vitamine")!.recurrence).toBe("daily");
    expect(tasks.find((t) => t.title === "Idee regali")!.due).toBeNull();

    // Nothing changed: nothing written
    const idle = await sync.syncNow();
    expect(idle.pushed + idle.created + idle.pulled + idle.imported).toBe(0);

    // Phone moves and renames a task -> the reminder follows and pings again
    reminders.markNotified(rem.id);
    const remTask = tasks.find((t) => t.title === "Chiamare il commercialista")!;
    await calendarService.updateTask(remTask.id, { title: "Chiamare Rossi", due: "2026-12-19T10:00:00Z" });
    expect((await sync.syncNow()).pulled).toBe(1);
    expect(reminders.require(rem.id)).toMatchObject({ title: "Chiamare Rossi", dueAt: "2026-12-19T10:00:00.000Z", status: "pending" });

    // Toro snoozes -> phone sees the new due time
    reminders.snoozeUntil(rem.id, "2026-12-19T11:00:00Z");
    expect((await sync.syncNow()).pushed).toBe(1);
    expect((await calendarService.getTask(remTask.id)).due).toBe("2026-12-19T11:00:00.000Z");

    // Phone completes the daily one -> Toro completes it and the task moves to the next day
    const dailyTask = tasks.find((t) => t.title === "Vitamine")!;
    await calendarService.updateTask(dailyTask.id, { status: "completed" });
    // Complete it on its due date. Late completions skip every missed occurrence.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-18T08:00:00Z"));
    try {
      await sync.syncNow();
    } finally {
      clock.mockRestore();
    }
    expect(reminders.require(daily.id).status).toBe("done");
    const next = reminders.list({ status: "open" }).find((r) => r.title === "Vitamine")!;
    expect(next.dueAt).toBe("2026-12-19T07:00:00.000Z");
    expect(next.taskHref).toBe(dailyTask.id);
    expect(await calendarService.getTask(dailyTask.id)).toMatchObject({ status: "open", due: "2026-12-19T07:00:00.000Z" });

    // Other collections are ignored. A category change edits the same resource in place.
    await makeCalendar(calendarService.client, `${homes.calendar}casa/`, "Casa", ["VTODO"]);
    await calendarService.client.putObject(`${homes.calendar}casa/x.ics`, buildTask(null, "x", { title: "Other" }), "text/calendar");
    await calendarService.createTask({ title: "Ritirare pacco", due: "2026-12-20T16:00:00Z", categories: ["Casa", "Servizi"] });
    expect((await sync.syncNow()).imported).toBe(1);
    const pacco = reminders.list({ status: "open", category: "servizi" })[0]!;
    expect(pacco).toMatchObject({ source: "app", categories: ["Casa", "Servizi"] });
    const href = reminders.require(undated.id).taskHref!;
    reminders.update(undated.id, { categories: ["Spesa", "Produce"] });
    expect((await sync.syncNow()).pushed).toBe(1);
    expect((await calendarService.getTask(href)).categories).toEqual(["Spesa", "Produce"]);
    await calendarService.updateTask(href, { categories: ["Città", "Spesa"] });
    expect((await sync.syncNow()).pulled).toBe(1);
    expect(reminders.require(undated.id).categories).toEqual(["Città", "Spesa"]);
    reminders.update(undated.id, { listSlug: "urgente" });
    await sync.syncNow();
    expect((await calendarService.getTask(href)).categories).toEqual(["Urgente", "Spesa"]);
    expect((await calendarService.listCollections(true)).map((c) => c.displayName).sort()).toEqual(["Casa", "Main"]);
    await expect(calendarService.createTask({ title: "Wrong", list: "Casa" })).rejects.toThrow("Only");

    // Phone deletes a task -> reminder deleted; Toro deletes one -> gone from the phone
    await calendarService.deleteTask(remTask.id);
    expect((await sync.syncNow()).cancelled).toBe(1);
    expect(reminders.require(rem.id).status).toBe("cancelled");
    reminders.delete(undated.id);
    expect((await sync.syncNow()).deleted).toBe(1);
    expect(await calendarService.client.getObject(href)).toBeNull();

    // Toro completes a reminder -> task completed on the phone
    reminders.complete(pacco.id);
    expect((await sync.syncNow()).pushed).toBe(1);
    tasks = await calendarService.listTasks({ list: "main", status: "all" });
    expect(tasks.find((t) => t.title === "Ritirare pacco")!.status).toBe("completed");
  });

  it("serves events and contacts through the tools", async () => {
    const { approvalService, calendarService, contactService } = setup();
    await makeCalendar(calendarService.client,
      `${(await calendarService.client.discoverHomes()).calendar}personale/`,
      "Personale",
      ["VEVENT", "VTODO", "VJOURNAL"]
    );
    calendarService.invalidate();
    const tools = new Map(
      buildPersonalDataTools({ calendarService, contactService, approvalService }).map((t) => [t.name, t])
    );
    const ctx = { source: "mcp" as const, createdPendingActions: [], spawnedCodexTasks: [] };
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(tools.get(name)!.schema.parse(args), ctx);

    const ev = (await call("create_calendar_event", { title: "Cena", start: "2026-12-18T20:00:00+01:00", location: "Da Mario" })) as { id: string; calendar: string };
    expect(ev.calendar).toBe("Personale");
    const events = (await call("list_calendar_events", { from: "2026-12-18T00:00:00+01:00", to: "2026-12-19T00:00:00+01:00" })) as Array<{ title: string; end: string }>;
    expect(events).toEqual([expect.objectContaining({ title: "Cena", end: "2026-12-18T20:00:00.000Z" })]);
    await call("update_calendar_event", { event_id: ev.id, start: "2026-12-18T21:00:00+01:00" });
    const del = (await call("delete_calendar_event", { event_id: ev.id })) as { status: string; actionId: string };
    expect(del.status).toBe("pending_confirmation");
    await approvalService.approveAction(del.actionId);
    expect(await call("list_calendar_events", { from: "2026-12-18T00:00:00Z", to: "2026-12-20T00:00:00Z" })).toEqual([]);

    const contact = (await call("create_contact", {
      full_name: "Giulia Bianchi",
      phones: [{ value: "+39 347 111 2233", types: ["cell"] }],
    })) as { id: string };
    expect(await call("search_contacts", { query: "3471112233" })).toEqual([expect.objectContaining({ name: "Giulia Bianchi" })]);
    await call("update_contact", { contact_id: contact.id, emails: [{ value: "giulia@example.it" }] });
    expect(await call("search_contacts", { query: "bianchi giulia" })).toEqual([
      expect.objectContaining({ emails: ["giulia@example.it"] }),
    ]);
    const senders = new SenderContactService(database, contactService, createLogger("silent"));
    const sender = { role: "member", senderId: "393471112233@s.whatsapp.net" };
    await senders.refresh();
    expect(senders.resolve("whatsapp", sender)).toEqual({ id: contact.id, name: "Giulia Bianchi" });
    await call("update_contact", { contact_id: contact.id, organization: "Studio" });
    await senders.refresh();
    expect(senders.resolve("whatsapp", sender)?.organization).toBe("Studio");
    await call("create_contact", { full_name: "Another card", phones: [{ value: "00393471112233" }] });
    await senders.refresh();
    expect(senders.resolve("whatsapp", sender)).toBeUndefined();
  });
});
