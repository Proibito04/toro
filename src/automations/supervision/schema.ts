import type Database from "better-sqlite3";

/** The code of a run whose worker let go because the owner had paused it. */
export const PAUSED_RESULT = "paused_by_owner";

/**
 * Three additive tables beside the run ledger. Triggers copy every change of a run's status and
 * checkpoint into the event list, inside the transaction that made it: no caller can forget to
 * report one, and changes by another process are seen too.
 *
 * Only codes, reviewed labels and origins are stored. Never a URL path, a title or page text.
 */
const SQL = `
CREATE TABLE IF NOT EXISTS automation_supervision (
  run_id TEXT PRIMARY KEY REFERENCES automation_runs(id),
  -- Named by every control of the owner. Grows when what he may do can have changed, not with each step.
  revision INTEGER NOT NULL DEFAULT 1,
  control TEXT NOT NULL DEFAULT 'toro' CHECK(control IN
    ('toro', 'pause_requested', 'paused', 'takeover_requested', 'owner', 'returning')),
  -- Digest of the phone or web session that asked for the page
  controller TEXT,
  control_until TEXT,
  -- How many times the owner has had the page
  epoch INTEGER NOT NULL DEFAULT 0,
  -- The problem already announced, so it is announced once
  alert TEXT,
  progress_at TEXT NOT NULL
);

-- AUTOINCREMENT: a sequence number is never used twice, also after old events are deleted.
CREATE TABLE IF NOT EXISTS automation_run_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES automation_runs(id),
  at TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('status', 'step', 'browser', 'control', 'health')),
  code TEXT NOT NULL,
  -- Only steps have one. reached = a checkpoint, which says where the run is but verifies nothing.
  outcome TEXT CHECK(outcome IN ('proposed', 'attempted', 'verified', 'blocked', 'reached')),
  actor TEXT NOT NULL CHECK(actor IN ('agent', 'worker', 'owner')),
  deadline_at TEXT,
  session_id TEXT,
  tab_id TEXT,
  parent_tab_id TEXT,
  origin TEXT,
  label TEXT,
  CHECK((kind = 'step') = (outcome IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS automation_run_events_run_idx ON automation_run_events (run_id, seq);

CREATE TABLE IF NOT EXISTS automation_browser_sessions (
  id TEXT PRIMARY KEY,
  context_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES automation_runs(id),
  attempt INTEGER NOT NULL,
  origin TEXT NOT NULL,
  phase TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  end_reason TEXT CHECK(end_reason IN ('closed', 'disconnected', 'orphaned')),
  CHECK((closed_at IS NULL) = (end_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS automation_browser_sessions_run_idx ON automation_browser_sessions (run_id, opened_at);

CREATE TRIGGER IF NOT EXISTS automation_supervision_admitted AFTER INSERT ON automation_runs BEGIN
  INSERT INTO automation_supervision (run_id, progress_at) SELECT NEW.id, NEW.created_at
    WHERE NOT EXISTS (SELECT 1 FROM automation_supervision WHERE run_id = NEW.id);
  INSERT INTO automation_run_events (run_id, at, attempt, kind, code, actor)
    VALUES (NEW.id, NEW.created_at, NEW.attempts, 'status', NEW.status, 'worker');
END;

CREATE TRIGGER IF NOT EXISTS automation_supervision_status AFTER UPDATE OF status ON automation_runs
WHEN OLD.status IS NOT NEW.status BEGIN
  INSERT INTO automation_supervision (run_id, progress_at) SELECT NEW.id, NEW.updated_at
    WHERE NOT EXISTS (SELECT 1 FROM automation_supervision WHERE run_id = NEW.id);
  -- A run that ended belongs to nobody. Only the owner's own pause outlives the worker.
  UPDATE automation_supervision SET revision = revision + 1, alert = NULL,
    control = CASE WHEN NEW.status IN ('queued', 'running', 'waiting_for_login', 'waiting_for_approval') THEN control
      WHEN NEW.status = 'review' AND NEW.result IS '${PAUSED_RESULT}' THEN 'paused' ELSE 'toro' END,
    controller = CASE WHEN NEW.status IN ('queued', 'running', 'waiting_for_login', 'waiting_for_approval')
      THEN controller END
    WHERE run_id = NEW.id;
  INSERT INTO automation_run_events (run_id, at, attempt, kind, code, actor)
    VALUES (NEW.id, NEW.updated_at, NEW.attempts, 'status', NEW.status, 'worker');
END;

CREATE TRIGGER IF NOT EXISTS automation_supervision_step AFTER UPDATE OF step ON automation_runs
WHEN OLD.step IS NOT NEW.step AND NEW.step <> '' BEGIN
  INSERT INTO automation_supervision (run_id, progress_at) SELECT NEW.id, NEW.updated_at
    WHERE NOT EXISTS (SELECT 1 FROM automation_supervision WHERE run_id = NEW.id);
  -- A retry passes the same checkpoints again, which is not progress
  UPDATE automation_supervision SET progress_at = NEW.updated_at WHERE run_id = NEW.id
    AND NOT EXISTS (SELECT 1 FROM automation_run_events
      WHERE run_id = NEW.id AND kind = 'step' AND code = NEW.step AND outcome = 'reached');
  INSERT INTO automation_run_events (run_id, at, attempt, kind, code, outcome, actor)
    VALUES (NEW.id, NEW.updated_at, NEW.attempts, 'step', NEW.step, 'reached', 'worker');
END;
`;

/** Repeatable. Run it after storeSql: the triggers watch automation_runs. */
export function migrateSupervision(sqlite: Database.Database): void {
  sqlite.exec(SQL);
}
