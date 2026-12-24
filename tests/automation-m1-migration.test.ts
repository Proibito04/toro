import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type Database from "better-sqlite3";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Execution, Trigger } from "../src/automations/contracts.js";
import { Dispatcher } from "../src/automations/dispatcher.js";
import { installedRegistry } from "../src/automations/handlers.js";
import { AutomationMail } from "../src/automations/mail.js";
import { LitequeQueue } from "../src/automations/queue.js";
import { registerReconciliation } from "../src/automations/reconciliation.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { AutomationStore } from "../src/automations/store.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { bootstrapDatabase } from "../src/db/migrate.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { definitionInput } from "../src/tools/automations.js";
import { createLogger } from "../src/utils/logger.js";
import { messageStep } from "./automation-approvals-fixture.js";
import { emailFixture } from "./email-fixture.js";

/** Every seeded row has this time, so a row the migration writes is easy to tell apart. */
const SEEDED = "2026-12-20T08:00:00.000Z";
const LATER = "2099-01-01T00:00:00.000Z";
const RECIPIENT = "390000000001@s.whatsapp.net";

type Row = Record<string, unknown>;

let dir: string;
const open: ToroDatabase[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "toro-m1-"));
});
afterEach(() => {
  vi.useRealTimers();
  for (const database of open.splice(0)) if (database.sqlite.open) database.close();
  rmSync(dir, { recursive: true, force: true });
});

const file = () => join(dir, "toro.db");
function connect(path = file()): ToroDatabase {
  const database = createDatabase(path);
  open.push(database);
  return database;
}

