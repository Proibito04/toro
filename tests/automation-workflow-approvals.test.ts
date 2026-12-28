import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerDecisionRoutes } from "../src/api/decisions.routes.js";
import type { ApiServerDeps } from "../src/api/server.js";
import { ExternalActionApprovals } from "../src/automations/shared/action-approvals.js";
import { sha256 } from "../src/automations/shared/files.js";
import { AutomationStore } from "../src/automations/store.js";
import {
  resolveNotifications, resolvePolicy, toAutomationDefinition, WorkflowEngine,
  WorkflowRecoveryStore, WorkflowStepApprovals, type WorkflowStep,
} from "../src/automations/workflow/index.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService, ReviewConflict } from "../src/services/approval.service.js";

const owner = { authorization: "Bearer test-owner" };
const base = "/api/mobile/decisions";
const jid = "393330000001@s.whatsapp.net";
const file = Buffer.from("%PDF-1.7 reviewed document");
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function fixture(checklist: WorkflowStep[]) {
  const filesRoot = mkdtempSync(join(tmpdir(), "workflow-approval-"));
  const db = createDatabase(":memory:");
  const store = new AutomationStore(db);
  const actions = new ApprovalService(db);
  // Registration order matches the daemon. A workflow must never be settled as a single shared delivery.
  const bridge = new ExternalActionApprovals(db, store, actions, () => true, () => false);
  const recovery = new WorkflowRecoveryStore(db.sqlite);
  const coordinator = new WorkflowStepApprovals(db, store, actions, recovery, {
    transportReady: type => type !== "workflow_step",
  });
  bridge.setWorkflowGate(action => coordinator.gate(action));
  const sendOwnerMessage = vi.fn(async () => ({ sent: true as const }));
  const sendFile = vi.fn(async () => ({ sent: true as const }));
  const engine = new WorkflowEngine({
    recovery, approvals: coordinator, store,
    services: { filesRoot, telegram: { isConfigured: () => true, sendOwnerMessage, sendFile } },
  });
  const automation = store.create(toAutomationDefinition({
    name: "Review delivery", handler: "workflow", version: 1, mode: "live", trigger: { kind: "manual" },
    parameters: {}, checklist, policy: resolvePolicy({ onError: "fail" }), notifications: resolveNotifications(),
  }), null);
  store.setState(automation.id, automation.revision, "resume");
  const run = store.admit(automation.id, automation.revision, "manual:review");
  const app = Fastify();
  const config = { TORO_API_KEY: "test-owner" };
  registerDecisionRoutes(app, { approvalService: actions, config } as unknown as ApiServerDeps);
  cleanups.push(async () => {
    await app.close();
    coordinator.dispose();
    db.close();
    rmSync(filesRoot, { recursive: true, force: true });
  });
  async function execute() {
    const dispatch = store.due(10).find(item => item.runId === run.id)!;
    const claim = store.claim(dispatch, 60_000)!;
    const result = await engine.execute({
      ...claim, signal: new AbortController().signal,
      guard() { if (!store.owns(claim)) throw new Error("Claim lost"); },
      checkpoint(step) { store.checkpoint(claim, step); },
    });
    store.finish(claim, result);
    coordinator.reconcile();
    return result.status;
  }
  function pending() {
    const [row] = actions.listPendingActions().filter(row => actions.isWorkflowAction(row.id));
    expect(row).toBeDefined();
    return { ...row, version: actionVersion(row), url: base + "/" + row.id };
  }
  return { db, run, store, actions, coordinator, recovery, config, app, filesRoot,
    sendOwnerMessage, sendFile, execute, pending };
}

