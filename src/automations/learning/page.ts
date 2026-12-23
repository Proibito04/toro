import { createHash } from "node:crypto";
import type { Locator } from "playwright";
import { classify, type Automation, type RouteName, ROUTES } from "../browser/session.js";
import type { Provider } from "./provider.js";
import { isStableName, type Action, type ControlStep, type Param, type ScopeRole, type Target, type Wanted } from "./workflow.js";

/** One control of the page, as it was in one snapshot. */
export interface Control {
  /** Playwright's reference. Good only until the next snapshot, so it is never stored. */
  ref: string;
  role: Target["role"];
  /** The values of the bill are replaced with placeholders. Null when what is left may still be private or change. */
  name: string | null;
  identifier: string | null;
  /** What it would do. Null = not something a learned workflow may do. */
  action: Action | null;
  to?: RouteName;
  param?: Param;
  disabled: boolean;
}
export interface Bill extends Wanted { role: ScopeRole; controls: Control[] }
export interface PageModel {
  route: RouteName | null;
  /** The account numbers the page shows */
  accounts: string[];
  bills: Bill[];
  /** Controls that belong to no bill */
  controls: Control[];
}

interface Node { role?: string; name?: string; text?: string; url?: string; ref?: string; disabled?: boolean; children?: (Node | string)[] }
type Found = Pick<Node, "url"> & { ref: string; role: Target["role"]; name: string; disabled: boolean };
export interface Outline { bills: (Wanted & { role: ScopeRole; controls: Found[] })[]; controls: Found[] }

const CONTROLS: readonly string[] = ["link", "button", "combobox", "textbox"] satisfies Target["role"][];
const SCOPES: readonly string[] = ["row", "listitem", "article"] satisfies ScopeRole[];
/** A page with more controls than this is not one that somebody reviewed. */
const MAX_CONTROLS = 300;

const nodes = (item: Node): Node[] => (item.children ?? []).filter((child): child is Node => typeof child === "object");

function words(item: Node): string {
  return [item.name, item.text, ...(item.children ?? []).map((child) => typeof child === "string" ? child : words(child))]
    .filter(Boolean).join(" ");
}

function controlsIn(item: Node): Found[] {
  const own = item.ref && item.role && CONTROLS.includes(item.role)
    ? [{ ref: item.ref, role: item.role as Found["role"], name: item.name ?? "", url: item.url, disabled: item.disabled === true }] : [];
  return [...own, ...nodes(item).flatMap(controlsIn)];
}

/**
 * Splits the readable part of the page into bills and everything else. A bill is the smallest row, list item or
 * article that shows exactly one invoice number and one period.
 */
export function outline(tree: unknown, provider: Pick<Provider, "number" | "period">): Outline {
  const result: Outline = { bills: [], controls: [] };
  const only = (text: string, pattern: RegExp) => {
    const found = new Set(text.match(pattern));
    return found.size === 1 ? [...found][0] : null;
  };
  const visit = (item: Node): void => {
    const before = result.bills.length;
    const outside = result.controls.length;
    const [own] = controlsIn({ ...item, children: [] });
    if (own) result.controls.push(own);
    nodes(item).forEach(visit);
    if (!item.role || !SCOPES.includes(item.role) || result.bills.length > before) return;
    const text = words(item);
    const [number, period] = [only(text, provider.number), only(text, provider.period)];
    if (!number || !period) return;
    result.controls.length = outside;
    result.bills.push({ role: item.role as ScopeRole, number, period, controls: controlsIn(item) });
  };
  const region = (item: Node): Node[] => item.role === "main" ? [item] : nodes(item).flatMap(region);
  const roots = (Array.isArray(tree) ? tree : [tree]) as Node[];
  roots.flatMap(region).forEach(visit);
  return result;
}

