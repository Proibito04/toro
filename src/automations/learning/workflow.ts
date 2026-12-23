import { z } from "zod";
import type { RouteName } from "../browser/session.js";

/**
 * What Toro may learn: how to reach one bill and press its download control. Everything that decides whether the
 * result is right is fixed here, so neither a page nor an agent nor a proposal can weaken a check.
 */
export const TASK = "download_bill";
export const PARAMS = ["invoiceNumber", "billingPeriod"] as const;
export type Param = (typeof PARAMS)[number];
export type Selection = "latest" | "requested";
export type Action = "navigate" | "click" | "select" | "fill" | "download";

/** The bill this run is about, always from trusted code. */
export interface Wanted { number: string; period: string }

const MAX_ALTERNATIVES = 5;
/** Only the values of the current run fill these in. The stored name never contains them. */
const PLACEHOLDER = /\{(?:invoiceNumber|billingPeriod)\}/g;

/** False for a name that may hold private or changing data: such a control cannot be found again next month. */
export function isStableName(name: string): boolean {
  const rest = name.replace(PLACEHOLDER, "");
  return name.length <= 80 && /\p{L}/u.test(rest) && !/[{}@\p{Cc}\p{Sc}]|:\/\/|\d{3}|\d[.,]\d/u.test(rest);
}

const role = z.enum(["link", "button", "combobox", "textbox"]);
const target = z.union([
  z.object({ role, name: z.string().refine(isStableName, "unstable_name"), exact: z.literal(true) }).strict(),
  // An attribute the provider adapter trusts, for controls without a usable name
  z.object({ role, identifier: z.string().regex(/^[a-z][a-z_-]{1,39}$/) }).strict(),
]);
export type Target = z.infer<typeof target>;

const route = z.enum(["account", "bill_history"] satisfies [RouteName, ...RouteName[]]);
const common = {
  step: z.string().regex(/^[a-z][a-z_]{1,38}[a-z0-9]$/),
  route,
  requires: z.array(z.string()),
  timeoutMs: z.number().int().min(1_000).max(60_000),
  requiresAfter: z.array(z.string()),
};
const control = { target, alternatives: z.array(target).max(MAX_ALTERNATIVES) };
const recheck = { onTimeout: z.literal("recheck_page") };
const input = z.object({ param: z.enum(PARAMS) }).strict();
const scope = z.object({
  role: z.enum(["row", "listitem", "article"]),
  match: z.object({
    invoice_number: z.object({ param: z.literal("invoiceNumber") }).strict(),
    billing_period: z.object({ param: z.literal("billingPeriod") }).strict(),
  }).strict(),
  expectedMatches: z.literal(1),
}).strict();
export type ScopeRole = z.infer<typeof scope>["role"];

const step = z.discriminatedUnion("action", [
  z.object({ ...common, ...recheck, action: z.literal("navigate") }).strict(),
  z.object({ ...common, ...recheck, ...control, action: z.literal("click") }).strict(),
  z.object({ ...common, ...recheck, ...control, action: z.literal("select"), input }).strict(),
  z.object({ ...common, ...recheck, ...control, action: z.literal("fill"), input }).strict(),
  z.object({ ...common, ...control, action: z.literal("download"), scope, onTimeout: z.literal("reconcile_download") }).strict(),
]);
export type Step = z.infer<typeof step>;
export type ControlStep = Exclude<Step, { action: "navigate" }>;

export const visible = (name: RouteName) => `${name}_visible`;
/** Where a finished step must have led. */
export const leadsTo = (item: Step): RouteName | undefined =>
  route.options.find((name) => item.requiresAfter[0] === visible(name));

const requires = (item: Step) => item.action === "navigate" ? ["verified_account"] : ["verified_account", visible(item.route)];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function conditionsHold(item: Step): boolean {
  if (!same(item.requires, requires(item))) return false;
  switch (item.action) {
    case "navigate": return same(item.requiresAfter, [visible(item.route)]);
    case "click": return item.requiresAfter.length === 1 && leadsTo(item) !== undefined;
    case "select":
    case "fill": return same(item.requiresAfter, ["input_set"]);
    case "download": return same(item.requiresAfter, ["verified_pdf", "account_matches", "invoice_matches"]);
  }
}

