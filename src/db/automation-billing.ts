import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * One row per real-world bill, across every automation, email and portal. Rows are never deleted:
 * they are what stops the same bill from being proposed twice.
 */
export const automationInvoices = sqliteTable(
  "automation_invoices",
  {
    /** Also names the archived file: <id>.pdf */
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    account: text("account").notNull(),
    number: text("number").notNull(),
    /** Year of the billing period: some providers restart their numbering every January */
    year: integer("year").notNull(),
    period: text("period").notNull(),
    due: text("due").notNull(),
    currency: text("currency", { enum: ["EUR"] }).notNull(),
    totalCents: integer("total_cents").notNull(),
    /** SHA-256 of the PDF. Once archived, the same bill with another hash is a conflict, never an update. */
    contentHash: text("content_hash").notNull(),
    /** The run handling this bill. A replacement proposal takes over only through the approval ledger. */
    runId: text("run_id").notNull(),
    createdAt: text("created_at").notNull(),
    /** Set once the file is safely on disk */
    archivedAt: text("archived_at"),
    /** Set in the transaction that created the approval request */
    proposedAt: text("proposed_at"),
  },
  (table) => [
    uniqueIndex("automation_invoices_identity_idx").on(table.provider, table.account, table.number, table.year),
    uniqueIndex("automation_invoices_hash_idx").on(table.contentHash),
    uniqueIndex("automation_invoices_run_idx").on(table.runId),
  ]
);

export const billingSql = `
CREATE TABLE IF NOT EXISTS automation_invoices (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account TEXT NOT NULL,
  number TEXT NOT NULL,
  year INTEGER NOT NULL,
  period TEXT NOT NULL,
  due TEXT NOT NULL,
  currency TEXT NOT NULL CHECK(currency = 'EUR'),
  total_cents INTEGER NOT NULL CHECK(total_cents > 0),
  content_hash TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT,
  proposed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_invoices_identity_idx
  ON automation_invoices (provider, account, number, year);
CREATE UNIQUE INDEX IF NOT EXISTS automation_invoices_hash_idx
  ON automation_invoices (content_hash);
CREATE UNIQUE INDEX IF NOT EXISTS automation_invoices_run_idx
  ON automation_invoices (run_id);
`;
