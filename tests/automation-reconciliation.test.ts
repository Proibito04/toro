import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getTableColumns } from "drizzle-orm";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Outcome, RunStatus } from "../src/automations/contracts.js";
import { registerReconciliation } from "../src/automations/reconciliation.js";
import { insertDelivery, sharedDedupSql, transitionDeliveryState } from "../src/automations/shared/dedup.js";
import { automationReconciliations, reconciliationSql } from "../src/db/automation-reconciliation.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion } from "../src/services/approval.service.js";
import { runSummary } from "../src/tools/automations.js";
import { messageRuns } from "./automation-approvals-fixture.js";

const KEY = "owner-key";
const owner = { "x-api-key": KEY };
const SENT = { verified: true, decision: "sent" };
const NOT_SENT = { verified: true, decision: "not_sent" };
/** What clients sent while bills on WhatsApp were the only deliveries. Still accepted. */
const OLD_SENT = { checkedWhatsApp: true, decision: "sent" };
const OLD_NOT_SENT = { checkedWhatsApp: true, decision: "not_sent" };

/** Where each kind of delivery keeps its state and the owner's answer. Bills are history: nothing adds them any more. */
const LEDGERS = {
  delivery: { table: "automation_deliveries", state: "state", audit: "automation_delivery_reconciliations", subject: "delivery_id", observed: "observed_state" },
  bill: { table: "automation_bill_approvals", state: "outcome", audit: "automation_reconciliations", subject: "action_id", observed: "observed_outcome" },
} as const;
type Kind = keyof typeof LEDGERS;
const KINDS = Object.keys(LEDGERS) as Kind[];
const SEEDED = "2026-12-01T09:00:00.000Z";

let root: string;
const closing: (() => unknown)[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "toro-reconcile-"));
});
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
  rmSync(root, { recursive: true, force: true });
});

