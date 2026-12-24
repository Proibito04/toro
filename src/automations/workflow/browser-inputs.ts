import { z } from "zod";
import { documentCriteria, validCriteria } from "../learning/objective.js";
import { classifySiteUrl, type SiteDescriptor } from "../shared/sites.js";
import { workflowBrowser } from "./browser-runtime.js";
import { ACCOUNT_NAME, browserPlan, ROUTE_NAME, SITE_NAME, type BrowserPlan } from "./browser-scope.js";
import { WorkflowStepError, type ValidationIssue, type WorkflowActionContext, type WorkflowDefinition, type WorkflowServices } from "./types.js";

const siteId = z.string().regex(SITE_NAME);
const account = z.string().regex(ACCOUNT_NAME);
const route = z.string().regex(ROUTE_NAME);
const text = z.string().trim().min(1).max(120).regex(/^[\p{L}\p{M}\p{N} .,'’_()&-]+$/u);
const label = text.refine((value) => !/password|passphrase|pin\b|otp|one.time|secret|token|payment|credit.card|cvv/i.test(value));
const filter = z.string().trim().min(1).max(120).regex(/^[\p{L}\p{M}\p{N} .,'’_-]+$/u);
const query = z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), filter).refine((value) => Object.keys(value).length <= 8);
const folder = z.string().max(240).regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._ -]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._ -]*)*$/);
export const filename = z.string().max(180).regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._ -]*\.pdf$/i);
const scope = { siteId: siteId.optional(), account: account.optional() };

export const browserInputs = {
  "browser.open": z.object({ siteId, account, verifySignedIn: z.literal(true).optional() }).strict(),
  "browser.navigate": z.object({ ...scope, route, query: query.optional() }).strict(),
  "browser.click": z.object({
    ...scope, target: label.optional(), name: label.optional(), role: z.literal("link").optional(),
    expectedRoute: route.optional(), submit: z.literal(false).optional(),
  }).strict().refine((v) => !!v.target !== !!v.name, "Choose one exact accessible control name."),
  "browser.fill": z.object({
    ...scope, target: label.optional(), label: label.optional(), value: filter, submit: z.literal(false).optional(),
  }).strict().refine((v) => !!v.target !== !!v.label, "Choose one exact filter label."),
  "browser.download": z.object({
    ...scope, ...documentCriteria, target: label.optional(), filename: filename.optional(), saveToFolder: folder.optional(),
    timeoutMs: z.number().int().min(1000).max(60_000).optional(),
  }).strict().refine(validCriteria, "Provide both number and period only when requesting a particular document."),
  "browser.extract": z.object({
    ...scope, fields: z.array(text.refine((field) => !["__proto__", "prototype", "constructor"].includes(field)))
      .min(1).max(32).refine((fields) => new Set(fields).size === fields.length).optional(),
    instruction: z.string().trim().min(1).max(2000).optional(), format: z.enum(["text", "json", "table"]).default("text"),
  }).strict().refine((v) => !v.fields || !!v.instruction, "Provide an instruction to extract named fields."),
};

export type BrowserAction = keyof typeof browserInputs;

export function approvedRoute(site: SiteDescriptor, name: string, query?: Record<string, string>): URL {
  if (!site.routes || !Object.hasOwn(site.routes, name)) throw new BrowserErrorForPlan("unknown_route");
  const url = new URL(site.routes[name], site.origin);
  if (query) url.search = new URLSearchParams(query).toString();
  const destination = classifySiteUrl(url, site);
  if (!destination || !("route" in destination) || destination.route !== name) throw new BrowserErrorForPlan("unknown_route");
  return url;
}

const messages = {
  browser_scope: "Use one unconditional browser.open with a fixed approved site and account before the other browser steps. Use only constants or workflow parameters and one download per run.",
  account_mismatch: "Choose an approved account for this site.",
  unknown_site: "Choose a registered site with a session verifier.",
  unknown_route: "Choose a named route and query approved on this site.",
  browser_input: "Check the browser inputs. Raw selectors, submissions, and dynamic targets are unavailable.",
  filter_unavailable: "This site has no approved text filters.",
  download_unavailable: "This site requires a configured document verifier and browser learning.",
  unsafe_browser_policy: "A browser step must stop for review or fail when its result cannot be verified.",
};

class BrowserErrorForPlan extends WorkflowStepError {
  constructor(code: keyof typeof messages) {
    super(code, messages[code]);
  }
}

