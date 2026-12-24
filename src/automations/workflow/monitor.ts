import { z } from "zod";
import type { ToroDatabase } from "../../db/client.js";
import { actionVersion, type ApprovalService } from "../../services/approval.service.js";
import { AutomationError } from "../../tools/automations.js";
import { safeJsonParse } from "../../utils/ids.js";
import type { Run } from "../contracts.js";
import type { AutomationStore } from "../store.js";
import { sha256 } from "../shared/files.js";
import type { WorkflowEngine } from "./engine.js";
import type { WorkflowStep, WorkflowStepRecord } from "./types.js";

const decision = z.object({ id: z.string().min(1).max(128), version: z.string().min(1).max(128) }).strict();
const response = z.object({ id: z.string().min(1).max(128), answer: z.string().trim().min(1).max(4000) }).strict();
const stale = () => new AutomationError(409, "This request changed or was already handled. Refresh the checklist.");

// The checklist is an owner view, but intermediate mail bodies, downloaded bytes,
// filesystem paths and model prompts must never become part of a status response.
function statusResult(step: WorkflowStepRecord): string | undefined {
  const preview = safeJsonParse<Record<string, unknown>>(step.previewJson, {});
  if (step.status === "skipped") {
    // Predicate explanations can include raw values from an email or a page.
    return preview.skippedReason === "owner_skipped_after_error" ? "Skipped by owner"
      : step.errorCode === "owner_reconciled" ? "Stopped after reconciliation" : "Condition not met";
  }
  const summary = Object.entries(preview).filter(([key, value]) =>
    ["count", "matched", "matchedCount", "filename", "sizeBytes", "sent", "changed", "answered",
     "waitedMs", "deduplicated", "simulated"].includes(key) &&
    ["string", "boolean", "number"].includes(typeof value));
  if (summary.length) return summary.map(([k, v]) => k + ": " + String(v)).join(", ").slice(0, 400);
  if (step.status !== "succeeded") return;
  const output = safeJsonParse<unknown>(step.outputJson, null);
  if (Array.isArray(output)) return output.length + " items";
  if (step.action === "ai.compose" && typeof output === "string") return output.slice(0, 400);
  if (typeof output === "boolean" || typeof output === "number") return String(output);
  if (output && typeof output === "object" && "sent" in output && output.sent === true) return "Sent";
  return "Completed";
}

/** All owner clients use the same durable step ledger and compare-and-swap decisions. */
export class WorkflowMonitor {
  private readonly listeners = new Set<() => void>();
  private lastState = "";

