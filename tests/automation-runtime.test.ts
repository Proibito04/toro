import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, expect, vi } from "vitest";
import { fixturePdf } from "../src/automations/billing/index.js";
import { invoiceParser } from "../src/automations/billing/parser.js";
import { LocalImports } from "../src/automations/imports.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { AutomationStore } from "../src/automations/store.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";

test("shutdown preserves an in-flight proposal and waits for an approved send after reconnect", async () => {
  const root = mkdtempSync(join(tmpdir(), "toro-restart-"));
  const config = loadConfig({
    TORO_DB_PATH: join(root, "toro.db"), TORO_AUTOMATIONS_ENABLED: "true",
    TORO_AUTOMATION_DIR: join(root, "private"),
  });
  const logger = createLogger("silent");
  let online = false;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const transport = vi.fn(async () => { await wait; return { accepted: true }; });
  async function boot() {
    const database = createDatabase(config.resolvedDbPath);
    const approvalService = new ApprovalService(database);
    approvalService.registerHandler("send_whatsapp_message", transport);
    const emailService = new EmailService(database, approvalService, logger);
    const runtime = await createAutomationRuntime({
      database, approvalService, emailService, logger, config, whatsAppReady: () => online,
    }, new JobTrackerService());
    return { database, approvalService, runtime };
  }
  let server = await boot();
  const parse = invoiceParser.parse;
  let resume!: () => void;
  const parsing = new Promise<void>(resolve => { resume = resolve; });
  const parser = vi.spyOn(invoiceParser, "parse").mockImplementationOnce(async (...args) => {
    await parsing;
    return parse(...args);
  });
  try {
    const { controls } = server.runtime;
    const bill = {
      name: "Synthetic", handler: "bill", mode: "live", trigger: { kind: "manual" },
      parameters: { provider: "fixture", account: "DEMO-001", recipient: "390000000001@s.whatsapp.net", shareBps: 5000 },
    };
    const mail = controls.create({ ...bill, trigger: { kind: "email", account: "missing", provider: "fixture" } });
    expect(controls.inspect(mail.id).warning).toContain("listening");
    expect(() => controls.change(mail.id, 1, "resume")).toThrow(/listening/);
    expect(controls.inspect(mail.id).config.enabled).toBe(false);
    const draft = controls.create(bill);
    controls.change(draft.id, 1, "resume");
    const imports = new LocalImports(server.database, new AutomationStore(server.database), config.TORO_AUTOMATION_DIR);
    const run = imports.stage(draft.id, 1, fixturePdf());
    server.runtime.start();
    await vi.waitFor(() => expect(parser).toHaveBeenCalledOnce(), 5000);
    const stopping = server.runtime.stop();
    resume();
    await stopping;
    expect(controls.inspectRun(run.id).run.status).toBe("waiting_for_approval");
    server.database.close();
    server = await boot();
    server.runtime.start();
    const actions = server.approvalService;
    expect(actions.listPendingActions()).toHaveLength(1);
    const [action] = actions.listPendingActions();
    const version = actionVersion(action);
    expect(await actions.approveBill(action.id, version)).toMatchObject({
      executed: false, error: expect.stringContaining("Reconnect"), action: { status: "pending" },
    });
    expect(transport).not.toHaveBeenCalled();
    online = true;
    const delivery = actions.approveBill(action.id, version);
    expect(transport).toHaveBeenCalledOnce();
    const closed = server.runtime.stop().then(() => "stopped");
    expect(await Promise.race([closed, sleep(150, "draining")])).toBe("draining");
    release();
    expect((await delivery).executed).toBe(true);
    await closed;
    expect(server.runtime.controls.inspectRun(run.id).run.status).toBe("succeeded");
    expect(transport).toHaveBeenCalledOnce();
  } finally {
    release();
    resume();
    parser.mockRestore();
    await server.runtime.stop();
    server.database.close();
    rmSync(root, { force: true, recursive: true });
  }
}, 20_000);
