import { ZodError } from "zod";
import { clip } from "../../utils/text.js";
import { BrowserError } from "../browser/errors.js";
import { isOwnerPause } from "../dispatcher.js";
import { validateBrowserWorkflow } from "./actions/browser.js";
import type { Automation, Definition, Execution, Outcome, RunStore } from "../contracts.js";
import type { WorkflowStepApprovals } from "./approvals.js";
import { buildWorkflowCapabilities } from "./capabilities.js";
import { evaluateCondition } from "./conditions.js";
import { resolveTemplates, validateWorkflowReferences } from "./context.js";
import { evaluateApprovalRequirement, resolveNotifications, resolvePolicy } from "./policy.js";
import type { WorkflowRecoveryStore } from "./recovery.js";
import { ActionCatalog, createDefaultActionCatalog } from "./registry.js";
import { extractWorkflowPayload, validateWorkflowSecurity } from "./schema.js";
import {
  extractStepActionArgs,
  toDiagnosticCode,
  WorkflowStepError,
  type ActionDefinition,
  type ActionExecutionResult,
  type ActionSimulationResult,
  type IntegrationId,
  type StepApprovalRequest,
  type ValidationIssue,
  type ValidationResult,
  type WorkflowActionContext,
  type WorkflowCapabilities,
  type WorkflowDefinition,
  type WorkflowNotificationEvent,
  type WorkflowNotifications,
  type WorkflowPolicy,
  type WorkflowRunInputRecord,
  type WorkflowRuntimeState,
  type WorkflowServices,
  type WorkflowSimulationResult,
  type WorkflowSimulationStepResult,
  type WorkflowStep,
  type WorkflowStepRecord,
  type WorkflowTemplateContext,
} from "./types.js";

export interface WorkflowEngineDeps {
  catalog?: ActionCatalog;
  recovery: WorkflowRecoveryStore;
  approvals?: WorkflowStepApprovals;
  services: WorkflowServices;
  capabilities?: () => WorkflowCapabilities;
  store?: Pick<RunStore, "get" | "run" | "retry" | "resolve" | "cancel">;
  /** Delay between in-step retries in ms (defaults to 25ms for fast deterministic tests; configurable in daemon). */
  retryDelayMs?: number;
}

export interface SimulateWorkflowOptions {
  sampleTrigger?: Record<string, unknown>;
  sampleParameters?: Record<string, unknown>;
  samplePrevious?: Record<string, unknown>;
  sampleData?: Record<string, unknown>;
  capabilities?: WorkflowCapabilities;
}

function summarizeInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (["account", "value", "contentBase64", "body", "text", "caption", "input"].includes(k)) {
      out[k] = "[private]";
      continue;
    }
    if (typeof v === "string") {
      out[k] = clip(v, 160, { append: "ellipsis" });
    } else if (Array.isArray(v)) {
      out[k] = `[Array(${v.length})]`;
    } else if (v && typeof v === "object") {
      out[k] = `{keys:${Object.keys(v as object).slice(0, 8).join(",")}}`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Keep condition expressions as data for the condition parser. Interpolating a
// mail subject into an expression would let its author change the predicate.
function stepInput(step: WorkflowStep, action: ActionDefinition, context: WorkflowTemplateContext) {
  const args = extractStepActionArgs(step, action);
  if (step.action !== "control.condition") return resolveTemplates(args, context);
  const { condition, ...other } = args;
  const result = resolveTemplates(other, context);
  return { ...result, resolved: { ...result.resolved, condition } as Record<string, unknown> };
}

function externalEffect(action: ActionDefinition): boolean {
  return action.permissions.some(p =>
    p === "send_message" || p === "send_external" || p === "write_calendar" || p === "write_reminders");
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface NormalizedStepError {
  code: string;
  kind: WorkflowStepError["kind"];
  retryable: boolean;
  message: string;
  question?: string;
  options?: string[];
}

function normalizeStepError(err: unknown, actionDef: ActionDefinition): NormalizedStepError {
  if (err instanceof WorkflowStepError) {
    return {
      code: err.code,
      kind: err.kind,
      retryable: err.retryable,
      message: err.message,
      question: err.question,
      options: err.options,
    };
  }
  if (err instanceof BrowserError) {
    if (err.code === "login_required") {
      return { code: err.code, kind: "login_required", retryable: false, message: "Login required." };
    }
    const transient = err.code === "portal_unavailable" || err.code === "browser_busy";
    return {
      code: err.code,
      kind: transient ? "transient" : "fatal",
      retryable: transient,
      message: "Browser step failed. Check the site and try again.",
    };
  }
  const obj = (err ?? {}) as { code?: unknown; retryable?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code : "step_error";
  // Provider exceptions can quote credentials, message bodies or private paths.
  const message = "The integration did not return a usable result.";
  const retryable = typeof obj.retryable === "boolean" ? obj.retryable : actionDef.retryable;
  return {
    code,
    kind: retryable ? "transient" : "fatal",
    retryable,
    message,
  };
}

function buildGenericApprovalRequest(
  step: WorkflowStep,
  actionDef: ActionDefinition,
  resolvedInput: Record<string, unknown>,
  ownerAnswer?: unknown,
): StepApprovalRequest {
  const recipient = String(
    resolvedInput.jid ?? resolvedInput.chatId ?? resolvedInput.recipient ?? resolvedInput.to ?? actionDef.id,
  );
  const text = String(resolvedInput.text ?? resolvedInput.title ?? resolvedInput.filename ?? "");
  const review = externalEffect(actionDef) ? resolvedInput : summarizeInput(resolvedInput);
  return {
    actionType: "workflow_step",
    channel: actionDef.category,
    recipient,
    text,
    previewText: `Approve workflow step "${step.title ?? step.id}" (${actionDef.id})\n${JSON.stringify(review, null, 2)}`,
    summary: {
      stepId: step.id,
      action: actionDef.id,
      input: summarizeInput(resolvedInput),
    },
    payload: {
      workflowAction: actionDef.id,
      stepId: step.id,
      input: resolvedInput,
      ownerAnswer,
    },
  };
}

function retryLimit(step: WorkflowStep, action: ActionDefinition, policy: WorkflowPolicy): number {
  return action.retryable
    ? Math.max(
        0,
        Math.min(policy.maxRetries, step.maxRetries ?? action.defaultMaxRetries ?? policy.maxRetries),
      )
    : 0;
}

type TriggeringMail = NonNullable<Awaited<ReturnType<NonNullable<WorkflowServices["fetchTriggeredMail"]>>>>;

function mailTriggerData(mail: TriggeringMail): Record<string, unknown> {
  return {
    uid: mail.uid,
    messageId: mail.messageId ?? null,
    from: mail.fromAddr,
    fromAddr: mail.fromAddr,
    to: mail.toAddrs,
    toAddrs: mail.toAddrs,
    subject: mail.subject,
    body: mail.textBody,
    textBody: mail.textBody,
    sentAt: mail.sentAt,
    ...("attachments" in mail ? { attachments: mail.attachments } : {}),
  };
}

/** The run stops with this outcome. The notice is sent first. */
interface RunEnd {
  outcome: Outcome;
  notice?: WorkflowNotificationEvent | false;
}

/** A run that passed the checks before its first step. */
interface AdmittedRun {
  ctx: Execution;
  def: WorkflowDefinition;
  policy: WorkflowPolicy;
  notifications: WorkflowNotifications;
  isPreview: boolean;
  isFreshStart: boolean;
}

/** What the steps of one run share. */
interface WorkflowRun extends AdmittedRun {
  /** Initial snapshots by raw key, before applying output aliases. */
  previousOutputs: ReadonlyMap<string, unknown>;
  templateContext: WorkflowTemplateContext;
  runtimeState: WorkflowRuntimeState;
}

interface StepEntry {
  action: ActionDefinition;
  answeredInput: WorkflowRunInputRecord | null;
}

/** A step with its input resolved, ready for approval and execution. */
interface BoundStep {
  step: WorkflowStep;
  stepIndex: number;
  action: ActionDefinition;
  input: Record<string, unknown>;
  actionCtx: WorkflowActionContext;
}

/**
 * Generic, data-driven workflow execution & simulation engine.
 * Runs a validated JSON workflow using the shared action catalog, persistent
 * step ledger, policy enforcement, approval gates, ambiguity/error owner-in-the-loop pauses,
 * and previous-run snapshots.
 */
export class WorkflowEngine {
  readonly catalog: ActionCatalog;
  readonly recovery: WorkflowRecoveryStore;
  readonly approvals?: WorkflowStepApprovals;
  readonly services: WorkflowServices;
  private readonly getCapabilities: () => WorkflowCapabilities;
  private readonly store?: WorkflowEngineDeps["store"];
  private readonly retryDelayMs: number;

  constructor(deps: WorkflowEngineDeps) {
    this.catalog = deps.catalog ?? createDefaultActionCatalog();
    this.recovery = deps.recovery;
    this.approvals = deps.approvals;
    this.services = deps.services;
    this.getCapabilities = deps.capabilities ?? (() => buildWorkflowCapabilities(deps.services));
    this.store = deps.store;
    this.retryDelayMs = deps.retryDelayMs ?? 25;
  }

  /**
   * Validates a workflow definition (schema, security, catalog actions & inputs,
   * output references across steps, conditions, and integration/site capabilities).
   */
  validate(
    input: WorkflowDefinition | Definition | Automation | Record<string, unknown>,
    capabilitiesOverride?: WorkflowCapabilities,
  ): ValidationResult {
    const security = validateWorkflowSecurity(input);
    const issues: ValidationIssue[] = [...security.issues];
    const missingSet = new Set<IntegrationId>();

    let definition: WorkflowDefinition;
    try {
      definition = extractWorkflowPayload(input);
    } catch (err) {
      if (err instanceof ZodError) {
        for (const zIssue of err.issues) {
          issues.push({
            code: "schema_invalid",
            severity: "error",
            message: `${zIssue.path.join(".") || "workflow"}: ${zIssue.message}`,
            path: zIssue.path.join(".") || undefined,
          });
        }
      } else {
        issues.push({
          code: "schema_invalid",
          severity: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return {
        valid: false,
        issues,
        referenceIssues: [],
        securityIssues: security.issues,
        missingCapabilities: [],
      };
    }

    const capabilities = capabilitiesOverride ?? this.getCapabilities();
    issues.push(...validateBrowserWorkflow(definition, this.services));
    const referenceIssues = validateWorkflowReferences(
      definition.checklist,
      definition.parameters,
      definition.trigger,
    );
    for (const ref of referenceIssues) {
      issues.push({
        code: ref.code,
        severity: ref.severity,
        message: ref.message,
        stepId: ref.stepId,
        stepIndex: ref.stepIndex,
        relatedStepId: ref.relatedStepId,
        relatedStepIndex: ref.relatedStepIndex,
        fixHint: ref.fixHint,
      });
    }

    // Validate mail trigger account availability when capabilities are inspected
    if (definition.trigger.kind === "mail" && capabilities) {
      const triggerAccount = definition.trigger.account;
      if (!capabilities.integrations.email.available) {
        missingSet.add("email");
        issues.push({
          code: "missing_capability",
          severity: "error",
          message: `Mail trigger requires email integration (${capabilities.integrations.email.reason ?? "unavailable"}).`,
          path: "trigger.account",
        });
      } else if (
        capabilities.emailAccounts.length > 0 &&
        !capabilities.emailAccounts.some((a) => a.slug === triggerAccount)
      ) {
        issues.push({
          code: "unknown_email_account",
          severity: "error",
          message: `Mail trigger references unknown email account "${triggerAccount}".`,
          path: "trigger.account",
        });
      }
    }

    definition.checklist.forEach((step, idx) => {
      const stepRes = this.catalog.validateStep(step, capabilities, idx);
      issues.push(...stepRes.issues);
      for (const m of stepRes.missingIntegrations) missingSet.add(m);
    });

    return {
      valid: issues.every((i) => i.severity !== "error"),
      definition,
      issues,
      referenceIssues,
      securityIssues: security.issues,
      missingCapabilities: [...missingSet],
    };
  }

  /**
   * Executes a workflow run through the durable step engine.
   * Supports crash/restart resume, multi-step approval pause/resume, ambiguity & error owner input,
   * conditional branching, retries, snapshots, and lifecycle notifications.
   */
  async execute(ctx: Execution): Promise<Outcome> {
    const admitted = this.admitRun(ctx);
    if ("outcome" in admitted) return admitted.outcome;

    const { isPreview, notifications } = admitted;
    if (admitted.isFreshStart && notifications.onStart) {
      await this.emitNotification({
        kind: "start",
        automationId: ctx.config.id,
        automationName: ctx.config.name,
        runId: ctx.run.id,
        status: "running",
        code: "workflow_started",
        message: `Started workflow "${ctx.config.name}"${isPreview ? " (preview)" : ""}.`,
      });
    }

    const triggerData: Record<string, unknown> = { ...ctx.config.trigger };
    if (!isPreview && ctx.config.trigger.kind === "mail" && this.services.fetchTriggeredMail) {
      try {
        const mail = await this.services.fetchTriggeredMail(ctx);
        if (mail) Object.assign(triggerData, mailTriggerData(mail));
      } catch (err) {
        const code = toDiagnosticCode((err as { code?: string })?.code, "trigger_mail_failed");
        if (notifications.onFailure) {
          await this.emitNotification({
            kind: "failure",
            automationId: ctx.config.id,
            automationName: ctx.config.name,
            runId: ctx.run.id,
            status: "failed",
            code,
            message: `Workflow "${ctx.config.name}" could not read triggering email (${code}).`,
          });
        }
        return { status: "failed", result: code };
      }
    }

    return this.runChecklist(this.openRun(admitted, triggerData));
  }

  /** Checks the definition and earlier attempts, then seeds the step ledger. */
  private admitRun(ctx: Execution): RunEnd | AdmittedRun {
    let def: WorkflowDefinition;
    try {
      def = extractWorkflowPayload(ctx.config);
    } catch {
      return { outcome: { status: "failed", result: "invalid_workflow" } };
    }

    const security = validateWorkflowSecurity(def);
    if (!security.valid) {
      return { outcome: { status: "failed", result: "unsafe_workflow" } };
    }

    const policy = resolvePolicy(def.policy);
    const isPreview = ctx.run.preview || ctx.config.mode !== "live";
    const notifications = isPreview
      ? { onStart: false, onSuccess: false, onFailure: false, onIntervention: false }
      : resolveNotifications(def.notifications);

    const existingSteps = this.recovery.listSteps(ctx.run.id);
    const interrupted = this.settleInterruptedEffect(ctx, existingSteps, isPreview);
    if (interrupted) return interrupted;
    if (validateWorkflowReferences(def.checklist, def.parameters, def.trigger).some(issue => issue.severity === "error") ||
      def.checklist.some((step, index) => !this.catalog.validateStep(step, undefined, index).valid)) {
      return { outcome: { status: "failed", result: "invalid_workflow" } };
    }
    const isFreshStart = existingSteps.length === 0;
    this.recovery.atomic(() => {
      if (isFreshStart) this.recovery.pinBaseline(ctx.config.id, ctx.run.id);
      this.recovery.initSteps(ctx.run.id, def.checklist);
    });
    if (this.services.pauseRequested?.(ctx.run.id)) {
      return { outcome: { status: "review", result: "workflow_paused" } };
    }
    return { ctx, def, policy, notifications, isPreview, isFreshStart };
  }

  /**
   * A worker can die after the transport accepted a direct (e.g. owner)
   * delivery and before the result reached SQLite. Never run that step again.
   */
  private settleInterruptedEffect(
    ctx: Execution,
    existingSteps: WorkflowStepRecord[],
    isPreview: boolean,
  ): RunEnd | null {
    for (const row of existingSteps) {
      if (row.status !== "running" || isPreview) continue;
      const action = this.catalog.get(row.action);
      if (action && !externalEffect(action)) continue;
      this.recovery.markStepFailed(ctx.run.id, row.stepId, {
        status: "uncertain", errorCode: "delivery_uncertain",
        errorMessage: "No receipt was recorded. Verify the destination before taking further action.",
      });
      return { outcome: { status: "uncertain", result: "delivery_uncertain" } };
    }
    return null;
  }

  /** Loads what templates can refer to: the previous run and the steps this run already completed. */
  private openRun(admitted: AdmittedRun, triggerData: Record<string, unknown>): WorkflowRun {
    const { ctx, def, isPreview } = admitted;
    const previousOutputs = this.recovery.previousOutputs(ctx.config.id, ctx.run.id);
    const previousMap: Record<string, unknown> = Object.fromEntries(previousOutputs);
    // An output name wins over a step id or compare key, as it does for the current run
    for (const step of def.checklist) {
      if (step.output && previousOutputs.has(step.id)) previousMap[step.output] = previousOutputs.get(step.id);
    }

    const hydrated = this.recovery.hydrateOutputs(ctx.run.id);
    const templateContext: WorkflowTemplateContext = {
      parameters: { ...def.parameters },
      trigger: triggerData,
      previous: previousMap,
      outputs: { ...hydrated.outputs },
      steps: { ...hydrated.steps },
      run: {
        id: ctx.run.id,
        automationId: ctx.config.id,
        revision: ctx.run.revision,
        preview: isPreview,
        eventKey: ctx.run.eventKey,
        now: new Date().toISOString(),
      },
    };

    const runtimeState: WorkflowRuntimeState = {
      browserSessions: new Map(),
      activeBrowserKey: null,
      cleanups: [],
    };
    return { ...admitted, previousOutputs, templateContext, runtimeState };
  }

  /**
   * Drives every step through its phases. The phases are synchronous and this function does the
   * waiting, so no other code runs between a check and the effect it protects, or between an
   * effect's result and the write that records it.
   */
  private async runChecklist(run: WorkflowRun): Promise<Outcome> {
    const { ctx, def, policy, isPreview, runtimeState } = run;
    try {
      for (let idx = 0; idx < def.checklist.length; idx++) {
        const step = def.checklist[idx]!;
        ctx.guard();

        const entry = this.enterStep(run, step);
        if (entry === "next") continue;
        if ("outcome" in entry) {
          if (entry.notice) await this.emitNotification(entry.notice);
          return entry.outcome;
        }

        const bound = this.bindInput(run, step, idx, entry);
        if ("inputError" in bound) {
          const outcome = await this.handleTerminalStepError(run, step, {
            code: "invalid_step_input", message: bound.inputError, durationMs: 0,
          });
          if (outcome) return outcome;
          continue;
        }
        const { action, input, actionCtx } = bound;

        // Evaluate approval requirements before executing side effects
        const approvalReq = evaluateApprovalRequirement(step, action, input, policy);
        if (approvalReq.required && !isPreview) {
          if (!this.approvals) {
            this.recovery.markStepFailed(ctx.run.id, step.id, {
              errorCode: "approvals_unavailable",
              errorMessage: "Step requires owner approval, but approval coordinator is unavailable.",
            });
            return { status: "failed", result: "approvals_unavailable" };
          }

          let proposal: StepApprovalRequest;
          try {
            proposal = action.prepareApproval
              ? await action.prepareApproval(input, actionCtx)
              : buildGenericApprovalRequest(step, action, input, actionCtx.ownerAnswer);
          } catch (err) {
            if (ctx.signal.aborted) throw err;
            const norm = normalizeStepError(err, action);
            if (norm.kind === "ambiguity") return await this.handleAmbiguity(run, step, norm);
            const outcome = await this.handleTerminalStepError(run, step, {
              code: norm.code, message: norm.message, durationMs: 0,
            });
            if (outcome) return outcome;
            continue;
          }

          const gate = this.requestApproval(run, step, this.approvals, proposal, approvalReq.reasons);
          if (gate === "next") continue;
          if (gate) {
            if (gate.notice) await this.emitNotification(gate.notice);
            return gate.outcome;
          }
        }

        // Execute (or simulate in preview mode) with bounded retries
        ctx.checkpoint(toDiagnosticCode(`step_${step.id}`, "step"));
        const maxRetries = retryLimit(step, action, policy);
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          ctx.guard();
          const started = performance.now();
          this.recovery.markStepRunning(ctx.run.id, step.id, summarizeInput(input), !isPreview && externalEffect(action));

          try {
            let end: RunEnd | null;
            if (isPreview) {
              const sim = await action.simulate(input, actionCtx);
              end = this.recordSimulation(run, bound, sim, started);
            } else {
              const res = await action.execute(input, actionCtx);
              ctx.guard();
              end = this.recordExecution(run, bound, res, started);
            }
            if (end) {
              if (end.notice) await this.emitNotification(end.notice);
              return end.outcome;
            }
            break;
          } catch (err) {
            if (ctx.signal.aborted) throw err;
            ctx.guard();
            if (isOwnerPause(err)) return err.outcome;
            const durationMs = Math.round(performance.now() - started);
            const norm = normalizeStepError(err, action);

            const end = this.stopFailedAttempt(run, bound, err, norm, durationMs);
            if (end) {
              if (end.notice) await this.emitNotification(end.notice);
              return end.outcome;
            }

            // Not awaited, unlike above: the cleanup below starts while the owner is being notified.
            if (norm.kind === "ambiguity") return this.handleAmbiguity(run, step, norm, durationMs);

            if (norm.retryable && attempt < maxRetries) {
              await sleepAbortable(this.retryDelayMs * (attempt + 1), ctx.signal);
              continue;
            }

            const outcome = await this.handleTerminalStepError(run, step, {
              code: norm.code, message: norm.message, durationMs,
            });
            if (outcome) return outcome;
            break;
          }
        }
      }

      const resultCode = isPreview ? "workflow_preview_ok" : "workflow_succeeded";
      if (run.notifications.onSuccess) {
        await this.emitNotification({
          kind: "success",
          automationId: ctx.config.id,
          automationName: ctx.config.name,
          runId: ctx.run.id,
          status: "succeeded",
          code: resultCode,
          message: `Workflow "${ctx.config.name}" completed successfully.`,
        });
      }
      return { status: "succeeded", result: resultCode };
    } finally {
      for (const cleanup of runtimeState.cleanups.splice(0)) {
        await Promise.resolve(cleanup()).catch(() => undefined);
      }
      runtimeState.browserSessions.clear();
      runtimeState.activeBrowserKey = null;
    }
  }

  /** Decides from the ledger, the condition and the owner's answers whether a step runs at all. */
  private enterStep(run: WorkflowRun, step: WorkflowStep): "next" | RunEnd | StepEntry {
    const { ctx, templateContext, notifications } = run;
    const resumed = this.resumePersistedStep(run, step);
    if (resumed) return resumed;

    // Evaluate conditional branching
    if (step.when !== undefined) {
      const cond = evaluateCondition(step.when, templateContext);
      if (!cond.matched) {
        this.recovery.markStepSkipped(ctx.run.id, step.id, cond.reason);
        ctx.checkpoint(toDiagnosticCode(`skip_${step.id}`, "step_skipped"));
        return "next";
      }
    }

    const action = this.catalog.get(step.action);
    if (!action) {
      this.recovery.markStepFailed(ctx.run.id, step.id, {
        errorCode: "unknown_action",
        errorMessage: `Unregistered action: ${step.action}`,
      });
      return {
        outcome: { status: "failed", result: "unknown_action" },
        notice: notifications.onFailure && {
          kind: "failure",
          automationId: ctx.config.id,
          automationName: ctx.config.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: "failed",
          code: "unknown_action",
          message: `Step "${step.id}" uses unregistered action "${step.action}".`,
        },
      };
    }

    // Check if owner answered a previous error review with skip or cancel
    const answeredInput = this.recovery.getAnsweredInput(ctx.run.id, step.id);
    if (answeredInput?.kind === "error") {
      if (answeredInput.answer === "skip") {
        this.recovery.markStepSkipped(ctx.run.id, step.id, "owner_skipped_after_error");
        return "next";
      }
      if (answeredInput.answer === "cancel") {
        this.recovery.markStepFailed(ctx.run.id, step.id, {
          status: "cancelled",
          errorCode: "owner_cancelled",
          errorMessage: "Cancelled by owner after step error.",
        });
        return { outcome: { status: "cancelled", result: "owner_cancelled" } };
      }
    }
    return { action, answeredInput };
  }

  /** Applies what an earlier attempt of this run left in the ledger, and a requested pause. */
  private resumePersistedStep(run: WorkflowRun, step: WorkflowStep): "next" | RunEnd | null {
    const { ctx, policy, templateContext, notifications } = run;
    const persisted = this.recovery.getStep(ctx.run.id, step.id);
    if (persisted?.status === "succeeded" || persisted?.status === "skipped") {
      return "next";
    }
    if (persisted?.status === "failed" && (step.onError === "continue" ||
      ((!step.onError || step.onError === "inherit") && policy.onError === "continue"))) {
      templateContext.steps[step.id] = { error: persisted.errorCode };
      return "next";
    }
    if (this.services.pauseRequested?.(ctx.run.id)) {
      return { outcome: { status: "review", result: "workflow_paused" } };
    }
    if (persisted?.status === "uncertain") {
      return {
        outcome: { status: "uncertain", result: "delivery_uncertain" },
        notice: (notifications.onIntervention || notifications.onFailure) && {
          kind: "intervention",
          automationId: ctx.config.id,
          automationName: ctx.config.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: "uncertain",
          code: "delivery_uncertain",
          message: `Step "${step.id}" has an uncertain external delivery and requires manual reconciliation.`,
        },
      };
    }
    return null;
  }

  /** Resolves templates into validated action input. */
  private bindInput(
    run: WorkflowRun,
    step: WorkflowStep,
    stepIndex: number,
    { action, answeredInput }: StepEntry,
  ): { inputError: string } | BoundStep {
    const { ctx, templateContext } = run;
    const { resolved: resolvedArgs, missingRefs } = stepInput(step, action, templateContext);
    const parsedInput = action.inputSchema.safeParse(resolvedArgs);
    if (!parsedInput.success || missingRefs.length) {
      return {
        inputError: parsedInput.success ? "An input was unavailable. Check the preceding steps and conditions." : parsedInput.error.issues
          .map((iss) => `${iss.path.join(".") || "input"}: ${iss.message}`)
          .join("; "),
      };
    }

    const actionCtx: WorkflowActionContext = {
      execution: ctx,
      runId: ctx.run.id,
      automationId: ctx.config.id,
      step,
      stepIndex,
      preview: run.isPreview,
      signal: ctx.signal,
      guard: () => ctx.guard(),
      templateContext,
      services: this.services,
      recovery: this.recovery,
      previousSnapshots: run.previousOutputs,
      runtimeState: run.runtimeState,
      ownerAnswer: answeredInput?.kind !== "error" ? answeredInput?.answer : undefined,
    };
    return { step, stepIndex, action, input: parsedInput.data as Record<string, unknown>, actionCtx };
  }

  /** Proposes the step to the owner. Null means it is already authorized and may execute now. */
  private requestApproval(
    run: WorkflowRun,
    step: WorkflowStep,
    approvals: WorkflowStepApprovals,
    proposal: StepApprovalRequest,
    reasons: string[],
  ): "next" | RunEnd | null {
    const { ctx, policy, templateContext, notifications } = run;
    const propResult = approvals.propose(ctx, step, proposal, {
      preventDuplicates: policy.preventDuplicates,
    });

    if (propResult.kind === "duplicate") {
      this.recovery.markStepSucceeded(ctx.run.id, step.id, {
        outputName: step.output,
        output: propResult.output,
        preview: { deduplicated: true, deliveryId: propResult.delivery.id },
      });
      templateContext.steps[step.id] = propResult.output;
      if (step.output) templateContext.outputs[step.output] = propResult.output;
      return "next";
    }

    if (propResult.kind === "waiting") {
      this.recovery.markStepWaiting(ctx.run.id, step.id, "waiting_for_approval", {
        actionId: propResult.actionId,
        reasons,
        previewText: proposal.previewText,
      });
      ctx.checkpoint(toDiagnosticCode(`wait_${step.id}`, "waiting_approval"));
      return {
        outcome: propResult.outcome,
        notice: notifications.onIntervention && {
          kind: "intervention",
          automationId: ctx.config.id,
          automationName: ctx.config.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: "waiting_for_approval",
          code: "waiting_for_owner",
          message: `Workflow "${ctx.config.name}" is waiting for your approval on step "${step.title ?? step.id}".`,
        },
      };
    }

    if (propResult.kind === "settled") {
      const stepStatus =
        propResult.outcome.status === "uncertain"
          ? "uncertain"
          : propResult.outcome.status === "rejected"
            ? "cancelled"
            : "failed";
      this.recovery.markStepFailed(ctx.run.id, step.id, {
        status: stepStatus,
        errorCode: propResult.outcome.result,
        errorMessage: `Approval gate settled with ${propResult.outcome.status}: ${propResult.outcome.result}`,
      });
      return {
        outcome: propResult.outcome,
        notice: (notifications.onFailure || notifications.onIntervention) && {
          kind: propResult.outcome.status === "uncertain" ? "intervention" : "failure",
          automationId: ctx.config.id,
          automationName: ctx.config.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: propResult.outcome.status === "transient" ? "failed" : propResult.outcome.status,
          code: propResult.outcome.result,
          message: `Step "${step.id}" halted (${propResult.outcome.result}).`,
        },
      };
    }
    return null;
  }

  private recordSimulation(
    run: WorkflowRun,
    { step, stepIndex }: BoundStep,
    sim: ActionSimulationResult,
    started: number,
  ): RunEnd | null {
    const { ctx, def, templateContext } = run;
    const durationMs = Math.round(performance.now() - started);
    this.recovery.atomic(() => {
      this.recovery.markStepSucceeded(ctx.run.id, step.id, {
        outputName: step.output,
        output: sim.output,
        preview: sim.preview,
        aiUsed: sim.aiUsed,
        durationMs,
      });
      if (sim.stopWorkflow) this.skipRemaining(ctx.run.id, def.checklist, stepIndex);
    });
    templateContext.steps[step.id] = sim.output;
    if (step.output) templateContext.outputs[step.output] = sim.output;
    return sim.stopWorkflow ? { outcome: { status: "succeeded", result: "condition_not_met" } } : null;
  }

  private recordExecution(
    run: WorkflowRun,
    { step, stepIndex, input }: BoundStep,
    res: ActionExecutionResult,
    started: number,
  ): RunEnd | null {
    const { ctx, def, templateContext, notifications } = run;
    const durationMs = Math.round(performance.now() - started);
    const snapshotKey =
      step.action === "control.compare" && typeof input.key === "string"
        ? input.key
        : step.id;
    // A resumed run trusts a succeeded step. Its snapshot and an early stop must be there too.
    this.recovery.atomic(() => {
      this.recovery.markStepSucceeded(ctx.run.id, step.id, {
        outputName: step.output,
        output: res.output,
        outputRef: res.outputRef,
        preview: res.preview,
        aiUsed: res.aiUsed,
        aiModel: res.aiModel,
        durationMs,
      });
      this.recovery.saveSnapshot(ctx.config.id, snapshotKey, ctx.run.id, res.output);
      if (res.stopWorkflow) this.skipRemaining(ctx.run.id, def.checklist, stepIndex);
    });
    templateContext.steps[step.id] = res.output;
    if (step.output) templateContext.outputs[step.output] = res.output;
    if (!res.stopWorkflow) return null;

    const code = toDiagnosticCode(res.stopCode, "condition_not_met");
    return {
      outcome: { status: "succeeded", result: code },
      notice: notifications.onSuccess && {
        kind: "success",
        automationId: ctx.config.id,
        automationName: ctx.config.name,
        runId: ctx.run.id,
        stepId: step.id,
        status: "succeeded",
        code,
        message: `Workflow "${ctx.config.name}" ended early at "${step.id}" (${code}).`,
      },
    };
  }

  /** Ends the run when only the owner can take a failed attempt further. Null leaves it to the retry and error policy. */
  private stopFailedAttempt(
    run: WorkflowRun,
    { step, action }: BoundStep,
    err: unknown,
    norm: NormalizedStepError,
    durationMs: number,
  ): RunEnd | null {
    const { ctx, notifications } = run;
    if (norm.kind === "login_required") {
      this.recovery.markStepWaiting(
        ctx.run.id,
        step.id,
        "waiting_for_login",
        { reason: norm.code },
        durationMs,
      );
      return {
        outcome: { status: "waiting_for_login", result: "login_required" },
        notice: notifications.onIntervention && {
          kind: "intervention",
          automationId: ctx.config.id,
          automationName: ctx.config.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: "waiting_for_login",
          code: "login_required",
          message: `Workflow "${ctx.config.name}" needs site sign-in on step "${step.id}".`,
        },
      };
    }

    if (norm.kind === "uncertain" || (externalEffect(action) && !(err instanceof WorkflowStepError))) {
      const code = toDiagnosticCode(norm.code, "delivery_uncertain");
      this.recovery.markStepFailed(ctx.run.id, step.id, {
        status: "uncertain",
        errorCode: code,
        errorMessage: norm.message,
        durationMs,
      });
      return {
        outcome: { status: "uncertain", result: code },
        notice: (notifications.onFailure || notifications.onIntervention) && {
          kind: "intervention",
          automationId: ctx.config.id,
          automationName: ctx.config.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: "uncertain",
          code,
          message: `Step "${step.id}" ended with uncertain external outcome (${code}).`,
        },
      };
    }

    if (norm.kind === "input_required") {
      this.recovery.markStepWaiting(
        ctx.run.id,
        step.id,
        "waiting_for_input",
        { question: norm.question ?? norm.message, options: norm.options ?? null },
        durationMs,
      );
      return {
        outcome: { status: "review", result: "owner_input_required" },
        notice: notifications.onIntervention && {
          kind: "intervention",
          automationId: ctx.config.id,
          automationName: ctx.config.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: "review",
          code: "owner_input_required",
          message: `Workflow "${ctx.config.name}" asks: ${norm.question ?? norm.message}`,
        },
      };
    }
    return null;
  }

  /**
   * Answers a pending owner input request (`control.ask_owner`, ambiguity, or step error review)
   * and requeues the paused run so it resumes cleanly from the paused step.
   */
  submitOwnerInput(inputId: string, answer: unknown): WorkflowRunInputRecord {
    return this.recovery.atomic(() => {
      const answered = this.recovery.answerInput(inputId, answer);
      if (this.store) {
        const run = this.store.run(answered.runId);
        if (answered.kind === "error" && answer === "cancel") {
          if (run.status === "review" || run.status === "failed") {
            this.recovery.markStepFailed(answered.runId, answered.stepId, {
              status: "cancelled",
              errorCode: "owner_cancelled",
              errorMessage: "Cancelled by owner after step error.",
            });
            this.store.cancel(answered.runId);
          }
        } else if (run.status === "review" || run.status === "failed") {
          this.store.retry(answered.runId);
        }
      }
      return answered;
    });
  }

  /**
   * Pure dry-run simulator. Runs every step through `action.simulate()` with ZERO external
   * mutations or outbound sends, returning per-step previews, live-data flags, approval steps,
   * and an aggregated owner review summary.
   */
  async simulate(
    input: WorkflowDefinition | Definition | Automation | Record<string, unknown>,
    options: SimulateWorkflowOptions = {},
  ): Promise<WorkflowSimulationResult> {
    const capabilities = options.capabilities ?? this.getCapabilities();
    const validation = this.validate(input, capabilities);

    const emptyReview = {
      accounts: [] as string[],
      sites: [] as string[],
      dataAccessed: [] as string[],
      expectedFiles: [] as string[],
      recipients: [] as Array<{ channel: string; recipient: string; requiresApproval: boolean }>,
      aiDecisions: [] as Array<{ stepId: string; action: string; instruction?: string }>,
      approvalSteps: [] as string[],
      missingCapabilities: validation.missingCapabilities,
    };

    if (!validation.definition) {
      return {
        valid: false,
        validation,
        steps: [],
        review: emptyReview,
      };
    }

    const def = validation.definition;
    const policy = resolvePolicy(def.policy);

    const accounts = new Set<string>();
    const sites = new Set<string>();
    const dataAccessed = new Set<string>();
    const expectedFiles = new Set<string>();
    const recipients: Array<{ channel: string; recipient: string; requiresApproval: boolean }> = [];
    const recipientKeys = new Set<string>();
    const aiDecisions: Array<{ stepId: string; action: string; instruction?: string }> = [];
    const approvalSteps: string[] = [];

    if (def.trigger.kind === "mail") {
      accounts.add(def.trigger.account);
      dataAccessed.add("email");
    }

    const templateContext: WorkflowTemplateContext = {
      parameters: { ...def.parameters, ...(options.sampleParameters ?? {}) },
      trigger: { ...def.trigger, ...(options.sampleTrigger ?? {}) },
      previous: { ...(options.samplePrevious ?? {}) },
      outputs: {},
      steps: {},
      run: {
        id: "sim_run",
        automationId: "sim_auto",
        revision: 1,
        preview: true,
        eventKey: "sim",
        now: new Date().toISOString(),
      },
    };

    const runtimeState: WorkflowRuntimeState = {
      browserSessions: new Map(),
      activeBrowserKey: null,
      cleanups: [],
    };
    const abortController = new AbortController();
    const stepResults: WorkflowSimulationStepResult[] = [];
    let stopped = false;

    for (let idx = 0; idx < def.checklist.length; idx++) {
      const step = def.checklist[idx]!;
      const actionDef = this.catalog.get(step.action);

      if (stopped) {
        stepResults.push({
          stepId: step.id, action: step.action, title: step.title, status: "skipped",
          aiUsed: false, dependsOnLiveData: true, wouldRequireApproval: false,
          skippedReason: "stopped_by_condition", preview: {}, output: null, issues: [],
        });
        continue;
      }

      if (!actionDef) {
        stepResults.push({
          stepId: step.id,
          action: step.action,
          title: step.title,
          status: "error",
          aiUsed: false,
          dependsOnLiveData: false,
          wouldRequireApproval: false,
          preview: { error: `Unknown action "${step.action}"` },
          output: null,
          issues: [`Unregistered action: ${step.action}`],
        });
        continue;
      }

      if (step.when !== undefined) {
        try {
          const cond = evaluateCondition(step.when, templateContext);
          if (!cond.matched) {
            stepResults.push({
              stepId: step.id,
              action: step.action,
              title: step.title,
              status: "skipped",
              aiUsed: Boolean(actionDef.aiAssisted),
              dependsOnLiveData: true,
              wouldRequireApproval: false,
              preview: { skipped: true, reason: cond.reason },
              output: null,
              skippedReason: cond.reason,
              issues: [],
            });
            continue;
          }
        } catch (err) {
          stepResults.push({
            stepId: step.id,
            action: step.action,
            title: step.title,
            status: "error",
            aiUsed: Boolean(actionDef.aiAssisted),
            dependsOnLiveData: false,
            wouldRequireApproval: false,
            preview: { error: err instanceof Error ? err.message : String(err) },
            output: null,
            issues: [err instanceof Error ? err.message : String(err)],
          });
          continue;
        }
      }

      const { resolved: resolvedArgs, missingRefs } = stepInput(step, actionDef, templateContext);
      const parsed = actionDef.inputSchema.safeParse(resolvedArgs);

      const approvalReq = evaluateApprovalRequirement(
        step,
        actionDef,
        (parsed.success ? parsed.data : resolvedArgs) as Record<string, unknown>,
        policy,
      );
      if (approvalReq.required) {
        approvalSteps.push(step.id);
      }

      if (actionDef.aiAssisted) {
        aiDecisions.push({
          stepId: step.id,
          action: actionDef.id,
          ...(step.instruction ? { instruction: step.instruction } : {}),
        });
      }

      for (const perm of actionDef.permissions) {
        if (perm.startsWith("read_")) dataAccessed.add(perm.replace(/^read_/, ""));
        if (perm === "use_browser") dataAccessed.add("browser");
      }

      if (!parsed.success) {
        const schemaErrs = parsed.error.issues.map(
          (i) => `${i.path.join(".") || "input"}: ${i.message}`,
        );
        stepResults.push({
          stepId: step.id,
          action: step.action,
          title: step.title,
          status: "error",
          aiUsed: Boolean(actionDef.aiAssisted),
          dependsOnLiveData: missingRefs.length > 0,
          wouldRequireApproval: approvalReq.required,
          approvalReason: approvalReq.reasons.join(", ") || undefined,
          preview: { invalidInput: schemaErrs },
          output: null,
          issues: schemaErrs,
        });
        continue;
      }

      const simCtx: WorkflowActionContext = {
        runId: "sim_run",
        automationId: "sim_auto",
        step,
        stepIndex: idx,
        preview: true,
        signal: abortController.signal,
        guard: () => {},
        templateContext,
        services: this.services,
        recovery: this.recovery,
        runtimeState,
        sampleData: options.sampleData,
      };

      try {
        const sim = await actionDef.simulate(parsed.data as Record<string, unknown>, simCtx);
        stopped = sim.stopWorkflow === true;
        const output =
          options.sampleData && Object.hasOwn(options.sampleData, step.id)
            ? options.sampleData[step.id]
            : step.output && options.sampleData && Object.hasOwn(options.sampleData, step.output)
              ? options.sampleData[step.output]
              : sim.output;

        templateContext.steps[step.id] = output;
        if (step.output) templateContext.outputs[step.output] = output;

        for (const a of sim.reviewHints?.accounts ?? []) accounts.add(a);
        for (const s of sim.reviewHints?.sites ?? []) sites.add(s);
        for (const d of sim.reviewHints?.dataAccessed ?? []) dataAccessed.add(d);
        for (const f of sim.reviewHints?.expectedFiles ?? []) expectedFiles.add(f);
        for (const r of sim.reviewHints?.recipients ?? []) {
          const key = `${r.channel}:${r.recipient}`;
          if (!recipientKeys.has(key)) {
            recipientKeys.add(key);
            recipients.push({ ...r, requiresApproval: approvalReq.required });
          }
        }

        stepResults.push({
          stepId: step.id,
          action: step.action,
          title: step.title,
          status: "simulated",
          aiUsed: Boolean(sim.aiUsed ?? actionDef.aiAssisted),
          dependsOnLiveData: Boolean(sim.dependsOnLiveData || missingRefs.length > 0),
          wouldRequireApproval: approvalReq.required,
          approvalReason: approvalReq.reasons.join(", ") || undefined,
          preview: sim.preview,
          output,
          issues: sim.issues ?? [],
        });
      } catch (err) {
        stepResults.push({
          stepId: step.id,
          action: step.action,
          title: step.title,
          status: "error",
          aiUsed: Boolean(actionDef.aiAssisted),
          dependsOnLiveData: true,
          wouldRequireApproval: approvalReq.required,
          approvalReason: approvalReq.reasons.join(", ") || undefined,
          preview: { error: err instanceof Error ? err.message : String(err) },
          output: null,
          issues: [err instanceof Error ? err.message : String(err)],
        });
      }
    }

    return {
      valid: validation.valid && stepResults.every((s) => s.status !== "error"),
      validation,
      steps: stepResults,
      review: {
        accounts: [...accounts],
        sites: [...sites],
        dataAccessed: [...dataAccessed],
        expectedFiles: [...expectedFiles],
        recipients,
        aiDecisions,
        approvalSteps,
        missingCapabilities: validation.missingCapabilities,
      },
    };
  }

  private async handleAmbiguity(
    { ctx, def, policy, notifications }: WorkflowRun,
    step: WorkflowStep,
    norm: NormalizedStepError,
    durationMs = 0,
  ): Promise<Outcome> {
    if (policy.onAmbiguity === "ask_owner") {
      const question = norm.question ?? norm.message;
      this.recovery.atomic(() => {
        this.recovery.requestInput({
          runId: ctx.run.id,
          stepId: step.id,
          kind: "ambiguity",
          question,
          options: norm.options,
        });
        this.recovery.markStepWaiting(
          ctx.run.id,
          step.id,
          "waiting_for_input",
          { question, options: norm.options ?? null },
          durationMs,
        );
      });
      if (notifications.onIntervention) {
        await this.emitNotification({
          kind: "intervention",
          automationId: ctx.config.id,
          automationName: def.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: "review",
          code: "ambiguity_review",
          message: `Workflow "${def.name}" needs clarification on step "${step.id}": ${question}`,
        });
      }
      return { status: "review", result: "ambiguity_review" };
    }

    const code = toDiagnosticCode(norm.code, "ambiguous_input");
    this.recovery.markStepFailed(ctx.run.id, step.id, {
      status: "failed",
      errorCode: code,
      errorMessage: norm.message,
      durationMs,
    });
    if (notifications.onFailure) {
      await this.emitNotification({
        kind: "failure",
        automationId: ctx.config.id,
        automationName: def.name,
        runId: ctx.run.id,
        stepId: step.id,
        status: "failed",
        code,
        message: `Step "${step.id}" failed due to ambiguity (${code}).`,
      });
    }
    return { status: "failed", result: code };
  }

  private async handleTerminalStepError(
    { ctx, def, policy, notifications, templateContext }: WorkflowRun,
    step: WorkflowStep,
    err: { code: string; message: string; durationMs: number },
  ): Promise<Outcome | null> {
    const code = toDiagnosticCode(err.code, "step_failed");
    const effective = step.onError && step.onError !== "inherit" ? step.onError : policy.onError;

    if (effective === "continue") {
      this.recovery.markStepFailed(ctx.run.id, step.id, {
        status: "failed",
        errorCode: code,
        errorMessage: err.message,
        durationMs: err.durationMs,
      });
      templateContext.steps[step.id] = { error: code };
      return null;
    }

    if (effective === "ask_owner") {
      const question = `Step "${step.title ?? step.id}" failed (${code}): ${err.message}. How should Toro proceed?`;
      this.recovery.atomic(() => {
        this.recovery.requestInput({
          runId: ctx.run.id,
          stepId: step.id,
          kind: "error",
          question,
          options: ["retry", "skip", "cancel"],
        });
        this.recovery.markStepWaiting(
          ctx.run.id,
          step.id,
          "waiting_for_input",
          { errorCode: code, errorMessage: err.message },
          err.durationMs,
        );
      });
      if (notifications.onIntervention || notifications.onFailure) {
        await this.emitNotification({
          kind: "intervention",
          automationId: ctx.config.id,
          automationName: def.name,
          runId: ctx.run.id,
          stepId: step.id,
          status: "review",
          code: "step_error_review",
          message: question,
        });
      }
      return { status: "review", result: "step_error_review" };
    }

    this.recovery.markStepFailed(ctx.run.id, step.id, {
      status: "failed",
      errorCode: code,
      errorMessage: err.message,
      durationMs: err.durationMs,
    });
    if (notifications.onFailure) {
      await this.emitNotification({
        kind: "failure",
        automationId: ctx.config.id,
        automationName: def.name,
        runId: ctx.run.id,
        stepId: step.id,
        status: "failed",
        code,
        message: `Workflow "${def.name}" failed on step "${step.id}" (${code}).`,
      });
    }
    return { status: "failed", result: code };
  }

  private skipRemaining(runId: string, checklist: WorkflowStep[], after: number): void {
    for (const step of checklist.slice(after + 1)) {
      this.recovery.markStepSkipped(runId, step.id, "stopped_by_condition");
    }
  }

  private async emitNotification(event: WorkflowNotificationEvent): Promise<void> {
    if (!this.services.notify) return;
    try {
      await this.services.notify(event);
    } catch {
      // Notification transport errors must never break workflow execution.
    }
  }
}
