import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { AutomationStore } from "../src/automations/store.js";
import { extractWorkflowPayload, WorkflowRecoveryStore, type WorkflowServices } from "../src/automations/workflow/index.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CalendarService } from "../src/services/calendar.service.js";
import { DavClient } from "../src/services/dav/dav-client.js";
import { makeCalendar } from "./dav-fixture.js";
import { withOperations } from "./operations-fixture.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { createLogger } from "../src/utils/logger.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(services: WorkflowServices = {}) {
  const root = mkdtempSync(join(tmpdir(), "workflow-runtime-"));
  const key = randomUUID();
  const config = loadConfig({
    TORO_DB_PATH: join(root, "store.db"), TORO_API_KEY: key, TORO_AUTOMATIONS_ENABLED: "true",
    TORO_AUTOMATION_BROWSER: "false", TORO_AUTOMATION_DIR: join(root, "private"),
  });
  const logger = createLogger("silent");
  const database = createDatabase(config.resolvedDbPath);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const jobTracker = new JobTrackerService();
  const sent = vi.fn(async () => ({ sent: true as const, messageId: 7 }));
  const deps = { config, database, approvalService, emailService, logger, jobTracker };
  const runtime = await createAutomationRuntime({
    ...deps, whatsAppReady: () => true,
    integrations: { telegram: { isConfigured: () => true, sendOwnerMessage: sent }, ...services },
  }, jobTracker);
  const { controls, workflowMonitor, workflowStudio } = runtime;
  const app = createApiServer(withOperations({
    ...deps, automations: controls, workflowMonitor, workflowStudio,
    memoryService: new MemoryService(database), conversationService: new ConversationService(database),
  } as unknown as ApiServerDeps));
  cleanup.push(async () => {
    await runtime.stop();
    await app.close();
    database.close();
    rmSync(root, { force: true, recursive: true });
  });
  const request = (path: string, payload?: object, authorized = true) => app.inject({
    method: payload ? "POST" : "GET", url: "/api/automations" + path,
    headers: authorized ? { "x-api-key": key } : {}, payload,
  });
  async function publish(checklist: object[]) {
    const draft = workflowStudio.save({
      definition: { name: "Team update", trigger: { kind: "manual" }, checklist },
    });
    const { reviewId, simulation } = await workflowStudio.simulate(draft.id, { revision: draft.revision });
    expect(simulation.valid, JSON.stringify(simulation)).toBe(true);
    expect(sent).not.toHaveBeenCalled();
    return workflowStudio.publish(draft.id, { revision: draft.revision, reviewId });
  }
  async function waitFor(runId: string, status: string) {
    await vi.waitFor(() => expect(workflowMonitor.inspect(runId).run.status).toBe(status), { timeout: 8000 });
    return workflowMonitor.inspect(runId);
  }
  return { root, runtime, database, controls, workflowStudio, workflowMonitor, approvalService, request, sent, publish, waitFor };
}