/** One Toro process on the test's database, with the real store and ledger. The transport is a mock that fails. */
function boot() {
  const database = createDatabase(join(root, "toro.db"));
  const { store, service, send, coordinator, recovery, config, work } = messageRuns(database);
  send.mockRejectedValue(new Error("socket closed"));
  const app = Fastify();
  // The same contract as requireOwner in src/api/server.ts
  registerReconciliation(app, database, async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers["x-api-key"] !== KEY) return reply.code(401).send({ error: "Owner key required." });
  });
  closing.push(() => database.close(), () => coordinator.dispose(), () => app.close());

  const settle = (event: string, outcome: Outcome) => {
    const { id } = store.admit(config.id, config.revision, event);
    const claim = store.claim(store.due(1)[0]!, 60_000)!;
    store.finish(claim, outcome);
    return id;
  };
  // No workflow step can serve as an alternative basis for settling a historical delivery.
  const legacyDelivery = () => {
    const runId = settle("legacy", { status: "uncertain", result: "delivery_uncertain" });
    const row = insertDelivery(database.sqlite, {
      namespace: "reminder", businessKey: "2026/0042", runId, automationId: config.id,
      revision: config.revision, actionId: null, actionVersion: null, payloadHash: "hash",
    });
    transitionDeliveryState(database.sqlite, row.id, "uncertain");
    return runId;
  };
  const approve = async () => {
    const [action] = service.listPendingActions();
    await service.approveExternalAction(action!.id, actionVersion(action!));
    return action!.id;
  };
  /** The owner approved the action and the transport failed midway. */
  const uncertain = async (kind: Kind = "delivery") => {
    if (kind === "bill") return uncertainBill();
    const { id: runId } = await work("first");
    const actionId = await approve();
    expect(store.run(runId)).toMatchObject({ status: "uncertain", result: "delivery_uncertain" });
    expect(send).toHaveBeenCalledOnce();
    send.mockClear();
    const subject = database.sqlite.prepare("SELECT id FROM automation_deliveries").pluck().get() as string;
    return { runId, actionId, subject };
  };
  /** The same, as the version that sent bills left it. */
  const uncertainBill = () => {
    const runId = settle("bill", { status: "uncertain", result: "delivery_uncertain" });
    const actionId = "act_bill";
    database.sqlite.prepare(`INSERT INTO pending_actions
      (id, action_type, payload_json, preview_text, status, requested_by, expires_at, resolved_at, result_json, created_at)
      VALUES (?, 'send_whatsapp_message', '{"jid":"390000000001@s.whatsapp.net","text":"41.70"}', '41.70', 'failed', 'automation',
        '2099-01-01T00:00:00.000Z', ?, '{"error":"socket closed","uncertain":true}', ?)`).run(actionId, SEEDED, SEEDED);
    database.sqlite.prepare(`INSERT INTO automation_bill_approvals
      (action_id, invoice_id, run_id, automation_id, revision, version, payload_hash, outcome, created_at, settled_at)
      VALUES (?, 'inv_1', ?, ?, 2, ?, 'hash', 'uncertain', ?, ?)`)
      .run(actionId, runId, config.id, actionVersion(service.getAction(actionId)!), SEEDED, SEEDED);
    return { runId, actionId, subject: actionId };
  };
  const post = (runId: string, payload: unknown = SENT, { headers = owner as Record<string, string>, query = "" } = {}) =>
    app.inject({
      method: "POST", url: `/api/automations/runs/${runId}/reconcile${query}`,
      headers: { "content-type": "application/json", ...headers },
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
  const all = (sql: string) => database.sqlite.prepare(sql).all() as Record<string, unknown>[];
  const audit = (kind: Kind = "delivery") => all(`SELECT * FROM ${LEDGERS[kind].audit}`);
  const ledger = (kind: Kind = "delivery") => all(`SELECT * FROM ${LEDGERS[kind].table} ORDER BY rowid`);
  /** Everything a decision could touch. */
  const state = () => ({
    records: KINDS.map((kind) => [audit(kind), ledger(kind)]), runs: all("SELECT * FROM automation_runs"), ...untouched(),
  });
  /** Everything it must leave alone. */
  const untouched = () => ({
    actions: all("SELECT * FROM pending_actions"), dispatches: all("SELECT * FROM automation_dispatches"),
    attempts: all("SELECT * FROM automation_attempts"),
  });
  return { database, store, service, send, coordinator, recovery, app, legacyDelivery, settle, work, approve, uncertain, post, audit, ledger, state, untouched };
}

describe.each(KINDS)("the owner's decision about a %s", (kind) => {
  const { state: column, subject: key, observed } = LEDGERS[kind];
  const other = KINDS.find((name) => name !== kind)!;

  it.each([
    [SENT, "executed", "succeeded", "owner_confirmed_sent"],
    [NOT_SENT, "withdrawn", "cancelled", "owner_confirmed_not_sent"],
    [OLD_SENT, "executed", "succeeded", "owner_confirmed_sent"],
    [OLD_NOT_SENT, "withdrawn", "cancelled", "owner_confirmed_not_sent"],
  ])("records %o in the ledger, the run and the audit without any effect", async (payload, outcome, status, result) => {
    const t = boot();
    const { runId, actionId, subject } = await t.uncertain(kind);
    const [before] = t.ledger(kind);
    const untouched = t.untouched();
    const changed = vi.fn();
    t.service.onChange(changed);

    const res = await t.post(runId, payload);

    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { decidedAt } = res.json();
    const { decision } = payload;
    expect(res.json()).toEqual({ runId, status, result, decision, decidedAt });
    expect(new Date(decidedAt).toISOString()).toBe(decidedAt);
    expect(t.audit(kind)).toEqual([{ [key]: subject, run_id: runId, [observed]: "uncertain", decision, decided_at: decidedAt }]);
    // Everything else stays, also when the delivery became uncertain
    expect(t.ledger(kind)).toEqual([{ ...before, [column]: outcome }]);
    expect([t.audit(other), t.ledger(other)]).toEqual([[], []]);
    expect(t.store.run(runId)).toMatchObject({ status, result, updatedAt: decidedAt });
    if (kind === "delivery") expect(t.recovery.getStep(runId, "send")?.status).toBe(status);
    // AI clients see codes only: this one is not hidden from them
    expect(runSummary(t.store.run(runId)).result).toBe(result);

    // Neither the next daemon tick, a restart nor another confirmation does anything with it
    t.coordinator.reconcile();
    const restarted = boot();
    restarted.store.recover();
    restarted.coordinator.reconcile();
    const version = actionVersion(t.service.getAction(actionId)!);
    expect((await restarted.service.approveExternalAction(actionId, version)).executed).toBe(false);
    expect(t.untouched()).toEqual(untouched);
    expect(untouched.dispatches).toEqual([]);
    expect(t.audit(kind)).toHaveLength(1);
    expect(t.store.run(runId)).toMatchObject({ status, result });
    expect(changed).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(restarted.send).not.toHaveBeenCalled();
  });

  it("also settles an interrupted send whose action retention has deleted", async () => {
    const t = boot();
    const { runId, subject } = await t.uncertain(kind);
    t.database.sqlite.prepare("DELETE FROM pending_actions").run();
    expect((await t.post(runId, NOT_SENT)).statusCode).toBe(200);
    expect(t.audit(kind)).toMatchObject([{ [key]: subject, decision: "not_sent" }]);
  });

  it("settles only the run it names", async () => {
    const t = boot();
    const { runId } = await t.uncertain(kind);
    const { runId: untouched } = await t.uncertain(other);
    expect((await t.post(runId, SENT)).statusCode).toBe(200);
    expect(t.audit(other)).toEqual([]);
    expect(t.ledger(other)).toMatchObject([{ [LEDGERS[other].state]: "uncertain" }]);
    expect(t.store.run(untouched).status).toBe("uncertain");
    expect((await t.post(untouched, NOT_SENT)).statusCode).toBe(200);
    expect(t.store.run(runId).status).toBe("succeeded");
  });
});

it.each([[SENT, "executed"], [NOT_SENT, "withdrawn"]] as const)(
  "settles a historical non-workflow delivery with %o and never resends it", async (payload, outcome) => {
    const t = boot();
    const runId = t.legacyDelivery();
    const [before] = t.ledger();
    expect((await t.post(runId, payload)).statusCode).toBe(200);
    expect(t.ledger()).toEqual([{ ...before, state: outcome }]);
    expect(t.audit()).toEqual([expect.objectContaining({ delivery_id: before.id, decision: payload.decision })]);
    expect((await boot().post(runId, payload)).statusCode).toBe(409);
    expect(t.store.due(10)).toEqual([]);
    expect(t.send).not.toHaveBeenCalled();
  },
);

describe("the same message after the decision", () => {
  it("is not proposed again when it was sent", async () => {
    const t = boot();
    const { runId } = await t.uncertain();
    await t.post(runId, SENT);
    const copy = await t.work("copy");
    expect(copy).toMatchObject({ status: "succeeded", result: "workflow_succeeded" });
    expect(JSON.parse(t.recovery.getStep(copy.id, "send")!.previewJson!)).toMatchObject({ deduplicated: true });
    expect(await t.work("changed", "The meeting moved to 11:00.")).toMatchObject({ status: "review", result: "action_already_executed" });
    expect(t.service.listPendingActions()).toEqual([]);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("needs a new run and a new approval when it was not sent", async () => {
    const t = boot();
    const { runId, actionId } = await t.uncertain();
    const { id: blocked } = await t.work("before the check");
    expect(t.store.run(blocked)).toMatchObject({ status: "review", result: "earlier_delivery_uncertain" });

    await t.post(runId, NOT_SENT);
    expect(t.service.listPendingActions()).toEqual([]);
    expect(t.store.due(10)).toEqual([]);
    expect(() => t.store.retry(runId)).toThrow("cannot be retried");
    expect(t.store.run(blocked).status).toBe("review");
    expect((await t.service.approveExternalAction(actionId, actionVersion(t.service.getAction(actionId)!))).executed).toBe(false);

    const { id: next } = await t.work("after the check");
    expect(t.store.run(next)).toMatchObject({ status: "waiting_for_approval" });
    expect(t.service.listPendingActions()).toMatchObject([{ status: "pending" }]);
    expect(t.send).not.toHaveBeenCalled();
    t.send.mockResolvedValueOnce({ sent: true });
    expect(await t.approve()).not.toBe(actionId);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.store.run(next)).toMatchObject({ status: "succeeded", result: "workflow_succeeded" });
    expect(t.ledger().map((row) => row.state)).toEqual(["withdrawn", "executed"]);
  });
});

describe("refusals change nothing", () => {
  it("asks for the owner's key in a header before anything else", async () => {
    const t = boot();
    const { runId } = await t.uncertain();
    const before = t.state();
    for (const [payload, options] of [
      [SENT, { headers: {} }],
      [SENT, { headers: { "x-api-key": "wrong" } }],
      [SENT, { headers: {}, query: `?api_key=${KEY}` }],
      ["{not json", { headers: {} }],
    ] as const) {
      expect((await t.post(runId, payload, options)).statusCode).toBe(401);
    }
    expect((await t.post("run_missing", SENT, { headers: {} })).statusCode).toBe(401);
    const encoded = await t.app.inject({
      method: "POST", url: `/api/%61utomations/runs/${runId}/reconcil%65`, payload: SENT,
    });
    expect(encoded.statusCode).toBe(401);
    expect(t.state()).toEqual(before);
  });

  it.each<[string, unknown]>([
    ["nothing", ""],
    ["null", null],
    ["a list", [SENT]],
    ["no check", { decision: "sent" }],
    ["no decision", { verified: true }],
    ["no decision in the old form", { checkedWhatsApp: true }],
    ["an unverified target", { ...SENT, verified: false }],
    ["a check as text", { ...SENT, verified: "true" }],
    ["a check as a number", { ...SENT, verified: 1 }],
    ["an unchecked chat in the old form", { ...OLD_SENT, checkedWhatsApp: false }],
    ["both forms at once", { ...SENT, checkedWhatsApp: true }],
    ["one form that contradicts the other", { ...SENT, checkedWhatsApp: false }],
    ["another decision", { ...SENT, decision: "retry" }],
    ["another spelling", { ...SENT, decision: "SENT" }],
    ["a boolean decision", { ...SENT, decision: true }],
    ["a list of decisions", { ...SENT, decision: ["sent"] }],
    ["an extra field", { ...SENT, private_extra: "private-value" }],
    ["an extra field in the old form", { ...OLD_SENT, private_extra: "private-value" }],
    ["broken JSON", '{"private_extra":"private-value"'],
  ])("rejects %s without echoing it", async (_name, payload) => {
    const t = boot();
    const { runId } = await t.uncertain();
    const before = t.state();
    const res = await t.post(runId, payload);
    expect(res.statusCode).toBe(400);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ error: expect.stringMatching(/^Send only/) });
    expect(res.body).not.toContain("private");
    expect(t.state()).toEqual(before);
  });

  it("rejects a form, plain text and any query", async () => {
    const t = boot();
    const { runId } = await t.uncertain();
    const before = t.state();
    const form = await t.post(runId, "verified=true&decision=sent", {
      headers: { ...owner, "content-type": "application/x-www-form-urlencoded" },
    });
    expect(form.statusCode).toBe(415);
    const text = await t.post(runId, SENT, { headers: { ...owner, "content-type": "text/plain" } });
    expect(text.statusCode).toBe(400);
    for (const query of ["?decision=sent", "?force", `?api_key=${KEY}`]) {
      expect((await t.post(runId, SENT, { query })).statusCode).toBe(400);
    }
    expect(t.state()).toEqual(before);
  });

  it("finds no run for an unknown, reserved or malformed ID", async () => {
    const t = boot();
    await t.uncertain();
    const before = t.state();
    for (const id of ["run_missing", "runs", "run%20x", "%27%20OR%201%3D1"]) {
      const res = await t.post(id);
      expect([res.statusCode, res.json()]).toEqual([404, { error: "Run not found." }]);
    }
    expect(t.state()).toEqual(before);
  });

  it.each<RunStatus>(["queued", "running", "waiting_for_login", "waiting_for_approval", "review", "failed", "cancelled",
    "succeeded", "rejected", "expired"])("refuses a run that is %s, even with an uncertain delivery", async (status) => {
    const t = boot();
    const { runId } = await t.uncertain();
    const { runId: billRun } = await t.uncertain("bill");
    const lease = status === "running" ? "x" : null;
    t.database.sqlite.prepare("UPDATE automation_runs SET status = ?, claim_token = ?, lease_until = ?")
      .run(status, lease, lease);
    const before = t.state();
    expect((await t.post(runId)).statusCode).toBe(409);
    expect((await t.post(billRun)).statusCode).toBe(409);
    expect(t.state()).toEqual(before);
  });

  it.each<[Kind, string | null]>([
    ...["proposed", "sending", "executed", "rejected", "expired", "failed", "withdrawn"].map((state): [Kind, string] => ["delivery", state]),
    ...[null, "executed", "rejected", "expired", "failed", "withdrawn"].map((state): [Kind, string | null] => ["bill", state]),
  ])("refuses an uncertain run whose %s is %s", async (kind, outcome) => {
    const t = boot();
    const runId = kind === "delivery" ? t.legacyDelivery() : (await t.uncertain(kind)).runId;
    const open = outcome === null || outcome === "proposed" || outcome === "sending";
    t.database.sqlite.prepare(`UPDATE ${LEDGERS[kind].table} SET ${LEDGERS[kind].state} = ?, settled_at = ?`)
      .run(outcome, open ? null : "2026-12-23T00:00:00.000Z");
    const before = t.state();
    expect((await t.post(runId, NOT_SENT)).statusCode).toBe(409);
    expect(t.state()).toEqual(before);
  });

  it("refuses an uncertain run that never had a delivery, and does not borrow another run's", async () => {
    const t = boot();
    await t.uncertain();
    await t.uncertain("bill");
    const id = t.settle("timed out", { status: "uncertain", result: "timeout_unsettled" });
    const before = t.state();
    const res = await t.post(id);
    expect([res.statusCode, res.json().error]).toEqual([409, "This run has no uncertain delivery to reconcile."]);
    expect(t.state()).toEqual(before);
  });

  it.each(KINDS)("rolls everything back when the last write about a %s fails, and hides why", async (kind) => {
    const t = boot();
    const { runId } = await t.uncertain(kind);
    t.database.sqlite.exec(`CREATE TRIGGER broken BEFORE UPDATE ON automation_runs BEGIN
      SELECT RAISE(ABORT, 'private detail'); END`);
    const before = t.state();
    const res = await t.post(runId);
    expect([res.statusCode, res.json()]).toEqual([500, { error: "Automation service failed." }]);
    expect(t.state()).toEqual(before);
    t.database.sqlite.exec("DROP TRIGGER broken");
    expect((await t.post(runId)).statusCode).toBe(200);
  });
});

