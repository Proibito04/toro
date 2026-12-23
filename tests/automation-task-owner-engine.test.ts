import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devices, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { TaskFixtures } from "../src/automations/tasks/index.js";
import type { EffectView, TaskView } from "../src/automations/tasks/types.js";
import { API_KEY, cleanUp, dial, later, serve, type Owner } from "./automation-task-owner-fixture.js";
import { certificate, launch, missing, proxy, type Tls } from "./automation-task-owner-phone.js";
import { bench, describeTasks } from "./automation-tasks-harness.js";
import { describeLive } from "./automation-browser-live.js";
import { dashboard } from "./dashboard-fixture.js";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";
import { ToolRegistry, type ToolServices } from "../src/tools/registry.js";

type Detail = TaskView & { screen: { origin: string } | null };

describeLive("automation setup on the dashboard", () => {
  test.skipIf(missing.length > 0)("reviews a schedule, starts one preview and pauses the next revision for review", async () => {
    const { page, button, login, origin, controls, problems } = await dashboard();
    await page.goto(origin + "/#/automations/new-bill");
    await login();
    await page.getByLabel("Name", { exact: true }).fill("Monthly electricity bill");
    await page.getByLabel("Execution mode").selectOption("live");
    await page.getByLabel("When to run").selectOption("cron");
    await page.getByLabel("Cron expression").fill("0 10 5 * *");
    await button("Save and review").click();
    await button("Enable automation").waitFor();
    const id = new URL(page.url()).hash.split("/").at(-1)!;
    expect(controls.inspect(id).config).toMatchObject({
      enabled: false, handler: "bill", mode: "live", revision: 1,
      trigger: { kind: "cron", expression: "0 10 5 * *", timezone: "Europe/Rome" },
      parameters: { account: "DEMO-001", shareBps: 5000 },
    });
    await button("Enable automation").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("0 10 5 * *").waitFor();
    await dialog.getByRole("button", { name: "Enable automation" }).click();
    await button("Pause").waitFor();
    expect(controls.inspect(id).config.enabled).toBe(true);
    await button("Preview").click();
    await page.getByRole("link", { name: "Open run" }).waitFor();
    expect(controls.history(id)).toMatchObject([{ preview: true, revision: 1 }]);
    await button("Edit").click();
    await page.getByLabel("Recipient share (%)").fill("33.33");
    await button("Save and review").click();
    await button("Enable automation").waitFor();
    expect(controls.inspect(id).config).toMatchObject({ enabled: false, revision: 2, parameters: { shareBps: 3333 } });
    expect(problems).toEqual([]);
  });
});

