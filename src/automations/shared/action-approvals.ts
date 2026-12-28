import type { ToroDatabase } from "../../db/client.js";
import type { PendingActionRow } from "../../db/schema.js";
import {
  actionVersion,
  payloadHash,
  WORKFLOW_DELIVERY_NAMESPACE,
  type ApprovalService,
  type ExternalActionGate,
} from "../../services/approval.service.js";
import type { RunStatus, RunStore } from "../contracts.js";
import { getDeliveryByActionId, transitionDeliveryState, type DeliveryRow } from "./dedup.js";

const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "waiting_for_login",
  "waiting_for_approval",
];

/** Checks existing deliveries at claim time and delegates workflow steps to their own gate. */
export class ExternalActionApprovals {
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
  }

  /** Workflow steps have their own payload binding, recovery ledger and continuation rules. */
  setWorkflowGate(gate: ExternalActionGate): void {
    this.workflowGate = gate;
  }

  /** Prevents new external claims and waits for in-flight sends to finish. */
  async drain(timeoutMs = 10_000): Promise<void> {
    this.draining = true;
    await this.approvals.drainExternalActions(timeoutMs);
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
}
