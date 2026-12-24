import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { newId, nowIso, safeJsonParse } from "../../utils/ids.js";
import type {
  WorkflowRecoveryReader,
  WorkflowRunInputKind,
  WorkflowRunInputRecord,
  WorkflowRunInputStatus,
  WorkflowSnapshotRecord,
  WorkflowStep,
  WorkflowStepApprovalOutcome,
  WorkflowStepApprovalRecord,
  WorkflowStepRecord,
  WorkflowStepStatus,
} from "./types.js";

/**
 * Additive, repeatable SQLite schema for the generic workflow engine:
 * - `automation_run_steps`: per-step execution ledger, outputs, telemetry, and resume state
 * - `automation_step_approvals`: linkage between workflow steps, pending actions, and deliveries
 * - `automation_run_inputs`: owner input requests for `control.ask_owner`, ambiguity, and error reviews
 * - `automation_workflow_snapshots`: latest persisted step outputs per automation
 * - `automation_run_baselines`: the snapshots a run started with, for `control.compare` and `{{previous.*}}`
 */
export const workflowEngineSql = `
CREATE TABLE IF NOT EXISTS automation_run_steps (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'pending', 'running', 'succeeded', 'failed', 'skipped',
    'waiting_for_approval', 'waiting_for_input', 'waiting_for_login', 'uncertain', 'cancelled'
  )),
  attempt INTEGER NOT NULL DEFAULT 0,
  external_effect INTEGER NOT NULL DEFAULT 0 CHECK(external_effect IN (0, 1)),
  ai_used INTEGER NOT NULL DEFAULT 0 CHECK(ai_used IN (0, 1)),
  ai_model TEXT,
  duration_ms INTEGER,
  input_summary_json TEXT,
  output_name TEXT,
  output_json TEXT,
  output_ref TEXT,
  preview_json TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT,
  PRIMARY KEY (run_id, step_id)
);
CREATE INDEX IF NOT EXISTS automation_run_steps_order_idx
  ON automation_run_steps (run_id, step_index);

-- Direct actions (e.g. creating a calendar entry) have no pending action or
-- shared delivery record. Keep the same one-way owner decision for these.
CREATE TABLE IF NOT EXISTS automation_workflow_reconciliations (
  run_id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('sent','not_sent')),
  decided_at TEXT NOT NULL,
  FOREIGN KEY (run_id, step_id) REFERENCES automation_run_steps(run_id, step_id)
);
CREATE TRIGGER IF NOT EXISTS automation_workflow_reconciliations_no_update
  BEFORE UPDATE ON automation_workflow_reconciliations BEGIN
  SELECT RAISE(ABORT, 'workflow reconciliations are immutable');
END;
CREATE TRIGGER IF NOT EXISTS automation_workflow_reconciliations_no_delete
  BEFORE DELETE ON automation_workflow_reconciliations BEGIN
  SELECT RAISE(ABORT, 'workflow reconciliations are immutable');
END;

CREATE TABLE IF NOT EXISTS automation_step_approvals (
  action_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  delivery_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  summary_json TEXT NOT NULL DEFAULT '{}',
  outcome TEXT CHECK(outcome IS NULL OR outcome IN (
    'executed', 'rejected', 'expired', 'failed', 'uncertain', 'withdrawn'
  )),
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS automation_step_approvals_run_idx
  ON automation_step_approvals (run_id, step_id);
CREATE INDEX IF NOT EXISTS automation_step_approvals_key_idx
  ON automation_step_approvals (delivery_key);

CREATE TABLE IF NOT EXISTS automation_run_inputs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('ambiguity', 'error', 'question', 'choice')),
  question TEXT NOT NULL,
  options_json TEXT,
  answer_json TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending', 'answered', 'cancelled', 'expired')),
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS automation_run_inputs_run_idx
  ON automation_run_inputs (run_id, step_id, status);

CREATE TABLE IF NOT EXISTS automation_workflow_snapshots (
  automation_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  output_hash TEXT NOT NULL,
  output_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (automation_id, step_id)
);

-- A run replaces the snapshots above while it works. After a pause, a retry or a crash it
-- must still compare with the run before it, so it keeps the values it started with.
CREATE TABLE IF NOT EXISTS automation_run_baselines (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  output_json TEXT NOT NULL,
  PRIMARY KEY (run_id, step_id)
);
`;

