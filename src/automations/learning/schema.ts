import type Database from "better-sqlite3";

/**
 * Additive and repeatable. Run IDs are not foreign keys: retention may delete a run, but what was learned from it
 * stays. Versions and the log of decisions never change after they are written.
 */
export function migrateLearning(sqlite: Database.Database): void {
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS automation_workflows (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL DEFAULT 'owner',
  provider TEXT NOT NULL,
  account TEXT NOT NULL,
  task TEXT NOT NULL,
  adapter TEXT NOT NULL,
  -- NULL = the original adapter
  active_version TEXT REFERENCES automation_workflow_versions(id),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0, 1)),
  recovery INTEGER NOT NULL DEFAULT 1 CHECK(recovery IN (0, 1)),
  auto_promote INTEGER NOT NULL DEFAULT 0 CHECK(auto_promote IN (0, 1)),
  pending TEXT CHECK(pending IN ('teach', 'learn')),
  pending_automation TEXT,
  pending_selection TEXT CHECK(pending_selection IN ('latest', 'requested')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((pending IS NULL) = (pending_automation IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_workflows_key_idx
  ON automation_workflows (owner, provider, account, task, adapter);

CREATE TABLE IF NOT EXISTS automation_workflow_versions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES automation_workflows(id),
  number INTEGER NOT NULL,
  parent_id TEXT REFERENCES automation_workflow_versions(id),
  source TEXT NOT NULL CHECK(source IN ('teach', 'discovery', 'repair', 'answer', 'proposal')),
  change TEXT NOT NULL CHECK(change IN ('first', 'selector', 'workflow')),
  definition_json TEXT NOT NULL,
  -- The pages it was tested on, without any item number, account or document
  pages_json TEXT NOT NULL,
  validation_json TEXT NOT NULL,
  run_id TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_workflow_versions_number_idx ON automation_workflow_versions (workflow_id, number);
CREATE TRIGGER IF NOT EXISTS automation_workflow_versions_no_update BEFORE UPDATE ON automation_workflow_versions BEGIN
  SELECT RAISE(ABORT, 'workflow versions are immutable');
END;
CREATE TRIGGER IF NOT EXISTS automation_workflow_versions_no_delete BEFORE DELETE ON automation_workflow_versions BEGIN
  SELECT RAISE(ABORT, 'workflow versions are immutable');
END;

-- Why each version is where it is. The last row of a version is its status.
CREATE TABLE IF NOT EXISTS automation_workflow_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id TEXT NOT NULL REFERENCES automation_workflow_versions(id),
  status TEXT NOT NULL CHECK(status IN ('candidate', 'active', 'superseded', 'rejected', 'stale', 'revoked')),
  actor TEXT NOT NULL CHECK(actor IN ('toro', 'owner')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS automation_workflow_decisions_version_idx ON automation_workflow_decisions (version_id, id);
CREATE TRIGGER IF NOT EXISTS automation_workflow_decisions_no_update BEFORE UPDATE ON automation_workflow_decisions BEGIN
  SELECT RAISE(ABORT, 'workflow decisions are immutable');
END;
CREATE TRIGGER IF NOT EXISTS automation_workflow_decisions_no_delete BEFORE DELETE ON automation_workflow_decisions BEGIN
  SELECT RAISE(ABORT, 'workflow decisions are immutable');
END;

CREATE TABLE IF NOT EXISTS automation_learning_runs (
  run_id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES automation_workflows(id),
  -- Pinned for the whole run, also across restarts
  version_id TEXT REFERENCES automation_workflow_versions(id),
  path TEXT NOT NULL CHECK(path IN ('adapter', 'replay', 'repair', 'discovery', 'teach')),
  -- The document this run is about. Never shown, like the archive's own copy
  wanted_json TEXT,
  -- Steps that discovery has verified so far, to continue after a sign-in or a budget review
  draft_json TEXT,
  last_step TEXT,
  alternative TEXT,
  outcome TEXT CHECK(outcome IN ('succeeded', 'stopped')),
  failure TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  -- NULL = unknown
  model_calls INTEGER DEFAULT 0,
  tokens INTEGER DEFAULT 0,
  interventions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS automation_learning_runs_workflow_idx ON automation_learning_runs (workflow_id, created_at);

-- One row per press of a download control, written before the press
CREATE TABLE IF NOT EXISTS automation_learning_downloads (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('armed', 'requested', 'staged', 'verified', 'rejected', 'no_effect', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Nothing else can be pressed while one press is open or its document is good
CREATE UNIQUE INDEX IF NOT EXISTS automation_learning_downloads_run_idx ON automation_learning_downloads (run_id)
  WHERE state IN ('armed', 'requested', 'staged', 'verified');

CREATE TABLE IF NOT EXISTS automation_learning_locators (
  workflow_id TEXT NOT NULL REFERENCES automation_workflows(id),
  step TEXT NOT NULL,
  target TEXT NOT NULL,
  succeeded INTEGER NOT NULL DEFAULT 0,
  missed INTEGER NOT NULL DEFAULT 0,
  last_success_at TEXT,
  PRIMARY KEY (workflow_id, step, target)
);
`);
}
