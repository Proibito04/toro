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

const body = z.object({
  /** The owner looked at the chat: Toro has no evidence of its own. */
  checkedWhatsApp: z.literal(true),
  decision: z.enum(["sent", "not_sent"]),
}).strict();
const noQuery = z.object({}).strict();

/** A cancelled run cannot be retried, so an unsent bill needs a new run and a new approval. */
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
    // A run has at most one: see automation_bill_approvals_run_idx
    const bill = db.select({ actionId: automationBillApprovals.actionId }).from(automationBillApprovals)
      .where(and(eq(automationBillApprovals.runId, runId), eq(automationBillApprovals.outcome, "uncertain"))).get();
    if (!bill) throw new AutomationError(409, "This run has no WhatsApp bill with an uncertain delivery.");

    const { outcome, status, result } = RESOLUTIONS[decision];
    const decidedAt = nowIso();
    db.insert(automationReconciliations)
      .values({ actionId: bill.actionId, runId, observedOutcome: "uncertain", decision, decidedAt }).run();
    // settledAt stays: it is when the delivery became uncertain
    db.update(automationBillApprovals).set({ outcome }).where(eq(automationBillApprovals.actionId, bill.actionId)).run();
    db.update(automationRuns).set({ status, result, updatedAt: decidedAt }).where(eq(automationRuns.id, runId)).run();
    return { runId, status, result, decision, decidedAt };
  }).immediate();
}

/**
 * POST /api/automations/runs/:runId/reconcile   { checkedWhatsApp: true, decision: "sent" | "not_sent" }
 *
 * The owner settles a bill that WhatsApp may or may not have delivered. It only records the answer:
 * nothing is sent, retried or proposed.
 */
export function registerReconciliation(
  app: FastifyInstance,
  database: ToroDatabase,
  requireOwner: onRequestAsyncHookHandler
): void {
  app.post<{ Params: { runId: string } }>("/api/automations/runs/:runId/reconcile", {
    // Per route, so an encoded path cannot get around it
    onRequest: [requireOwner],
    errorHandler: (err: unknown, _req: FastifyRequest, reply: FastifyReply) => {
      const { statusCode } = automationError(err);
      // Parser and SQLite messages can quote the request or stored data
      const error = err instanceof AutomationError ? err.message
        : statusCode < 500 ? 'Send only { "checkedWhatsApp": true, "decision": "sent" | "not_sent" } as JSON, without a query.'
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
