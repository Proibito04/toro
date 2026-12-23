import { vi } from "vitest";
import { BillApprovals } from "../src/automations/approvals.js";
import type { Automation, Execution, Invoice, Outcome, Run, RunStatus, RunStore } from "../src/automations/contracts.js";
import { createDatabase } from "../src/db/client.js";
import { approvalSql } from "../src/db/automation-approvals.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";

export const CONTACT = "393330000001@s.whatsapp.net";
export const INVOICE: Invoice = {
  provider: "Luce Finta", account: "ACC-1", number: "2026/0042", period: "nov 2026", due: "2027-01-15",
  currency: "EUR", totalCents: 8341,
};
export const SHARE = 4170;

/** Only what the bridge may use. It outlives a restart, like the real one. */
export class FakeRunStore {
  readonly automations = new Map<string, Automation>();
  readonly runs = new Map<string, Run>();

  automation(id = "auto_1", patch: Partial<Automation> = {}): Automation {
    const config: Automation = {
      id, name: id, handler: "bill", version: 1, revision: 1, enabled: true, retired: false, nextAt: null,
      mode: "live", trigger: { kind: "manual" },
      parameters: { provider: INVOICE.provider, account: INVOICE.account, recipient: CONTACT, shareBps: 5000 }, ...patch,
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
  database.sqlite.exec(approvalSql);
  const approvals = new ApprovalService(database);
  const send = vi.fn(async (_payload: Record<string, unknown>): Promise<unknown> => ({ sent: true }));
  if (handler) approvals.registerHandler("send_whatsapp_message", send);
  const flags = { enabled: true };
  const bills = new BillApprovals(database, store as unknown as RunStore, approvals, () => flags.enabled);
  const cards: string[] = [];
  bills.onProposed((id) => { cards.push(id); });

  const execution = (runId: string, guard = () => {}): Execution => {
    const run = store.run(runId);
    return {
      run, config: store.get(run.automationId), token: "token", signal: new AbortController().signal, guard,
      checkpoint: () => {},
    };
  };
  /** What the worker does: execute, then record the outcome. */
  const work = (runId: string, invoice: Partial<Invoice> = {}, { invoiceId = "inv_1", share = SHARE } = {}): Outcome => {
    const outcome = bills.propose(execution(runId), invoiceId, { ...INVOICE, ...invoice }, share);
    store.set(runId, outcome.status as RunStatus, outcome.result);
    return outcome;
  };
  const actions = () => database.sqlite.prepare("SELECT id, status FROM pending_actions ORDER BY rowid").all() as
    { id: string; status: string }[];
  const version = (id: string) => actionVersion(approvals.getAction(id)!);
  /** A bill waiting for the owner. */
  const waiting = (runId = "run_1") => {
    if (!store.automations.has("auto_1")) store.automation();
    store.start(runId);
    work(runId);
    return actions().at(-1)!.id;
  };
  const confirm = (id: string) => approvals.approveBill(id, version(id).slice(0, 20));
  return { database, approvals, bills, store, send, flags, cards, execution, work, actions, version, waiting, confirm };
}
