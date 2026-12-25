import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toAutomationDefinition, workflowDefinitionSchema } from "../src/automations/workflow/schema.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { NavigationBudget } from "../src/automations/navigation/budget.js";
import { Teaching } from "../src/automations/navigation/teaching.js";
import { registerNavigation } from "../src/automations/navigation/owner.js";
import { SiteRegistry } from "../src/automations/shared/sites.js";
import { AutomationStore } from "../src/automations/store.js";
import { AutomationControls } from "../src/automations/controls.js";
import { installedRegistry } from "../src/automations/handlers.js";
import type { BrowserSession, Execution } from "../src/automations/contracts.js";
import { loadConfig } from "../src/config/env.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { SITE_ID, siteDescriptor } from "./automation-site-fixture.js";
import { withOperations } from "./operations-fixture.js";

function createPortalWorkflow() {
  const definition = workflowDefinitionSchema.parse({
    name: "Test document sync",
    mode: "live",
    trigger: { kind: "manual" },
    checklist: [{ id: "open", action: "browser.open", account: "DEMO-001", siteId: SITE_ID }],
  });
  const draft = store.create(toAutomationDefinition(definition), null);
  const controls = new AutomationControls(store, installedRegistry());
  controls.change(draft.id, 1, "resume");
  return { draft, controls };
}

const key = randomUUID();
const headers = {
  authorization: "Bearer " + key,
  host: "toro.test",
  "x-forwarded-proto": "https",
  "x-forwarded-for": "10.0.0.2",
};
let database: ToroDatabase, root: string, store: AutomationStore;
const app = () => Fastify();
let http: ReturnType<typeof app>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "toro-owner-"));
  database = createDatabase(join(root, "temp.db"));
  store = new AutomationStore(database);
  http = app();
});
afterEach(async () => {
  await http.close();
  database.close();
  rmSync(root, { recursive: true, force: true });
});

it("requires private owner authority and confirmation to forget the selected account", async () => {
  const { draft, controls } = createPortalWorkflow();
  const run = controls.submit(draft.id, 1, false);
  const close = vi.fn(),
    stopAccount = vi.fn();
  const factory = vi.fn(async () => ({ check: async () => "signed_in", close }) as unknown as BrowserSession);
  const command = vi.fn();
  const sites = new SiteRegistry();
  sites.registerTestSite(siteDescriptor("http://127.0.0.1:4000", SITE_ID));
  registerNavigation(
    http,
    {
      controls,
      database,
      root,
      sites,
      factory,
      stopAccount,
      teaching: new Teaching(),
      learning: { command },
      budget: new NavigationBudget(database.sqlite),
    },
    key,
    "https://toro.test",
  );
  const post = (payload: object, extra = {}) =>
    http.inject({ method: "POST", url: "/api/browser-owner", headers: { ...headers, ...extra }, payload });
  const args = { automationId: draft.id, revision: 1 };
  const page = await http.inject({ url: "/procedure", headers });
  expect(page.statusCode).toBe(404); // Only the unified dashboard serves HTML.
  expect((await post({ op: "list" }, { authorization: "", cookie: "__Host-toro_accessi=paired" })).statusCode).toBe(
    401,
  );
  expect((await post({ op: "list" }, { origin: "https://evil.test" })).statusCode).toBe(403);
  expect((await post({ op: "check", ...args })).json()).toEqual({ status: "signed_in" });
  expect(close).toHaveBeenCalledOnce();
  const list = (await post({ op: "list" })).json();
  expect(list.accounts[0].verifiedAt).toBeGreaterThan(0);
  expect(JSON.stringify(list)).not.toContain("DEMO-001");
  expect((await post({ op: "forget", ...args })).statusCode).toBe(400);
  expect((await post({ op: "forget", ...args, revision: 2, confirmed: true })).statusCode).toBe(409);
  expect(stopAccount).not.toHaveBeenCalled();
  expect((await post({ op: "forget", ...args, confirmed: true })).json()).toEqual({ forgotten: true });
  expect(stopAccount).toHaveBeenCalledWith(SITE_ID, "DEMO-001");
  expect(store.run(run.id).status).toBe("cancelled");
  expect(command.mock.calls.map((args) => args[0])).toEqual(["list", "review"]);
});

it.each(["return", "discard"] as const)("ends the manual grant on %s and invalidates the demo", async (action) => {
  const teaching = new Teaching();
  const ctx = { run: { id: "run" }, signal: new AbortController().signal, guard: vi.fn() } as unknown as Execution;
  const session = { check: async () => "signed_in" } as unknown as BrowserSession;
  const request = {
    mode: "discovery" as const,
    act: vi.fn(),
    done: () => false,
    endTeaching: vi.fn(),
    snapshot: async () => ({ state: "documents", controls: [] }),
  };
  const wait = teaching.offer(ctx, session, request).catch((e) => e.message);
  await vi.waitFor(() => expect(teaching.view("run")?.phase).toBe("ready"));
  const revision = teaching.view("run")!.revision;
  await teaching.control("run", { revision, action });
  expect(await wait).toBe(action === "return" ? "return" : "blocked");
  expect(request.endTeaching).toHaveBeenCalledWith(action);
  expect(request.act).not.toHaveBeenCalled();
  expect(teaching.view("run")).toBeNull();
  await expect(teaching.control("run", { revision, action: "start" })).rejects.toThrow();
});

