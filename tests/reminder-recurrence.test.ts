import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { advanceRecurrence, ReminderService } from "../src/services/reminder.service.js";

const at = (year: number, month: number, day: number, milliseconds = 0) =>
  new Date(year, month - 1, day, 9, 0, 0, milliseconds).toISOString();

describe("monthly reminder completions", () => {
  let db: ToroDatabase;
  let reminders: ReminderService;
  let dir: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at(2027, 1, 31)));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-recurrence-"));
    db = createDatabase(path.join(dir, "test.db"));
    reminders = new ReminderService(db);
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function january(day: number, year = 2027) {
    return reminders.create({ title: "Invoice", recurrence: "monthly", dueAt: at(year, 1, day) });
  }

  it("remembers the 31st across a restart and an unchanged schedule from sync", () => {
    const first = reminders.create({ title: "Invoice", recurrence: "monthly", dueAt: at(2027, 1, 31, 123) });
    const { completed, nextReminder: february } = reminders.complete(first.id);
    expect(february?.dueAt).toBe(at(2027, 2, 28, 123));
    expect(Object.keys(february!).sort()).toEqual(Object.keys(first).sort());
    db.close();
    db = createDatabase(path.join(dir, "test.db"));
    reminders = new ReminderService(db);
    expect(reminders.require(first.id)).toEqual(completed);
    vi.setSystemTime(new Date(at(2027, 2, 28)));
    reminders.update(february!.id, { title: "Renamed", recurrence: "monthly", dueAt: at(2027, 2, 28) }, "sync");
    const march = reminders.complete(february!.id, "sync").nextReminder!;
    expect(march.dueAt).toBe(at(2027, 3, 31));
    const april = reminders.complete(march.id).nextReminder!;
    expect(april.dueAt).toBe(at(2027, 4, 30));
    expect(reminders.complete(april.id).nextReminder?.dueAt).toBe(at(2027, 5, 31));
  });

  it.each([28, 29, 30])("keeps a schedule starting on January %i after February", (day) => {
    const february = reminders.complete(january(day).id).nextReminder!;
    expect(february.dueAt).toBe(at(2027, 2, 28));
    expect(reminders.complete(february.id).nextReminder?.dueAt).toBe(at(2027, 3, day));
  });

  it("uses leap day and re-anchors on a deliberate date edit", () => {
    const february = reminders.complete(january(31, 2028).id).nextReminder!;
    expect(february.dueAt).toBe(at(2028, 2, 29));
    reminders.update(february.id, { dueAt: at(2028, 2, 26) });
    expect(reminders.complete(february.id).nextReminder?.dueAt).toBe(at(2028, 3, 26));
  });

  it("discards the previous day when monthly recurrence is removed and re-enabled", () => {
    const february = reminders.complete(january(31).id).nextReminder!;
    reminders.update(february.id, { recurrence: "none" });
    reminders.update(february.id, { recurrence: "monthly" });
    expect(reminders.complete(february.id).nextReminder?.dueAt).toBe(at(2027, 3, 28));
  });

  it("uses the new date after snoozing a shortened occurrence", () => {
    const february = reminders.complete(january(31).id).nextReminder!;
    reminders.snoozeUntil(february.id, at(2027, 3, 2));
    expect(reminders.complete(february.id).nextReminder?.dueAt).toBe(at(2027, 4, 2));
  });

  it("carries the 31st through two overdue completions landing in short months", () => {
    const february = reminders.complete(january(31, 1900).id).nextReminder!;
    expect(february.dueAt).toBe(at(2027, 2, 28));
    vi.setSystemTime(new Date(at(2027, 6, 15)));
    const june = reminders.complete(february.id).nextReminder!;
    expect(june.dueAt).toBe(at(2027, 6, 30));
    expect(reminders.complete(june.id).nextReminder?.dueAt).toBe(at(2027, 7, 31));
  });
});

describe("catching up more than 1000 missed occurrences", () => {
  it.each([
    ["daily", at(2000, 1, 1), at(2027, 7, 1), at(2027, 7, 2)],
    ["weekly", at(2000, 1, 3), at(2027, 1, 4), at(2027, 1, 11)],
    ["monthly", at(1900, 1, 31), at(2027, 2, 28), at(2027, 3, 31)],
  ] as const)("returns the first strictly future %s occurrence in local time", (recurrence, start, due, next) => {
    expect(advanceRecurrence(start, recurrence, Date.parse(due) - 1)).toBe(due);
    expect(advanceRecurrence(start, recurrence, Date.parse(due))).toBe(next);
  });
});
