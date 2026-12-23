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
import { installedRegistry } from "./handlers.js";
import { tickCalendar } from "./calendar.js";
import { AutomationMail } from "./mail.js";
import { BillApprovals } from "./approvals.js";
import { fixturePdf } from "./billing/index.js";
import { LocalImports } from "./imports.js";
import { checkDirectory } from "./private-files.js";
import type { BrowserFactory } from "./contracts.js";
import type { Supervision } from "./supervision/index.js";
import { registerNavigation } from "./navigation/owner.js";
import { BrowserChat } from "./navigation/chat.js";
import type { BrowserTasks, TaskFixtures } from "./tasks/index.js";
import type { SupportProcedures } from "./navigation/procedures.js";
import { BrowserPilot } from "./navigation/pilot.js";
import { registerDesktop, type DesktopAccess } from "./login/desktop.js";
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
  const approvals = new BillApprovals(
    database,
    store,
    approvalService,
    () => active,
    () => !stopping && deps.whatsAppReady(),
  );
  const queuePath =
    config.resolvedDbPath === ":memory:" ? ":memory:" : join(dirname(config.resolvedDbPath), "automation-queue.db");
  if (queuePath === config.resolvedDbPath && queuePath !== ":memory:")
    throw new Error("Choose a separate Toro database name");
  const interactive = config.TORO_AUTOMATION_BROWSER;
  const pilot = new BrowserPilot(config, database, store);
  // A bounded demonstration or supervised pause must leave capacity for ordinary work.
  const queue = new LitequeQueue(
    queuePath,
    (stage, code) => logger.warn({ stage, code }, "Automation queue error"),
    interactive ? 2 : 1,
  );
  let factory: BrowserFactory | undefined;
  let desktop: DesktopAccess | undefined;
  let fixture: { close(): Promise<void> } | undefined;
  let logins: LoginBroker | undefined;
  if (config.TORO_AUTOMATION_BROWSER) {
    try {
      const url = new URL(config.TORO_PRIVATE_URL ?? "");
      if (
        !config.TORO_API_KEY?.trim() ||
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        throw new Error("Private HTTPS and owner key required");
      // The sole installed adapter uses a synthetic loopback origin bound by this very process.
      const { startFixture, createBrowserFactory, exampleHistory } = await import("./browser/index.js");
      const history = config.TORO_AUTOMATION_LEARNING && config.TORO_FIXTURE_HISTORY ? exampleHistory() : undefined;
      const local = await startFixture(
        fixturePdf(),
        undefined,
        history,
        history && join(root, "fixture-sessions.json"),
      );
      fixture = local;
      factory = createBrowserFactory(join(root, "profiles"), local.origin);
      logins = new LoginBroker(database, store, factory, local.origin, pilot.callbacks());
    } catch {
      await fixture?.close();
      fixture = undefined;
      logger.warn("Portal unavailable. Check private HTTPS, the owner key and browser preflight.");
    }
  }
  const learning =
    logins && config.TORO_AUTOMATION_LEARNING
      ? new (await import("./learning/index.js")).Learning(database, root, {
          requested: (ctx) =>
            config.TORO_FIXTURE_HISTORY &&
            ctx.config.parameters.provider === "fixture" &&
            ctx.run.eventKey.startsWith("manual")
              ? { number: "FX-2026-0042", period: "2026-11" }
              : null,
        })
      : undefined;
  pilot.learner = learning;
  let browserChat: BrowserChat | undefined;
  let taskFixtures: TaskFixtures | undefined;
  let tasks: BrowserTasks | undefined;
  let procedures: SupportProcedures | undefined;
  let registerOwner: typeof import("./task-owner/index.js").registerTaskOwner | undefined;
  let supervision: Supervision | undefined;
  let browserHandler: import("./contracts.js").Handler | undefined;
  if (logins && config.TORO_AUTOMATION_TASKS) {
    try {
      // All three sites, the mailbox and the billing directory are fixtures. There is no live task provider.
      const { BrowserTasks, createTaskFixtures, taskDefinition } = await import("./tasks/index.js");
      const { SupportProcedures } = await import("./navigation/procedures.js");
      registerOwner = (await import("./task-owner/index.js")).registerTaskOwner;
      taskFixtures = await createTaskFixtures(join(root, "profiles"));
      const deps = taskFixtures.dependencies;
      procedures = new SupportProcedures(database.sqlite, deps.providers!, deps.procedures!);
      const assisted = config.TORO_NAVIGATION_AGENT === "local" ? await import("./navigation/semantic.js") : null;
      tasks = new BrowserTasks(database, store, pilot, {
        ...deps,
        procedures,
        checkpoints: { required: ["understood", "preview"], progressAfter: config.TORO_INVOICE_REVIEW_AFTER_STEPS },
        planner: assisted?.localPlanner ?? null,
        reviewer: assisted?.localReviewer ?? null,
        session: (id, session, phase) => supervision?.lifecycle(id, session, phase),
      });
      browserHandler = { ...taskDefinition, execute: (ctx) => pilot.executeTask(ctx, () => tasks!.execute(ctx)) };
      browserChat = new BrowserChat(database, tasks, store, new URL(config.TORO_PRIVATE_URL!).origin);
    } catch {
      await tasks?.close().catch(() => undefined);
      await taskFixtures?.close().catch(() => undefined);
      tasks = undefined;
      taskFixtures = undefined;
      browserHandler = undefined;
      procedures = undefined;
      logger.warn("Browser task fixtures unavailable. Other automations remain enabled.");
    }
  }
  const registry = installedRegistry({
    browserHandler,
    bill: {
      database,
      archiveRoot: join(root, "archive"),
      portal: logins,
      approvals,
      staged: learning && ((ctx) => learning.staged(ctx)),
      attachment: async (ctx) => imports.read(ctx) ?? mail.attachment(ctx),
    },
  }, { billSchedules: !!learning });
  const dispatcher = new Dispatcher(store, registry, queue, jobs, {
    onError: (stage, code) => logger.warn({ stage, code }, "Automation dispatch failed"),
    ...(interactive && {
      browserTimeoutMs: 36 * 60_000,
      boundary: pilot.boundary,
      onSettled: (id: string, result: string) => pilot.transition(id, result),
    }),
  });
  const controls = new AutomationControls(
    store,
    registry,
    undefined,
    (runId) => dispatcher.cancel(runId),
    (row) => {
      if (!row.retired && row.handler === "bill" && row.trigger.kind === "cron" && !learning)
        return "Per le bollette programmate servono il browser e l’apprendimento attivi.";
      if (!row.retired && ["email", "mail"].includes(row.trigger.kind) && !config.EMAIL_LISTENER_ENABLED)
        return "The email listener is disabled on this server.";
      return mail.warning(row);
    },
  );
  // Register every browser with supervision. CDP opens only after a viewer redeems a grant.
  if (logins) {
    const { Supervision } = await import("./supervision/index.js");
    supervision = new Supervision(database, controls, jobs, (id) => pilot.budget.usage(id), {
      deadlines: config.TORO_BROWSER_DEADLINES_MS,
      goal: (id, handler) => {
        if (handler !== "browser_task") return undefined;
        const kind = database.sqlite.prepare("SELECT kind FROM automation_tasks WHERE run_id=?").pluck().get(id);
        return kind === "travel"
          ? "Organizza il viaggio"
          : kind === "invoice"
            ? "Prepara la fattura"
            : "Richiesta di assistenza";
      },
    });
    pilot.observer = supervision;
  }
  let timer: NodeJS.Timeout | undefined;
  let lastWarning = -Infinity;
  let lastSweep = -Infinity;
  const tick = () => {
    const now = Date.now();
    const checks = [
      () => tasks?.tick(),
      () => tickCalendar(store, new Date(now), (row) => row.handler !== "bill" || !!learning),
      () => approvals.reconcile(),
      () => {
        if (now - lastSweep < 60_000) return;
        lastSweep = now;
        imports.sweep();
        learning?.sweep();
      },
    ];
    for (const task of checks) {
      try {
        task();
      } catch {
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
    supervision,
    learning,
    browserChat,
    register(app: FastifyInstance, notify: (id: string) => Promise<void>, attention?: (text: string) => Promise<void>) {
      pilot.notify = attention;
      logins?.register(app, config.TORO_API_KEY!, config.TORO_PRIVATE_URL!);
      supervision?.register(app, config.TORO_API_KEY!, config.TORO_PRIVATE_URL!);
      if (tasks) registerOwner!(app, database, tasks, config.TORO_API_KEY!, config.TORO_PRIVATE_URL!);
      if (factory && logins && (learning || browserChat)) {
        registerNavigation(
          app,
          {
            database,
            controls,
            root,
            teaching: pilot.teaching,
            budget: pilot.budget,
            chat: browserChat,
            learning,
            factory,
            procedures,
            stopAccount: (provider, account) => logins!.stopAccount(provider, account),
          },
          config.TORO_API_KEY!,
          config.TORO_PRIVATE_URL!,
        );
      }
      if (logins) {
        desktop = registerDesktop(app, config.TORO_API_KEY!, logins, config.TORO_PRIVATE_URL!,
          () => !stopping && config.TORO_AUTOMATIONS_ENABLED && config.TORO_AUTOMATION_BROWSER);
      }
      approvals.onProposed((id) =>
        notify(id).catch(() => {
          logger.warn("Could not display bill review in Telegram");
          throw new Error("Bill review unavailable");
        }),
      );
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
      desktop?.revokeAll();
      clearInterval(timer);
      emailService.freezeIntake();
      mail.stop();
      try {
        await Promise.all([dispatcher.stop(), approvalService.drainBills()]);
      } finally {
        active = false;
        await tasks?.close();
        await taskFixtures?.close();
        await logins?.close();
        supervision?.close();
        await fixture?.close();
      }
    },
  };
}
