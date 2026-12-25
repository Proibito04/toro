import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import type { Automation, Controls, Definition, Run, RunStatus } from "../src/automations/contracts.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { createToroMcpServer, type McpServerDeps } from "../src/mcp/server.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import type { OAuthService } from "../src/services/oauth.service.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const KEY = "owner-key";
const owner = { "x-api-key": KEY };
const NEXT = ["2027-01-04T08:00:00.000Z", "2027-01-11T08:00:00.000Z", "2027-01-18T08:00:00.000Z"];
const RECIPIENT = "393330001111@s.whatsapp.net";
const ACCOUNT = "household-mail";
const definition: Definition = {
  name: "Weekly check", handler: "heartbeat", version: 1, mode: "live",
  parameters: { recipient: RECIPIENT, limit: 5000 },
  trigger: { kind: "cron", expression: "0 9 * * 1", timezone: "Europe/Rome", misfire: "once" },
};

/** An in-memory stand-in: no queue, database or effects. */
class FakeControls implements Controls {
  configs = new Map<string, Automation>();
  runs: Run[] = [];
  next = NEXT;
  /** A buggy implementation that activates what it saves */
  enablesOnSave = false;

  seed(over: Partial<Automation> = {}): Automation {
    const config = { ...definition, id: `auto_${this.configs.size + 1}`, revision: 1, enabled: false, retired: false, nextAt: null, ...over };
    this.configs.set(config.id, config);
    return config;
  }
  seedRun(automationId: string, status: RunStatus, over: Partial<Run> = {}): Run {
    const run: Run = {
      id: `run_${this.runs.length + 1}`, automationId, revision: 1, eventKey: "mail:<private@id>", preview: false, status,
      attempts: 1, step: "archive", result: "archived", createdAt: NEXT[0], updatedAt: NEXT[0], ...over,
    };
    this.runs.push(run);
    return run;
  }
  private save(config: Automation) {
    this.configs.set(config.id, config);
    return config;
  }
  private runById(id: string) {
    const run = this.runs.find((item) => item.id === id);
    if (!run) throw Object.assign(new Error("Automation run not found"), { statusCode: 404 });
    return run;
  }
  list = vi.fn(() => [...this.configs.values()]);
  inspect = vi.fn((id: string) => {
    const config = this.configs.get(id);
    if (!config) throw Object.assign(new Error(`Automation not found: ${id}`), { statusCode: 404 });
    return { config, next: config.trigger.kind === "cron" ? this.next : [], last: this.runs.at(-1) ?? null };
  });
  create = vi.fn((input: unknown) => this.seed({ ...(input as Definition), enabled: this.enablesOnSave }));
  update = vi.fn((id: string, revision: number, input: unknown) =>
    this.save({ ...this.configs.get(id)!, ...(input as Definition), revision: revision + 1 }));
  change = vi.fn((id: string, _revision: number, state: "pause" | "resume" | "retire") =>
    this.save({ ...this.configs.get(id)!, enabled: state === "resume", retired: state === "retire" }));
  submit = vi.fn((id: string, revision: number, preview: boolean) => this.seedRun(id, "queued", { revision, preview }));
  history = vi.fn((id: string) => this.runs.filter((run) => run.automationId === id));
  cancel = vi.fn((id: string) => Object.assign(this.runById(id), { status: "cancelled" as const }));
  retry = vi.fn((id: string) => Object.assign(this.runById(id), { status: "queued" as const }));

