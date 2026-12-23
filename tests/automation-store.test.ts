import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Automation, Claim, Definition, Outcome } from "../src/automations/contracts.js";
import {
  AutomationConflictError, AutomationNotFoundError, AutomationStore, ClaimLostError,
  MAX_RETRIES, REDELIVERY_MS, RETRY_BASE_MS,
} from "../src/automations/store.js";
import * as tables from "../src/db/automation-store.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";

const START = Date.parse("2026-12-23T08:00:00.000Z");
const LEASE = 60_000;
const def: Definition = {
  name: "Bolletta luce",
  handler: "bill",
  version: 1,
  parameters: { provider: "fixture", shareBps: 5000 },
  trigger: { kind: "cron", expression: "0 9 * * *", timezone: "Europe/Rome", misfire: "once" },
  mode: "live",
};

let dir: string;
let file: string;
let database: ToroDatabase;
let store: AutomationStore;
let clock: number;

function open(): void {
  database = createDatabase(file);
  database.sqlite.exec(tables.storeSql);
  store = new AutomationStore(database, () => clock);
}

function restart(): void {
  database.close();
  open();
}

function active(over: Partial<Definition> = {}, nextAt: string | null = null): Automation {
  const created = store.create({ ...def, ...over }, nextAt);
  return store.setState(created.id, created.revision, "resume");
}

/** Hands the only due dispatch to the queue and claims it. */
function start(): Claim {
  const items = store.due(10);
  expect(items).toHaveLength(1);
  store.dispatched(items[0]);
  return store.claim(items[0], LEASE)!;
}

function count(table: string): number {
  return database.sqlite.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
}

function attempts(runId: string): { number: number; outcome: string | null; result: string | null }[] {
  return database.sqlite.prepare("SELECT number, outcome, result FROM automation_attempts WHERE run_id = ? ORDER BY number")
    .all(runId) as { number: number; outcome: string | null; result: string | null }[];
}

/** Starts the same action in several processes and lets them go at once. */
async function processes(n: number, action: string, input: object): Promise<{ signal: string | null; output: unknown }[]> {
  const children = Array.from({ length: n }, () => {
    const child = spawn(process.execPath,
      ["--import", "tsx", join(import.meta.dirname, "automation-store-process.ts"), file, action, JSON.stringify(input)],
      { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const ready = new Promise<void>((resolve) => child.stdout.on("data", (data) => {
      stdout += data;
      if (stdout.startsWith("ready\n")) resolve();
    }));
    child.stderr.on("data", (data) => { stderr += data; });
    const done = new Promise<{ signal: string | null; output: unknown }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (code) return reject(new Error(stderr));
        const line = stdout.split("\n")[1];
        resolve({ signal, output: line ? JSON.parse(line) : undefined });
      });
    });
    return { child, ready: Promise.race([ready, done]), done };
  });
  await Promise.all(children.map((c) => c.ready));
  for (const { child } of children) child.stdin.write("go\n");
  return Promise.all(children.map((c) => c.done));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "toro-store-"));
  file = join(dir, "toro.db");
  clock = START;
  open();
});

