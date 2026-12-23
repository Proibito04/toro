import { randomUUID } from "node:crypto";
import { join } from "node:path";
import Fastify from "fastify";
import { chromium } from "playwright";
import { expect, test, vi } from "vitest";
import { startDisplay } from "../src/automations/browser/display.js";
import * as browser from "../src/automations/browser/index.js";
import { openProfile } from "../src/automations/browser/profile.js";
import { chromiumEnvironment } from "../src/automations/browser/sandbox.js";
import { PortalSession } from "../src/automations/browser/session.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";
import { bill } from "./automation-billing-fixture.js";
import { closers, describeLive, hits, root } from "./automation-browser-live.js";

const { user, otherUser, password, code } = browser.FIXTURE_LOGIN;

/**
 * The installed bill adapter only admits DEMO-001. For the isolation test alone, give the
 * second fixture user a real Chromium profile and check its identity against the same portal.
 * This exercises the shared lock, owner reset, broker and learning without changing admission.
 */
class OtherAccountSession extends PortalSession {
  override async check(): ReturnType<PortalSession["check"]> {
    const response = await this.portalPage.context().request.get(this.origin + "/session", { maxRedirects: 0 });
    try {
      if (response.status() === 401) return "login";
      if (!response.ok()) throw new browser.BrowserError("portal_unavailable");
      return new URL(this.portalPage.url()).origin === this.origin && (await response.json()).account === "DEMO-002"
        ? "signed_in" : "mismatch";
    } finally {
      await response.dispose();
    }
  }
}

async function openOther(profiles: string, origin: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Expected the loopback fixture");
  const profile = await openProfile(profiles, "fixture", "DEMO-002");
  const cleanup = [profile.release];
  const dispose = async () => {
    for (const close of cleanup.splice(0).reverse()) await close().catch(() => {});
  };
  try {
    const display = await startDisplay(profile.runtime);
    cleanup.push(display.stop);
    const { host } = new URL(origin);
    const context = await chromium.launchPersistentContext(profile.data, {
      chromiumSandbox: true, headless: false, env: chromiumEnvironment(display.env),
      acceptDownloads: false, serviceWorkers: "block", permissions: [],
      args: [`--host-resolver-rules=MAP ${host} ${host}, MAP * ~NOTFOUND`],
    });
    cleanup.push(() => context.close());
    const session = new OtherAccountSession(origin, context, undefined, dispose);
    await session.start();
    signal.throwIfAborted();
    return session;
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function signIn(session: PortalSession, name: string) {
  const page = session.portalPage;
  await page.getByLabel("Utente").fill(name);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Accedi" }).click();
  await page.getByLabel("Codice").fill(code);
  await page.getByRole("button", { name: "Conferma" }).click();
  await page.waitForURL(session.origin + "/account");
}

async function setup() {
  const config = loadConfig({
    TORO_DB_PATH: join(root, "toro.db"), TORO_AUTOMATION_DIR: join(root, "private"),
    TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_BROWSER: "true", TORO_AUTOMATION_LEARNING: "true",
    TORO_FIXTURE_HISTORY: "true", TORO_NAVIGATION_AGENT: "local", WHATSAPP_ENABLED: "false",
    TORO_PRIVATE_URL: "https://toro.test", TORO_API_KEY: randomUUID(),
  });
  const database = createDatabase(config.resolvedDbPath);
  const app = Fastify();
  closers.push(() => vi.restoreAllMocks(), () => database.close(), () => app.close());
  const history: browser.FixtureHistory = { bills: [] };
  const start = browser.startFixture;
  const server = vi.spyOn(browser, "startFixture").mockImplementation((pdf, _override, _history, memory) =>
    start(pdf, (req) => {
      hits.push(`${req.method} ${req.url}`);
      return false;
    }, history, memory));
  const launches = vi.spyOn(PortalSession.prototype, "start");
  const current = () => launches.mock.instances.at(-1) as unknown as PortalSession;
  const logger = createLogger("silent");
  const approvalService = new ApprovalService(database);
  const send = vi.fn();
  approvalService.registerHandler("send_whatsapp_message", send);
  const emailService = new EmailService(database, approvalService, logger);
  const runtime = await createAutomationRuntime({
    database, config, logger, approvalService, emailService, whatsAppReady: () => false,
  }, new JobTrackerService());
  closers.push(() => runtime.stop());
  runtime.register(app, vi.fn(async () => {}));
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
    history.bills = [{ number: "FX-2026-0042", period: "2026-11", pdf: bill("Account", account) }];
    const draft = controls.create({
      name: "Bolletta " + name, handler: "bill", mode: "live", trigger: { kind: "manual" },
      parameters: { provider: "fixture", account, recipient: "390000000001@s.whatsapp.net", shareBps: 5000 },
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
  return { controls, broker, post, current, learn, history, fixture: await server.mock.results[0].value,
    approvalService, send, launches };
}

describeLive("M9 persistent profiles and owner handoff", () => {
  test("forgetting demo through the owner route preserves both workflows and the signed-in altro profile", async () => {
    const factory = browser.createBrowserFactory;
    vi.spyOn(browser, "createBrowserFactory").mockImplementation((profiles, origin) => {
      const standard = factory(profiles, origin);
      return (parameters, signal) => parameters.provider === "fixture" && parameters.account === "DEMO-002"
        ? openOther(profiles, origin, signal) : standard(parameters, signal);
    });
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
      status: "succeeded", result: "duplicate_bill", attempts: 1,
    }), 15_000);
    expect(hits).not.toContain("GET /login");
    expect(hits.filter(hit => hit.includes(".pdf"))).toHaveLength(1);
    const next = controls.submit(a.automationId, a.revision, false);
    await vi.waitFor(() => expect(broker.list()).toMatchObject([{ runId: next.id }]), 15_000);
    expect(await current().check()).toBe("login");
    await expect(openProfile(join(root, "private", "profiles"), "fixture", "DEMO-002")).rejects.toThrow("browser_busy");
    expect(send).not.toHaveBeenCalled();
  }, 60_000);

  test("a revoked server session with its cookie intact prompts once and resumes both queued runs once", async () => {
    const { learn, fixture, history, controls, broker, current, launches, approvalService, send } = await setup();
    const { automationId, revision } = await learn("DEMO-001", user);
    expect(current().portalPage.isClosed()).toBe(true);
    fixture.signOut();
    history.bills = browser.exampleHistory().bills;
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
    expect(cookies.some(cookie => cookie.name === "fixture_session" && cookie.expires > Date.now() / 1000)).toBe(true);
    expect(await current().check()).toBe("login");
    expect(hits.some(hit => hit.includes(".pdf"))).toBe(false);
    await signIn(current(), user);
    await vi.waitFor(() => {
      expect(inspect(owner).run.status).toBe("waiting_for_approval");
      expect(inspect(deferred).run).toMatchObject({ status: "succeeded", result: "duplicate_bill" });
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
