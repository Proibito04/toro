import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { CalendarService } from "../src/services/calendar.service.js";
import { applyCalendarMigration, planCalendarMigration } from "../src/services/dav/calendar-migration.js";
import { DavClient } from "../src/services/dav/dav-client.js";
import { buildEvent, buildJournal, buildTask, parseTask } from "../src/services/dav/icalendar.js";
import { NoteService } from "../src/services/note.service.js";
import { NoteSyncService } from "../src/services/note-sync.service.js";
import { ReminderService } from "../src/services/reminder.service.js";
import { ReminderTaskSyncService } from "../src/services/reminder-task-sync.service.js";
import { createLogger } from "../src/utils/logger.js";
import { makeCalendar } from "./dav-fixture.js";

const liveUrl = process.env.TORO_TEST_CALDAV_URL;
describe.skipIf(!liveUrl)("single-calendar migration (isolated Radicale)", () => {
  let db: ToroDatabase;
  afterEach(() => db?.close());

  async function setup() {
    db = createDatabase(":memory:");
    const client = new DavClient({ baseUrl: liveUrl!, username: "migration" + randomUUID(), password: "x" });
    const calendar = new CalendarService(client, { calendar: "main" });
    const home = (await client.discoverHomes()).calendar;
    await makeCalendar(client, home + "main/", "Main", ["VTODO", "VJOURNAL", "VEVENT"]);
    await makeCalendar(client, home + "toro/", "Toro", ["VTODO"]);
    await makeCalendar(client, home + "produce/", "Produce", ["VTODO"]);
    await makeCalendar(client, home + "notes/", "Toro Notes", ["VJOURNAL"]);
    const reminders = new ReminderService(db);
    const notes = new NoteService(db);
    const logger = createLogger("silent");
    const tasks = new ReminderTaskSyncService(db, reminders, calendar, logger, { intervalMs: 60000 });
    const journals = new NoteSyncService(db, notes, calendar, logger, { intervalMs: 60000 });
    return { client, home, calendar, reminders, notes, tasks, journals };
  }

  it("verifies all components, preserves IDs and dates, resumes safely and removes only empty sources", async () => {
    const { client, home, calendar, reminders, notes, tasks, journals } = await setup();
    const event = buildEvent(null, "meeting", { title: "Meeting", start: "2030-01-10T09:00:00Z" });
    const etag = await client.putObject(home + "main/meeting.ics", event, "text/calendar");
    const todo = reminders.create({ title: "Buy", listSlug: "produce" });
    const done = reminders.complete(reminders.create({ title: "Done" }).id).completed;
    const note = notes.create({ title: "Hello" });
    const data = buildTask(null, "old", { title: todo.title, categories: ["Servizi"], toroReminderId: todo.id })
      .replace("END:VTODO", "X-EXAMPLE:test\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\nACTION:DISPLAY\r\nDESCRIPTION:Test\r\nEND:VALARM\r\nEND:VTODO");
    await client.putObject(home + "produce/old.ics", data, "text/calendar");
    await client.putObject(home + "toro/done.ics", buildTask(null, "done", { title: done.title, status: "completed", toroReminderId: done.id }), "text/calendar");
    await client.putObject(home + "notes/n.ics", buildJournal(null, "note", { title: note.title, categories: ["Food"], toroNoteId: note.id }), "text/calendar");
    const link = db.sqlite.prepare("UPDATE reminders SET task_href = ? WHERE id = ?");
    link.run(home + "produce/old.ics", todo.id);
    link.run(home + "toro/done.ics", done.id);
    db.sqlite.prepare("UPDATE notes SET dav_href = ? WHERE id = ?").run(home + "notes/n.ics", note.id);
    await expect(tasks.syncNow()).rejects.toThrow("Migrate");
    await expect(journals.syncNow()).rejects.toThrow("Migrate");
    expect(reminders.require(todo.id).status).toBe("pending");
    expect(notes.require(note.id).status).toBe("active");

    const slugs = ["toro", "notes", "produce"];
    const plan = await planCalendarMigration(calendar, slugs);
    await applyCalendarMigration(db, client, plan, false);
    expect(reminders.require(todo.id)).toMatchObject({
      categories: ["Servizi", "Produce"], taskHref: home + "main/old.ics", updatedAt: todo.updatedAt,
    });
    expect(reminders.require(done.id)).toMatchObject({ status: "done", completedAt: done.completedAt });
    expect(notes.require(note.id)).toMatchObject({ tags: ["Food"], davHref: home + "main/n.ics" });
    const retry = await planCalendarMigration(calendar, slugs);
    expect(retry.transfers.every((t) => t.existing)).toBe(true);
    await applyCalendarMigration(db, client, retry, true);
    expect(await tasks.syncNow()).toMatchObject({ created: 0, imported: 0, pushed: 0, errors: [] });
    expect(await journals.syncNow()).toMatchObject({ created: 0, imported: 0, pushed: 0, errors: [] });
    expect(await calendar.listCollections(true)).toHaveLength(1);
    expect((await client.getObject(home + "main/meeting.ics"))!.etag).toBe(etag);
    const copy = (await client.getObject(home + "main/old.ics"))!.data;
    expect(copy).toContain("BEGIN:VALARM");
    expect(copy).toContain("X-EXAMPLE:test");
    expect(parseTask(copy)).toMatchObject({ uid: "old", categories: ["Servizi", "Produce"] });
  });

  it("rejects ambiguous targets, conflicting UIDs and unexpected changes before cleanup", async () => {
    const { client, home, calendar } = await setup();
    await makeCalendar(client, home + "other/", "Other", ["VTODO", "VJOURNAL", "VEVENT"]);
    await expect(new CalendarService(client).primaryCalendar()).rejects.toThrow("CALDAV_CALENDAR");
    await expect(planCalendarMigration(calendar, ["other"])).rejects.toThrow("dedicated");
    const put = (path: string, uid: string) => client.putObject(home + path, buildTask(null, uid, { title: "Test" }), "text/calendar");
    await put("toro/one.ics", "one");
    const plan = await planCalendarMigration(calendar, ["toro"]);
    await put("toro/two.ics", "two");
    await expect(applyCalendarMigration(db, client, plan, true)).rejects.toThrow("changed");
    expect((await client.inventory(home + "toro/")).items).toHaveLength(2);
    await put("main/conflict.ics", "two");
    await expect(planCalendarMigration(calendar, ["toro"])).rejects.toThrow("conflict");
    expect(await client.getObject(home + "toro/one.ics")).not.toBeNull();
  });
});
