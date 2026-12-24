import crypto from "node:crypto";
import type { ToroDatabase } from "../db/client.js";
import { newId } from "../utils/ids.js";
import type { Attempt, Automation, Claim, Definition, Dispatch, Outcome, Run, RunStatus, RunStore } from "./contracts.js";

/** Automatic retries after transient failures and crashes together; a manual retry starts a new budget. */
export const MAX_RETRIES = 4;
/** Doubles with each retry, then jitter takes off up to half. */
export const RETRY_BASE_MS = 60_000;
/** A dispatch the queue accepted but nobody claimed is handed out again after this long. */
export const REDELIVERY_MS = 5 * 60_000;
/** Steps and results are short codes: anything longer is probably document content. */
const MAX_NOTE_LENGTH = 500;

const ACTIVE: readonly RunStatus[] = ["queued", "running", "waiting_for_login", "waiting_for_approval"];

export class AutomationNotFoundError extends Error {
  readonly statusCode = 404;
}

/** The request does not fit the current state: a stale revision, a paused automation, a finished run. */
export class AutomationConflictError extends Error {
  readonly statusCode = 409;
}

/** The worker no longer owns the run, so nothing it reports is stored. */
export class ClaimLostError extends Error {
  constructor(runId: string) {
    super(`Claim lost: ${runId}`);
  }
}

const AUTOMATION_SQL = `
  SELECT a.id, a.revision, a.enabled, a.retired, a.next_at AS nextAt,
    v.name, v.handler, v.handler_version AS version, v.parameters_json AS parametersJson,
    v.trigger_json AS triggerJson, v.mode
  FROM automations a JOIN automation_revisions v ON v.automation_id = a.id AND v.revision = a.revision`;

const RUN_SQL = `
  SELECT id, automation_id AS automationId, revision, event_key AS eventKey, preview, status, attempts,
    step, result, created_at AS createdAt, updated_at AS updatedAt
  FROM automation_runs`;

/** Pause holds a run and an edit or a retirement invalidates it. Previews the owner asked for ignore a pause. */
const RUNNABLE_SQL = `a.retired = 0 AND a.revision = r.revision AND (a.enabled = 1 OR r.while_disabled = 1)`;

type AutomationRecord = Omit<Automation, "enabled" | "retired" | "parameters" | "trigger"> &
  { enabled: number; retired: number; parametersJson: string; triggerJson: string };
type RunRecord = Omit<Run, "preview"> & { preview: number };

function toAutomation({ parametersJson, triggerJson, ...row }: AutomationRecord): Automation {
  return {
    ...row,
    enabled: row.enabled === 1,
    retired: row.retired === 1,
    parameters: JSON.parse(parametersJson) as Automation["parameters"],
    trigger: JSON.parse(triggerJson) as Automation["trigger"],
  };
}

function toRun(row: RunRecord): Run {
  return { ...row, preview: row.preview === 1 };
}

/** One spelling per instant, so times compare as text. Throws on an unreadable date. */
function utc(value: string): string {
  return new Date(value).toISOString();
}

/**
 * Automations, their runs and the outbox, in Toro's database. Every change is one IMMEDIATE
 * transaction (a savepoint inside the caller's), so several processes can share the file.
 * Definitions must come validated from the registry.
 */
export class AutomationStore implements RunStore {
  constructor(
    private readonly database: ToroDatabase,
    private readonly now: () => number = Date.now
  ) {}

  list(): Automation[] {
    return (this.prepare(`${AUTOMATION_SQL} ORDER BY a.rowid`).all() as AutomationRecord[]).map(toAutomation);
  }

  get(id: string): Automation {
    const row = this.prepare(`${AUTOMATION_SQL} WHERE a.id = ?`).get(id) as AutomationRecord | undefined;
    if (!row) throw new AutomationNotFoundError(`Automation not found: ${id}`);
    return toAutomation(row);
  }

