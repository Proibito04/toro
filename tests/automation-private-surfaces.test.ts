import { describeLive } from "./automation-browser-live.js";
import { cleanUp as closeOwner, dial } from "./automation-task-owner-fixture.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { automationClient } from "../src/automations/client.js";
import { AutomationStore } from "../src/automations/store.js";
import type { TaskFixtures } from "../src/automations/tasks/index.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";

const origin = "https://toro.test";
const headers = { host: "toro.test", origin, "x-forwarded-proto": "https", "x-forwarded-for": "10.0.0.4" };
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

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
    supervision: runtime.supervision,
    browserChat: runtime.browserChat,
    jobTracker,
    automations: runtime.controls,
    logins: runtime.logins,
  } as unknown as ApiServerDeps);
  cleanup.push(
    () => rmSync(root, { recursive: true, force: true }),
    () => database.close(),
    () => app.close(),
    () => runtime.stop(),
  );
  runtime.register(app, vi.fn());
  return { app, runtime, config, database };
}

it("enables observation with the private browser and leaves teaching and tasks opt-in", async () => {
  const { config, runtime, app } = await setup({});
  expect(config.TORO_NAVIGATION_AGENT).toBe("off");
  expect(runtime.supervision).toBeDefined();
  expect(runtime.learning).toBeUndefined();
  expect(runtime.browserChat).toBeUndefined();
  expect((await app.inject({ url: "/attivita/api/runs", headers })).statusCode).toBe(401);
});