it("records semantic choices only after start and freezes before confirmation", async () => {
  const teaching = new Teaching();
  const ctx = { run: { id: "run" }, signal: new AbortController().signal, guard: vi.fn() } as unknown as Execution;
  const session = { check: async () => "signed_in" } as unknown as BrowserSession;
  const act = vi.fn(async () => ({ verified: true }));
  const request = {
    mode: "discovery" as const,
    act,
    done: () => act.mock.calls.length === 1,
    snapshot: async () => ({
      state: "documents",
      controls: [{ ref: "one", role: "button", name: "Scarica documento", action: "download" }],
    }),
  };
  const wait = teaching.offer(ctx, session, request);
  await vi.waitFor(() => expect(teaching.view("run")?.phase).toBe("ready"));
  const control = (action: string, ref?: string) =>
    teaching.control("run", { revision: teaching.view("run")!.revision, action, ref });
  const stale = teaching.view("run")!.revision;
  await control("start");
  await expect(teaching.control("run", { revision: stale, action: "discard" })).rejects.toThrow();
  await control("select", teaching.view("run")!.choices[0].ref);
  await control("pause");
  await control("stop");
  expect(act).not.toHaveBeenCalled();
  await control("confirm");
  expect(await wait).toBe("confirmed");
  expect(act).toHaveBeenCalledOnce();
  expect(teaching.view("run")).toBeNull();
});

it("offers workflow tools without exposing raw browser operations through the general MCP registry", async () => {
  const command = vi.fn();
  const logger = createLogger("silent");
  const conversationService = new ConversationService(database);
  const approvalService = new ApprovalService(database);
  const registry = new ToolRegistry(withOperations({
    learning: { command },
    conversationService,
    approvalService,
    memoryService: new MemoryService(database),
    emailService: new EmailService(database, approvalService, logger),
    codexService: new CodexService(database, conversationService, loadConfig({ TORO_DB_PATH: ":memory:" }), logger),
  }));
  const names = registry.listTools().map(tool => tool.name);
  const ctx = { source: "mcp" as const, createdPendingActions: [], spawnedCodexTasks: [] };
  for (const name of ["browser_download", "browser_approve", "browser_click", "browser_snapshot", "browser_navigate"]) {
    expect(names).not.toContain(name);
    expect(await registry.invoke(name, {}, ctx)).toMatchObject({ ok: false, error: expect.stringContaining("Unknown tool") });
  }
  expect(command).not.toHaveBeenCalled();
  expect(names).toEqual(expect.arrayContaining(["browser_workflows", "propose_browser_workflow"]));
  const proposal = { workflowId: "fixture", definition: {} };
  expect((await registry.invoke("browser_workflows", { action: "list" }, ctx)).ok).toBe(true);
  expect((await registry.invoke("propose_browser_workflow", proposal, ctx)).ok).toBe(true);
  expect(command.mock.calls).toEqual([["list", {}], ["propose", proposal]]);
});

it("applies workflow-specific ceilings on first use and preserves usage after a config change", async () => {
  const { draft, controls } = createPortalWorkflow();
  const { id } = controls.submit(draft.id, 1, false);
  const load = (models: number) =>
    loadConfig({ TORO_NAVIGATION_LIMITS: JSON.stringify({ workflow: { repair: { models } } }) });
  const first = new NavigationBudget(database.sqlite, Date.now, undefined, load(1).TORO_NAVIGATION_LIMITS);
  await first.charge(id, "repair", "model", async () => true);
  const reopened = new NavigationBudget(database.sqlite, Date.now, undefined, load(20).TORO_NAVIGATION_LIMITS);
  await expect(reopened.charge(id, "discovery", "model", async () => true)).rejects.toThrow("models");
  expect(reopened.usage(id)).toMatchObject({ limits: { models: 1 }, mode: "repair", models: 1, stop: "models" });
  expect(() => load(-1)).toThrow();
});

it("uses the reviewed filter name in a demonstration, and never saves private element handles", async () => {
  const teaching = new Teaching();
  const ctx = { run: { id: "run" }, signal: new AbortController().signal, guard: vi.fn() } as unknown as Execution;
  const session = { check: async () => "signed_in" } as unknown as BrowserSession;
  const act = vi.fn(async () => ({ verified: true }));
  const request = {
    mode: "discovery" as const,
    act,
    done: () => act.mock.calls.length === 2,
    snapshot: async () => ({
      state: "history",
      controls: act.mock.calls.length
        ? [{ ref: "internal2", role: "button", name: "Download PDF", action: "download" }]
        : [{ ref: "internal1", role: "combobox", name: "Periodo", action: "select", input: "billingPeriod" as const }],
    }),
  };
  const wait = teaching.offer(ctx, session, request);
  await vi.waitFor(() => expect(teaching.view("run")?.phase).toBe("ready"));
  const control = (action: string, ref?: string) =>
    teaching.control("run", { revision: teaching.view("run")!.revision, action, ref });
  const first = await control("start");
  const next = await control("select", first!.choices[0].ref);
  expect(next!.steps).toEqual(["Periodo"]);
  expect(JSON.stringify(next)).not.toContain("internal");
  expect(act).toHaveBeenCalledWith("select", "internal1", "billingPeriod");
  await control("select", next!.choices[0].ref);
  await control("stop");
  await control("confirm");
  expect(await wait).toBe("confirmed");
});
