import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from "fastify";
import { z } from "zod";
import { automationBillApprovals } from "../db/automation-approvals.js";
import { automationReconciliations, type ReconciliationRow } from "../db/automation-reconciliation.js";
import { automationRuns } from "../db/automation-store.js";
import type { ToroDatabase } from "../db/client.js";
import { AutomationError, automationError, automationId } from "../tools/automations.js";
import { nowIso } from "../utils/ids.js";

type Decision = ReconciliationRow["decision"];

const body = z.union([
  z.object({
    /** The owner verified the external target directly: Toro has no evidence of its own. */
    verified: z.literal(true),
    decision: z.enum(["sent", "not_sent"]),
  }).strict(),
  /** Backwards-compatible payload for settling historical uncertain bill deliveries. */
  z.object({
    checkedWhatsApp: z.literal(true),
    decision: z.enum(["sent", "not_sent"]),
  }).strict(),
]);
const noQuery = z.object({}).strict();

/** A cancelled run cannot be retried, so an unsent action needs a new run and a new approval. */
const RESOLUTIONS = {
  sent: { outcome: "executed", status: "succeeded", result: "owner_confirmed_sent" },
  not_sent: { outcome: "withdrawn", status: "cancelled", result: "owner_confirmed_not_sent" },
} as const;

/** Records the decision once. IMMEDIATE, so a second decision waits and then finds nothing uncertain. */
function reconcile({ db, sqlite }: ToroDatabase, runId: string, decision: Decision) {
  return sqlite.transaction(() => {
    const run = db.select({ status: automationRuns.status }).from(automationRuns).where(eq(automationRuns.id, runId)).get();
    if (!run) throw new AutomationError(404, "Run not found.");
    if (run.status !== "uncertain") throw new AutomationError(409, "This run is not uncertain, or it was already reconciled.");

    const { outcome, status, result } = RESOLUTIONS[decision];
    const decidedAt = nowIso();
    const hasWorkflows = sqlite.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_workflow_reconciliations'",
    ).get();
    const step = hasWorkflows && sqlite.prepare(
      "SELECT step_id FROM automation_run_steps WHERE run_id=? AND status='uncertain' LIMIT 1",
    ).pluck().get(runId);
    const finish = () => {
      if (typeof step === "string") {
        sqlite.prepare(`UPDATE automation_run_steps SET status=?, error_code=NULL, error_message=NULL
          WHERE run_id=? AND step_id=? AND status='uncertain'`).run(status, runId, step);
        // A manual observation is not a provider receipt. It cannot supply an
        // output to later steps or grant permission for more external work.
        sqlite.prepare(`UPDATE automation_run_steps SET status='skipped', finished_at=?, error_code='owner_reconciled'
          WHERE run_id=? AND status='pending'`).run(decidedAt, runId);
      }
      db.update(automationRuns).set({ status, result, updatedAt: decidedAt }).where(eq(automationRuns.id, runId)).run();
      return { runId, status, result, decision, decidedAt };
    };

    const hasDeliveries =
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'automation_deliveries'").get() !== undefined;
    if (hasDeliveries) {
      const delivery = sqlite
        .prepare("SELECT id FROM automation_deliveries WHERE run_id = ? AND state = 'uncertain' LIMIT 1")
        .get(runId) as { id: string } | undefined;
      if (delivery) {
        sqlite
          .prepare(
            `INSERT INTO automation_delivery_reconciliations
              (delivery_id, run_id, observed_state, decision, decided_at)
             VALUES (?, ?, 'uncertain', ?, ?)`,
          )
          .run(delivery.id, runId, decision, decidedAt);
        sqlite.prepare("UPDATE automation_deliveries SET state = ? WHERE id = ?").run(outcome, delivery.id);
        return finish();
      }
    }

    if (typeof step === "string") {
      sqlite.prepare(`INSERT INTO automation_workflow_reconciliations (run_id, step_id, decision, decided_at)
        VALUES (?, ?, ?, ?)`).run(runId, step, decision, decidedAt);
      return finish();
    }

    const hasLegacyBills =
      sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'automation_bill_approvals'").get() !== undefined;
    const legacy = hasLegacyBills
      ? db
          .select({ actionId: automationBillApprovals.actionId })
          .from(automationBillApprovals)
          .where(and(eq(automationBillApprovals.runId, runId), eq(automationBillApprovals.outcome, "uncertain")))
          .get()
      : undefined;
    if (!legacy) throw new AutomationError(409, "This run has no uncertain delivery to reconcile.");

    db.insert(automationReconciliations)
      .values({ actionId: legacy.actionId, runId, observedOutcome: "uncertain", decision, decidedAt })
      .run();
    // settledAt stays: it is when the delivery became uncertain
    db.update(automationBillApprovals).set({ outcome }).where(eq(automationBillApprovals.actionId, legacy.actionId)).run();
    return finish();
  }).immediate();
}

/**
 * POST /api/automations/runs/:runId/reconcile   { verified: true, decision: "sent" | "not_sent" }
 *
 * Also accepts legacy { checkedWhatsApp: true, decision: "sent" | "not_sent" } for historical records.
 * The owner settles an uncertain external delivery. It only records the answer: nothing is sent or retried.
 */
export function registerReconciliation(
  app: FastifyInstance,
  database: ToroDatabase,
  requireOwner: onRequestAsyncHookHandler,
): void {
  app.post<{ Params: { runId: string } }>("/api/automations/runs/:runId/reconcile", {
    // Per route, so an encoded path cannot get around it
    onRequest: [requireOwner],
    errorHandler: (err: unknown, _req: FastifyRequest, reply: FastifyReply) => {
      const { statusCode } = automationError(err);
      // Parser and SQLite messages can quote the request or stored data
      const error =
        err instanceof AutomationError
          ? err.message
          : statusCode < 500
            ? 'Send only { "verified": true, "decision": "sent" | "not_sent" } as JSON, without a query.'
            : "Automation service failed.";
      void reply.code(statusCode).header("Cache-Control", "no-store").send({ error });
    },
  }, async (req, reply) => {
    noQuery.parse(req.query);
    const { decision } = body.parse(req.body);
    const runId = automationId.safeParse(req.params.runId);
    if (!runId.success) throw new AutomationError(404, "Run not found.");
    const reconciled = reconcile(database, runId.data, decision);
    reply.header("Cache-Control", "no-store");
    return reconciled;
  });
}