  /** New automations start disabled. */
  create(def: Definition, nextAt: string | null): Automation {
    return this.write(() => {
      const id = newId("auto");
      const ts = this.iso();
      this.prepare(`INSERT INTO automations (id, revision, next_at, created_at, updated_at) VALUES (?, 1, ?, ?, ?)`)
        .run(id, nextAt && utc(nextAt), ts, ts);
      this.insertRevision(id, 1, def);
      return this.get(id);
    });
  }

  /** Saves a new revision, cancels the work of the old one and disables the automation until it is resumed. */
  update(id: string, revision: number, def: Definition, nextAt: string | null): Automation {
    return this.write(() => {
      this.current(id, revision);
      this.insertRevision(id, revision + 1, def);
      this.prepare(`UPDATE automations SET revision = ?, enabled = 0, next_at = ?, updated_at = ? WHERE id = ?`)
        .run(revision + 1, nextAt && utc(nextAt), this.iso(), id);
      this.invalidate(id, "edited");
      return this.get(id);
    });
  }

  setState(id: string, revision: number, state: "pause" | "resume" | "retire", nextAt?: string | null): Automation {
    return this.write(() => {
      const config = this.get(id);
      if (config.revision === revision && config.retired && state === "retire") return config;
      this.current(id, revision);
      if (state !== "retire" && config.enabled === (state === "resume")) return config;

      const next = state === "retire" ? null : nextAt === undefined ? config.nextAt : nextAt && utc(nextAt);
      this.prepare(`UPDATE automations SET enabled = ?, retired = ?, next_at = ?, updated_at = ? WHERE id = ?`)
        .run(state === "resume" ? 1 : 0, state === "retire" ? 1 : 0, next, this.iso(), id);
      if (state === "retire") this.invalidate(id, "retired");
      else if (state === "pause") this.hold(id);
      else this.requeue(id);
      return this.get(id);
    });
  }