function healthy(sqlite: Database.Database): void {
  expect(sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(sqlite.pragma("foreign_key_check")).toEqual([]);
}

/** Every row of every ordinary table. */
function dump(sqlite: Database.Database): Record<string, Row[]> {
  const names = sqlite.prepare(`SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE '%fts%' AND name NOT LIKE 'sqlite_%' ORDER BY name`).pluck().all() as string[];
  return Object.fromEntries(names.map((name) => [name, sqlite.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all() as Row[]]));
}

const count = (sqlite: Database.Database, sql: string) => sqlite.prepare(`SELECT count(*) FROM ${sql}`).pluck().get();

// ---------------------------------------------------------------------------------------------------------
// The legacy database
// ---------------------------------------------------------------------------------------------------------

type Settled = [status: string, result: string];
interface BillCase {
  key: string;
  /** Null: retention deleted the pending action before anyone read how it ended. */
  action: { status: string; result?: string } | null;
  /** What the ledger says already. Nothing: the bill is still open. */
  settled?: string;
  run?: "waiting_for_approval" | "running" | "uncertain" | "succeeded";
  outcome: string;
  after: Settled;
}

/** One bill for each way its approval can stand when the new version starts. */
const BILLS: BillCase[] = [
  { key: "executed", action: { status: "executed", result: '{"sent":true}' }, outcome: "executed", after: ["succeeded", "share_sent"] },
  { key: "approved", action: { status: "approved" }, outcome: "uncertain", after: ["uncertain", "delivery_uncertain"] },
  { key: "approved_running", action: { status: "approved" }, run: "running", outcome: "uncertain", after: ["uncertain", "delivery_uncertain"] },
  { key: "missing", action: null, outcome: "uncertain", after: ["uncertain", "delivery_uncertain"] },
  {
    key: "failed_uncertain", action: { status: "failed", result: '{"error":"socket closed","uncertain":true}' },
    outcome: "uncertain", after: ["uncertain", "delivery_uncertain"],
  },
  { key: "failed", action: { status: "failed", result: '{"error":"No handler"}' }, outcome: "failed", after: ["failed", "send_not_started"] },
  { key: "failed_unreadable", action: { status: "failed", result: "{broken" }, outcome: "failed", after: ["failed", "send_not_started"] },
  { key: "rejected", action: { status: "rejected" }, outcome: "rejected", after: ["rejected", "owner_rejected"] },
  { key: "expired", action: { status: "expired" }, outcome: "expired", after: ["expired", "approval_expired"] },
  { key: "pending", action: { status: "pending" }, outcome: "withdrawn", after: ["cancelled", "retired"] },
  {
    key: "dismissed", action: { status: "rejected", result: '{"dismissed":"automation_changed"}' },
    outcome: "withdrawn", after: ["cancelled", "retired"],
  },
  {
    key: "was_uncertain", action: { status: "failed", result: '{"uncertain":true}' }, settled: "uncertain", run: "uncertain",
    outcome: "uncertain", after: ["uncertain", "delivery_uncertain"],
  },
  {
    key: "was_sent", action: { status: "executed" }, settled: "executed", run: "succeeded",
    outcome: "executed", after: ["succeeded", "share_sent"],
  },
];
const UNKNOWN = BILLS.filter(({ outcome }) => outcome === "uncertain").map(({ key }) => key);

const cron: Trigger = { kind: "cron", expression: "0 9 * * *", timezone: "Europe/Rome", misfire: "once" };
/** No longer a Trigger: only old rows have it. */
const email = { kind: "email", account: "home", provider: "fixture" };
const billParameters = { provider: "fixture", account: "DEMO-001", recipient: RECIPIENT, shareBps: 5000 };

/** Writes what the previous version left behind. Its schema is today's without the three shared tables. */
function seedLegacy(sqlite: Database.Database) {
  sqlite.exec("DROP TABLE automation_delivery_reconciliations; DROP TABLE automation_deliveries; DROP TABLE automation_artifacts;");
  const insert = (table: string, row: Row) => sqlite
    .prepare(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`)
    .run(...Object.values(row));

  const revision = (id: string, number: number, handler: string, trigger: object, parameters: object) =>
    insert("automation_revisions", {
      automation_id: id, revision: number, name: id, handler, handler_version: 1, parameters_json: JSON.stringify(parameters),
      trigger_json: JSON.stringify(trigger), mode: "live", created_at: SEEDED,
    });
  const automation = (id: string, handler: string, trigger: object, over: Row = {}) => {
    insert("automations", { id, revision: 1, enabled: 1, retired: 0, next_at: null, created_at: SEEDED, updated_at: SEEDED, ...over });
    revision(id, 1, handler, trigger, handler === "bill" ? billParameters : {});
  };
  const run = (id: string, automationId: string, status: string, over: Row = {}) => {
    const running = status === "running";
    const attempted = !["queued", "review"].includes(status);
    insert("automation_runs", {
      id, automation_id: automationId, revision: 1, event_key: id, preview: 0, status, attempts: attempted ? 1 : 0, step: "archive",
      result: null, claim_token: running ? "claim" : null, lease_until: running ? LATER : null, created_at: SEEDED, updated_at: SEEDED, ...over,
    });
    if (attempted) {
      insert("automation_attempts", {
        run_id: id, number: 1, started_at: SEEDED, finished_at: running ? null : SEEDED, outcome: running ? null : status, result: null,
      });
    }
    if (status === "queued") insert("automation_dispatches", { run_id: id, id: `dsp_${id}`, available_at: SEEDED, created_at: SEEDED });
    if (status === "waiting_for_login") {
      insert("automation_logins", { run_id: id, state: "waiting", origin: "https://portal.example", created_at: SEEDED, updated_at: SEEDED });
    }
  };
  const action = (id: string, status: string, over: Row = {}) => insert("pending_actions", {
    id, action_type: "send_whatsapp_message", payload_json: JSON.stringify({ jid: RECIPIENT, text: id }), preview_text: id, status,
    requested_by: "automation", expires_at: LATER, resolved_at: status === "pending" ? null : SEEDED, result_json: null, created_at: SEEDED, ...over,
  });
  const download = (id: string, runId: string, state: string) =>
    insert("automation_learning_downloads", { id, run_id: runId, state, created_at: SEEDED, updated_at: SEEDED });
  const workflow = (id: string, task: string) => insert("automation_workflows", {
    id, provider: "fixture", account: id, task, adapter: "fixture", pending: "teach", pending_automation: "bill_cron",
    pending_selection: "latest", created_at: SEEDED, updated_at: SEEDED,
  });

  // Bills, and whatever else an email trigger started
  automation("bill_cron", "bill", cron, { next_at: "2026-12-25T08:00:00.000Z" });
  automation("bill_mail", "bill", email);
  automation("bill_paused", "bill", { kind: "manual" }, { enabled: 0 });
  automation("email_only", "heartbeat", email);
  automation("bill_gone", "bill", { kind: "manual" }, { enabled: 0, retired: 1 });
  // A bill once, turned into something else since: only its history is about bills
  automation("changed", "bill", { kind: "manual" }, { revision: 2, next_at: "2026-12-26T08:00:00.000Z" });
  revision("changed", 2, "heartbeat", cron, {});
  run("changed_old", "changed", "succeeded", { result: "share_sent" });

  run("queued", "bill_cron", "queued");
  run("running", "bill_cron", "running");
  run("login", "bill_mail", "waiting_for_login");
  run("approval_only", "bill_mail", "waiting_for_approval");
  run("email_queued", "email_only", "queued");
  run("paused_queued", "bill_paused", "queued");
  run("old_review", "bill_mail", "review", { result: "unverified_sender" });
  run("old_failed", "bill_cron", "failed", { result: "layout_changed" });
  run("old_done", "bill_cron", "succeeded", { result: "duplicate_bill" });

  const archive = join(dir, "private", "archive");
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  BILLS.forEach(({ key, action: pending, settled, run: status = "waiting_for_approval", after }, index) => {
    run(`run_${key}`, "bill_mail", status, settled ? { result: after[1] } : {});
    const bytes = Buffer.from(`%PDF-1.7 ${key}`);
    writeFileSync(join(archive, `inv_${key}.pdf`), bytes, { mode: 0o600 });
    insert("automation_invoices", {
      id: `inv_${key}`, provider: "Luce Finta", account: "DEMO-001", number: `2026/${index}`, year: 2026, period: "2026-11",
      due: "2027-01-15", currency: "EUR", total_cents: 8341 + index, content_hash: createHash("sha256").update(bytes).digest("hex"),
      run_id: `run_${key}`, created_at: SEEDED, archived_at: SEEDED, proposed_at: SEEDED,
    });
    if (pending) action(`act_${key}`, pending.status, { result_json: pending.result ?? null });
    insert("automation_bill_approvals", {
      action_id: `act_${key}`, invoice_id: `inv_${key}`, run_id: `run_${key}`, automation_id: "bill_mail", revision: 1,
      version: "version", payload_hash: "hash", outcome: settled ?? null, created_at: SEEDED, settled_at: settled ? SEEDED : null,
    });
  });
  // A bill action without its ledger row still cannot be sent
  action("act_unlinked", "pending");

  insert("app_settings", { key: "automation-import:queued", value: '{"id":"imp_0123456789ab"}', updated_at: SEEDED });
  insert("app_settings", { key: "automation-import:running", value: '{"id":"imp_0123456789cd"}', updated_at: SEEDED });
  download("doc_000000000001", "login", "armed");
  download("doc_000000000002", "queued", "staged");
  download("doc_000000000003", "running", "verified");
  download("doc_000000000004", "old_failed", "requested");
  workflow("flow_bill", "download_bill");

  // What has nothing to do with bills
  automation("beat", "heartbeat", cron, { next_at: "2026-12-25T08:00:00.000Z" });
  automation("post", "heartbeat", { kind: "mail", account: "home", filter: { field: "subject", op: "contains", value: "bill" } });
  automation("task", "workflow", { kind: "manual" });
  run("beat_queued", "beat", "queued");
  run("beat_running", "beat", "running");
  run("post_queued", "post", "queued");
  run("task_login", "task", "waiting_for_login");
  run("task_approval", "task", "waiting_for_approval");
  action("act_reply", "pending", { requested_by: "brain" });
  insert("app_settings", { key: "automation-imports", value: "near miss", updated_at: SEEDED });
  insert("app_settings", { key: "timezone", value: "Europe/Rome", updated_at: SEEDED });
  download("doc_000000000005", "task_login", "staged");
  workflow("flow_other", "download_statement");
}

const BILL_AUTOMATIONS = ["bill_cron", "bill_mail", "bill_paused", "email_only"];
const KEPT_AUTOMATIONS = ["beat", "post", "task", "changed", "bill_gone"];
const KEPT_RUNS = ["beat_queued", "beat_running", "post_queued", "task_login", "task_approval", "changed_old", "old_review", "old_failed", "old_done"];
const STOPPED_RUNS = ["queued", "running", "login", "approval_only", "email_queued", "paused_queued"];

/** A legacy database, everything it held, and the moment the new version first opens it. */
function legacy() {
  const database = connect();
  seedLegacy(database.sqlite);
  const before = dump(database.sqlite);
  return { database, sqlite: database.sqlite, before };
}
const byId = (rows: Row[], key = "id") => Object.fromEntries(rows.map((row) => [row[key] as string, row]));
const pick = (rows: Row[], ids: string[], key = "id") => rows.filter((row) => ids.includes(row[key] as string));

// ---------------------------------------------------------------------------------------------------------

describe("a new database", () => {
  it("has no bill handler and no email trigger", () => {
    const { sqlite } = connect();
    healthy(sqlite);
    const registry = installedRegistry();
    expect(() => registry.get("bill", 1)).toThrow("Unknown automation handler version");
    const base = { name: "Check", handler: "heartbeat", version: 1, parameters: {} };
    for (const patch of [{ handler: "bill", trigger: { kind: "manual" }, parameters: billParameters }, { trigger: email }]) {
      expect(() => registry.validate({ ...base, ...patch })).toThrow();
    }
    expect(definitionInput.safeParse({ ...base, trigger: email }).success).toBe(false);
    for (const trigger of [cron, { kind: "manual" }, { kind: "mail", account: "home" }]) {
      expect(registry.validate({ ...base, trigger }).trigger).toEqual(trigger);
      expect(definitionInput.parse({ ...base, trigger }).trigger).toEqual(trigger);
    }
  });

  it("starts with nothing in the automation tables, and a second start adds nothing", () => {
    const { sqlite } = connect();
    const before = dump(sqlite);
    for (const [name, rows] of Object.entries(before)) if (name.startsWith("automation")) expect(rows, name).toEqual([]);
    const changes = sqlite.prepare("SELECT total_changes()").pluck();
    const total = changes.get();
    bootstrapDatabase(sqlite);
    expect(changes.get()).toBe(total);
    expect(dump(sqlite)).toEqual(before);
    healthy(sqlite);
  });

  it("runs a heartbeat, started by hand and by an email", async () => {
    const t = emailFixture();
    open.push(t.database);
    const store = new AutomationStore(t.database);
    const registry = installedRegistry({});
    const add = (trigger: Trigger) => {
      const saved = store.create(registry.validate({ name: "Check", handler: "heartbeat", mode: "live", trigger }), null);
      return store.setState(saved.id, 1, "resume");
    };
    const mail = new AutomationMail(t.database, store, t.emails);
    mail.start();
    await t.listen();
    const manual = add({ kind: "manual" });
    const onMail = add({ kind: "mail", account: "home", filter: { field: "subject", op: "contains", value: "garden" } });
    store.admit(manual.id, 1, "manual:1");
    t.inbox();
    t.inbox({ subject: "Something else" });
    await t.check();

    const dispatcher = new Dispatcher(store, registry, new LitequeQueue(join(dir, "queue.db")));
    dispatcher.start();
    try {
      await vi.waitFor(() => {
        for (const { id } of [manual, onMail]) {
          expect(store.history(id)).toMatchObject([{ status: "succeeded", result: "heartbeat_ok" }]);
        }
      }, 10_000);
    } finally {
      await dispatcher.stop();
      mail.stop();
    }
    healthy(t.database.sqlite);
  });
});

describe("upgrading a database with bills", () => {
  it("retires bill and email definitions, and nothing else", () => {
    const { sqlite, before } = legacy();
    bootstrapDatabase(sqlite);
    const rows = byId(dump(sqlite).automations);
    for (const id of BILL_AUTOMATIONS) {
      expect(rows[id], id).toMatchObject({ enabled: 0, retired: 1, next_at: null, revision: 1, created_at: SEEDED });
      expect(rows[id].updated_at, id).not.toBe(SEEDED);
    }
    for (const id of KEPT_AUTOMATIONS) expect(rows[id], id).toEqual(byId(before.automations)[id]);
    expect(Object.keys(rows).sort()).toEqual([...BILL_AUTOMATIONS, ...KEPT_AUTOMATIONS].sort());
    healthy(sqlite);
  });

  it("cancels queued and active bill work, and clears its dispatches, logins and imports", () => {
    const { sqlite, before } = legacy();
    bootstrapDatabase(sqlite);
    const after = dump(sqlite);
    const runs = byId(after.automation_runs);
    for (const id of STOPPED_RUNS) {
      expect(runs[id], id).toMatchObject({ status: "cancelled", result: "retired", claim_token: null, lease_until: null, step: "archive" });
    }
    expect(pick(after.automation_attempts, ["running"], "run_id")).toMatchObject([{ outcome: "retired", result: "retired" }]);
    expect(count(sqlite, "automation_attempts WHERE finished_at IS NULL")).toBe(1); // the heartbeat's own
    expect(after.automation_dispatches).toEqual(pick(before.automation_dispatches, ["beat_queued", "post_queued"], "run_id"));
    expect(after.automation_logins).toEqual(pick(before.automation_logins, ["task_login"], "run_id"));
    expect(after.app_settings.map(({ key }) => key)).toEqual(["automation-imports", "timezone"]);
    // Staged copies are settled. A request that may have reached the portal stays as it was.
    expect(Object.fromEntries(after.automation_learning_downloads.map(({ id, state }) => [id, state]))).toEqual({
      doc_000000000001: "no_effect", doc_000000000002: "archived", doc_000000000003: "archived",
      doc_000000000004: "requested", doc_000000000005: "staged",
    });
    const flows = byId(after.automation_workflows);
    expect(flows.flow_bill).toMatchObject({ pending: null, pending_automation: null, pending_selection: null });
    expect(flows.flow_other).toEqual(byId(before.automation_workflows).flow_other);
  });

  it.each(BILLS)("settles a bill that was $key as $outcome", ({ key, action, outcome, after: [status, result] }) => {
    const { sqlite, before } = legacy();
    bootstrapDatabase(sqlite);
    const after = dump(sqlite);
    expect(byId(after.automation_runs)[`run_${key}`]).toMatchObject({ status, result, claim_token: null, lease_until: null });
    const old = byId(before.automation_bill_approvals, "action_id")[`act_${key}`];
    const now = byId(after.automation_bill_approvals, "action_id")[`act_${key}`];
    expect(now).toEqual({ ...old, outcome, settled_at: old.settled_at ?? expect.any(String) });

    const stored = byId(after.pending_actions)[`act_${key}`];
    if (action?.status === "pending") {
      expect(stored).toMatchObject({ status: "rejected", result_json: '{"dismissed":"bill_retired"}', resolved_at: expect.any(String) });
    } else {
      expect(stored).toEqual(byId(before.pending_actions)[`act_${key}`]); // a decision is never rewritten
    }
    expect(count(sqlite, `automation_attempts WHERE run_id = 'run_${key}' AND finished_at IS NULL`)).toBe(0);
  });

  it("leaves no bill open, and withdraws a bill action whose ledger row is missing", () => {
    const { sqlite } = legacy();
    bootstrapDatabase(sqlite);
    expect(count(sqlite, "automation_bill_approvals WHERE outcome IS NULL")).toBe(0);
    const pending = sqlite.prepare("SELECT id FROM pending_actions WHERE status = 'pending'").pluck().all();
    expect(pending).toEqual(["act_reply"]);
    expect(byId(dump(sqlite).pending_actions).act_unlinked).toMatchObject({ status: "rejected", result_json: '{"dismissed":"bill_retired"}' });
  });

  it("keeps the archive on disk and the history in the database", () => {
    const { sqlite, before } = legacy();
    const archive = join(dir, "private", "archive");
    const files = () => readdirSync(archive).sort().map((name) => {
      const { mtimeMs, mode, ino } = statSync(join(archive, name));
      return { name, mtimeMs, mode, ino, bytes: readFileSync(join(archive, name), "utf8") };
    });
    const saved = files();
    expect(saved).toHaveLength(BILLS.length);
    bootstrapDatabase(sqlite);
    const after = dump(sqlite);

    expect(files()).toEqual(saved);
    for (const { id, content_hash: hash } of after.automation_invoices) {
      expect(createHash("sha256").update(readFileSync(join(archive, `${id}.pdf`))).digest("hex")).toBe(hash);
    }
    for (const table of ["automation_invoices", "automation_revisions", "automation_reconciliations"]) {
      expect(after[table], table).toEqual(before[table]);
    }
    for (const [table, key] of [["automation_runs", "id"], ["automation_attempts", "run_id"], ["automation_bill_approvals", "action_id"]] as const) {
      expect(after[table].map((row) => row[key]), table).toEqual(before[table].map((row) => row[key]));
    }
    expect(pick(after.automation_runs, KEPT_RUNS)).toEqual(pick(before.automation_runs, KEPT_RUNS));
    expect(pick(after.automation_attempts, KEPT_RUNS, "run_id")).toEqual(pick(before.automation_attempts, KEPT_RUNS, "run_id"));
    // Earlier events stay, and each run whose status changed has exactly one more
    expect(after.automation_run_events.slice(0, before.automation_run_events.length)).toEqual(before.automation_run_events);
    const changed = after.automation_runs.filter((row, i) => row.status !== before.automation_runs[i].status);
    expect(after.automation_run_events.slice(before.automation_run_events.length).map(({ run_id, code }) => [run_id, code]).sort())
      .toEqual(changed.map(({ id, status }) => [id, status]).sort());
    expect(changed).toHaveLength(STOPPED_RUNS.length + BILLS.filter(({ settled }) => !settled).length);
  });

  it("leaves heartbeat, mail and browser work able to go on", () => {
    const { database, sqlite, before } = legacy();
    bootstrapDatabase(sqlite);
    const after = dump(sqlite);
    for (const table of ["automation_supervision", "automation_mail"]) {
      expect(pick(after[table], KEPT_RUNS, "run_id"), table).toEqual(pick(before[table], KEPT_RUNS, "run_id"));
    }
    expect(byId(after.pending_actions).act_reply).toEqual(byId(before.pending_actions).act_reply);

    const store = new AutomationStore(database);
    expect(store.get("post")).toMatchObject({ enabled: true, trigger: { kind: "mail", account: "home" } });
    expect(store.due(10).map(({ runId }) => runId).sort()).toEqual(["beat_queued", "post_queued"]);
    for (const item of store.due(10)) {
      const claim = store.claim(item, 60_000)!;
      store.finish(claim, { status: "succeeded", result: "heartbeat_ok" });
    }
    expect(store.run("beat_queued").status).toBe("succeeded");
    expect(store.admit("beat", 1, "after the upgrade").status).toBe("queued");
    expect(() => store.admit("bill_cron", 1, "after the upgrade")).toThrow(/retired/);
    expect(() => store.setState("bill_mail", 1, "resume")).toThrow(/retired/);
    healthy(sqlite);
  });
});

describe("starting again after the upgrade", () => {
  it("changes no row, adds no event and moves no time", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T10:00:00.000Z") });
    const { sqlite } = legacy();
    bootstrapDatabase(sqlite);
    const upgraded = dump(sqlite);
    const changes = sqlite.prepare("SELECT total_changes()").pluck();
    const total = changes.get();

    // Any row written again would now get another time
    vi.setSystemTime(new Date("2026-12-25T10:00:00.000Z"));
    bootstrapDatabase(sqlite);
    expect(changes.get()).toBe(total);
    expect(dump(sqlite)).toEqual(upgraded);
    healthy(sqlite);

    vi.setSystemTime(new Date("2026-12-26T10:00:00.000Z"));
    sqlite.close();
    const reopened = connect();
    expect(dump(reopened.sqlite)).toEqual(upgraded);
    healthy(reopened.sqlite);
  });

  it("undoes everything when it cannot finish, and completes on the next start", () => {
    const { sqlite, before } = legacy();
    const { automation_artifacts, automation_deliveries, automation_delivery_reconciliations, ...old } = dump(sqlite);
    expect([automation_artifacts, automation_deliveries, automation_delivery_reconciliations]).toEqual([undefined, undefined, undefined]);
    // The last statement of the migration
    sqlite.exec("CREATE TRIGGER broken BEFORE UPDATE ON automation_workflows BEGIN SELECT RAISE(ABORT, 'disk'); END");
    expect(() => bootstrapDatabase(sqlite)).toThrow("disk");
    expect(sqlite.inTransaction).toBe(false);
    expect(dump(sqlite)).toEqual(old);
    expect(old).toEqual(before);

    sqlite.exec("DROP TRIGGER broken");
    bootstrapDatabase(sqlite);
    expect(count(sqlite, "automation_bill_approvals WHERE outcome IS NULL")).toBe(0);
    healthy(sqlite);
  });

  it("records each retirement once when several processes upgrade together", async () => {
    const { database, before } = legacy();
    database.close();
    await Promise.all(Array.from({ length: 3 }, () => promisify(execFile)(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e",
      'import {createDatabase} from "./src/db/client.ts"; createDatabase(process.argv[1]).close();', file(),
    ], { timeout: 20_000, env: { PATH: process.env.PATH } })));
    const { sqlite } = connect();
    const events = dump(sqlite).automation_run_events.slice(before.automation_run_events.length).map(({ run_id }) => run_id);
    expect(events).toHaveLength(STOPPED_RUNS.length + BILLS.filter(({ settled }) => !settled).length);
    expect(new Set(events).size).toBe(events.length);
    healthy(sqlite);
  }, 30_000);

  it("does not withdraw what a current automation proposed", () => {
    const { database, sqlite } = legacy();
    bootstrapDatabase(sqlite);
    const store = new AutomationStore(database);
    const service = new ApprovalService(database);
    const { request } = messageStep(database, store, service);
    const run = store.admit("beat", 1, "proposes");
    const claim = store.claim(store.due(10).find(({ runId }) => runId === run.id)!, 60_000)!;
    const ctx = { ...claim, signal: new AbortController().signal, guard() {}, checkpoint() {} } as Execution;
    const proposal = request(ctx, { jid: RECIPIENT, text: "Hi", dedupKey: "one" });
    if (proposal.kind !== "waiting") throw new Error("Missing workflow approval");
    store.finish(claim, proposal.outcome);
    const saved = dump(sqlite);
    expect(saved.automation_deliveries).toMatchObject([{ state: "proposed", run_id: run.id }]);

    bootstrapDatabase(sqlite);
    expect(dump(sqlite)).toEqual(saved);
    expect(service.listPendingActions().map(({ id }) => id)).toContain(saved.automation_deliveries[0].action_id);
  });
});

describe("a delivery that may have happened", () => {
  it("is not sent, queued or retried by the daemon that starts on the upgraded database", async () => {
    legacy().database.close();
    const config = loadConfig({
      TORO_DB_PATH: file(), TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_DIR: join(dir, "private"),
    });
    const database = connect();
    const logger = createLogger("silent");
    const service = new ApprovalService(database);
    const send = vi.fn(async () => ({ sent: true }));
    service.registerHandler("send_whatsapp_message", send);
    const runtime = await createAutomationRuntime({
      config, database, approvalService: service, emailService: new EmailService(database, service, logger), logger, whatsAppReady: () => true,
    }, new JobTrackerService());
    runtime.start();
    try {
      // The daemon works: it finishes the heartbeat that was waiting
      await vi.waitFor(() => expect(runtime.controls.inspectRun("beat_queued").run.status).toBe("succeeded"), 10_000);
      for (const key of UNKNOWN) {
        expect(runtime.controls.inspectRun(`run_${key}`).run, key).toMatchObject({ status: "uncertain", result: "delivery_uncertain" });
        expect(() => runtime.controls.retry(`run_${key}`), key).toThrow("cannot be safely retried");
        expect(runtime.controls.cancel(`run_${key}`).status, key).toBe("uncertain");
      }
      for (const { key } of BILLS) {
        const action = service.getAction(`act_${key}`);
        if (!action) continue;
        expect((await service.approveExternalAction(action.id, actionVersion(action))).executed, key).toBe(false);
        await expect(runtime.workflowMonitor.approve(`run_${key}`, {
          id: action.id, version: actionVersion(action),
        }), key).rejects.toMatchObject({ statusCode: 409 });
        expect((await service.approveAction(action.id)).executed, key).toBe(false);
      }
    } finally {
      await runtime.stop();
    }
    expect(send).not.toHaveBeenCalled();
    expect(readdirSync(join(dir, "private", "archive"))).toHaveLength(BILLS.length);
    healthy(database.sqlite);
  }, 30_000);

  it.each([
    ["sent", "executed", "succeeded", "owner_confirmed_sent"],
    ["not_sent", "withdrawn", "cancelled", "owner_confirmed_not_sent"],
  ])("can still be settled by the owner as %s, also across a restart", async (decision, outcome, status, result) => {
    const { database, sqlite } = legacy();
    bootstrapDatabase(sqlite);
    const app = Fastify();
    registerReconciliation(app, database, async () => {});
    try {
      for (const [index, key] of UNKNOWN.entries()) {
        const url = `/api/automations/runs/run_${key}/reconcile`;
        const proof = index % 2 ? { checkedWhatsApp: true } : { verified: true };
        const answer = await app.inject({ method: "POST", url, payload: { ...proof, decision } });
        expect([answer.statusCode, answer.json().result], key).toEqual([200, result]);
        expect((await app.inject({ method: "POST", url, payload: { ...proof, decision } })).statusCode, key).toBe(409);
      }
      // Bills whose outcome is known have nothing to settle
      const known = await app.inject({ method: "POST", url: "/api/automations/runs/run_rejected/reconcile", payload: { verified: true, decision } });
      expect(known.statusCode).toBe(409);
    } finally {
      await app.close();
    }
    const settled = dump(sqlite);
    for (const key of UNKNOWN) {
      expect(byId(settled.automation_bill_approvals, "action_id")[`act_${key}`].outcome).toBe(outcome);
      expect(byId(settled.automation_runs)[`run_${key}`]).toMatchObject({ status, result });
    }
    expect(settled.automation_reconciliations).toHaveLength(UNKNOWN.length);
    bootstrapDatabase(sqlite);
    expect(dump(sqlite)).toEqual(settled);
    healthy(sqlite);
  });
});
