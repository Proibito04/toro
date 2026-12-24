import type { AppConfig } from "../../config/env.js";
import type { ToroDatabase } from "../../db/client.js";
import { BrowserError } from "../browser/errors.js";
import { approvedSiteDescriptor, approvedSiteProvider } from "../browser/sites.js";
import type { BrowserFactory, BrowserSession } from "../contracts.js";
import { isOwnerPause } from "../dispatcher.js";
import type { Learning } from "../learning/index.js";
import { DocumentAmbiguity } from "../learning/stop.js";
import { NavigationStop } from "../navigation/budget.js";
import { verifiedAccount } from "../navigation/owner.js";
import type { BrowserPilot } from "../navigation/pilot.js";
import type { SiteDescriptor, SiteRegistry } from "../shared/sites.js";
import type { AutomationStore } from "../store.js";
import type { Supervision } from "../supervision/index.js";
import { browserPlan, type BrowserPlan } from "./browser-scope.js";
import {
  WorkflowStepError, type WorkflowActionContext, type WorkflowBrowserHandle,
  type WorkflowRuntimeState, type WorkflowServices,
} from "./types.js";

export { workflowSiteAccount } from "./browser-scope.js";

interface Dependencies {
  config: AppConfig;
  database: ToroDatabase;
  store: AutomationStore;
  sites: SiteRegistry;
  factory?: BrowserFactory;
  pilot: BrowserPilot;
  learning?: Learning;
  supervision: () => Supervision | undefined;
}

interface Lease {
  session: WorkflowBrowserHandle;
  close(): Promise<void>;
  park?(): Promise<boolean>;
}

interface BrowserRuntime {
  database: ToroDatabase;
  pilot: BrowserPilot;
  learning?: Learning;
  supervision: Dependencies["supervision"];
}

type Services = Partial<WorkflowServices> & { workflowBrowser?: BrowserRuntime };

export function workflowBrowser(services: WorkflowServices): BrowserRuntime | undefined {
  return (services as Services).workflowBrowser;
}