afterEach(() => {
  vi.restoreAllMocks();
  try {
    // True after every operation: queued runs, and only they, have an outbox row; only running ones an open attempt
    expect(database.sqlite.prepare(`
      SELECT r.id, r.status FROM automation_runs r LEFT JOIN automation_dispatches d ON d.run_id = r.id
      WHERE (r.status = 'queued') <> (d.run_id IS NOT NULL)
    `).all()).toEqual([]);
    expect(database.sqlite.prepare(`
      SELECT r.id, r.status FROM automation_runs r
      WHERE (r.status = 'running') <> EXISTS (SELECT 1 FROM automation_attempts t WHERE t.run_id = r.id AND t.finished_at IS NULL)
    `).all()).toEqual([]);
    expect(database.sqlite.pragma("foreign_key_check")).toEqual([]);
    expect(database.sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("automation tables", () => {
  it("adds them to an existing database without touching its rows, on every start", () => {
    database.close();
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "toro-store-"));
    file = join(dir, "toro.db");
    // A database from before the automations
    const old = createDatabase(file);
    old.setSetting("timezone", "Europe/Rome");
    old.sqlite.prepare(`
      INSERT INTO reminders (id, title, status, recurrence, source, created_at, updated_at)
      VALUES ('rem_1', 'Pagare la luce', 'pending', 'none', 'me', '2026-12-01', '2026-12-01')
    `).run();
    const before = old.sqlite.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    old.close();

    open();
    const run = store.admit(active().id, 1, "event");
    restart();
    expect(store.run(run.id)).toEqual(run);
    expect(database.getSetting("timezone")).toBe("Europe/Rome");
    expect(database.sqlite.prepare("SELECT title FROM reminders").pluck().all()).toEqual(["Pagare la luce"]);
    expect(database.sqlite.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all())
      .toEqual(expect.arrayContaining(before));
  });

  it("match their Drizzle definitions", () => {
    for (const table of [tables.automations, tables.automationRevisions, tables.automationRuns,
      tables.automationAttempts, tables.automationDispatches]) {
      const config = getTableConfig(table);
      const columns = database.sqlite.prepare(`SELECT name, lower(type) AS type, "notnull", pk FROM pragma_table_info(?)`)
        .all(config.name) as { name: string; type: string; notnull: number; pk: number }[];
      const composite = config.primaryKeys.flatMap((key) => key.columns.map((c) => c.name));
      expect(config.columns.map((c) => ({
        name: c.name, type: c.getSQLType(), required: c.notNull, key: c.primary || composite.includes(c.name),
      }))).toEqual(columns.map((c) => ({
        // SQLite reports a TEXT primary key as nullable
        name: c.name, type: c.type, required: c.notnull === 1 || (c.pk > 0 && composite.length === 0), key: c.pk > 0,
      })));
      const indexes = database.sqlite.prepare(`SELECT name, "unique" FROM pragma_index_list(?) WHERE origin = 'c' ORDER BY name`)
        .all(config.name) as { name: string; unique: number }[];
      expect(config.indexes.map((i) => ({ name: i.config.name, unique: Number(i.config.unique) }))
        .sort((a, b) => a.name.localeCompare(b.name))).toEqual(indexes);
    }
    const run = store.admit(active().id, 1, "event");
    expect(database.db.select().from(tables.automationRuns).get()).toMatchObject({ ...run, whileDisabled: false, retries: 0 });
  });
});

describe("configurations", () => {
  it("start disabled at revision 1 and survive a restart", () => {
    const first = store.create(def, "2026-12-24T09:00:00+01:00");
    const second = store.create(def, null);
    expect(first).toEqual({ ...def, id: first.id, revision: 1, enabled: false, retired: false, nextAt: "2026-12-24T08:00:00.000Z" });
    expect(second.id).not.toBe(first.id);
    restart();
    expect(store.list()).toEqual([first, second]);
    expect(() => store.get("auto_missing")).toThrow(AutomationNotFoundError);
    expect(() => store.history("auto_missing")).toThrow(AutomationNotFoundError);
    expect(() => store.run("run_missing")).toThrow(AutomationNotFoundError);
  });

  it("write nothing when the input is bad", () => {
    expect(() => store.create(def, "tomorrow")).toThrow();
    expect(() => store.create({ ...def, mode: "other" as "live" }, null)).toThrow(/CHECK/);
    expect(count("automations")).toBe(0);
    const config = active();
    expect(() => store.update(config.id, 1, { ...def, mode: "other" as "live" }, null)).toThrow(/CHECK/);
    expect(() => store.admit(config.id, 1, "")).toThrow();
    expect(store.list()).toEqual([config]);
    expect(count("automation_runs")).toBe(0);
  });

  it("keep every revision unchanged and refuse a stale edit", () => {
    const config = active();
    const run = store.admit(config.id, 1, "event");
    const edited = store.update(config.id, 1, { ...def, parameters: { shareBps: 4000 } }, null);
    expect(edited).toMatchObject({ id: config.id, revision: 2, enabled: false, parameters: { shareBps: 4000 } });
    expect(() => store.update(config.id, 1, def, null)).toThrow(AutomationConflictError);
    expect(() => store.setState(config.id, 1, "resume")).toThrow(AutomationConflictError);
    expect(() => store.admit(config.id, 1, "other", { preview: true })).toThrow(AutomationConflictError);

    expect(store.run(run.id).revision).toBe(1);
    expect(database.sqlite.prepare("SELECT revision, parameters_json FROM automation_revisions ORDER BY revision").raw().all())
      .toEqual([[1, JSON.stringify(def.parameters)], [2, '{"shareBps":4000}']]);
    expect(() => database.sqlite.exec("UPDATE automation_revisions SET mode = 'preview'")).toThrow(/immutable/);
    expect(() => database.sqlite.exec("DELETE FROM automation_revisions")).toThrow(/immutable/);
  });

  it("retire for good, with their history", () => {
    const config = active({}, "2026-12-24T08:00:00Z");
    const run = store.admit(config.id, 1, "event");
    const retired = store.setState(config.id, 1, "retire");
    expect(retired).toMatchObject({ enabled: false, retired: true, nextAt: null });
    expect(store.setState(config.id, 1, "retire")).toEqual(retired);
    expect(() => store.setState(config.id, 1, "resume")).toThrow(AutomationConflictError);
    expect(() => store.update(config.id, 1, def, null)).toThrow(AutomationConflictError);
    expect(() => store.admit(config.id, 1, "preview", { preview: true })).toThrow(AutomationConflictError);
    expect(store.advance(config.id, 1, "2026-12-24T08:00:00Z", null, false)).toBeNull();
    restart();
    expect(store.history(config.id)).toMatchObject([{ id: run.id, status: "cancelled", result: "retired" }]);
  });
});

describe("admission", () => {
  it("gives a repeated event the run it already has", () => {
    const [a, b] = [active(), active()];
    const run = store.admit(a.id, 1, "mail:7");
    expect(run).toMatchObject({ status: "queued", preview: false, attempts: 0, step: "", result: null, revision: 1 });
    expect(store.admit(a.id, 1, "mail:7")).toEqual(run);
    expect(store.admit(b.id, 1, "mail:7").id).not.toBe(run.id);
    store.cancel(run.id);
    expect(store.admit(a.id, 1, "mail:7").status).toBe("cancelled");
    expect(count("automation_runs")).toBe(2);
  });

  it("needs an enabled automation, except for a preview the owner asks for", () => {
    const live = store.create(def, null);
    const preview = store.create({ ...def, mode: "preview" }, null);
    for (const config of [live, preview]) {
      expect(() => store.admit(config.id, 1, "event")).toThrow(AutomationConflictError);
      expect(() => store.admit(config.id, 1, "event", { review: "sender" })).toThrow(AutomationConflictError);
      expect(store.admit(config.id, 1, "manual", { preview: true }).preview).toBe(true);
    }
    expect(store.due(10)).toHaveLength(2);
    for (const item of store.due(10)) expect(store.claim(item, LEASE)?.run.preview).toBe(true);
    // Preview mode never yields a live run
    store.setState(preview.id, 1, "resume");
    expect(store.admit(preview.id, 1, "event").preview).toBe(true);
  });

  it("stores a review case without starting it, until the owner retries it", () => {
    const run = store.admit(active().id, 1, "event", { review: "sender_unverified" });
    expect(run).toMatchObject({ status: "review", result: "sender_unverified" });
    expect(store.due(10)).toEqual([]);
    expect(store.retry(run.id)).toMatchObject({ id: run.id, status: "queued", result: "sender_unverified" });
    expect(start().run.id).toBe(run.id);
  });

  it("commits the run and its dispatch together, inside the caller's transaction too", () => {
    const { id } = active();
    expect(() => database.sqlite.transaction(() => {
      database.setSetting("cursor", "8");
      store.admit(id, 1, "event");
      throw new Error("sync failed");
    })()).toThrow("sync failed");
    expect(database.getSetting("cursor")).toBeNull();
    database.sqlite.exec(`CREATE TEMP TRIGGER broken BEFORE INSERT ON automation_dispatches BEGIN SELECT RAISE(ABORT, 'disk'); END`);
    expect(() => store.admit(id, 1, "event")).toThrow("disk");
    expect([count("automation_runs"), count("automation_dispatches")]).toEqual([0, 0]);
  });

  it("creates one run per event across processes", async () => {
    const { id } = active();
    const events = Array.from({ length: 40 }, (_, i) => `event:${i}`);
    const results = await processes(4, "admit", { id, events });
    for (const { output } of results) expect(output).toEqual(results[0].output);
    expect(new Set(results[0].output as string[]).size).toBe(40);
    expect([count("automation_runs"), count("automation_dispatches")]).toEqual([40, 40]);
  });
});

describe("calendar", () => {
  const due = "2026-12-24T08:00:00.000Z";
  const next = "2026-12-25T08:00:00.000Z";

  it("admits an occurrence once and moves on in the same transaction", () => {
    const { id } = active({}, due);
    expect(store.advance(id, 1, "2026-12-24T09:00:00+01:00", next, false)).toMatchObject({ eventKey: `cron:${due}`, status: "queued" });
    expect(store.get(id).nextAt).toBe(next);
    expect(store.advance(id, 1, due, next, false)).toBeNull();
    expect(store.advance(id, 1, next, null, true)).toBeNull();
    expect(store.get(id).nextAt).toBeNull();
    expect(store.history(id)).toHaveLength(1);
  });

  it("stays put when the run cannot be stored", () => {
    const { id } = active({}, due);
    database.sqlite.exec(`CREATE TEMP TRIGGER broken BEFORE INSERT ON automation_runs BEGIN SELECT RAISE(ABORT, 'disk'); END`);
    expect(() => store.advance(id, 1, due, next, false)).toThrow("disk");
    expect(() => store.advance(id, 1, due, due, true)).toThrow(/cannot be/);
    expect(store.get(id).nextAt).toBe(due);
  });

  it("does not run while paused or on an old revision", () => {
    const { id } = active({}, due);
    store.setState(id, 1, "pause");
    expect(store.advance(id, 1, due, next, false)).toBeNull();
    expect(store.get(id).nextAt).toBe(due);
    expect(store.setState(id, 1, "resume", next).nextAt).toBe(next);
    // A second tap on the button changes nothing
    expect(store.setState(id, 1, "resume", "2027-01-01T08:00:00Z").nextAt).toBe(next);
    store.setState(id, 1, "pause");
    store.update(id, 1, def, due);
    expect(store.advance(id, 1, due, next, false)).toBeNull();
    expect(store.history(id)).toEqual([]);
  });

  it("is advanced by one process only", async () => {
    const { id } = active({}, due);
    const results = await processes(4, "advance", { id, due, next });
    expect(results.filter((r) => r.output !== null)).toHaveLength(1);
    expect(store.history(id)).toHaveLength(1);
  });
});

describe("delivery and claims", () => {
  it("offers a dispatch until acknowledged, then again if nobody claims it", () => {
    const run = store.admit(active().id, 1, "event");
    const [item] = store.due(10);
    expect(item.runId).toBe(run.id);
    // Stopped after the enqueue, before the acknowledgment
    restart();
    expect(store.due(10)).toEqual([item]);
    store.dispatched(item);
    expect(store.due(10)).toEqual([]);
    clock += REDELIVERY_MS - 1;
    expect(store.due(10)).toEqual([]);
    clock += 1;
    expect(store.due(10)).toEqual([item]);
    expect(store.claim(item, LEASE)).not.toBeNull();
    // A late acknowledgment must not bring it back
    store.dispatched(item);
    clock += 2 * REDELIVERY_MS;
    expect(store.due(10)).toEqual([]);
  });

  it("starts a duplicate delivery once", () => {
    const { id } = active();
    store.admit(id, 1, "event");
    const [item] = store.due(10);
    const claim = store.claim(item, LEASE)!;
    expect(claim.config).toEqual(store.get(id));
    expect(claim.run).toMatchObject({ status: "running", attempts: 1 });
    expect(store.claim(item, LEASE)).toBeNull();
    expect(store.claim({ ...item, dispatchId: "dsp_other" }, LEASE)).toBeNull();
    store.finish(claim, { status: "succeeded", result: "ok" });
    expect(store.claim(item, LEASE)).toBeNull();
    expect(store.run(item.runId)).toMatchObject({ status: "succeeded", result: "ok", attempts: 1 });
  });

  it("gives each run to one process", async () => {
    const { id } = active();
    for (let i = 0; i < 40; i++) store.admit(id, 1, `event:${i}`);
    const results = await processes(4, "claim", { items: store.due(100), now: clock });
    for (let i = 0; i < 40; i++) {
      expect(results.filter((r) => (r.output as boolean[])[i])).toHaveLength(1);
    }
    expect(count("automation_attempts")).toBe(40);
  });

  it("ends ownership with the lease and ignores the late worker", () => {
    store.admit(active().id, 1, "event");
    const late = start();
    store.checkpoint(late, "downloaded");
    clock += LEASE - 1;
    expect(store.owns(late)).toBe(true);
    store.recover();
    expect(store.owns(late)).toBe(true);
    clock += 1;
    expect(store.owns(late)).toBe(false);
    expect(() => store.finish(late, { status: "succeeded", result: "late" })).toThrow(ClaimLostError);

    store.recover();
    store.recover();
    expect(store.run(late.run.id)).toMatchObject({ status: "queued", step: "downloaded", result: "lease_expired" });
    clock += RETRY_BASE_MS;
    const second = start();
    expect(second.run).toMatchObject({ id: late.run.id, attempts: 2, step: "downloaded" });
    expect(store.owns(late)).toBe(false);
    expect(() => store.checkpoint(late, "wrong")).toThrow(ClaimLostError);
    expect(() => store.finish(late, { status: "failed", result: "late" })).toThrow(ClaimLostError);
    store.finish(second, { status: "succeeded", result: "ok" });
    expect(() => store.finish(second, { status: "failed", result: "twice" })).toThrow(ClaimLostError);
    expect(store.run(late.run.id)).toMatchObject({ status: "succeeded", step: "downloaded", result: "ok" });
    expect(attempts(late.run.id)).toEqual([
      { number: 1, outcome: "lease_expired", result: "lease_expired" },
      { number: 2, outcome: "succeeded", result: "ok" },
    ]);
  });
});

describe("a killed process", () => {
  it("before the enqueue leaves the dispatch due", async () => {
    const { id } = active();
    expect(await processes(1, "crashAfterAdmit", { id, now: clock })).toEqual([{ signal: "SIGKILL", output: undefined }]);
    restart();
    expect(store.history(id)).toMatchObject([{ status: "queued" }]);
    expect(start().run.eventKey).toBe("event");
  });

  it("inside a transaction leaves nothing", async () => {
    const { id } = active();
    expect((await processes(1, "crashInTransaction", { id, now: clock }))[0].signal).toBe("SIGKILL");
    restart();
    expect(store.history(id)).toEqual([]);
    expect(count("automation_dispatches")).toBe(0);
  });

  it("during a job loses neither the run nor its checkpoint", async () => {
    const { id } = active();
    const run = store.admit(id, 1, "event");
    expect((await processes(1, "crashInJob", { now: clock }))[0].signal).toBe("SIGKILL");
    restart();
    // The lease still holds: another live process might own it
    store.recover();
    expect(store.run(run.id)).toMatchObject({ status: "running", step: "archived" });
    clock += LEASE;
    store.recover();
    clock += RETRY_BASE_MS;
    expect(start().run).toMatchObject({ id: run.id, attempts: 2, step: "archived" });
  });
});

describe("retries", () => {
  const transient: Outcome = { status: "transient", result: "timeout" };

  it("share one persisted budget between failures and crashes, with growing delays", () => {
    const run = store.admit(active().id, 1, "event");
    vi.spyOn(Math, "random").mockReturnValue(0);
    for (let i = 0; i < MAX_RETRIES; i++) {
      const claim = start();
      if (i % 2) {
        clock += LEASE;
        store.recover();
      } else {
        store.finish(claim, transient);
      }
      expect(store.run(run.id).status).toBe("queued");
      restart();
      clock += RETRY_BASE_MS * 2 ** i - 1;
      expect(store.due(10)).toEqual([]);
      clock += 1;
    }
    store.finish(start(), transient);
    expect(store.run(run.id)).toMatchObject({ status: "failed", result: "timeout", attempts: MAX_RETRIES + 1 });
    clock += 365 * 86_400_000;
    store.recover();
    expect(store.due(10)).toEqual([]);
    expect(attempts(run.id).map((a) => a.outcome))
      .toEqual(["transient", "lease_expired", "transient", "lease_expired", "transient"]);
  });

  it("stop after repeated crashes too", () => {
    const run = store.admit(active().id, 1, "event");
    for (let i = 0; i <= MAX_RETRIES; i++) {
      start();
      clock += LEASE;
      store.recover();
      clock += RETRY_BASE_MS * 2 ** i;
    }
    expect(store.run(run.id)).toMatchObject({ status: "failed", result: "lease_expired", attempts: MAX_RETRIES + 1 });
  });

  it("wait between half and all of the delay", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999);
    store.admit(active().id, 1, "event");
    store.finish(start(), transient);
    clock += RETRY_BASE_MS / 2 - 1;
    expect(store.due(10)).toEqual([]);
    clock += 1;
    expect(store.due(10)).toHaveLength(1);
  });

  it("by hand continue the same run with a new budget", () => {
    const { id } = active();
    const run = store.admit(id, 1, "event");
    vi.spyOn(Math, "random").mockReturnValue(0);
    for (let i = 0; i <= MAX_RETRIES; i++) {
      const claim = start();
      store.checkpoint(claim, `step:${i}`);
      store.finish(claim, transient);
      clock += RETRY_BASE_MS * 2 ** i;
    }
    expect(store.retry(run.id)).toMatchObject({ id: run.id, status: "queued", step: `step:${MAX_RETRIES}` });
    expect(() => store.retry(run.id)).toThrow(AutomationConflictError);
    store.finish(start(), transient);
    expect(store.run(run.id)).toMatchObject({ status: "queued", attempts: MAX_RETRIES + 2 });
    expect(store.history(id)).toHaveLength(1);
  });

  it("by hand are refused for anything but a failure or a review", () => {
    const { id } = active();
    for (const status of ["uncertain", "succeeded", "rejected", "expired", "cancelled",
      "waiting_for_login", "waiting_for_approval"] as const) {
      const run = store.admit(id, 1, status);
      const claim = start();
      expect(() => store.retry(run.id)).toThrow(AutomationConflictError);
      store.finish(claim, { status, result: "code" });
      expect(() => store.retry(run.id)).toThrow(AutomationConflictError);
      expect(store.run(run.id).status).toBe(status);
    }
    expect(store.due(10)).toEqual([]);
  });

  it("by hand need the revision and the state the run was admitted under", () => {
    const { id } = active();
    const run = store.admit(id, 1, "event");
    store.finish(start(), { status: "failed", result: "layout" });
    store.setState(id, 1, "pause");
    expect(() => store.retry(run.id)).toThrow(/disabled/);
    store.update(id, 1, def, null);
    store.setState(id, 2, "resume");
    expect(() => store.retry(run.id)).toThrow(/revision/);
    store.setState(id, 2, "retire");
    expect(() => store.retry(run.id)).toThrow(AutomationConflictError);
    expect(store.run(run.id)).toMatchObject({ status: "failed", result: "layout" });
  });
});

