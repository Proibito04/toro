import type Database from "better-sqlite3";

/**
 * Task state next to the run ledger, which keeps its role: a task has no status of its own. All statements are
 * repeatable. Effect rows are never deleted, because they are what stops a second submission.
 */
export const taskSql = `
CREATE TABLE IF NOT EXISTS automation_tasks (
  run_id TEXT PRIMARY KEY REFERENCES automation_runs(id),
  request_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('travel', 'support', 'invoice')),
  goal TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  phase TEXT NOT NULL DEFAULT 'accepted',
  budget_mode TEXT CHECK(budget_mode IN ('discovery', 'repair')),
  note TEXT,
  pending_json TEXT,
  outcome_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS automation_task_facts (
  run_id TEXT NOT NULL REFERENCES automation_tasks(run_id),
  name TEXT NOT NULL,
  value_json TEXT NOT NULL,
  source TEXT NOT NULL,
  evidence TEXT,
  PRIMARY KEY (run_id, name)
);
CREATE TABLE IF NOT EXISTS automation_task_effects (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES automation_tasks(run_id),
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  origin TEXT NOT NULL,
  account TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  business_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN
    ('proposed', 'approved', 'claimed', 'verified', 'uncertain', 'void', 'superseded', 'rejected')),
  baseline_json TEXT NOT NULL DEFAULT '[]',
  checks INTEGER NOT NULL DEFAULT 0,
  reference TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  approved_at TEXT,
  claimed_at TEXT,
  settled_at TEXT
);
-- What was sent, or may have been, cannot be sent again: not by this run, a repeated request or another process.
CREATE UNIQUE INDEX IF NOT EXISTS automation_task_effects_business_idx ON automation_task_effects (business_key)
  WHERE state IN ('claimed', 'verified', 'uncertain');
CREATE UNIQUE INDEX IF NOT EXISTS automation_task_effects_open_idx ON automation_task_effects (run_id, kind)
  WHERE state IN ('proposed', 'approved');
CREATE TRIGGER IF NOT EXISTS automation_task_effects_immutable BEFORE UPDATE OF
  run_id, revision, kind, scope, origin, account, payload_json, hash, business_key, expires_at ON automation_task_effects BEGIN
  SELECT RAISE(ABORT, 'a reviewed effect is immutable');
END;
CREATE TABLE IF NOT EXISTS automation_task_reviews (
  run_id TEXT NOT NULL REFERENCES automation_tasks(run_id),
  checkpoint TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  outcome TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('ai', 'owner')),
  note TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, checkpoint, input_hash)
);
CREATE TABLE IF NOT EXISTS automation_task_documents (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES automation_tasks(run_id),
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes BLOB NOT NULL,
  UNIQUE (run_id, sha256)
);
`;

/** Run it after the run ledger's own statements. */
export function migrateTasks(sqlite: Database.Database): void {
  sqlite.exec(taskSql);
}
