import { sql } from "drizzle-orm";
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Links each bill to the run that proposed it and to its pending action. All statements are repeatable.
 * An action without a row here is an ordinary one. Rows outlive the pending actions, which retention
 * deletes: `action_id` is not a foreign key on purpose, or an old bill could be proposed again.
 */
export const approvalSql = `
CREATE TABLE IF NOT EXISTS automation_bill_approvals (
  action_id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  version TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  outcome TEXT CHECK(outcome IN ('executed', 'rejected', 'expired', 'failed', 'uncertain', 'withdrawn')),
  created_at TEXT NOT NULL,
  settled_at TEXT,
  CHECK((outcome IS NULL) = (settled_at IS NULL))
);
-- While a bill waits, was sent or may have been sent, nothing else can propose it.
CREATE UNIQUE INDEX IF NOT EXISTS automation_bill_approvals_invoice_idx ON automation_bill_approvals (invoice_id)
  WHERE outcome IS NULL OR outcome IN ('executed', 'uncertain');
CREATE UNIQUE INDEX IF NOT EXISTS automation_bill_approvals_run_idx ON automation_bill_approvals (run_id)
  WHERE outcome IS NULL OR outcome IN ('executed', 'uncertain');
`;

const holdsBill = sql`outcome IS NULL OR outcome IN ('executed', 'uncertain')`;

export const automationBillApprovals = sqliteTable(
  "automation_bill_approvals",
  {
    actionId: text("action_id").primaryKey(),
    invoiceId: text("invoice_id").notNull(),
    runId: text("run_id").notNull(),
    automationId: text("automation_id").notNull(),
    /** Configuration revision the owner reviews. */
    revision: integer("revision").notNull(),
    /** actionVersion() of the action as proposed: any later change to it blocks the approval. */
    version: text("version").notNull(),
    /** Recognises the same message for the same bill after the action itself is gone. */
    payloadHash: text("payload_hash").notNull(),
    /** Null until the run has the result too. */
    outcome: text("outcome", { enum: ["executed", "rejected", "expired", "failed", "uncertain", "withdrawn"] }),
    createdAt: text("created_at").notNull(),
    settledAt: text("settled_at"),
  },
  (table) => [
    uniqueIndex("automation_bill_approvals_invoice_idx").on(table.invoiceId).where(holdsBill),
    uniqueIndex("automation_bill_approvals_run_idx").on(table.runId).where(holdsBill),
  ]
);

export type BillApprovalRow = typeof automationBillApprovals.$inferSelect;
