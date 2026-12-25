import ICAL from "ical.js";
import { makeCalendar, phoneTasks } from "./dav-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { createPersonalDataServices } from "../src/services/personal-data.js";
import { CalendarService } from "../src/services/calendar.service.js";
import { ContactService } from "../src/services/contact.service.js";
import { NoteService } from "../src/services/note.service.js";
import { NoteSyncService } from "../src/services/note-sync.service.js";
import { SenderContactService } from "../src/services/sender-contact.service.js";
import { DavClient } from "../src/services/dav/dav-client.js";
import { ReminderTaskSyncService } from "../src/services/reminder-task-sync.service.js";
import { buildPersonalDataTools } from "../src/tools/personal-data.tools.js";
import {
  buildContact,
  buildEvent,
  buildJournal,
  buildTask,
  ensureContactUid,
  expandEvents,
  morningOf,
  parseContact,
  parseTask,
  plainFrequency,
  splitVcards,
} from "../src/services/dav/icalendar.js";

const ROME = [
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
];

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
      ...ROME,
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

  it("finds an occurrence moved into the range from after it, and events without a duration", () => {
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0",
      "BEGIN:VEVENT", "UID:a", "SUMMARY:Corso", "DTSTART:20270104T170000Z", "DTEND:20270104T180000Z", "RRULE:FREQ=WEEKLY", "END:VEVENT",
      "BEGIN:VEVENT", "UID:a", "RECURRENCE-ID:20270118T170000Z", "SUMMARY:Corso anticipato",
      "DTSTART:20270113T170000Z", "DTEND:20270113T180000Z", "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const titles = (from: string, to: string) => expandEvents(ics, new Date(from), new Date(to)).map((o) => [o.title, o.start]);
    expect(titles("2027-01-10T00:00:00Z", "2027-01-15T00:00:00Z")).toEqual([
      ["Corso", "2027-01-11T17:00:00.000Z"], ["Corso anticipato", "2027-01-13T17:00:00.000Z"],
    ]);
    expect(titles("2027-01-10T00:00:00Z", "2027-01-20T00:00:00Z")).toHaveLength(2);
    expect(titles("2027-01-15T00:00:00Z", "2027-01-20T00:00:00Z")).toEqual([]);

    const moment = ics.replace(/RRULE:FREQ=WEEKLY\r\n/, "").replace(/DTEND:20270104T180000Z\r\n/, "").replace(/BEGIN:VEVENT\r\nUID:a\r\nREC[^]*?END:VEVENT\r\n/, "");
    expect(expandEvents(moment, new Date("2027-01-04T17:00:00Z"), new Date("2027-01-05"))).toHaveLength(1);
    expect(expandEvents(moment, new Date("2027-01-03"), new Date("2027-01-04T17:00:00Z"))).toEqual([]);
  });

  it("skips an event with an unreadable date instead of failing the whole list", () => {
    const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:a", "SUMMARY:x", "DTSTART:garbage", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    expect(expandEvents(ics, new Date("2027-01-01"), new Date("2028-01-01"))).toEqual([]);
  });

  it("keeps the local hour of a repeating event when the clocks change", () => {
    vi.stubEnv("TZ", "Europe/Rome");
    try {
      const starts = (ics: string) => expandEvents(ics, new Date("2027-03-15"), new Date("2027-04-12")).map((o) => o.start);
      const before = ["2027-03-15T18:00:00.000Z", "2027-03-22T18:00:00.000Z"];
      const after = ["2027-03-29T17:00:00.000Z", "2027-04-05T17:00:00.000Z"];
      const weekly = buildEvent(null, "e", { title: "Palestra", start: "2027-03-15T19:00:00+01:00", recurrence: "weekly" });
      expect(starts(weekly)).toEqual([...before, ...after]);
      expect(weekly).toContain("DTSTART;TZID=Europe/Rome:20270315T190000");
      expect(weekly.match(/BEGIN:VTIMEZONE/g)).toHaveLength(1);

      // Repeated later, or moved: the same
      const once = buildEvent(null, "e", { title: "Palestra", start: "2027-03-15T19:00:00+01:00" });
      expect(once).toContain("DTSTART:20270315T180000Z");
      expect(starts(buildEvent(once, "e", { recurrence: "weekly" }))).toEqual([...before, ...after]);
      const later = buildEvent(weekly, "e", { start: "2027-03-15T20:00:00+01:00" });
      expect(starts(later)).toEqual([...before, ...after].map((at) => new Date(Date.parse(at) + 3600_000).toISOString()));
      expect(later.match(/BEGIN:VTIMEZONE/g)).toHaveLength(1);
      expect(starts(buildEvent(weekly, "e", { recurrence: "none" }))).toEqual(["2027-03-15T18:00:00.000Z"]);
    } finally {
      vi.unstubAllEnvs();
    }
    // Another server zone: its own clock changes, or none at all
    for (const [zone, start, expected] of [
      ["America/New_York", "2027-03-08T09:00:00-05:00", ["2027-03-08T14:00:00.000Z", "2027-03-15T13:00:00.000Z"]],
      ["UTC", "2027-03-08T09:00:00Z", ["2027-03-08T09:00:00.000Z", "2027-03-15T09:00:00.000Z"]],
    ] as const) {
      vi.stubEnv("TZ", zone);
      try {
        const ics = buildEvent(null, "e", { title: "x", start, recurrence: "weekly" });
        expect(expandEvents(ics, new Date("2027-03-08"), new Date("2027-03-20")).map((o) => o.start)).toEqual(expected);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it("preserves exclusions on existing UTC series when editing their start", () => {
    vi.stubEnv("TZ", "Europe/Rome");
    try {
      const series = [
        "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:e", "SUMMARY:Meeting",
        "DTSTART:20270315T180000Z", "DTEND:20270315T190000Z", "RRULE:FREQ=WEEKLY",
        "EXDATE:20270329T180000Z", "END:VEVENT", "END:VCALENDAR",
      ].join("\r\n");
      const edited = buildEvent(series, "e", { start: "2027-03-22T18:00:00Z" });
      expect(expandEvents(edited, new Date("2027-03-20"), new Date("2027-04-10")).map(o => o.start))
        .toEqual(["2027-03-22T18:00:00.000Z", "2027-04-05T18:00:00.000Z"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the time zone the phone gave to an event", () => {
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0", ...ROME, "BEGIN:VEVENT", "UID:p", "SUMMARY:Cena",
      "DTSTART;TZID=Europe/Rome:20270315T200000", "DTEND;TZID=Europe/Rome:20270315T220000", "RRULE:FREQ=WEEKLY", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    const longer = buildEvent(ics, "p", { end: "2027-03-15T23:00:00+01:00" });
    expect(longer).toContain("DTSTART;TZID=Europe/Rome:20270315T200000");
    expect(longer).toContain("DTEND;TZID=Europe/Rome:20270315T230000");
    const moved = buildEvent(ics, "p", { start: "2027-03-15T18:00:00Z" });
    expect(moved).toContain("DTSTART;TZID=Europe/Rome:20270315T190000");
    expect(moved).toContain("DTEND;TZID=Europe/Rome:20270315T210000");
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

    // Updating only givenName or only familyName preserves the other half in FN
    const renamedGiven = parseContact(buildContact(first.vcard, "", { givenName: "Luigi" }))!;
    expect(renamedGiven).toMatchObject({ fullName: "Luigi Rossi", givenName: "Luigi", familyName: "Rossi" });
    const renamedFamily = parseContact(buildContact(first.vcard, "", { familyName: "Verdi" }))!;
    expect(renamedFamily).toMatchObject({ fullName: "Mario Verdi", givenName: "Mario", familyName: "Verdi" });
  });

  it("follows DAV redirects within the server and stops before forwarding private data elsewhere", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "/calendar/real" } }))
      .mockResolvedValueOnce(new Response(null, { status: 308, headers: { location: "https://other.test/" } }));
    const client = new DavClient({ baseUrl: "https://dav.test/", username: "test", password: "example", fetchImpl });
    await expect(client.request("PUT", "/calendar/object", { body: "test" })).rejects.toThrow(/cross-origin/);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["https://dav.test/calendar/object", "https://dav.test/calendar/real"]);
    expect(fetchImpl.mock.calls[0][1].redirect).toBe("manual");
  });

  it("handles malformed iCalendar safely and blocks cross-origin or path-traversal DAV IDs", async () => {
    expect(parseTask("NOT VALID ICAL")).toBeNull();
    expect(expandEvents("NOT VALID ICAL", new Date(0), new Date("2030-01-01"))).toEqual([]);

    const client = new DavClient({
      baseUrl: "http://127.0.0.1:5232",
      username: "test",
      password: "secret",
      fetchImpl: vi.fn(async () => new Response("<multistatus/>", { status: 207 })),
    });
    expect(() => client.urlOf("https://evil.test/edo/main/a.ics")).toThrow(/cross-origin/);
    expect(() => client.urlOf("//evil.test/edo/main/a.ics")).toThrow(/cross-origin/);

    const cal = new CalendarService(client);
    vi.spyOn(cal, "primaryCalendar").mockResolvedValue({
      href: "/edo/main/",
      kind: "calendar",
      displayName: "Main",
      components: ["VEVENT", "VTODO", "VJOURNAL"],
      color: null,
      ctag: "c1",
    });
    await expect(cal.collectionOf("/edo/main/..%2Fother%2Fsecret.ics")).rejects.toThrow(/Not a calendar item id/);
    await expect(cal.collectionOf("https://evil.test/edo/main/a.ics")).rejects.toThrow(/Not a calendar item id/);
    await expect(cal.collectionOf("/edo/main/a.ics?raw=1")).rejects.toThrow(/Not a calendar item id/);
    await expect(cal.listEvents({ from: "not-a-date", to: "2030-01-01" })).rejects.toThrow(/ISO-8601/);

    const contacts = new ContactService(client, { defaultAddressBookSlug: "contacts" });
    vi.spyOn(contacts, "listAddressBooks").mockResolvedValue([
      { href: "/edo/contacts/", kind: "addressbook", displayName: "Contacts", components: [], color: null, ctag: "c1" },
    ]);
    await expect(contacts.get("/edo/contacts/..%2Fsecret.vcf")).rejects.toThrow(/Not a contact id/);
    await expect(contacts.get("https://evil.test/edo/contacts/a.vcf")).rejects.toThrow(/Not a contact id/);
  });

  it("coalesces sync debounce timers, stops cleanly, and preserves renamed phone tasks", async () => {
    const db = createDatabase(":memory:");
    try {
      const memory = new MemoryService(db);
      const noteService = new NoteService(db);
      const primary = {
        href: "/edo/main/",
        kind: "calendar" as const,
        displayName: "Main",
        components: ["VEVENT", "VTODO", "VJOURNAL"],
        color: null,
        ctag: "ctag-1",
      };
      const objects = new Map<string, { href: string; etag: string; data: string }>();
      let ctagSeq = 1;
      const fakeClient = {
        urlOf: (h: string) => `http://127.0.0.1:5232${h}`,
        listCollections: vi.fn(async () => [{ ...primary, ctag: `ctag-${ctagSeq}` }]),
        listCalendarObjects: vi.fn(async (_href: string, comp: string) =>
          [...objects.values()].filter((o) => o.data.includes(`BEGIN:${comp}`))
        ),
        putObject: vi.fn(async (href: string, data: string) => {
          ctagSeq++;
          const etag = `"e-${ctagSeq}"`;
          objects.set(href, { href, etag, data });
          return etag;
        }),
        deleteObject: vi.fn(async (href: string) => {
          ctagSeq++;
          objects.delete(href);
        }),
        getObject: vi.fn(async (href: string) => objects.get(href) ?? null),
      } as unknown as DavClient;

      const calendarService = new CalendarService(fakeClient);
      const reminderSync = new ReminderTaskSyncService(db, memory.reminders, calendarService, createLogger("silent"), {
        intervalMs: 60_000,
      });
      const noteSync = new NoteSyncService(db, noteService, calendarService, createLogger("silent"), {
        intervalMs: 60_000,
      });

      // 1. Phone renames a linked VTODO href while preserving X-TORO-REMINDER-ID -> must relink, not delete
      const rem = memory.reminders.create({ title: "Renew passport", dueAt: "2026-12-20T09:00:00Z" });
      await reminderSync.syncNow({ force: true });
      const oldHref = memory.reminders.require(rem.id).taskHref!;
      const movedObj = objects.get(oldHref)!;
      objects.delete(oldHref);
      const newHref = "/edo/main/phone-renamed.ics";
      objects.set(newHref, { ...movedObj, href: newHref, etag: '"e-renamed"' });
      ctagSeq++;

      const report = await reminderSync.syncNow({ force: true });
      expect(report.cancelled).toBe(0);
      expect(report.deleted).toBe(0);
      expect(memory.reminders.require(rem.id)).toMatchObject({ status: "pending", taskHref: newHref });
      expect(objects.has(newHref)).toBe(true);

      // 2. Burst of requestSync() coalesces into one run and stop() cancels pending debounce timer
      vi.useFakeTimers();
      try {
        const noteSyncSpy = vi.spyOn(noteSync, "syncNow").mockResolvedValue({
          skipped: false, pulled: 0, imported: 0, deletedLocal: 0, pushed: 0, created: 0, deletedRemote: 0, errors: [],
        });
        for (let i = 0; i < 10; i++) noteSync.requestSync();
        await vi.advanceTimersByTimeAsync(350);
        expect(noteSyncSpy).toHaveBeenCalledTimes(1);

        noteSync.requestSync();
        noteSync.stop();
        await vi.advanceTimersByTimeAsync(1000);
        expect(noteSyncSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }

      // 3. External DB write arriving during async Step 3 push is NOT swallowed by lastLocalStamp
      const n1 = noteService.create({ title: "First note", body: "v1" });
      let createdDuringPush = false;
      const origPut = fakeClient.putObject as ReturnType<typeof vi.fn>;
      origPut.mockImplementationOnce(async (href: string, data: string) => {
        if (!createdDuringPush) {
          createdDuringPush = true;
          // Simulate an external process editing the DB with a newer timestamp during Step 3
          const n2 = noteService.create({ title: "External note", body: "from stdio" }, "sync");
          db.sqlite.prepare("UPDATE notes SET updated_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").run(n2.id);
        }
        ctagSeq++;
        const etag = `"e-${ctagSeq}"`;
        objects.set(href, { href, etag, data });
        return etag;
      });
      const noteSync2 = new NoteSyncService(db, noteService, calendarService, createLogger("silent"), {
        intervalMs: 60_000,
      });
      await noteSync2.syncNow({ force: true });
      // Keep ctag unchanged on next check: lastLocalStamp mismatch must still trigger sync!
      const ctagBefore = ctagSeq;
      const nextReport = await noteSync2.syncNow();
      expect(ctagBefore).toBeGreaterThan(0);
      expect(nextReport.skipped).toBe(false);
      expect(nextReport.created).toBe(1);
      expect(buildJournal(null, n1.id, { title: "ok" })).toContain("BEGIN:VJOURNAL");
    } finally {
      db.close();
    }
  });
});