  expectNoEffects() {
    for (const method of [this.create, this.update, this.change, this.submit, this.cancel, this.retry]) {
      expect(method).not.toHaveBeenCalled();
    }
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function setup(options: { key?: string; oauthService?: OAuthService; sessionDays?: string } = { key: KEY }) {
  const database = createDatabase(":memory:");
  const config = loadConfig({
    TORO_DB_PATH: ":memory:", TORO_API_KEY: options.key ?? "", TORO_DASHBOARD_SESSION_DAYS: options.sessionDays,
  });
  const logger = createLogger("silent");
  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const automations = new FakeControls();
  const services = { conversationService, memoryService, emailService, codexService, approvalService };
  const toolRegistry = new ToolRegistry(withOperations({ ...services, automations }));
  const aiProvider = { name: "mock", healthCheck: async () => ({ ok: true, details: "" }) } as unknown as AiProvider;
  const brainService = new BrainService(
    config, aiProvider, toolRegistry, conversationService, memoryService, emailService, codexService, approvalService, logger
  );
  const deps: ApiServerDeps = {
    ...services, database, config, logger, aiProvider, brainService, toolRegistry, automations, oauthService: options.oauthService,
  };
  const app = createApiServer(withOperations(deps));
  cleanup.push(() => database.close(), () => app.close());
  const get = (path: string, headers: Record<string, string> = owner) =>
    app.inject({ method: "GET", url: `/api/automations${path}`, headers });
  const send = (path: string, payload: object = {}, method: "POST" | "PATCH" = "POST") =>
    app.inject({ method, url: `/api/automations${path}`, payload, headers: owner });
  const invoke = (name: string, args: unknown, source: ToolExecutionContext["source"]) =>
    toolRegistry.invoke(name, args, { source, createdPendingActions: [], spawnedCodexTasks: [] });
  return { ...services, app, automations, toolRegistry, logger, get, send, invoke };
}

async function mcpClient(s: ReturnType<typeof setup>) {
  const server = createToroMcpServer(s as McpServerDeps);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  cleanup.push(() => server.close(), () => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: Boolean(result.isError), text: (result.content as Array<{ text: string }>)[0].text };
  };
  return { client, call };
}

describe("local dashboard", () => {
  const host = "127.0.0.1:3456";
  const origin = "http://" + host;
  const url = "/api/dashboard/session";
  const signIn = { host, origin, authorization: "Bearer " + KEY };

  it("uses the configured lifetime for the cookie and the server deadline without extending it on reload", async () => {
    const { app } = setup({ key: KEY, sessionDays: "90" });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const answer = await app.inject({ method: "POST", url, headers: signIn });
      const deadline = start + 90 * 86_400_000;
      expect(answer.json().expiresAt).toBe(deadline);
      expect(answer.headers["set-cookie"]).toContain("Max-Age=7776000");
      const headers = { host, cookie: String(answer.headers["set-cookie"]).split(";")[0] };
      clock.mockReturnValue(deadline - 1);
      expect((await app.inject({ url, headers })).json()).toEqual({ signedIn: true, expiresAt: deadline });
      clock.mockReturnValue(deadline);
      expect((await app.inject({ url, headers })).json()).toEqual({ signedIn: false });
    } finally { clock.mockRestore(); }
  });

  it("limits the local session to explicit same-origin dashboard requests", async () => {
    const { app } = setup();
    const answer = await app.inject({ method:"POST", url, headers:signIn });
    expect(answer.statusCode).toBe(200);
    const cookie = String(answer.headers["set-cookie"]).split(";")[0];
    expect(cookie).toMatch(/^toro-local=/);
    const headers = { host, cookie, "x-toro-dashboard":"1" };
    const tasks = "/api/automations";
    expect((await app.inject({ url:tasks, headers })).statusCode).toBe(200);
    expect((await app.inject({ url:tasks, headers:{ host, cookie } })).statusCode).toBe(401);
    expect((await app.inject({ url:tasks, headers:{ ...headers, host:"localhost:3456" } })).statusCode).toBe(401);
    expect((await app.inject({ url:tasks, headers:{ ...headers, "sec-fetch-site":"cross-site" } })).statusCode).toBe(401);
    expect((await app.inject({ method:"DELETE", url, headers })).statusCode).toBe(403);
    expect((await app.inject({ method:"DELETE", url, headers:{ ...headers, origin } })).statusCode).toBe(200);
    expect((await app.inject({ url:tasks, headers })).statusCode).toBe(401);
  });

  it("refuses an unset key, forwarded HTTP and credentials in the URL", async () => {
    const { app } = setup();
    const off = setup({ key:"" }).app;
    expect((await off.inject({ method:"POST", url, headers:signIn })).statusCode).toBe(503);
    expect((await app.inject({ method:"POST", url:url + "?key=wrong", headers:signIn })).statusCode).toBe(400);
    expect((await app.inject({ method:"POST", url, headers:{ ...signIn, "x-forwarded-for":"10.1.1.2" } })).statusCode).toBe(403);
    expect((await app.inject({ url:"/", headers:{ host:"public.example.test" } })).statusCode).toBe(403);
    expect((await app.inject({ method:"POST", url, headers:signIn, remoteAddress:"192.168.1.3" })).statusCode).toBe(403);
  });
});