/** Reads the whole page at one instant, so a row and its button always belong together. */
export async function readPage({ page, origin }: Automation, provider: Provider): Promise<PageModel> {
  const found = outline(await page.ariaSnapshotJSON({ mode: "ai", timeout: 10_000 }), provider);
  if (found.controls.length + found.bills.flatMap((bill) => bill.controls).length > MAX_CONTROLS) {
    return { route: null, accounts: [], bills: [], controls: [] };
  }
  const describeControl = async (item: Found, bill: Wanted | null): Promise<Control> => {
    const dom = await page.getByRef(item.ref).evaluate((element, attribute) => {
      // Toro compiles without the browser's own types
      const field = element as unknown as {
        type?: string; formAction: string; formMethod: string; form?: { action: string; method: string };
        getAttribute(name: string): string | null;
      };
      const form = field.type === "submit" ? field.form : undefined;
      return {
        identifier: field.getAttribute(attribute),
        field: field.getAttribute("name"),
        form: form ? { action: field.getAttribute("formaction") ? field.formAction : form.action, method: field.formMethod || form.method } : null,
      };
    }, provider.identifier, { timeout: 5_000 });
    const name = normalize(item.name, bill);
    const base = {
      ref: item.ref, role: item.role, disabled: item.disabled,
      name: isStableName(name) ? name : null,
      identifier: /^[a-z][a-z_-]{1,39}$/.test(dom.identifier ?? "") ? dom.identifier : null,
    };
    if (item.role === "combobox" || item.role === "textbox") {
      const param = provider.filters[dom.field ?? ""];
      return { ...base, action: param ? (item.role === "combobox" ? "select" : "fill") : null, ...(param && { param }) };
    }
    const href = dom.form ? (dom.form.method.toLowerCase() === "post" ? null : dom.form.action) : item.url;
    // A script decides what this button does. The network guard still allows it only one document, or a known page.
    if (href === undefined) return { ...base, action: bill && item.role === "button" ? "download" : null };
    const url = href !== null && URL.canParse(href, page.url()) ? new URL(href, page.url()) : null;
    const leads = url && classify(url, origin);
    if (!leads) return { ...base, action: null };
    return "document" in leads ? { ...base, action: "download" } : { ...base, action: "click", to: leads.route };
  };
  const location = new URL(page.url());
  const route = location.origin === origin
    ? (Object.keys(ROUTES) as RouteName[]).find((name) => ROUTES[name] === location.pathname) ?? null : null;
  const [accounts, controls, bills] = await Promise.all([
    page.locator(provider.account).allTextContents(),
    Promise.all(found.controls.map((item) => describeControl(item, null))),
    Promise.all(found.bills.map(async (bill): Promise<Bill> => ({
      ...bill, controls: await Promise.all(bill.controls.map((item) => describeControl(item, bill))),
    }))),
  ]);
  return { route, accounts: accounts.map((text) => text.trim()), bills, controls };
}

function normalize(name: string, bill: Wanted | null): string {
  const text = name.replace(/\s+/g, " ").trim();
  return bill ? text.replaceAll(bill.number, "{invoiceNumber}").replaceAll(bill.period, "{billingPeriod}") : text;
}

export const locate = ({ page }: Automation, control: Control): Locator => page.getByRef(control.ref);

/** How to find this control again, or null when nothing about it is stable. */
export function targetOf(control: Control): Target | null {
  if (control.name) return { role: control.role, name: control.name, exact: true };
  return control.identifier ? { role: control.role, identifier: control.identifier } : null;
}

const matches = (control: Control, target: Target) => control.role === target.role
  && ("name" in target ? control.name === target.name : control.identifier === target.identifier);

export type Resolution =
  /** `used` = 0 for the main target, n for the nth alternative */
  | { kind: "found"; control: Control; used: number }
  /** Nothing matches. The only result that a repair may follow */
  | { kind: "missing" }
  | { kind: "bill_not_found" | "ambiguous_bill" | "ambiguous_control" | "control_disabled" | "navigation_blocked" };

/** The bill, or why there is not exactly one. */
export function findBill(page: PageModel, wanted: Wanted): Bill | "bill_not_found" | "ambiguous_bill" {
  const related = page.bills.filter((bill) => bill.number === wanted.number);
  if (related.length === 0) return "bill_not_found";
  // Also when the same number appears with another period: the page contradicts itself or the request
  return related.length === 1 && related[0].period === wanted.period ? related[0] : "ambiguous_bill";
}

