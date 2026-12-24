import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createBrowserFactory, type SiteSession } from "../src/automations/browser/index.js";
import { approvedSiteDescriptor, approvedSiteProvider } from "../src/automations/browser/sites.js";
import type { Execution } from "../src/automations/contracts.js";
import { Learning } from "../src/automations/learning/index.js";
import { LoginBroker } from "../src/automations/login/index.js";
import { BrowserPilot } from "../src/automations/navigation/pilot.js";
import { SiteRegistry } from "../src/automations/shared/sites.js";
import { AutomationStore } from "../src/automations/store.js";
import { configureWorkflowBrowser, workflowSiteAccount } from "../src/automations/workflow/browser-runtime.js";
import { WorkflowEngine } from "../src/automations/workflow/engine.js";
import { WorkflowRecoveryStore } from "../src/automations/workflow/recovery.js";
import { extractWorkflowPayload, toAutomationDefinition } from "../src/automations/workflow/schema.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { closers, describeLive, hits, root, signIn } from "./automation-browser-live.js";
import { exampleCatalog, numberOf, siteDoc, sitePdf, startSiteFixture } from "./automation-site-fixture.js";

/** Only loopback traffic. Exercise the same static HTML adapter and network restrictions as a configured HTTPS site. */
describeLive("browser checklist on a sandboxed neutral portal", () => {
  test("uses MFA, follows a verified link, reads the page, learns a download and stops on a tie", async () => {
    const catalog = exampleCatalog();
    let expire = false;
    const portal = await startSiteFixture(sitePdf(), (req) => {
      hits.push(req.method + " " + req.url);
      if (expire && req.url === "/documents") {
        expire = false;
        portal.signOut();
      }
      return false;
    }, catalog, join(root, "sessions"));
    closers.push(portal.close);
    const db = createDatabase(":memory:");
    closers.push(() => db.close());
    const store = new AutomationStore(db);
    const config = loadConfig({
      TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_BROWSER: "true", TORO_AUTOMATION_LEARNING: "true",
      TORO_NAVIGATION_AGENT: "local", TORO_PRIVATE_URL: "https://private.example.org", TORO_API_KEY: "fixture",
      TORO_AUTOMATION_SITES: "[]", TORO_AUTOMATION_DIR: root,
    });
    const settings = {
      origin: portal.origin, siteId: "records", accounts: ["DEMO-001"], entryRoute: "home",
      routes: { home: "/account", documents: "/documents" }, loginPaths: ["/login", "/mfa"], assets: [],
      documents: { route: "documents", pathPrefix: "/documents/", numberPrefix: "DOC" },
      accountSelector: "[data-account]", filters: [],
    };
    const descriptor = approvedSiteDescriptor(settings);
    const sites = new SiteRegistry();
    sites.registerTestSite({ ...descriptor, checkAvailability: undefined });
    const learning = new Learning(db, root);
    learning.registerSite(approvedSiteProvider(settings, descriptor)!);
    const pilot = new BrowserPilot(config, db, store);
    const create = createBrowserFactory(join(root, "profiles"));
    let held: SiteSession | undefined;
    const factory: typeof create = async (site, signal) => held = await create(site, signal) as SiteSession;
    const broker = new LoginBroker(db, store, factory, ({ config }) => {
      const ref = workflowSiteAccount(config);
      return ref && sites.sessionConfig(ref.siteId, ref.account);
    }, pilot.callbacks());
    pilot.logins = broker;
    closers.push(() => broker.close());
    const services = configureWorkflowBrowser({ config, database: db, store, sites, factory, learning, pilot, supervision: () => undefined });
    const recovery = new WorkflowRecoveryStore(db.sqlite);
    const engine = new WorkflowEngine({ store, recovery, services: { ...services, filesRoot: join(root, "files") } });
    const definition = extractWorkflowPayload({
      name: "Portal archive", trigger: { kind: "manual" }, mode: "live", policy: { maxRetries: 0 },
      checklist: [
        { id: "open", action: "browser.open", siteId: "records", account: "DEMO-001" },
        { id: "follow", action: "browser.click", target: "Documents", expectedRoute: "documents" },
        { id: "read", action: "browser.extract", format: "table" },
        { id: "download", action: "browser.download", objective: "archive", output: "file" },
      ],
    });
    expect(engine.validate(definition).valid).toBe(true);
    const row = store.create(toAutomationDefinition(definition), null);
    store.setState(row.id, 1, "resume");
    const start = () => store.admit(row.id, 1, "manual:" + crypto.randomUUID()).id;
    const run = async (id: string) => {
      const claim = store.claim(store.due(5).find((d) => d.runId === id)!, 60_000)!;
      const ctx: Execution = {
        ...claim, guard: () => { if (!store.owns(claim)) throw new Error("claim lost"); },
        signal: AbortSignal.timeout(40_000), checkpoint: (step) => store.checkpoint(claim, step),
      };
      const outcome = await pilot.executeTask(ctx, () => engine.execute(ctx));
      store.finish(claim, outcome);
      return outcome;
    };
    const first = start();
    expect(await run(first), JSON.stringify(hits)).toMatchObject({ status: "waiting_for_login" });
    await vi.waitFor(() => expect(hits).toContain("GET /login"));
    const resume = async () => {
      await signIn(held!);
      if (store.run(first).status === "waiting_for_login") {
        await broker.openWeb({ id: "owner", deviceId: "desktop", live: () => true }, first, portal.origin);
      }
    };
    await resume();
    expire = true;
    expect(await run(first)).toMatchObject({ status: "waiting_for_login" });
    expect(recovery.getStep(first, "follow")?.status).toBe("waiting_for_login");
    expect(hits.filter((hit) => hit.includes(".pdf"))).toEqual([]);
    await resume();
    const before = await run(first);
    expect(before, JSON.stringify([hits, recovery.listSteps(first)])).toMatchObject({ status: "succeeded" });
    const output = (id: string) => recovery.hydrateOutputs(id).outputs.file as { fileRef: string };
    expect(numberOf(readFileSync(join(root, "files", output(first).fileRef)))).toBe("DOC-2026-0043");
    const [candidate] = learning.command("review", {}) as { id: string }[];
    expect(learning.command("approve", { versionId: candidate.id })).toMatchObject({ activated: true });
    catalog.documents.reverse();
    catalog.documents.push(siteDoc("DOC-2027-0001", "2027-01"));
    const next = start();
    expect(await run(next), JSON.stringify(recovery.listSteps(next))).toMatchObject({ status: "succeeded" });
    expect(numberOf(readFileSync(join(root, "files", output(next).fileRef)))).toBe("DOC-2027-0001");
    expect(pilot.budget.usage(next)).toBeNull();
    catalog.documents.push(siteDoc("DOC-2027-0002", "2027-01"));
    expect(await run(start())).toEqual({ status: "review", result: "ambiguity_review" });
    expect(hits.filter((hit) => hit.includes(".pdf"))).toHaveLength(2);
  });
});