describe("one decision only", () => {
  it.each(KINDS.flatMap((kind) => [[SENT, NOT_SENT], [NOT_SENT, SENT], [SENT, SENT], [NOT_SENT, NOT_SENT], [OLD_SENT, NOT_SENT], [SENT, OLD_NOT_SENT]]
    .map(([first, second]) => [kind, first, second] as const)))(
    "about a %s: after %o refuses a later %o", async (kind, first, second) => {
      const t = boot();
      const { runId } = await t.uncertain(kind);
      expect((await t.post(runId, first)).statusCode).toBe(200);
      const decided = t.state();
      expect((await t.post(runId, second)).statusCode).toBe(409);
      // Also from a process that started before the decision
      expect((await boot().post(runId, second)).statusCode).toBe(409);
      expect(t.state()).toEqual(decided);
    });

  it("refuses to decide while another process writes, then sees what that one decided", async () => {
    const t = boot();
    const { runId } = await t.uncertain();
    const late = boot();
    late.database.sqlite.pragma("busy_timeout = 50");
    const { sqlite } = t.database;
    sqlite.exec("BEGIN IMMEDIATE");
    const locked = await late.post(runId, NOT_SENT);
    expect([locked.statusCode, locked.json()]).toEqual([500, { error: "Automation service failed." }]);
    sqlite.exec("COMMIT");
    expect((await t.post(runId, SENT)).statusCode).toBe(200);
    expect((await late.post(runId, NOT_SENT)).statusCode).toBe(409);
    expect(late.audit()).toMatchObject([{ decision: "sent" }]);
  });

  it.each(KINDS)("lets exactly one of several racing processes decide about a %s", async (kind) => {
    const t = boot();
    const { runId, subject } = await t.uncertain(kind);
    const script = `
      import Fastify from "fastify";
      import { createDatabase } from "./src/db/client.ts";
      import { registerReconciliation } from "./src/automations/reconciliation.ts";
      const [file, runId, proof, decision] = process.argv.slice(1);
      const database = createDatabase(file);
      const app = Fastify();
      registerReconciliation(app, database, async () => {});
      await app.ready();
      const res = await app.inject({
        method: "POST", url: "/api/automations/runs/" + runId + "/reconcile", payload: { [proof]: true, decision },
      });
      console.log(JSON.stringify([res.statusCode, decision]));
      await app.close();
      database.close();`;
    const results = await Promise.all([SENT, NOT_SENT, OLD_SENT, OLD_NOT_SENT].map(async (payload) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--import", "tsx", "--input-type=module", "-e", script, join(root, "toro.db"), runId, ...Object.keys(payload).slice(0, 1), payload.decision,
      ], { timeout: 20_000, env: { PATH: process.env.PATH } });
      return JSON.parse(stdout) as [number, string];
    }));
    const winners = results.filter(([statusCode]) => statusCode === 200);
    expect(results.map(([statusCode]) => statusCode).sort()).toEqual([200, 409, 409, 409]);
    const decision = winners[0]![1];
    expect(t.audit(kind)).toMatchObject([{ [LEDGERS[kind].subject]: subject, decision }]);
    expect(t.ledger(kind)).toMatchObject([{ [LEDGERS[kind].state]: decision === "sent" ? "executed" : "withdrawn" }]);
    expect(t.store.run(runId).status).toBe(decision === "sent" ? "succeeded" : "cancelled");
  }, 30_000);
});