/**
 * Finds the one control of a step. Pure: the same code decides on the live page and on the saved pages that test a
 * new version. Never picks the first of several candidates.
 */
export function resolve(step: ControlStep, page: PageModel, wanted: Wanted): Resolution {
  let controls = page.controls;
  if (step.action === "download") {
    // Without a single readable bill the layout has changed. With others on the page, this bill is not there
    if (page.bills.length === 0) return { kind: "missing" };
    const bill = findBill(page, wanted);
    if (typeof bill === "string") return { kind: bill };
    if (bill.role !== step.scope.role) return { kind: "missing" };
    controls = bill.controls;
  }
  for (const [used, target] of [step.target, ...step.alternatives].entries()) {
    const found = controls.filter((control) => matches(control, target));
    if (found.length === 0) continue;
    if (found.length > 1) return { kind: "ambiguous_control" };
    const [control] = found;
    if (control.action !== step.action || ("input" in step && control.param !== step.input.param)) return { kind: "navigation_blocked" };
    return control.disabled ? { kind: "control_disabled" } : { kind: "found", control, used };
  }
  return { kind: "missing" };
}

/** The most recent period on the page, when exactly one bill has it. */
export function latest(page: PageModel): Wanted | null {
  const newest = page.bills.map((bill) => bill.period).sort().at(-1);
  const found = page.bills.filter((bill) => bill.period === newest);
  return found.length === 1 ? { number: found[0].number, period: found[0].period } : null;
}

/** The same for every redraw and every order of the rows, and different as soon as a control changes. */
export function pageState(page: PageModel, wanted: Wanted | null): string {
  const line = (bill: string) => (control: Control) =>
    [bill, control.action, control.to, control.role, control.name, control.identifier, control.disabled].join("|");
  const lines = [
    ...page.controls.map(line("")),
    ...page.bills.flatMap((bill) => bill.controls.map(line(bill.number === wanted?.number ? "wanted" : "other"))),
  ].sort();
  return `${page.route}:${createHash("sha256").update(JSON.stringify([lines, page.bills.length])).digest("hex").slice(0, 16)}`;
}

/** What a version keeps of a page to be tested against it later: no numbers, periods, accounts or references. */
export type SavedControl = Omit<Control, "ref">;
export interface SavedPage {
  step: string;
  route: RouteName;
  bills: { role: ScopeRole; wanted: boolean; controls: SavedControl[] }[];
  controls: SavedControl[];
}

export function savePage(step: string, page: PageModel, wanted: Wanted | null): SavedPage {
  // The name of anything else, such as a link to the owner's profile, is nobody's business
  const strip = ({ ref: _ref, ...control }: Control): SavedControl => control.action ? control : { ...control, name: null };
  return {
    step, route: page.route!,
    // Three are enough to test the order, and the wanted one is always among them
    bills: [...page.bills].sort((a, b) => Number(b.number === wanted?.number) - Number(a.number === wanted?.number)).slice(0, 3)
      .map((bill) => ({ role: bill.role, wanted: bill.number === wanted?.number, controls: bill.controls.map(strip) })),
    controls: page.controls.map(strip),
  };
}

/** Only the controls that a step could name without doubt, in the wanted bill or outside every bill. */
export function replayable(page: PageModel, wanted: Wanted | null): { control: Control; target: Target; bill?: Bill }[] {
  const bill = wanted && findBill(page, wanted);
  const groups: { controls: Control[]; bill?: Bill }[] = [{ controls: page.controls.filter((item) => item.action !== "download") }];
  if (bill && typeof bill === "object") groups.push({ controls: bill.controls, bill });
  return groups.flatMap(({ controls, bill: owner }) => controls.flatMap((control) => {
    const target = targetOf(control);
    if (!target || !control.action || control.disabled) return [];
    if (controls.filter((other) => matches(other, target)).length !== 1) return [];
    return [{ control, target, ...(owner && { bill: owner }) }];
  }));
}