describe("phone sync without a server", () => {
  let db: ToroDatabase;
  afterEach(() => db.close());

  /** One calendar in memory. `edit` is the phone writing an item. */
  function phone() {
    db = createDatabase(":memory:");
    const objects = new Map<string, { href: string; etag: string; data: string }>();
    let seq = 0;
    const put = async (href: string, data: string) => {
      const etag = `"e-${++seq}"`;
      objects.set(href, { href, etag, data });
      return etag;
    };
    const client = {
      listCollections: async () => [{
        href: "/edo/main/", kind: "calendar", displayName: "Main", components: ["VEVENT", "VTODO", "VJOURNAL"],
        color: null, ctag: `c-${seq}`,
      }],
      listCalendarObjects: async (_href: string, kind: string) => [...objects.values()].filter((o) => o.data.includes(`BEGIN:${kind}`)),
      putObject: put,
      deleteObject: async (href: string) => void (seq++, objects.delete(href)),
      getObject: async (href: string) => objects.get(href) ?? null,
    } as unknown as DavClient;
    const calendar = new CalendarService(client);
    const { reminders } = new MemoryService(db);
    const notes = new NoteService(db);
    const logger = createLogger("silent");
    const options = { intervalMs: 60_000 };
    return {
      objects, reminders, notes, calendar,
      tasks: new ReminderTaskSyncService(db, reminders, calendar, logger, options),
      journals: new NoteSyncService(db, notes, calendar, logger, options),
      edit: put,
    };
  }

  const vtodo = (uid: string, ...lines: string[]) =>
    ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VTODO", `UID:${uid}`, ...lines, "END:VTODO", "END:VCALENDAR", ""].join("\r\n");

  it("keeps syncing when a task has an unreadable date", async () => {
    const t = phone();
    await t.edit("/edo/main/broken.ics", vtodo("broken", "SUMMARY:Senza data", "DUE:garbage", "LAST-MODIFIED:x"));
    await t.edit("/edo/main/good.ics", vtodo("good", "SUMMARY:Pagare", "DUE:20270110T090000Z"));
    const mine = t.reminders.create({ title: "Da Toro" });
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ imported: 2, created: 1, errors: [] });
    expect(t.reminders.list().map((r) => [r.title, r.dueAt])).toEqual(expect.arrayContaining([
      ["Senza data", null], ["Pagare", "2027-01-10T09:00:00.000Z"], ["Da Toro", null],
    ]));
    expect(t.reminders.require(mine.id).taskHref).not.toBeNull();
    const objects = await t.calendar.listTaskObjects(await t.calendar.primaryCalendar());
    const tasks = objects.map(({ data }) => parseTask(data)!);
    expect(tasks.map((task) => task.title).sort()).toEqual(["Da Toro", "Pagare", "Senza data"]);
    expect(tasks.every((task) => task.status === "open")).toBe(true);
  });

  it("distinguishes malformed dates on linked items from intentionally removed dates", async () => {
    const t = phone();
    const r = t.reminders.create({ title: "Due", dueAt: "2027-01-10T09:00:00Z" });
    const n = t.notes.create({ title: "Dated", date: "2027-01-10" });
    await t.tasks.syncNow({ force: true });
    await t.journals.syncNow({ force: true });
    const task = t.reminders.require(r.id);
    const note = t.notes.require(n.id);
    const rawTask = t.objects.get(task.taskHref!)!.data;
    const rawNote = t.objects.get(note.davHref!)!.data;
    await t.edit(task.taskHref!, rawTask.replace(/^DUE.*$/m, "DUE:garbage"));
    await t.edit(note.davHref!, rawNote.replace(/^DTSTART.*$/m, "DTSTART:garbage"));
    await t.tasks.syncNow();
    await t.journals.syncNow();
    expect(t.reminders.require(r.id)).toMatchObject({ dueAt: task.dueAt, taskEtag: task.taskEtag });
    expect(t.notes.require(n.id)).toMatchObject({ date: note.date, davEtag: note.davEtag });
    await t.edit(task.taskHref!, buildTask(rawTask, r.id, { due: null }));
    await t.edit(note.davHref!, buildJournal(rawNote, n.id, { date: null }));
    await t.tasks.syncNow();
    await t.journals.syncNow();
    expect(t.reminders.require(r.id).dueAt).toBeNull();
    expect(t.notes.require(n.id).date).toBeNull();
  });

  it("links a note to a project without touching the phone, and follows new categories from there", async () => {
    const t = phone();
    const { id } = t.notes.create({ title: "Dominio", tags: ["Shop"] });
    for (const slug of ["demo", "shop"]) {
      db.sqlite.prepare("INSERT INTO projects (id, slug, name, root_path, created_at, updated_at) VALUES (?, ?, ?, '/x', '', '')").run(slug, slug, slug);
    }
    await t.journals.syncNow({ force: true });
    const { davHref, davSyncedHash } = t.notes.require(id);
    const synced = t.objects.get(davHref!)!;
    // The project is not a synced field
    t.notes.update(id, { projectId: "shop" });
    expect(await t.journals.syncNow()).toMatchObject({ pulled: 0, pushed: 0, errors: [] });
    expect(t.notes.require(id)).toMatchObject({ projectId: "shop", davSyncedHash });
    expect(t.objects.get(davHref!)).toEqual(synced);
    await t.edit(davHref!, buildJournal(synced.data, id, { categories: ["Demo"] }));
    expect(await t.journals.syncNow()).toMatchObject({ pulled: 1, pushed: 0, errors: [] });
    expect(t.notes.require(id)).toMatchObject({ projectId: "demo", tags: ["Demo"] });
  });

  // The owner has not decided this yet: projectId stays null here if commit cc7a337 is applied, see docs/notes-migration.md
  it("links a note to a project registered after it when only its text changes on the phone", async () => {
    const t = phone();
    const { id } = t.notes.create({ title: "Dominio", body: "Scade", tags: ["Shop"], date: "2027-05-10" });
    await t.journals.syncNow({ force: true });
    db.sqlite.exec("INSERT INTO projects (id, slug, name, root_path, created_at, updated_at) VALUES ('shop', 'shop', 'Shop', '/x', '', '')");
    const { davHref } = t.notes.require(id);
    const origins: string[] = [];
    t.notes.onChange((change) => origins.push(change.origin));
    await t.edit(davHref!, buildJournal(t.objects.get(davHref!)!.data, id, { body: "Scade a maggio" }));
    expect(await t.journals.syncNow()).toMatchObject({ pulled: 1, pushed: 0, errors: [] });
    expect(t.notes.require(id)).toMatchObject({
      title: "Dominio", body: "Scade a maggio", tags: ["Shop"], date: "2027-05-10", projectId: "shop", notebookSlug: "notes-project-shop",
    });
    // It came from the phone, so it is not sent back (D6)
    expect(new Set(origins)).toEqual(new Set(["sync"]));
    expect(await t.journals.syncNow({ force: true })).toMatchObject({ pulled: 0, pushed: 0 });
  });

  it.each([
    ["55a24ee3437cf255724cc25c6824e74d18f545bd", { title: "Dominio", tags: ["Shop"] }],
    ["6e715764131f17898d9d1e990b27fc271c6beea3", { title: "Dominio", body: "Scade a maggio", tags: ["Shop", "Casa"], date: "2027-05-10T09:00:00.123Z" }],
  ])("keeps the stored hash %s of an untouched note (D7)", async (hash, fields) => {
    // Computed before the migration, at 534bd5b. Another hash makes every note look edited and pushes it again
    const t = phone();
    const { id } = t.notes.create(fields);
    expect(await t.journals.syncNow({ force: true })).toMatchObject({ created: 1, errors: [] });
    const { davHref, davSyncedHash } = t.notes.require(id);
    expect(davSyncedHash).toBe(hash);
    const synced = t.objects.get(davHref!);
    expect(await t.journals.syncNow({ force: true })).toMatchObject({ skipped: false, pulled: 0, pushed: 0, created: 0, errors: [] });
    expect(t.notes.require(id).davSyncedHash).toBe(hash);
    expect(t.objects.get(davHref!)).toBe(synced);
  });

  it("keeps what he changed on the phone when he also completed the task there", async () => {
    const t = phone();
    const r = t.reminders.create({ title: "Chiamare Rossi", notes: "ufficio", dueAt: "2027-01-10T09:00:00Z" });
    await t.tasks.syncNow({ force: true });
    const href = t.reminders.require(r.id).taskHref!;
    await t.edit(href, buildTask(t.objects.get(href)!.data, r.id, { title: "Chiamare Bianchi", notes: "cellulare", status: "completed" }));
    await t.tasks.syncNow();
    expect(t.reminders.require(r.id)).toMatchObject({ title: "Chiamare Bianchi", notes: "cellulare", status: "done" });
    expect(parseTask(t.objects.get(href)!.data)).toMatchObject({ title: "Chiamare Bianchi", notes: "cellulare", status: "completed" });
  });

  it("does not link a cleared project again when he changes something else on the phone", async () => {
    const t = phone();
    for (const slug of ["demo", "shop"]) {
      db.sqlite.prepare("INSERT INTO projects (id, slug, name, root_path, created_at, updated_at) VALUES (?, ?, ?, '/x', '', '')").run(slug, slug, slug);
    }
    const { id } = t.reminders.create({ title: "Dominio", projectId: "demo", categories: ["Shop"] });
    t.reminders.update(id, { projectId: null });
    await t.tasks.syncNow({ force: true });
    const href = t.reminders.require(id).taskHref!;
    const edit = (changes: Parameters<typeof buildTask>[2]) =>
      t.edit(href, buildTask(t.objects.get(href)!.data, id, changes)).then(() => t.tasks.syncNow());
    await edit({ title: "Rinnovare il dominio" });
    expect(t.reminders.require(id)).toMatchObject({ title: "Rinnovare il dominio", projectId: null, categories: ["Shop"] });
    // New categories from the phone still choose the project
    await edit({ categories: ["Demo"] });
    expect(t.reminders.require(id)).toMatchObject({ projectId: "demo", categories: ["Demo"] });
  });

  it("keeps an older recurrence until he changes or removes it on the phone", async () => {
    const t = phone();
    const { id } = t.reminders.create({ title: "Bollo", dueAt: "2027-01-10T09:00:00Z" });
    db.sqlite.prepare("UPDATE reminders SET recurrence = 'yearly' WHERE id = ?").run(id);
    await t.tasks.syncNow({ force: true });
    const href = t.reminders.require(id).taskHref!;
    expect(t.objects.get(href)!.data).toContain("RRULE:FREQ=YEARLY");
    await t.edit(href, buildTask(t.objects.get(href)!.data, id, { title: "Bollo auto" }));
    await t.tasks.syncNow();
    expect(t.reminders.require(id)).toMatchObject({ title: "Bollo auto", recurrence: "yearly" });
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 0, pushed: 0 });
    for (const recurrence of ["weekly", "none"] as const) {
      db.sqlite.prepare("UPDATE reminders SET recurrence = 'yearly' WHERE id = ?").run(id);
      await t.edit(href, buildTask(t.objects.get(href)!.data, id, { recurrence }).replace(/^LAST-MODIFIED.*$/m, "LAST-MODIFIED:20990101T000000Z"));
      await t.tasks.syncNow();
      expect(t.reminders.require(id).recurrence).toBe(recurrence);
    }
  });

  it.each([
    ["every 2 weeks", "FREQ=WEEKLY;INTERVAL=2"],
    ["every 2 years", "FREQ=YEARLY;INTERVAL=2"],
    ["every year in May", "FREQ=YEARLY;BYMONTH=5"],
  ])("a repetition he chose on the phone (%s) replaces an older one and survives edits in Toro", async (_, rule) => {
    const t = phone();
    const { id } = t.reminders.create({ title: "Bollo", dueAt: "2027-01-10T09:00:00Z" });
    db.sqlite.prepare("UPDATE reminders SET recurrence = 'yearly' WHERE id = ?").run(id);
    await t.tasks.syncNow({ force: true });
    const href = t.reminders.require(id).taskHref!;
    const task = () => parseTask(t.objects.get(href)!.data)!;
    await t.edit(href, t.objects.get(href)!.data.replace("RRULE:FREQ=YEARLY", `RRULE:${rule}`));
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 1, pushed: 0 });
    // Toro has no word for it, as for every other task with such a rule
    expect(t.reminders.require(id).recurrence).toBe("none");
    t.reminders.update(id, { title: "Bollo auto" });
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 0, pushed: 1 });
    expect(task()).toMatchObject({ title: "Bollo auto", rrule: rule });
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 0, pushed: 0 });
    // A repetition chosen in Toro still wins
    t.reminders.update(id, { recurrence: "monthly" });
    await t.tasks.syncNow({ force: true });
    expect(task().rrule).toBe("FREQ=MONTHLY");
  });

  it("does not write an older recurrence over a rule from the phone that it has not read yet", async () => {
    const t = phone();
    const { id } = t.reminders.create({ title: "Bollo", dueAt: "2027-01-10T09:00:00Z" });
    db.sqlite.prepare("UPDATE reminders SET recurrence = 'yearly' WHERE id = ?").run(id);
    await t.tasks.syncNow({ force: true });
    const href = t.reminders.require(id).taskHref!;
    await t.edit(href, t.objects.get(href)!.data
      .replace("RRULE:FREQ=YEARLY", "RRULE:FREQ=WEEKLY;INTERVAL=2").replace(/^LAST-MODIFIED.*$/m, "LAST-MODIFIED:20200101T000000Z"));
    // The newer edit wins, but it did not touch the repetition
    t.reminders.update(id, { title: "Bollo auto" });
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 0, pushed: 1 });
    expect(parseTask(t.objects.get(href)!.data)).toMatchObject({ title: "Bollo auto", rrule: "FREQ=WEEKLY;INTERVAL=2" });
    expect(t.reminders.require(id)).toMatchObject({ title: "Bollo auto", recurrence: "none" });
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 0, pushed: 0 });
  });

  it("an older recurrence stays when the phone writes the same rule in other words", async () => {
    const t = phone();
    const { id } = t.reminders.create({ title: "Bollo", dueAt: "2027-01-10T09:00:00Z" });
    db.sqlite.prepare("UPDATE reminders SET recurrence = 'yearly' WHERE id = ?").run(id);
    await t.tasks.syncNow({ force: true });
    const href = t.reminders.require(id).taskHref!;
    await t.edit(href, t.objects.get(href)!.data.replace("RRULE:FREQ=YEARLY", "RRULE:FREQ=YEARLY;INTERVAL=1;WKST=SU"));
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 1, pushed: 0 });
    expect(t.reminders.require(id).recurrence).toBe("yearly");
    const { rrule } = parseTask(t.objects.get(href)!.data)!;
    t.reminders.update(id, { title: "Bollo auto" });
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 0, pushed: 1 });
    expect(parseTask(t.objects.get(href)!.data)).toMatchObject({ title: "Bollo auto", rrule });
    expect(t.reminders.require(id).recurrence).toBe("yearly");
    expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 0, pushed: 0 });
  });

  it("reads the frequency only from a rule that says nothing else", () => {
    expect([
      "FREQ=YEARLY", "FREQ=YEARLY;WKST=MO", "INTERVAL=1;FREQ=DAILY", "FREQ=YEARLY;INTERVAL=2", "FREQ=WEEKLY;INTERVAL=10",
      "FREQ=DAILY;COUNT=10", "FREQ=WEEKLY;BYDAY=MO", "", null,
    ].map(plainFrequency)).toEqual(["yearly", "yearly", "daily", null, null, null, null, null, null]);
  });

  it("reads again only the items that changed", async () => {
    const t = phone();
    for (let i = 0; i < 5; i++) {
      t.reminders.create({ title: `Task ${i}` });
      t.notes.create({ title: `Note ${i}` });
    }
    await t.tasks.syncNow({ force: true });
    await t.journals.syncNow({ force: true });
    const task = t.reminders.list()[0]!;
    await t.edit(task.taskHref!, buildTask(t.objects.get(task.taskHref!)!.data, task.id, { title: "Nuovo" }));
    const note = t.notes.list()[0]!;
    await t.edit(note.davHref!, buildJournal(t.objects.get(note.davHref!)!.data, note.id, { title: "Nuova" }));
    const parse = vi.spyOn(ICAL, "parse");
    try {
      expect(await t.tasks.syncNow({ force: true })).toMatchObject({ pulled: 1, pushed: 0 });
      expect(await t.journals.syncNow({ force: true })).toMatchObject({ pulled: 1, pushed: 0 });
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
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
    const main = `${homes.calendar}main/`;
    await makeCalendar(calendarService.client, main, "Main", ["VEVENT", "VTODO", "VJOURNAL"]);
    const phone = phoneTasks(calendarService.client, main);
    const rem = reminders.create({ title: "Chiamare il commercialista", dueAt: "2026-12-18T09:00:00Z" });
    const daily = reminders.create({ title: "Vitamine", dueAt: "2026-12-18T07:00:00Z", recurrence: "daily" });
    const undated = reminders.create({ title: "Idee regali" });
    expect((await sync.syncNow({ force: true })).created).toBe(3);
    expect((await calendarService.resolveCollection("main", "VTODO")).href).toBe(main);
    const tasks = await phone.list();
    expect(tasks.map((t) => t.title).sort()).toEqual(["Chiamare il commercialista", "Idee regali", "Vitamine"]);
    expect(tasks.every((t) => t.status === "open")).toBe(true);
    expect(tasks.find((t) => t.title === "Vitamine")!.recurrence).toBe("daily");
    expect(tasks.find((t) => t.title === "Idee regali")!.due).toBeNull();

    // Nothing changed: nothing written
    const idle = await sync.syncNow();
    expect(idle.pushed + idle.created + idle.pulled + idle.imported).toBe(0);

    // Phone moves and renames a task -> the reminder follows and pings again
    reminders.markNotified(rem.id);
    const remTask = tasks.find((t) => t.title === "Chiamare il commercialista")!;
    await phone.edit(remTask.href, { title: "Chiamare Rossi", due: "2026-12-19T10:00:00Z" });
    expect((await sync.syncNow()).pulled).toBe(1);
    expect(reminders.require(rem.id)).toMatchObject({ title: "Chiamare Rossi", dueAt: "2026-12-19T10:00:00.000Z", status: "pending" });

    // Toro snoozes -> phone sees the new due time
    reminders.snoozeUntil(rem.id, "2026-12-19T11:00:00Z");
    expect((await sync.syncNow()).pushed).toBe(1);
    expect((await phone.read(remTask.href)).due).toBe("2026-12-19T11:00:00.000Z");

    // Phone completes the daily one -> Toro completes it and the task moves to the next day
    const dailyTask = tasks.find((t) => t.title === "Vitamine")!;
    await phone.edit(dailyTask.href, { status: "completed" });
    // Complete it on its due date. Late completions skip every missed occurrence.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T08:00:00Z"));
    try {
      await sync.syncNow();
    } finally {
      vi.useRealTimers();
    }
    expect(reminders.require(daily.id).status).toBe("done");
    const next = reminders.list({ status: "open" }).find((r) => r.title === "Vitamine")!;
    expect(next.dueAt).toBe("2026-12-19T07:00:00.000Z");
    expect(next.taskHref).toBe(dailyTask.href);
    expect(await phone.read(dailyTask.href)).toMatchObject({ status: "open", due: "2026-12-19T07:00:00.000Z" });

    // Other collections are ignored. A category change edits the same resource in place.
    await makeCalendar(calendarService.client, `${homes.calendar}casa/`, "Casa", ["VTODO"]);
    await calendarService.client.putObject(`${homes.calendar}casa/x.ics`, buildTask(null, "x", { title: "Other" }), "text/calendar");
    await phone.add("pacco", { title: "Ritirare pacco", due: "2026-12-20T16:00:00Z", status: "open", categories: ["Casa", "Servizi"] });
    expect((await sync.syncNow()).imported).toBe(1);
    const pacco = reminders.list({ status: "open", category: "servizi" })[0]!;
    expect(pacco).toMatchObject({ source: "app", categories: ["Casa", "Servizi"] });
    const href = reminders.require(undated.id).taskHref!;
    reminders.update(undated.id, { categories: ["Spesa", "Produce"] });
    expect((await sync.syncNow()).pushed).toBe(1);
    expect((await phone.read(href)).categories).toEqual(["Spesa", "Produce"]);
    await phone.edit(href, { categories: ["Città", "Spesa"] });
    expect((await sync.syncNow()).pulled).toBe(1);
    expect(reminders.require(undated.id).categories).toEqual(["Città", "Spesa"]);
    reminders.update(undated.id, { listSlug: "urgente" });
    await sync.syncNow();
    expect((await phone.read(href)).categories).toEqual(["Urgente", "Spesa"]);
    expect((await calendarService.listCollections(true)).map((c) => c.displayName).sort()).toEqual(["Casa", "Main"]);
    await expect(calendarService.resolveCollection("Casa", "VTODO")).rejects.toThrow("Only");

    // Phone deletes a task -> reminder deleted; Toro deletes one -> gone from the phone
    await phone.remove(remTask.href);
    expect((await sync.syncNow()).cancelled).toBe(1);
    expect(reminders.require(rem.id).status).toBe("cancelled");
    reminders.delete(undated.id);
    expect((await sync.syncNow()).deleted).toBe(1);
    expect(await calendarService.client.getObject(href)).toBeNull();

    // Toro completes a reminder -> task completed on the phone
    reminders.complete(pacco.id);
    expect((await sync.syncNow()).pushed).toBe(1);
    expect((await phone.list()).find((t) => t.title === "Ritirare pacco")!.status).toBe("completed");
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