  constructor(
    private readonly database: ToroDatabase,
    private readonly store: AutomationStore,
    private readonly engine: WorkflowEngine,
    private readonly actions: ApprovalService,
  ) {
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS automation_run_pauses (
        run_id TEXT PRIMARY KEY REFERENCES automation_runs(id) ON DELETE CASCADE
      );
      CREATE TRIGGER IF NOT EXISTS automation_clear_pause AFTER UPDATE OF status ON automation_runs
      WHEN NEW.status NOT IN ('running','queued') BEGIN
        DELETE FROM automation_run_pauses WHERE run_id=NEW.id;
      END;
    `);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called by the existing daemon tick. Includes changes made by another process. */
  refresh(): void {
    if (!this.listeners.size) return;
    const state = JSON.stringify(this.database.sqlite.prepare(`
      SELECT r.id,r.status,r.updated_at,r.step,s.step_id,s.status AS progress,s.attempt
      FROM automation_runs r JOIN automation_revisions v
        ON v.automation_id=r.automation_id AND v.revision=r.revision
      LEFT JOIN automation_run_steps s ON s.run_id=r.id AND s.status<>'pending'
      WHERE v.handler='workflow' AND (r.status IN ('queued','running','review','waiting_for_login','waiting_for_approval')
        OR r.rowid=(SELECT MAX(rowid) FROM automation_runs)) ORDER BY r.rowid,s.step_index
    `).all());
    if (state === this.lastState) return;
    this.lastState = state;
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A closed client cannot block other subscribers. */ }
    }
  }

  attention(): Array<{ key: string; runId: string }> {
    const rows = this.database.sqlite.prepare(`
      SELECT r.id AS runId, COALESCE(i.id, a.action_id, r.result) AS request
      FROM automation_runs r JOIN automation_revisions v
        ON v.automation_id=r.automation_id AND v.revision=r.revision
      LEFT JOIN automation_run_inputs i ON i.run_id=r.id AND i.status='pending'
      LEFT JOIN automation_step_approvals a ON a.run_id=r.id AND a.outcome IS NULL
      WHERE v.handler='workflow' AND json_extract(v.parameters_json,'$.notifications.onIntervention') IS NOT 0
        AND ((r.status='review' AND (i.id IS NOT NULL OR r.result='unverified_sender'))
          OR (r.status='waiting_for_approval' AND a.action_id IS NOT NULL) OR r.status='uncertain')
    `).all() as Array<{runId:string; request:string}>;
    return rows.map(({ runId, request }) => ({ runId, key: "workflow:" + runId + ":" + request }));
  }

  pauseRequested(runId: string): boolean {
    return !!this.database.sqlite.prepare("SELECT 1 FROM automation_run_pauses WHERE run_id=?").get(runId);
  }

  private plan(run: Run): WorkflowStep[] {
    const json = this.database.sqlite.prepare(`SELECT parameters_json FROM automation_revisions
      WHERE automation_id=? AND revision=? AND handler='workflow'`).pluck().get(run.automationId, run.revision);
    if (typeof json !== "string") throw new AutomationError(404, "Workflow checklist not found.");
    return JSON.parse(json).checklist;
  }

  private proposal(run: Run) {
    if (run.status !== "waiting_for_approval") return null;
    const id = this.database.sqlite.prepare(`SELECT action_id FROM automation_step_approvals
      WHERE run_id=? AND outcome IS NULL ORDER BY rowid DESC LIMIT 1`).pluck().get(run.id);
    if (typeof id !== "string") return null;
    const record = this.engine.recovery.getStepApproval(id);
    const action = this.actions.getAction(id);
    if (!record || !action || action.status !== "pending" || action.requestedBy !== "automation") return null;
    const summary = safeJsonParse<Record<string, string>>(record.summaryJson, {});
    const payload = safeJsonParse<Record<string, unknown>>(action.payloadJson, {});
    const file = this.actions.getWhatsAppAttachmentMeta(id);
    return {
      id, version: actionVersion(action), stepId: record.stepId, previewText: action.previewText, actionType: action.actionType,
      channel: summary.channel, recipient: summary.recipient,
      text: typeof payload.text === "string" ? payload.text : undefined,
      caption: typeof payload.caption === "string" ? payload.caption : file ? String(payload.text ?? "") : undefined,
      attachmentName: file?.filename ?? summary.attachmentName,
      attachmentSha256: file?.sha256 ?? summary.attachmentSha256,
      sizeBytes: file?.sizeBytes ?? (typeof summary.sizeBytes === "number" ? summary.sizeBytes : undefined),
    };
  }

  inspect(runId: string) {
    const run = this.store.run(runId);
    const plan = this.plan(run);
    const rows = new Map(this.engine.recovery.listSteps(runId).map(row => [row.stepId, row]));
    const steps = plan.map(({ id: stepId, action, title }) => {
      const row = rows.get(stepId);
      return {
        stepId, action, title, status: row?.status ?? "pending", durationMs: row?.durationMs ?? null,
        aiUsed: row?.aiUsed ?? false, result: row && statusResult(row), error: row?.errorCode ?? undefined,
      };
    });
    const input = run.status === "review" && this.engine.recovery.getPendingInput(runId);
    const { eventKey: _private, ...publicRun } = run;
    return {
      run: publicRun, steps,
      input: input ? { id: input.id, stepId: input.stepId, question: input.question, options: input.options } : null,
      paused: (run.status === "review" && run.result === "workflow_paused") || this.pauseRequested(runId),
      approval: this.proposal(run),
    };
  }

  answer(runId: string, body: unknown) {
    const { id, answer } = response.parse(body);
    return this.database.sqlite.transaction(() => {
      const { input } = this.inspect(runId);
      if (!input || input.id !== id) throw stale();
      if (input.options?.length && !input.options.includes(answer)) throw new Error("Choose one of the listed options.");
      this.engine.submitOwnerInput(id, answer);
      return this.inspect(runId);
    }).immediate();
  }

  pause(runId: string) {
    return this.database.sqlite.transaction(() => {
      const { run, paused } = this.inspect(runId);
      if (paused || !["running", "queued"].includes(run.status)) throw stale();
      if (run.status === "queued") this.store.pauseQueued(runId);
      else this.database.sqlite.prepare("INSERT INTO automation_run_pauses(run_id) VALUES (?)").run(runId);
      return this.inspect(runId);
    }).immediate();
  }

  resume(runId: string) {
    return this.database.sqlite.transaction(() => {
      const { run, paused } = this.inspect(runId);
      if (!paused || run.status !== "review") throw stale();
      this.store.retry(runId);
      return this.inspect(runId);
    }).immediate();
  }

  private reviewed(runId: string, body: unknown) {
    const { id, version } = decision.parse(body);
    const current = this.proposal(this.store.run(runId));
    if (!current || current.id !== id || current.version !== version || !this.engine.approvals) throw stale();
    return { id, version, approvals: this.engine.approvals };
  }

  /** Return exactly the bytes behind the pending review, never a path supplied by a client. */
  attachment(runId: string, body: unknown): { filename: string; content: Buffer } {
    return this.database.sqlite.transaction(() => {
      const { id, version } = decision.parse(body);
      const current = this.proposal(this.store.run(runId));
      const action = this.actions.getAction(id);
      if (!current?.attachmentName || current.id !== id || current.version !== version ||
          !action || Date.parse(action.expiresAt) <= Date.now()) throw stale();
      const content = action.actionType === "workflow_step"
        ? this.database.sqlite.prepare("SELECT content FROM pending_workflow_file_previews WHERE action_id=?").pluck().get(id)
        : this.actions.getWhatsAppAttachment(id)?.content;
      if (!Buffer.isBuffer(content) || content.length !== current.sizeBytes || sha256(content) !== current.attachmentSha256) {
        throw stale();
      }
      return { filename: current.attachmentName, content };
    })();
  }

  async approve(runId: string, body: unknown) {
    const { id, version, approvals } = this.reviewed(runId, body);
    const result = await approvals.approve(id, version);
    if (!result.executed && !result.uncertain) throw new AutomationError(409, "Approval unavailable. Check the connection and refresh the checklist.");
    return this.inspect(runId);
  }

  reject(runId: string, body: unknown) {
    const { id, version, approvals } = this.reviewed(runId, body);
    if (!approvals.reject(id, version)) throw stale();
    return this.inspect(runId);
  }
}
