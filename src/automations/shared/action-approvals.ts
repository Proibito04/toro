import type { ToroDatabase } from "../../db/client.js";
import type { PendingActionRow } from "../../db/schema.js";
import {
  actionVersion,
  payloadHash,
  WORKFLOW_DELIVERY_NAMESPACE,
  type ActionResolutionResult,
  type ApprovalService,
  type ExternalActionGate,
  type PendingActionType,
} from "../../services/approval.service.js";
import { nowIso, safeJsonParse } from "../../utils/ids.js";
import type { Execution, Outcome, RunStatus, RunStore } from "../contracts.js";
import {
  getDeliveryByActionId,
  getLatestDelivery,
  insertDelivery,
  listOpenDeliveries,
  transitionDeliveryState,
  type DeliveryRow,
  type DeliveryState,
} from "./dedup.js";

export type ExternalApprovalListener = (actionId: string) => void | Promise<void>;

export interface ExternalActionProposal {
  namespace: string;
  businessKey: string;
  actionType: PendingActionType;
  payload: Record<string, unknown>;
  previewText: string;
  ttlMinutes?: number;
}

export interface ReconcileDeliveryResult {
  runId: string;
  deliveryId: string;
  status: "succeeded" | "cancelled";
  result: "owner_confirmed_sent" | "owner_confirmed_not_sent";
  decision: "sent" | "not_sent";
  decidedAt: string;
}

const DEFAULT_TTL_MINUTES = 48 * 60;
const ANNOUNCE_RETRY_MS = 60_000;
const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "waiting_for_login",
  "waiting_for_approval",
];

const SETTLED_OUTCOMES: Record<
  Exclude<DeliveryState, "proposed" | "sending">,
  Outcome & { status: RunStatus }
> = {
  executed: { status: "succeeded", result: "action_executed" },
  rejected: { status: "rejected", result: "owner_rejected" },
  expired: { status: "expired", result: "approval_expired" },
  failed: { status: "failed", result: "send_not_started" },
  uncertain: { status: "uncertain", result: "delivery_uncertain" },
  withdrawn: { status: "review", result: "approval_withdrawn" },
};

const WAITING: Outcome = { status: "waiting_for_approval", result: "waiting_for_owner" };
const DUPLICATE: Outcome = { status: "succeeded", result: "duplicate_delivery" };
const review = (result: string): Outcome => ({ status: "review", result });

const RECONCILE_RESOLUTIONS = {
  sent: { state: "executed", status: "succeeded", result: "owner_confirmed_sent" },
  not_sent: { state: "withdrawn", status: "cancelled", result: "owner_confirmed_not_sent" },
} as const;

/**
 * Generic external-action review & reconciliation bridge.
 *
 * Guarantees:
 * - Cryptographic `actionVersion` and `payloadHash` binding between proposed payload and approved send.
 * - Non-editable payloads (`requestedBy: "automation"` enforced by `ApprovalService`).
 * - Synchronous `IMMEDIATE` claim transaction before external I/O.
 * - `uncertain` delivery state on mid-flight error or crash (blocking any automatic re-send).
 * - Graceful shutdown drain that rejects new claims while awaiting in-flight sends.
 * - Automatic withdrawal when the owning automation is edited, retired, or its run ends.
 * - Owner-only manual reconciliation for `uncertain` deliveries with immutable audit rows.
 */
export class ExternalActionApprovals {
  private readonly listeners = new Set<ExternalApprovalListener>();
  private readonly announced = new Set<string>();
  private draining = false;
  private workflowGate?: ExternalActionGate;

  constructor(
    private readonly database: ToroDatabase,
    private readonly store: RunStore,
    private readonly approvals: ApprovalService,
    private readonly enabled: () => boolean,
    private readonly transportReady: () => boolean = () => true,
  ) {
    approvals.setExternalActionGate((action) => this.gate(action));
    approvals.onChange(() => {
      if (!database.sqlite.inTransaction) this.reconcile();
    });
  }

  /** Workflow steps have their own payload binding, recovery ledger and continuation rules. */
  setWorkflowGate(gate: ExternalActionGate): void {
    this.workflowGate = gate;
  }