describe("pause, cancel and edit", () => {
  it("holds queued work across a restart and hands it out again on resume", () => {
    const { id } = active();
    const run = store.admit(id, 1, "event");
    const [item] = store.due(10);
    store.dispatched(item);
    store.setState(id, 1, "pause");
    expect(() => store.admit(id, 1, "other")).toThrow(AutomationConflictError);
    // The queue delivers it anyway and then forgets it
    expect(store.claim(item, LEASE)).toBeNull();
    restart();
    clock += 2 * REDELIVERY_MS;
    store.recover();
    expect(store.due(10)).toEqual([]);
    expect(store.get(id).enabled).toBe(false);
    expect(store.run(run.id)).toMatchObject({ status: "queued", attempts: 0 });

    store.setState(id, 1, "resume");
    const [again] = store.due(10);
    expect(again.runId).toBe(run.id);
    expect(store.claim(item, LEASE)).toBeNull();
    expect(store.claim(again, LEASE)?.run.attempts).toBe(1);
  });

  it("stops a running job at its next effect without spending a retry", () => {
    const { id } = active({ mode: "preview" });
    const run = store.admit(id, 1, "event");
    const claim = start();
    store.checkpoint(claim, "downloaded");
    store.setState(id, 1, "pause");
    expect(store.owns(claim)).toBe(false);
    expect(() => store.finish(claim, { status: "succeeded", result: "ok" })).toThrow(ClaimLostError);
    expect(store.due(10)).toEqual([]);
    store.setState(id, 1, "resume");
    // Resuming does not give the claim back to the old worker
    expect(store.owns(claim)).toBe(false);
    expect(start().run).toMatchObject({ id: run.id, attempts: 2, step: "downloaded" });
    expect(database.sqlite.prepare("SELECT retries FROM automation_runs").pluck().get()).toBe(0);
  });

  it("keeps a pending backoff when resumed", () => {
    const { id } = active();
    store.admit(id, 1, "event");
    vi.spyOn(Math, "random").mockReturnValue(0);
    store.finish(start(), { status: "transient", result: "timeout" });
    store.setState(id, 1, "pause");
    store.setState(id, 1, "resume");
    expect(store.due(10)).toEqual([]);
    clock += RETRY_BASE_MS;
    expect(store.due(10)).toHaveLength(1);
  });

  it("does not hold a preview the owner asked for", () => {
    const { id } = active();
    store.admit(id, 1, "manual", { preview: true });
    const claim = start();
    store.setState(id, 1, "pause");
    expect(store.owns(claim)).toBe(true);
    store.finish(claim, { status: "failed", result: "fixture" });
    expect(store.retry(claim.run.id).status).toBe("queued");
    expect(start().run.attempts).toBe(2);
  });

  it("cancels unfinished work, and leaves results alone", () => {
    const { id } = active();
    const queued = store.admit(id, 1, "queued");
    const [item] = store.due(10);
    expect(store.cancel(queued.id)).toMatchObject({ status: "cancelled", result: "cancelled" });
    expect(store.claim(item, LEASE)).toBeNull();

    const running = store.admit(id, 1, "running");
    const claim = start();
    store.cancel(running.id);
    expect(store.owns(claim)).toBe(false);
    expect(() => store.finish(claim, { status: "transient", result: "timeout" })).toThrow(ClaimLostError);
    expect(attempts(running.id)).toEqual([{ number: 1, outcome: "cancelled", result: "cancelled" }]);

    const review = store.admit(id, 1, "review", { review: "sender_unverified" });
    expect(store.cancel(review.id)).toMatchObject({ status: "cancelled", result: "sender_unverified" });

    const uncertain = store.admit(id, 1, "uncertain");
    store.finish(start(), { status: "uncertain", result: "send_unknown" });
    expect(store.cancel(uncertain.id)).toMatchObject({ status: "uncertain", result: "send_unknown" });
    clock += 365 * 86_400_000;
    store.recover();
    expect(store.due(10)).toEqual([]);
  });

  it.each(["edited", "retired"] as const)("invalidates unfinished work when %s", (reason) => {
    const { id } = active();
    const finish = (key: string, status: Outcome["status"]) => {
      const run = store.admit(id, 1, key);
      store.finish(start(), { status, result: "code" });
      return run.id;
    };
    const login = finish("login", "waiting_for_login");
    const approval = finish("approval", "waiting_for_approval");
    const uncertain = finish("uncertain", "uncertain");
    const running = store.admit(id, 1, "running").id;
    const claim = start();
    const queued = store.admit(id, 1, "queued").id;
    const [item] = store.due(10);

    if (reason === "edited") {
      store.update(id, 1, { ...def, parameters: { shareBps: 1 } }, null);
      store.setState(id, 2, "resume");
    } else {
      store.setState(id, 1, "retire");
    }
    for (const runId of [login, approval, running, queued]) {
      expect(store.run(runId)).toMatchObject({ status: "cancelled", result: reason });
    }
    expect(store.run(uncertain).status).toBe("uncertain");
    expect(store.owns(claim)).toBe(false);
    expect(store.claim(item, LEASE)).toBeNull();
    expect(store.resolve(login, "waiting_for_login", "queued", "signed_in")).toBe(false);
    expect(store.resolve(approval, "waiting_for_approval", "succeeded", "sent")).toBe(false);
    expect(store.due(10)).toEqual([]);
  });
});

