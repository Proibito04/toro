import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService, actionVersion } from "../src/services/approval.service.js";
import { AutomationStore } from "../src/automations/store.js";
import { AutomationControls } from "../src/automations/controls.js";
import { HandlerRegistry, heartbeat } from "../src/automations/registry.js";
import { Dispatcher } from "../src/automations/dispatcher.js";
import { LitequeQueue } from "../src/automations/queue.js";
import { createBillHandler, fixturePdf } from "../src/automations/billing/index.js";
import { BillApprovals } from "../src/automations/approvals.js";

test("two mail events and a portal copy share one archive and one Telegram approval", async () => {
  const root = mkdtempSync(join(tmpdir(), "toro-billing-"));
  const db = createDatabase(join(root, "toro.db"));
  const store = new AutomationStore(db);
  const actions = new ApprovalService(db);
  const approvals = new BillApprovals(db, store, actions, () => true);
  const send = vi.fn(async () => ({ accepted: true }));
  actions.registerHandler("send_whatsapp_message", send);
  const bytes = fixturePdf();
  const attachment = vi.fn(async ctx => ctx.run.eventKey.startsWith("mail:") ? bytes : null);
  const portal = { open: vi.fn(async () => bytes), close: async () => {} };
  const archiveRoot = join(root, "archive");
  const registry = new HandlerRegistry([heartbeat, createBillHandler({ database: db, archiveRoot, approvals, attachment, portal })]);
  const controls = new AutomationControls(store, registry);
  const dispatcher = new Dispatcher(store, registry, new LitequeQueue(join(root, "queue.db")));
  try {
    const draft = controls.create({
      name: "Fixture", handler: "bill", mode: "live", trigger: { kind: "manual" },
      parameters: { provider: "fixture", account: "DEMO-001", recipient: "390000000001@s.whatsapp.net", shareBps: 5000 },
    });
    const preview = controls.submit(draft.id, draft.revision, true);
    dispatcher.start();
    await vi.waitFor(() => expect(store.run(preview.id).status).toBe("succeeded"), { timeout: 5000 });
    expect(attachment).not.toHaveBeenCalled();
    expect(portal.open).not.toHaveBeenCalled();
    expect(actions.listPendingActions()).toEqual([]);
    const config = controls.change(draft.id, draft.revision, "resume");
    const runs = ["mail:one", "mail:two", "manual"].map(key => store.admit(config.id, config.revision, key));
    await dispatcher.tick();
    await vi.waitFor(() => {
      expect(runs.map(run => store.run(run.id).status)).toEqual(["waiting_for_approval", "succeeded", "succeeded"]);
    }, { timeout: 7000 });
    expect(portal.open).toHaveBeenCalledTimes(1);
    expect(readdirSync(archiveRoot, { recursive: true }).filter(file => String(file).endsWith(".pdf"))).toHaveLength(1);
    const pending = actions.listPendingActions();
    expect(pending).toHaveLength(1);
    const [action] = pending;
    const { text } = JSON.parse(action.payloadJson);
    expect(text).toContain("41.70");
    expect(text).toContain("83.41");
    expect(send).not.toHaveBeenCalled();
    const version = actionVersion(action);
    await Promise.allSettled([actions.approveBill(action.id, version), actions.approveBill(action.id, version)]);
    approvals.reconcile();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.run(runs[0].id).status).toBe("succeeded");
    expect(() => controls.retry(runs[0].id)).toThrow();
  } finally {
    await dispatcher.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a replacement recipient requires a fresh decision while the archive stays unique", async () => {
  const root = mkdtempSync(join(tmpdir(), "toro-revision-"));
  const db = createDatabase(join(root, "toro.db"));
  const store = new AutomationStore(db);
  const service = new ApprovalService(db);
  const approvals = new BillApprovals(db, store, service, () => true);
  const send = vi.fn(async () => ({ ok: true }));
  service.registerHandler("send_whatsapp_message", send);
  const archiveRoot = join(root, "archive");
  const handler = createBillHandler({ database: db, archiveRoot, approvals, attachment: async () => fixturePdf() });
  const controls = new AutomationControls(store, new HandlerRegistry([handler]));
  const definition = {
    name: "Test", handler: "bill", mode: "live", trigger: { kind: "manual" },
    parameters: { provider: "fixture", account: "DEMO-001", recipient: "390000000001@s.whatsapp.net", shareBps: 5000 },
  };
  const submit = async (id: string, revision: number) => {
    controls.change(id, revision, "resume");
    const run = controls.submit(id, revision, false);
    const claim = store.claim(store.due(1)[0]!, 60_000)!;
    store.finish(claim, await handler.execute({
      ...claim, signal: new AbortController().signal, guard: () => expect(store.owns(claim)).toBe(true),
      checkpoint: step => store.checkpoint(claim, step),
    }));
    expect(store.run(run.id).status).toBe("waiting_for_approval");
    return service.listPendingActions()[0]!;
  };
  try {
    const { id } = controls.create(definition);
    const first = await submit(id, 1);
    const recipient = "390000000002@s.whatsapp.net";
    const next = controls.update(id, 1, { ...definition, parameters: { ...definition.parameters, recipient } });
    expect(next.enabled).toBe(false);
    expect((await service.approveBill(first.id, actionVersion(first))).executed).toBe(false);
    const second = await submit(id, next.revision);
    expect(second.id).not.toBe(first.id);
    expect(approvals.state(first.id)).toBe("withdrawn");
    expect(service.listPendingActions()).toHaveLength(1);
    expect(readdirSync(archiveRoot)).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    await service.approveBill(second.id, actionVersion(second));
    expect(send.mock.calls).toMatchObject([[{ jid: recipient }, { id: second.id }]]);
  } finally { db.close(); rmSync(root, { force: true, recursive: true }); }
});