test("a reviewed calendar briefing runs through the installed queue without browser access", async () => {
  const listEvents = vi.fn(async () => [{ title: "Planning" }]);
  const completeStructured = vi.fn(async () => ({ text: "Planning at nine" }));
  const { runtime, request, sent, waitFor, controls } = await fixture({
    aiProvider: { name: "fake", completeStructured } as unknown as WorkflowServices["aiProvider"],
    calendar: { listEvents } as unknown as WorkflowServices["calendar"],
  });
  const base = "/workflows/drafts";
  expect((await request(base, undefined, false)).statusCode).toBe(401);
  const plan = {
    name: "Briefing", version: 1, handler: "workflow", mode: "live", trigger: { kind: "manual" },
    checklist: [
      { id: "events", action: "calendar.read", days: 1, output: "meetings" },
      { id: "brief", action: "ai.compose", instruction: "Summarize my day", input: "{{meetings}}", output: "summary" },
      { id: "notify", action: "message.send", channel: "telegram", recipient: "owner", text: "{{summary}}" },
    ],
  };
  expect(() => controls.create(plan)).toThrow(/review/);
  const { id, revision } = (await request(base, { definition: plan })).json();
  const review = (await request(base + "/" + id + "/simulate", { revision })).json();
  expect(review.reviewId, JSON.stringify(review)).toBeTruthy();
  expect(listEvents).not.toHaveBeenCalled();
  expect(completeStructured).not.toHaveBeenCalled();
  expect(sent).not.toHaveBeenCalled();
  const live = (await request(base + "/" + id + "/publish", { revision, reviewId: review.reviewId })).json();
  expect(live).toMatchObject({ enabled: true, revision: 1 });
  expect((await request(base + "/" + id + "/publish", { revision, reviewId: review.reviewId })).statusCode).toBe(409);
  const run = (await request("/" + live.id + "/run", { revision: 1, mode: "live", next: [] })).json();
  runtime.start();
  await waitFor(run.id, "succeeded");
  const url = "/runs/" + run.id + "/checklist";
  expect((await request(url, undefined, false)).statusCode).toBe(401);
  const response = await request(url);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json().run).not.toHaveProperty("eventKey");
  expect(response.json().steps.map((step: { status: string }) => step.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
  expect(response.json().steps[1]).toMatchObject({ aiUsed: true, result: "Planning at nine" });
  expect(sent).toHaveBeenCalledOnce();
  expect(sent).toHaveBeenCalledWith("Planning at nine", { format: "plain" });
}, 15000);

test("a paused workflow stays disabled when a required integration has been disconnected", async () => {
  let connected = true;
  const { controls, publish } = await fixture({
    telegram: { isConfigured: () => connected, sendOwnerMessage: vi.fn() },
  });
  const live = await publish([{ id: "notify", action: "telegram.send", text: "Report ready" }]);
  controls.change(live.id, live.revision, "pause");
  connected = false;
  expect(controls.inspect(live.id).warning).toContain("integrations");
  expect(() => controls.change(live.id, live.revision, "resume")).toThrow(/integrations/);
  expect(controls.inspect(live.id).config.enabled).toBe(false);
  connected = true;
  expect(controls.change(live.id, live.revision, "resume").enabled).toBe(true);
});

test("an unverified trigger prompts a review without including mail details in the notification", async () => {
  const { database, controls, workflowMonitor, publish } = await fixture();
  const live = await publish([{ id: "notify", action: "telegram.send", text: "Report ready" }]);
  const store = new AutomationStore(database);
  const run = store.admit(live.id, live.revision, "mail:private", { review: "unverified_sender" });
  expect(workflowMonitor.attention()).toEqual([{ runId: run.id, key: "workflow:" + run.id + ":unverified_sender" }]);
  controls.cancel(run.id);
  expect(workflowMonitor.attention()).toEqual([]);
});

test("pause, resume and answer are scoped to one run and cannot consume another device's decision", async () => {
  const { runtime, request, sent, controls, workflowMonitor, publish, waitFor } = await fixture();
  const live = await publish([
    { id: "ask", action: "control.ask_owner", question: "Which label?", options: ["blue", "red"], output: "label" },
    { id: "notify", action: "telegram.send", text: "Chosen {{label}}" },
  ]);
  const run = controls.submit(live.id, 1, false);
  const path = "/runs/" + run.id;
  expect((await request(path + "/pause", {})).json()).toMatchObject({ paused: true, run: { status: "review" } });
  expect((await request(path + "/resume", {})).json()).toMatchObject({ paused: false, run: { status: "queued" } });
  expect((await request(path + "/resume", {})).statusCode).toBe(409);
  runtime.start();
  const { input } = await waitFor(run.id, "review");
  expect(input?.stepId).toBe("ask");
  expect(workflowMonitor.attention()).toMatchObject([{ runId: run.id }]);
  expect(() => controls.retry(run.id)).toThrow(/pending/);
  const answer = { id: input!.id, answer: "blue" };
  expect((await request(path + "/answer", { ...answer, answer: "invalid" })).statusCode).toBe(400);
  const results = await Promise.all([request(path + "/answer", answer), request(path + "/answer", answer)]);
  expect(results.map(r => r.statusCode).sort()).toEqual([200, 409]);
  expect(workflowMonitor.attention()).toEqual([]);
  await waitFor(run.id, "succeeded");
  expect(sent).toHaveBeenCalledOnce();
  expect(sent).toHaveBeenCalledWith("Chosen blue", { format: "plain" });
}, 20000);

test("calendar simulation rejects an invalid or misleading event and shows the default exclusive end", async () => {
  const createEvent = vi.fn();
  const { workflowStudio } = await fixture({ calendar: { createEvent } as unknown as WorkflowServices["calendar"] });
  const simulate = async (fields: object) => {
    const { id, revision } = workflowStudio.save({
      definition: { name: "Meeting", trigger: { kind: "manual" },
        checklist: [{ id: "book", action: "calendar.create", title: "Meet", ...fields }] },
    });
    return workflowStudio.simulate(id, { revision });
  };
  for (const fields of [
    { start: "2030-02-31" },
    { start: "2030-01-02", end: "2030-01-01" },
    { start: "2030-01-02", end: "2030-01-03T00:00:00Z" },
    { start: "2030-01-02T09:00:00Z", allDay: true },
  ]) expect((await simulate(fields)).reviewId).toBeNull();
  const valid = await simulate({ start: "2030-01-02", allDay: true });
  expect(valid.simulation.steps[0].output).toMatchObject({ start: "2030-01-02", end: "2030-01-03", allDay: true });
  expect(createEvent).not.toHaveBeenCalled();
});

test.skipIf(!process.env.TORO_TEST_CALDAV_URL)("a reviewed calendar write is visible exactly once through the real CalDAV adapter", async () => {
  const client = new DavClient({
    baseUrl: process.env.TORO_TEST_CALDAV_URL!, username: "workflow" + randomUUID(), password: "x",
  });
  const home = (await client.discoverHomes()).calendar;
  await makeCalendar(client, home + "main/", "Main", ["VEVENT", "VTODO", "VJOURNAL"]);
  const calendar = new CalendarService(client, { calendar: "main" });
  const { runtime, controls, publish, request, waitFor, sent } = await fixture({ calendar });
  const range = { from: "2030-01-01", to: "2030-01-03" };
  const live = await publish([
    { id: "book", action: "calendar.create", title: "Team meeting", start: "2030-01-02T09:00:00Z", requireApproval: true },
    { id: "search", action: "calendar.search", query: "Team", ...range, output: "events" },
    { id: "confirm", action: "telegram.send", text: "Created {{events[0].title}}" },
  ]);
  runtime.start();
  const run = controls.submit(live.id, 1, false);
  const { approval } = await waitFor(run.id, "waiting_for_approval");
  expect(approval?.previewText).toContain("Team meeting");
  expect(await calendar.listEvents(range)).toEqual([]);
  const approve = () => request("/runs/" + run.id + "/approve", { id: approval!.id, version: approval!.version });
  expect((await approve()).statusCode).toBe(200);
  await waitFor(run.id, "succeeded");
  expect((await approve()).statusCode).toBe(409);
  expect(await calendar.listEvents(range)).toMatchObject([{ title: "Team meeting", end: "2030-01-02T10:00:00.000Z" }]);
  expect(sent).toHaveBeenCalledWith("Created Team meeting", { format: "plain" });
}, 20000);

test("the progress API reports condition results without exposing compared values", async () => {
  const { runtime, controls, publish, waitFor, sent } = await fixture();
  const condition = { field: "run.id", op: "equals", value: "private-fragment" };
  const live = await publish([
    { id: "check", action: "control.condition", condition },
    { id: "optional", action: "telegram.send", text: "Hello", when: condition },
  ]);
  runtime.start();
  const run = controls.submit(live.id, 1, false);
  const { steps } = await waitFor(run.id, "succeeded");
  expect(steps).toMatchObject([{ result: "matched: false" }, { status: "skipped", result: "Condition not met" }]);
  expect(JSON.stringify(steps)).not.toContain("private-fragment");
  expect(sent).not.toHaveBeenCalled();
}, 15000);

test("the delivery example freezes the selected contact, generated caption and document for review", async () => {
  const completeStructured = vi.fn(async () => ({ text: "Please confirm receipt of the attached update." }));
  const jid = "390000000001@s.whatsapp.net";
  const { root, runtime, request, controls, workflowStudio, approvalService, waitFor } = await fixture({
    aiProvider: { name: "test", completeStructured } as unknown as WorkflowServices["aiProvider"],
    whatsapp: {
      isConnected: () => true, findChatsByQuery: () => [{ externalId: jid, title: "Sam Example" }],
      sendMessage: vi.fn(), sendDocument: vi.fn(),
    },
  });
  const folder = join(root, "private", "workflow-files", "reports");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "update.pdf"), "%PDF-1.7\nSynthetic report\n%%EOF", { mode: 0o600 });
  const transport = vi.fn(async (payload, action) => {
    expect(payload).toMatchObject({ jid, text: "Please confirm receipt of the attached update." });
    expect(approvalService.getWhatsAppAttachment(action.id)?.content.toString()).toContain("Synthetic report");
    return { sent: true, messageId: "receipt" };
  });
  approvalService.registerHandler("send_whatsapp_message", transport);
  const definition = JSON.parse(readFileSync(new URL("../docs/workflows/deliver-document.json", import.meta.url), "utf8"));
  const { id, revision } = workflowStudio.save({ definition });
  const { reviewId } = await workflowStudio.simulate(id, { revision });
  const live = await workflowStudio.publish(id, { revision, reviewId });
  expect(completeStructured).not.toHaveBeenCalled();
  runtime.start();
  const run = controls.submit(live.id, 1, false);
  const { approval } = await waitFor(run.id, "waiting_for_approval");
  expect(approval).toMatchObject({
    recipient: jid, attachmentName: "update.pdf", caption: "Please confirm receipt of the attached update.",
  });
  const download = "/runs/" + run.id + "/attachment/" + approval!.id + "/" + approval!.version;
  expect((await request(download, undefined, false)).statusCode).toBe(401);
  const file = await request(download);
  expect(file.headers["cache-control"]).toBe("no-store");
  expect(file.headers["content-disposition"]).toContain("update.pdf");
  expect(file.rawPayload.toString()).toContain("Synthetic report");
  expect(transport).not.toHaveBeenCalled();
  const response = await request("/runs/" + run.id + "/approve", { id: approval!.id, version: approval!.version });
  expect(response.statusCode).toBe(200);
  await waitFor(run.id, "succeeded");
  expect((await request(download)).statusCode).toBe(409);
  expect(completeStructured).toHaveBeenCalledOnce();
  expect(transport).toHaveBeenCalledOnce();
}, 20000);

