import type { ToroDatabase } from "../../db/client.js";
import type { PendingActionRow } from "../../db/schema.js";
import {
  actionVersion,
  payloadHash,
  WORKFLOW_DELIVERY_NAMESPACE,
  type ActionResolutionResult,
  type ApprovalService,
  type PendingActionType,
  type WhatsAppAttachmentMeta,
} from "../../services/approval.service.js";
import { newId, nowIso, safeJsonParse } from "../../utils/ids.js";
import type { Execution, Outcome, RunStatus, RunStore } from "../contracts.js";
import {
  checkDeliveryDeduplication,
  getDeliveryByActionId,
  getLatestDelivery,
  insertDelivery,
  migrateSharedDedup,
  transitionDeliveryState,
  type DeliveryRow,
  type DeliveryState,
} from "../shared/dedup.js";
import type { WorkflowRecoveryStore } from "./recovery.js";
import type {
  DeliveryPayloadFingerprint,
  StepApprovalRequest,
  WorkflowStep,
  WorkflowStepApprovalOutcome,
  WorkflowStepApprovalRecord,
} from "./types.js";

const DEFAULT_TTL_MINUTES = 48 * 60;
const ANNOUNCE_RETRY_MS = 60_000;
const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "waiting_for_login",
  "waiting_for_approval",
];

/**
 * Computes the canonical SHA-256 hash covering every delivery-critical field:
 * channel, recipient, text, caption, attachment SHA-256, attachment name, and action type.
 * Any change to any of these fields produces a different hash and forces a fresh owner approval.
 */
export function canonicalDeliveryPayloadHash(fingerprint: DeliveryPayloadFingerprint): string {
  const canonical = JSON.stringify({
    actionType: fingerprint.actionType,
    attachmentName: fingerprint.attachmentName,
    attachmentSha256: fingerprint.attachmentSha256,
    caption: fingerprint.caption,
    channel: fingerprint.channel,
    recipient: fingerprint.recipient,
    text: fingerprint.text,
  });
  return payloadHash(canonical);
}

export function fingerprintFromApprovalRequest(req: StepApprovalRequest): DeliveryPayloadFingerprint {
  return {
    channel: req.channel,
    recipient: req.recipient,
    text: req.text ?? "",
    caption: req.caption ?? "",
    attachmentSha256: req.attachmentSha256 ?? "",
    attachmentName: req.attachmentName ?? "",
    actionType: req.actionType,
  };
}

function approvalHash(fingerprint: DeliveryPayloadFingerprint, payload: Record<string, unknown>): string {
  return payloadHash(JSON.stringify([canonicalDeliveryPayloadHash(fingerprint), payload]));
}

/** Keep approved and replayed receipts consistent with the action catalog. Document
 * bytes have been released by this point, but the approved metadata is immutable. */
function deliveryOutput(action: PendingActionRow): unknown {
  const result = safeJsonParse<unknown>(action.resultJson, { ok: true });
  if (!result || typeof result !== "object" || action.actionType === "workflow_step") return result;
  const payload = safeJsonParse<Record<string, unknown>>(action.payloadJson, {});
  if (action.actionType === "send_telegram_message") {
    return { ...result, channel: "telegram", recipient: payload.externalChatId };
  }
  const file = Array.isArray(payload.attachments) && payload.attachments[0];
  return file ? { ...result, attachmentName: file.filename, attachmentSha256: file.sha256 } : result;
}

