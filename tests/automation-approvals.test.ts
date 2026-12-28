import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerDecisionRoutes } from "../src/api/decisions.routes.js";
import type { ApiServerDeps } from "../src/api/server.js";
import type { Automation, RunStatus } from "../src/automations/contracts.js";
import { getDeliveryByActionId } from "../src/automations/shared/dedup.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { boot, CHANGED, CONTACT, FakeRunStore, PROPOSAL } from "./automation-approvals-fixture.js";

type Toro = ReturnType<typeof boot>;

let dir: string;
const open: Toro[] = [];
const start = (options?: Parameters<typeof boot>[0]) => {
  const toro = boot(options);
  open.push(toro);
  return toro;
};
const file = () => path.join(dir, "toro.db");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-approvals-"));
});
afterEach(() => {
  vi.useRealTimers();
  for (const toro of open.splice(0)) {
    toro.coordinator.dispose();
    toro.database.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("proposing an external action", () => {
  it("stores exactly what the owner reviews, and sends nothing", () => {
    const t = start();
    const id = t.waiting();
    const action = t.approvals.getAction(id)!;

    expect(t.store.run("run_1")).toMatchObject({ status: "waiting_for_approval", result: "waiting_for_owner" });
    expect(action).toMatchObject({
      actionType: "send_whatsapp_message", status: "pending", groupId: null, requestedBy: "automation", previewText: PROPOSAL.previewText,
    });
    expect(JSON.parse(action.payloadJson)).toEqual(PROPOSAL.payload);
    expect(t.coordinator.state(id)).toBe("proposed");
    expect(t.send).not.toHaveBeenCalled();
  });

  it("waits two days for the owner, or as long as the handler asks", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T08:00:00.000Z") });
    const t = start();
    expect(t.approvals.getAction(t.waiting())!.expiresAt).toBe("2026-12-26T08:00:00.000Z");
    t.store.start("run_2");
    t.work("run_2", { dedupKey: "other", ttlMinutes: 30 });
    expect(t.approvals.getAction(t.actions()[1].id)!.expiresAt).toBe("2026-12-24T08:30:00.000Z");
  });

  it("announces the action only after the proposal is stored", () => {
    const t = start({ path: file() });
    const other = createDatabase(file());
    const seen: unknown[] = [];
    t.coordinator.onProposed((id) => {
      seen.push(other.sqlite.prepare("SELECT status FROM pending_actions WHERE id = ?").pluck().get(id));
    });
    const id = t.waiting();
    other.close();
    expect(seen).toEqual(["pending"]);
    expect(t.cards).toEqual([id]);
  });

  it("stops announcing to a listener that left", () => {
    const t = start();
    const late = vi.fn();
    t.coordinator.onProposed(late)();
    t.waiting();
    expect(late).not.toHaveBeenCalled();
    expect(t.cards).toHaveLength(1);
  });

  it("creates nothing for a preview, a lost claim, a stopped automation or automations off", () => {
    const t = start();
    t.store.automation();
    t.store.start("run_1", "auto_1", { preview: true });
    expect(t.work("run_1")).toEqual({ kind: "preview_skipped" });

    t.store.start("run_2");
    const lost = t.execution("run_2", () => { throw new Error("claim lost"); });
    expect(() => t.request(lost)).toThrow("claim lost");

    for (const patch of [{ enabled: false }, { retired: true }, { mode: "preview" as const }, { revision: 2 }]) {
      const claimed = t.execution("run_2");
      t.store.automation("auto_1", patch);
      expect(t.request(claimed)).toEqual({ kind: "settled", outcome: { status: "review", result: "automation_changed" } });
      t.store.automation();
    }
    t.flags.enabled = false;
    expect(t.work("run_2")).toEqual({ kind: "settled", outcome: { status: "review", result: "automations_disabled" } });
    expect(t.actions()).toEqual([]);
    expect(t.cards).toEqual([]);
  });
});

describe("only the owner's dedicated confirmation sends it", () => {
  it("refuses every other way to approve or change it", async () => {
    const t = start();
    const id = t.legacy();
    const item = { id, version: t.version(id) };
    const note = t.approvals.createPendingAction({ actionType: "send_whatsapp_message", payload: { jid: "x", text: "ciao" }, previewText: "ciao" });

    expect(await t.approvals.approveAction(id)).toMatchObject({ executed: false, error: expect.stringContaining("Only Edoardo") });
    expect(await t.approvals.approveAction(id, item.version)).toMatchObject({ executed: false });
    const groupId = t.approvals.assignGroupToActions([id, note.id]);
    expect(t.approvals.listGroupActions(groupId).map((row) => row.id)).toEqual([note.id]);
    // Even if something else had put it in a group
    t.database.sqlite.prepare("UPDATE pending_actions SET group_id = 'grp_x' WHERE id = ?").run(id);
    expect(await t.approvals.approveGroup("grp_x")).toMatchObject([{ executed: false }]);
    expect(await t.approvals.approveGroupByTypes("grp_x", ["send_whatsapp_message"])).toMatchObject([{ executed: false }]);
    t.database.sqlite.prepare("UPDATE pending_actions SET group_id = NULL WHERE id = ?").run(id);

    const batch = [{ id: note.id, version: t.version(note.id) }, item];
    await expect(t.approvals.resolveReviewedActions(batch, "approve")).rejects.toMatchObject({ statusCode: 403 });
    const edit = { payload: { jid: "x", text: "altro" }, previewText: "altro" };
    await expect(t.approvals.resolveReviewedActions([{ ...item, edit }], "reject")).rejects.toMatchObject({ statusCode: 403 });
    expect(t.approvals.updatePendingAction(id, edit.payload, edit.previewText)).toBeNull();
    expect(t.approvals.updatePendingAction(id, edit.payload, edit.previewText, item.version)).toBeNull();

    expect(t.send).not.toHaveBeenCalled();
    expect(t.actions().map((row) => row.status)).toEqual(["pending", "pending"]);
    expect((await t.confirm(id)).executed).toBe(true);
  });

  it("stops the Android app before a model sees it, and still lets the app refuse it", async () => {
    const t = start();
    const id = t.legacy();
    const humanize = vi.fn();
    const app = Fastify();
    registerDecisionRoutes(app, {
      approvalService: t.approvals, conversationService: new ConversationService(t.database),
      messageHumanizer: { isEnabled: () => true, humanize },
    } as unknown as ApiServerDeps);
    const url = `/api/mobile/decisions/${id}`;
    const version = t.version(id);
    const patch = await app.inject({ method: "PATCH", url, payload: { version, restyle: true } });
    const approve = await app.inject({ method: "POST", url: `${url}/approve`, payload: { version, text: "Another text" } });
    expect([patch.statusCode, approve.statusCode]).toEqual([403, 403]);
    expect(patch.json().message).toContain("canale dedicato");
    expect(humanize).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();

    const reject = await app.inject({ method: "POST", url: `${url}/reject`, payload: { version } });
    expect(reject.json()).toMatchObject({ status: "rejected" });
    expect(t.approvals.getAction(id)?.status).toBe("rejected");
    expect((await t.confirm(id)).executed).toBe(false);
    expect(t.send).not.toHaveBeenCalled();
    await app.close();
  });

  it("sends nothing from a process without the automations", async () => {
    const t = start({ path: file() });
    const id = t.legacy();
    const database = createDatabase(file());
    const approvals = new ApprovalService(database);
    const send = vi.fn(async () => ({}));
    approvals.registerHandler("send_whatsapp_message", send);
    expect(approvals.getAction(id)).toMatchObject({ status: "pending", requestedBy: "automation" });
    expect(await approvals.approveAction(id)).toMatchObject({ executed: false });
    expect(await approvals.approveExternalAction(id, t.version(id))).toMatchObject({ executed: false, error: "Automations are off." });
    expect(send).not.toHaveBeenCalled();
    database.close();
  });

  it("does not send an ordinary message, or an automation's action it never registered", async () => {
    const t = start();
    const message = { actionType: "send_whatsapp_message" as const, payload: { jid: "x", text: "y" }, previewText: "y" };
    const { id } = t.approvals.createPendingAction(message);
    expect(await t.approvals.approveExternalAction(id, t.version(id))).toMatchObject({ executed: false, error: "This action is not an automation approval." });
    expect(getDeliveryByActionId(t.database.sqlite, id)).toBeNull();
    const stray = t.approvals.createPendingAction({ ...message, requestedBy: "automation" });
    expect(await t.approvals.approveExternalAction(stray.id, t.version(stray.id))).toMatchObject({ executed: false, error: expect.stringContaining("not registered") });
    expect(t.send).not.toHaveBeenCalled();
    expect((await t.approvals.approveAction(id)).executed).toBe(true);
  });
});

describe("confirming", () => {
  it("sends once however often it is confirmed, then completes the run", async () => {
    const t = start();
    const id = t.waiting();
    let arrived!: () => void;
    t.send.mockImplementation(() => new Promise((resolve) => { arrived = () => resolve({ sent: true }); }));
    const first = t.confirm(id);
    const second = await t.approvals.approveExternalAction(id, t.version(id));
    expect(second).toMatchObject({ executed: false, error: "Action already approved" });
    expect(t.coordinator.state(id)).toBe("sending");
    t.coordinator.reconcile();
    expect(t.store.run("run_1").status).toBe("waiting_for_approval");
    // The worker of the same run, and of another one with the same message, during the send
    expect(t.request(t.execution("run_1"))).toMatchObject({ kind: "waiting", actionId: id, outcome: { status: "waiting_for_approval", result: "waiting_for_owner" } });
    t.store.start("run_2");
    expect(t.work("run_2")).toMatchObject({ kind: "duplicate", delivery: { actionId: id } });
    t.store.start("run_3");
    expect(t.work("run_3", CHANGED)).toEqual({ kind: "settled", outcome: { status: "review", result: "action_already_proposed" } });

    arrived();
    expect(await first).toMatchObject({ executed: true });
    expect(await t.confirm(id)).toMatchObject({ executed: false, error: "Action already executed" });
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.send.mock.calls[0][0]).toEqual(PROPOSAL.payload);
    expect(t.coordinator.state(id)).toBe("executed");
    expect(t.store.run("run_1")).toMatchObject({ status: "succeeded", result: "workflow_succeeded" });
  });

  it("needs the reviewed version and an unchanged action", async () => {
    const t = start();
    const id = t.legacy();
    for (const version of ["", "short", "x".repeat(43)]) {
      expect((await t.approvals.approveExternalAction(id, version)).executed).toBe(false);
    }
    for (const [column, value] of [["payload_json", '{"jid":"x","text":"y"}'], ["preview_text", "Something harmless"]]) {
      const before = t.approvals.getAction(id)!;
      t.database.sqlite.prepare(`UPDATE pending_actions SET ${column} = ? WHERE id = ?`).run(value, id);
      expect(await t.confirm(id)).toMatchObject({ executed: false, error: "The proposed action changed. It needs a new review." });
      t.database.sqlite.prepare("UPDATE pending_actions SET payload_json = ?, preview_text = ? WHERE id = ?")
        .run(before.payloadJson, before.previewText, id);
    }
    expect(t.send).not.toHaveBeenCalled();
    expect((await t.confirm(id)).executed).toBe(true);
  });

  it.each<[string, Partial<Automation>]>([
    ["paused", { enabled: false }], ["retired", { enabled: false, retired: true }], ["edited", { revision: 2 }],
    ["in preview mode", { mode: "preview" }],
  ])("refuses while the automation is %s", async (_name, patch) => {
    const t = start();
    const id = t.legacy();
    t.store.automation("auto_1", patch);
    expect(await t.confirm(id)).toMatchObject({ executed: false, action: { status: "pending" } });
    expect(t.send).not.toHaveBeenCalled();
  });

  it("works again after a resume, or when the automations are turned back on", async () => {
    const t = start();
    const id = t.legacy();
    t.store.automation("auto_1", { enabled: false });
    expect((await t.confirm(id)).error).toContain("paused");
    t.store.automation();
    t.flags.enabled = false;
    expect((await t.confirm(id)).error).toBe("Automations are off.");
    t.flags.enabled = true;
    expect((await t.confirm(id)).executed).toBe(true);
  });

  it("stays open while the transport is offline, and goes out after it reconnects", async () => {
    const t = start();
    const id = t.legacy();
    t.flags.online = false;
    expect(await t.confirm(id)).toMatchObject({
      executed: false, error: "Transport is unavailable. Reconnect and confirm again.", action: { status: "pending" },
    });
    expect(getDeliveryByActionId(t.database.sqlite, id)?.state).toBe("proposed");
    t.flags.online = true;
    expect((await t.confirm(id)).executed).toBe(true);
    expect((await t.confirm(id)).executed).toBe(false);
    expect(t.send).toHaveBeenCalledOnce();
  });

  it("sends nothing new while shutting down, and waits for what is on its way", async () => {
    const t = start();
    const id = t.waiting();
    t.store.start("run_2");
    t.work("run_2", { dedupKey: "other" });
    const other = t.actions()[1].id;
    const legacy = t.legacy("run_3");
    let arrived!: () => void;
    t.send.mockImplementation(() => new Promise((resolve) => { arrived = () => resolve({}); }));
    const sending = t.confirm(id);
    let drained = false;
    const draining = t.bridge.drain().then(() => { drained = true; });
    expect(await t.confirm(other)).toMatchObject({ executed: false, action: { status: "pending" } });
    expect(await t.confirm(legacy)).toMatchObject({ executed: false, action: { status: "pending" } });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(drained).toBe(false);
    arrived();
    expect((await sending).executed).toBe(true);
    await draining;
    expect(t.store.run("run_1").status).toBe("succeeded");
    expect(t.send).toHaveBeenCalledOnce();
  });

  it.each<RunStatus>(["cancelled", "failed", "queued", "running"])("refuses while the run is %s", async (status) => {
    const t = start();
    const id = t.legacy();
    t.store.set("run_1", status);
    expect((await t.confirm(id)).executed).toBe(false);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("refuses an expired action, which a later run can propose again", async () => {
    const t = start();
    const id = t.waiting();
    t.database.sqlite.prepare("UPDATE pending_actions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    expect((await t.approvals.approveExternalAction(id, t.version(id))).executed).toBe(false);
    expect(t.store.run("run_1")).toMatchObject({ status: "expired", result: "approval_expired" });
    const next = t.waiting("run_2");
    expect(next).not.toBe(id);
    expect((await t.confirm(next)).executed).toBe(true);
    expect(t.send).toHaveBeenCalledTimes(1);
  });
});

describe("an action that may have been sent", () => {
  it("is uncertain when the transport fails, and nothing sends it again", async () => {
    const t = start();
    const id = t.waiting();
    t.send.mockRejectedValue(new Error("Timed out"));
    expect(await t.confirm(id)).toMatchObject({ executed: false, uncertain: true, error: expect.stringMatching(/^Delivery uncertain/) });
    expect(t.coordinator.state(id)).toBe("uncertain");
    expect(t.store.run("run_1")).toMatchObject({ status: "uncertain", result: "delivery_uncertain" });

    await t.confirm(id);
    t.store.set("run_1", "running");
    expect(t.work("run_1")).toEqual({ kind: "settled", outcome: { status: "uncertain", result: "delivery_uncertain" } });
    t.store.start("run_2");
    expect(t.work("run_2")).toEqual({ kind: "settled", outcome: { status: "review", result: "earlier_delivery_uncertain" } });
    t.store.start("run_3");
    expect(t.work("run_3", CHANGED)).toEqual({ kind: "settled", outcome: { status: "review", result: "earlier_delivery_uncertain" } });
    expect(t.actions()).toHaveLength(1);
    expect(t.send).toHaveBeenCalledTimes(1);
  });

  it("is uncertain after a crash during the send, and the restart does not send it", async () => {
    const before = start({ path: file() });
    const id = before.waiting();
    before.send.mockImplementation(() => new Promise(() => {}));
    void before.confirm(id);
    expect(before.send).toHaveBeenCalledTimes(1);

    const after = start({ path: file(), store: before.store });
    expect(after.approvals.getAction(id)!.status).toBe("approved");
    after.coordinator.reconcile();
    after.coordinator.reconcile();
    expect(after.coordinator.state(id)).toBe("uncertain");
    expect(after.store.run("run_1")).toMatchObject({ status: "uncertain", result: "delivery_uncertain" });
    await after.confirm(id);
    await after.approvals.approveAction(id);
    expect(after.send).not.toHaveBeenCalled();
    expect(after.cards).toEqual([]);
  });

  it("is a plain failure when nothing could send it", async () => {
    const t = start({ handler: false });
    const id = t.waiting();
    const result = await t.confirm(id);
    expect(result.executed).toBe(false);
    expect(result.uncertain).toBeUndefined();
    expect(t.store.run("run_1")).toMatchObject({ status: "failed", result: "send_not_started" });
    expect(t.waiting("run_2")).not.toBe(id);
  });

  it("stays blocked after retention deletes the action", async () => {
    const t = start();
    const id = t.waiting();
    await t.confirm(id);
    t.database.sqlite.prepare("DELETE FROM pending_actions").run();
    expect(t.coordinator.state(id)).toBe("executed");
    t.store.start("run_2");
    expect(t.work("run_2")).toMatchObject({ kind: "duplicate", delivery: { actionId: id } });
    t.store.start("run_3");
    expect(t.work("run_3", CHANGED)).toEqual({ kind: "settled", outcome: { status: "review", result: "action_already_executed" } });
    expect(t.actions()).toEqual([]);
  });

  it("counts as uncertain when the action vanished before anyone read the result", () => {
    const t = start();
    const id = t.waiting();
    t.database.sqlite.prepare("DELETE FROM pending_actions").run();
    t.coordinator.reconcile();
    expect(t.coordinator.state(id)).toBe("uncertain");
    expect(t.store.run("run_1").status).toBe("uncertain");
  });
});

describe("the same action again", () => {
  it("keeps one proposal for one business key", () => {
    const t = start();
    const id = t.waiting();
    for (const run of ["run_2", "run_3"]) {
      t.store.start(run);
      expect(t.work(run)).toMatchObject({ kind: "duplicate", delivery: { actionId: id } });
    }
    t.store.start("run_4");
    expect(t.work("run_4", CHANGED)).toEqual({ kind: "settled", outcome: { status: "review", result: "action_already_proposed" } });
    expect(t.actions()).toEqual([{ id, status: "pending" }]);
    expect(t.cards).toEqual([id]);
  });

  it("keeps other keys and namespaces apart", () => {
    const t = start();
    const id = t.waiting();
    const key = getDeliveryByActionId(t.database.sqlite, id)!.businessKey;
    t.store.start("run_2");
    expect(t.work("run_2", { dedupKey: "2026/0043" }).kind).toBe("waiting");
    t.store.automation("auto_2");
    t.store.start("run_3", "auto_2");
    expect(t.work("run_3").kind).toBe("waiting");
    expect(t.actions()).toHaveLength(3);
    const legacy = t.legacy("run_4", key);
    expect(getDeliveryByActionId(t.database.sqlite, legacy)).toMatchObject({ namespace: "reminder", businessKey: key });
    expect(t.actions()).toHaveLength(4);
  });

  it("does not ask again about a message the owner refused, unless it changes", () => {
    const t = start();
    const id = t.waiting();
    t.coordinator.reject(id, t.version(id));
    expect(t.store.run("run_1")).toMatchObject({ status: "rejected", result: "owner_rejected" });
    t.store.start("run_2");
    expect(t.work("run_2")).toEqual({ kind: "settled", outcome: { status: "rejected", result: "owner_rejected" } });
    t.store.start("run_3");
    expect(t.work("run_3", CHANGED).kind).toBe("waiting");
    expect(t.actions().map((row) => row.status)).toEqual(["rejected", "pending"]);
  });

  it("replaces its own proposal when a repeated run has another message", () => {
    const t = start();
    const old = t.waiting();
    t.store.set("run_1", "running");
    expect(t.work("run_1", CHANGED).kind).toBe("waiting");
    expect(t.actions().map((row) => row.status)).toEqual(["rejected", "pending"]);
    expect(t.coordinator.state(old)).toBe("withdrawn");
    expect(t.approvals.getAction(t.actions()[1].id)!.payloadJson).toBe(JSON.stringify({ jid: CONTACT, text: CHANGED.text }));
  });

  it("replaces the proposal of an edited automation with a fresh one", async () => {
    const t = start();
    const old = t.waiting();
    const oldVersion = t.version(old);
    t.store.automation("auto_1", { revision: 2 });
    t.store.start("run_2");
    expect(t.work("run_2").kind).toBe("waiting");
    const [first, second] = t.actions();
    expect(first).toEqual({ id: old, status: "rejected" });
    expect(t.coordinator.state(old)).toBe("withdrawn");
    expect(t.store.run("run_1")).toMatchObject({ status: "review", result: "approval_withdrawn" });
    expect((await t.approvals.approveExternalAction(old, oldVersion)).executed).toBe(false);
    expect((await t.confirm(second.id)).executed).toBe(true);
    expect(t.send).toHaveBeenCalledTimes(1);
  });
});

describe("restart and reconciliation", () => {
  it("finds the proposal of a worker that died before recording it", () => {
    const before = start({ path: file() });
    before.store.automation();
    before.store.start("run_1");
    before.request(before.execution("run_1"));
    const [{ id }] = before.actions();

    const after = start({ path: file(), store: before.store });
    after.coordinator.reconcile();
    expect(after.cards).toEqual([]); // the run has not reached the approval yet
    expect(after.work("run_1").kind).toBe("waiting");
    expect(after.actions()).toEqual([{ id, status: "pending" }]);
    expect(after.cards).toEqual([id]);
  });

  it("reads a decision taken before the worker recorded that it waits", () => {
    const t = start();
    t.store.automation();
    t.store.start("run_1");
    const result = t.request(t.execution("run_1"));
    if (result.kind !== "waiting") throw new Error("Missing proposal");
    t.coordinator.reject(result.actionId, result.version);
    expect(t.store.run("run_1").status).toBe("running");
    t.store.set("run_1", result.outcome.status as RunStatus);
    t.coordinator.reconcile();
    expect(t.store.run("run_1")).toMatchObject({ status: "rejected", result: "owner_rejected" });
  });

  it("announces again after a restart unless a card is already tracked", () => {
    const before = start({ path: file() });
    const id = before.waiting();
    before.coordinator.reconcile();
    expect(before.cards).toEqual([id]);

    const second = start({ path: file(), store: before.store });
    second.coordinator.reconcile();
    second.coordinator.reconcile();
    expect(second.cards).toEqual([id]);
    second.approvals.trackCard({ chatId: "1", messageId: 7, mode: "strip" }, [id]);

    const third = start({ path: file(), store: before.store });
    third.coordinator.reconcile();
    expect(third.cards).toEqual([]);
  });

  it("repeats an announcement that failed, a minute later", async () => {
    vi.useFakeTimers();
    const t = start();
    const deliver = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    t.coordinator.onProposed(deliver);
    t.waiting();
    await vi.advanceTimersByTimeAsync(1_000);
    t.coordinator.reconcile();
    expect(deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    t.coordinator.reconcile();
    t.coordinator.reconcile();
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it.each<[string, (store: FakeRunStore) => void, string]>([
    ["the run is cancelled", (store) => store.set("run_1", "cancelled"), "cancelled"],
    ["the automation is edited", (store) => void store.automation("auto_1", { revision: 2 }), "review"],
    ["the automation is retired", (store) => void store.automation("auto_1", { retired: true }), "review"],
  ])("takes the proposal back when %s", (_name, change, status) => {
    const t = start();
    const id = t.waiting();
    change(t.store);
    t.coordinator.reconcile();
    expect(t.approvals.getAction(id)).toMatchObject({ status: "rejected", resultJson: '{"dismissed":"automation_changed"}' });
    expect(t.store.run("run_1").status).toBe(status);
    expect(t.approvals.listPendingActions()).toEqual([]);
  });

  it("takes back an action that was altered while it waited", () => {
    const t = start();
    const id = t.waiting();
    t.database.sqlite.prepare("UPDATE pending_actions SET payload_json = '{}' WHERE id = ?").run(id);
    t.coordinator.reconcile();
    expect(t.coordinator.state(id)).toBe("withdrawn");
    expect(t.store.run("run_1")).toMatchObject({ status: "review", result: "approval_withdrawn" });
  });

  it("records the send of a run that was cancelled while it was on its way", async () => {
    const t = start();
    const id = t.waiting();
    t.send.mockImplementation(async () => { t.store.set("run_1", "cancelled"); return {}; });
    await t.confirm(id);
    expect(t.coordinator.state(id)).toBe("executed");
    expect(t.store.run("run_1").status).toBe("cancelled");
  });

  it("goes on with the other actions when one cannot be read", () => {
    const t = start();
    const broken = t.waiting();
    t.store.automation("auto_2");
    t.store.start("run_2", "auto_2");
    t.work("run_2", { dedupKey: "other" });
    t.store.set("run_2", "cancelled");
    t.store.automations.delete("auto_1");
    expect(() => t.coordinator.reconcile()).toThrow(AggregateError);
    expect(t.actions().map((row) => row.status)).toEqual(["pending", "rejected"]);
    expect(t.coordinator.state(broken)).toBe("proposed");
  });
});

describe("the chat with the same person", () => {
  const target = { source: "whatsapp", externalId: CONTACT };
  const at = () => new Date(Date.now() + 1000).toISOString();
  const draft = (t: Toro) => t.approvals.createPendingAction({
    actionType: "send_whatsapp_message", payload: { jid: CONTACT, text: "Sì, arrivo" }, previewText: "Sì, arrivo",
  }).id;

  it("keeps the automation's action when the owner answers there, and drops only the reply draft", () => {
    const t = start();
    const proposed = t.legacy();
    const reply = draft(t);
    const dismissed = t.approvals.dismissChatDrafts(target, { at: at(), reason: "answered_in_chat", ownText: "Ciao!" });
    expect(dismissed.map((row) => row.id)).toEqual([reply]);
    expect(t.approvals.getAction(proposed)!.status).toBe("pending");
  });

  it("keeps the reply draft when the automation's message goes out", async () => {
    const t = start();
    const proposed = t.legacy();
    const reply = draft(t);
    // WhatsAppService reports what it sent while the handler is still running
    t.send.mockImplementation(async ({ text }) => {
      t.approvals.dismissChatDrafts(target, { at: at(), reason: "answered_in_chat", ownText: String(text) });
      return {};
    });
    expect((await t.confirm(proposed)).executed).toBe(true);
    expect(t.approvals.getAction(reply)!.status).toBe("pending");
  });
});