describe("/api/automations access", () => {
  it("denies everyone when no API key is configured, though the rest of the API is open", async () => {
    const s = setup({});
    const { id } = s.automations.seed();
    expect((await s.app.inject({ method: "GET", url: "/api/projects" })).statusCode).toBe(200);
    const headerCases: Record<string, string>[] = [{}, owner, { authorization: "Bearer " }];
    for (const headers of headerCases) {
      expect((await s.get("", headers)).statusCode).toBe(403);
      expect((await s.get(`/${id}`, headers)).statusCode).toBe(403);
    }
    for (const path of ["", `/${id}/pause`, `/${id}/resume`, `/${id}/preview`, `/${id}/run`, `/${id}/retire`, "/runs/run_1/cancel", "/runs/run_1/retry", "/runs/run_1/reconcile"]) {
      expect((await s.send(path)).statusCode).toBe(403);
    }
    expect((await s.send(`/${id}`, {}, "PATCH")).statusCode).toBe(403);
    s.automations.expectNoEffects();
  });

  it("needs the key in a header: not in the URL, and not an OAuth token", async () => {
    const oauthService = { isEnabled: () => true, validateAccessToken: (token: string) => token === "oauth" } as unknown as OAuthService;
    const s = setup({ key: KEY, oauthService });
    expect((await s.get("", owner)).statusCode).toBe(200);
    expect((await s.get("", { authorization: `Bearer ${KEY}` })).statusCode).toBe(200);
    expect((await s.get("", {})).statusCode).toBe(401);
    expect((await s.get("", { "x-api-key": "wrong" })).statusCode).toBe(401);
    expect((await s.get(`?api_key=${KEY}`, {})).statusCode).toBe(401);
    expect((await s.get("", { authorization: "Bearer oauth" })).statusCode).toBe(403);
    // The router decodes paths
    expect((await s.app.inject({ method: "GET", url: `/api/%61utomations?api_key=${KEY}` })).statusCode).toBe(401);
  });

  it("only exposes delivery reconciliation to the owner, with no tool shortcut", async () => {
    const s = setup();
    const path = "/runs/run_1/reconcile";
    const payload = { decision: "sent", verified: true };
    const old = { decision: "sent", checkedWhatsApp: true };
    const request = { method: "POST" as const, url: "/api/automations" + path, payload };
    expect((await s.app.inject(request)).statusCode).toBe(401);
    expect((await s.app.inject({ ...request, url: request.url + "?api_key=" + KEY })).statusCode).toBe(401);
    for (const body of [{ ...payload, verified: false }, { ...old, checkedWhatsApp: false }, { ...payload, ...old }, { decision: "sent" }]) {
      expect((await s.send(path, body)).statusCode).toBe(400);
    }
    for (const body of [payload, old]) expect((await s.send(path, body)).json()).toEqual({ error: "Run not found." });
    s.automations.expectNoEffects();
  });

  it("leaves the sign-in broker's paths alone", async () => {
    const s = setup();
    for (const path of ["/logins", "/viewer", "/runs"]) expect((await s.get(path)).statusCode).toBe(404);
    expect((await s.send("/logins/pause", { revision: 1 })).statusCode).toBe(404);
    expect(s.automations.inspect).not.toHaveBeenCalled();

    const other = setup();
    other.app.get("/api/automations/logins", async () => "broker");
    other.app.get("/api/automations/viewer", async () => "broker");
    for (const action of ["grant", "cancel"]) other.app.post(`/api/automations/logins/:runId/${action}`, async () => "broker");
    for (const res of [await other.get("/logins"), await other.get("/viewer"), await other.send("/logins/run_1/grant"), await other.send("/logins/run_1/cancel")]) {
      expect(res.body).toBe("broker");
    }
  });
});

