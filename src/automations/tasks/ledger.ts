import { createHash } from "node:crypto";
import type { ToroDatabase } from "../../db/client.js";
import { newId } from "../../utils/ids.js";
import type { Execution } from "../contracts.js";
import { mask } from "./text.js";
import {
  TaskChanged, TaskError, type BudgetMode, type EffectKind, type EffectState, type EffectView, type Fact,
  type FactSource, type Pending, type TaskKind, type TaskView, type Value,
} from "./types.js";

export interface Task {
  runId: string;
  kind: TaskKind;
  goal: string;
  revision: number;
  phase: string;
  mode: BudgetMode | null;
  note: string | null;
  pending: Pending | null;
  outcome: Record<string, Value> | null;
}
export interface Effect extends EffectView {
  runId: string;
  revision: number;
  /** Tells two effects of one kind apart, such as the legs of a journey */
  scope: string;
  /** References that the provider already showed before the submission */
  baseline: string[];
  checks: number;
}
export interface EffectDraft {
  kind: EffectKind;
  scope: string;
  origin: string;
  /** Full account used only for the digest. The ledger and owner view get its mask. */
  account: string;
  /** Private details of the exact target, such as a customer record or form destination. */
  binding?: string;
  payload: Record<string, Value>;
  /** Identifies the real-world purchase, case or invoice, whoever asks for it */
  business: string;
  ttlMs: number;
}

/** Key order must not change a hash. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, v]) => `${JSON.stringify(key)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
export const digest = (value: unknown) =>
  createHash("sha256").update(typeof value === "string" ? value : canonical(value)).digest("hex");

const effectHash = (runId: string, revision: number, expiresAt: string, draft: EffectDraft) =>
  digest({ runId, revision, expiresAt, draft });

const TASK_SQL = `SELECT run_id AS runId, kind, goal, revision, phase, budget_mode AS mode, note,
  pending_json AS pending, outcome_json AS outcome FROM automation_tasks`;
const EFFECT_SQL = `SELECT id, run_id AS runId, revision, kind, scope, origin, account, payload_json AS payload, hash,
  state, baseline_json AS baseline, checks, reference, expires_at AS expiresAt FROM automation_task_effects`;

type Raw<T, K extends keyof T> = Omit<T, K> & Record<K, string>;

/** Every change is one IMMEDIATE transaction, a savepoint inside the caller's. */
export class TaskLedger {
  constructor(private readonly database: ToroDatabase, private readonly now: () => number) {}

  write<T>(work: () => T): T {
    return this.database.sqlite.transaction(work).immediate();
  }
  private prepare(sql: string) {
    return this.database.sqlite.prepare(sql);
  }
  private iso(offsetMs = 0) {
    return new Date(this.now() + offsetMs).toISOString();
  }

