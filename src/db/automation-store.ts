import { foreignKey, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { RunStatus } from "../automations/contracts.js";

/**
 * Durable state of the automations. All statements are additive and repeatable, so they run on
 * every start like the rest of the bootstrap. Timestamps are UTC ISO-8601 with milliseconds
 * (Date.toISOString), which makes them comparable as text.
 */
export const storeSql = `
CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
  retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0, 1)),
  next_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(NOT (enabled = 1 AND retired = 1))
);

-- What a run was admitted with. An edit adds a row, the triggers below keep the old ones as they were.
CREATE TABLE IF NOT EXISTS automation_revisions (
  automation_id TEXT NOT NULL REFERENCES automations(id),
  revision INTEGER NOT NULL,
  name TEXT NOT NULL,
  handler TEXT NOT NULL,
  handler_version INTEGER NOT NULL,
  parameters_json TEXT NOT NULL,
  trigger_json TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('preview', 'live')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (automation_id, revision)
);
CREATE TRIGGER IF NOT EXISTS automation_revisions_no_update BEFORE UPDATE ON automation_revisions BEGIN
  SELECT RAISE(ABORT, 'automation revisions are immutable');
END;
CREATE TRIGGER IF NOT EXISTS automation_revisions_no_delete BEFORE DELETE ON automation_revisions BEGIN
  SELECT RAISE(ABORT, 'automation revisions are immutable');
END;

CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  event_key TEXT NOT NULL,
  preview INTEGER NOT NULL CHECK(preview IN (0, 1)),
  while_disabled INTEGER NOT NULL DEFAULT 0 CHECK(while_disabled IN (0, 1)),
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'waiting_for_login', 'waiting_for_approval',
    'review', 'uncertain', 'failed', 'cancelled', 'succeeded', 'rejected', 'expired')),
  attempts INTEGER NOT NULL DEFAULT 0,
  retries INTEGER NOT NULL DEFAULT 0,
  step TEXT NOT NULL DEFAULT '',
  result TEXT,
  claim_token TEXT,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (automation_id, revision) REFERENCES automation_revisions(automation_id, revision),
  CHECK((status = 'running') = (claim_token IS NOT NULL)),
  CHECK((status = 'running') = (lease_until IS NOT NULL)),
  CHECK(while_disabled = 0 OR preview = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_runs_event_idx ON automation_runs (automation_id, event_key);
CREATE INDEX IF NOT EXISTS automation_runs_history_idx ON automation_runs (automation_id, created_at);
CREATE INDEX IF NOT EXISTS automation_runs_status_idx ON automation_runs (status, lease_until);

CREATE TABLE IF NOT EXISTS automation_attempts (
  run_id TEXT NOT NULL REFERENCES automation_runs(id),
  number INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT,
  result TEXT,
  PRIMARY KEY (run_id, number)
);

-- Outbox: a run has a row here exactly while it is queued. The claim deletes it.
CREATE TABLE IF NOT EXISTS automation_dispatches (
  run_id TEXT PRIMARY KEY REFERENCES automation_runs(id),
  id TEXT NOT NULL,
  available_at TEXT NOT NULL,
  dispatched_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_dispatches_id_idx ON automation_dispatches (id);
CREATE INDEX IF NOT EXISTS automation_dispatches_due_idx ON automation_dispatches (available_at);
`;

export const automations = sqliteTable("automations", {
  id: text("id").primaryKey(),
  /** The current row of automation_revisions */
  revision: integer("revision").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  retired: integer("retired", { mode: "boolean" }).notNull().default(false),
  nextAt: text("next_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const automationRevisions = sqliteTable(
  "automation_revisions",
  {
    automationId: text("automation_id").notNull().references(() => automations.id),
    revision: integer("revision").notNull(),
    name: text("name").notNull(),
    handler: text("handler").notNull(),
    handlerVersion: integer("handler_version").notNull(),
    parametersJson: text("parameters_json").notNull(),
    triggerJson: text("trigger_json").notNull(),
    mode: text("mode").$type<"preview" | "live">().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.automationId, table.revision] })]
);

export const automationRuns = sqliteTable(
  "automation_runs",
  {
    id: text("id").primaryKey(),
    automationId: text("automation_id").notNull(),
    revision: integer("revision").notNull(),
    eventKey: text("event_key").notNull(),
    preview: integer("preview", { mode: "boolean" }).notNull(),
    /** A preview the owner asked for: it runs even while the automation is disabled */
    whileDisabled: integer("while_disabled", { mode: "boolean" }).notNull().default(false),
    status: text("status").$type<RunStatus>().notNull(),
    /** Every claim, including the ones after a login or an approval */
    attempts: integer("attempts").notNull().default(0),
    /** Automatic retries spent after transient failures and crashes */
    retries: integer("retries").notNull().default(0),
    step: text("step").notNull().default(""),
    result: text("result"),
    claimToken: text("claim_token"),
    leaseUntil: text("lease_until"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.automationId, table.revision],
      foreignColumns: [automationRevisions.automationId, automationRevisions.revision],
    }),
    uniqueIndex("automation_runs_event_idx").on(table.automationId, table.eventKey),
    index("automation_runs_history_idx").on(table.automationId, table.createdAt),
    index("automation_runs_status_idx").on(table.status, table.leaseUntil),
  ]
);

export const automationAttempts = sqliteTable(
  "automation_attempts",
  {
    runId: text("run_id").notNull().references(() => automationRuns.id),
    number: integer("number").notNull(),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
    /** The handler's outcome, or why the store ended it: lease_expired | paused | cancelled | edited | retired */
    outcome: text("outcome"),
    result: text("result"),
  },
  (table) => [primaryKey({ columns: [table.runId, table.number] })]
);

export const automationDispatches = sqliteTable(
  "automation_dispatches",
  {
    runId: text("run_id").primaryKey().references(() => automationRuns.id),
    id: text("id").notNull(),
    /** Not handed to the queue before this time: retry backoff, or redelivery once dispatched */
    availableAt: text("available_at").notNull(),
    dispatchedAt: text("dispatched_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("automation_dispatches_id_idx").on(table.id),
    index("automation_dispatches_due_idx").on(table.availableAt),
  ]
);

export type AutomationRow = typeof automations.$inferSelect;
export type AutomationRevisionRow = typeof automationRevisions.$inferSelect;
export type AutomationRunRow = typeof automationRuns.$inferSelect;
export type AutomationAttemptRow = typeof automationAttempts.$inferSelect;
export type AutomationDispatchRow = typeof automationDispatches.$inferSelect;
