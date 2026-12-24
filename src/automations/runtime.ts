import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { EmailService } from "../services/email.service.js";
import type { JobTrackerService } from "../services/job-tracker.service.js";
import type { Logger } from "../utils/logger.js";
import { tickCalendar } from "./calendar.js";
import type { Automation, BrowserFactory, Handler } from "./contracts.js";
import { AutomationControls } from "./controls.js";
import { Dispatcher } from "./dispatcher.js";
import { installedRegistry } from "./handlers.js";
import { registerDesktop, type DesktopAccess } from "./login/desktop.js";
import { LoginBroker } from "./login/index.js";
import { AutomationMail } from "./mail.js";
import { BrowserChat } from "./navigation/chat.js";
import { registerNavigation, siteAccountOf } from "./navigation/owner.js";
import { BrowserPilot } from "./navigation/pilot.js";
import type { SupportProcedures } from "./navigation/procedures.js";
import { LitequeQueue } from "./queue.js";
import { ExternalActionApprovals } from "./shared/action-approvals.js";
import { checkDirectory } from "./shared/files.js";
import { SiteRegistry } from "./shared/sites.js";
import { AutomationStore } from "./store.js";
import type { Supervision } from "./supervision/index.js";
import type { BrowserTasks, TaskFixtures } from "./tasks/index.js";
import { WorkflowStepApprovals } from "./workflow/approvals.js";
import { configureWorkflowBrowser, workflowSiteAccount } from "./workflow/browser-runtime.js";
import { WorkflowEngine } from "./workflow/engine.js";
import { WorkflowMonitor } from "./workflow/monitor.js";
import { WorkflowRecoveryStore } from "./workflow/recovery.js";
import { WorkflowStudio } from "./workflow/studio.js";
import type { WorkflowServices } from "./workflow/types.js";

interface Dependencies {
  config: AppConfig;
  database: ToroDatabase;
  approvalService: ApprovalService;
  emailService: EmailService;
  logger: Logger;
  whatsAppReady: () => boolean;
  telegramReady?: () => boolean;
  integrations?: Pick<WorkflowServices, "aiProvider" | "whatsapp" | "telegram" | "calendar" | "contacts" | "reminders">;
}

export interface AutomationRegisterCallbacks {
  notify?: (text: string) => Promise<void>;
  notifyApproval?: (actionId: string) => Promise<void>;
}

function isPrivateAccessReady(config: AppConfig): boolean {
  if (!config.TORO_API_KEY?.trim() || !config.TORO_PRIVATE_URL?.trim()) return false;
  if (!URL.canParse(config.TORO_PRIVATE_URL)) return false;
  const url = new URL(config.TORO_PRIVATE_URL);
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  );
}