/** Idempotent migration creating the workflow engine tables. */
export function migrateWorkflowEngine(sqlite: Database.Database): void {
  sqlite.exec(workflowEngineSql);
  if (!sqlite.prepare("SELECT 1 FROM pragma_table_info('automation_run_steps') WHERE name='external_effect'").get()) {
    sqlite.exec("ALTER TABLE automation_run_steps ADD COLUMN external_effect INTEGER NOT NULL DEFAULT 0 CHECK(external_effect IN (0, 1))");
  }
}

const STEP_SELECT = `
  SELECT
    run_id AS runId,
    step_id AS stepId,
    step_index AS stepIndex,
    action,
    status,
    attempt,
    ai_used AS aiUsed,
    ai_model AS aiModel,
    duration_ms AS durationMs,
    input_summary_json AS inputSummaryJson,
    output_name AS outputName,
    output_json AS outputJson,
    output_ref AS outputRef,
    preview_json AS previewJson,
    error_code AS errorCode,
    error_message AS errorMessage,
    started_at AS startedAt,
    finished_at AS finishedAt
  FROM automation_run_steps
`;

type RawStepRow = Omit<WorkflowStepRecord, "aiUsed"> & { aiUsed: number };

function toStepRecord(row: RawStepRow): WorkflowStepRecord {
  return { ...row, aiUsed: row.aiUsed === 1 };
}

const INPUT_SELECT = `
  SELECT
    id,
    run_id AS runId,
    step_id AS stepId,
    kind,
    question,
    options_json AS optionsJson,
    answer_json AS answerJson,
    status,
    created_at AS createdAt,
    answered_at AS answeredAt
  FROM automation_run_inputs
`;

interface RawInputRow {
  id: string;
  runId: string;
  stepId: string;
  kind: WorkflowRunInputKind;
  question: string;
  optionsJson: string | null;
  answerJson: string | null;
  status: WorkflowRunInputStatus;
  createdAt: string;
  answeredAt: string | null;
}

function toInputRecord(row: RawInputRow): WorkflowRunInputRecord {
  return {
    id: row.id,
    runId: row.runId,
    stepId: row.stepId,
    kind: row.kind,
    question: row.question,
    options: row.optionsJson ? safeJsonParse<string[] | null>(row.optionsJson, null) : null,
    answer: row.answerJson !== null ? safeJsonParse<unknown>(row.answerJson, null) : undefined,
    status: row.status,
    createdAt: row.createdAt,
    answeredAt: row.answeredAt,
  };
}

const APPROVAL_SELECT = `
  SELECT
    action_id AS actionId,
    run_id AS runId,
    step_id AS stepId,
    automation_id AS automationId,
    revision,
    delivery_key AS deliveryKey,
    payload_hash AS payloadHash,
    summary_json AS summaryJson,
    outcome,
    created_at AS createdAt,
    settled_at AS settledAt
  FROM automation_step_approvals
`;

function stableJsonHash(value: unknown): string {
  const encoded = JSON.stringify(value === undefined ? null : value);
  return createHash("sha256").update(encoded).digest("hex");
}