/** Reconstruct the actual delivery from the transport fields, independent of the card. */
function matchesProposal(action: PendingActionRow, record: WorkflowStepApprovalRecord): boolean {
  const summary = safeJsonParse<Record<string, unknown>>(record.summaryJson, {});
  if (summary?.actionPayloadHash !== payloadHash(action.payloadJson)) return false;
  const payload = safeJsonParse<Record<string, unknown>>(action.payloadJson, {});
  if (!payload || typeof payload !== "object") return false;
  let file: WhatsAppAttachmentMeta | undefined;
  if (payload.attachments !== undefined) {
    if (!Array.isArray(payload.attachments) || payload.attachments.length !== 1) return false;
    file = payload.attachments[0];
    if (!file?.sha256 || !file.filename || file.sizeBytes !== summary.sizeBytes) return false;
  }
  if (file?.filename !== summary.attachmentName || file?.sha256 !== summary.attachmentSha256) return false;
  if (action.actionType === "workflow_step") {
    return payload.stepId === record.stepId && typeof payload.inputHash === "string" &&
      payload.channel === summary.channel && payload.recipient === summary.recipient;
  }
  const whatsapp = action.actionType === "send_whatsapp_message";
  if (!whatsapp && action.actionType !== "send_telegram_message") return false;
  const channel = whatsapp ? "whatsapp" : "telegram";
  const recipient = whatsapp ? payload.jid : payload.externalChatId;
  const text = payload.text;
  if (typeof recipient !== "string" || !recipient || typeof text !== "string" ||
    channel !== summary.channel || recipient !== summary.recipient) return false;
  // Old path-only proposals cannot be dispatched as plain text.
  if ((!whatsapp && file) || payload.attachment || payload.filePath || payload.fileRef) return false;
  return record.payloadHash === approvalHash({
    actionType: whatsapp ? "send_whatsapp_message" : "send_telegram_message",
    channel, recipient, text, caption: file ? text : "",
    attachmentName: file?.filename ?? "", attachmentSha256: file?.sha256 ?? "",
  }, payload);
}

export type WorkflowApprovalListener = (
  actionId: string,
  record: WorkflowStepApprovalRecord,
) => void | Promise<void>;

export interface WorkflowStepApprovalsOptions {
  enabled?: () => boolean;
  transportReady?: (actionType: PendingActionType) => boolean;
  /**
   * Transitions a paused multi-step run back to `queued` once an intermediate step is approved
   * and executed. Defaults to `store.resolve(runId, expected, "queued", reason)`.
   */
  requeueRun?: (
    runId: string,
    expected: "waiting_for_approval",
    reason: string,
  ) => boolean;
  autoReconcileOnChange?: boolean;
  /** Backoff before retrying a failed approval notification (defaults to 60s). */
  announceRetryMs?: number;
}

export type ProposeStepApprovalResult =
  | { kind: "preview_skipped" }
  | { kind: "authorized" }
  | { kind: "duplicate"; delivery: DeliveryRow; output: unknown }
  | {
      kind: "waiting";
      actionId: string;
      version: string;
      delivery: DeliveryRow;
      outcome: Outcome;
    }
  | { kind: "settled"; outcome: Outcome };

/**
 * Step-level external approval coordinator for multi-step workflows.
 *
 * - Binds every approval to both the delivery fingerprint and the complete resolved payload.
 * - A workflow_step grants permission only. The worker must resolve the same inputs again before execution.
 * - Requests a fresh approval whenever recipient, text, caption, or attachment changes.
 * - Deduplicates already-completed deliveries so crash/restart/retries never repeat a completed send.
 * - On approval, atomically executes the external action, marks step `succeeded` with delivery output,
 *   and calls `requeueRun(runId, "waiting_for_approval", "step_approved")` for multi-step continuation
 *   (or completes the run immediately if it was the final step).
 * - Transitions to `uncertain` on mid-flight error or crash so no automatic resend ever happens.
 */
export class WorkflowStepApprovals {
  private readonly listeners = new Set<WorkflowApprovalListener>();
  private readonly announced = new Set<string>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly announceRetryMs: number;
  private readonly enabled: () => boolean;
  private readonly transportReady: (actionType: PendingActionType) => boolean;
  private readonly requeueRun: (
    runId: string,
    expected: "waiting_for_approval",
    reason: string,
  ) => boolean;
  private draining = false;
  private disposed = false;
  private readonly unsubscribeChange?: () => void;

