import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDatabase } from "../src/db/client.js";
import type { CalendarService } from "../src/services/calendar.service.js";
import type { DavCollection } from "../src/services/dav/dav-client.js";
import { DavStorageWatcher } from "../src/services/dav/storage-watcher.js";
import { NoteSyncService } from "../src/services/note-sync.service.js";
import { NoteService } from "../src/services/note.service.js";
import { ReminderTaskSyncService } from "../src/services/reminder-task-sync.service.js";
import { ReminderService } from "../src/services/reminder.service.js";
import { createLogger } from "../src/utils/logger.js";

function setup() {
  vi.useFakeTimers();
  const db = createDatabase(":memory:");
  const notes = new NoteService(db);
  const reminders = new ReminderService(db);
  const logger = createLogger("silent");
  const info = vi.spyOn(logger, "info");
  const warn = vi.spyOn(logger, "warn");
  const primary: DavCollection = {
    href: "/test/calendar/", kind: "calendar", displayName: "Test", components: ["VEVENT", "VJOURNAL", "VTODO"],
    color: null, ctag: "unchanged",
  };
  const primaryCalendar = vi.fn(async () => primary);
  const journals = vi.fn(async () => []);
  const tasks = vi.fn(async () => []);
  const calendar = { primaryCalendar, listJournalObjects: journals, listTaskObjects: tasks } as unknown as CalendarService;
  const watcher = new DavStorageWatcher("fixture", logger);
  const listeners = new Set<() => void>();
  vi.spyOn(watcher, "onChange").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const options = { intervalMs: 1000, watcher };
  const noteSync = new NoteSyncService(db, notes, calendar, logger, options);
  const taskSync = new ReminderTaskSyncService(db, reminders, calendar, logger, options);
  onTestFinished(() => {
    noteSync.stop();
    taskSync.stop();
    db.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  return { primary, primaryCalendar, notes, reminders, listeners, noteSync, taskSync, journals, tasks, info, warn };
}

it("filters local edits, debounces from the first request and releases each subscription independently", async () => {
  const { notes, reminders, listeners, noteSync, taskSync, journals, tasks, primaryCalendar } = setup();
  const intervals = vi.spyOn(globalThis, "setInterval");
  const timeouts = vi.spyOn(globalThis, "setTimeout");
  noteSync.start();
  noteSync.start();
  taskSync.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(intervals.mock.results.map(({ value }) => value.hasRef())).toEqual([false, false]);
  expect(listeners.size).toBe(2);
  expect(journals).toHaveBeenCalledOnce();
  expect(tasks).toHaveBeenCalledOnce();

  notes.notify({ kind: "updated", origin: "sync", noteId: "n" });
  reminders.notify({ kind: "updated", origin: "sync", reminderId: "r" });
  reminders.notify({ kind: "notified", origin: "local", reminderId: "r" });
  expect(vi.getTimerCount()).toBe(2);
  notes.notify({ kind: "updated", origin: "local", noteId: "n" });
  expect(timeouts.mock.results.at(-1)!.value.hasRef()).toBe(false);
  await vi.advanceTimersByTimeAsync(299);
  noteSync.requestSync();
  expect(journals).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(journals).toHaveBeenCalledTimes(2);

  for (const listener of listeners) listener();
  noteSync.stop();
  expect(listeners.size).toBe(1);
  const stoppedRequest = vi.spyOn(noteSync, "requestSync");
  notes.notify({ kind: "updated", origin: "local", noteId: "n" });
  expect(stoppedRequest).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300);
  expect(journals).toHaveBeenCalledTimes(2);
  expect(tasks).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(400);
  expect(primaryCalendar).toHaveBeenCalledTimes(5);
  expect(tasks).toHaveBeenCalledTimes(2);
  reminders.notify({ kind: "updated", origin: "local", reminderId: "r" });
  expect(vi.getTimerCount()).toBe(2);
  taskSync.stop();
  expect(listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

describe.each([
  { service: "noteSync", list: "journals", prefix: "[notes]", item: "Note" },
  { service: "taskSync", list: "tasks", prefix: "[tasks]", item: "Reminder" },
] as const)("$service", ({ service, list, prefix, item }) => {
  it("shares the current result, observes force during lookup and schedules just one dirty follow-up", async () => {
    const fixture = setup();
    const { primaryCalendar, primary } = fixture;
    const sync = fixture[service];
    const initial = await sync.syncNow();
    expect(initial.skipped).toBe(false);
    expect(await sync.syncNow()).toEqual({ ...initial, skipped: true });

    const held = Promise.withResolvers<DavCollection>();
    primaryCalendar.mockReturnValueOnce(held.promise);
    const first = sync.syncNow();
    const second = sync.syncNow({ force: true });
    const third = sync.syncNow();
    await vi.advanceTimersByTimeAsync(500);
    expect(primaryCalendar).toHaveBeenCalledTimes(3);
    held.resolve(primary);
    const report = await first;
    expect(report).toEqual(initial);
    expect(await second).toBe(report);
    expect(await third).toBe(report);
    await vi.advanceTimersByTimeAsync(299);
    expect(primaryCalendar).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(primaryCalendar).toHaveBeenCalledTimes(4);
    expect(fixture[list]).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finishes an active run on stop, drops queued requests and forces a fresh start", async () => {
    const fixture = setup();
    const sync = fixture[service];
    const held = Promise.withResolvers<DavCollection>();
    fixture.primaryCalendar.mockReturnValueOnce(held.promise);
    const active = sync.syncNow();
    sync.requestSync();
    sync.stop();
    held.resolve(fixture.primary);
    expect((await active).skipped).toBe(false);
    sync.requestSync();
    expect(vi.getTimerCount()).toBe(0);
    expect((await sync.syncNow()).skipped).toBe(true);
    sync.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture[list]).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("warns once per failure message, retries unchanged data and logs recovery once", async () => {
    const fixture = setup();
    const { primaryCalendar, warn, info } = fixture;
    const sync = fixture[service];
    const failed = `${prefix} ${item} sync failed`;
    await sync.syncNow();
    for (const message of ["offline", "offline", "busy", "busy"]) {
      primaryCalendar.mockRejectedValueOnce(new Error(message));
      await expect(sync.syncNow()).rejects.toThrow(message);
    }
    expect(warn.mock.calls).toEqual([[{ err: "offline" }, failed], [{ err: "busy" }, failed]]);
    expect((await sync.syncNow()).skipped).toBe(false);
    expect((await sync.syncNow()).skipped).toBe(true);
    expect(info.mock.calls).toEqual([[`${prefix} Phone sync working again`]]);
    primaryCalendar.mockRejectedValueOnce("busy");
    await expect(sync.syncNow()).rejects.toBe("busy");
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
