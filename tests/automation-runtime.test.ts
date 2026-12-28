import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { WorkflowEngine } from "../src/automations/workflow/engine.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";

let root: string;
let online: boolean;
let transport: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
let current: Awaited<ReturnType<typeof boot>> | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "toro-restart-"));
  online = false;
  transport = vi.fn(async () => ({ accepted: true }));
});
afterEach(async () => {
  await shutdown();
  vi.restoreAllMocks();
  rmSync(root, { force: true, recursive: true });
});

/** The daemon's automations on the test's files. Boot again after `shutdown` to restart them. */
async function boot() {
  const config = loadConfig({
    TORO_DB_PATH: join(root, "toro.db"), TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_DIR: join(root, "private"),
  });
  const logger = createLogger("silent");
  const database = createDatabase(config.resolvedDbPath);
  const approvals = new ApprovalService(database);
  approvals.registerHandler("send_whatsapp_message", transport);
  const emailService = new EmailService(database, approvals, logger);
  const runtime = await createAutomationRuntime({
    database, approvalService: approvals, emailService, logger, config, whatsAppReady: () => online,
    integrations: { whatsapp: { isConnected: () => true, findChatsByQuery: () => [], sendMessage: vi.fn() } },
  }, new JobTrackerService());
  current = { database, approvals, runtime };
  return current;
}
async function shutdown() {
  await current?.runtime.stop();
  current?.database.close();
  current = undefined;
}
/** A live automation the owner reviewed, with one run on its way. */
async function submit({ runtime: { controls, workflowStudio } }: NonNullable<typeof current>) {
  const draft = workflowStudio.save({ definition: {
    name: "Synthetic", trigger: { kind: "manual" },
    checklist: [{ id: "send", action: "whatsapp.send", recipient: "390000000001@s.whatsapp.net", text: "The meeting moved to 10:00." }],
  } });
  const { reviewId, simulation } = await workflowStudio.simulate(draft.id, { revision: draft.revision });
  expect(simulation.valid).toBe(true);
  const live = await workflowStudio.publish(draft.id, { revision: draft.revision, reviewId });
  return controls.submit(live.id, live.revision, false).id;
}
const deferred = () => {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
};

test("a proposal waits across a restart, and shutdown waits for its approved send after reconnect", async () => {
  const first = await boot();
  const run = await submit(first);
  first.runtime.start();
  await vi.waitFor(() => expect(first.runtime.controls.inspectRun(run).run.status).toBe("waiting_for_approval"), 5000);
  await shutdown();

  const { approvals, runtime } = await boot();
  const [action, ...others] = approvals.listPendingActions();
  expect(others).toEqual([]);
  const version = actionVersion(action);
  // Not before the automations are running
  expect(await approvals.approveExternalAction(action.id, version)).toMatchObject({ executed: false, error: "Automations are off." });
  runtime.start();
  expect(await approvals.approveExternalAction(action.id, version)).toMatchObject({
    executed: false, error: expect.stringContaining("Reconnect"), action: { status: "pending" },
  });
  expect(transport).not.toHaveBeenCalled();

  online = true;
  const sent = deferred();
  transport.mockImplementation(async () => { await sent.promise; return { accepted: true }; });
  const delivery = approvals.approveExternalAction(action.id, version);
  expect(transport).toHaveBeenCalledOnce();
  const closed = runtime.stop().then(() => "stopped");
  expect(await Promise.race([closed, sleep(150, "draining")])).toBe("draining");
  sent.resolve();
  expect((await delivery).executed).toBe(true);
  await closed;
  expect(runtime.controls.inspectRun(run).run).toMatchObject({ status: "succeeded", result: "workflow_succeeded" });
  expect(transport).toHaveBeenCalledOnce();
}, 20_000);

test("shutdown preserves a proposal that a worker was still preparing", async () => {
  const reading = deferred();
  const started = deferred();
  const execute = WorkflowEngine.prototype.execute;
  vi.spyOn(WorkflowEngine.prototype, "execute").mockImplementationOnce(async function (this: WorkflowEngine, ctx) {
    started.resolve();
    await reading.promise;
    return execute.call(this, ctx);
  });
  const first = await boot();
  const run = await submit(first);
  first.runtime.start();
  await started.promise;
  const stopping = first.runtime.stop();
  reading.resolve();
  await stopping;
  expect(first.runtime.controls.inspectRun(run).run).toMatchObject({ status: "waiting_for_approval", result: "waiting_for_owner" });
}, 20_000);