test("Telegram file review uses the pending version only and drops its private copy after rejection", async () => {
  const sendFile = vi.fn();
  const { root, runtime, request, database, controls, publish, waitFor } = await fixture({
    telegram: { isConfigured: () => true, sendOwnerMessage: vi.fn(), sendFile },
  });
  const folder = join(root, "private", "workflow-files");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const name = join(folder, "notice.txt");
  writeFileSync(name, "Reviewed", { mode: 0o600 });
  const live = await publish([{ id: "share", action: "telegram.send_file", fileRef: "notice.txt", requireApproval: true }]);
  runtime.start();
  const run = controls.submit(live.id, 1, false);
  const { approval } = await waitFor(run.id, "waiting_for_approval");
  const { id, version } = approval!;
  const path = "/runs/" + run.id + "/attachment/" + id + "/";
  writeFileSync(name, "Replaced");
  expect((await request(path + "stale")).statusCode).toBe(409);
  expect((await request(path + version)).rawPayload.toString()).toBe("Reviewed");
  const response = await request("/runs/" + run.id + "/reject", { id, version });
  expect(response.statusCode).toBe(200);
  expect((await request(path + version)).statusCode).toBe(409);
  expect(database.sqlite.prepare("SELECT count(*) FROM pending_workflow_file_previews").pluck().get()).toBe(0);
  expect(sendFile).not.toHaveBeenCalled();
}, 15000);

