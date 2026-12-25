import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { type AddressInfo } from "node:net";
import { devices } from "playwright";
import { expect, vi } from "vitest";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { NoteService } from "../src/services/note.service.js";
import { NotebookCatalog } from "../src/services/notebooks.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";
import { certificate, cleanUp, launch, proxy } from "./private-page-fixture.js";
import { closers, root } from "./automation-browser-live.js";
import {
  exampleCatalog,
  prepareTestSiteHandler,
  SITE_ID,
  sitePdf,
  startSiteFixture,
} from "./automation-site-fixture.js";
import { withOperations } from "./operations-fixture.js";

export async function dashboard(
  integrations?: Parameters<typeof createAutomationRuntime>[0]["integrations"],
  { browserEnabled = true, phone = false } = {},
) {
  const front = await proxy(certificate(root));
  closers.push(cleanUp);
  const key = randomUUID();
  const siteServer = await startSiteFixture(sitePdf(), undefined, exampleCatalog());
  const config = loadConfig({
    TORO_DB_PATH: join(root, "dashboard.db"), TORO_AUTOMATIONS_ENABLED: "true",
    TORO_AUTOMATION_BROWSER: String(browserEnabled), TORO_AUTOMATION_LEARNING: String(browserEnabled),
    TORO_NAVIGATION_AGENT: "local", TORO_PRIVATE_URL: front.url, TORO_API_KEY: key,
    TORO_AUTOMATION_DIR: join(root, "private"), WHATSAPP_ENABLED: "false",
  });
  const database = createDatabase(config.resolvedDbPath);
  const approvalService = new ApprovalService(database);
  const logger = createLogger("silent");
  const emailService = new EmailService(database, approvalService, logger);
  const jobTracker = new JobTrackerService();
  const deps = { config, database, approvalService, logger, emailService,
    whatsAppReady: () => integrations?.whatsapp?.isConnected() ?? false };
  const testSite = prepareTestSiteHandler({
    database,
    archiveRoot: join(root, "private", "archive"),
    useLearning: true,
  });
  const runtime = await createAutomationRuntime({ ...deps, integrations }, jobTracker);
  testSite.bind(runtime, siteServer.origin);
  const memoryService = new MemoryService(database);
  const conversationService = new ConversationService(database);
  const codexService = new CodexService(database, conversationService, config, logger);
  const noteService = new NoteService(database);
  const notebooks = new NotebookCatalog(noteService);
  const toolRegistry = new ToolRegistry(withOperations({
    conversationService, memoryService, emailService, codexService, approvalService, noteService, notebooks,
    automations: runtime.controls
  }));
  const app = createApiServer(withOperations({
    ...deps, jobTracker, memoryService, conversationService, codexService, toolRegistry, noteService, notebooks,
    workflowStudio: runtime.workflowStudio, workflowMonitor: runtime.workflowMonitor,
    supervision: runtime.supervision, automations: runtime.controls, logins: runtime.logins,
  } as unknown as ApiServerDeps));
  closers.push(async () => { await runtime.stop(); await siteServer.close(); await app.close(); database.close(); });
  runtime.register(app, { notifyApproval: vi.fn(async () => {}) });
  await app.listen({ host: "127.0.0.1", port: 0 });
  front.to((app.server.address() as AddressInfo).port);
  const browser = await launch(root);
  closers.push(() => browser.close());
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    ...(phone ? devices["Pixel 7"] : { viewport: { width: 1400, height: 930 } }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(9_000);
  const problems: string[] = [];
  page.on("pageerror", e => problems.push(e.message));
  page.on("console", e => { if (e.type() === "error" && !e.text().includes("status of")) problems.push(e.text()); });
  const button = (name:string) => page.getByRole("button", {name, exact:true});
  const login = async () => {
    await page.getByLabel("Secret key", { exact:true }).fill(key);
    await button("Sign in").click();
    await button(phone ? "Open navigation" : "Sign out").waitFor();
    expect(await page.content()).not.toContain(key);
  };
  const { controls } = runtime;
  const configRow = controls.create({
    name:"Document sync", handler:"site_doc", mode:"live", trigger:{kind:"manual"},
    parameters:{siteId:SITE_ID, account:"DEMO-001", recipient:"390000000001@s.whatsapp.net"}
  });
  controls.change(configRow.id, 1, "resume");
  return { origin:front.url, key, page, problems, button, login, runtime, controls, configRow, memoryService, noteService, approvalService, database };
}
