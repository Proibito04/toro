import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { createBillHandler, fixturePdf } from "../src/automations/billing/index.js";
import type { ApprovalBridge, Execution, Invoice, Portal } from "../src/automations/contracts.js";
import { automationInvoices, billingSql } from "../src/db/automation-billing.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";

// Importing this file puts a new temporary database and folder around every test

export const parameters = {
  provider: "fixture", account: "DEMO-001", recipient: "390000000001@s.whatsapp.net", shareBps: 5000,
};
export let dir: string;
export let database: ToroDatabase;

/** Also reopens it, after a test closed it to hand the file to another process. */
export function openDatabase() {
  database = createDatabase(path.join(dir, "toro.db"));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-billing-"));
  openDatabase();
  database.sqlite.exec(billingSql);
});
afterEach(() => {
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

export function context(runId = "run_1", over: { parameters?: object; mode?: "preview" | "live"; preview?: boolean } = {}) {
  const abort = new AbortController();
  const steps: string[] = [];
  const guard = vi.fn();
  const ctx: Execution = {
    config: {
      id: "aut_1", revision: 1, enabled: true, retired: false, nextAt: null, name: "Bill", handler: "bill", version: 1,
      parameters: { ...parameters, ...over.parameters }, trigger: { kind: "manual" }, mode: over.mode ?? "live",
    },
    run: {
      id: runId, automationId: "aut_1", revision: 1, eventKey: runId, preview: over.preview ?? false,
      status: "running", attempts: 1, step: "", result: null, createdAt: "", updatedAt: "",
    },
    token: "token", signal: abort.signal, guard, checkpoint: (step) => { steps.push(step); },
  };
  return { ctx, abort, steps, guard };
}

/** Writes a real pending action, like the real bridge, but accepts any number of them. */
export function fakeBridge(approvals = new ApprovalService(database)) {
  const propose = vi.fn((ctx: Execution, invoiceId: string, invoice: Invoice, shareCents: number) => {
    const known = database.sqlite.prepare(
      "SELECT 1 FROM pending_actions WHERE json_extract(payload_json, '$.runId') = ?"
    ).get(ctx.run.id);
    if (!known) {
      approvals.createPendingAction({
        actionType: "send_whatsapp_message", previewText: "test",
        payload: { runId: ctx.run.id, invoiceId, shareCents, totalCents: invoice.totalCents },
      });
    }
    return { status: "waiting_for_approval" as const, result: "approval_requested" };
  });
  return { propose, reconcile: vi.fn() } satisfies ApprovalBridge;
}

export function setup(document: Buffer | null = fixturePdf()) {
  const attachment = vi.fn(async (_ctx: Execution): Promise<Buffer | null> => document);
  const portal = {
    open: vi.fn(async (_ctx: Execution): Promise<Buffer | "waiting_for_login"> => fixturePdf()),
    close: vi.fn(async () => {}),
  } satisfies Portal;
  const approvals = fakeBridge();
  const archiveRoot = path.join(dir, "invoices");
  const handler = createBillHandler({ database, archiveRoot, attachment, portal, approvals });
  return { handler, attachment, portal, approvals, archiveRoot };
}

export const invoices = () => database.db.select().from(automationInvoices).all();
export const actions = () => database.sqlite.prepare("SELECT payload_json FROM pending_actions").pluck().all()
  .map((json) => JSON.parse(json as string));
export const files = (root: string) => fs.existsSync(root) ? fs.readdirSync(root) : [];