export const workflowSchema = z.object({
  schema: z.literal(1),
  task: z.literal(TASK),
  /** Null until the owner answers which bill a run without a named invoice is about */
  selection: z.enum(["latest", "requested"]).nullable(),
  steps: z.array(step).min(1).max(12),
}).strict().superRefine(({ steps }, context) => {
  const refuse = (message: string, index: number) => context.addIssue({ code: "custom", message, path: ["steps", index] });
  let at: RouteName | undefined;
  steps.forEach((item, index) => {
    if (!conditionsHold(item)) refuse("conditions_changed", index);
    if (steps.findIndex((other) => other.step === item.step) !== index) refuse("repeated_step", index);
    if ((item.action === "download") !== (index === steps.length - 1)) refuse("download_must_be_last", index);
    if (at && item.action !== "navigate" && item.route !== at) refuse("unreachable_route", index);
    at = leadsTo(item) ?? item.route;
    if (item.action === "navigate") return;
    const all = [item.target, ...item.alternatives];
    if (new Set(all.map(describe)).size !== all.length) refuse("repeated_alternative", index);
  });
});
export type Workflow = z.infer<typeof workflowSchema>;

/** Short and stable: the metrics count by it and the owner reads it. */
export const describe = (item: Target) => `${item.role} ${"name" in item ? `"${item.name}"` : `#${item.identifier}`}`;

const TIMEOUT_MS = 15_000;

/** The only way a recorded action becomes a step: the caller says what was done, not what must be checked. */
export function buildStep(
  name: string, route: RouteName,
  done: { action: "navigate" } | { action: "click"; target: Target; to: RouteName }
    | { action: "select" | "fill"; target: Target; param: Param } | { action: "download"; target: Target; role: ScopeRole },
): Step {
  const base = { step: name, route, timeoutMs: TIMEOUT_MS };
  const page = ["verified_account", visible(route)];
  switch (done.action) {
    case "navigate":
      return { ...base, action: "navigate", requires: ["verified_account"], onTimeout: "recheck_page", requiresAfter: [visible(route)] };
    case "click":
      return { ...base, action: "click", requires: page, target: done.target, alternatives: [], onTimeout: "recheck_page", requiresAfter: [visible(done.to)] };
    case "select":
    case "fill":
      return {
        ...base, action: done.action, requires: page, target: done.target, alternatives: [],
        input: { param: done.param }, onTimeout: "recheck_page", requiresAfter: ["input_set"],
      };
    case "download":
      return {
        ...base, action: "download", requires: page,
        scope: {
          role: done.role,
          match: { invoice_number: { param: "invoiceNumber" }, billing_period: { param: "billingPeriod" } },
          expectedMatches: 1,
        },
        target: done.target, alternatives: [], onTimeout: "reconcile_download",
        requiresAfter: ["verified_pdf", "account_matches", "invoice_matches"],
      };
  }
}

/** The control that worked comes first, and the ones approved before stay as alternatives. */
export function withTarget(item: ControlStep, next: Target): ControlStep {
  const others = [item.target, ...item.alternatives].filter((other) => describe(other) !== describe(next));
  return { ...item, target: next, alternatives: others.slice(0, MAX_ALTERNATIVES) };
}

export interface Change {
  step: string;
  kind: "added" | "removed" | "target" | "alternatives" | "other";
  from: string | null;
  to: string | null;
}

export function compare(from: Workflow | null, to: Workflow): Change[] {
  const before = from?.steps ?? [];
  const changes: Change[] = [];
  if (from && from.selection !== to.selection) changes.push({ step: "selection", kind: "other", from: from.selection, to: to.selection });
  for (const item of before) {
    if (!to.steps.some((other) => other.step === item.step)) changes.push({ step: item.step, kind: "removed", from: item.action, to: null });
  }
  to.steps.forEach((item, index) => {
    const old = before.find((other) => other.step === item.step);
    if (!old) {
      changes.push({ step: item.step, kind: "added", from: null, to: item.action === "navigate" ? "navigate" : `${item.action} ${describe(item.target)}` });
      return;
    }
    if (item.action !== "navigate" && old.action !== "navigate") {
      const [was, is] = [describe(old.target), describe(item.target)];
      if (was !== is) changes.push({ step: item.step, kind: "target", from: was, to: is });
      const [had, has] = [old, item].map(({ alternatives }) => alternatives.map(describe).join(", "));
      if (had !== has) changes.push({ step: item.step, kind: "alternatives", from: had || null, to: has || null });
    }
    if (!same(withoutTargets(old), withoutTargets(item)) || before.indexOf(old) !== index) {
      changes.push({ step: item.step, kind: "other", from: old.action, to: item.action });
    }
  });
  return changes;
}

function withoutTargets(item: Step): object {
  if (item.action === "navigate") return item;
  const { target: _target, alternatives: _alternatives, ...rest } = item;
  return rest;
}

/** Only a repair that finds the same control in the same place by another name may skip the owner. */
export function changeKind(changes: Change[], first: boolean): "first" | "selector" | "workflow" {
  if (first) return "first";
  return changes.every(({ kind }) => kind === "target" || kind === "alternatives") ? "selector" : "workflow";
}
