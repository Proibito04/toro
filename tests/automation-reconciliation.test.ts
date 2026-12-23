import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getTableColumns } from "drizzle-orm";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BillApprovals } from "../src/automations/approvals.js";
import { createBillHandler, fixturePdf } from "../src/automations/billing/index.js";
import type { RunStatus } from "../src/automations/contracts.js";
import { registerReconciliation } from "../src/automations/reconciliation.js";
import { AutomationStore } from "../src/automations/store.js";
import { automationReconciliations, reconciliationSql } from "../src/db/automation-reconciliation.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import { runSummary } from "../src/tools/automations.js";

const KEY = "owner-key";
const owner = { "x-api-key": KEY };
const SENT = { checkedWhatsApp: true, decision: "sent" };
const NOT_SENT = { checkedWhatsApp: true, decision: "not_sent" };

let root: string;
const closing: (() => unknown)[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "toro-reconcile-"));
});
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
  rmSync(root, { recursive: true, force: true });
});

/** One Toro process on the test's database, with the real store, ledger and bill handler. The transport is a mock that fails. */
function boot() {
  const database = createDatabase(join(root, "toro.db"));
  database.sqlite.exec(reconciliationSql);
  const store = new AutomationStore(database);
  const service = new ApprovalService(database);
  const send = vi.fn(async (): Promise<unknown> => { throw new Error("socket closed"); });
  service.registerHandler("send_whatsapp_message", send);
  const bills = new BillApprovals(database, store, service, () => true);
  const handler = createBillHandler({
    database, approvals: bills, archiveRoot: join(root, "archive"), attachment: async () => fixturePdf(),
  });
  const app = Fastify();
  // The same contract as requireOwner in src/api/server.ts
  registerReconciliation(app, database, async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers["x-api-key"] !== KEY) return reply.code(401).send({ error: "Owner key required." });
  });
  closing.push(() => database.close(), () => app.close());

  const automation = () => {
    const [saved] = store.list();
    if (saved) return saved;
    const { id } = store.create({
      name: "Synthetic bill", handler: "bill", version: 1, mode: "live", trigger: { kind: "manual" },
      parameters: { account: "DEMO-001", provider: "fixture", recipient: "390000000001@s.whatsapp.net", shareBps: 5000 },
    }, null);
    return store.setState(id, 1, "resume");
  };
  /** What the worker does with a new run for the one synthetic bill. */
  const work = async (event: string) => {
    const { id } = store.admit(automation().id, 1, event);
    const claim = store.claim(store.due(1)[0]!, 60_000)!;
    store.finish(claim, await handler.execute({
      ...claim, signal: new AbortController().signal,
      guard: () => { if (!store.owns(claim)) throw new Error("Lost claim"); },
      checkpoint: (step) => store.checkpoint(claim, step),
    }));
    return id;
  };
  const approve = async () => {
    const [action] = service.listPendingActions();
    await service.approveBill(action!.id, actionVersion(action!));
    return action!.id;
  };
  /** The owner approved the bill and the transport failed midway. */
  const uncertain = async () => {
    const runId = await work("first");
    const actionId = await approve();
    expect(store.run(runId)).toMatchObject({ status: "uncertain", result: "delivery_uncertain" });
    send.mockClear();
    return { runId, actionId };
  };
  const post = (runId: string, payload: unknown = SENT, { headers = owner as Record<string, string>, query = "" } = {}) =>
    app.inject({
      method: "POST", url: `/api/automations/runs/${runId}/reconcile${query}`,
      headers: { "content-type": "application/json", ...headers },
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
  const all = (sql: string) => database.sqlite.prepare(sql).all() as Record<string, unknown>[];
  const audit = () => all("SELECT * FROM automation_reconciliations");
  const ledger = () => all("SELECT * FROM automation_bill_approvals ORDER BY rowid");
  /** Everything a decision could touch. */
  const state = () => ({
    audit: audit(), ledger: ledger(), runs: all("SELECT * FROM automation_runs"), ...untouched(),
  });
  /** Everything it must leave alone. */
  const untouched = () => ({
    actions: all("SELECT * FROM pending_actions"), dispatches: all("SELECT * FROM automation_dispatches"),
    attempts: all("SELECT * FROM automation_attempts"), invoices: all("SELECT * FROM automation_invoices"),
  });
  return { database, store, service, send, bills, app, automation, work, approve, uncertain, post, audit, ledger, state, untouched };
}

describe("the owner's decision", () => {
  it.each([
    [SENT, "executed", "succeeded", "owner_confirmed_sent"],
    [NOT_SENT, "withdrawn", "cancelled", "owner_confirmed_not_sent"],
  ])("records %o in the ledger, the run and the audit without any effect", async (decision, outcome, status, result) => {
    const t = boot();
    const { runId, actionId } = await t.uncertain();
    const [before] = t.ledger();
    const untouched = t.untouched();
    const changed = vi.fn();
    t.service.onChange(changed);

    const res = await t.post(runId, decision);

    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { decidedAt } = res.json();
    expect(res.json()).toEqual({ runId, status, result, decision: decision.decision, decidedAt });
    expect(new Date(decidedAt).toISOString()).toBe(decidedAt);
    expect(t.audit()).toEqual([{
      action_id: actionId, run_id: runId, observed_outcome: "uncertain", decision: decision.decision, decided_at: decidedAt,
    }]);
    expect(t.ledger()).toEqual([{ ...before, outcome }]);
    expect(t.store.run(runId)).toMatchObject({ status, result, updatedAt: decidedAt });
    // AI clients see codes only: this one is not hidden from them
    expect(runSummary(t.store.run(runId)).result).toBe(result);

    // Neither the next daemon tick nor a restart does anything with it
    t.bills.reconcile();
    const restarted = boot();
    restarted.store.recover();
    restarted.bills.reconcile();
    expect(t.untouched()).toEqual(untouched);
    expect(untouched.dispatches).toEqual([]);
    expect(t.audit()).toHaveLength(1);
    expect(changed).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(restarted.send).not.toHaveBeenCalled();
  });

  it("keeps a bill that was sent from being proposed again", async () => {
    const t = boot();
    const { runId } = await t.uncertain();
    await t.post(runId, SENT);
    const copy = await t.work("copy");
    expect(t.store.run(copy)).toMatchObject({ status: "succeeded", result: "duplicate_bill" });
    expect(t.service.listPendingActions()).toEqual([]);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("needs a new run and a new approval to send a bill that was not sent", async () => {
    const t = boot();
    const { runId, actionId } = await t.uncertain();
    const blocked = await t.work("before the check");
    expect(t.store.run(blocked)).toMatchObject({ status: "review", result: "earlier_delivery_uncertain" });

    await t.post(runId, NOT_SENT);
    expect(t.service.listPendingActions()).toEqual([]);
    expect(t.store.due(10)).toEqual([]);
    expect(() => t.store.retry(runId)).toThrow("cannot be retried");
    expect(t.store.run(blocked).status).toBe("review");
    const old = await t.service.approveBill(actionId, actionVersion(t.service.getAction(actionId)!));
    expect(old.executed).toBe(false);

    const next = await t.work("after the check");
    expect(t.store.run(next)).toMatchObject({ status: "waiting_for_approval" });
    expect(t.service.listPendingActions()).toMatchObject([{ status: "pending" }]);
    expect(t.send).not.toHaveBeenCalled();
    t.send.mockResolvedValueOnce({ sent: true });
    expect(await t.approve()).not.toBe(actionId);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.store.run(next)).toMatchObject({ status: "succeeded", result: "share_sent" });
    expect(t.ledger().map((row) => row.outcome)).toEqual(["withdrawn", "executed"]);
  });

  it("also settles an interrupted send whose action retention has deleted", async () => {
    const t = boot();
    const { runId, actionId } = await t.uncertain();
    t.database.sqlite.prepare("DELETE FROM pending_actions").run();
    expect((await t.post(runId, NOT_SENT)).statusCode).toBe(200);
    expect(t.audit()).toMatchObject([{ action_id: actionId, decision: "not_sent" }]);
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
    ["no decision", { checkedWhatsApp: true }],
    ["an unchecked chat", { ...SENT, checkedWhatsApp: false }],
    ["a check as text", { ...SENT, checkedWhatsApp: "true" }],
    ["a check as a number", { ...SENT, checkedWhatsApp: 1 }],
    ["another decision", { ...SENT, decision: "retry" }],
    ["another spelling", { ...SENT, decision: "SENT" }],
    ["a boolean decision", { ...SENT, decision: true }],
    ["a list of decisions", { ...SENT, decision: ["sent"] }],
    ["an extra field", { ...SENT, private_extra: "private-value" }],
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
    const form = await t.post(runId, "checkedWhatsApp=true&decision=sent", {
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
    "succeeded", "rejected", "expired"])("refuses a run that is %s, even with an uncertain bill", async (status) => {
    const t = boot();
    const { runId } = await t.uncertain();
    const lease = status === "running" ? "x" : null;
    t.database.sqlite.prepare("UPDATE automation_runs SET status = ?, claim_token = ?, lease_until = ? WHERE id = ?")
      .run(status, lease, lease, runId);
    const before = t.state();
    expect((await t.post(runId)).statusCode).toBe(409);
    expect(t.state()).toEqual(before);
  });

  it.each([null, "executed", "rejected", "expired", "failed", "withdrawn"])(
    "refuses an uncertain run whose bill is %s", async (outcome) => {
      const t = boot();
      const { runId } = await t.uncertain();
      t.database.sqlite.prepare("UPDATE automation_bill_approvals SET outcome = ?, settled_at = ?")
        .run(outcome, outcome && "2026-12-23T00:00:00.000Z");
      const before = t.state();
      expect((await t.post(runId, NOT_SENT)).statusCode).toBe(409);
      expect(t.state()).toEqual(before);
    });

  it("refuses an uncertain run that never had a bill, and does not borrow another run's", async () => {
    const t = boot();
    await t.uncertain();
    const { id } = t.store.admit(t.automation().id, 1, "timed out");
    t.store.finish(t.store.claim(t.store.due(1)[0]!, 60_000)!, { status: "uncertain", result: "timeout_unsettled" });
    const before = t.state();
    const res = await t.post(id);
    expect([res.statusCode, res.json().error]).toEqual([409, "This run has no WhatsApp bill with an uncertain delivery."]);
    expect(t.state()).toEqual(before);
  });

  it("rolls everything back when the last write fails, and hides why", async () => {
    const t = boot();
    const { runId } = await t.uncertain();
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
  it.each([[SENT, NOT_SENT], [NOT_SENT, SENT], [SENT, SENT], [NOT_SENT, NOT_SENT]])(
    "after %o refuses a later %o", async (first, second) => {
      const t = boot();
      const { runId } = await t.uncertain();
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

  it("lets exactly one of several racing processes decide", async () => {
    const t = boot();
    const { runId, actionId } = await t.uncertain();
    const script = `
      import Fastify from "fastify";
      import { createDatabase } from "./src/db/client.ts";
      import { registerReconciliation } from "./src/automations/reconciliation.ts";
      const [file, runId, decision] = process.argv.slice(1);
      const database = createDatabase(file);
      const app = Fastify();
      registerReconciliation(app, database, async () => {});
      await app.ready();
      const res = await app.inject({
        method: "POST", url: "/api/automations/runs/" + runId + "/reconcile", payload: { checkedWhatsApp: true, decision },
      });
      console.log(JSON.stringify([res.statusCode, decision]));
      await app.close();
      database.close();`;
    const results = await Promise.all(["sent", "not_sent", "sent", "not_sent"].map(async (decision) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--import", "tsx", "--input-type=module", "-e", script, join(root, "toro.db"), runId, decision,
      ], { timeout: 20_000, env: { PATH: process.env.PATH } });
      return JSON.parse(stdout) as [number, string];
    }));
    const winners = results.filter(([statusCode]) => statusCode === 200);
    expect(results.map(([statusCode]) => statusCode).sort()).toEqual([200, 409, 409, 409]);
    const decision = winners[0]![1];
    expect(t.audit()).toMatchObject([{ action_id: actionId, decision }]);
    expect(t.ledger()).toMatchObject([{ outcome: decision === "sent" ? "executed" : "withdrawn" }]);
    expect(t.store.run(runId).status).toBe(decision === "sent" ? "succeeded" : "cancelled");
  }, 30_000);
});

describe("the audit", () => {
  it("survives a restart and repeated migrations, and nobody can change or delete it", async () => {
    const t = boot();
    const { runId } = await t.uncertain();
    await t.post(runId, NOT_SENT);
    const saved = t.audit();

    const restarted = boot();
    restarted.database.sqlite.exec(reconciliationSql);
    expect(restarted.audit()).toEqual(saved);
    const { sqlite } = restarted.database;
    expect(() => sqlite.exec("UPDATE automation_reconciliations SET decision = 'sent'")).toThrow("immutable");
    expect(() => sqlite.exec("DELETE FROM automation_reconciliations")).toThrow("immutable");
    expect(() => sqlite.exec("DELETE FROM automation_bill_approvals")).toThrow("FOREIGN KEY");
    expect(restarted.audit()).toEqual(saved);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it("has the same columns in SQL and in Drizzle", () => {
    const { database } = boot();
    const sql = database.sqlite.pragma("table_info(automation_reconciliations)") as { name: string; notnull: number; pk: number }[];
    expect(Object.values(getTableColumns(automationReconciliations)).map(({ name, notNull, primary }) => [name, notNull, primary]))
      .toEqual(sql.map(({ name, notnull, pk }) => [name, notnull === 1 || pk === 1, pk === 1]));
  });
});