describe("workflow approval coordinator across owner clients", () => {
  it("locks a WhatsApp document to the reviewed caption, JID and bytes and resumes at the next step once", async () => {
    const t = fixture([
      { id: "send", action: "message.send", channel: "whatsapp", recipient: "owner", jid,
        text: "Superseded", caption: "Final caption", attachment: "report.pdf", output: "receipt" },
      { id: "after", action: "telegram.send", text: "Delivered {{receipt.messageId}}" },
    ]);
    const path = join(t.filesRoot, "report.pdf");
    writeFileSync(path, file, { mode: 0o600 });
    const sending = Promise.withResolvers<void>();
    const send = vi.fn(async (payload, row) => {
      expect(payload).toMatchObject({ jid, text: "Final caption" });
      expect(t.actions.getWhatsAppAttachment(row.id)?.content).toEqual(file);
      await sending.promise;
      return { sent: true, messageId: "msg42" };
    });
    t.actions.registerHandler("send_whatsapp_message", send);
    expect(await t.execute()).toBe("waiting_for_approval");
    const { id, version, url, payloadJson, previewText } = t.pending();
    const meta = { filename: "report.pdf", sizeBytes: file.length, sha256: sha256(file), contentType: "application/pdf" };
    expect(JSON.parse(payloadJson)).toEqual({ jid, text: "Final caption", attachments: [meta] });
    expect(previewText).toContain(jid);
    expect(previewText).not.toContain("Superseded");
    writeFileSync(path, "replacement");
    t.actions.createPendingAction({ actionType: "send_whatsapp_message", requestedBy: "automation",
      payload: { jid, text: "private" }, previewText: "Other automation" });
    expect((await t.app.inject({ url: base, headers: owner })).json()).toMatchObject([{
      id, version, locked: true, recipient: jid, text: "Final caption", attachments: [meta], canRestyle: false,
    }]);
    expect((await t.app.inject({ url: base + "?api_key=test-owner" })).json()).toEqual([]);
    t.config.TORO_API_KEY = "";
    expect((await t.app.inject({ url: base, headers: owner })).json()).toEqual([]);
    expect((await t.app.inject({ url, headers: owner })).statusCode).toBe(404);
    t.config.TORO_API_KEY = "test-owner";
    const approve = (payload: unknown) => t.app.inject({ method: "POST", url: url + "/approve", headers: owner, payload });
    expect((await approve({ version, text: "altered" })).statusCode).toBe(400);
    expect((await approve({ version: version.slice(0, 20) })).statusCode).toBe(409);
    expect((await t.actions.approveAction(id)).executed).toBe(false);
    expect((await t.actions.approveExternalAction(id, version.slice(0, 20))).executed).toBe(false);
    expect(() => t.actions.rejectAction(id)).toThrow(ReviewConflict);
    expect(() => t.coordinator.reject(id, version.slice(0, 20))).toThrow(ReviewConflict);
    expect(send).not.toHaveBeenCalled();

    const mobile = approve({ version }).then(response => response);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect((await t.coordinator.approve(id, version)).executed).toBe(false);
    expect((await approve({ version })).statusCode).toBe(409);
    expect((await t.app.inject({ method: "POST", url: url + "/reject", headers: owner, payload: { version } })).statusCode).toBe(409);
    t.coordinator.reconcile();
    expect(t.store.run(t.run.id).status).toBe("waiting_for_approval");
    sending.resolve();
    expect((await mobile).json()).toMatchObject({ status: "executed" });
    expect(t.actions.getWhatsAppAttachment(id)).toBeNull();
    expect(t.store.run(t.run.id).status).toBe("queued");
    expect(await t.execute()).toBe("succeeded");
    expect(t.sendOwnerMessage).toHaveBeenCalledWith("Delivered msg42", { format: "plain" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("refuses corrupted bytes before the transport is claimed and permits one exact rejection", async () => {
    const t = fixture([{ id: "doc", action: "whatsapp.send", jid,
      attachment: { filename: "x.pdf", contentBase64: file.toString("base64") }, text: "Review" }]);
    const send = vi.fn();
    t.actions.registerHandler("send_whatsapp_message", send);
    expect(await t.execute()).toBe("waiting_for_approval");
    const { id, version, url, payloadJson } = t.pending();
    expect(payloadJson).not.toContain(file.toString("base64"));
    t.db.sqlite.prepare("UPDATE pending_whatsapp_attachments SET content = ? WHERE action_id = ?").run(Buffer.from("other"), id);
    expect(await t.actions.approveExternalAction(id, version)).toMatchObject({ executed: false, action: { status: "pending" } });
    expect(send).not.toHaveBeenCalled();
    const reject = () => t.app.inject({ method: "POST", url: url + "/reject", headers: owner, payload: { version } });
    expect((await reject()).statusCode).toBe(200);
    expect((await reject()).statusCode).toBe(409);
    expect(t.store.run(t.run.id).status).toBe("rejected");
    expect(t.actions.getWhatsAppAttachment(id)).toBeNull();
  });

  it("fails closed when the owner-facing recipient or the pending transport payload was changed", async () => {
    const t = fixture([{ id: "send", action: "whatsapp.send", jid, text: "Approved contents" }]);
    const send = vi.fn();
    t.actions.registerHandler("send_whatsapp_message", send);
    expect(await t.execute()).toBe("waiting_for_approval");
    const { id, version, payloadJson } = t.pending();
    const change = t.db.sqlite.prepare("UPDATE pending_actions SET payload_json = ? WHERE id = ?");
    change.run(JSON.stringify({ jid, text: "Changed after review" }), id);
    expect((await t.actions.approveExternalAction(id, version)).executed).toBe(false);
    expect((await t.actions.approveExternalAction(id, actionVersion(t.actions.getAction(id)!))).executed).toBe(false);
    change.run(payloadJson, id);
    t.db.sqlite.prepare(`
      UPDATE automation_step_approvals SET summary_json=json_set(summary_json, '$.recipient', 'other') WHERE action_id=?
    `).run(id);
    expect((await t.coordinator.approve(id, version)).executed).toBe(false);
    t.coordinator.reconcile();
    expect(t.coordinator.state(id)).toBe("withdrawn");
    expect(t.store.run(t.run.id).status).toBe("review");
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["telegram.send", "message.send"])("uses the explicit chat ID in the %s policy, review and delivery", async action => {
    const t = fixture([{ id: "share", action, ...(action === "message.send" ? { channel: "telegram" } : {}),
      recipient: "me", chatId: "-12345", text: "A".repeat(900) }]);
    const send = vi.fn(async () => ({ sent: true }));
    t.actions.registerHandler("send_telegram_message", send);
    expect(await t.execute()).toBe("waiting_for_approval");
    const { id, version, url } = t.pending();
    expect((await t.app.inject({ url, headers: owner })).json()).toMatchObject({
      recipient: "-12345", text: "A".repeat(900), locked: true,
    });
    expect((await t.actions.approveExternalAction(id, version)).executed).toBe(true);
    expect(send).toHaveBeenCalledWith({ externalChatId: "-12345", text: "A".repeat(900), format: "plain" }, expect.anything());
    expect(t.store.run(t.run.id).status).toBe("succeeded");
    expect(t.sendOwnerMessage).not.toHaveBeenCalled();
  });

  it("rechecks every resolved input before a generic step and runs an approved final owner notification normally", async () => {
    const t = fixture([
      { id: "source", action: "files.read", fileRef: "source.txt", output: "source" },
      { id: "save", action: "files.save", filename: "copy.txt", content: "{{source.content}}", requireApproval: true },
      { id: "notify", action: "telegram.send", recipient: "self", text: "Done", requireApproval: true },
    ]);
    writeFileSync(join(t.filesRoot, "source.txt"), "A", { mode: 0o600 });
    const mcp = vi.fn();
    t.actions.registerHandler("external_mcp_tool", mcp);
    const target = join(t.filesRoot, "copy.txt");
    expect(await t.execute()).toBe("waiting_for_approval");
    const first = t.pending();
    expect(first.actionType).toBe("workflow_step");
    expect((await t.actions.approveExternalAction(first.id, first.version)).executed).toBe(true);
    expect(t.recovery.getStep(t.run.id, "save")).toMatchObject({ status: "pending", attempt: 0, outputJson: null });
    expect(existsSync(target)).toBe(false);
    t.recovery.markStepSucceeded(t.run.id, "source", { output: { content: "B" } });
    expect(await t.execute()).toBe("waiting_for_approval");
    const second = t.pending();
    expect(second.id).not.toBe(first.id);
    expect(second.payloadJson).not.toBe(first.payloadJson);
    expect(existsSync(target)).toBe(false);
    expect((await t.coordinator.approve(second.id, second.version)).executed).toBe(true);
    expect(await t.execute()).toBe("waiting_for_approval");
    expect(readFileSync(target, "utf8")).toBe("B");
    const last = t.pending();
    expect(last.actionType).toBe("workflow_step");
    expect((await t.app.inject({ method: "POST", url: last.url + "/approve", headers: owner,
      payload: { version: last.version } })).statusCode).toBe(200);
    expect(t.store.run(t.run.id).status).toBe("queued");
    expect(t.sendOwnerMessage).not.toHaveBeenCalled();
    expect(await t.execute()).toBe("succeeded");
    expect(t.sendOwnerMessage).toHaveBeenCalledOnce();
    expect(mcp).not.toHaveBeenCalled();
  });

  it("requires fresh Telegram document approval when the file changes and passes only verified bytes to the adapter", async () => {
    const t = fixture([{ id: "share", action: "telegram.send_file", fileRef: "report.pdf", caption: "Ready", requireApproval: true }]);
    const path = join(t.filesRoot, "report.pdf");
    writeFileSync(path, file, { mode: 0o600 });
    expect(await t.execute()).toBe("waiting_for_approval");
    const first = t.pending();
    expect(first.actionType).toBe("workflow_step");
    await t.coordinator.approve(first.id, first.version);
    writeFileSync(path, "revised");
    expect(await t.execute()).toBe("waiting_for_approval");
    expect(t.sendFile).not.toHaveBeenCalled();
    const second = t.pending();
    expect(second.id).not.toBe(first.id);
    await t.actions.approveExternalAction(second.id, second.version);
    expect(await t.execute()).toBe("succeeded");
    expect(t.sendFile).toHaveBeenCalledWith({
      bytes: Buffer.from("revised"), filename: "report.pdf", recipient: "owner", caption: "Ready", chatId: undefined,
    });
  });

  it("reconciles stale open deliveries inside propose() so rejections are never bypassed and uncertain/executed rows never collide", async () => {
    const makeCoord = (step: WorkflowStep) => {
      const db = createDatabase(":memory:");
      const store = new AutomationStore(db);
      const actions = new ApprovalService(db);
      const recovery = new WorkflowRecoveryStore(db.sqlite);
      // autoReconcileOnChange: false simulates a crash or race before reconcile() runs.
      const coordinator = new WorkflowStepApprovals(db, store, actions, recovery, {
        autoReconcileOnChange: false,
      });
      const automation = store.create(toAutomationDefinition({
        name: "Race", handler: "workflow", version: 1, mode: "live", trigger: { kind: "manual" },
        parameters: {}, checklist: [step], policy: resolvePolicy({ onError: "fail" }), notifications: resolveNotifications(),
      }), null);
      store.setState(automation.id, automation.revision, "resume");
      cleanups.push(async () => {
        coordinator.dispose();
        db.close();
      });
      const claimRun = (eventKey: string) => {
        const run = store.admit(automation.id, automation.revision, eventKey);
        const dispatch = store.due(20).find(item => item.runId === run.id)!;
        const claim = store.claim(dispatch, 60_000)!;
        return {
          run,
          claim,
          ctx: {
            ...claim,
            signal: new AbortController().signal,
            guard() { if (!store.owns(claim)) throw new Error("Claim lost"); },
            checkpoint(code: string) { store.checkpoint(claim, code); },
          },
        };
      };
      return { db, store, actions, recovery, coordinator, claimRun };
    };

    const step: WorkflowStep = { id: "send", action: "whatsapp.send", jid, text: "Exact text", dedupKey: "k1" };
    const req = (text = "Exact text") => ({
      actionType: "send_whatsapp_message" as const,
      channel: "whatsapp",
      recipient: jid,
      text,
      previewText: `Send: ${text}`,
      summary: { recipientName: jid, jid, hasAttachment: false },
      payload: { jid, text },
      dedupKey: "k1",
    });

    // The rejection can arrive before the first run has persisted its wait.
    {
      const t = makeCoord(step);
      const first = t.claimRun("ev:1");
      const proposal = t.coordinator.propose(first.ctx, step, req());
      if (proposal.kind !== "waiting") throw new Error("Missing proposal");
      t.actions.rejectExternalAction(proposal.actionId, actionVersion(t.actions.getAction(proposal.actionId)!));
      const second = t.claimRun("ev:2");
      expect(t.coordinator.propose(second.ctx, step, req("New text"))).toEqual({
        kind: "settled", outcome: { status: "review", result: "action_already_proposed" },
      });
      t.store.finish(first.claim, { status: "waiting_for_approval", result: "waiting_for_owner" });
      t.coordinator.reconcile();
      expect(t.store.run(first.run.id).status).toBe("rejected");
      expect(t.actions.listPendingActions()).toHaveLength(0);
    }

    // 1. Rejected before reconcile() -> same payload must stay rejected (never re-proposed).
    {
      const t = makeCoord(step);
      const r1 = t.claimRun("ev:1");
      const first = t.coordinator.propose(r1.ctx, step, req());
      expect(first.kind).toBe("waiting");
      const actionId = (first as { actionId: string }).actionId;
      t.store.finish(r1.claim, { status: "waiting_for_approval", result: "waiting_for_owner" });
      t.actions.rejectExternalAction(actionId, actionVersion(t.actions.getAction(actionId)!));
      // automation_deliveries row is still 'proposed' (reconcile has not run).
      const r2 = t.claimRun("ev:2");
      const second = t.coordinator.propose(r2.ctx, step, req());
      expect(second).toEqual({ kind: "settled", outcome: { status: "rejected", result: "owner_rejected" } });
      expect(t.actions.listPendingActions()).toHaveLength(0);
    }

    // 2. Crash mid-send (status='approved', !isSending, delivery state='sending') before reconcile()
    //    -> both same and different payloads must settle as uncertain instead of throwing UNIQUE errors.
    {
      const t = makeCoord(step);
      const r1 = t.claimRun("ev:1");
      const first = t.coordinator.propose(r1.ctx, step, req());
      const actionId = (first as { actionId: string }).actionId;
      t.store.finish(r1.claim, { status: "waiting_for_approval", result: "waiting_for_owner" });
      t.db.sqlite.prepare("UPDATE automation_deliveries SET state = 'sending' WHERE action_id = ?").run(actionId);
      t.db.sqlite.prepare("UPDATE pending_actions SET status = 'approved' WHERE id = ?").run(actionId);
      const r2 = t.claimRun("ev:2");
      expect(t.coordinator.propose(r2.ctx, step, req())).toEqual({
        kind: "settled", outcome: { status: "review", result: "earlier_delivery_uncertain" },
      });
      expect(t.coordinator.state(actionId)).toBe("uncertain");
      const r3 = t.claimRun("ev:3");
      expect(t.coordinator.propose(r3.ctx, step, req("Different text"))).toEqual({
        kind: "settled", outcome: { status: "review", result: "earlier_delivery_uncertain" },
      });
    }

    // 3. Executed before reconcile() -> same payload deduplicates, different payload stops for review.
    {
      const t = makeCoord(step);
      const r1 = t.claimRun("ev:1");
      const first = t.coordinator.propose(r1.ctx, step, req());
      const actionId = (first as { actionId: string }).actionId;
      t.store.finish(r1.claim, { status: "waiting_for_approval", result: "waiting_for_owner" });
      t.db.sqlite.prepare("UPDATE automation_deliveries SET state = 'sending' WHERE action_id = ?").run(actionId);
      t.db.sqlite.prepare("UPDATE pending_actions SET status = 'executed', result_json = ? WHERE id = ?")
        .run(JSON.stringify({ sent: true, messageId: "m1" }), actionId);
      const r2 = t.claimRun("ev:2");
      expect(t.coordinator.propose(r2.ctx, step, req())).toMatchObject({
        kind: "duplicate", output: { sent: true, messageId: "m1" },
      });
      const r3 = t.claimRun("ev:3");
      expect(t.coordinator.propose(r3.ctx, step, req("Changed"))).toEqual({
        kind: "settled", outcome: { status: "review", result: "action_already_executed" },
      });
    }
  });

  it("isolates per-record errors in reconcile() and backs off failed approval notifications", async () => {
    const t = fixture([
      { id: "send", action: "whatsapp.send", jid, text: "Valid approval" },
    ]);
    expect(await t.execute()).toBe("waiting_for_approval");

    // Insert a corrupted open approval pointing at a nonexistent automation/run ahead of the valid one.
    const orphan = t.actions.createPendingAction({
      actionType: "send_whatsapp_message", requestedBy: "automation",
      payload: { jid, text: "orphan" }, previewText: "Orphan",
    });
    const ts = new Date().toISOString();
    t.db.sqlite.prepare(`
      INSERT INTO automation_deliveries
        (id, namespace, business_key, payload_hash, run_id, automation_id, revision, action_id, action_version, state, created_at, settled_at)
      VALUES ('dlv_orphan', 'workflow', 'orphan', 'h', 'run_missing', 'auto_missing', 1, ?, ?, 'proposed', ?, NULL)
    `).run(orphan.id, actionVersion(orphan), ts);
    t.db.sqlite.prepare(`
      INSERT INTO automation_step_approvals
        (rowid, action_id, run_id, step_id, automation_id, revision, delivery_key, payload_hash, summary_json, outcome, created_at, settled_at)
      VALUES (0, ?, 'run_missing', 'send', 'auto_missing', 1, 'orphan', 'h', '{}', NULL, ?, NULL)
    `).run(orphan.id, ts);

    const coordinator = new WorkflowStepApprovals(t.db, t.store, t.actions, t.recovery, {
      autoReconcileOnChange: false,
      announceRetryMs: 40,
    });
    cleanups.push(async () => coordinator.dispose());

    const announced: string[] = [];
    let failOnce = true;
    coordinator.onProposed(async (actionId) => {
      announced.push(actionId);
      if (failOnce) {
        failOnce = false;
        throw new Error("telegram offline");
      }
    });

    // Orphan record throws inside reconcile(), yet the healthy approval still gets announced.
    expect(() => coordinator.reconcile()).toThrow(AggregateError);
    await vi.waitFor(() => expect(announced).toHaveLength(1));

    // Immediate reconcile ticks during backoff must NOT re-spam the listener.
    expect(() => coordinator.reconcile()).toThrow(AggregateError);
    expect(() => coordinator.reconcile()).toThrow(AggregateError);
    expect(announced).toHaveLength(1);

    // After backoff expires, reconcile retries and succeeds.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(() => coordinator.reconcile()).toThrow(AggregateError);
    await vi.waitFor(() => expect(announced).toHaveLength(2));
  });
});
