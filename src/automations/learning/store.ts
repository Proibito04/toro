import type Database from "better-sqlite3";
import type { ToroDatabase } from "../../db/client.js";
import { newId, nowIso } from "../../utils/ids.js";
import { maskAccount } from "../login/index.js";
import { AutomationConflictError, AutomationNotFoundError } from "../store.js";
import { siteAccountOf } from "../navigation/owner.js";
import { documentObjective, type DocumentObjective } from "./objective.js";
import type { SavedPage } from "./page.js";
import type { Provider } from "./provider.js";
import { validate, type Validation } from "./validate.js";
import { changeKind, compare, describe, TASK, workflowSchema, type Change, type Selection, type Wanted, type Workflow } from "./workflow.js";

export type Source = "teach" | "discovery" | "repair" | "answer" | "proposal";
export type Status = "candidate" | "active" | "superseded" | "rejected" | "stale" | "revoked";
export type Path = "adapter" | "replay" | "repair" | "discovery" | "teach";

export interface WorkflowRow {
  id: string;
  provider: string;
  account: string;
  adapter: string;
  task: string;
  activeVersion: string | null;
  paused: number;
  recovery: number;
  autoPromote: number;
  pending: "teach" | "learn" | null;
  pendingAutomation: string | null;
  pendingSelection: Selection | null;
}
export interface VersionRow {
  id: string;
  workflowId: string;
  number: number;
  parentId: string | null;
  source: Source;
  change: "first" | "selector" | "workflow";
  definition: Workflow;
  pages: SavedPage[];
  validation: Validation;
  runId: string | null;
  createdAt: string;
  status: Status;
}
export interface RunRow {
  runId: string;
  workflowId: string;
  versionId: string | null;
  path: Path;
  wanted: Wanted | null;
  draft: string | null;
}

const WORKFLOW_SQL = `SELECT id, provider, account, adapter, task, active_version AS activeVersion, paused, recovery,
  auto_promote AS autoPromote, pending, pending_automation AS pendingAutomation, pending_selection AS pendingSelection
  FROM automation_workflows`;
const VERSION_SQL = `SELECT v.id, v.workflow_id AS workflowId, v.number, v.parent_id AS parentId, v.source, v.change,
  v.definition_json AS definition, v.pages_json AS pages, v.validation_json AS validation, v.run_id AS runId,
  v.created_at AS createdAt,
  (SELECT d.status FROM automation_workflow_decisions d WHERE d.version_id = v.id ORDER BY d.id DESC LIMIT 1) AS status
  FROM automation_workflow_versions v`;

const conflict = (code: string) => new AutomationConflictError(code);

export class LearningStore {
  private readonly sqlite: Database.Database;

  constructor(database: Pick<ToroDatabase, "sqlite">) {
    this.sqlite = database.sqlite;
  }

  /** Checked before every step of a run that is using it. */
  isRevoked(versionId: string): boolean {
    return this.sqlite.prepare("SELECT status FROM automation_workflow_decisions WHERE version_id = ? ORDER BY id DESC LIMIT 1")
      .pluck().get(versionId) === "revoked";
  }

  private write<T>(work: () => T): T {
    return this.sqlite.transaction(work).immediate();
  }

  // ---- Workflows ----

