import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { occurrences, tickCalendar } from "../src/automations/calendar.js";
import type { Automation, Run, RunStore, Trigger } from "../src/automations/contracts.js";

type CronTrigger = Extract<Trigger, { kind: "cron" }>;
const cron = (expression: string, over: Partial<CronTrigger> = {}): CronTrigger =>
  ({ kind: "cron", expression, timezone: "Europe/Rome", misfire: "once", ...over });
const utc = (...instants: string[]) => instants.map(instant => new Date(instant).toISOString());

/** In-memory stand-in for the parts of the run store the calendar uses. */
function fakeStore() {
  const rows = new Map<string, Automation>();
  const runs: Array<{ id: string; due: string; at: string }> = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  const advance = vi.fn((id: string, revision: number, due: string, nextAt: string | null, skip: boolean): Run | null => {
    const row = rows.get(id)!;
    if (!row.enabled || row.retired || row.revision !== revision || row.nextAt !== due) return null;
    row.nextAt = nextAt;
    if (skip) { skipped.push(due); return null; }
    if (seen.has(`${id} ${due}`)) return null;
    seen.add(`${id} ${due}`);
    runs.push({ id, due, at: new Date().toISOString() });
    return { id: `run-${runs.length}`, automationId: id, revision, eventKey: due } as Run;
  });
  // Snapshots, like rows read from a database.
  const store = { list: () => [...rows.values()].map(row => ({ ...row })), advance } as unknown as RunStore;
  const add = (id: string, trigger: Trigger, over: Partial<Automation> = {}) => {
    rows.set(id, {
      id, name: id, handler: "heartbeat", version: 1, parameters: {}, mode: "preview", revision: 1,
      enabled: true, retired: false, trigger, nextAt: occurrences(trigger, new Date())[0] ?? null, ...over,
    });
    return rows.get(id)!;
  };
  return { store, rows, runs, skipped, advance, add, dues: () => runs.map(run => run.due) };
}