// The real engine, its private Chromium and the demo sites. The owner acts only through this surface
describeTasks("the owner's surface with the real engine", () => {
  afterEach(cleanUp);

  test("a trip goes from the first question to the ticket", async () => {
    const b = await bench();
    b.clock = Date.now();
    const api = serve(b);
    const { runId } = await b.ask("Comprami un biglietto FlixBus per Amsterdam per le date dell'ostello nella mia email.");
    const see = async () => (await api.call("GET", `/${runId}`)).json() as Detail;
    const respond = async (action: string, input?: object) => {
      const answer = await api.respond(runId, (await see()).revision, action, input);
      expect(answer.statusCode, answer.body).toBe(200);
      await b.work(runId);
      return see();
    };

    let view = await see();
    expect([view.status, view.pending?.kind, view.screen]).toEqual(["waiting_for_approval", "details", null]);
    const waiting = await api.call("POST", "/page", { page: 1, size: 8, search: "AMSTERDAM", status: "waiting" });
    expect(waiting.json()).toMatchObject({ total: 1, items: [{ runId, pending: { kind: "details" } }] });
    expect(waiting.json().items[0]).not.toHaveProperty("facts");
    expect(view.pending!.fields!.map(({ name }) => name)).toEqual(expect.arrayContaining(["origin", "returnTrip"]));
    view = await respond("answer", { values: { origin: "Milano", returnTrip: false } });
    expect(view.pending?.kind).toBe("choice");
    view = await respond("choose", { option: view.pending!.options![0].id });

    // One exact proposal, and only the decision call can approve it
    const { id: effectId, hash } = view.pending!.effect as EffectView;
    expect(view.pending!.kind).toBe("approval");
    const { revision } = view;
    expect((await api.respond(runId, revision, "approve", { effectId, hash })).statusCode).toBe(400);
    expect((await api.decide(runId, revision, "approve", { effectId, hash: "0".repeat(64) })).statusCode).toBe(409);
    expect((await api.decide(runId, revision - 1, "approve", { effectId, hash })).statusCode).toBe(409);
    expect(b.posts("/book")).toHaveLength(0);
    expect((await see()).pending!.effect!.state).toBe("proposed");
    expect((await api.decide(runId, revision, "approve", { effectId, hash })).statusCode).toBe(200);
    expect((await api.decide(runId, revision, "approve", { effectId, hash })).statusCode).toBe(409);
    await b.work(runId);

    view = await see();
    expect([view.pending?.kind, view.pending?.effect?.kind]).toEqual(["payment", "payment"]);
    const { origin } = view.screen!;
    const { grant } = (await api.open(runId, view.revision, origin)).json() as { grant: string };
    const owner = await dial(api.app) as Owner;
    owner.send({ runId, grant });
    await vi.waitFor(() => expect(owner.frames.length).toBeGreaterThan(0), 10_000);
    expect(owner.frames[0].subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    const paid = () => b.sites.sent.filter(({ path }) => path.includes("/pay/")).length;
    expect(paid()).toBe(0);
    owner.send({ type: "key", key: "Enter" });
    await vi.waitFor(() => expect(paid()).toBe(1), 5_000);

    view = await respond("returned");
    expect((await owner.closed)[0]).toBe(4001);
    expect([view.status, view.screen, view.pending]).toEqual(["succeeded", null, null]);
    const closed = await api.call("POST", "/page", { page: 1, size: 8, status: "closed" });
    expect(closed.json()).toMatchObject({ total: 1, items: [{ runId, status: "succeeded", pending: null }] });
    const [leg] = (view.outcome as { tratte: { reference: string; documento: string }[] }).tratte;
    const ticket = await api.call("GET", `/${runId}/documents/${leg.documento}`);
    expect([ticket.statusCode, ticket.headers["content-type"], ticket.rawPayload.subarray(0, 5).toString()]).toEqual([200, "application/pdf", "%PDF-"]);
    expect(paid()).toBe(1);
  });

  describe.skipIf(missing.length > 0)("on the owner's phone", () => {
    let home: string;
    let phone: Browser;
    let tls: Tls;
    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), "toro-owner-"));
      tls = certificate(home);
      phone = await launch(home);
    }, 60_000);
    afterAll(async () => {
      await phone?.close();
      rmSync(home, { recursive: true, force: true });
    });

    test("the dashboard creates a task, hands over the remote browser, and verifies a single support submission", async () => {
      const front = await proxy(tls);
      const config = loadConfig({
        TORO_AUTOMATIONS_ENABLED: "true",
        TORO_AUTOMATION_BROWSER: "true",
        TORO_AUTOMATION_TASKS: "true",
        TORO_NAVIGATION_AGENT: "local",
        WHATSAPP_ENABLED: "false",
        TORO_PRIVATE_URL: front.url,
        TORO_DB_PATH: join(home, "tasks.db"),
        TORO_AUTOMATION_DIR: join(home, "private"),
        TORO_API_KEY: API_KEY,
      });
      const database = createDatabase(config.resolvedDbPath);
      later(() => database.close());
      const logger = createLogger("silent");
      const approvalService = new ApprovalService(database);
      const emailService = new EmailService(database, approvalService, logger);
      const jobTracker = new JobTrackerService();
      const deps = { config, database, logger, approvalService, emailService, whatsAppReady: () => false };
      const module = await import("../src/automations/tasks/index.js");
      const createFixtures = module.createTaskFixtures;
      const fixtures = vi.spyOn(module, "createTaskFixtures").mockImplementationOnce(root => createFixtures(root, { login: true }));
      later(() => fixtures.mockRestore());
      const runtime = await createAutomationRuntime(deps, jobTracker);
      later(() => runtime.stop());
      const { sites }: TaskFixtures = await fixtures.mock.results[0].value;
      const services = {
        ...deps, jobTracker, memoryService: new MemoryService(database), conversationService: new ConversationService(database),
        codexService: { listProjects: () => [] }, automations: runtime.controls,
        browserChat: runtime.browserChat, supervision: runtime.supervision, logins: runtime.logins,
      };
      const toolRegistry = new ToolRegistry(services as unknown as ToolServices);
      const app = createApiServer({ ...services, toolRegistry } as unknown as ApiServerDeps);
      runtime.register(app, vi.fn());
      await app.listen({ host: "127.0.0.1", port: 0 });
      later(() => app.close());
      runtime.start();
      front.to((app.server.address() as AddressInfo).port);
      const context = await phone.newContext({ ...devices["Pixel 7"], ignoreHTTPSErrors: true });
      later(() => context.close());
      const page = await context.newPage();
      const problems: string[] = [];
      page.on("pageerror", error => problems.push(String(error)));
      const slow = { timeout: 25_000 };
      await page.goto(front.url + "/#/tasks/new");
      await page.getByLabel("Secret key").fill(API_KEY);
      await page.getByRole("button", { name: "Sign in" }).tap();
      const goal = "Apri una segnalazione con Luce Demo per le fatture pagate due volte";
      await page.getByLabel("What should Toro do?").fill(goal);
      await page.getByRole("button", { name: "Review task" }).tap();
      await page.getByText(goal).waitFor();
      expect(database.sqlite.prepare("SELECT COUNT(*) FROM automation_tasks").pluck().get()).toBe(0);
      await page.getByRole("button", { name: "Start task" }).tap();
      await page.getByRole("link", { name: "Continue on site" }).tap(slow);
      await page.getByRole("button", { name: "Open browser" }).tap(slow);
      await page.getByRole("button", { name: "Show keyboard" }).tap(slow);
      await expect.poll(() => page.getByLabel("Remote browser").evaluate(node => (node as unknown as { width: number }).width), slow).toBeGreaterThan(1);
      const keyboard = page.getByLabel("Remote keyboard");
      await keyboard.pressSequentially("demo");
      await keyboard.press("Enter");
      await expect.poll(() => sites.sent.filter(({ path }) => path.endsWith("/login")).length, slow).toBe(1);
      await page.getByRole("button", { name: "Return to Toro" }).tap();
      await page.getByLabel("Remote browser").waitFor({ state: "hidden" });
      await page.getByRole("link", { name: "Review task" }).tap();
      await page.getByLabel("Invoice Number").fill("12345", slow);
      await page.getByRole("button", { name: "Send answers" }).tap();
      const approve = page.getByRole("button", { name: "Approve and send" });
      await approve.waitFor(slow);
      const runId = new URL(page.url()).hash.split("/").at(-1)!;
      const view = await app.inject({ url: "/api/browser-tasks/" + runId, headers: {
        host: new URL(front.url).host, "x-forwarded-for": "100.101.102.103", "x-forwarded-proto": "https", authorization: "Bearer " + API_KEY,
      } });
      const fields = (view.json() as Detail).pending!.effect!.payload.campi as Record<string, string>;
      expect(Object.values(fields)).toContain("12345");
      const shown = await page.locator("main").innerText();
      for (const [label, value] of Object.entries(fields)) for (const part of [label, value]) expect(shown).toContain(part);
      const submitted = () => sites.sent.filter(({ path }) => path.endsWith("/cases"));
      await approve.tap();
      expect(submitted()).toHaveLength(0);
      await page.getByRole("dialog").getByRole("button", { name: "Approve and send" }).tap();
      await page.getByRole("link", { name: "Review reusable steps" }).tap(slow);
      expect(submitted()).toHaveLength(1);
      expect(runtime.controls.inspectRun(runId).run.status).toBe("succeeded");
      await page.getByRole("button", { name: "Save and activate" }).tap(slow);
      await page.getByRole("dialog").getByRole("button", { name: "Save and activate" }).tap();
      await page.getByText("Procedure saved and activated.").waitFor();
      expect(database.sqlite.prepare("SELECT count(*) FROM browser_task_procedures WHERE active=1").pluck().get()).toBe(1);
      expect(problems).toEqual([]);
    });
  });
});
