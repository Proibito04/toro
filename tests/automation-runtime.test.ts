import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Execution } from "../src/automations/contracts.js";
import { heartbeat } from "../src/automations/registry.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import type { ExternalActionProposal } from "../src/automations/shared/action-approvals.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";

const PROPOSAL: ExternalActionProposal = {
  namespace: "reminder", businessKey: "2026/0042", actionType: "send_whatsapp_message",
  payload: { jid: "390000000001@s.whatsapp.net", text: "The meeting moved to 10:00." }, previewText: "The meeting moved to 10:00.",
};
const LIVE = { name: "Synthetic", handler: "heartbeat", mode: "live", trigger: { kind: "manual" } };

let root: string;
let online: boolean;
let transport: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
let current: Awaited<ReturnType<typeof boot>> | undefined;
/** What the installed handler does with a run. No installed handler proposes anything by itself yet. */
let work: (ctx: Execution) => Promise<void>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "toro-restart-"));
  online = false;
  transport = vi.fn(async () => ({ accepted: true }));
  work = async () => undefined;
  vi.spyOn(heartbeat, "execute").mockImplementation(async (ctx) => {
    await work(ctx);
    return current!.runtime.approvals.propose(ctx, PROPOSAL);
  });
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
function submit({ runtime: { controls } }: NonNullable<typeof current>) {
  const draft = controls.create(LIVE);
  controls.change(draft.id, 1, "resume");
  return controls.submit(draft.id, 1, false).id;
}
const deferred = () => {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve };
};

test("a proposal waits across a restart, and shutdown waits for its approved send after reconnect", async () => {
  const first = await boot();
  const run = submit(first);
  first.runtime.start();
  await vi.waitFor(() => expect(first.runtime.controls.inspectRun(run).run.status).toBe("waiting_for_approval"), 5000);
  await shutdown();

  const { approvals, runtime } = await boot();
  const [action, ...others] = approvals.listPendingActions();
  expect(others).toEqual([]);
  const version = actionVersion(action);
  // Not before the automations are running
  expect(await runtime.approvals.approve(action.id, version)).toMatchObject({ executed: false, error: "Automations are off." });
  runtime.start();
  expect(await runtime.approvals.approve(action.id, version)).toMatchObject({
    executed: false, error: expect.stringContaining("Reconnect"), action: { status: "pending" },
  });
  expect(transport).not.toHaveBeenCalled();

  online = true;
  const sent = deferred();
  transport.mockImplementation(async () => { await sent.promise; return { accepted: true }; });
  const delivery = runtime.approvals.approve(action.id, version);
  expect(transport).toHaveBeenCalledOnce();
  const closed = runtime.stop().then(() => "stopped");
  expect(await Promise.race([closed, sleep(150, "draining")])).toBe("draining");
  sent.resolve();
  expect((await delivery).executed).toBe(true);
  await closed;
  expect(runtime.controls.inspectRun(run).run).toMatchObject({ status: "succeeded", result: "action_executed" });
  expect(transport).toHaveBeenCalledOnce();
}, 20_000);

test("shutdown preserves a proposal that a worker was still preparing", async () => {
  const reading = deferred();
  const started = deferred();
  work = () => { started.resolve(); return reading.promise; };
  const first = await boot();
  const run = submit(first);
  first.runtime.start();
  await started.promise;
  const stopping = first.runtime.stop();
  reading.resolve();
  await stopping;
  expect(first.runtime.controls.inspectRun(run).run).toMatchObject({ status: "waiting_for_approval", result: "waiting_for_owner" });
}, 20_000);