describe("managing automations over REST", () => {
  it("saves disabled, whatever the caller or Controls says", async () => {
    const s = setup();
    s.automations.enablesOnSave = true;
    const created = await s.send("", definition);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ enabled: false, mode: "live", parameters: { recipient: RECIPIENT } });

    const { id } = s.automations.seed({ enabled: true });
    const updated = await s.send(`/${id}`, { revision: 1, definition: { ...definition, name: "Renamed" } }, "PATCH");
    expect(updated.json()).toMatchObject({ name: "Renamed", enabled: false });
    expect((await s.send(`/${id}`, { revision: 1, definition }, "PATCH")).statusCode).toBe(409);

    s.automations.change.mockImplementation((saved) => s.automations.configs.get(saved)!);
    const stuck = await s.send("", definition);
    expect([stuck.statusCode, stuck.json().error]).toEqual([500, expect.stringContaining("Pause it now")]);
  });

  it("rejects activation flags, credentials, scripts and unknown triggers without saving", async () => {
    const s = setup();
    const bad = [
      { ...definition, enabled: true },
      { ...definition, parameters: { accessToken: "x" } },
      { ...definition, parameters: { nested: [{ shell_command: "x" }] } },
      { ...definition, parameters: { apiKey: "x" } },
      { ...definition, parameters: { note: "x".repeat(20_000) } },
      { ...definition, trigger: { kind: "webhook" } },
      { ...definition, trigger: { kind: "email", account: ACCOUNT, provider: "fixture" } }, // no longer a trigger
      { ...definition, trigger: { ...definition.trigger, code: "x" } },
      {},
    ];
    for (const body of bad) expect((await s.send("", body)).statusCode).toBe(400);
    s.automations.expectNoEffects();

    s.automations.create.mockImplementation(() => {
      throw new RangeError("CronPattern: Invalid value for hour: 99");
    });
    const cron = await s.send("", definition);
    expect([cron.statusCode, cron.json().error]).toEqual([400, "trigger: invalid cron expression or timezone"]);
  });

  it("activates only the exact revision, mode and next three occurrences that were reviewed", async () => {
    const s = setup();
    const { id } = s.automations.seed({ revision: 4 });
    const { review } = (await s.get(`/${id}`)).json();
    expect(review).toEqual({ revision: 4, mode: "live", next: NEXT });

    for (const stale of [{ ...review, revision: 3 }, { ...review, mode: "preview" }, { ...review, next: NEXT.slice(0, 2) }, { ...review, next: [] }]) {
      expect((await s.send(`/${id}/resume`, stale)).statusCode).toBe(409);
    }
    expect((await s.send(`/${id}/resume`, { revision: 4 })).statusCode).toBe(400);
    s.automations.next = [...NEXT.slice(1), "2027-01-25T08:00:00.000Z"];
    expect((await s.send(`/${id}/resume`, review)).statusCode).toBe(409);
    s.automations.expectNoEffects();

    s.automations.next = NEXT;
    expect((await s.send(`/${id}/resume`, review)).json()).toMatchObject({ enabled: true });
    expect(s.automations.change).toHaveBeenCalledExactlyOnceWith(id, 4, "resume");
  });

  it("does not activate a schedule that has nothing to review", async () => {
    const s = setup();
    const { id } = s.automations.seed();
    s.automations.next = [];
    expect((await s.send(`/${id}/resume`, { revision: 1, mode: "live", next: [] })).statusCode).toBe(409);
    s.automations.expectNoEffects();
  });

  it("keeps previews apart from live runs", async () => {
    const s = setup();
    const review = { revision: 1, mode: "live", next: NEXT };
    const { id } = s.automations.seed();
    const preview = await s.send(`/${id}/preview`, { revision: 1 });
    expect(preview.statusCode).toBe(202);
    expect(preview.json()).toMatchObject({ preview: true });
    expect(preview.json()).not.toHaveProperty("eventKey");

    s.automations.submit.mockClear();
    expect((await s.send(`/${id}/run`, review)).statusCode).toBe(409); // not active
    const test = s.automations.seed({ mode: "preview", enabled: true });
    expect((await s.send(`/${test.id}/run`, { ...review, mode: "preview" })).statusCode).toBe(409);
    const live = s.automations.seed({ enabled: true });
    expect((await s.send(`/${live.id}/run`, { revision: 1 })).statusCode).toBe(400); // no review
    expect(s.automations.submit).not.toHaveBeenCalled();
    expect((await s.send(`/${live.id}/run`, review)).statusCode).toBe(202);
    expect(s.automations.submit).toHaveBeenCalledExactlyOnceWith(live.id, 1, false);
  });

  it("cancels, and retries only reviewed runs whose outcome is known", async () => {
    const s = setup();
    const { id } = s.automations.seed({ enabled: true, revision: 2 });
    const review = { automationId: id, revision: 2, mode: "live", next: NEXT };
    const failed = s.automations.seedRun(id, "failed", { revision: 2 });
    const uncertain = s.automations.seedRun(id, "uncertain", { revision: 2 });
    const older = s.automations.seedRun(id, "failed", { revision: 1 });
    const preview = s.automations.seedRun(id, "failed", { revision: 2, preview: true });
    expect((await s.send(`/runs/${preview.id}/retry`, review)).statusCode).toBe(409);
    expect((await s.send(`/runs/${uncertain.id}/retry`, review)).json().error).toMatch(/uncertain/);
    expect((await s.send(`/runs/${older.id}/retry`, review)).statusCode).toBe(409);
    expect((await s.send(`/runs/${failed.id}/retry`, { ...review, next: [] })).statusCode).toBe(409);
    expect((await s.send("/runs/run_99/retry", review)).statusCode).toBe(404);
    expect(s.automations.retry).not.toHaveBeenCalled();
    expect((await s.send(`/runs/${failed.id}/retry`, review)).statusCode).toBe(202);
    expect((await s.send("/runs/run_99/cancel")).statusCode).toBe(404);
    expect((await s.send(`/runs/${failed.id}/cancel`)).json()).toMatchObject({ status: "cancelled" });
    expect((await s.get(`/${id}/history`)).json()).toHaveLength(4);
  });

  it("pauses and retires the current revision, then refuses to touch a retired one", async () => {
    const s = setup();
    const { id } = s.automations.seed({ enabled: true });
    expect((await s.send(`/${id}/pause`, { revision: 9 })).statusCode).toBe(409);
    expect((await s.send(`/${id}/pause`, { revision: 1 })).json().enabled).toBe(false);
    expect((await s.send(`/${id}/retire`, { revision: 1 })).json().retired).toBe(true);
    for (const [path, body] of [["resume", { revision: 1, mode: "live", next: NEXT }], ["preview", { revision: 1 }], ["pause", { revision: 1 }]] as const) {
      expect((await s.send(`/${id}/${path}`, body)).statusCode).toBe(409);
    }
    expect((await s.get("/auto_404")).statusCode).toBe(404);
  });

  it("does not repeat internal errors in responses or logs", async () => {
    const s = setup();
    const warn = vi.spyOn(s.logger, "warn");
    const error = vi.spyOn(s.logger, "error");
    s.automations.list.mockImplementation(() => {
      throw Object.assign(new Error(`UNIQUE failed near ${RECIPIENT}`), { code: "SQLITE_CONSTRAINT" });
    });
    const res = await s.get("");
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain(RECIPIENT);
    expect(await s.invoke("list_automations", {}, "mcp")).toEqual({ ok: false, error: "Automation service failed." });
    expect(error).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(RECIPIENT);
  });
});