describe("waiting for the owner", () => {
  it("resumes a login once, from its checkpoint, without spending a retry", () => {
    const run = store.admit(active().id, 1, "event");
    const claim = start();
    store.checkpoint(claim, "login");
    store.finish(claim, { status: "waiting_for_login", result: "login_required" });
    clock += 86_400_000;
    store.recover();
    expect(store.due(10)).toEqual([]);
    restart();
    expect(store.resolve(run.id, "waiting_for_approval", "queued", "wrong")).toBe(false);
    expect(store.resolve(run.id, "waiting_for_login", "queued", "signed_in")).toBe(true);
    expect(store.resolve(run.id, "waiting_for_login", "queued", "signed_in")).toBe(false);
    expect(start().run).toMatchObject({ id: run.id, attempts: 2, step: "login", result: "signed_in" });
    expect(database.sqlite.prepare("SELECT retries FROM automation_runs").pluck().get()).toBe(0);
  });

  it("records an approval's outcome once and holds a login resumed during a pause", () => {
    const { id } = active();
    const approval = store.admit(id, 1, "approval").id;
    store.finish(start(), { status: "waiting_for_approval", result: "proposed" });
    expect(store.resolve(approval, "waiting_for_approval", "uncertain", "send_unknown")).toBe(true);
    expect(store.resolve(approval, "waiting_for_approval", "succeeded", "sent")).toBe(false);
    expect(store.run(approval)).toMatchObject({ status: "uncertain", result: "send_unknown" });
    expect(store.resolve("run_missing", "waiting_for_approval", "succeeded", "sent")).toBe(false);

    const login = store.admit(id, 1, "login").id;
    store.finish(start(), { status: "waiting_for_login", result: "login_required" });
    expect(() => store.resolve(login, "waiting_for_login", "running", "x")).toThrow();
    store.setState(id, 1, "pause");
    expect(store.resolve(login, "waiting_for_login", "queued", "signed_in")).toBe(true);
    expect(store.due(10)).toEqual([]);
    store.setState(id, 1, "resume");
    expect(start().run.id).toBe(login);
  });
});
