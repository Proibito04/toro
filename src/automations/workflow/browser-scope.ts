import type { Automation } from "../contracts.js";
import { resolveTemplates, containsTemplate } from "./context.js";
import { extractStepActionArgs, type WorkflowStep } from "./types.js";

export const SITE_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
export const ACCOUNT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.+@-]{0,159}$/;
export const ROUTE_NAME = /^[a-z][a-z0-9_-]{0,39}$/;

export interface BrowserPlan {
  siteId: string;
  account: string;
  steps: { index: number; step: WorkflowStep; args: Record<string, unknown> }[];
}

/**
 * The same scope is needed by the worker, the login broker after a restart, and the
 * owner controls. Resolve from the pinned definition alone. Page text, previous runs,
 * trigger data, and AI outputs can never select a site, an account, or a control.
 */
export function browserPlan(envelope: Record<string, unknown>): BrowserPlan | null {
  if (!Array.isArray(envelope.checklist)) return null;
  const parameters = envelope.parameters ?? {};
  if (typeof parameters !== "object" || Array.isArray(parameters)) return null;
  const steps: BrowserPlan["steps"] = [];
  let scope: Pick<BrowserPlan, "siteId" | "account"> | undefined;
  let downloads = 0;
  for (const [index, step] of (envelope.checklist as WorkflowStep[]).entries()) {
    if (typeof step?.action !== "string") return null;
    if (!step.action.startsWith("browser.")) continue;
    const raw = extractStepActionArgs(step, {
      inputFields: step.action === "browser.extract" ? [{ name: "instruction", type: "string", description: "" }] : [],
    });
    const { resolved: args, missingRefs } = resolveTemplates(raw, {
      parameters: parameters as Record<string, unknown>, outputs: {}, steps: {}, previous: {},
    });
    if (missingRefs.length || containsTemplate(args)) return null;
    const { siteId, account } = args;
    if (step.action === "browser.open") {
      if (scope || step.when !== undefined || args.verifySignedIn === false ||
          typeof siteId !== "string" || !SITE_NAME.test(siteId) ||
          typeof account !== "string" || !ACCOUNT_NAME.test(account)) return null;
      scope = { siteId, account };
    }
    if (!scope || (siteId !== undefined && siteId !== scope.siteId) ||
        (account !== undefined && account !== scope.account)) return null;
    // The durable learning ledger pins one document identity per run.
    if (step.action === "browser.download" && ++downloads > 1) return null;
    steps.push({ index, step, args });
  }
  return scope ? { ...scope, steps } : null;
}

export function workflowSiteAccount(config: Automation): { siteId: string; account: string } | null {
  if (config.handler !== "workflow" || config.version !== 1) return null;
  const plan = browserPlan(config.parameters);
  return plan && { siteId: plan.siteId, account: plan.account };
}