  constructor(
    private readonly database: ToroDatabase,
    private readonly store: Pick<RunStore, "get" | "run" | "resolve">,
    private readonly approvals: ApprovalService,
    private readonly recovery: WorkflowRecoveryStore,
    options: WorkflowStepApprovalsOptions = {},
  ) {
    migrateSharedDedup(database.sqlite);
    // Permission-only deliveries are re-resolved by the worker after approval.
    // Retain a private review copy only while the owner is deciding. WhatsApp
    // already has its own immutable transport copy and needs no additional one.
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS pending_workflow_file_previews (
        action_id TEXT PRIMARY KEY REFERENCES pending_actions(id) ON DELETE CASCADE,
        content BLOB NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS clear_pending_workflow_file_previews AFTER UPDATE OF status ON pending_actions
      WHEN NEW.action_type='workflow_step' AND NEW.status<>'pending' BEGIN
        DELETE FROM pending_workflow_file_previews WHERE action_id=NEW.id;
      END;
    `);
    approvals.registerHandler("workflow_step", async () => ({ authorized: true }));
    this.announceRetryMs = options.announceRetryMs ?? ANNOUNCE_RETRY_MS;
    this.enabled = options.enabled ?? (() => true);
    this.transportReady = options.transportReady ?? (() => true);
    this.requeueRun =
      options.requeueRun ??
      ((runId, expected, reason) => this.store.resolve(runId, expected, "queued", reason));

    if (options.autoReconcileOnChange !== false) {
      this.unsubscribeChange = approvals.onChange(() => {
        if (!this.database.sqlite.inTransaction) {
          this.reconcile();
        }
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.unsubscribeChange?.();
  }

  onProposed(listener: WorkflowApprovalListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  state(actionId: string): DeliveryState | null {
    const row = getDeliveryByActionId(this.database.sqlite, actionId);
    return row?.namespace === WORKFLOW_DELIVERY_NAMESPACE ? this.effectiveState(row) : null;
  }

  /**
   * Proposes an external step action for owner approval inside an `IMMEDIATE` transaction.
   * Never creates pending actions or performs outbound I/O in preview mode.
   */
  propose(
    ctx: Execution,
    step: WorkflowStep,
    request: StepApprovalRequest,
    options: { preventDuplicates?: boolean } = {},
  ): ProposeStepApprovalResult {
    if (ctx.run.preview || ctx.config.mode !== "live") {
      return { kind: "preview_skipped" };
    }
    this.approvals.expireStaleActions();

    const fingerprint = fingerprintFromApprovalRequest(request);
    const permission = request.actionType === "workflow_step";
    // Keep potentially large or private generic inputs out of the approval card and its stored payload.
    const payload = permission ? {
      workflowAction: step.action,
      stepId: step.id,
      channel: request.channel,
      recipient: request.recipient,
      inputHash: payloadHash(JSON.stringify(request.payload)),
      ...(request.channel === "telegram" ? {
        text: request.text, caption: request.caption, attachments: request.payload.attachments,
      } : {}),
    } : request.payload;
    const payloadJson = JSON.stringify(payload);
    const canonicalHash = approvalHash(fingerprint, payload);
    const businessKey = request.dedupKey
      ? `${ctx.config.id}:key:${request.dedupKey}:${step.id}`
      : `${ctx.config.id}:${ctx.run.eventKey}:${step.id}`;

    const { result, announceRecord } = this.database.sqlite
      .transaction(() => {
        ctx.guard();
        if (!this.enabled()) {
          return {
            result: {
              kind: "settled",
              outcome: { status: "review", result: "automations_disabled" },
            } satisfies ProposeStepApprovalResult,
          };
        }

        const config = this.store.get(ctx.config.id);
        if (
          config.retired ||
          !config.enabled ||
          config.mode !== "live" ||
          config.revision !== ctx.run.revision
        ) {
          return {
            result: {
              kind: "settled",
              outcome: { status: "review", result: "automation_changed" },
            } satisfies ProposeStepApprovalResult,
          };
        }

        // A permission belongs only to this run and step. If its inputs changed, never
        // resurrect an older grant, even if a subsequent edit reverts to the old value.
        let latest = this.recovery.getLatestStepApproval(ctx.run.id, step.id);
        const deliveryKey = permission
          ? latest?.payloadHash === canonicalHash ? latest.deliveryKey : newId("permission")
          : options.preventDuplicates === false ? `${businessKey}:run:${ctx.run.id}` : businessKey;
        if (latest && !latest.outcome && latest.deliveryKey !== deliveryKey) {
          const previous = getDeliveryByActionId(this.database.sqlite, latest.actionId);
          const previousState = previous ? this.effectiveState(previous) : "uncertain";
          if (!previous || previousState === "uncertain") {
            if (previous && previous.settledAt === null) this.settleDeliveryRow(previous, true);
            else this.recovery.settleStepApproval(latest.actionId, "uncertain");
            return {
              result: {
                kind: "settled",
                outcome: { status: "uncertain", result: "delivery_uncertain" },
              } satisfies ProposeStepApprovalResult,
            };
          }
          if (previousState === "proposed") {
            this.withdraw(previous);
          } else if (previousState === "sending") {
            return {
              result: {
                kind: "settled",
                outcome: { status: "review", result: "action_already_proposed" },
              } satisfies ProposeStepApprovalResult,
            };
          } else {
            if (previous.settledAt === null) this.settleDeliveryRow(previous, true);
            else this.recovery.settleStepApproval(latest.actionId, previousState, previous.settledAt);
            if (previousState === "executed") {
              return {
                result: {
                  kind: "settled",
                  outcome: { status: "review", result: "action_already_executed" },
                } satisfies ProposeStepApprovalResult,
              };
            }
          }
          latest = this.recovery.getLatestStepApproval(ctx.run.id, step.id);
        }

        // Reconcile any open delivery on this key whose underlying action already reached a
        // terminal state before checking deduplication, so stale 'proposed'/'sending' rows
        // never bypass an owner rejection or collide on the active-key unique index.
        const prior = getLatestDelivery(
          this.database.sqlite,
          WORKFLOW_DELIVERY_NAMESPACE,
          deliveryKey,
        );
        if (prior && prior.settledAt === null) {
          const liveState = this.effectiveState(prior);
          if (liveState !== "proposed" && liveState !== "sending") {
            // The owner can reject while a different run is still preparing its wait.
            // Keep its delivery open so reconciliation can resolve that wait.
            const ownerStatus = prior.runId !== ctx.run.id ? this.store.run(prior.runId).status : null;
            if (ownerStatus && ownerStatus !== "waiting_for_approval" && ACTIVE_RUN_STATUSES.includes(ownerStatus)) {
              return {
                result: {
                  kind: "settled",
                  outcome: { status: "review", result: "action_already_proposed" },
                } satisfies ProposeStepApprovalResult,
              };
            }
            this.settleDeliveryRow(prior, prior.runId === ctx.run.id);
            latest = this.recovery.getLatestStepApproval(ctx.run.id, step.id);
          }
        }

        const check = checkDeliveryDeduplication(
          this.database.sqlite,
          WORKFLOW_DELIVERY_NAMESPACE,
          deliveryKey,
          canonicalHash,
        );

        switch (check.kind) {
          case "blocked_uncertain": {
            const own = check.delivery.runId === ctx.run.id;
            return {
              result: {
                kind: "settled",
                outcome: own
                  ? { status: "uncertain", result: "delivery_uncertain" }
                  : { status: "review", result: "earlier_delivery_uncertain" },
              } satisfies ProposeStepApprovalResult,
            };
          }
          case "duplicate": {
            const existing = check.delivery.actionId ? this.approvals.getAction(check.delivery.actionId) : null;
            if (permission) {
              if (latest?.outcome === "executed" && latest.actionId === existing?.id &&
                existing.actionType === "workflow_step" && existing.status === "executed" &&
                safeJsonParse<{ authorized?: boolean }>(existing.resultJson, {}).authorized === true &&
                existing.payloadJson === payloadJson && !this.isStale(check.delivery)) {
                return { result: { kind: "authorized" } satisfies ProposeStepApprovalResult };
              }
              return { result: {
                kind: "settled", outcome: { status: "review", result: "approval_changed" },
              } satisfies ProposeStepApprovalResult };
            }
            const output = existing?.resultJson
              ? deliveryOutput(existing)
              : { duplicate: true, deliveryId: check.delivery.id };
            return { result: { kind: "duplicate", delivery: check.delivery, output } satisfies ProposeStepApprovalResult };
          }
          case "blocked_in_flight": {
            const own = check.delivery.runId === ctx.run.id;
            const currentState = this.effectiveState(check.delivery);
            if (currentState === "proposed" && check.delivery.actionId && !this.isStale(check.delivery)) {
              if (own) {
                const action = this.approvals.getAction(check.delivery.actionId)!;
                const record = this.recovery.getStepApproval(action.id);
                return {
                  result: {
                    kind: "waiting",
                    actionId: action.id,
                    version: actionVersion(action),
                    delivery: check.delivery,
                    outcome: { status: "waiting_for_approval", result: "waiting_for_owner" },
                  } satisfies ProposeStepApprovalResult,
                  announceRecord: record ?? undefined,
                };
              }
              return {
                result: {
                  kind: "duplicate",
                  delivery: check.delivery,
                  output: { duplicate: true, deliveryId: check.delivery.id },
                } satisfies ProposeStepApprovalResult,
              };
            }
            if (currentState === "sending") {
              if (own) {
                return {
                  result: {
                    kind: "waiting",
                    actionId: check.delivery.actionId ?? "",
                    version: check.delivery.actionVersion ?? "",
                    delivery: check.delivery,
                    outcome: { status: "waiting_for_approval", result: "waiting_for_owner" },
                  } satisfies ProposeStepApprovalResult,
                };
              }
              return {
                result: {
                  kind: "duplicate",
                  delivery: check.delivery,
                  output: { duplicate: true, deliveryId: check.delivery.id },
                } satisfies ProposeStepApprovalResult,
              };
            }
            // Stale proposed delivery -> withdraw so we can create a fresh one
            if (check.delivery.actionId) {
              this.approvals.withdrawExternalAction(check.delivery.actionId, "automation_changed");
            }
            this.settleDeliveryRow(check.delivery, true);
            break;
          }
          case "conflict": {
            const currentState = this.effectiveState(check.delivery);
            if (currentState === "proposed" && check.delivery.runId === ctx.run.id) {
              this.withdraw(check.delivery);
              break;
            }
            if (currentState === "executed") {
              // An earlier delivery already executed under this business key with a different payload.
              // If deduplicating by custom key, require explicit owner review; if same step on a new
              // payload outside custom dedupKey, deliveryKey already includes eventKey.
              return {
                result: {
                  kind: "settled",
                  outcome: { status: "review", result: "action_already_executed" },
                } satisfies ProposeStepApprovalResult,
              };
            }
            return {
              result: {
                kind: "settled",
                outcome: { status: "review", result: "action_already_proposed" },
              } satisfies ProposeStepApprovalResult,
            };
          }
          case "previously_rejected": {
            return {
              result: {
                kind: "settled",
                outcome: { status: "rejected", result: "owner_rejected" },
              } satisfies ProposeStepApprovalResult,
            };
          }
          case "clear":
            break;
        }

        const action = this.approvals.createPendingAction({
          actionType: request.actionType,
          payload,
          whatsappAttachment: request.whatsappAttachment,
          previewText: request.previewText,
          requestedBy: "automation",
          ttlMinutes: request.ttlMinutes ?? DEFAULT_TTL_MINUTES,
        });
        if (action.payloadJson !== payloadJson) throw new Error("Approval payload differs from the proposed contents.");
        if (permission && request.reviewBytes) {
          this.database.sqlite.prepare("INSERT INTO pending_workflow_file_previews (action_id, content) VALUES (?, ?)")
            .run(action.id, request.reviewBytes);
        }

        const version = actionVersion(action);
        const delivery = insertDelivery(this.database.sqlite, {
          namespace: WORKFLOW_DELIVERY_NAMESPACE,
          businessKey: deliveryKey,
          payloadHash: canonicalHash,
          runId: ctx.run.id,
          automationId: config.id,
          revision: config.revision,
          actionId: action.id,
          actionVersion: version,
          state: "proposed",
        });

        const record = this.recovery.recordStepApproval({
          actionId: action.id,
          runId: ctx.run.id,
          stepId: step.id,
          automationId: config.id,
          revision: config.revision,
          deliveryKey,
          payloadHash: canonicalHash,
          summary: {
            ...request.summary,
            channel: fingerprint.channel,
            recipient: fingerprint.recipient,
            attachmentName: fingerprint.attachmentName || undefined,
            attachmentSha256: fingerprint.attachmentSha256 || undefined,
            actionPayloadHash: payloadHash(action.payloadJson),
          },
        });

        return {
          result: {
            kind: "waiting",
            actionId: action.id,
            version,
            delivery,
            outcome: { status: "waiting_for_approval", result: "waiting_for_owner" },
          } satisfies ProposeStepApprovalResult,
          announceRecord: record,
        };
      })
      .immediate();

    if (announceRecord && !this.database.sqlite.inTransaction) {
      this.announce(announceRecord);
    }

    return result;
  }

  private withdraw(delivery: DeliveryRow): void {
    if (!delivery.actionId || !this.approvals.withdrawExternalAction(delivery.actionId, "payload_changed")) {
      throw new Error("The previous workflow proposal is no longer pending.");
    }
    this.recovery.settleStepApproval(delivery.actionId, "withdrawn");
    transitionDeliveryState(this.database.sqlite, delivery.id, "withdrawn");
    this.clearAnnouncement(delivery.actionId);
  }

  /**
   * Atomically claims and executes an approved workflow step action.
   * Marks delivery `executed`, marks step `succeeded` with delivery output, and calls
   * `requeueRun(runId, "waiting_for_approval", "step_approved")` when more steps remain
   * (or completes the run immediately if it was the final step).
   */
  async approve(actionId: string, version: string): Promise<ActionResolutionResult> {
    const res = await this.approvals.approveExternalAction(actionId, version, (action) =>
      this.gate(action),
    );
    if (res.executed || res.action.status === "failed" || res.action.status === "expired") {
      this.database.sqlite
        .transaction(() => {
          const fresh = getDeliveryByActionId(this.database.sqlite, actionId);
          if (fresh?.namespace === WORKFLOW_DELIVERY_NAMESPACE && fresh.settledAt === null) {
            this.settleDeliveryRow(fresh);
          }
        })
        .immediate();
    }
    return res;
  }

  /** Rejects a pending step approval, cancelling the step and resolving the run cleanly. */
  reject(actionId: string, version: string): PendingActionRow {
    const rejected = this.approvals.rejectExternalAction(actionId, version);
    this.reconcile();
    return rejected;
  }

  async drain(timeoutMs = 10_000): Promise<void> {
    this.draining = true;
    await this.approvals.drainExternalActions(timeoutMs);
  }

  /**
   * Reconciles all open workflow step approvals:
   * - Expires stale pending actions
   * - Withdraws proposals whose automation was edited/retired or payload was tampered
   * - Marks interrupted mid-flight sends as `uncertain`
   * - Settles executed/rejected/expired/failed approvals into step & run state
   */
  reconcile(): void {
    this.approvals.expireStaleActions();
    const open = this.recovery.listOpenStepApprovals();
    const errors: unknown[] = [];
    for (const record of open) {
      try {
        const announceLater = this.database.sqlite
          .transaction(() => {
            const delivery = getDeliveryByActionId(this.database.sqlite, record.actionId);
            if (!delivery) {
              this.recovery.settleStepApproval(record.actionId, "uncertain");
              return null;
            }
            if (delivery.settledAt !== null) {
              this.recovery.settleStepApproval(
                record.actionId,
                delivery.state as WorkflowStepApprovalOutcome,
                delivery.settledAt,
              );
              return null;
            }
            if (this.effectiveState(delivery) === "proposed" && this.isStale(delivery)) {
              this.approvals.withdrawExternalAction(record.actionId, "automation_changed");
            }
            this.settleDeliveryRow(delivery);
            const refreshed = getDeliveryByActionId(this.database.sqlite, record.actionId);
            const action = this.approvals.getAction(record.actionId);
            if (
              refreshed &&
              action &&
              this.effectiveState(refreshed) === "proposed" &&
              this.refusal(refreshed, action) === null
            ) {
              return record;
            }
            return null;
          })
          .immediate();

        if (announceLater) {
          this.announce(announceLater);
        }
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `Could not reconcile ${errors.length} workflow approval(s)`);
    }
  }

  gate(action: PendingActionRow): string | null {
    const delivery = getDeliveryByActionId(this.database.sqlite, action.id);
    if (!delivery || delivery.namespace !== WORKFLOW_DELIVERY_NAMESPACE) {
      return "This action is not registered for workflow step approval.";
    }
    const problem = this.refusal(delivery, action);
    if (problem) return problem;
    if (this.draining || (action.actionType !== "workflow_step" && !this.transportReady(action.actionType as PendingActionType))) {
      return "Transport is unavailable. Reconnect and confirm again.";
    }
    if (action.actionType === "send_whatsapp_message") {
      // Check the separate BLOB before claiming. The handler also verifies it when reading the bytes.
      try {
        this.approvals.getWhatsAppAttachment(action.id);
      } catch {
        return "The proposed document changed or is missing. It needs a new review.";
      }
    }
    transitionDeliveryState(this.database.sqlite, delivery.id, "sending", null);
    return null;
  }

  private refusal(delivery: DeliveryRow, action: PendingActionRow): string | null {
    if (!this.enabled()) return "Automations are off.";
    if (delivery.state !== "proposed" || action.status !== "pending") return "This action is no longer awaiting approval.";
    const record = this.recovery.getStepApproval(action.id);
    if (!record || record.outcome !== null) return "Workflow step approval record missing.";
    if (this.isStale(delivery)) {
      return "The automation changed or was cancelled. The action needs a new review.";
    }
    const config = this.store.get(delivery.automationId);
    const run = this.store.run(delivery.runId);
    if (config.mode !== "live" || run.preview) return "A preview cannot send anything.";
    if (!config.enabled) return "The automation is paused. Resume it, then confirm.";
    return run.status === "waiting_for_approval" &&
      this.recovery.getStep(run.id, record.stepId)?.status === "waiting_for_approval"
      ? null
      : "The action is still being prepared. Try again in a moment.";
  }

  private settleDeliveryRow(delivery: DeliveryRow, close = false): void {
    const state = this.effectiveState(delivery);
    if (state === "proposed" || state === "sending") return;
    const actionId = delivery.actionId;
    const record = actionId ? this.recovery.getStepApproval(actionId) : null;
    const action = actionId ? this.approvals.getAction(actionId) : null;
    const ts = nowIso();

    if (state === "executed") {
      const permission = action?.actionType === "workflow_step";
      const output = action ? deliveryOutput(action) : { ok: true };
      if (record) {
        if (permission) {
          this.database.sqlite.prepare(`
            UPDATE automation_run_steps SET status = 'pending'
            WHERE run_id = ? AND step_id = ? AND status = 'waiting_for_approval'
          `).run(record.runId, record.stepId);
        } else {
          this.recovery.markStepSucceeded(record.runId, record.stepId, { output });
          this.recovery.saveSnapshot(record.automationId, record.stepId, record.runId, output);
        }
        this.recovery.settleStepApproval(record.actionId, "executed", ts);
      }
      transitionDeliveryState(this.database.sqlite, delivery.id, "executed", ts);
      if (actionId) this.clearAnnouncement(actionId);

      const hasMore = record
        ? this.recovery.hasRemainingSteps(record.runId, record.stepId)
        : false;
      if (permission || hasMore) {
        this.requeueRun(delivery.runId, "waiting_for_approval", "step_approved");
      } else {
        this.store.resolve(delivery.runId, "waiting_for_approval", "succeeded", "workflow_succeeded");
      }
      return;
    }

    let runStatus: RunStatus;
    let runResult: string;
    let stepStatus: "failed" | "uncertain" | "cancelled";

    switch (state) {
      case "rejected":
        runStatus = "rejected";
        runResult = "owner_rejected";
        stepStatus = "cancelled";
        break;
      case "expired":
        runStatus = "expired";
        runResult = "approval_expired";
        stepStatus = "failed";
        break;
      case "failed":
        runStatus = "failed";
        runResult = "send_not_started";
        stepStatus = "failed";
        break;
      case "withdrawn":
        runStatus = "review";
        runResult = "approval_withdrawn";
        stepStatus = "cancelled";
        break;
      case "uncertain":
      default:
        runStatus = "uncertain";
        runResult = "delivery_uncertain";
        stepStatus = "uncertain";
        break;
    }

    const resolved = this.store.resolve(delivery.runId, "waiting_for_approval", runStatus, runResult);
    if (!resolved && !close && ACTIVE_RUN_STATUSES.includes(this.store.run(delivery.runId).status)) {
      return;
    }

    if (record) {
      this.recovery.markStepFailed(record.runId, record.stepId, {
        status: stepStatus,
        errorCode: runResult,
        errorMessage: `Approval settled as ${state}`,
      });
      this.recovery.settleStepApproval(record.actionId, state, ts);
    }
    if (actionId) this.clearAnnouncement(actionId);
    transitionDeliveryState(this.database.sqlite, delivery.id, state, ts);
  }

  private effectiveState(delivery: DeliveryRow): DeliveryState {
    if (delivery.settledAt !== null) return delivery.state;
    if (!delivery.actionId) return "uncertain";
    const action = this.approvals.getAction(delivery.actionId);
    const result = safeJsonParse<{ uncertain?: unknown; dismissed?: unknown }>(
      action?.resultJson,
      {},
    );
    switch (action?.status) {
      case "pending":
        return "proposed";
      case "executed":
      case "expired":
        return action.status;
      case "rejected":
        return result.dismissed ? "withdrawn" : "rejected";
      case "failed":
        return result.uncertain ? "uncertain" : "failed";
      case "approved":
        return this.approvals.isSending(delivery.actionId) ? "sending" : "uncertain";
      default:
        return "uncertain";
    }
  }

  private isStale(delivery: DeliveryRow): boolean {
    if (!delivery.actionId) return true;
    const action = this.approvals.getAction(delivery.actionId);
    if (!action) return true;
    const record = this.recovery.getStepApproval(delivery.actionId);
    if (!record || record.runId !== delivery.runId || record.automationId !== delivery.automationId ||
      record.revision !== delivery.revision || record.deliveryKey !== delivery.businessKey ||
      record.payloadHash !== delivery.payloadHash ||
      this.recovery.getLatestStepApproval(record.runId, record.stepId)?.actionId !== action.id) return true;
    const config = this.store.get(delivery.automationId);
    const run = this.store.run(delivery.runId);
    return (
      action.requestedBy !== "automation" ||
      actionVersion(action) !== delivery.actionVersion ||
      !matchesProposal(action, record) ||
      run.automationId !== delivery.automationId || run.revision !== delivery.revision ||
      config.retired ||
      config.revision !== delivery.revision ||
      !ACTIVE_RUN_STATUSES.includes(run.status)
    );
  }

  private clearAnnouncement(actionId: string): void {
    this.announced.delete(actionId);
    const timer = this.retryTimers.get(actionId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(actionId);
    }
  }

  private announce(record: WorkflowStepApprovalRecord): void {
    if (
      this.disposed ||
      this.listeners.size === 0 ||
      this.announced.has(record.actionId) ||
      this.approvals.hasCard(record.actionId)
    ) {
      return;
    }
    this.announced.add(record.actionId);
    const deliveries = [...this.listeners].map(async (listener) => listener(record.actionId, record));
    void Promise.all(deliveries).catch(() => {
      if (this.disposed) {
        this.announced.delete(record.actionId);
        return;
      }
      if (this.announceRetryMs <= 0) {
        this.announced.delete(record.actionId);
        return;
      }
      const existing = this.retryTimers.get(record.actionId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        this.retryTimers.delete(record.actionId);
        this.announced.delete(record.actionId);
      }, this.announceRetryMs);
      timer.unref();
      this.retryTimers.set(record.actionId, timer);
    });
  }
}
