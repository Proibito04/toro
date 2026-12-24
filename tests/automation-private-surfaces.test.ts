import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { automationClient } from "../src/automations/client.js";
import { NavigationBudget } from "../src/automations/navigation/budget.js";
import { AutomationStore } from "../src/automations/store.js";
import { WorkflowRecoveryStore } from "../src/automations/workflow/recovery.js";
import { toAutomationDefinition, workflowDefinitionSchema } from "../src/automations/workflow/schema.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";
import { API_KEY, cleanUp, HEADERS, later, PRIVATE_URL, PROXY } from "./private-page-fixture.js";

const origin = "https://toro.test";
const headers = { host: "toro.test", origin, "x-forwarded-proto": "https", "x-forwarded-for": "10.0.0.4" };
afterEach(cleanUp);

async function setup(extra: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "toro-routes-"));
  const config = loadConfig({
    TORO_AUTOMATIONS_ENABLED: "true",
    TORO_AUTOMATION_BROWSER: "true",
    WHATSAPP_ENABLED: "false",
    TORO_PRIVATE_URL: origin,
    TORO_DB_PATH: join(root, "test.db"),
    TORO_AUTOMATION_DIR: join(root, "private"),
    TORO_API_KEY: randomUUID(),
    ...extra,
  });
  const database = createDatabase(config.resolvedDbPath);
  const logger = createLogger("silent");
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const jobTracker = new JobTrackerService();
  const deps = { database, config, approvalService, emailService, logger, whatsAppReady: () => false };
  const runtime = await createAutomationRuntime(deps, jobTracker);
  const app = createApiServer({
    ...deps,
    memoryService: new MemoryService(database),
    conversationService: new ConversationService(database),
    codexService: { listProjects: () => [] },
    toolRegistry: { listTools: () => [], listExternalTools: () => [] },
    supervision: runtime.supervision,
    jobTracker,
    automations: runtime.controls,
    logins: runtime.logins,
  } as unknown as ApiServerDeps);
  later(() => rmSync(root, { recursive: true, force: true }));
  later(() => database.close());
  later(() => app.close());
  later(() => runtime.stop());
  runtime.register(app, { notify: vi.fn() });
  return { app, runtime, config, database };
}

it("enables observation with the private browser and leaves teaching opt-in", async () => {
  const { config, runtime, app } = await setup({});
  expect(config.TORO_NAVIGATION_AGENT).toBe("off");
  expect(runtime.supervision).toBeDefined();
  expect(runtime.learning).toBeUndefined();
  expect(app.hasRoute({ method: "GET", url: "/api/browser-tasks" })).toBe(false);
  expect((await app.inject({ url: "/attivita/api/runs", headers })).statusCode).toBe(401);
  const disabled = await setup({ TORO_AUTOMATION_BROWSER: "false", TORO_AUTOMATION_LEARNING: "true" });
  expect(disabled.app.hasRoute({ method: "POST", url: "/api/browser-owner" })).toBe(false);
});

it("lets only the private owner extend a stopped workflow once with learning off", async () => {
  const { app, config, database, runtime } = await setup({
    TORO_API_KEY: API_KEY,
    TORO_PRIVATE_URL: PRIVATE_URL,
    TORO_AUTOMATION_LEARNING: "false",
    TORO_NAVIGATION_LIMITS: JSON.stringify({ workflow: { discovery: { models: 0 } } }),
  });
  expect(runtime.learning).toBeUndefined();
  const store = new AutomationStore(database);
  const definition = workflowDefinitionSchema.parse({
    name: "Portal visit", mode: "live", trigger: { kind: "manual" },
    checklist: [{ id: "open", action: "browser.open", account: "fixture", siteId: "test-site" }],
  });
  const { id, revision } = store.create(toAutomationDefinition(definition), null);
  store.setState(id, revision, "resume");
  const { id: runId } = runtime.controls.submit(id, revision, false);
  const claim = store.claim(store.due(1)[0], 60_000)!;
  const budget = new NavigationBudget(database.sqlite, Date.now, undefined, config.TORO_NAVIGATION_LIMITS);
  const model = vi.fn(async () => true);
  await expect(budget.charge(runId, "discovery", "model", model)).rejects.toThrow("models");
  expect(model).not.toHaveBeenCalled();
  store.finish(claim, { status: "review", result: "navigation_models" });

  const post = (payload: object, headers: Record<string, string> = HEADERS) =>
    app.inject({ method: "POST", url: "/api/browser-owner", headers, payload });
  const usage = { op: "usage", runId };
  const addition = { models: 8, tools: 0, tokens: 0, activeMs: 0 };
  const extension = { op: "extend", runId, expectedCount: 0, addition };
  const stopped = await post(usage);
  expect(stopped.statusCode).toBe(200);
  expect(stopped.json().usage).toMatchObject({
    models: 0, limits: { models: 0 }, mode: "discovery", stop: "models", extensions: [],
  });
  for (const payload of [usage, extension]) {
    expect((await post(payload, PROXY)).statusCode).toBe(401);
    expect((await post(payload, { ...HEADERS, origin: "https://other.test" })).statusCode).toBe(403);
  }
  const teach = { op: "start", automationId: id, revision, mode: "teach", selection: "latest" };
  expect((await post(teach)).statusCode).toBe(409);
  expect((await post({ op: "teach", runId, input: { action: "start", revision } })).statusCode).toBe(409);
  expect((await post({ ...extension, expectedCount: 1 })).statusCode).toBe(409);
  expect(store.run(runId)).toMatchObject({ status: "review", result: "navigation_models" });
  expect((await post(extension)).statusCode).toBe(200);
  expect((await post(extension)).statusCode).toBe(409);
  expect(runtime.controls.history(id)).toMatchObject([{ id: runId, status: "queued" }]);
  expect(store.due(2)).toMatchObject([{ runId }]);
  expect((await post(usage)).json().usage).toMatchObject({ stop: null, limits: { models: 8 }, extensions: [addition] });

  const retry = store.claim(store.due(1)[0], 60_000)!;
  await budget.charge(runId, "discovery", "model", model);
  expect(model).toHaveBeenCalledOnce();
  expect((await post(usage)).json().usage.models).toBe(1);
  store.finish(retry, { status: "succeeded", result: "done" });
});