describe("automation tools for AI clients", () => {
  const { mode: _mode, ...proposal } = definition;

  it("offers MCP and OpenAPI clients reading and proposing, nothing else", async () => {
    const s = setup();
    const { client } = await mcpClient(s);
    const names = (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.includes("automation"));
    expect(names.sort()).toEqual(["get_automation", "list_automations", "propose_automation"]);
    const spec = (await s.app.inject({ method: "GET", url: "/openapi.json" })).json();
    const paths = Object.keys(spec.paths).filter((path) => path.includes("automation"));
    expect(paths.sort()).toEqual(names.map((name) => `/api/tools/${name}`));
    const schema = spec.paths["/api/tools/propose_automation"].post.requestBody.content["application/json"].schema;
    const kinds = schema.properties.trigger.anyOf.map((option: { properties: { kind: { const?: string; enum?: string[] } } }) =>
      option.properties.kind.const ?? option.properties.kind.enum?.[0]);
    expect(kinds.sort()).toEqual(["cron", "mail", "manual"]);
    expect(schema.properties.mode.enum).toEqual(["preview"]);
    // Without the service there are no tools
    expect(new ToolRegistry(withOperations({ ...s, automations: undefined })).listTools().some((tool) => tool.name.includes("automation"))).toBe(false);
  });

  it("reads without parameter values, account names, event keys or free text results", async () => {
    const s = setup();
    const { call } = await mcpClient(s);
    const { id } = s.automations.seed({
      trigger: { kind: "mail", account: ACCOUNT, filter: { field: "from", op: "is", value: "someone@private.example" } },
    });
    s.automations.seedRun(id, "failed", { result: `Sent to ${RECIPIENT}`, step: "393330001111" });
    s.automations.seedRun(id, "succeeded");
    const one = await call("get_automation", { automation_id: id });
    expect(JSON.parse(one.text)).toMatchObject({
      parameterNames: ["recipient", "limit"], trigger: { kind: "mail", account: "h***", filterFields: ["from"] },
      last: { status: "succeeded", result: "archived" }, history: [{ result: "hidden", step: "hidden" }, { step: "archive" }],
    });
    for (const text of [one.text, (await call("list_automations")).text]) {
      for (const secret of [RECIPIENT, "393330001111", "5000", ACCOUNT, "private@id", "private.example"]) expect(text).not.toContain(secret);
    }
    expect(await call("get_automation", { automation_id: "auto_404" })).toEqual({ isError: true, text: "Automation not found: auto_404" });
  });

  it.each(["mcp", "api", "brain"] as const)("lets %s propose only a disabled preview", async (source) => {
    const s = setup();
    s.automations.enablesOnSave = true;
    const result = await s.invoke("propose_automation", { ...proposal, enabled: true }, source);
    expect(result).toMatchObject({ ok: true, data: { status: "saved_disabled", automation: { enabled: false, mode: "preview" } } });
    expect(s.automations.create.mock.calls[0][0]).toEqual({ ...proposal, mode: "preview" });
    expect(s.automations.change.mock.calls.every(([, , state]) => state === "pause")).toBe(true);
    expect(s.automations.submit).not.toHaveBeenCalled();

    s.automations.create.mockClear();
    for (const args of [{ ...proposal, mode: "live" }, { ...proposal, parameters: { script: "x" } }]) {
      expect((await s.invoke("propose_automation", args, source)).ok).toBe(false);
    }
    expect(s.automations.create).not.toHaveBeenCalled();
  });

  it("has no tool that activates, runs, cancels or retries, also through REST", async () => {
    const s = setup();
    const { id } = s.automations.seed();
    for (const verb of ["resume", "activate", "run", "cancel", "retry", "reconcile", "update", "pause", "retire", "approve"]) {
      const res = await s.app.inject({ method: "POST", url: `/api/tools/${verb}_automation`, payload: { automation_id: id }, headers: owner });
      expect(res.statusCode).toBe(400);
    }
    s.automations.expectNoEffects();
  });
});

