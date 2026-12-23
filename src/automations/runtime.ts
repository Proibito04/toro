import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { EmailService } from "../services/email.service.js";
import type { JobTrackerService } from "../services/job-tracker.service.js";
import type { Logger } from "../utils/logger.js";
import { AutomationStore } from "./store.js";
import { AutomationControls } from "./controls.js";
import { HandlerRegistry, heartbeat } from "./registry.js";
import { tickCalendar } from "./calendar.js";
import { AutomationMail } from "./mail.js";
import { BillApprovals } from "./approvals.js";
import { createBillHandler, fixturePdf } from "./billing/index.js";
import { LocalImports } from "./imports.js";
import { checkDirectory } from "./private-files.js";
import { LoginBroker } from "./login/index.js";
import { Dispatcher } from "./dispatcher.js";
import { LitequeQueue } from "./queue.js";

interface Dependencies {
  config: AppConfig;
  database: ToroDatabase;
  approvalService: ApprovalService;
  emailService: EmailService;
  logger: Logger;
  whatsAppReady: () => boolean;
}

/** One daemon owns the runner, inbox hook, browser and effects. Stdio uses only the saved controls. */
export async function createAutomationRuntime(deps: Dependencies, jobs: JobTrackerService) {
  const { config, database, approvalService, emailService, logger } = deps;
  const root = config.TORO_AUTOMATION_DIR;
  const store = new AutomationStore(database);
  const imports = new LocalImports(database, store, root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  checkDirectory(root);
  const mail = new AutomationMail(database, store, emailService);
  let active = false;
  let stopping = false;
  const approvals = new BillApprovals(database, store, approvalService, () => active,
    () => !stopping && deps.whatsAppReady());
  const queuePath = config.resolvedDbPath === ":memory:" ? ":memory:" : join(dirname(config.resolvedDbPath), "automation-queue.db");
  if (queuePath === config.resolvedDbPath && queuePath !== ":memory:") throw new Error("Choose a separate Toro database name");
  const queue = new LitequeQueue(queuePath, (stage, code) => logger.warn({ stage, code }, "Automation queue error"));
  let fixture: { close(): Promise<void> } | undefined;
  let logins: LoginBroker | undefined;
  if (config.TORO_AUTOMATION_BROWSER) {
    try {
      const url = new URL(config.TORO_PRIVATE_URL ?? "");
      if (!config.TORO_API_KEY?.trim() || url.protocol !== "https:" || url.username || url.password ||
          url.pathname !== "/" || url.search || url.hash) throw new Error("Private HTTPS and owner key required");
      // The sole installed adapter uses a synthetic loopback origin bound by this very process.
      const { startFixture, createBrowserFactory } = await import("./browser/index.js");
      const local = await startFixture(fixturePdf());
      fixture = local;
      logins = new LoginBroker(database, store, createBrowserFactory(join(root, "profiles"), local.origin), local.origin);
    } catch {
      await fixture?.close();
      fixture = undefined;
      logger.warn("Portal unavailable. Check private HTTPS, the owner key and browser preflight.");
    }
  }
  const bill = createBillHandler({
    database, archiveRoot: join(root, "archive"), portal: logins, approvals,
    attachment: async ctx => imports.read(ctx) ?? mail.attachment(ctx),
  });
  const registry = new HandlerRegistry([heartbeat, bill]);
  const dispatcher = new Dispatcher(store, registry, queue, jobs, {
    onError: (stage, code) => logger.warn({ stage, code }, "Automation dispatch failed"),
  });
  const controls = new AutomationControls(store, registry, undefined, runId => dispatcher.cancel(runId),
    configRow => configRow.trigger.kind === "email" && !configRow.retired && !config.EMAIL_LISTENER_ENABLED
      ? "The email listener is disabled on this server." : mail.warning(configRow));
  let timer: NodeJS.Timeout | undefined;
  let lastWarning = -Infinity;
  let lastSweep = -Infinity;
  const tick = () => {
    const now = Date.now();
    const tasks = [
      () => tickCalendar(store, new Date(now)),
      () => approvals.reconcile(),
      () => {
        if (now - lastSweep < 60_000) return;
        lastSweep = now;
        imports.sweep();
      },
    ];
    for (const task of tasks) {
      try { task(); }
      catch {
        if (now - lastWarning > 60_000) {
          logger.warn("An automation check failed. Inspect /automations for the current step.");
          lastWarning = now;
        }
      }
    }
  };
  return {
    controls,
    logins,
    register(app: FastifyInstance, notify: (id: string) => Promise<void>) {
      logins?.register(app, config.TORO_API_KEY!, config.TORO_PRIVATE_URL!);
      approvals.onProposed(id => notify(id).catch(() => {
        logger.warn("Could not display bill review in Telegram");
        throw new Error("Bill review unavailable");
      }));
    },
    start() {
      if (active) return;
      active = true;
      mail.start();
      tick();
      dispatcher.start();
      timer = setInterval(tick, 1000);
      timer.unref();
    },
    async stop() {
      // Block new transmissions now. The draining worker can still commit an approval for next boot.
      stopping = true;
      clearInterval(timer);
      emailService.freezeIntake();
      mail.stop();
      try {
        await Promise.all([dispatcher.stop(), approvalService.drainBills()]);
      } finally {
        active = false;
        await logins?.close();
        await fixture?.close();
      }
    },
  };
}