describe("the audit", () => {
  it.each(KINDS)("of a %s survives a restart and repeated migrations, and nobody can change or delete it", async (kind) => {
    const t = boot();
    const { runId } = await t.uncertain(kind);
    await t.post(runId, NOT_SENT);
    const saved = t.audit(kind);

    const restarted = boot();
    restarted.database.sqlite.exec(reconciliationSql + sharedDedupSql);
    expect(restarted.audit(kind)).toEqual(saved);
    const { sqlite } = restarted.database;
    const { audit, table } = LEDGERS[kind];
    expect(() => sqlite.exec(`UPDATE ${audit} SET decision = 'sent'`)).toThrow("immutable");
    expect(() => sqlite.exec(`DELETE FROM ${audit}`)).toThrow("immutable");
    expect(() => sqlite.exec(`DELETE FROM ${table}`)).toThrow("FOREIGN KEY");
    expect(restarted.audit(kind)).toEqual(saved);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it("has the same columns in SQL and in Drizzle", () => {
    const { database } = boot();
    const sql = database.sqlite.pragma("table_info(automation_reconciliations)") as { name: string; notnull: number; pk: number }[];
    expect(Object.values(getTableColumns(automationReconciliations)).map(({ name, notNull, primary }) => [name, notNull, primary]))
      .toEqual(sql.map(({ name, notnull, pk }) => [name, notnull === 1 || pk === 1, pk === 1]));
  });
});