describe("decisions on what an automation proposes", () => {
  function propose(s: ReturnType<typeof setup>) {
    const execute = vi.fn(async () => ({ ok: true }));
    s.approvalService.registerHandler("send_whatsapp_message", execute);
    const input = { actionType: "send_whatsapp_message" as const, previewText: `The code is 4170, to ${RECIPIENT}` };
    const { groupId, actions } = s.approvalService.createActionBatch([
      { ...input, payload: { jid: RECIPIENT, text: "The code is 4170" }, requestedBy: "automation" },
    ]);
    const ordinary = s.approvalService.createPendingAction({ ...input, payload: { jid: RECIPIENT, text: "Hi" } });
    return { execute, groupId, proposed: actions[0], ordinary };
  }

  it("are not the model's, even when it says Edoardo agreed", async () => {
    const s = setup();
    const { execute, groupId, proposed, ordinary } = propose(s);
    for (const name of ["approve_pending_action", "reject_pending_action"]) {
      for (const args of [{ action_id: proposed.id }, { group_id: groupId }]) {
        expect(await s.invoke(name, args, "brain")).toMatchObject({ ok: false, error: expect.stringContaining("himself") });
      }
    }
    expect(execute).not.toHaveBeenCalled();
    expect(s.approvalService.getAction(proposed.id)!.status).toBe("pending");
    const listed = (await s.invoke("list_pending_actions", {}, "mcp")) as { data: Array<{ id: string }> };
    expect(JSON.stringify(listed.data.find((row) => row.id === proposed.id))).not.toMatch(/4170|whatsapp\.net/);
    expect((await s.invoke("approve_pending_action", { action_id: ordinary.id }, "brain")).ok).toBe(true);
  });

  it("need the owner's key, also on an API without one", async () => {
    const open = setup({});
    const { execute, groupId, proposed, ordinary } = propose(open);
    const post = (s: typeof open, url: string, headers = {}) => s.app.inject({ method: "POST", url, payload: { version: "x" }, headers });
    for (const url of [
      `/api/actions/${proposed.id}/approve`, `/api/actions/${proposed.id}/reject`, `/api/actions/groups/${groupId}/approve`,
      `/api/mobile/decisions/${proposed.id}/approve`, `/api/mobile/decisions/groups/${groupId}/approve`,
    ]) expect((await post(open, url)).statusCode).toBe(403);
    expect(execute).not.toHaveBeenCalled();
    expect((await post(open, `/api/actions/${ordinary.id}/approve`)).statusCode).toBe(200);

    const keyed = setup();
    const own = propose(keyed);
    expect((await post(keyed, `/api/actions/${own.proposed.id}/approve?api_key=${KEY}`)).statusCode).toBe(401);
    expect((await post(keyed, `/api/actions/${own.proposed.id}/approve`, owner)).statusCode).toBe(200);
    expect(own.execute).not.toHaveBeenCalled();
    expect(keyed.approvalService.getAction(own.proposed.id)?.status).toBe("pending");
  });
});
