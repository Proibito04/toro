import { vi } from "vitest";
import type { Automation, Execution, Run, RunStatus, RunStore } from "../src/automations/contracts.js";
import { installedRegistry } from "../src/automations/handlers.js";
import { ExternalActionApprovals } from "../src/automations/shared/action-approvals.js";
import { insertDelivery } from "../src/automations/shared/dedup.js";
import { AutomationStore } from "../src/automations/store.js";
import { WorkflowStepApprovals, type WorkflowStepApprovalsOptions } from "../src/automations/workflow/approvals.js";
import { WorkflowEngine } from "../src/automations/workflow/engine.js";
import { WorkflowRecoveryStore } from "../src/automations/workflow/recovery.js";
import { extractWorkflowPayload } from "../src/automations/workflow/schema.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService, payloadHash } from "../src/services/approval.service.js";

export const CONTACT = "393330000001@s.whatsapp.net";
const TEXT = "The meeting moved to 10:00.";
export const PROPOSAL = {
  actionType: "send_whatsapp_message" as const, payload: { jid: CONTACT, text: TEXT },
  previewText: `Message to ${CONTACT}\n"${TEXT}"`,
};
export const CHANGED = { text: "The meeting moved to 11:00." };

/** A single message step, including the durable wait that the worker records before an owner can approve. */
export function messageStep(
  database: ToroDatabase,
  store: Pick<RunStore, "get" | "run" | "resolve">,
  actions: ApprovalService,
  options?: WorkflowStepApprovalsOptions,
) {
  const recovery = new WorkflowRecoveryStore(database.sqlite);
  const coordinator = new WorkflowStepApprovals(database, store, actions, recovery, options);
  function request(ctx: Execution, message: { jid?: string; text?: string; dedupKey?: string; ttlMinutes?: number } = {}) {
    const { jid = CONTACT, text = TEXT, dedupKey = "2026/0042", ttlMinutes } = message;
    const step = { id: "send", action: "whatsapp.send", recipient: jid, text, dedupKey };
    recovery.initSteps(ctx.run.id, [step]);
    const result = coordinator.propose(ctx, step, {
      actionType: "send_whatsapp_message", channel: "whatsapp", recipient: jid, text, dedupKey, ttlMinutes,
      payload: { jid, text }, previewText: `Message to ${jid}\n"${text}"`, summary: { jid },
    });
    if (result.kind === "waiting") {
      recovery.markStepWaiting(ctx.run.id, step.id, "waiting_for_approval", { actionId: result.actionId });
    }
    return result;
  }
  return { coordinator, request };
}

/** Run a real one-step workflow with a stable delivery key, including across restarts. */
export function messageRuns(database: ToroDatabase, text = TEXT, dedupKey = "2026/0042") {
  const store = new AutomationStore(database);
  const service = new ApprovalService(database);
  const send = vi.fn(async (_payload: Record<string, unknown>): Promise<unknown> => ({ sent: true }));
  service.registerHandler("send_whatsapp_message", send);
  const bridge = new ExternalActionApprovals(database, store, service, () => true);
  const recovery = new WorkflowRecoveryStore(database.sqlite);
  const coordinator = new WorkflowStepApprovals(database, store, service, recovery);
  bridge.setWorkflowGate(action => coordinator.gate(action));
  const engine = new WorkflowEngine({ store, recovery, approvals: coordinator, services: {} });
  const registry = installedRegistry({ workflow: ctx => engine.execute(ctx) });
  const definition = (message: string) => registry.validate({
    name: "Send", handler: "workflow", mode: "live", trigger: { kind: "manual" },
    checklist: [{ id: "send", action: "whatsapp.send", recipient: "390000000001@s.whatsapp.net", text: message, dedupKey }],
  });
  const [saved] = store.list();
  const config = saved ?? store.setState(store.create(definition(text), null).id, 1, "resume");
  const work = async (event: string, message = text) => {
    let current = store.get(config.id);
    if (extractWorkflowPayload(current).checklist[0].text !== message) {
      const updated = store.update(current.id, current.revision, definition(message), null);
      current = store.setState(updated.id, updated.revision, "resume");
    }
    const run = store.admit(config.id, current.revision, event);
    const claim = store.claim(store.due(10).find(item => item.runId === run.id)!, 60_000)!;
    const outcome = await registry.get(current.handler, current.version).execute({
      ...claim, signal: new AbortController().signal,
      checkpoint: step => store.checkpoint(claim, step),
      guard() { if (!store.owns(claim)) throw new Error("Lost claim"); },
    });
    store.finish(claim, outcome);
    return store.run(run.id);
  };
  return { store, service, send, coordinator, recovery, config, work };
}