function privateAccess(config: AppConfig): boolean {
  const value = config.TORO_PRIVATE_URL;
  if (!config.TORO_API_KEY?.trim() || !value || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" &&
    !url.search && !url.hash && (value === url.origin || value === url.origin + "/");
}

/** Called once per daemon. Disabled support stays visible in capabilities but cannot open a session. */
export function configureWorkflowBrowser(deps: Dependencies): Partial<WorkflowServices> {
  const { config, database, sites, factory, pilot, supervision } = deps;
  const enabled = !!factory && config.TORO_AUTOMATION_BROWSER && privateAccess(config);
  const learning = enabled && config.TORO_AUTOMATION_LEARNING ? deps.learning : undefined;
  for (const setting of config.TORO_AUTOMATION_SITES ?? []) {
    const descriptor = approvedSiteDescriptor(setting);
    sites.register(descriptor);
    const provider = approvedSiteProvider(setting, descriptor);
    if (provider) learning?.registerSite(provider);
  }
  if (learning) pilot.learner = learning;
  const services: Services = {
    sites, browserEnabled: enabled, browserFactory: enabled ? factory : undefined,
    workflowBrowser: { database, pilot, learning, supervision },
  };
  return services;
}

export function needsClarification(code: string, question: string): WorkflowStepError {
  return new WorkflowStepError(code, question, { kind: "ambiguity", question, options: ["retry"] });
}

function asBrowserError(error: unknown): Error {
  if (error instanceof WorkflowStepError || isOwnerPause(error)) return error;
  if (error instanceof NavigationStop) {
    if (error.reason === "unverified") {
      return new WorkflowStepError("unverified_download", "The earlier download could not be verified.", { kind: "uncertain" });
    }
    const code = "navigation_" + error.reason;
    return Object.assign(error, { outcome: { status: "review", result: code } });
  }
  if (error instanceof DocumentAmbiguity) {
    const question = "Several documents share the latest period. Which one should this run retrieve?";
    return new WorkflowStepError("ambiguous_item", question, { kind: "ambiguity", question, options: error.options });
  }
  if (error instanceof BrowserError) {
    const code: string = error.code;
    if (["ambiguous_item", "item_not_found", "missing_item_reference"].includes(code)) {
      return needsClarification(code, "Which document should be retrieved? Check its number and period before retrying.");
    }
    if (["ambiguous_control", "layout_changed", "unexpected_page", "control_disabled"].includes(code)) {
      return needsClarification(code, "The page changed or the control is unclear. Review the site or teach the procedure before retrying.");
    }
    if (["login_required", "portal_unavailable", "browser_busy", "aborted"].includes(code)) return error;
    return new WorkflowStepError(code, "The browser could not verify the approved account, page or document.");
  }
  // Errors from the browser, filesystem and site adapters may contain private paths, URLs or content.
  return new WorkflowStepError("browser_step_failed", "The browser step could not be verified.");
}

const leases = new WeakMap<WorkflowRuntimeState, Lease>();

export async function assertSignedIn(session: Pick<BrowserSession, "check">) {
  const status = await session.check();
  if (status !== "signed_in") throw new BrowserError(status === "login" ? "login_required" : "account_mismatch");
}

export interface BrowserStep {
  session: WorkflowBrowserHandle;
  site: SiteDescriptor;
  account: string;
  runtime?: BrowserRuntime;
}

async function acquire(ctx: WorkflowActionContext, site: SiteDescriptor, account: string): Promise<Lease> {
  const { services, execution } = ctx;
  const runtime = workflowBrowser(services);
  if (!services.sites || !services.browserFactory || services.browserEnabled === false) {
    throw new WorkflowStepError("missing_integration", "Browser sessions are unavailable.");
  }
  const config = services.sites.sessionConfig(site.siteId, account);
  const available = await services.sites.checkAvailability(site.siteId, ctx.signal);
  if (!available.available || available.origin !== config.origin) throw new BrowserError("portal_unavailable");
  ctx.guard();
  if (runtime?.pilot.logins && execution) {
    const lease = await runtime.pilot.logins.openWorkflow(execution, config);
    if (!lease) throw new BrowserError("login_required");
    return lease;
  }
  // Standalone test adapters do not need an owner login queue. Real portals always do.
  if (!site.testOnly) throw new BrowserError("browser_unavailable");
  const session: WorkflowBrowserHandle = await services.browserFactory(config, ctx.signal);
  return { session, close: () => session.close() };
}

/** Restore only a previously verified read-only route. No clicks, submissions, or downloads are repeated. */
async function restore(ctx: WorkflowActionContext, plan: BrowserPlan, session: WorkflowBrowserHandle) {
  if (["browser.open", "browser.navigate", "browser.download"].includes(ctx.step.action)) return;
  const previous = plan.steps.filter(({ index, step }) => index < ctx.stepIndex &&
    Object.hasOwn(ctx.templateContext.steps, step.id) && step.action !== "browser.extract").at(-1);
  if (!previous || previous.step.action === "browser.open") return;
  const saved = ctx.templateContext.steps[previous.step.id] as { route?: unknown } | null;
  const expected = previous.step.action === "browser.navigate" ? previous.args.route : previous.args.expectedRoute;
  if (typeof saved?.route !== "string" || saved.route !== expected ||
      !["browser.navigate", "browser.click"].includes(previous.step.action)) {
    throw needsClarification("page_state_lost", "The earlier page state cannot be restored safely. Review the run.");
  }
  const route = saved.route;
  const query = previous.args.query as Record<string, string> | undefined;
  await assertSignedIn(session);
  ctx.guard();
  if (typeof session.navigate === "function") {
    if ((await session.navigate(route, query)).route !== route) throw new BrowserError("navigation_blocked");
  } else if ("automate" in session && typeof session.automate === "function") {
    await (session as import("../browser/session.js").SiteSession).automate(ctx.signal, (page) => page.goto(route, query));
  } else throw new BrowserError("navigation_blocked");
}

/** Hold the broker's page until the engine's finally block, including across adjacent browser steps. */
export async function withBrowser<T>(
  ctx: WorkflowActionContext,
  plan: BrowserPlan,
  work: (step: BrowserStep) => Promise<T>,
): Promise<T> {
  const { execution, services, runtimeState, runId } = ctx;
  const { siteId, account } = plan;
  const key = siteId + ":" + account;
  const runtime = workflowBrowser(services);
  const pilot = runtime?.pilot;
  const event = (outcome: "attempted" | "verified" | "blocked") =>
    pilot?.event(runId, ctx.step.action.replace(".", "_"), outcome, "worker");
  let lease = leases.get(runtimeState);
  try {
    ctx.signal.throwIfAborted();
    ctx.guard();
    if (ctx.preview || execution?.run.preview || (execution && execution.config.mode !== "live")) {
      throw new BrowserError("navigation_blocked");
    }
    const site = services.sites?.require(siteId);
    if (!site || (!site.testOnly && (!runtime || !execution || !site.verifySession))) {
      throw new BrowserError("unsupported_provider");
    }
    if (pilot && execution) {
      const supervisor = runtime?.supervision();
      if (supervisor && !pilot.observer) pilot.observer = supervisor;
      await pilot.boundary(execution);
    }
    if (runtimeState.activeBrowserKey && runtimeState.activeBrowserKey !== key) throw new BrowserError("account_mismatch");
    event("attempted");
    const fresh = !lease;
    if (!lease) {
      lease = await acquire(ctx, site, account);
      const current = lease;
      leases.set(runtimeState, current);
      runtimeState.activeBrowserKey = key;
      runtimeState.browserSessions.set(key, current.session);
      runtimeState.cleanups.push(async () => {
        leases.delete(runtimeState);
        await current.close();
      });
    }
    const { session } = lease;
    if (session.origin !== site.origin) throw new BrowserError("navigation_blocked");
    if (fresh && execution) await restore(ctx, plan, session);
    await assertSignedIn(session);
    ctx.guard();
    if (fresh && runtime) verifiedAccount(runtime.database, plan);
    const result = await work({ site, session, account, runtime });
    ctx.guard();
    if (session.origin !== site.origin) throw new BrowserError("navigation_blocked");
    await assertSignedIn(session);
    ctx.guard();
    event("verified");
    return result;
  } catch (error) {
    event("blocked");
    ctx.signal.throwIfAborted();
    ctx.guard();
    if (error instanceof BrowserError && error.code === "login_required" && lease?.park) {
      if (!await lease.park()) throw needsClarification("login_interrupted", "Check the account and sign-in state before retrying.");
    }
    throw asBrowserError(error);
  }
}