function safeStringify(value: unknown): string {
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * Durable step-level persistence and recovery store for `WorkflowEngine`.
 * Enables crash/restart resume, multi-step approval continuation, previous-run comparison,
 * and owner-in-the-loop question/ambiguity resolution.
 */
export class WorkflowRecoveryStore implements WorkflowRecoveryReader {
  constructor(private readonly sqlite: Database.Database) {
    migrateWorkflowEngine(sqlite);
  }

  /** Writes that describe one step result must survive a crash together or not at all. */
  atomic<T>(write: () => T): T {
    return this.sqlite.transaction(write).immediate();
  }

  // ---- Step execution ledger ----

  /** Seeds `pending` rows for a run's checklist without overwriting steps already persisted. */
  initSteps(runId: string, checklist: WorkflowStep[]): WorkflowStepRecord[] {
    const stmt = this.sqlite.prepare(`
      INSERT OR IGNORE INTO automation_run_steps
        (run_id, step_id, step_index, action, status, attempt, ai_used, output_name)
      VALUES (?, ?, ?, ?, 'pending', 0, 0, ?)
    `);
    this.sqlite.transaction(() => {
      checklist.forEach((step, idx) => {
        stmt.run(runId, step.id, idx, step.action, step.output ?? null);
      });
    }).immediate();
    return this.listSteps(runId);
  }

  getStep(runId: string, stepId: string): WorkflowStepRecord | null {
    const row = this.sqlite
      .prepare(`${STEP_SELECT} WHERE run_id = ? AND step_id = ?`)
      .get(runId, stepId) as RawStepRow | undefined;
    return row ? toStepRecord(row) : null;
  }

  listSteps(runId: string): WorkflowStepRecord[] {
    return (
      this.sqlite
        .prepare(`${STEP_SELECT} WHERE run_id = ? ORDER BY step_index ASC`)
        .all(runId) as RawStepRow[]
    ).map(toStepRecord);
  }

  hasRemainingSteps(runId: string, afterStepId?: string): boolean {
    if (afterStepId) {
      const current = this.getStep(runId, afterStepId);
      if (current) {
        return (
          this.sqlite
            .prepare(
              `SELECT 1 FROM automation_run_steps
               WHERE run_id = ? AND step_index > ? AND status = 'pending' LIMIT 1`,
            )
            .get(runId, current.stepIndex) !== undefined
        );
      }
    }
    return (
      this.sqlite
        .prepare(
          `SELECT 1 FROM automation_run_steps WHERE run_id = ? AND status = 'pending' LIMIT 1`,
        )
        .get(runId) !== undefined
    );
  }

  markStepRunning(
    runId: string,
    stepId: string,
    inputSummary?: Record<string, unknown>,
    externalEffect = false,
  ): WorkflowStepRecord | null {
    const ts = nowIso();
    this.sqlite
      .prepare(
        `UPDATE automation_run_steps
         SET status = 'running',
             external_effect = ?,
             attempt = attempt + 1,
             input_summary_json = COALESCE(?, input_summary_json),
             error_code = NULL,
             error_message = NULL,
             started_at = ?,
             finished_at = NULL
         WHERE run_id = ? AND step_id = ?`,
      )
      .run(externalEffect ? 1 : 0, inputSummary ? safeStringify(inputSummary) : null, ts, runId, stepId);
    return this.getStep(runId, stepId);
  }

  markStepSucceeded(
    runId: string,
    stepId: string,
    data: {
      outputName?: string;
      output?: unknown;
      outputRef?: string;
      preview?: Record<string, unknown>;
      aiUsed?: boolean;
      aiModel?: string;
      durationMs?: number;
    } = {},
  ): WorkflowStepRecord | null {
    const ts = nowIso();
    this.sqlite
      .prepare(
        `UPDATE automation_run_steps
         SET status = 'succeeded',
             ai_used = CASE WHEN ? = 1 THEN 1 ELSE ai_used END,
             ai_model = COALESCE(?, ai_model),
             duration_ms = COALESCE(?, duration_ms),
             output_name = COALESCE(?, output_name),
             output_json = ?,
             output_ref = COALESCE(?, output_ref),
             preview_json = COALESCE(?, preview_json),
             error_code = NULL,
             error_message = NULL,
             finished_at = ?
         WHERE run_id = ? AND step_id = ?`,
      )
      .run(
        data.aiUsed ? 1 : 0,
        data.aiModel ?? null,
        data.durationMs ?? null,
        data.outputName ?? null,
        data.output !== undefined ? safeStringify(data.output) : null,
        data.outputRef ?? null,
        data.preview ? safeStringify(data.preview) : null,
        ts,
        runId,
        stepId,
      );
    return this.getStep(runId, stepId);
  }

  markStepSkipped(
    runId: string,
    stepId: string,
    reason?: string,
  ): WorkflowStepRecord | null {
    const ts = nowIso();
    this.sqlite
      .prepare(
        `UPDATE automation_run_steps
         SET status = 'skipped',
             preview_json = COALESCE(?, preview_json),
             finished_at = ?
         WHERE run_id = ? AND step_id = ?`,
      )
      .run(reason ? safeStringify({ skippedReason: reason }) : null, ts, runId, stepId);
    return this.getStep(runId, stepId);
  }

  markStepWaiting(
    runId: string,
    stepId: string,
    status: Extract<WorkflowStepStatus, "waiting_for_approval" | "waiting_for_input" | "waiting_for_login">,
    preview?: Record<string, unknown>,
    durationMs?: number,
  ): WorkflowStepRecord | null {
    this.sqlite
      .prepare(
        `UPDATE automation_run_steps
         SET status = ?,
             preview_json = COALESCE(?, preview_json),
             duration_ms = COALESCE(?, duration_ms)
         WHERE run_id = ? AND step_id = ?`,
      )
      .run(status, preview ? safeStringify(preview) : null, durationMs ?? null, runId, stepId);
    return this.getStep(runId, stepId);
  }

  markStepFailed(
    runId: string,
    stepId: string,
    data: {
      status?: Extract<WorkflowStepStatus, "failed" | "uncertain" | "cancelled">;
      errorCode: string;
      errorMessage: string;
      durationMs?: number;
      aiUsed?: boolean;
      aiModel?: string;
    },
  ): WorkflowStepRecord | null {
    const ts = nowIso();
    this.sqlite
      .prepare(
        `UPDATE automation_run_steps
         SET status = ?,
             ai_used = CASE WHEN ? = 1 THEN 1 ELSE ai_used END,
             ai_model = COALESCE(?, ai_model),
             duration_ms = COALESCE(?, duration_ms),
             error_code = ?,
             error_message = ?,
             finished_at = ?
         WHERE run_id = ? AND step_id = ?`,
      )
      .run(
        data.status ?? "failed",
        data.aiUsed ? 1 : 0,
        data.aiModel ?? null,
        data.durationMs ?? null,
        data.errorCode,
        data.errorMessage.slice(0, 1000),
        ts,
        runId,
        stepId,
      );
    return this.getStep(runId, stepId);
  }

  /** Hydrates outputs of all already-succeeded steps for resume execution. */
  hydrateOutputs(runId: string): {
    outputs: Record<string, unknown>;
    steps: Record<string, unknown>;
  } {
    const outputs: Record<string, unknown> = {};
    const steps: Record<string, unknown> = {};
    for (const row of this.listSteps(runId)) {
      if (row.status !== "succeeded") continue;
      const value = row.outputJson !== null ? safeJsonParse<unknown>(row.outputJson, null) : undefined;
      steps[row.stepId] = value;
      if (row.outputName) {
        outputs[row.outputName] = value;
      }
    }
    return { outputs, steps };
  }

  // ---- Previous-run snapshots ----

  saveSnapshot(
    automationId: string,
    stepId: string,
    runId: string,
    output: unknown,
  ): WorkflowSnapshotRecord {
    const outputJson = safeStringify(output);
    // A delayed older run may finish after a newer run. Keep the newer comparison for future runs.
    const outputHash = stableJsonHash(output);
    const ts = nowIso();
    this.sqlite
      .prepare(
        `INSERT INTO automation_workflow_snapshots
          (automation_id, step_id, run_id, output_hash, output_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(automation_id, step_id) DO UPDATE SET
           run_id = excluded.run_id,
           output_hash = excluded.output_hash,
           output_json = excluded.output_json,
           updated_at = excluded.updated_at
         WHERE NOT EXISTS (
           SELECT 1 FROM automation_runs saved JOIN automation_runs incoming ON incoming.id = excluded.run_id
           WHERE saved.id = automation_workflow_snapshots.run_id AND saved.rowid > incoming.rowid
         )`,
      )
      .run(automationId, stepId, runId, outputHash, outputJson, ts);
    return {
      automationId,
      stepId,
      runId,
      outputHash,
      output,
      updatedAt: ts,
    };
  }

  getSnapshot(automationId: string, stepId: string): WorkflowSnapshotRecord | null {
    const row = this.sqlite
      .prepare(
        `SELECT automation_id AS automationId, step_id AS stepId, run_id AS runId,
                output_hash AS outputHash, output_json AS outputJson, updated_at AS updatedAt
         FROM automation_workflow_snapshots
         WHERE automation_id = ? AND step_id = ?`,
      )
      .get(automationId, stepId) as
      | {
          automationId: string;
          stepId: string;
          runId: string;
          outputHash: string;
          outputJson: string;
          updatedAt: string;
        }
      | undefined;
    if (!row) return null;
    return {
      automationId: row.automationId,
      stepId: row.stepId,
      runId: row.runId,
      outputHash: row.outputHash,
      output: safeJsonParse<unknown>(row.outputJson, null),
      updatedAt: row.updatedAt,
    };
  }

  listSnapshots(automationId: string): WorkflowSnapshotRecord[] {
    const rows = this.sqlite
      .prepare(
        `SELECT automation_id AS automationId, step_id AS stepId, run_id AS runId,
                output_hash AS outputHash, output_json AS outputJson, updated_at AS updatedAt
         FROM automation_workflow_snapshots
         WHERE automation_id = ?`,
      )
      .all(automationId) as Array<{
      automationId: string;
      stepId: string;
      runId: string;
      outputHash: string;
      outputJson: string;
      updatedAt: string;
    }>;
    return rows.map((row) => ({
      automationId: row.automationId,
      stepId: row.stepId,
      runId: row.runId,
      outputHash: row.outputHash,
      output: safeJsonParse<unknown>(row.outputJson, null),
      updatedAt: row.updatedAt,
    }));
  }

  /** Fixes what a new run compares with. Drops the copies of runs that can no longer continue. */
  pinBaseline(automationId: string, runId: string): void {
    this.atomic(() => {
      this.sqlite.prepare(`
        DELETE FROM automation_run_baselines WHERE EXISTS (
          SELECT 1 FROM automation_runs r WHERE r.id = automation_run_baselines.run_id
            AND r.status IN ('succeeded', 'cancelled', 'rejected', 'expired')
        )
      `).run();
      this.sqlite.prepare(`
        INSERT OR IGNORE INTO automation_run_baselines (run_id, step_id, output_json)
        SELECT ?, step_id, output_json FROM automation_workflow_snapshots WHERE automation_id = ?
      `).run(runId, automationId);
    });
  }

  /**
   * Outputs of the run before this one, by snapshot key. Without a pinned baseline (the first run,
   * or one started before baselines existed) only snapshots of runs admitted earlier count, never
   * those written by this run or a later one.
   */
  previousOutputs(automationId: string, runId: string): Map<string, unknown> {
    type Row = { stepId: string; outputJson: string };
    let rows = this.sqlite
      .prepare("SELECT step_id AS stepId, output_json AS outputJson FROM automation_run_baselines WHERE run_id = ?")
      .all(runId) as Row[];
    if (!rows.length) {
      rows = this.sqlite.prepare(`
        SELECT s.step_id AS stepId, s.output_json AS outputJson
        FROM automation_workflow_snapshots s
        JOIN automation_runs earlier ON earlier.id = s.run_id
        JOIN automation_runs current ON current.id = ?
        WHERE s.automation_id = ? AND earlier.rowid < current.rowid
      `).all(runId, automationId) as Row[];
    }
    return new Map(rows.map((row) => [row.stepId, safeJsonParse<unknown>(row.outputJson, null)]));
  }

  // ---- Owner input requests ----

  requestInput(input: {
    runId: string;
    stepId: string;
    kind: WorkflowRunInputKind;
    question: string;
    options?: string[];
  }): WorkflowRunInputRecord {
    return this.sqlite.transaction(() => {
      const existing = this.getPendingInput(input.runId, input.stepId);
      const optionsJson = input.options ? JSON.stringify(input.options) : null;
      if (
        existing &&
        existing.kind === input.kind &&
        existing.question === input.question &&
        JSON.stringify(existing.options ?? null) === (optionsJson ?? "null")
      ) {
        return existing;
      }
      if (existing) {
        // Supersede older pending prompts for the same step so store.retry() cannot be
        // permanently blocked by an unanswerable stale question.
        this.sqlite
          .prepare(
            `UPDATE automation_run_inputs SET status = 'cancelled'
             WHERE run_id = ? AND step_id = ? AND status = 'pending'`,
          )
          .run(input.runId, input.stepId);
      }
      const id = newId("winp");
      const ts = nowIso();
      this.sqlite
        .prepare(
          `INSERT INTO automation_run_inputs
            (id, run_id, step_id, kind, question, options_json, answer_json, status, created_at, answered_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', ?, NULL)`,
        )
        .run(
          id,
          input.runId,
          input.stepId,
          input.kind,
          input.question,
          optionsJson,
          ts,
        );
      return this.getInput(id)!;
    }).immediate();
  }

  answerInput(inputId: string, answer: unknown): WorkflowRunInputRecord {
    return this.sqlite.transaction(() => {
      const current = this.getInput(inputId);
      if (!current) throw new Error(`Workflow input request not found: ${inputId}`);
      if (current.status !== "pending") {
        throw new Error(`Workflow input request ${inputId} is already ${current.status}`);
      }
      const ts = nowIso();
      this.sqlite
        .prepare(
          `UPDATE automation_run_inputs
           SET status = 'answered', answer_json = ?, answered_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(safeStringify(answer), ts, inputId);
      return this.getInput(inputId)!;
    }).immediate();
  }

  getInput(inputId: string): WorkflowRunInputRecord | null {
    const row = this.sqlite
      .prepare(`${INPUT_SELECT} WHERE id = ?`)
      .get(inputId) as RawInputRow | undefined;
    return row ? toInputRecord(row) : null;
  }

  getPendingInput(runId: string, stepId?: string): WorkflowRunInputRecord | null {
    const row = stepId
      ? (this.sqlite
          .prepare(
            `${INPUT_SELECT} WHERE run_id = ? AND step_id = ? AND status = 'pending' ORDER BY rowid DESC LIMIT 1`,
          )
          .get(runId, stepId) as RawInputRow | undefined)
      : (this.sqlite
          .prepare(
            `${INPUT_SELECT} WHERE run_id = ? AND status = 'pending' ORDER BY rowid DESC LIMIT 1`,
          )
          .get(runId) as RawInputRow | undefined);
    return row ? toInputRecord(row) : null;
  }

  getAnsweredInput(runId: string, stepId: string): WorkflowRunInputRecord | null {
    const row = this.sqlite
      .prepare(
        `${INPUT_SELECT} WHERE run_id = ? AND step_id = ? AND status = 'answered' ORDER BY rowid DESC LIMIT 1`,
      )
      .get(runId, stepId) as RawInputRow | undefined;
    return row ? toInputRecord(row) : null;
  }

  listInputsForRun(runId: string): WorkflowRunInputRecord[] {
    return (
      this.sqlite
        .prepare(`${INPUT_SELECT} WHERE run_id = ? ORDER BY rowid ASC`)
        .all(runId) as RawInputRow[]
    ).map(toInputRecord);
  }

  cancelPendingInputs(runId: string): number {
    return this.sqlite
      .prepare(
        `UPDATE automation_run_inputs SET status = 'cancelled' WHERE run_id = ? AND status = 'pending'`,
      )
      .run(runId).changes;
  }

  // ---- Step approval tracking ----

  recordStepApproval(input: {
    actionId: string;
    runId: string;
    stepId: string;
    automationId: string;
    revision: number;
    deliveryKey: string;
    payloadHash: string;
    summary: Record<string, unknown>;
  }): WorkflowStepApprovalRecord {
    const ts = nowIso();
    this.sqlite
      .prepare(
        `INSERT INTO automation_step_approvals
          (action_id, run_id, step_id, automation_id, revision, delivery_key, payload_hash, summary_json, outcome, created_at, settled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(
        input.actionId,
        input.runId,
        input.stepId,
        input.automationId,
        input.revision,
        input.deliveryKey,
        input.payloadHash,
        safeStringify(input.summary),
        ts,
      );
    return this.getStepApproval(input.actionId)!;
  }

  getStepApproval(actionId: string): WorkflowStepApprovalRecord | null {
    return (
      (this.sqlite
        .prepare(`${APPROVAL_SELECT} WHERE action_id = ?`)
        .get(actionId) as WorkflowStepApprovalRecord | undefined) ?? null
    );
  }

  getLatestStepApproval(runId: string, stepId: string): WorkflowStepApprovalRecord | null {
    return (
      (this.sqlite
        .prepare(
          `${APPROVAL_SELECT} WHERE run_id = ? AND step_id = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(runId, stepId) as WorkflowStepApprovalRecord | undefined) ?? null
    );
  }

  listOpenStepApprovals(): WorkflowStepApprovalRecord[] {
    return this.sqlite
      .prepare(`${APPROVAL_SELECT} WHERE outcome IS NULL ORDER BY rowid ASC`)
      .all() as WorkflowStepApprovalRecord[];
  }

  settleStepApproval(
    actionId: string,
    outcome: WorkflowStepApprovalOutcome,
    settledAt: string = nowIso(),
  ): boolean {
    return (
      this.sqlite
        .prepare(
          `UPDATE automation_step_approvals SET outcome = ?, settled_at = ?
           WHERE action_id = ? AND outcome IS NULL`,
        )
        .run(outcome, settledAt, actionId).changes === 1
    );
  }
}