const tick = (store: RunStore) => tickCalendar(store, new Date());
/** Polls on the fake clock like the service does, until the given instant. */
function poll(store: RunStore, until: string, everyMs = 1000) {
  while (Date.now() < Date.parse(until)) {
    vi.advanceTimersByTime(everyMs);
    tick(store);
  }
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("occurrences", () => {
  it("lists the next three instants in UTC, strictly after the given one", () => {
    const daily = cron("0 9 * * *");
    expect(occurrences(daily, new Date("2026-12-23T12:00Z")))
      .toEqual(utc("2026-12-24T08:00Z", "2026-12-25T08:00Z", "2026-12-26T08:00Z"));
    expect(occurrences(daily, new Date("2026-12-24T07:59:59.999Z"))[0]).toBe("2026-12-24T08:00:00.000Z");
    expect(occurrences(daily, new Date("2026-12-24T08:00Z"))[0]).toBe("2026-12-25T08:00:00.000Z");
    expect(occurrences(daily, new Date("2026-12-24T08:00:00.500Z"))[0]).toBe("2026-12-25T08:00:00.000Z");
  });

  it("has none for manual and email triggers", () => {
    expect(occurrences({ kind: "manual" }, new Date())).toEqual([]);
    expect(occurrences({ kind: "email", account: "home", provider: "energy" }, new Date())).toEqual([]);
  });

  it("starts no timer", () => {
    occurrences(cron("* * * * *"), new Date());
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["empty", ""], ["per-second schedule", "* * * * * *"], ["words", "every day"], ["too few fields", "0 9 * *"], ["out of range", "61 * * * *"],
    ["31 February", "0 0 31 2 *"], ["30 February with seconds", "0 0 0 30 2 *"],
    ["a year field", "0 0 9 1 1 * 2027"], ["a single date", "2027-01-01T09:00:00"],
  ])("rejects an expression that is %s", (_name, expression) => {
    expect(() => occurrences(cron(expression), new Date("2026-12-23T12:00Z"))).toThrow();
  });

  it.each(["", " ", "Mars/Base"])("rejects the timezone %j instead of using the host's", timezone => {
    expect(() => occurrences(cron("0 9 * * *", { timezone }), new Date("2026-12-23T12:00Z"))).toThrow();
  });

  it("rejects an invalid start instant", () => {
    expect(() => occurrences(cron("0 9 * * *"), new Date(NaN))).toThrow();
  });

  it("still finds a rare but possible date", () => {
    expect(occurrences(cron("0 0 29 2 *"), new Date("2026-12-23T12:00Z")))
      .toEqual(utc("2028-02-28T23:00Z", "2032-02-28T23:00Z", "2036-02-28T23:00Z"));
  });
});

describe("Europe/Rome daylight saving", () => {
  // 29 March 2026: 02:00 CET becomes 03:00 CEST at 01:00Z.
  // 25 October 2026: 03:00 CEST becomes 02:00 CET at 01:00Z.
  const cases: Array<[string, string, string, string[]]> = [
    ["spring keeps 09:00 local", "0 9 * * *", "2026-03-28T07:00Z", ["2026-03-28T08:00Z", "2026-03-29T07:00Z", "2026-03-30T07:00Z"]],
    ["autumn keeps 09:00 local", "0 9 * * *", "2026-10-24T06:00Z", ["2026-10-24T07:00Z", "2026-10-25T08:00Z", "2026-10-26T08:00Z"]],
    ["spring moves the missing 02:30 to 03:00", "30 2 * * *", "2026-03-28T12:00Z", ["2026-03-29T01:00Z", "2026-03-30T00:30Z", "2026-03-31T00:30Z"]],
    ["autumn runs the repeated 02:30 once", "30 2 * * *", "2026-10-24T12:00Z", ["2026-10-25T00:30Z", "2026-10-26T01:30Z", "2026-10-27T01:30Z"]],
    ["spring keeps every listed hour", "30 2,14 * * *", "2026-03-28T14:00Z", ["2026-03-29T01:00Z", "2026-03-29T12:30Z", "2026-03-30T00:30Z"]],
    ["autumn does not repeat a listed hour", "30 2,14 * * *", "2026-10-24T14:00Z", ["2026-10-25T00:30Z", "2026-10-25T13:30Z", "2026-10-26T01:30Z"]],
    ["spring half-hours stay 30 minutes apart", "*/30 * * * *", "2026-03-29T00:15Z", ["2026-03-29T00:30Z", "2026-03-29T01:00Z", "2026-03-29T01:30Z"]],
    ["autumn half-hours stay 30 minutes apart", "*/30 * * * *", "2026-10-25T00:15Z", ["2026-10-25T00:30Z", "2026-10-25T01:00Z", "2026-10-25T01:30Z"]],
  ];
  it.each(cases)("%s", (_name, expression, after, expected) => {
    expect(occurrences(cron(expression), new Date(after))).toEqual(utc(...expected));
  });

  it.each([
    ["spring", "2026-03-28T00:00Z", "2026-03-31T00:00Z", ["2026-03-28T01:30Z", "2026-03-29T01:00Z", "2026-03-30T00:30Z"]],
    ["autumn", "2026-10-24T00:00Z", "2026-10-27T00:00Z", ["2026-10-24T00:30Z", "2026-10-25T00:30Z", "2026-10-26T01:30Z"]],
  ])("admits one run per day while polling across the %s change", (_name, from, until, expected) => {
    for (const misfire of ["once", "skip"] as const) {
      vi.setSystemTime(new Date(from));
      const { store, add, dues, skipped } = fakeStore();
      add("nightly", cron("30 2 * * *", { misfire }));
      poll(store, until, 10_000);
      expect(dues()).toEqual(utc(...expected));
      expect(skipped).toEqual([]);
    }
  });
});

describe("tickCalendar", () => {
  it.each(["once", "skip"] as const)("admits each occurrence once with one-second polling (%s)", misfire => {
    vi.setSystemTime(new Date("2026-12-23T08:58:00.400Z"));
    const { store, add, runs, skipped, advance } = fakeStore();
    add("minutely", cron("* * * * *", { misfire }));
    poll(store, "2026-12-23T09:01:30Z");
    expect(runs).toEqual(["08:59", "09:00", "09:01"].map(time =>
      ({ id: "minutely", due: `2026-12-23T${time}:00.000Z`, at: `2026-12-23T${time}:00.400Z` })));
    expect(skipped).toEqual([]);
    expect(advance).toHaveBeenCalledTimes(3);
  });

  it("is due at the exact instant and not before", () => {
    vi.setSystemTime(new Date("2026-12-23T07:59:59.999Z"));
    const { store, add, advance } = fakeStore();
    add("daily", cron("0 9 * * *"));
    tick(store);
    expect(advance).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-12-23T08:00Z"));
    tick(store);
    expect(advance.mock.calls).toEqual([["daily", 1, "2026-12-23T08:00:00.000Z", "2026-12-24T08:00:00.000Z", false]]);
  });

  it("catches up once after downtime, keyed by the persisted instant", () => {
    vi.setSystemTime(new Date("2026-12-20T12:00Z"));
    const { store, add, dues } = fakeStore();
    add("hourly", cron("0 * * * *"));
    vi.setSystemTime(new Date("2026-12-23T12:20Z"));
    poll(store, "2026-12-23T12:59:59Z");
    expect(dues()).toEqual(utc("2026-12-20T13:00Z"));
    poll(store, "2026-12-23T13:00:01Z");
    expect(dues()).toEqual(utc("2026-12-20T13:00Z", "2026-12-23T13:00Z"));
  });

  it("skips what was missed during downtime and resumes with the next occurrence", () => {
    vi.setSystemTime(new Date("2026-12-20T12:00Z"));
    const { store, add, dues, skipped } = fakeStore();
    add("hourly", cron("0 * * * *", { misfire: "skip" }));
    vi.setSystemTime(new Date("2026-12-23T12:20Z"));
    poll(store, "2026-12-23T13:00:01Z");
    expect(skipped).toEqual(utc("2026-12-20T13:00Z"));
    expect(dues()).toEqual(utc("2026-12-23T13:00Z"));
  });

  it("keeps an occurrence that is on time when the service comes back", () => {
    vi.setSystemTime(new Date("2026-12-23T08:30Z"));
    const { store, add, dues, skipped } = fakeStore();
    add("hourly", cron("0 * * * *", { misfire: "skip" }));
    vi.setSystemTime(new Date("2026-12-23T12:00:02Z"));
    poll(store, "2026-12-23T12:30Z");
    expect(skipped).toEqual(utc("2026-12-23T09:00Z"));
    expect(dues()).toEqual(utc("2026-12-23T12:00Z"));
  });

  it("separates a slow poll from downtime at 30 seconds", () => {
    for (const [now, skip] of [["2026-12-23T08:00:30.000Z", false], ["2026-12-23T08:00:30.001Z", true]] as const) {
      vi.setSystemTime(new Date("2026-12-23T07:00Z"));
      const { store, add, advance } = fakeStore();
      add("daily", cron("0 9 * * *", { misfire: "skip" }));
      vi.setSystemTime(new Date(now));
      tick(store);
      expect(advance).toHaveBeenCalledExactlyOnceWith("daily", 1, "2026-12-23T08:00:00.000Z", "2026-12-24T08:00:00.000Z", skip);
    }
  });

  it("holds while paused and does not replay the pause after resuming", () => {
    vi.setSystemTime(new Date("2026-12-23T08:30Z"));
    const { store, add, dues, advance } = fakeStore();
    const row = add("hourly", cron("0 * * * *"));
    row.enabled = false;
    poll(store, "2026-12-23T11:30Z", 10_000);
    expect(advance).not.toHaveBeenCalled();
    expect(row.nextAt).toBe("2026-12-23T09:00:00.000Z");

    // What the controls do on resume.
    row.enabled = true;
    row.nextAt = occurrences(row.trigger, new Date())[0]!;
    poll(store, "2026-12-23T12:30Z", 10_000);
    expect(dues()).toEqual(utc("2026-12-23T12:00Z"));
  });

  it("applies the misfire policy if resumed with the old instant", () => {
    for (const [misfire, expected] of [["once", ["2026-12-23T09:00Z"]], ["skip", []]] as const) {
      vi.setSystemTime(new Date("2026-12-23T08:30Z"));
      const { store, add, dues } = fakeStore();
      const row = add("hourly", cron("0 * * * *", { misfire }));
      row.enabled = false;
      poll(store, "2026-12-23T11:30Z", 10_000);
      row.enabled = true;
      poll(store, "2026-12-23T11:59:50Z", 10_000);
      expect(dues()).toEqual(utc(...expected));
    }
  });

  it("ignores retired, unscheduled, manual and email automations", () => {
    vi.setSystemTime(new Date("2026-12-23T12:00Z"));
    const { store, add, advance } = fakeStore();
    const due = "2026-12-23T11:00:00.000Z";
    add("retired", cron("0 * * * *"), { retired: true, nextAt: due });
    add("unscheduled", cron("0 * * * *"), { nextAt: null });
    add("manual", { kind: "manual" }, { nextAt: due });
    add("email", { kind: "email", account: "home", provider: "energy" }, { nextAt: due });
    tick(store);
    expect(advance).not.toHaveBeenCalled();
  });

  it("offers the same instant when two pollers read the same state, so the store admits one run", () => {
    vi.setSystemTime(new Date("2026-12-23T07:00Z"));
    const { store, add, dues, advance } = fakeStore();
    add("daily", cron("0 9 * * *"));
    vi.setSystemTime(new Date("2026-12-23T08:00:01Z"));
    const stale = store.list();
    tick(store);
    tickCalendar({ ...store, list: () => stale }, new Date());
    expect(advance).toHaveBeenCalledTimes(2);
    expect(dues()).toEqual(utc("2026-12-23T08:00Z"));
  });

  it("advances the others when one automation fails, then reports it", () => {
    vi.setSystemTime(new Date("2026-12-23T07:00Z"));
    const { store, rows, add, dues } = fakeStore();
    add("broken", cron("0 9 * * *")).trigger = cron("0 0 31 2 *");
    add("daily", cron("0 9 * * *"));
    vi.setSystemTime(new Date("2026-12-23T08:00:01Z"));
    let error: unknown;
    try { tick(store); } catch (err) { error = err; }
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map(String)).toEqual(["Error: Could not advance automation broken"]);
    expect(dues()).toEqual(utc("2026-12-23T08:00Z"));
    expect(rows.get("broken")!.nextAt).toBe("2026-12-23T08:00:00.000Z");
  });
});