function inspectPlan(plan: BrowserPlan, services: WorkflowServices): ValidationIssue[] {
  const { siteId, account } = plan;
  const site = services.sites?.get(siteId);
  const runtime = workflowBrowser(services);
  const issues: ValidationIssue[] = [];
  for (const { index, step, args } of plan.steps) {
    try {
      if (!site || (!site.testOnly && !site.verifySession)) throw new BrowserErrorForPlan("unknown_site");
      if (site.accounts && !site.accounts.includes(account)) throw new BrowserErrorForPlan("account_mismatch");
      if (!Object.hasOwn(browserInputs, step.action) ||
          !browserInputs[step.action as BrowserAction].safeParse(args).success) throw new BrowserErrorForPlan("browser_input");
      if (step.onError === "continue") throw new BrowserErrorForPlan("unsafe_browser_policy");
      if (step.action === "browser.navigate") approvedRoute(site, args.route as string, args.query as Record<string, string> | undefined);
      if (step.action === "browser.click") {
        if (!site.testOnly && !args.expectedRoute) throw new BrowserErrorForPlan("unknown_route");
        if (args.expectedRoute) approvedRoute(site, args.expectedRoute as string);
      }
      if (step.action === "browser.fill" && !site.testOnly && !site.filters?.length) throw new BrowserErrorForPlan("filter_unavailable");
      if (step.action === "browser.download" && (runtime || !site.testOnly)) {
        const provider = runtime?.learning?.provider(siteId);
        if (!site.documentPattern || (runtime && !provider?.parseDocument)) throw new BrowserErrorForPlan("download_unavailable");
        if (provider && typeof args.number === "string" && !new RegExp("^(?:" + provider.number.source + ")$").test(args.number)) {
          throw new BrowserErrorForPlan("browser_input");
        }
      }
    } catch (error) {
      const problem = error instanceof BrowserErrorForPlan ? error : new BrowserErrorForPlan("browser_input");
      issues.push({ code: problem.code, message: problem.message, severity: "error", stepId: step.id, stepIndex: index });
    }
  }
  return issues;
}

/** Pure preflight, including inactive branches and static parameter references. */
export function validateBrowserWorkflow(definition: WorkflowDefinition, services: WorkflowServices): ValidationIssue[] {
  if (!definition.checklist.some((step) => step.action.startsWith("browser."))) return [];
  const plan = browserPlan({ checklist: definition.checklist, parameters: definition.parameters });
  if (!plan) return [{ code: "browser_scope", message: messages.browser_scope, severity: "error" }];
  const issues = inspectPlan(plan, services);
  if (definition.policy.onError === "continue" && plan.steps.some(({ step }) => !step.onError || step.onError === "inherit")) {
    issues.push({ code: "unsafe_browser_policy", message: messages.unsafe_browser_policy, severity: "error" });
  }
  return issues;
}

/** Confirm the resolved action is still exactly the one that the pinned revision approved. */
export function executionPlan(ctx: WorkflowActionContext, action: BrowserAction, args: Record<string, unknown>): BrowserPlan {
  const { execution } = ctx;
  if (execution) {
    const plan = browserPlan(execution.config.parameters);
    const current = plan?.steps.find(({ index }) => index === ctx.stepIndex);
    if (!plan || !current || current.step.id !== ctx.step.id || current.step.action !== action ||
        execution.config.handler !== "workflow" || execution.config.revision !== execution.run.revision) {
      throw new BrowserErrorForPlan("browser_scope");
    }
    const [issue] = inspectPlan(plan, ctx.services);
    if (issue) throw new WorkflowStepError(issue.code, issue.message);
    const parsed = browserInputs[action].parse(current.args);
    if (JSON.stringify(parsed) !== JSON.stringify(args)) throw new BrowserErrorForPlan("browser_scope");
    if (action !== "browser.open" && !Object.hasOwn(ctx.templateContext.steps, plan.steps[0].step.id)) {
      throw new BrowserErrorForPlan("browser_scope");
    }
    return plan;
  }
  // Unit-level, loopback-only adapters have no persisted execution.
  const key = ctx.runtimeState.activeBrowserKey?.split(":");
  const siteId = action === "browser.open" ? args.siteId : key?.[0];
  const account = action === "browser.open" ? args.account : key?.[1];
  if (typeof siteId !== "string" || typeof account !== "string" || !ctx.services.sites?.get(siteId)?.testOnly ||
      (args.siteId && args.siteId !== siteId) || (args.account && args.account !== account)) {
    throw new BrowserErrorForPlan("browser_scope");
  }
  return { siteId, account, steps: [] };
}
