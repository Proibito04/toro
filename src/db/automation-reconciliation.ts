import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { automationBillApprovals } from "./automation-approvals.js";
import { automationRuns } from "./automation-store.js";

/**
 * What the owner found in WhatsApp about a bill that Toro may have sent. The ledger and the run take the
 * answer over, so this row is what still shows that the outcome was once unknown and who settled it.
 * All statements are repeatable. Run them after storeSql and approvalSql.
 */
export const reconciliationSql = `
CREATE TABLE IF NOT EXISTS automation_reconciliations (
  action_id TEXT PRIMARY KEY REFERENCES automation_bill_approvals(action_id),
  run_id TEXT NOT NULL UNIQUE REFERENCES automation_runs(id),
  observed_outcome TEXT NOT NULL CHECK(observed_outcome = 'uncertain'),
  decision TEXT NOT NULL CHECK(decision IN ('sent', 'not_sent')),
  decided_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS automation_reconciliations_no_update BEFORE UPDATE ON automation_reconciliations BEGIN
  SELECT RAISE(ABORT, 'automation reconciliations are immutable');
END;
CREATE TRIGGER IF NOT EXISTS automation_reconciliations_no_delete BEFORE DELETE ON automation_reconciliations BEGIN
  SELECT RAISE(ABORT, 'automation reconciliations are immutable');
END;
`;

export const automationReconciliations = sqliteTable("automation_reconciliations", {
  actionId: text("action_id").primaryKey().references(() => automationBillApprovals.actionId),
  runId: text("run_id").notNull().unique().references(() => automationRuns.id),
  /** The ledger's outcome before the decision. */
  observedOutcome: text("observed_outcome", { enum: ["uncertain"] }).notNull(),
  decision: text("decision", { enum: ["sent", "not_sent"] }).notNull(),
  decidedAt: text("decided_at").notNull(),
});

export type ReconciliationRow = typeof automationReconciliations.$inferSelect;