  /** One per account, task and adapter revision. A new adapter starts without what the old one learned. */
  workflowFor(provider: Provider, account: string, task: string = TASK): WorkflowRow {
    return this.write(() => {
      const ts = nowIso();
      this.sqlite.prepare(`INSERT INTO automation_workflows (id, provider, account, task, adapter, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(newId("wfl"), provider.name, account, task, provider.revision, ts, ts);
      return this.sqlite.prepare(`${WORKFLOW_SQL} WHERE owner = 'owner' AND provider = ? AND account = ? AND task = ? AND adapter = ?`)
        .get(provider.name, account, task, provider.revision) as WorkflowRow;
    });
  }

  workflow(id: string): WorkflowRow {
    const row = this.sqlite.prepare(`${WORKFLOW_SQL} WHERE id = ?`).get(id) as WorkflowRow | undefined;
    if (!row) throw new AutomationNotFoundError("Workflow not found");
    return row;
  }

  workflows(): WorkflowRow[] {
    return this.sqlite.prepare(`${WORKFLOW_SQL} ORDER BY rowid`).all() as WorkflowRow[];
  }

  /** The site/account of a saved automation. The owner's page only knows a masked one. */
  automationAccount(automationId: string): { provider: string; account: string; objective: DocumentObjective | null } {
    const json = this.sqlite.prepare(`SELECT v.parameters_json FROM automations a
      JOIN automation_revisions v ON v.automation_id = a.id AND v.revision = a.revision
      WHERE a.id = ? AND a.retired = 0`).pluck().get(automationId) as string | undefined;
    if (!json) throw new AutomationNotFoundError("Automation not found");
    const params = JSON.parse(json);
    const ref = siteAccountOf(params);
    if (!ref) throw new AutomationNotFoundError("Automation has no configured site account");
    return { provider: ref.siteId, account: ref.account, objective: documentObjective(params) };
  }

  setFlag(id: string, flag: "paused" | "recovery" | "auto_promote", on: boolean): void {
    this.workflow(id);
    this.sqlite.prepare(`UPDATE automation_workflows SET ${flag} = ?, updated_at = ? WHERE id = ?`).run(on ? 1 : 0, nowIso(), id);
  }

  setPending(id: string, pending: "teach" | "learn" | null, automationId: string | null, selection: Selection | null): void {
    this.sqlite.prepare(`UPDATE automation_workflows SET pending = ?, pending_automation = ?, pending_selection = ?, updated_at = ?
      WHERE id = ?`).run(pending, pending && automationId, pending && selection, nowIso(), id);
  }

  endPending(id: string, pending: "teach" | "learn", automationId: string): void {
    // The run that answered a request must not cancel a newer one, or one of another automation.
    this.sqlite.prepare(`UPDATE automation_workflows SET pending = NULL, pending_automation = NULL,
      pending_selection = NULL, updated_at = ? WHERE id = ? AND pending = ? AND pending_automation = ?`)
      .run(nowIso(), id, pending, automationId);
  }

  // ---- Versions ----

  version(id: string): VersionRow {
    const row = this.versionRows("WHERE v.id = ?", id)[0];
    if (!row) throw new AutomationNotFoundError("Workflow version not found");
    return row;
  }

  versions(workflowId: string): VersionRow[] {
    return this.versionRows("WHERE v.workflow_id = ? ORDER BY v.number DESC", workflowId);
  }

  private versionRows(where: string, value: string): VersionRow[] {
    const rows = this.sqlite.prepare(`${VERSION_SQL} ${where}`).all(value) as (Omit<VersionRow, "definition" | "pages" | "validation">
      & { definition: string; pages: string; validation: string })[];
    return rows.map((row) => ({
      ...row, definition: JSON.parse(row.definition), pages: JSON.parse(row.pages), validation: JSON.parse(row.validation),
    }));
  }

  /**
   * Saves a new version for review. The same steps that already wait, or that are active, are not saved twice, so a
   * portal that changed shows up once however many documents it affects.
   */
  addCandidate(workflowId: string, input: {
    parentId: string | null; source: Source; definition: Workflow; pages: SavedPage[]; runId: string | null;
  }): VersionRow {
    return this.write(() => {
      const definition = workflowSchema.parse(input.definition);
      const parent = input.parentId ? this.version(input.parentId) : null;
      const json = JSON.stringify(definition);
      const known = this.versions(workflowId).find((version) =>
        JSON.stringify(version.definition) === json && ((version.status === "candidate" && version.parentId === input.parentId)
          || version.id === input.parentId));
      if (known) return known;
      const id = newId("wfv");
      const number = this.sqlite.prepare(`SELECT COALESCE(MAX(number), 0) + 1 FROM automation_workflow_versions WHERE workflow_id = ?`)
        .pluck().get(workflowId);
      this.sqlite.prepare(`INSERT INTO automation_workflow_versions
        (id, workflow_id, number, parent_id, source, change, definition_json, pages_json, validation_json, run_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, workflowId, number, input.parentId, input.source,
        changeKind(compare(parent?.definition ?? null, definition), !parent), json, JSON.stringify(input.pages),
        JSON.stringify(validate(definition, input.pages, parent?.pages ?? null)), input.runId, nowIso());
      this.decide(id, "candidate", "toro");
      return this.version(id);
    });
  }

  private decide(versionId: string, status: Status, actor: "toro" | "owner"): void {
    this.sqlite.prepare(`INSERT INTO automation_workflow_decisions (version_id, status, actor, created_at) VALUES (?, ?, ?, ?)`)
      .run(versionId, status, actor, nowIso());
  }

  /** False when another version became active since this one was made. It then waits for the owner as stale. */
  activate(versionId: string, actor: "toro" | "owner", acceptIncompatible = false): boolean {
    return this.write(() => {
      const version = this.version(versionId);
      const workflow = this.workflow(version.workflowId);
      if (version.status !== "candidate") throw conflict("not_a_candidate");
      if (version.definition.selection === null) throw conflict("open_question");
      if (workflow.task.includes(":") && !workflow.task.endsWith(":" + version.definition.selection)) {
        throw conflict("selection_changed");
      }
      if (!version.validation.passed) throw conflict("validation_failed");
      if (workflow.activeVersion !== version.parentId) {
        this.decide(versionId, "stale", "toro");
        return false;
      }
      if (version.validation.compatible === false && !acceptIncompatible) throw conflict("incompatible");
      if (workflow.activeVersion) this.decide(workflow.activeVersion, "superseded", actor);
      this.decide(versionId, "active", actor);
      this.point(workflow.id, versionId);
      return true;
    });
  }

  /** The owner allows it only for a repair that found the same control by another name. */
  mayPromote(workflow: WorkflowRow, version: VersionRow): boolean {
    return this.workflow(workflow.id).autoPromote === 1 && version.status === "candidate" && version.source === "repair"
      && version.change === "selector" && version.validation.passed && version.validation.compatible === true;
  }

  reject(versionId: string): void {
    this.write(() => {
      if (!["candidate", "stale"].includes(this.version(versionId).status)) throw conflict("not_a_candidate");
      this.decide(versionId, "rejected", "owner");
    });
  }

  supersede(versionId: string): void {
    this.decide(versionId, "superseded", "owner");
  }

  /** Back to the version that was active before, or to the original adapter. Repeats nothing. */
  rollback(workflowId: string, expected: string, unsafe: boolean): void {
    this.write(() => {
      const workflow = this.workflow(workflowId);
      if (workflow.activeVersion !== expected) throw conflict("version_changed");
      let { parentId } = this.version(expected);
      while (parentId && this.version(parentId).status === "revoked") parentId = this.version(parentId).parentId;
      this.decide(expected, unsafe ? "revoked" : "superseded", "owner");
      if (parentId) this.decide(parentId, "active", "owner");
      this.point(workflowId, parentId);
    });
  }

  private point(workflowId: string, versionId: string | null): void {
    this.sqlite.prepare(`UPDATE automation_workflows SET active_version = ?, updated_at = ? WHERE id = ?`).run(versionId, nowIso(), workflowId);
  }

  // ---- Runs ----

  run(runId: string): RunRow | null {
    const row = this.sqlite.prepare(`SELECT run_id AS runId, workflow_id AS workflowId, version_id AS versionId, path,
      wanted_json AS wanted, draft_json AS draft FROM automation_learning_runs WHERE run_id = ?`).get(runId) as
      (Omit<RunRow, "wanted"> & { wanted: string | null }) | undefined;
    return row ? { ...row, wanted: row.wanted ? JSON.parse(row.wanted) as Wanted : null } : null;
  }

  saveRun(runId: string, workflowId: string, versionId: string | null, path: Path): void {
    const ts = nowIso();
    this.sqlite.prepare(`INSERT INTO automation_learning_runs (run_id, workflow_id, version_id, path, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET version_id = excluded.version_id, path = excluded.path,
        outcome = NULL, failure = NULL, updated_at = excluded.updated_at`).run(runId, workflowId, versionId, path, ts, ts);
  }

  updateRun(runId: string, values: {
    wanted?: Wanted; draft?: string | null; path?: Path; lastStep?: string; alternative?: string;
    /** Null = a model was asked and did not say how much it cost */
    modelCalls?: number | null; tokens?: number | null;
  }): void {
    const columns = {
      wanted_json: values.wanted && JSON.stringify(values.wanted), draft_json: values.draft, path: values.path,
      last_step: values.lastStep, alternative: values.alternative, model_calls: values.modelCalls, tokens: values.tokens,
    };
    const set = Object.entries(columns).filter(([, value]) => value !== undefined);
    this.sqlite.prepare(`UPDATE automation_learning_runs SET ${[...set.map(([name]) => `${name} = ?`), "updated_at = ?"].join(", ")}
      WHERE run_id = ?`).run(...set.map(([, value]) => value), nowIso(), runId);
  }

  intervened(runId: string): void {
    this.sqlite.prepare("UPDATE automation_learning_runs SET interventions = interventions + 1 WHERE run_id = ?").run(runId);
  }

  /** Adds this attempt's time. A failure is a short code, never a message. */
  finishRun(runId: string, failure: string | null, durationMs: number): void {
    this.sqlite.prepare(`UPDATE automation_learning_runs SET outcome = ?, failure = ?, duration_ms = duration_ms + ?, updated_at = ?
      WHERE run_id = ?`).run(failure ? "stopped" : "succeeded", failure, Math.round(durationMs), nowIso(), runId);
  }

  located(workflowId: string, step: string, target: string, found: boolean): void {
    this.sqlite.prepare(`INSERT INTO automation_learning_locators (workflow_id, step, target, succeeded, missed, last_success_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET succeeded = succeeded + excluded.succeeded,
        missed = missed + excluded.missed, last_success_at = COALESCE(excluded.last_success_at, last_success_at)`)
      .run(workflowId, step, target, found ? 1 : 0, found ? 0 : 1, found ? nowIso() : null);
  }

  // ---- What the owner sees ----

  view(row: WorkflowRow) {
    const versions = this.versions(row.id);
    const active = versions.find((version) => version.id === row.activeVersion);
    return {
      id: row.id, provider: row.provider, maskedAccount: maskAccount(row.account), task: row.task, adapter: row.adapter,
      paused: row.paused === 1, recovery: row.recovery === 1, autoPromote: row.autoPromote === 1, pending: row.pending,
      active: active ? { id: active.id, number: active.number } : null,
      candidates: versions.filter(({ status }) => status === "candidate" || status === "stale").length,
      lastSuccessAt: this.sqlite.prepare(`SELECT MAX(updated_at) FROM automation_learning_runs WHERE workflow_id = ? AND outcome = 'succeeded'`)
        .pluck().get(row.id) as string | null,
    };
  }

  versionView(version: VersionRow) {
    const { definition, pages: _pages, runId: _runId, ...rest } = version;
    return {
      ...rest,
      changes: compare(version.parentId ? this.version(version.parentId).definition : null, definition) as Change[],
      questions: definition.selection === null ? ["selection" as const] : [],
    };
  }

  metrics(workflowId: string) {
    const totals = this.sqlite.prepare(`SELECT COUNT(outcome) AS runs, COALESCE(SUM(outcome = 'succeeded'), 0) AS succeeded,
      MAX(CASE WHEN outcome = 'succeeded' THEN updated_at END) AS lastSuccessAt
      FROM automation_learning_runs WHERE workflow_id = ?`).get(workflowId) as { runs: number; succeeded: number; lastSuccessAt: string | null };
    const locators = this.sqlite.prepare(`SELECT step, target, succeeded, missed, last_success_at AS lastSuccessAt
      FROM automation_learning_locators WHERE workflow_id = ? ORDER BY step, succeeded DESC`).all(workflowId) as
      { step: string; target: string; succeeded: number; missed: number; lastSuccessAt: string | null }[];
    const recent = this.sqlite.prepare(`SELECT r.run_id AS runId, r.path, v.number AS version, r.last_step AS lastStep, r.alternative,
      r.outcome, r.failure, r.duration_ms AS durationMs, r.model_calls AS modelCalls, r.tokens, r.interventions
      FROM automation_learning_runs r LEFT JOIN automation_workflow_versions v ON v.id = r.version_id
      WHERE r.workflow_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 20`).all(workflowId) as {
        runId: string; path: Path; version: number | null; lastStep: string | null; alternative: string | null;
        outcome: "succeeded" | "stopped" | null; failure: string | null; durationMs: number;
        modelCalls: number | null; tokens: number | null; interventions: number;
      }[];
    return {
      workflowId, ...totals, successRate: totals.runs ? totals.succeeded / totals.runs : null,
      locators, suggestions: this.suggestions(workflowId, locators),
      recent: recent.map((run) => ({ ...run, nextAction: nextAction(run.failure) })),
    };
  }

  /** An approved alternative that keeps working where the main target keeps missing should come first. */
  private suggestions(workflowId: string, locators: { step: string; target: string; succeeded: number; missed: number }[]) {
    const { activeVersion } = this.workflow(workflowId);
    if (!activeVersion) return [];
    const rate = ({ succeeded, missed }: { succeeded: number; missed: number }) => succeeded / (succeeded + missed);
    return this.version(activeVersion).definition.steps.flatMap((step) => {
      if (step.action === "navigate") return [];
      const seen = [step.target, ...step.alternatives].flatMap((target) =>
        locators.filter((item) => item.step === step.step && item.target === describe(target)));
      const [best] = [...seen].sort((a, b) => rate(b) - rate(a));
      const main = seen.find((item) => item.target === describe(step.target));
      return main && best.target !== main.target && main.missed >= 2 && rate(best) > rate(main) ? [{ step: step.step, first: best.target }] : [];
    });
  }
}

function nextAction(failure: string | null): "none" | "retry" | "sign_in" | "review" | "teach" {
  if (!failure) return "none";
  if (failure === "login_required") return "sign_in";
  if (["portal_unavailable", "browser_busy", "browser_closed", "browser_unavailable", "aborted"].includes(failure)) return "retry";
  return failure === "layout_changed" ? "teach" : "review";
}