it("refuses uninstalled handlers on creation and settles legacy queued runs without opening a browser", async () => {
  const { database, runtime } = await setup({});
  const legacyDefinition = {
    name: "Legacy job", handler: "bill", mode: "live",
    trigger: { kind: "cron", expression: "0 9 1 * *" },
    parameters: { provider: "fixture", account: "DEMO-001" },
  };
  expect(() => runtime.controls.create(legacyDefinition)).toThrow("Unknown automation handler version");
  expect(() => automationClient(database).create(legacyDefinition)).toThrow("Unknown automation handler version");

  // Simulate a pre-existing legacy row left in SQLite from before the handler was removed.
  const store = new AutomationStore(database);
  const { id, revision } = store.create({
    name: "Legacy job", handler: "bill", version: 1, mode: "live",
    trigger: { kind: "manual" }, parameters: { account: "DEMO-001" },
  }, null);
  store.setState(id, revision, "resume");
  const queued = store.admit(id, revision, "manual:legacy-1");
  runtime.start();
  await vi.waitFor(() => expect(store.run(queued.id)).toMatchObject({
    status: "failed", result: "handler_unavailable",
  }), 5_000);
  expect(runtime.logins!.list()).toHaveLength(0);
});

it("shares one secret-key session across dashboard, portal and supervision and revokes it on logout", async () => {
  const { config, app } = await setup({});
  const url = "/api/dashboard/session";
  const login = (token: string, extra = {}) => app.inject({ method:"POST", url, headers:{ ...headers, authorization:"Bearer " + token, ...extra } });
  expect((await login("wrong")).statusCode).toBe(401);
  expect((await login(config.TORO_API_KEY!, {origin:"https://other.test"})).statusCode).toBe(403);
  expect((await app.inject({method:"POST", url:url+"?api_key=no", headers})).statusCode).toBe(400);
  const auth = await login(config.TORO_API_KEY!);
  expect(auth.statusCode).toBe(200);
  expect(auth.body).not.toContain(config.TORO_API_KEY);
  expect(auth.headers["access-control-allow-origin"]).toBeUndefined();
  expect(auth.headers["set-cookie"]).toContain("Secure; HttpOnly; SameSite=Strict");
  const cookie = String(auth.headers["set-cookie"]).split(";")[0];
  const get = (url:string, extra = {}) => app.inject({url,headers:{ ...headers, cookie, "x-toro-dashboard":"1", ...extra }});
  const paths = ["/accessi/api/requests", "/attivita/api/runs", "/api/automations", "/api/automations/logins", "/api/jobs"];
  for (const path of paths) {
    expect((await get(path)).statusCode, path).toBe(200);
    expect((await get(path, { origin:"https://other.test" })).statusCode).toBeGreaterThanOrEqual(400);
  }
  expect((await app.inject({url:"/api/jobs",headers:{...headers,cookie}})).statusCode).toBe(401);
  expect((await app.inject({method:"DELETE",url,headers:{...headers,cookie}})).statusCode).toBe(200);
  for (const path of paths) expect((await get(path)).statusCode).toBe(401);
});

