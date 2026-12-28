import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, test, vi } from "vitest";
import { openProfile } from "../src/automations/browser/profile.js";
import { SiteSession } from "../src/automations/browser/session.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";
import { closers, describeLive, hits, root } from "./automation-browser-live.js";
import {
  exampleCatalog,
  prepareTestSiteHandler,
  SITE_ID,
  SITE_LOGIN,
  siteDoc,
  sitePdf,
  startSiteFixture,
  type SiteCatalog,
} from "./automation-site-fixture.js";

const { user, otherUser, password, code } = SITE_LOGIN;

async function signIn(session: SiteSession, name: string) {
  const page = session.portalPage;
  await page.getByLabel("Username").fill(name);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel("Code").fill(code);
  await page.getByRole("button", { name: "Verify" }).click();
  await page.waitForURL(session.origin + "/account");
}

async function setup() {
  const config = loadConfig({
    TORO_DB_PATH: join(root, "toro.db"), TORO_AUTOMATION_DIR: join(root, "private"),
    TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_BROWSER: "true", TORO_AUTOMATION_LEARNING: "true",
    TORO_NAVIGATION_AGENT: "local", WHATSAPP_ENABLED: "false",
    TORO_PRIVATE_URL: "https://toro.test", TORO_API_KEY: randomUUID(),
  });
  const database = createDatabase(config.resolvedDbPath);
  const app = Fastify();
  closers.push(() => vi.restoreAllMocks(), () => database.close(), () => app.close());
  const catalog: SiteCatalog = { documents: [] };
  mkdirSync(join(root, "private"), { recursive: true, mode: 0o700 });
  const memory = join(root, "private", "site-sessions.json");
  const fixture = await startSiteFixture(
    sitePdf(),
    (req) => {
      hits.push(`${req.method} ${req.url}`);
      return false;
    },
    catalog,
    memory,
  );
  closers.push(() => fixture.close());
  const launches = vi.spyOn(SiteSession.prototype, "start");
  const current = () => launches.mock.instances.at(-1) as unknown as SiteSession;
  const logger = createLogger("silent");
  const approvalService = new ApprovalService(database);
  const send = vi.fn();
  approvalService.registerHandler("send_whatsapp_message", send);
  const emailService = new EmailService(database, approvalService, logger);
  const testSite = prepareTestSiteHandler({
    database,
    archiveRoot: join(root, "private", "archive"),
    useLearning: true,
  });
  const runtime = await createAutomationRuntime({
    database, config, logger, approvalService, emailService, whatsAppReady: () => false,
  }, new JobTrackerService());
  testSite.bind(runtime, fixture.origin);
  closers.push(() => runtime.stop());
  runtime.register(app, { notifyApproval: vi.fn(async () => {}) });
  await app.ready();
  runtime.start();
  const { controls } = runtime;
  const broker = runtime.logins!;
  const post = async (payload: object) => {
    const response = await app.inject({
      method: "POST", url: "/api/browser-owner", payload,
      headers: { host: "toro.test", origin: "https://toro.test", authorization: "Bearer " + config.TORO_API_KEY,
        "x-forwarded-proto": "https", "x-forwarded-for": "10.0.0.2" },
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  const learn = async (account: string, name: string) => {
    catalog.documents = [siteDoc("DOC-2026-0042", "2026-11", account)];
    const draft = controls.create({
      name: "Documents " + name, handler: "site_doc", mode: "live", trigger: { kind: "manual" },
      parameters: { siteId: SITE_ID, account, recipient: "390000000001@s.whatsapp.net" },
    });
    const { id, revision } = controls.change(draft.id, draft.revision, "resume");
    const target = { automationId: id, revision };
    const { runId } = await post({ op: "start", ...target, mode: "learn", selection: "latest" });
    await vi.waitFor(() => {
      const { status, step, result } = controls.inspectRun(runId).run;
      expect({ status, step, result, requests: broker.list().map(request => request.runId) })
        .toMatchObject({ status: "waiting_for_login", requests: [runId] });
    }, 15_000);
    await signIn(current(), name);
    await vi.waitFor(() => expect(controls.inspectRun(runId).run.status).toBe("waiting_for_approval"), 15_000);
    const { candidates } = await post({ op: "list" });
    expect(candidates).toHaveLength(1);
    const input = { versionId: candidates[0].id };
    const { result } = await post({ op: "workflow", action: "approve", input });
    expect(result.activated).toBe(true);
    return target;
  };
  return { controls, broker, post, current, learn, catalog, fixture, approvalService, send, launches };
}

describeLive("M9 persistent profiles and owner handoff", () => {
  test("forgetting demo through the owner route preserves both workflows and the signed-in altro profile", async () => {
    const { learn, post, controls, broker, current, send } = await setup();
    const a = await learn("DEMO-001", user);
    const b = await learn("DEMO-002", otherUser);
    // Both browsers have exited. Prove A's cookie still works before asking to forget it.
    expect(await post({ op: "check", ...a })).toEqual({ status: "signed_in" });
    const before = await post({ op: "list" });
    expect(before.accounts).toMatchObject([{ ...a, verifiedAt: expect.any(Number) }, { ...b, verifiedAt: expect.any(Number) }]);
    expect(before.workflows).toMatchObject([
      { maskedAccount: "••••-001", active: { number: 1 } },
      { maskedAccount: "••••-002", active: { number: 1 } },
    ]);
    expect(await post({ op: "forget", ...a, confirmed: true })).toEqual({ forgotten: true });
    const after = await post({ op: "list" });
    expect(after.workflows).toEqual(before.workflows);
    expect(after.accounts).toMatchObject([{ ...a, verifiedAt: null }, { ...b, verifiedAt: before.accounts[1].verifiedAt }]);

    hits.length = 0;
    const replay = controls.submit(b.automationId, b.revision, false);
    await vi.waitFor(() => expect(controls.inspectRun(replay.id).run).toMatchObject({
      status: "succeeded", result: "duplicate_document", attempts: 1,
    }), 15_000);
    expect(hits).not.toContain("GET /login");
    expect(hits.filter(hit => hit.includes(".pdf"))).toHaveLength(1);
    const next = controls.submit(a.automationId, a.revision, false);
    await vi.waitFor(() => expect(broker.list()).toMatchObject([{ runId: next.id }]), 15_000);
    expect(await current().check()).toBe("login");
    await expect(openProfile(join(root, "private", "profiles"), SITE_ID, "DEMO-002")).rejects.toThrow("browser_busy");
    expect(send).not.toHaveBeenCalled();
  }, 60_000);

  test("a revoked server session with its cookie intact prompts once and resumes both queued runs once", async () => {
    const { learn, fixture, catalog, controls, broker, current, launches, approvalService, send } = await setup();
    const { automationId, revision } = await learn("DEMO-001", user);
    expect(current().portalPage.isClosed()).toBe(true);
    fixture.signOut();
    catalog.documents = exampleCatalog().documents;
    hits.length = 0;
    const prompts: string[] = [];
    broker.onChange(() => prompts.push(...broker.list().map(item => item.runId)));
    const submit = () => controls.submit(automationId, revision, false).id;
    const ids = [submit(), submit()];
    const inspect = (id: string) => controls.inspectRun(id);
    await vi.waitFor(() => {
      expect(ids.map(id => inspect(id).run.status)).toEqual(["waiting_for_login", "waiting_for_login"]);
      expect(prompts).toHaveLength(1);
    }, 15_000);
    const [owner] = prompts;
    expect(ids).toContain(owner);
    const deferred = ids.find(id => id !== owner)!;
    expect(broker.list()).toMatchObject([{ runId: owner }]);
    expect(inspect(deferred).run.step).toBe("waiting_for_browser");
    const cookies = await current().portalPage.context().cookies(fixture.origin);
    expect(cookies.some(cookie => cookie.name === "site_session" && cookie.expires > Date.now() / 1000)).toBe(true);
    expect(await current().check()).toBe("login");
    expect(hits.some(hit => hit.includes(".pdf"))).toBe(false);
    await signIn(current(), user);
    await vi.waitFor(() => {
      expect(inspect(owner).run.status).toBe("waiting_for_approval");
      expect(inspect(deferred).run).toMatchObject({ status: "succeeded", result: "duplicate_document" });
    }, 20_000);
    expect(inspect(owner).attempts.map(a => a.outcome)).toEqual(["waiting_for_login", "waiting_for_approval"]);
    expect(inspect(deferred).attempts.map(a => a.outcome)).toEqual(["waiting_for_login", "succeeded"]);
    expect(prompts).toEqual([owner]);
    expect(broker.list()).toEqual([]);
    expect(hits.filter(hit => hit.startsWith("POST"))).toEqual(["POST /login", "POST /mfa"]);
    expect(hits.filter(hit => hit.includes(".pdf"))).toHaveLength(2);
    expect(launches).toHaveBeenCalledTimes(3);
    expect(approvalService.listPendingActions()).toHaveLength(2);
    expect(send).not.toHaveBeenCalled();
  }, 60_000);
});