/** One daemon owns the runner, inbox hook, browser and effects. Stdio uses only the saved controls. */
export async function createAutomationRuntime(deps: Dependencies, jobs: JobTrackerService) {
  const { config, database, approvalService, emailService, logger } = deps;
  const root = config.TORO_AUTOMATION_DIR;
  const store = new AutomationStore(database);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  checkDirectory(root);
  const mail = new AutomationMail(database, store, emailService);
  let active = false;
  let stopping = false;
  const externalApprovals = new ExternalActionApprovals(
    database,
    store,
    approvalService,
    () => active,
    () => !stopping && deps.whatsAppReady(),
  );
  const queuePath =
    config.resolvedDbPath === ":memory:" ? ":memory:" : join(dirname(config.resolvedDbPath), "automation-queue.db");
  if (queuePath === config.resolvedDbPath && queuePath !== ":memory:") {
    throw new Error("Choose a separate Toro database name");
  }
  const privateAccessReady = isPrivateAccessReady(config);
  const browserEnabled = config.TORO_AUTOMATION_BROWSER && privateAccessReady;
  if (config.TORO_AUTOMATION_BROWSER && !privateAccessReady) {
    logger.warn("Browser automations unavailable. Check private HTTPS (TORO_PRIVATE_URL) and TORO_API_KEY.");
  }

  const pilot = new BrowserPilot(config, database, store);
  // A bounded supervised pause must leave capacity for ordinary work.
  const queue = new LitequeQueue(
    queuePath,
    (stage, code) => logger.warn({ stage, code }, "Automation queue error"),
    browserEnabled ? 2 : 1,
  );

  const sites = new SiteRegistry();
  let factory: BrowserFactory | undefined;
  let desktop: DesktopAccess | undefined;
  let logins: LoginBroker | undefined;

  if (browserEnabled) {
    try {
      const { createBrowserFactory } = await import("./browser/index.js");
      factory = createBrowserFactory(join(root, "profiles"));
      logins = new LoginBroker(
        database,
        store,
        factory,
        ({ config: jobConfig }) => {
          const ref = jobConfig.handler === "workflow" ? workflowSiteAccount(jobConfig) : siteAccountOf(jobConfig.parameters);
          return ref && sites.has(ref.siteId) ? sites.sessionConfig(ref.siteId, ref.account) : null;
        },
        pilot.callbacks(),
      );
      pilot.logins = logins;
    } catch {
      factory = undefined;
      logins = undefined;
      logger.warn("Browser login broker unavailable. Check browser preflight.");
    }
  }

  const learning =
    browserEnabled && config.TORO_AUTOMATION_LEARNING
      ? new (await import("./learning/index.js")).Learning(database, root)
      : undefined;
  pilot.learner = learning;

  let browserChat: BrowserChat | undefined;
  let taskFixtures: TaskFixtures | undefined;
  let tasks: BrowserTasks | undefined;
  let procedures: SupportProcedures | undefined;
  let registerOwner: typeof import("./task-owner/index.js").registerTaskOwner | undefined;
  let supervision: Supervision | undefined;
  let browserHandler: Handler | undefined;

  if (browserEnabled && config.TORO_AUTOMATION_TASKS) {
    try {
      const { BrowserTasks, createTaskFixtures, taskDefinition } = await import("./tasks/index.js");
      const { SupportProcedures } = await import("./navigation/procedures.js");
      registerOwner = (await import("./task-owner/index.js")).registerTaskOwner;
      taskFixtures = await createTaskFixtures(join(root, "profiles"));
      const taskDeps = taskFixtures.dependencies;
      procedures = new SupportProcedures(database.sqlite, taskDeps.providers!, taskDeps.procedures!);
      const assisted = config.TORO_NAVIGATION_AGENT === "local" ? await import("./navigation/semantic.js") : null;
      tasks = new BrowserTasks(database, store, pilot, {
        ...taskDeps,
        procedures,
        checkpoints: { required: ["understood", "preview"], progressAfter: config.TORO_INVOICE_REVIEW_AFTER_STEPS },
        planner: assisted?.localPlanner ?? null,
        reviewer: assisted?.localReviewer ?? null,
        session: (id, session, phase) => supervision?.lifecycle(id, session, phase),
      });
      browserHandler = {
        ...taskDefinition,
        usesBrowser: true,
        execute: (ctx) => pilot.executeTask(ctx, () => tasks!.execute(ctx)),
      };
      browserChat = new BrowserChat(database, tasks, store, new URL(config.TORO_PRIVATE_URL!).origin);
    } catch {
      await tasks?.close().catch(() => undefined);
      await taskFixtures?.close().catch(() => undefined);
      tasks = undefined;
      taskFixtures = undefined;
      browserHandler = undefined;
      procedures = undefined;
      logger.warn("Browser tasks unavailable. Other automations remain enabled.");
    }
  }

  const warning = (row: Automation) => {
    if (!row.retired && row.trigger.kind === "mail" && !config.EMAIL_LISTENER_ENABLED) {
      return "The email listener is disabled on this server.";
    }
    return mail.warning(row);
  };
  const recovery = new WorkflowRecoveryStore(database.sqlite);
  const workflowApprovals = new WorkflowStepApprovals(database, store, approvalService, recovery, {
    enabled: () => active,
    transportReady: type => !stopping && (type === "send_whatsapp_message" ? deps.whatsAppReady()
      : type === "send_telegram_message" ? !!deps.telegramReady?.() : false),
  });
  externalApprovals.setWorkflowGate(action => workflowApprovals.gate(action));
  const services: WorkflowServices = {
    ...deps.integrations, email: emailService, fetchTriggeredMail: ctx => mail.fetchTriggerOriginal(ctx),
    filesRoot: join(root, "workflow-files"),
    sites, browserFactory: factory, browserEnabled: !!factory,
    ...configureWorkflowBrowser({ config, database, store, sites, factory, pilot, learning, supervision: () => supervision }),
    // Error details, untrusted content and owner questions stay inside the authenticated checklist.
    notify: async event => {
      if (event.kind === "intervention") return;
      await pilot.notify?.(`Workflow "${event.automationName}" · ${event.code}`);
    },
  };
  const engine = new WorkflowEngine({ store, recovery, services, approvals: workflowApprovals, retryDelayMs: 1_000 });
  const workflowMonitor = new WorkflowMonitor(database, store, engine, approvalService);
  services.pauseRequested = id => workflowMonitor.pauseRequested(id);
  const workflowStudio = new WorkflowStudio(database, store, engine, { warning });
  const registry = installedRegistry({
    browserHandler,
    workflow: ctx => pilot.executeTask(ctx, () => engine.execute(ctx)),
  });
  const dispatcher = new Dispatcher(store, registry, queue, jobs, {
    onError: (stage, code) => logger.warn({ stage, code }, "Automation dispatch failed"),
    ...(browserEnabled && {
      browserTimeoutMs: 36 * 60_000,
      boundary: pilot.boundary,
    }),
    onSettled: (id, result) => {
      workflowMonitor.refresh();
      if (browserEnabled) pilot.transition(id, result);
    },
  });
  const controls = new AutomationControls(
    store,
    registry,
    undefined,
    (runId) => dispatcher.cancel(runId),
    config => warning(config) ?? workflowStudio.resumeWarning(config),
  );

  // Start Supervision whenever browser support and private access are ready (independent of logins or fixtures).
  if (browserEnabled) {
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
      () => tickCalendar(store, new Date(now)),
      () => externalApprovals.reconcile(),
      () => workflowApprovals.reconcile(),
      () => workflowMonitor.refresh(),
      () => {
        if (now - lastSweep < 60_000) return;
        lastSweep = now;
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
    workflowStudio,
    workflowMonitor,
    logins,
    supervision,
    learning,
    browserChat,
    sites,
    approvals: externalApprovals,
    register(app: FastifyInstance, callbacks: AutomationRegisterCallbacks = {}) {
      pilot.notify = callbacks.notify;
      if (callbacks.notifyApproval) {
        workflowApprovals.onProposed(id => callbacks.notifyApproval!(id));
        externalApprovals.onProposed((id) =>
          callbacks.notifyApproval!(id).catch(() => {
            logger.warn("Could not deliver automation approval notification");
            throw new Error("Approval notification unavailable");
          }),
        );
      }
      if (!privateAccessReady) return;
      logins?.register(app, config.TORO_API_KEY!, config.TORO_PRIVATE_URL!);
      supervision?.register(app, config.TORO_API_KEY!, config.TORO_PRIVATE_URL!);
      if (tasks) registerOwner!(app, database, tasks, config.TORO_API_KEY!, config.TORO_PRIVATE_URL!);
      if (browserChat || procedures || learning) {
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
            sites,
            factory,
            procedures,
            stopAccount: logins ? (siteId, account) => logins!.stopAccount(siteId, account) : undefined,
          },
          config.TORO_API_KEY!,
          config.TORO_PRIVATE_URL!,
        );
      }
      if (logins) {
        desktop = registerDesktop(
          app,
          config.TORO_API_KEY!,
          logins,
          config.TORO_PRIVATE_URL!,
          () => !stopping && config.TORO_AUTOMATIONS_ENABLED && config.TORO_AUTOMATION_BROWSER,
        );
      }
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
        await Promise.all([dispatcher.stop(), externalApprovals.drain(), workflowApprovals.drain()]);
      } finally {
        workflowApprovals.dispose();
        active = false;
        await tasks?.close();
        await taskFixtures?.close();
        await logins?.close();
        supervision?.close();
      }
    },
  };
}
