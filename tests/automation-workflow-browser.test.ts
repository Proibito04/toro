import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserError } from "../src/automations/browser/errors.js";
import type { SiteAutomation } from "../src/automations/browser/session.js";
import { approvedSiteDescriptor, approvedSiteProvider } from "../src/automations/browser/sites.js";
import type { BrowserFactory, Execution } from "../src/automations/contracts.js";
import { Learning } from "../src/automations/learning/index.js";
import { LoginBroker } from "../src/automations/login/index.js";
import { BrowserPilot } from "../src/automations/navigation/pilot.js";
import { SiteRegistry } from "../src/automations/shared/sites.js";
import { AutomationStore } from "../src/automations/store.js";
import { configureWorkflowBrowser, workflowSiteAccount } from "../src/automations/workflow/browser-runtime.js";
import { WorkflowEngine } from "../src/automations/workflow/engine.js";
import { WorkflowRecoveryStore } from "../src/automations/workflow/recovery.js";
import { extractWorkflowPayload, toAutomationDefinition } from "../src/automations/workflow/schema.js";
import type { WorkflowStep } from "../src/automations/workflow/types.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { exampleCatalog, numberOf, siteDoc, sitePdf, textPdf } from "./automation-site-fixture.js";

const approved = {
  siteId: "records", origin: "https://records.example.org", accounts: ["DEMO-001", "DEMO-002"],
  routes: { home: "/home", reports: "/reports" }, entryRoute: "home", loginPaths: ["/login", "/mfa"],
  documents: { route: "reports", pathPrefix: "/pdf/", numberPrefix: "DOC" }, filters: ["period"],
};
const open = { id: "open", action: "browser.open", inputs: { siteId: "{{parameters.portal}}", account: "{{parameters.member}}" } };
const go = { id: "go", action: "browser.navigate", route: "reports" };
const download = { id: "get", action: "browser.download", objective: "monthly", output: "document" };
const plan = (steps: WorkflowStep[] = [open, go, download], member = "DEMO-001") => extractWorkflowPayload({
  name: "Monthly report", mode: "live", handler: "workflow", version: 1, trigger: { kind: "manual" },
  parameters: { portal: "records", member }, checklist: steps, policy: { maxRetries: 0 },
});

let root: string;
let database: ToroDatabase;
let broker: LoginBroker | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "toro-workflow-browser-"));
  database = createDatabase(":memory:");
});
afterEach(async () => {
  await broker?.close();
  broker = undefined;
  database.close();
  rmSync(root, { force: true, recursive: true });
  vi.unstubAllGlobals();
});