it("disabling learning blocks new bill schedules, calendar ticks and work queued before shutdown", async () => {
  const { database, runtime } = await setup({});
  const definition = {
    name: "Bolletta mensile", handler: "bill", mode: "live",
    trigger: { kind: "cron", expression: "0 9 1 * *" },
    parameters: { provider: "fixture", account: "DEMO-001", recipient: "390000000001@s.whatsapp.net", shareBps: 5000 },
  };
  expect(() => runtime.controls.create(definition)).toThrow("Unsupported automation trigger");
  expect(() => automationClient(database).create(definition)).toThrow("Unsupported automation trigger");
  const previous = automationClient(database, { billSchedules: true });
  const { id, revision } = previous.create(definition);
  const store = new AutomationStore(database);
  const due = "2001-03-01T08:00:00.000Z";
  store.setState(id, revision, "resume", due);
  const queued = store.admit(id, revision, "cron:2001-02-01T08:00:00.000Z");
  runtime.start();
  await vi.waitFor(() => expect(store.run(queued.id)).toMatchObject({
    status: "review", result: "bill_schedule_disabled",
  }), 5_000);
  expect(runtime.controls.inspect(id).warning).toContain("bollette programmate");
  expect(store.get(id).nextAt).toBe(due);
  expect(store.history(id)).toHaveLength(1);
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

async function taskDaemon(extra: Record<string, string> = {}) {
  const { app, runtime, config, database } = await setup({
    TORO_AUTOMATION_TASKS: "true",
    TORO_NAVIGATION_AGENT: "local",
    ...extra,
  });
  await app.ready();
  runtime.start();
  const auth = { ...headers, authorization: "Bearer " + config.TORO_API_KEY };
  const get = async (url: string) => {
    const res = await app.inject({ url, headers: auth });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  const post = async (url: string, payload: object, status = 200) => {
    const res = await app.inject({ url, headers: auth, method: "POST", payload });
    expect(res.statusCode, res.body).toBe(status);
    if (status === 200) return res.json();
  };
  const ask = (text: string, requestId = randomUUID()) => post("/api/chat", { text, requestId });
  const task = async (id: string) => {
    const url = "/api/browser-tasks/" + id;
    await vi.waitFor(async () => expect(["running", "queued"]).not.toContain((await get(url)).status), {
      timeout: 20_000,
      interval: 100,
    });
    return get(url);
  };
  const approve = async (view: any) => {
    const { id: effectId, hash } = view.pending.effect;
    const url = "/api/browser-tasks/" + view.runId + "/decision";
    const payload = { action: "approve", revision: view.revision, input: { effectId, hash } };
    await post(url.replace(/decision$/, "respond"), payload, 400);
    await post(url, { ...payload, input: { effectId, hash: "0".repeat(64) } }, 409);
    await post(url, payload);
    await post(url, payload, 409);
    return task(view.runId);
  };
  return { ask, task, approve, get, post, app, runtime, database };
}

it("gates the task handler on its flag and keeps untrusted chat away from the ledger", async () => {
  const { runtime } = await setup({ TORO_AUTOMATION_TASKS: "false" });
  expect(runtime.browserChat).toBeUndefined();
  const { app, database } = await taskDaemon();
  const denied = await app.inject({
    method: "POST",
    url: "/api/chat",
    headers,
    payload: { text: "Apri un ticket di assistenza", requestId: randomUUID() },
  });
  expect(denied.statusCode).toBe(401);
  expect(database.sqlite.prepare("SELECT count(*) FROM automation_tasks").pluck().get()).toBe(0);
});

describeLive("registered tasks, supervision and authorized chat", () => {
  it("stops a first visit at its workflow limit, then applies one revision-bound extension to the same task", async () => {
    const { ask, task, post, database } = await taskDaemon({
      TORO_NAVIGATION_LIMITS: JSON.stringify({ support: { discovery: { models: 0 } } }),
    });
    const { runId } = await ask("Apri un ticket con Luce Demo per la fattura FX-4587 addebitata due volte");
    expect((await task(runId)).status).toBe("review");
    const owner = "/api/browser-owner";
    const inspect = async () => (await post(owner, { op: "usage", runId })).usage;
    const stopped = await inspect();
    expect(stopped).toMatchObject({ models: 0, stop: "models", mode: "discovery", extensions: [] });
    const addition = { models: 8, tools: 0, tokens: 0, activeMs: 0 };
    const extension = { op: "extend", runId, expectedCount: 0, addition };
    await post(owner, extension);
    await post(owner, extension, 409);
    expect(await task(runId)).toMatchObject({ runId, status: "waiting_for_approval", pending: { kind: "approval" } });
    const final = await inspect();
    expect(final).toMatchObject({ stop: null, limits: { models: 8 }, extensions: [addition] });
    expect(final.tools).toBeGreaterThanOrEqual(stopped.tools);
    expect(final.models).toBeGreaterThan(0);
    expect(database.sqlite.prepare("SELECT count(*) FROM automation_tasks").pluck().get()).toBe(1);
  }, 55_000);
  it("deduplicates authenticated support intake, verifies a single private decision and saves only safe navigation", async () => {
    const { ask, task, approve, get, post, database, runtime } = await taskDaemon();
    const prompt = "Apri un ticket con Luce Demo per la fattura FX-4587 addebitata due volte";
    const requestId = randomUUID();
    const { runId } = await ask(prompt, requestId);
    expect((await ask(prompt, requestId)).runId).toBe(runId);
    expect(database.sqlite.prepare("SELECT count(*) FROM automation_tasks").pluck().get()).toBe(1);
    const review = await task(runId);
    expect(review).toMatchObject({
      status: "waiting_for_approval",
      pending: { kind: "approval", effect: { kind: "support_request", state: "proposed" } },
    });
    expect(review.monitor).toBe("/attivita#" + runId);
    expect((await ask("Stato " + runId)).reply).toContain("/richieste#" + runId);
    const owner = "/api/browser-owner";
    await post(owner, { op: "preview_task", runId }, 409);
    const done = await approve(review);
    expect(done.result).toBe("case_verified");
    expect(done).toMatchObject({
      status: "succeeded",
      effects: [{ state: "verified", reference: expect.any(String) }],
    });
    expect(JSON.stringify(runtime.browserChat!.redacted(runId))).not.toContain("FX-4587");
    const history = await get("/api/automations/supervision/runs/" + runId);
    expect(JSON.stringify(history)).not.toMatch(/FX-4587|addebitata due volte|DEMO-001/);
    const preview = await post(owner, { op: "preview_task", runId });
    expect(preview.saved).toBe(false);
    expect(JSON.stringify(preview)).not.toMatch(/FX-4587|addebitata due volte|DEMO-001|Invia richiesta/);
    const save = { op: "save_task", runId, confirmed: true, review: preview.review };
    const saved = await post(owner, save);
    expect(saved.active).toBe(1);
    await post(owner, save, 409);
    const fresh = await ask("Apri un ticket con Luce Demo per la fattura FX-1234 senza dettaglio dei consumi");
    const repeated = await task(fresh.runId);
    expect(repeated).toMatchObject({
      status: "waiting_for_approval",
      pending: { kind: "approval", effect: { state: "proposed" } },
    });
    expect((await post(owner, { op: "usage", runId: fresh.runId })).usage).toBeNull();
    expect((await post(owner, { ...save, version: null, review: saved.review })).active).toBeNull();
    expect(
      (await post(owner, { ...save, version: 1, review: (await post(owner, { op: "preview_task", runId })).review }))
        .active,
    ).toBe(1);
  }, 75_000);

  it("keeps the chat run through a private mock checkout and verifies exactly one paid ticket", async () => {
    const module = await import("../src/automations/tasks/index.js");
    const fixtures = vi.spyOn(module, "createTaskFixtures");
    cleanup.push(() => fixtures.mockRestore());
    const { ask, task, post, approve, app } = await taskDaemon();
    const { sites }: TaskFixtures = await fixtures.mock.results[0].value;
    cleanup.push(closeOwner);
    const { runId } = await ask(
      "Comprami un biglietto FlixBus per Amsterdam nelle date della prenotazione dell'ostello nella mia email.",
    );
    const question = await task(runId);
    expect(question.pending?.kind).toBe("details");
    const answer = await ask("Rispondi " + runId + " " + question.revision + " Milano, solo andata");
    expect(answer.runId).toBe(runId);
    const options = await task(runId);
    expect(options).toMatchObject({ pending: { kind: "choice" } });
    await ask("Scegli " + runId + " " + options.revision + " " + options.pending.options[0].id);
    const review = await task(runId);
    expect(review).toMatchObject({ pending: { kind: "approval", effect: { kind: "booking" } } });
    expect(sites.orders).toHaveLength(0);
    const checkout = await approve(review);
    expect(checkout.pending.kind).toBe("payment");
    expect(sites.orders).toMatchObject([{ state: "awaiting" }]);
    const path = "/api/browser-tasks/" + runId;
    const { revision } = checkout;
    const { grant } = await post(path + "/screen", { revision, origin: checkout.screen.origin });
    const owner = await dial(app, headers);
    if (typeof owner === "number") throw new Error("Owner screen refused: " + owner);
    owner.send({ runId, grant });
    await vi.waitFor(() => expect(owner.frames.length).toBeGreaterThan(0), 10_000);
    const payments = () => sites.sent.filter(({ path }) => path.includes("/pay/"));
    expect(payments()).toHaveLength(0);
    owner.send({ type: "key", key: "Enter" });
    await vi.waitFor(() => expect(sites.orders[0].state).toBe("paid"), 5_000);
    await post(path + "/respond", { action: "returned", revision, input: {} });
    expect((await owner.closed)[0]).toBe(4001);
    const ticket = await task(runId);
    expect(ticket).toMatchObject({
      runId, status: "succeeded", result: "tickets_verified",
      outcome: { tratte: [{ reference: sites.orders[0].reference, documento: expect.any(String) }] },
    });
    expect(payments()).toHaveLength(1);
    expect(sites.orders).toHaveLength(1);
  }, 75_000);

  it("charges invoice checkpoints separately and keeps an unsent draft", async () => {
    const { ask, task, post } = await taskDaemon();
    const invoice = await ask('Prepara una fattura per Rudy per "Consulenza tecnica" di 560 euro totale finale.');
    const ready = await task(invoice.runId);
    expect(ready).toMatchObject({ pending: { kind: "approval", effect: { kind: "invoice_transmission" } } });
    expect((await post("/api/browser-owner", { op: "usage", runId: invoice.runId })).usage).toMatchObject({
      reviews: 2,
      navigationCalls: 0,
    });
    await post("/api/browser-tasks/" + invoice.runId + "/respond", {
      action: "keep_draft",
      revision: ready.revision,
      input: {},
    });
    expect((await task(invoice.runId)).status).toBe("succeeded");
  }, 75_000);
});

it.each(["cancel", "retire"] as const)(
  "preserves an in-flight effect on %s and records only a checked receipt",
  async (reason) => {
    const { app, runtime, config, database } = await setup({
      TORO_AUTOMATION_TASKS: "true",
    });
    const card = runtime.browserChat!.receive("Apri una richiesta di assistenza per la fattura FX-4587", randomUUID());
    const db = database.sqlite;
    const { runId, revision } = card;
    const hash = "a".repeat(64),
      effectId = "eft_example";
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO automation_task_effects
    (id,run_id,revision,kind,scope,origin,account,payload_json,hash,business_key,state,created_at,expires_at,claimed_at)
    VALUES(?,?,?,'support_request','','https://support.test','•••000','{}',?,'support_once','claimed',?,?,?)`,
    ).run(effectId, runId, revision, hash, ts, ts, ts);
    const controls = runtime.controls;
    const { automationId } = controls.inspectRun(runId).run;
    if (reason === "cancel") controls.cancel(runId);
    else controls.change(automationId, controls.inspect(automationId).config.revision, "retire");
    expect(controls.inspectRun(runId).run.status).toBe("uncertain");
    expect(() => controls.retry(runId)).toThrow();
    const url = "/api/browser-tasks/" + runId + "/receipt";
    const input = { effectId, hash, reference: "RQ-2026-001", checked: true };
    const receipt = (value: object, version = revision) =>
      app.inject({
        method: "POST",
        url,
        headers: { ...headers, authorization: "Bearer " + config.TORO_API_KEY },
        payload: { revision: version, action: "record_receipt", input: value },
      });
    expect((await receipt({ ...input, checked: false })).statusCode).toBe(400);
    expect((await receipt({ ...input, hash: "b".repeat(64) })).statusCode).toBe(409);
    expect((await receipt(input, revision + 1)).statusCode).toBe(409);
    expect((await receipt(input)).json()).toMatchObject({
      status: "cancelled",
      result: "owner_recorded_receipt",
      effects: [{ state: "verified", reference: "RQ-2026-001" }],
    });
    expect((await receipt(input)).statusCode).toBe(409);
    expect(db.prepare("SELECT count(*) FROM automation_dispatches WHERE run_id=?").pluck().get(runId)).toBe(0);
    expect(db.prepare("SELECT count(*) FROM browser_task_receipts").pluck().get()).toBe(1);
    expect(() => controls.retry(runId)).toThrow();
  },
);

it("isolates task fixture startup failure from existing bills, supervision and heartbeat", async () => {
  const module = await import("../src/automations/tasks/index.js");
  const unavailable = vi
    .spyOn(module, "createTaskFixtures")
    .mockRejectedValueOnce(new Error("synthetic start failure"));
  try {
    const { runtime } = await setup({ TORO_AUTOMATION_TASKS: "true" });
    expect(runtime.logins).toBeDefined();
    expect(runtime.supervision).toBeDefined();
    expect(runtime.browserChat).toBeUndefined();
    const config = runtime.controls.create({
      name: "Test",
      handler: "heartbeat",
      mode: "preview",
      trigger: { kind: "manual" },
      parameters: {},
    });
    expect(runtime.controls.submit(config.id, 1, true).status).toBe("queued");
  } finally {
    unavailable.mockRestore();
  }
});