it.each(["cancel", "retire"] as const)(
  "preserves an in-flight workflow effect on %s and blocks retries",
  async (reason) => {
    const { runtime, database } = await setup({});
    const store = new AutomationStore(database);
    const recovery = new WorkflowRecoveryStore(database.sqlite);
    const definition = workflowDefinitionSchema.parse({
      name: "Owner message", mode: "live", trigger: { kind: "manual" },
      checklist: [{ id: "send", action: "telegram.send", text: "Report ready" }],
    });
    const { id, revision } = store.create(toAutomationDefinition(definition), null);
    store.setState(id, revision, "resume");
    const { id: runId } = runtime.controls.submit(id, revision, false);
    const claim = store.claim(store.due(1)[0], 60_000)!;
    recovery.initSteps(runId, definition.checklist);
    recovery.markStepRunning(runId, "send", {}, true);

    if (reason === "cancel") runtime.controls.cancel(runId);
    else runtime.controls.change(id, revision, "retire");
    expect(store.owns(claim)).toBe(false);
    expect(runtime.controls.inspectRun(runId).run).toMatchObject({ status: "uncertain", result: "delivery_uncertain" });
    expect(recovery.getStep(runId, "send")?.status).toBe("uncertain");
    expect(database.sqlite.prepare("SELECT count(*) FROM automation_dispatches WHERE run_id=?").pluck().get(runId)).toBe(0);
    expect(() => runtime.controls.retry(runId)).toThrow("cannot be safely retried");
  },
);

it.each(["cancel", "retire"] as const)(
  "preserves an in-flight legacy effect on %s and blocks retries",
  async (reason) => {
    const { runtime, database } = await setup({});
    const store = new AutomationStore(database);
    const { id, revision } = store.create({
      name: "Legacy request", handler: "browser_task", version: 1, mode: "live",
      trigger: { kind: "manual" }, parameters: {},
    }, null);
    store.setState(id, revision, "resume");
    const { id: runId } = store.admit(id, revision, "manual:legacy-effect");
    // Only upgraded databases have this table. Seed the columns used by the cancellation guards.
    const db = database.sqlite;
    db.exec("CREATE TABLE automation_task_effects (run_id TEXT, state TEXT, settled_at TEXT)");
    db.prepare("INSERT INTO automation_task_effects (run_id, state) VALUES (?, 'claimed')").run(runId);
    const controls = runtime.controls;
    if (reason === "cancel") controls.cancel(runId);
    else controls.change(id, revision, "retire");
    expect(controls.inspectRun(runId).run).toMatchObject({ status: "uncertain", result: "outcome_unverified" });
    expect(db.prepare("SELECT state FROM automation_task_effects WHERE run_id=?").pluck().get(runId)).toBe("uncertain");
    expect(db.prepare("SELECT count(*) FROM automation_dispatches WHERE run_id=?").pluck().get(runId)).toBe(0);
    expect(() => controls.retry(runId)).toThrow();
  },
);

it("ignores legacy task settings while keeping the dashboard, logins, supervision and heartbeat available", async () => {
  const workflow = { repair: { models: 3 } };
  const { app, runtime, config, database } = await setup({
    TORO_API_KEY: API_KEY,
    TORO_PRIVATE_URL: PRIVATE_URL,
    TORO_AUTOMATION_LEARNING: "true",
    TORO_AUTOMATION_TASKS: "true",
    TORO_INVOICE_REVIEW_AFTER_STEPS: "2",
    TORO_NAVIGATION_LIMITS: JSON.stringify({ invoice: { discovery: { tools: 1 } }, travel: {}, support: {}, workflow }),
  });
  expect(config.TORO_NAVIGATION_LIMITS).toEqual({ workflow });
  expect(runtime.logins).toBeDefined();
  expect(runtime.supervision).toBeDefined();
  expect(app.hasRoute({ method: "GET", url: "/api/browser-tasks" })).toBe(false);
  expect(database.sqlite.prepare(`
    SELECT name FROM sqlite_master WHERE type='table' AND
      (name GLOB 'automation_task*' OR name GLOB 'browser_task*' OR name IN ('browser_chat', 'browser_proposals'))
  `).all()).toEqual([]);
  const login = await app.inject({ method: "POST", url: "/api/dashboard/session", headers: { ...HEADERS, origin: PRIVATE_URL } });
  expect(login.statusCode).toBe(200);
  const cookie = String(login.headers["set-cookie"]).split(";")[0];
  const overview = await app.inject({ url: "/api/dashboard/overview", headers: { ...PROXY, cookie } });
  expect(overview.json()).toMatchObject({ tasks: false, supervision: true, learning: true });
  const list = await app.inject({ method: "POST", url: "/api/browser-owner", headers: HEADERS, payload: { op: "list" } });
  expect(list.json()).toMatchObject({ taskStops: [], proposals: [] });
  const beat = runtime.controls.create({
    name: "Test", handler: "heartbeat", mode: "preview", trigger: { kind: "manual" }, parameters: {},
  });
  expect(runtime.controls.submit(beat.id, 1, true).status).toBe("queued");
});