  /** Subscribes to newly proposed actions that need owner review notification. */
  onProposed(listener: ExternalApprovalListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Current effective state of an action tracked by this bridge, or null if unknown. */
  state(actionId: string): DeliveryState | null {
    const row = getDeliveryByActionId(this.database.sqlite, actionId);
    return row ? this.stateOf(row) : null;
  }

  /**
   * Proposes an external action atomically inside an `IMMEDIATE` transaction.
   * Preview runs never create pending actions or touch external transports.
   */
  propose(ctx: Execution, request: ExternalActionProposal): Outcome {
    if (ctx.run.preview || ctx.config.mode !== "live") {
      return { status: "succeeded", result: "preview_no_approval" };
    }
    this.approvals.expireStaleActions();
    const { outcome, card } = this.database.sqlite
      .transaction(() => {
        ctx.guard();
        return this.proposeOnce(ctx, request);
      })
      .immediate();
    if (card && !this.database.sqlite.inTransaction) this.announce(card);
    return outcome;
  }

  /**
   * Claims and executes a proposed external action after verifying cryptographic version,
   * payload hash, live configuration revision, and transport readiness.
   */
  approve(actionId: string, version: string): Promise<ActionResolutionResult> {
    return this.approvals.approveExternalAction(actionId, version, (action) => this.gate(action));
  }

  /** Prevents new external claims and waits for in-flight sends to finish. */
  async drain(timeoutMs = 10_000): Promise<void> {
    this.draining = true;
    await this.approvals.drainExternalActions(timeoutMs);
  }

  /**
   * Mirrors settled approvals into runs, withdraws stale proposals (revision/state/version drift),
   * marks interrupted sends as `uncertain`, and notifies listeners of unannounced open cards.
   */
  reconcile(): void {
    this.approvals.expireStaleActions();
    const open = listOpenDeliveries(this.database.sqlite);
    const errors: unknown[] = [];
    for (const { actionId, namespace } of open) {
      if (!actionId || namespace === WORKFLOW_DELIVERY_NAMESPACE) continue;
      try {
        const showCard = this.database.sqlite
          .transaction(() => {
            const row = getDeliveryByActionId(this.database.sqlite, actionId);
            if (!row || row.settledAt !== null) return false;
            if (this.stateOf(row) === "proposed" && this.isStale(row)) {
              this.approvals.withdrawExternalAction(actionId, "automation_changed");
            }
            this.settle(row);
            const current = getDeliveryByActionId(this.database.sqlite, actionId);
            const action = this.approvals.getAction(actionId);
            return (
              !!current &&
              !!action &&
              this.stateOf(current) === "proposed" &&
              this.refusal(current, action) === null
            );
          })
          .immediate();
        if (showCard) this.announce(actionId);
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `Could not reconcile ${errors.length} automation approval(s)`);
    }
  }

  /**
   * Owner-only manual settlement for an `uncertain` delivery. Records an immutable audit entry
   * in `automation_delivery_reconciliations` and transitions the delivery and run atomically.
   */
  reconcileUncertain(runId: string, decision: "sent" | "not_sent"): ReconcileDeliveryResult {
    const { sqlite } = this.database;
    return sqlite
      .transaction(() => {
        const run = sqlite
          .prepare("SELECT status FROM automation_runs WHERE id = ?")
          .get(runId) as { status: RunStatus } | undefined;
        if (!run) throw Object.assign(new Error("Run not found."), { statusCode: 404 });
        if (run.status !== "uncertain") {
          throw Object.assign(new Error("This run is not uncertain, or it was already reconciled."), {
            statusCode: 409,
          });
        }
        const delivery = sqlite
          .prepare("SELECT id FROM automation_deliveries WHERE run_id = ? AND state = 'uncertain' LIMIT 1")
          .get(runId) as { id: string } | undefined;
        if (!delivery) {
          throw Object.assign(new Error("This run has no uncertain delivery to reconcile."), {
            statusCode: 409,
          });
        }
        const { state, status, result } = RECONCILE_RESOLUTIONS[decision];
        const decidedAt = nowIso();
        sqlite
          .prepare(
            `INSERT INTO automation_delivery_reconciliations
              (delivery_id, run_id, observed_state, decision, decided_at)
             VALUES (?, ?, 'uncertain', ?, ?)`,
          )
          .run(delivery.id, runId, decision, decidedAt);
        sqlite
          .prepare("UPDATE automation_deliveries SET state = ? WHERE id = ?")
          .run(state, delivery.id);
        sqlite
          .prepare("UPDATE automation_runs SET status = ?, result = ?, updated_at = ? WHERE id = ?")
          .run(status, result, decidedAt, runId);
        return { runId, deliveryId: delivery.id, status, result, decision, decidedAt };
      })
      .immediate();
  }

  private proposeOnce(
    ctx: Execution,
    request: ExternalActionProposal,
  ): { outcome: Outcome; card?: string } {
    if (request.namespace === WORKFLOW_DELIVERY_NAMESPACE || request.actionType === "workflow_step") {
      throw new Error("Workflow approvals must be proposed by the workflow coordinator.");
    }
    if (!this.enabled()) return { outcome: review("automations_disabled") };
    const config = this.store.get(ctx.config.id);
    if (config.retired || !config.enabled || config.mode !== "live" || config.revision !== ctx.run.revision) {
      return { outcome: review("automation_changed") };
    }

    const encodedPayload = JSON.stringify(request.payload);
    const hash = payloadHash(encodedPayload);
    const previous = getLatestDelivery(this.database.sqlite, request.namespace, request.businessKey);

    if (previous) {
      const own = previous.runId === ctx.run.id;
      const same = previous.payloadHash === hash;
      const state = this.stateOf(previous);
      switch (state) {
        case "proposed":
          if (this.isStale(previous) || (own && !same)) break;
          if (own && previous.actionId) return { outcome: WAITING, card: previous.actionId };
          return { outcome: same ? DUPLICATE : review("action_already_proposed") };
        case "sending":
          if (own) return { outcome: WAITING };
          return { outcome: same ? DUPLICATE : review("action_already_proposed") };
        case "uncertain":
          return { outcome: own ? SETTLED_OUTCOMES.uncertain : review("earlier_delivery_uncertain") };
        case "executed":
          if (!same) return { outcome: review("action_already_executed") };
          return { outcome: own ? SETTLED_OUTCOMES.executed : DUPLICATE };
        case "rejected":
          if (same) return { outcome: SETTLED_OUTCOMES.rejected };
          break;
      }
      if (state === "proposed" && previous.actionId) {
        this.approvals.withdrawExternalAction(previous.actionId, "automation_changed");
      }
      if (previous.settledAt === null) this.settle(previous, true);
    }

    const action = this.approvals.createPendingAction({
      actionType: request.actionType,
      payload: request.payload,
      previewText: request.previewText,
      requestedBy: "automation",
      ttlMinutes: request.ttlMinutes ?? DEFAULT_TTL_MINUTES,
    });
    insertDelivery(this.database.sqlite, {
      namespace: request.namespace,
      businessKey: request.businessKey,
      payloadHash: hash,
      runId: ctx.run.id,
      automationId: config.id,
      revision: config.revision,
      actionId: action.id,
      actionVersion: actionVersion(action),
      state: "proposed",
    });
    return { outcome: WAITING, card: action.id };
  }

  /**
   * Synchronous gate executed inside `ApprovalService`'s `IMMEDIATE` claim transaction.
   * Returns an error string to refuse (leaving the action pending), or null and marks `sending`.
   */
  private gate(action: PendingActionRow): string | null {
    const row = getDeliveryByActionId(this.database.sqlite, action.id);
    if (!row) return "This action is not registered for automation approval.";
    if (row.namespace === WORKFLOW_DELIVERY_NAMESPACE) {
      if (this.draining || !this.enabled() || !this.workflowGate) return "Automations are off.";
      return this.workflowGate(action);
    }
    const problem = this.refusal(row, action);
    if (problem) return problem;
    if (this.draining || !this.transportReady()) {
      return "Transport is unavailable. Reconnect and confirm again.";
    }
    transitionDeliveryState(this.database.sqlite, row.id, "sending", null);
    return null;
  }

  private refusal(row: DeliveryRow, action: PendingActionRow): string | null {
    if (!this.enabled()) return "Automations are off.";
    if (row.state !== "proposed") return "This action is no longer awaiting approval.";
    if (row.actionVersion !== actionVersion(action) || row.payloadHash !== payloadHash(action.payloadJson)) {
      return "The proposed action changed. It needs a new review.";
    }
    if (this.isStale(row)) return "The automation changed or was cancelled. The action needs a new review.";
    const config = this.store.get(row.automationId);
    const run = this.store.run(row.runId);
    if (config.mode !== "live" || run.preview) return "A preview cannot send anything.";
    if (!config.enabled) return "The automation is paused. Resume it, then confirm.";
    return run.status === "waiting_for_approval"
      ? null
      : "The action is still being prepared. Try again in a moment.";
  }

  private settle(row: DeliveryRow, close = false): void {
    const state = this.stateOf(row);
    if (state === "proposed" || state === "sending") return;
    const { status, result } = SETTLED_OUTCOMES[state];
    const told = this.store.resolve(row.runId, "waiting_for_approval", status, result);
    if (!told && !close && ACTIVE_RUN_STATUSES.includes(this.store.run(row.runId).status)) return;
    if (row.actionId) this.announced.delete(row.actionId);
    transitionDeliveryState(this.database.sqlite, row.id, state, nowIso());
  }

  private stateOf(row: DeliveryRow): DeliveryState {
    if (row.settledAt !== null) return row.state;
    if (!row.actionId) return "uncertain";
    const action = this.approvals.getAction(row.actionId);
    const result = safeJsonParse<{ uncertain?: unknown; dismissed?: unknown }>(action?.resultJson, {});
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
        return this.approvals.isSending(row.actionId) ? "sending" : "uncertain";
      default:
        return "uncertain";
    }
  }

  private isStale(row: DeliveryRow): boolean {
    if (!row.actionId) return true;
    const action = this.approvals.getAction(row.actionId);
    const config = this.store.get(row.automationId);
    return (
      !action ||
      actionVersion(action) !== row.actionVersion ||
      payloadHash(action.payloadJson) !== row.payloadHash ||
      config.retired ||
      config.revision !== row.revision ||
      !ACTIVE_RUN_STATUSES.includes(this.store.run(row.runId).status)
    );
  }

  private announce(actionId: string): void {
    if (this.listeners.size === 0 || this.announced.has(actionId) || this.approvals.hasCard(actionId)) return;
    this.announced.add(actionId);
    const deliveries = [...this.listeners].map(async (listener) => listener(actionId));
    void Promise.all(deliveries).catch(() => {
      setTimeout(() => this.announced.delete(actionId), ANNOUNCE_RETRY_MS).unref();
    });
  }
}