test("the shared approval bridge cannot terminate a workflow at an intermediate delivery", async () => {
  const { runtime, request, sent, controls, approvalService, publish, waitFor } = await fixture({
    whatsapp: {
      isConnected: () => true, findChatsByQuery: () => [], sendMessage: vi.fn(),
      sendDocument: vi.fn(),
    },
  });
  const transport = vi.fn(async (_payload, action) => {
    const file = approvalService.getWhatsAppAttachment(action.id);
    expect(file?.content.toString()).toBe("First version");
    return { sent: true, messageId: "receipt" };
  });
  approvalService.registerHandler("send_whatsapp_message", transport);
  const live = await publish([
    { id: "write", action: "files.save", filename: "minutes.txt", content: "First version", output: "doc" },
    { id: "deliver", action: "whatsapp.send", recipient: "390000000001@s.whatsapp.net", text: "Minutes", attachment: "{{doc.fileRef}}", output: "receipt" },
    { id: "confirm", action: "telegram.send", text: "Sent {{receipt.attachmentName}} ({{receipt.messageId}})" },
  ]);
  runtime.start();
  const run = controls.submit(live.id, 1, false);
  const { approval } = await waitFor(run.id, "waiting_for_approval");
  expect(approval).toMatchObject({ recipient: "390000000001@s.whatsapp.net", attachmentName: "minutes.txt", sizeBytes: 13 });
  const path = "/runs/" + run.id + "/approve";
  const body = { id: approval!.id, version: approval!.version };
  expect((await request(path, { ...body, version: "stale" })).statusCode).toBe(409);
  const results = await Promise.all([request(path, body), request(path, body)]);
  expect(results.map(r => r.statusCode).sort()).toEqual([200, 409]);
  await waitFor(run.id, "succeeded");
  expect(transport).toHaveBeenCalledOnce();
  expect(sent).toHaveBeenCalledOnce();
  expect(sent).toHaveBeenCalledWith("Sent minutes.txt (receipt)", { format: "plain" });
}, 20000);