function harness(overrides: Record<string, string> = {}) {
  const config = loadConfig({
    TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_BROWSER: "true", TORO_AUTOMATION_LEARNING: "true",
    TORO_AUTOMATION_DIR: root, TORO_NAVIGATION_AGENT: "local", TORO_PRIVATE_URL: "https://private.example.org",
    TORO_API_KEY: "local-fixture", TORO_AUTOMATION_SITES: JSON.stringify([approved]), ...overrides,
  });
  const sites = new SiteRegistry();
  const store = new AutomationStore(database);
  const learning = new Learning(database, root);
  const pilot = new BrowserPilot(config, database, store);
  const catalog = exampleCatalog();
  const calls: string[] = [];
  const state = {
    signIn: "signed_in" as "signed_in" | "login" | "mismatch",
    interrupt: false, loseResponse: false, unavailable: false, duplicate: false, label: "Download PDF", override: undefined as Buffer | undefined,
    onDocument: undefined as (() => void) | undefined,
    field: { tagName: "INPUT", name: "period", type: "search", autocomplete: "off" }, matches: 1,
  };
  const observer = {
    event: vi.fn(), lifecycle: vi.fn(), boundary: vi.fn(async () => {}), epoch: () => 0,
  };
  pilot.observer = observer;
  const probe = vi.fn(async () => new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", probe);
  const factory: BrowserFactory = vi.fn(async (site) => {
    let path = "/home";
    let selected = -1;
    let value = "";
    const check = async () => state.signIn;
    const page = {
      url: () => site.origin + path,
      waitForLoadState: async () => {},
      getByRole: () => ({
        count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
        locator: () => ({ count: async () => 0 }), innerText: async () => path,
      }),
      getByLabel: () => ({
        count: async () => state.matches, isVisible: async () => true, isEnabled: async () => true,
        evaluate: (inspect: (field: typeof state.field) => unknown) => inspect(state.field),
        fill: async (text: string) => { calls.push("filled"); value = text; },
        inputValue: async () => value,
      }),
      getByRef: (ref: string) => ({
        evaluate: async () => ({ identifier: null, form: null, field: null }),
        click: async () => { selected = Number(ref.slice(1)); },
      }),
      locator: () => ({ allTextContents: async () => [site.account] }),
      ariaSnapshotJSON: async () => ({
        role: "main",
        children: catalog.documents.map((item, index) => {
          const link = { role: "link", name: state.label, ref: "d" + index, url: "/pdf/" + index + ".pdf" };
          return { role: "row", children: [item.number, item.period, link, ...(state.duplicate ? [link] : [])] };
        }),
      }),
    } as unknown as Page;
    const auto: SiteAutomation = {
      origin: site.origin, page, check, assertHealthy: () => {},
      goto: async (route) => {
        if (state.interrupt) {
          state.interrupt = false;
          state.signIn = "login";
          throw new BrowserError("login_required");
        }
        path = site.routes![route];
        calls.push(route);
      },
      act: async (work) => { await work(); },
      document: async (work, _timeout, requested) => {
        await work();
        requested();
        const doc = catalog.documents[selected];
        calls.push(doc.number);
        state.onDocument?.();
        if (state.unavailable) throw new BrowserError("portal_unavailable");
        if (state.loseResponse) throw new Error("Untrusted raw failure /private/documents");
        return state.override ?? doc.pdf;
      },
    };
    return {
      origin: site.origin, check,
      automate: async <T>(_signal: AbortSignal, work: (a: SiteAutomation) => Promise<T>) => work(auto),
      view: async () => async () => {}, input: async () => {}, close: async () => { calls.push("closed"); },
    };
  });
  broker = new LoginBroker(database, store, factory, ({ config }) => {
    const ref = workflowSiteAccount(config);
    return ref && sites.sessionConfig(ref.siteId, ref.account);
  }, pilot.callbacks());
  pilot.logins = broker;
  const services = {
    filesRoot: join(root, "files"),
    ...configureWorkflowBrowser({ config, database, store, sites, factory, pilot, learning, supervision: () => undefined }),
  };
  const recovery = new WorkflowRecoveryStore(database.sqlite);
  const engine = new WorkflowEngine({ services, recovery, store, retryDelayMs: 1 });
  function publish(def = plan()) {
    const row = store.create(toAutomationDefinition(def), null);
    return store.setState(row.id, row.revision, "resume");
  }
  async function run(id: string) {
    const claim = store.claim(store.due(50).find((d) => d.runId === id)!, 60_000)!;
    const ctx: Execution = {
      ...claim, signal: new AbortController().signal,
      guard: () => { if (!store.owns(claim)) throw new Error("lost"); },
      checkpoint: (step) => store.checkpoint(claim, step),
    };
    const outcome = await pilot.executeTask(ctx, () => engine.execute(ctx));
    store.finish(claim, outcome);
    return outcome;
  }
  const admit = (id: string) => store.admit(id, 1, "manual:" + crypto.randomUUID()).id;
  return { engine, recovery, sites, factory, config, probe, catalog, calls, state, observer, learning, pilot, publish, run, admit, store };
}

describe("approved site configuration", () => {
  it.each([
    { origin: "http://records.example.org" }, { origin: "https://127.0.0.1" }, { origin: "https://localhost" },
    { origin: "https://user:pass@records.example.org" }, { origin: "https://records.example.org/account" },
    { routes: { home: "//other.example.org", reports: "/reports" } }, { entryRoute: "other" },
    { loginPaths: ["/../login"] }, { loginPaths: ["/reports"] }, { assets: ["/%2e%2e/private"] },
    { accounts: ["../elsewhere"] }, { accountSelector: "input[type=password]" }, { filters: ["otp"] },
    { documents: { ...approved.documents, pathPrefix: "/a/.*" } }, { password: "example" },
  ])("rejects unsafe settings %j", (change) => {
    expect(() => loadConfig({ TORO_AUTOMATION_SITES: JSON.stringify([{ ...approved, ...change }]) })).toThrow("Invalid approved browser sites");
  });

  it.each([{ TORO_API_KEY: "" }, { TORO_PRIVATE_URL: "http://private.example.org" },
    { TORO_PRIVATE_URL: "https://private.example.org/path" }, { TORO_AUTOMATION_BROWSER: "false" }])(
    "disables browser execution without private access %j", (env) => {
      const h = harness(env);
      expect(h.engine.services.browserEnabled).toBe(false);
      expect(h.engine.services.browserFactory).toBeUndefined();
      expect(h.engine.validate(plan()).valid).toBe(false);
      expect(h.factory).not.toHaveBeenCalled();
    },
  );

  it("verifies the one visible account and a bounded PDF, rejecting mismatches and duplicate labels", async () => {
    const h = harness();
    const settings = h.config.TORO_AUTOMATION_SITES[0];
    const site = approvedSiteDescriptor(settings);
    const page = (path: string, shown: string, count = 1) => ({
      url: () => approved.origin + path,
      locator: () => ({ count: async () => count, isVisible: async () => true, innerText: async () => shown }),
    }) as unknown as Page;
    const check = (p: Page) => site.verifySession!({} as never, p, "DEMO-001");
    expect(await check(page("/home", "DEMO-001"))).toBe("signed_in");
    expect(await check(page("/mfa", "DEMO-001"))).toBe("login");
    expect(await check(page("/home", "DEMO-002"))).toBe("mismatch");
    expect(await check(page("/home", "DEMO-001", 2))).toBe("mismatch");
    expect(await check(page("/unknown", "DEMO-001"))).toBe("mismatch");
    const parse = approvedSiteProvider(settings, site)!.parseDocument!;
    const signal = new AbortController().signal;
    expect(await parse(sitePdf(), signal)).toEqual({ provider: "records", account: "DEMO-001", number: "DOC-2026-0042", period: "2026-11" });
    await expect(parse(textPdf(["Account: A", "Account: B", "Number: N", "Period: 2026-01"]), signal)).rejects.toThrow("invalid_document");
    await expect(parse(Buffer.from("%PDF-truncated"), signal)).rejects.toThrow("invalid_document");
  });

  it("checks only the approved entry without redirects and refuses an unavailable portal", async () => {
    const h = harness();
    h.probe.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/login" } }));
    expect(await h.sites.checkAvailability("records")).toMatchObject({ available: true });
    expect(h.probe).toHaveBeenLastCalledWith(approved.origin + "/home", expect.objectContaining({ method: "HEAD", redirect: "manual" }));
    h.probe.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://elsewhere.example.org/login" } }));
    expect(await h.sites.checkAvailability("records")).toEqual({ available: false, reason: "site_unavailable" });
    expect(h.factory).not.toHaveBeenCalled();
  });
});

describe("workflow browser sessions and document procedures", () => {
  it("resolves one fixed site/account from the revision and rejects unsafe actions before opening", async () => {
    const h = harness();
    const row = h.publish();
    expect(workflowSiteAccount(row)).toEqual({ siteId: "records", account: "DEMO-001" });
    expect(workflowSiteAccount({ ...row, handler: "heartbeat" })).toBeNull();
    for (const steps of [
      [go], [open, { ...open, id: "two" }], [{ ...open, when: { field: "parameters.member", op: "exists" } }],
      [{ ...open, account: "{{trigger.account}}" }], [{ ...open, account: "UNKNOWN" }], [{ ...open, verifySignedIn: false }],
      [open, { ...go, account: "DEMO-002" }], [open, { ...go, route: "constructor" }],
      [open, { ...go, query: { next: "https://other.example" } }], [open, { ...go, route: "//other.example" }],
      [open, { id: "click", action: "browser.click", selector: "button:first-child" }],
      [open, { id: "click", action: "browser.click", target: "Search", submit: true, expectedRoute: "reports" }],
      [open, { id: "fill", action: "browser.fill", label: "Password", value: "private" }],
      [open, { id: "fill", action: "browser.fill", label: "Search", value: "{{trigger.subject}}" }],
      [open, { ...download, selection: "requested" }], [open, { ...download, filename: "../../outside.pdf" }],
      [open, download, { ...download, id: "second" }],
    ]) expect(h.engine.validate(plan(steps)).valid, JSON.stringify(steps)).toBe(false);
    const simulated = await h.engine.simulate(plan());
    expect(simulated.valid).toBe(true);
    expect(simulated.review).toMatchObject({ sites: ["records"], accounts: ["DEMO-001"] });
    expect(h.factory).not.toHaveBeenCalled();
    expect(h.probe).not.toHaveBeenCalled();
  });

  it("keeps the owner's session across login and a later challenge without replaying completed steps", async () => {
    const h = harness();
    const row = h.publish();
    h.state.signIn = "login";
    const id = h.admit(row.id);
    expect(await h.run(id)).toMatchObject({ status: "waiting_for_login" });
    expect(broker!.list()).toMatchObject([{ runId: id, provider: "records", maskedAccount: "••••-001" }]);
    const resume = async () => {
      h.state.signIn = "signed_in";
      expect(await broker!.openWeb({ id: "web", deviceId: "device", live: () => true }, id, approved.origin)).toEqual({ resumed: true });
    };
    await resume();
    h.state.interrupt = true;
    expect(await h.run(id)).toMatchObject({ status: "waiting_for_login" });
    expect(h.recovery.getStep(id, "go")?.status).toBe("waiting_for_login");
    await resume();
    expect(await h.run(id)).toMatchObject({ status: "succeeded" });
    expect(h.factory).toHaveBeenCalledOnce();
    expect(h.calls).toEqual(["reports", "reports", "DOC-2026-0043", "closed"]);
    expect(h.observer.lifecycle.mock.calls.map((call) => call[2])).toEqual([
      "open", "login", "verified", "working", "login", "verified", "working", "closed",
    ]);
    expect(h.observer.boundary).toHaveBeenCalled();
    expect(broker!.list()).toEqual([]);
  });

  it("fills only a unique registered text field and refuses a changed or sensitive input", async () => {
    const h = harness();
    const row = h.publish(plan([open, { id: "filter", action: "browser.fill", label: "Period", value: "2027-01" }]));
    expect(await h.run(h.admit(row.id))).toMatchObject({ status: "succeeded" });
    h.state.matches = 2;
    expect(await h.run(h.admit(row.id))).toEqual({ status: "review", result: "ambiguity_review" });
    h.state.matches = 1;
    const original = h.state.field;
    for (const change of [{ type: "password" }, { name: "other" }, { autocomplete: "one-time-code" }]) {
      h.state.field = { ...original, ...change };
      expect(await h.run(h.admit(row.id))).toMatchObject({ status: "review" });
    }
    expect(h.calls.filter((call) => call === "filled")).toHaveLength(1);
  });

  it("reopens a verified route after another step pauses, without rerunning browser.open", async () => {
    const h = harness();
    const row = h.publish(plan([open, go,
      { id: "ask", action: "control.ask_owner", question: "Read this page?", options: ["yes", "no"] },
      { id: "extract", action: "browser.extract", output: "contents" },
    ]));
    const id = h.admit(row.id);
    expect(await h.run(id)).toMatchObject({ status: "review" });
    expect(h.calls).toEqual(["reports", "closed"]);
    h.engine.submitOwnerInput(h.recovery.getPendingInput(id)!.id, "yes");
    expect(await h.run(id)).toMatchObject({ status: "succeeded" });
    expect(h.factory).toHaveBeenCalledTimes(2);
    expect(h.recovery.hydrateOutputs(id).outputs.contents).toBe("/reports");
    expect(h.calls).toEqual(["reports", "closed", "reports", "closed"]);
    expect(h.observer.event.mock.calls.filter((call) => call[1] === "browser_open" && call[2] === "attempted")).toHaveLength(1);
  });

  it("learns, verifies, saves and replays after reordering, then asks before pressing an ambiguous item", async () => {
    const h = harness();
    const row = h.publish();
    const first = h.admit(row.id);
    expect(await h.run(first)).toMatchObject({ status: "succeeded" });
    const output = h.recovery.hydrateOutputs(first).outputs.document as { fileRef: string };
    const file = join(root, "files", output.fileRef);
    expect(numberOf(readFileSync(file))).toBe("DOC-2026-0043");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(output).not.toHaveProperty("contentBase64");
    expect(h.recovery.getStep(first, "get")?.aiUsed).toBe(true);
    const [candidate] = h.learning.command("review", {}) as { id: string; workflowId: string }[];
    expect(h.learning.command("approve", { versionId: candidate.id })).toMatchObject({ activated: true });
    h.catalog.documents.reverse();
    h.catalog.documents.unshift(siteDoc("DOC-2027-0001", "2027-01"));
    const next = h.admit(row.id);
    expect(await h.run(next)).toMatchObject({ status: "succeeded" });
    expect(h.recovery.getStep(next, "get")?.aiUsed).toBe(false);
    expect(h.pilot.budget.usage(next)).toBeNull();
    expect(h.calls.filter((item) => item.startsWith("DOC-"))).toEqual(["DOC-2026-0043", "DOC-2027-0001"]);
    h.catalog.documents.push(siteDoc("DOC-2027-0002", "2027-01"));
    const tie = h.admit(row.id);
    expect(await h.run(tie)).toEqual({ status: "review", result: "ambiguity_review" });
    const question = h.recovery.getPendingInput(tie)!;
    expect(question).toMatchObject({ kind: "ambiguity", stepId: "get", options: ["DOC-2027-0001 (2027-01)", "DOC-2027-0002 (2027-01)"] });
    expect(h.calls.filter((item) => item.startsWith("DOC-"))).toHaveLength(2);
    h.engine.submitOwnerInput(question.id, question.options![1]);
    h.catalog.documents.reverse();
    expect(await h.run(tie)).toMatchObject({ status: "succeeded" });
    expect(h.calls.filter((item) => item.startsWith("DOC-"))).toEqual(["DOC-2026-0043", "DOC-2027-0001", "DOC-2027-0002"]);
    h.catalog.documents.reverse();
    h.catalog.documents.pop();
    h.state.duplicate = true;
    const duplicate = h.admit(row.id);
    expect(await h.run(duplicate)).toEqual({ status: "review", result: "ambiguity_review" });
    expect(h.calls.filter((item) => item.startsWith("DOC-"))).toHaveLength(3);
    h.learning.command("rollback", { workflowId: candidate.workflowId, versionId: candidate.id, unsafe: true });
    expect(h.learning.command("list", {})).toMatchObject([{ active: null }]);
  });

  it("stops again if the chosen item is no longer among the latest documents", async () => {
    const h = harness();
    const row = h.publish();
    h.catalog.documents.push(siteDoc("DOC-2026-0044", "2026-12"));
    const id = h.admit(row.id);
    expect(await h.run(id)).toMatchObject({ status: "review" });
    const question = h.recovery.getPendingInput(id)!;
    h.engine.submitOwnerInput(question.id, question.options![1]);
    h.catalog.documents.push(siteDoc("DOC-2027-0001", "2027-01"));
    expect(await h.run(id)).toEqual({ status: "review", result: "ambiguity_review" });
    expect(h.calls.filter((item) => item.startsWith("DOC-"))).toEqual([]);
  });

  it("keeps requested, latest and different objectives separate, and never saves an incorrect PDF", async () => {
    const h = harness();
    const requested = h.publish(plan([open, { ...download, selection: "requested", number: "DOC-2026-0042", period: "2026-11" }]));
    expect(await h.run(h.admit(requested.id))).toMatchObject({ status: "succeeded" });
    expect(h.calls).toContain("DOC-2026-0042");
    const other = h.publish(plan([open, { ...download, objective: "other" }]));
    h.learning.command("learn", { automationId: other.id });
    h.state.override = sitePdf({ account: "DEMO-002" });
    const wrong = h.admit(other.id);
    expect(await h.run(wrong)).toMatchObject({ status: "review" });
    expect(h.recovery.getStep(wrong, "get")?.outputRef).toBeNull();
    expect(h.learning.command("list", {})).toMatchObject([
      { task: "monthly:requested", candidates: 1 }, { task: "other:latest", candidates: 0 },
    ]);
  });

  it("keeps a learning request made while another automation answers its own", async () => {
    const h = harness();
    const [first, second] = [h.publish(), h.publish()];
    const pending = () => database.sqlite.prepare("SELECT pending, pending_automation AS automation FROM automation_workflows").all();
    h.learning.command("learn", { automationId: first.id });
    h.state.onDocument = () => {
      h.state.onDocument = undefined;
      h.learning.command("learn", { automationId: second.id });
    };
    expect(await h.run(h.admit(first.id))).toMatchObject({ status: "succeeded" });
    expect(pending()).toEqual([{ pending: "learn", automation: second.id }]);
    expect(await h.run(h.admit(second.id))).toMatchObject({ status: "succeeded" });
    expect(pending()).toEqual([{ pending: null, automation: null }]);
  });

  it("uses a closed AI schema and rejects malformed, missing, unexpected or unsafe extraction keys", async () => {
    const h = harness();
    let response = '{"path":"/home"}';
    const requests = vi.fn();
    h.engine.services.aiProvider = {
      name: "fixture",
      healthCheck: async () => ({ ok: true, details: "offline" }),
      async completeStructured<T>(request: import("../src/providers/ai-provider.js").StructuredCompletionParams) {
        requests(request);
        return { extractedJson: response } as T;
      },
    };
    const row = h.publish(plan([open, {
      id: "read", action: "browser.extract", instruction: "Read the path", fields: ["path"], output: "contents",
    }, download]));
    const id = h.admit(row.id);
    expect(await h.run(id)).toMatchObject({ status: "succeeded" });
    expect(h.recovery.hydrateOutputs(id).outputs.contents).toEqual({ path: "/home" });
    expect(requests).toHaveBeenCalledWith(expect.objectContaining({
      schemaName: "workflow_browser_extract", untrusted: true,
      userPrompt: expect.stringMatching(/<<<UNTRUSTED_DATA_[0-9a-f]+>>>\n\/home\n<<<END_UNTRUSTED_DATA_/),
      jsonSchema: {
        type: "object", properties: { extractedJson: { type: "string" } }, required: ["extractedJson"], additionalProperties: false,
      },
    }));
    for (response of ["not JSON", "[]", "{}", '{"path":null}', '{"path":"x","extra":1}', '{"path":{"__proto__":{}}}']) {
      const bad = h.admit(row.id);
      expect(await h.run(bad)).toEqual({ status: "review", result: "ambiguity_review" });
      expect(h.recovery.getPendingInput(bad)?.stepId).toBe("read");
    }
    expect(h.calls.filter((item) => item.startsWith("DOC-"))).toHaveLength(1);
  });

  it.each(["loseResponse", "unavailable"] as const)("never resends an uncertain download after %s", async (failure) => {
    const h = harness();
    const row = h.publish();
    h.state[failure] = true;
    const id = h.admit(row.id);
    expect(await h.run(id)).toMatchObject({ status: "uncertain" });
    expect(h.calls.filter((item) => item.startsWith("DOC-"))).toHaveLength(1);
    expect(() => h.store.retry(id)).toThrow();
    expect(JSON.stringify(h.recovery.listSteps(id))).not.toContain("/private/documents");
  });
});