  /** Newest first. */
  history(id: string, limit = 20): Run[] {
    this.get(id);
    return (this.prepare(`${RUN_SQL} WHERE automation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(id, limit) as RunRecord[]).map(toRun);
  }

  attempts(runId: string): Attempt[] {
    return this.prepare(`SELECT number, started_at AS startedAt, finished_at AS finishedAt, outcome, result
      FROM automation_attempts WHERE run_id = ? ORDER BY number`).all(runId) as Attempt[];
  }

  run(id: string): Run {
    const row = this.prepare(`${RUN_SQL} WHERE id = ?`).get(id) as RunRecord | undefined;
    if (!row) throw new AutomationNotFoundError(`Automation run not found: ${id}`);
    return toRun(row);
  }

  /**
   * One run per event key: a repeated event returns the run it already has, whatever its state.
   * `preview` marks an owner's request and works while disabled. In preview mode every run is a
   * preview, but triggers still need the automation enabled. `review` stores the run for the owner
   * without starting it.
   */
  admit(id: string, revision: number, eventKey: string, options: { preview?: boolean; review?: string } = {}): Run {
    return this.write(() => {
      const config = this.get(id);
      this.checkRevision(config, revision);
      if (!eventKey) throw new Error("An automation run needs an event key");
      const existing = this.prepare(`${RUN_SQL} WHERE automation_id = ? AND event_key = ?`)
        .get(id, eventKey) as RunRecord | undefined;
      if (existing) return toRun(existing);
      const requested = options.preview === true;
      this.checkOpen(config, requested);

      const runId = newId("run");
      const ts = this.iso();
      const review = options.review === undefined ? null : options.review.slice(0, MAX_NOTE_LENGTH);
      this.prepare(`
        INSERT INTO automation_runs
          (id, automation_id, revision, event_key, preview, while_disabled, status, result, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(runId, id, revision, eventKey, requested || config.mode === "preview" ? 1 : 0, requested ? 1 : 0,
        review === null ? "queued" : "review", review, ts, ts);
      if (review === null) this.enqueue(runId);
      return this.run(runId);
    });
  }

  /**
   * Moves the calendar past `due` and admits its run in the same transaction. Null when there is
   * nothing to do: skipped, paused, edited, or another process already advanced it.
   */
  advance(id: string, revision: number, due: string, nextAt: string | null, skip: boolean): Run | null {
    return this.write(() => {
      const config = this.get(id);
      const instant = utc(due);
      const next = nextAt && utc(nextAt);
      if (next && next <= instant) throw new Error(`The occurrence after ${instant} cannot be ${next}`);
      if (config.revision !== revision || !config.enabled || config.nextAt !== instant) return null;
      this.prepare(`UPDATE automations SET next_at = ?, updated_at = ? WHERE id = ?`).run(next, this.iso(), id);
      // Coalesce a backlog while the worker is busy. Keep the oldest missed occurrence.
      const queued = this.prepare(`SELECT 1 FROM automation_runs WHERE automation_id = ?
        AND status = 'queued' AND event_key LIKE 'cron:%' LIMIT 1`).get(id);
      return skip || queued ? null : this.admit(id, revision, `cron:${instant}`);
    });
  }

  /** Stops unfinished work or dismisses a review. A finished or uncertain run stays as it is. */
  cancel(runId: string): Run {
    return this.write(() => {
      const { status, result } = this.run(runId);
      if (status === "waiting_for_approval" && this.transmissionStarted(runId)) return this.run(runId);
      if ((ACTIVE.includes(status) || status === "review") && this.stopTaskEffect(runId)) return this.run(runId);
      if (ACTIVE.includes(status)) this.settle(runId, "cancelled", "cancelled");
      else if (status === "review") this.settle(runId, "cancelled", result);
      return this.run(runId);
    });
  }

  /** Remove the dispatch inside the same transaction used to claim it. */
  pauseQueued(runId: string): void {
    this.write(() => {
      if (this.run(runId).status !== "queued") throw new AutomationConflictError("Run already started.");
      this.settle(runId, "review", "workflow_paused");
    });
  }

  /** Puts the same run back in the queue from its last checkpoint. Never one whose effect may have happened. */
  retry(runId: string): Run {
    return this.write(() => {
      const run = this.run(runId);
      if (run.status !== "failed" && run.status !== "review") {
        throw new AutomationConflictError(`A run in state ${run.status} cannot be retried`);
      }
      const config = this.get(run.automationId);
      this.checkRevision(config, run.revision);
      if (config.handler === "workflow" && this.hasTable("automation_run_inputs") &&
        this.prepare("SELECT 1 FROM automation_run_inputs WHERE run_id=? AND status='pending'").get(runId)) {
        throw new AutomationConflictError("Answer the pending workflow question before continuing.");
      }
      this.checkOpen(config, this.prepare(`SELECT while_disabled FROM automation_runs WHERE id = ?`)
        .pluck().get(runId) === 1);
      this.prepare(`UPDATE automation_runs SET retries = 0 WHERE id = ?`).run(runId);
      this.settle(runId, "queued", run.result);
      return this.run(runId);
    });
  }

  /** Takes back runs whose worker died. A valid lease is left alone: it may belong to another process. */
  recover(): void {
    this.write(() => {
      const expired = this.prepare(`SELECT id FROM automation_runs WHERE status = 'running' AND lease_until <= ?`)
        .pluck().all(this.iso()) as string[];
      for (const id of expired) {
        if (!this.stopWorkflowEffect(id)) this.retryLater(id, "lease_expired", "lease_expired");
      }
    });
  }

  due(limit: number): Dispatch[] {
    return this.prepare(`
      SELECT d.run_id AS runId, d.id AS dispatchId FROM automation_dispatches d
      JOIN automation_runs r ON r.id = d.run_id JOIN automations a ON a.id = r.automation_id
      WHERE d.available_at <= ? AND ${RUNNABLE_SQL}
      ORDER BY d.available_at, d.rowid LIMIT ?
    `).all(this.iso(), limit) as Dispatch[];
  }

  /** The queue has it. Does nothing if a worker already claimed it. */
  dispatched(item: Dispatch): void {
    this.prepare(`UPDATE automation_dispatches SET dispatched_at = ?, available_at = ? WHERE run_id = ? AND id = ?`)
      .run(this.iso(), this.iso(REDELIVERY_MS), item.runId, item.dispatchId);
  }

  /**
   * Null for a duplicate delivery or work that must not start now. The lease is fixed, so the
   * runner's timeout must be shorter.
   */
  claim(
    item: Dispatch,
    leaseMs: number,
    browserLeaseMs?: number,
    usesBrowser?: (handler: string, version: number, parameters: Automation["parameters"]) => boolean
  ): Claim | null {
    return this.write(() => {
      const found = this.prepare(`
        SELECT r.automation_id FROM automation_dispatches d
        JOIN automation_runs r ON r.id = d.run_id JOIN automations a ON a.id = r.automation_id
        WHERE d.run_id = ? AND d.id = ? AND r.status = 'queued' AND ${RUNNABLE_SQL}
      `).pluck().get(item.runId, item.dispatchId) as string | undefined;
      if (found === undefined) return null;

      const config = this.get(found);
      const browser = usesBrowser ? usesBrowser(config.handler, config.version, config.parameters) : config.handler === "browser_task";
      const duration = browser ? browserLeaseMs ?? leaseMs : leaseMs;
      const token = crypto.randomUUID();
      const ts = this.iso();
      this.prepare(`DELETE FROM automation_dispatches WHERE run_id = ?`).run(item.runId);
      this.prepare(`
        UPDATE automation_runs SET status = 'running', attempts = attempts + 1, claim_token = ?, lease_until = ?,
          updated_at = ? WHERE id = ?
      `).run(token, this.iso(duration), ts, item.runId);
      const run = this.run(item.runId);
      this.prepare(`INSERT INTO automation_attempts (run_id, number, started_at) VALUES (?, ?, ?)`)
        .run(run.id, run.attempts, ts);
      return { config, run, token };
    });
  }

  /** False as soon as the run is paused, cancelled, edited or retired, or its lease ends. */
  owns(claim: Claim): boolean {
    return this.prepare(`SELECT 1 FROM automation_runs WHERE id = ? AND claim_token = ? AND lease_until > ?`)
      .get(claim.run.id, claim.token, this.iso()) !== undefined;
  }

  checkpoint(claim: Claim, step: string): void {
    if (step.length > MAX_NOTE_LENGTH) throw new RangeError("Checkpoint too long");
    const { changes } = this.prepare(`
      UPDATE automation_runs SET step = ?, updated_at = ? WHERE id = ? AND claim_token = ? AND lease_until > ?
    `).run(step, this.iso(), claim.run.id, claim.token, this.iso());
    if (changes === 0) throw new ClaimLostError(claim.run.id);
  }

  finish(claim: Claim, outcome: Outcome): void {
    this.write(() => {
      if (!this.owns(claim)) throw new ClaimLostError(claim.run.id);
      const result = outcome.result.slice(0, MAX_NOTE_LENGTH);
      if ((outcome.status === "transient" || outcome.status === "uncertain") && this.stopWorkflowEffect(claim.run.id)) return;
      if (outcome.status === "transient") this.retryLater(claim.run.id, "transient", result);
      else this.settle(claim.run.id, outcome.status, result);
    });
  }

  resolve(
    runId: string,
    expected: "waiting_for_login" | "waiting_for_approval",
    status: RunStatus,
    result: string
  ): boolean {
    if (status === "running") throw new Error("Only a claim starts a run");
    return this.write(() => {
      const current = this.prepare(`SELECT status FROM automation_runs WHERE id = ?`).pluck().get(runId);
      if (current !== expected) return false;
      this.settle(runId, status, result.slice(0, MAX_NOTE_LENGTH));
      return true;
    });
  }

  /** Takes the claim or the dispatch away and stores the new state. "queued" adds a fresh dispatch. */
  private settle(
    runId: string,
    status: Exclude<RunStatus, "running">,
    result: string | null,
    { attempt = status as string, delayMs = 0 } = {}
  ): void {
    const ts = this.iso();
    this.prepare(`
      UPDATE automation_attempts SET finished_at = ?, outcome = ?, result = ? WHERE run_id = ? AND finished_at IS NULL
    `).run(ts, attempt, result, runId);
    this.prepare(`
      UPDATE automation_runs SET status = ?, result = ?, claim_token = NULL, lease_until = NULL, updated_at = ?
      WHERE id = ?
    `).run(status, result, ts, runId);
    if (status === "queued") this.enqueue(runId, delayMs);
    else this.prepare(`DELETE FROM automation_dispatches WHERE run_id = ?`).run(runId);
    if (status === "cancelled" && this.hasTable("automation_run_inputs")) {
      this.prepare("UPDATE automation_run_inputs SET status='cancelled' WHERE run_id=? AND status='pending'").run(runId);
    }
  }

  private retryLater(runId: string, attempt: string, result: string): void {
    const { changes } = this.prepare(`UPDATE automation_runs SET retries = retries + 1 WHERE id = ? AND retries < ?`)
      .run(runId, MAX_RETRIES);
    if (changes === 0) return this.settle(runId, "failed", result, { attempt });
    const retries = this.prepare(`SELECT retries FROM automation_runs WHERE id = ?`).pluck().get(runId) as number;
    const delayMs = Math.round(RETRY_BASE_MS * 2 ** (retries - 1) * (1 - Math.random() / 2));
    this.settle(runId, "queued", result, { attempt, delayMs });
  }

  /** A new id each time: whatever the queue still holds for the run can no longer be claimed. */
  private enqueue(runId: string, delayMs = 0): void {
    this.prepare(`
      INSERT INTO automation_dispatches (run_id, id, available_at, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (run_id) DO UPDATE SET id = excluded.id, available_at = excluded.available_at,
        dispatched_at = NULL, created_at = excluded.created_at
    `).run(runId, newId("dsp"), this.iso(delayMs), this.iso());
  }

  /** Pause: running work goes back to the queue, where nothing is handed out until the resume. */
  private hold(id: string): void {
    const running = this.prepare(`
      SELECT id FROM automation_runs WHERE automation_id = ? AND status = 'running' AND while_disabled = 0
    `).pluck().all(id) as string[];
    for (const runId of running) {
      if (!this.stopWorkflowEffect(runId)) this.settle(runId, "queued", "paused", { attempt: "paused" });
    }
  }

  /** Resume: the queue may have dropped deliveries refused during the pause. Pending backoffs keep their time. */
  private requeue(id: string): void {
    const delivered = this.prepare(`
      SELECT d.run_id FROM automation_dispatches d JOIN automation_runs r ON r.id = d.run_id
      WHERE r.automation_id = ? AND d.dispatched_at IS NOT NULL ORDER BY d.rowid
    `).pluck().all(id) as string[];
    for (const runId of delivered) this.enqueue(runId);
  }

  private invalidate(id: string, reason: "edited" | "retired"): void {
    if (this.hasTable("automation_run_inputs")) {
      const reviews = this.prepare(`SELECT r.id FROM automation_runs r JOIN automation_revisions v
        ON v.automation_id=r.automation_id AND v.revision=r.revision
        WHERE r.automation_id=? AND r.status='review' AND v.handler='workflow'`).pluck().all(id) as string[];
      for (const runId of reviews) this.settle(runId, "cancelled", reason);
    }
    const active = this.prepare(`
      SELECT id FROM automation_runs WHERE automation_id = ? AND status IN (SELECT value FROM json_each(?))
    `).pluck().all(id, JSON.stringify(ACTIVE)) as string[];
    for (const runId of active) {
      if (!this.transmissionStarted(runId) && !this.stopTaskEffect(runId)) this.settle(runId, "cancelled", reason, { attempt: reason });
    }
  }

  /** A cancellation fences the worker. It cannot say that the provider never received an in-flight action. */
  private stopWorkflowEffect(runId: string): boolean {
    if (!this.hasTable("automation_workflow_reconciliations")) return false;
    const interrupted = this.prepare(`UPDATE automation_run_steps SET status='uncertain', finished_at=?,
      error_code='delivery_uncertain', error_message='Check the destination before taking further action.'
      WHERE run_id=? AND external_effect=1 AND status='running'`).run(this.iso(), runId);
    if (!interrupted.changes) return false;
    this.settle(runId, "uncertain", "delivery_uncertain");
    return true;
  }

  private stopTaskEffect(runId: string): boolean {
    if (this.stopWorkflowEffect(runId)) return true;
    if (!this.hasTable("automation_task_effects")) return false;
    const ts = this.iso();
    this.prepare(`UPDATE automation_task_effects SET state='superseded', settled_at=?
      WHERE run_id=? AND state IN ('proposed','approved')`).run(ts,runId);
    this.prepare(`UPDATE automation_task_effects SET state='uncertain', settled_at=?
      WHERE run_id=? AND state='claimed'`).run(ts,runId);
    if (!this.prepare("SELECT 1 FROM automation_task_effects WHERE run_id=? AND state='uncertain'").get(runId)) return false;
    this.settle(runId, "uncertain", "outcome_unverified");
    return true;
  }

  /** After handoff only the transport or restart reconciliation can say how it ended. */
  private transmissionStarted(runId: string): boolean {
    if (this.hasTable("automation_deliveries")) {
      const generic = this.prepare(`
        SELECT 1 FROM automation_deliveries d LEFT JOIN pending_actions a ON a.id = d.action_id
        WHERE d.run_id = ? AND (
          d.state IN ('sending', 'uncertain')
          OR (d.state = 'proposed' AND d.action_id IS NOT NULL AND (a.id IS NULL OR a.status IN ('approved', 'executed', 'failed')))
        )
      `).get(runId);
      if (generic) return true;
    }
    if (this.hasTable("automation_bill_approvals")) {
      const legacy = this.prepare(`
        SELECT 1 FROM automation_bill_approvals l LEFT JOIN pending_actions a ON a.id = l.action_id
        WHERE l.run_id = ? AND l.outcome IS NULL AND (a.id IS NULL OR a.status IN ('approved', 'executed', 'failed'))
      `).get(runId);
      if (legacy) return true;
    }
    if (this.hasTable("automation_task_effects")) {
      const taskEffect = this.prepare(`
        SELECT 1 FROM automation_task_effects WHERE run_id = ? AND state = 'uncertain'
      `).get(runId);
      if (taskEffect) return true;
    }
    return false;
  }

  private hasTable(name: string): boolean {
    return this.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  }

  private insertRevision(id: string, revision: number, def: Definition): void {
    this.prepare(`
      INSERT INTO automation_revisions
        (automation_id, revision, name, handler, handler_version, parameters_json, trigger_json, mode, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, revision, def.name, def.handler, def.version, JSON.stringify(def.parameters),
      JSON.stringify(def.trigger), def.mode, this.iso());
  }

  private current(id: string, revision: number): void {
    const config = this.get(id);
    this.checkRevision(config, revision);
    if (config.retired) throw new AutomationConflictError(`Automation retired: ${id}`);
  }

  private checkRevision(config: Automation, revision: number): void {
    if (config.revision !== revision) {
      throw new AutomationConflictError(`Automation ${config.id} is at revision ${config.revision}, not ${revision}`);
    }
  }

  private checkOpen(config: Automation, whileDisabled: boolean): void {
    if (config.retired) throw new AutomationConflictError(`Automation retired: ${config.id}`);
    if (!config.enabled && !whileDisabled) throw new AutomationConflictError(`Automation disabled: ${config.id}`);
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }

  private prepare(sql: string) {
    return this.database.sqlite.prepare(sql);
  }

  private write<T>(work: () => T): T {
    return this.database.sqlite.transaction(work).immediate();
  }
}