test("recovery treats a direct message with no recorded receipt as uncertain", async () => {
  const { runtime, database, sent, controls, publish, waitFor, request, workflowMonitor } = await fixture();
  const live = await publish([{ id: "notify", action: "telegram.send", text: "Calendar updated" }]);
  const run = controls.submit(live.id, 1, false);
  const store = new AutomationStore(database);
  const recovery = new WorkflowRecoveryStore(database.sqlite);
  recovery.initSteps(run.id, extractWorkflowPayload(live).checklist);
  recovery.markStepRunning(run.id, "notify");
  runtime.start();
  const details = await waitFor(run.id, "uncertain");
  expect(details.steps[0].status).toBe("uncertain");
  expect(() => store.retry(run.id)).toThrow();
  const path = "/runs/" + run.id + "/reconcile";
  const decisions = await Promise.all(["sent", "not_sent"].map(decision => request(path, { verified: true, decision })));
  expect(decisions.map(r => r.statusCode).sort()).toEqual([200, 409]);
  const accepted = decisions.find(r => r.statusCode === 200)!.json();
  expect(workflowMonitor.inspect(run.id).steps[0].status).toBe(accepted.status);
  expect(workflowMonitor.attention()).toEqual([]);
  expect(database.sqlite.prepare("SELECT step_id, decision FROM automation_workflow_reconciliations").all())
    .toEqual([{ step_id: "notify", decision: accepted.decision }]);
  expect(sent).not.toHaveBeenCalled();
}, 15000);

test.each(["lease", "timeout"])("a lost %s does not retry an in-flight calendar write", async reason => {
  const { database, controls, publish, request } = await fixture({
    calendar: { createEvent: vi.fn() } as unknown as WorkflowServices["calendar"],
  });
  const live = await publish([
    { id: "book", action: "calendar.create", title: "Meet", start: "2030-01-02T14:00:00Z" },
  ]);
  const run = controls.submit(live.id, 1, false);
  let time = Date.now() + 1000;
  const store = new AutomationStore(database, () => time);
  const claim = store.claim(store.due(1)[0], 5000)!;
  const recovery = new WorkflowRecoveryStore(database.sqlite);
  recovery.initSteps(run.id, extractWorkflowPayload(live).checklist);
  recovery.markStepRunning(run.id, "book", undefined, true);
  if (reason === "lease") {
    time += 6000;
    store.recover();
  } else store.finish(claim, { status: "transient", result: "timeout" });
  expect(store.run(run.id).status).toBe("uncertain");
  expect(store.due(10)).toEqual([]);
  expect((await request("/runs/" + run.id + "/reconcile", { verified: true, decision: "not_sent" })).statusCode).toBe(200);
  expect(store.run(run.id).status).toBe("cancelled");
  expect(() => store.retry(run.id)).toThrow();
});

test("cancelling during a send fences a late receipt and never dispatches the next step", async () => {
  const { runtime, sent, controls, publish, waitFor, request } = await fixture();
  const live = await publish([
    { id: "first", action: "telegram.send", text: "First" },
    { id: "second", action: "telegram.send", text: "Next" },
  ]);
  let release!: () => void;
  sent.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ sent: true, messageId: 7 });
  }));
  const run = controls.submit(live.id, 1, false);
  runtime.start();
  try {
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce(), { timeout: 8000 });
    expect(controls.cancel(run.id).status).toBe("uncertain");
  } finally {
    release?.();
  }
  const response = await request("/runs/" + run.id + "/reconcile", { verified: true, decision: "sent" });
  expect(response.statusCode).toBe(200);
  expect((await waitFor(run.id, "succeeded")).steps.map(step => step.status)).toEqual(["succeeded", "skipped"]);
  expect(sent).toHaveBeenCalledOnce();
}, 15000);
