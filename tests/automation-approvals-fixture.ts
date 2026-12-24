import { vi } from "vitest";
import type { Automation, Execution, Outcome, Run, RunStatus, RunStore } from "../src/automations/contracts.js";
import { ExternalActionApprovals, type ExternalActionProposal } from "../src/automations/shared/action-approvals.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";

export const CONTACT = "393330000001@s.whatsapp.net";
export const PROPOSAL: ExternalActionProposal = {
  namespace: "reminder", businessKey: "2026/0042", actionType: "send_whatsapp_message",
  payload: { jid: CONTACT, text: "The meeting moved to 10:00." }, previewText: `Message to ${CONTACT}\n"The meeting moved to 10:00."`,
};
/** The same key with another message. */
export const CHANGED = { payload: { jid: CONTACT, text: "The meeting moved to 11:00." } };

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
  const cards: string[] = [];
  bridge.onProposed((id) => { cards.push(id); });

  const execution = (runId: string, guard = () => {}): Execution => {
    const run = store.run(runId);
    return {
      run, config: store.get(run.automationId), token: "token", signal: new AbortController().signal, guard,
      checkpoint: () => {},
    };
  };
  /** What the worker does: execute, then record the outcome. */
  const work = (runId: string, over: Partial<ExternalActionProposal> = {}): Outcome => {
    const outcome = bridge.propose(execution(runId), { ...PROPOSAL, ...over });
    store.set(runId, outcome.status as RunStatus, outcome.result);
    return outcome;
  };
  const actions = () => database.sqlite.prepare("SELECT id, status FROM pending_actions ORDER BY rowid").all() as
    { id: string; status: string }[];
  const version = (id: string) => actionVersion(approvals.getAction(id)!);
  /** An action waiting for the owner. */
  const waiting = (runId = "run_1") => {
    if (!store.automations.has("auto_1")) store.automation();
    store.start(runId);
    work(runId);
    return actions().at(-1)!.id;
  };
  const confirm = (id: string) => bridge.approve(id, version(id).slice(0, 20));
  return { database, approvals, bridge, store, send, flags, cards, execution, work, actions, version, waiting, confirm };
}