  create(runId: string, requestId: string, kind: TaskKind, goal: string, facts: Fact[]): void {
    const ts = this.iso();
    this.prepare(`INSERT INTO automation_tasks (run_id, request_id, kind, goal, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(runId, requestId, kind, goal, ts, ts);
    for (const fact of facts) this.setFact(runId, fact);
  }

  runOf(requestId: string): string | undefined {
    return this.prepare("SELECT run_id FROM automation_tasks WHERE request_id = ?").pluck().get(requestId) as string | undefined;
  }

  find(runId: string): Task | null {
    const row = this.prepare(`${TASK_SQL} WHERE run_id = ?`).get(runId) as
      (Omit<Task, "pending" | "outcome"> & { pending: string | null; outcome: string | null }) | undefined;
    return row ? {
      ...row,
      pending: row.pending === null ? null : JSON.parse(row.pending) as Pending,
      outcome: row.outcome === null ? null : JSON.parse(row.outcome) as Task["outcome"],
    } : null;
  }

  get(runId: string): Task {
    const task = this.find(runId);
    if (!task) throw new TaskError(404, "Attività non trovata.");
    return task;
  }

  waitingForBrowser(): string[] {
    return this.prepare(`SELECT run_id FROM automation_tasks WHERE json_extract(pending_json, '$.kind') = 'browser'
      ORDER BY updated_at`).pluck().all() as string[];
  }

  update(runId: string, change: Partial<Pick<Task, "phase" | "mode" | "note" | "pending" | "outcome">>): void {
    const columns: Record<string, unknown> = { updated_at: this.iso() };
    if (change.phase !== undefined) columns.phase = change.phase;
    if (change.mode !== undefined) columns.budget_mode = change.mode;
    if (change.note !== undefined) columns.note = change.note;
    if (change.pending !== undefined) columns.pending_json = change.pending && JSON.stringify(change.pending);
    if (change.outcome !== undefined) columns.outcome_json = change.outcome && JSON.stringify(change.outcome);
    this.prepare(`UPDATE automation_tasks SET ${Object.keys(columns).map((name) => `${name} = ?`).join(", ")}
      WHERE run_id = ?`).run(...Object.values(columns), runId);
  }

  /** Whatever the owner sees next gets a new number, so an answer to the previous state cannot apply. */
  bump(runId: string): number {
    return this.prepare("UPDATE automation_tasks SET revision = revision + 1, updated_at = ? WHERE run_id = ? RETURNING revision")
      .pluck().get(this.iso(), runId) as number;
  }

  /** The worker acts only on the revision it started from. */
  assertRevision(runId: string, revision: number): void {
    if (this.get(runId).revision !== revision) throw new TaskChanged("The task has a newer revision");
  }

  // ---- Facts ----

  facts(runId: string): Fact[] {
    return (this.prepare(`SELECT name, value_json AS value, source, evidence FROM automation_task_facts
      WHERE run_id = ? ORDER BY rowid`).all(runId) as Raw<Fact, "value">[])
      .map((row) => ({ ...row, value: JSON.parse(row.value) as Value }));
  }
  setFact(runId: string, { name, value, source, evidence }: Fact): void {
    this.prepare(`INSERT INTO automation_task_facts (run_id, name, value_json, source, evidence) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (run_id, name) DO UPDATE SET value_json = excluded.value_json, source = excluded.source,
        evidence = excluded.evidence`).run(runId, name, JSON.stringify(value), source satisfies FactSource, evidence);
  }
  dropFacts(runId: string, names: string[]): void {
    this.prepare(`DELETE FROM automation_task_facts WHERE run_id = ? AND name IN (SELECT value FROM json_each(?))`)
      .run(runId, JSON.stringify(names));
  }

  // ---- Effects ----

  private toEffect(row: unknown): Effect {
    const { payload, baseline, ...rest } = row as Raw<Effect, "payload" | "baseline">;
    return { ...rest, payload: JSON.parse(payload) as Effect["payload"], baseline: JSON.parse(baseline) as string[] };
  }
  effects(runId: string): Effect[] {
    return this.prepare(`${EFFECT_SQL} WHERE run_id = ? ORDER BY rowid`).all(runId).map((row) => this.toEffect(row));
  }
  effect(id: string): Effect {
    return this.toEffect(this.prepare(`${EFFECT_SQL} WHERE id = ?`).get(id));
  }
  latest(runId: string, kind: EffectKind, scope: string): Effect | undefined {
    return this.effects(runId).filter((effect) => effect.kind === kind && effect.scope === scope).at(-1);
  }

  /** Another run's effect on the same real-world thing, whatever the owner acknowledged there. */
  elsewhere(runId: string, business: string): Effect[] {
    return this.prepare(`${EFFECT_SQL} WHERE run_id <> ? AND (business_key = ? OR substr(business_key, 1, ?) = ?)
      AND state IN ('claimed', 'verified', 'uncertain')`)
      .all(runId, business, business.length + 1, `${business}|`).map((row) => this.toEffect(row));
  }

  propose(runId: string, revision: number, draft: EffectDraft): Effect {
    const id = newId("eff");
    const expiresAt = this.iso(draft.ttlMs);
    this.prepare(`INSERT INTO automation_task_effects (id, run_id, revision, kind, scope, origin, account, payload_json,
      hash, business_key, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`)
      .run(id, runId, revision, draft.kind, draft.scope, draft.origin, mask(draft.account), JSON.stringify(draft.payload),
        effectHash(runId, revision, expiresAt, draft), draft.business, this.iso(), expiresAt);
    return this.effect(id);
  }

  /** Unused approvals belong to the previous revision, including permission to save a draft. */
  supersede(runId: string): void {
    this.prepare(`UPDATE automation_task_effects SET state = 'superseded', settled_at = ? WHERE run_id = ?
      AND state IN ('proposed', 'approved')`).run(this.iso(), runId);
  }

  decide(effect: Effect, state: "approved" | "rejected"): void {
    this.prepare(`UPDATE automation_task_effects SET state = ?, approved_at = ? WHERE id = ? AND state = 'proposed'`)
      .run(state, state === "approved" ? this.iso() : null, effect.id);
  }

  expired(effect: Effect): boolean {
    return effect.expiresAt <= this.iso();
  }

  matches(effect: Effect, draft: EffectDraft): boolean {
    return effect.hash === effectHash(effect.runId, effect.revision, effect.expiresAt, draft);
  }

  /**
   * Spends the owner's approval, once, right before the submission. It fails unless the run is still ours, nothing
   * the owner reviewed has changed and nobody else has sent the same thing. A crash from here on leads to
   * reconciliation, never to a second submission.
   */
  claim(ctx: Execution, revision: number, effect: Effect, draft: EffectDraft, baseline: string[]): Effect {
    return this.write(() => {
      ctx.guard();
      this.assertRevision(ctx.run.id, revision);
      if (!this.matches(effect, draft) || this.prepare(`SELECT 1 FROM automation_task_effects
        WHERE business_key = ? AND state IN ('claimed', 'verified', 'uncertain')`).get(draft.business)) {
        throw new TaskChanged("The reviewed payload or its history has changed");
      }
      const { changes } = this.prepare(`UPDATE automation_task_effects SET state = 'claimed', claimed_at = ?,
        baseline_json = ? WHERE id = ? AND run_id = ? AND hash = ? AND state = 'approved' AND revision = ? AND expires_at > ?`)
        .run(this.iso(), JSON.stringify(baseline), effect.id, ctx.run.id, effect.hash, revision, this.iso());
      if (changes !== 1) throw new TaskChanged("The approval can no longer be used");
      return this.effect(effect.id);
    });
  }

  /** The owner personally does what follows, such as paying. Recorded before the page changes hands. */
  entrust(ctx: Execution, revision: number, draft: EffectDraft): Effect {
    return this.write(() => {
      ctx.guard();
      this.assertRevision(ctx.run.id, revision);
      const { id } = this.propose(ctx.run.id, revision, draft);
      this.prepare("UPDATE automation_task_effects SET state = 'claimed', claimed_at = ? WHERE id = ?").run(this.iso(), id);
      return this.effect(id);
    });
  }

  /** Not tied to the claim on the run: what happened outside must be recorded even after a cancellation. */
  settle(effect: Effect, state: Extract<EffectState, "verified" | "uncertain" | "void">, reference: string | null = null): void {
    this.prepare(`UPDATE automation_task_effects SET state = ?, reference = coalesce(?, reference), settled_at = ?
      WHERE id = ? AND state IN ('claimed', 'uncertain')`).run(state, reference, this.iso(), effect.id);
  }
  /** Counts read-only checks of the provider's history. */
  checked(effect: Effect): number {
    return this.prepare("UPDATE automation_task_effects SET checks = checks + 1 WHERE id = ? RETURNING checks")
      .pluck().get(effect.id) as number;
  }

  // ---- Reviews and documents ----

  reviews(runId: string): TaskView["reviews"] {
    return this.prepare(`SELECT checkpoint, outcome, source, note FROM automation_task_reviews WHERE run_id = ?
      ORDER BY rowid`).all(runId) as TaskView["reviews"];
  }
  review(runId: string, checkpoint: string, inputHash: string): string | undefined {
    return this.prepare(`SELECT outcome FROM automation_task_reviews WHERE run_id = ? AND checkpoint = ? AND input_hash = ?`)
      .pluck().get(runId, checkpoint, inputHash) as string | undefined;
  }
  saveReview(runId: string, checkpoint: string, inputHash: string, outcome: string, source: "ai" | "owner", note: string | null): void {
    this.prepare(`INSERT INTO automation_task_reviews VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (run_id, checkpoint, input_hash) DO UPDATE SET outcome = excluded.outcome, source = excluded.source,
        note = excluded.note, created_at = excluded.created_at`)
      .run(runId, checkpoint, inputHash, outcome, source, note, this.iso());
  }

  saveDocument(runId: string, name: string, bytes: Buffer): string {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    this.prepare(`INSERT INTO automation_task_documents (id, run_id, name, sha256, bytes) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (run_id, sha256) DO NOTHING`).run(newId("doc"), runId, name, sha256, bytes);
    return this.prepare("SELECT id FROM automation_task_documents WHERE run_id = ? AND sha256 = ?")
      .pluck().get(runId, sha256) as string;
  }
  document(runId: string, id: string): { name: string; bytes: Buffer } | undefined {
    return this.prepare("SELECT name, bytes FROM automation_task_documents WHERE run_id = ? AND id = ?")
      .get(runId, id) as { name: string; bytes: Buffer } | undefined;
  }
}