/** Only what the bridge may use. It outlives a restart, like the real one. */
export class FakeRunStore {
  readonly automations = new Map<string, Automation>();
  readonly runs = new Map<string, Run>();

  automation(id = "auto_1", patch: Partial<Automation> = {}): Automation {
    const config: Automation = {
      id, name: id, handler: "heartbeat", version: 1, revision: 1, enabled: true, retired: false, nextAt: null,
      mode: "live", trigger: { kind: "manual" }, parameters: {}, ...patch,
    };
    this.automations.set(id, config);
    return config;
  }

  start(id: string, automationId = "auto_1", patch: Partial<Run> = {}): Run {
    const run: Run = {
      id, automationId, revision: this.get(automationId).revision, eventKey: id, preview: false, status: "running",
      attempts: 1, step: "", result: null, createdAt: "", updatedAt: "", ...patch,
    };
    this.runs.set(id, run);
    return run;
  }

  get(id: string): Automation {
    const config = this.automations.get(id);
    if (!config) throw new Error(`Unknown automation ${id}`);
    return { ...config };
  }

  run(id: string): Run {
    const run = this.runs.get(id);
    if (!run) throw new Error(`Unknown run ${id}`);
    return { ...run };
  }

  set(id: string, status: RunStatus, result: string | null = null): void {
    Object.assign(this.runs.get(id)!, { status, result });
  }

  resolve(id: string, expected: RunStatus, status: RunStatus, result: string): boolean {
    if (this.run(id).status !== expected) return false;
    this.set(id, status, result);
    return true;
  }
}

/** One Toro process. Give the same path and store to a second one to restart it. */
export function boot({ path = ":memory:", store = new FakeRunStore(), handler = true } = {}) {
  const database = createDatabase(path);
  const approvals = new ApprovalService(database);
  const send = vi.fn(async (_payload: Record<string, unknown>): Promise<unknown> => ({ sent: true }));
  if (handler) approvals.registerHandler("send_whatsapp_message", send);
  const flags = { enabled: true, online: true };
  const bridge = new ExternalActionApprovals(
    database, store as unknown as RunStore, approvals, () => flags.enabled, () => flags.online,
  );
  const { coordinator, request } = messageStep(database, store, approvals, {
    enabled: () => flags.enabled, transportReady: () => flags.online,
  });
  bridge.setWorkflowGate(action => coordinator.gate(action));
  const cards: string[] = [];
  coordinator.onProposed((id) => { cards.push(id); });

  const execution = (runId: string, guard = () => {}): Execution => {
    const run = store.run(runId);
    return {
      run, config: store.get(run.automationId), token: "token", signal: new AbortController().signal, guard,
      checkpoint: () => {},
    };
  };
  /** What the worker does: execute, then record the outcome. */
  const work = (runId: string, over?: Parameters<typeof request>[1]) => {
    const result = request(execution(runId), over);
    if ("outcome" in result) store.set(runId, result.outcome.status as RunStatus, result.outcome.result);
    return result;
  };
  const actions = () => database.sqlite.prepare("SELECT id, status FROM pending_actions ORDER BY rowid").all() as
    { id: string; status: string }[];
  const version = (id: string) => actionVersion(approvals.getAction(id)!);
  /** An action waiting for the owner. */
  const waiting = (runId = "run_1") => {
    if (!store.automations.has("auto_1")) store.automation();
    store.start(runId);
    const result = work(runId);
    if (result.kind !== "waiting") throw new Error("Missing workflow approval");
    return result.actionId;
  };
  /** A non-workflow delivery from an earlier version, still subject to the registered gate. */
  const legacy = (runId = "run_1", businessKey = runId) => {
    if (!store.automations.has("auto_1")) store.automation();
    const run = store.start(runId, "auto_1", { status: "waiting_for_approval" });
    const action = approvals.createPendingAction({ ...PROPOSAL, requestedBy: "automation" });
    insertDelivery(database.sqlite, {
      namespace: "reminder", businessKey, runId, automationId: run.automationId, revision: run.revision,
      actionId: action.id, actionVersion: actionVersion(action), payloadHash: payloadHash(action.payloadJson),
    });
    return action.id;
  };
  const confirm = (id: string) => approvals.approveExternalAction(
    id, approvals.isWorkflowAction(id) ? version(id) : version(id).slice(0, 20),
  );
  return { database, approvals, bridge, coordinator, request, store, send, flags, cards, execution, work, actions, version, waiting, legacy, confirm };
}
