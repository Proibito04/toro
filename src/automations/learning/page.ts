import { createHash } from "node:crypto";
import type { Locator } from "playwright";
import type { SiteAutomation } from "../browser/session.js";
import { selectCandidate, selectLatest } from "../shared/selection.js";
import { classifySiteUrl } from "../shared/sites.js";
import type { Provider } from "./provider.js";
import {
  isStableName,
  leadsTo,
  type Action,
  type ControlStep,
  type Param,
  type RouteName,
  type ScopeRole,
  type Target,
  type Wanted,
} from "./workflow.js";

/** One control of the page, as it was in one snapshot. */
export interface Control {
  /** Playwright's reference. Good only until the next snapshot, so it is never stored. */
  ref: string;
  role: Target["role"];
  /** Dynamic item values are replaced with placeholders. Null when what is left may still be private or volatile. */
  name: string | null;
  identifier: string | null;
  /** What it would do. Null = not something a learned workflow may do. */
  action: Action | null;
  to?: RouteName;
  param?: Param;
  disabled: boolean;
}
export interface ScopedItem extends Wanted {
  role: ScopeRole;
  controls: Control[];
}
export interface PageModel {
  route: RouteName | null;
  /** The account identifiers the page shows */
  accounts: string[];
  items: ScopedItem[];
  /** Controls that belong to no scoped item */
  controls: Control[];
}

interface Node {
  role?: string;
  name?: string;
  text?: string;
  url?: string;
  ref?: string;
  disabled?: boolean;
  children?: (Node | string)[];
}
type Found = Pick<Node, "url"> & { ref: string; role: Target["role"]; name: string; disabled: boolean };
export interface Outline {
  items: (Wanted & { role: ScopeRole; controls: Found[] })[];
  controls: Found[];
}

const CONTROLS: readonly string[] = ["link", "button", "combobox", "textbox"] satisfies Target["role"][];
const SCOPES: readonly string[] = ["row", "listitem", "article"] satisfies ScopeRole[];
/** A page with more controls than this is not one that somebody reviewed. */
const MAX_CONTROLS = 300;

const nodes = (item: Node): Node[] => (item.children ?? []).filter((child): child is Node => typeof child === "object");

function words(item: Node): string {
  return [item.name, item.text, ...(item.children ?? []).map((child) => (typeof child === "string" ? child : words(child)))]
    .filter(Boolean)
    .join(" ");
}

function controlsIn(item: Node): Found[] {
  const own =
    item.ref && item.role && CONTROLS.includes(item.role)
      ? [{ ref: item.ref, role: item.role as Found["role"], name: item.name ?? "", url: item.url, disabled: item.disabled === true }]
      : [];
  return [...own, ...nodes(item).flatMap(controlsIn)];
}

/**
 * Splits the readable part of the page into scoped items and page-level controls. An item is the smallest
 * row, listitem, or article that shows exactly one reference number and one period.
 */
export function outline(tree: unknown, provider: Pick<Provider, "number" | "period">): Outline {
  const result: Outline = { items: [], controls: [] };
  const only = (text: string, pattern: RegExp) => {
    const found = new Set(text.match(pattern));
    return found.size === 1 ? [...found][0] : null;
  };
  const visit = (item: Node): void => {
    const before = result.items.length;
    const outside = result.controls.length;
    const [own] = controlsIn({ ...item, children: [] });
    if (own) result.controls.push(own);
    nodes(item).forEach(visit);
    if (!item.role || !SCOPES.includes(item.role) || result.items.length > before) return;
    const text = words(item);
    const [number, period] = [only(text, provider.number), only(text, provider.period)];
    if (!number || !period) return;
    result.controls.length = outside;
    result.items.push({ role: item.role as ScopeRole, number, period, controls: controlsIn(item) });
  };
  const region = (item: Node): Node[] => (item.role === "main" ? [item] : nodes(item).flatMap(region));
  const roots = (Array.isArray(tree) ? tree : [tree]) as Node[];
  roots.flatMap(region).forEach(visit);
  return result;
}

/** Reads the whole page at one instant, so a row and its button always belong together. */
export async function readPage({ page, origin }: SiteAutomation, provider: Provider): Promise<PageModel> {
  const found = outline(await page.ariaSnapshotJSON({ mode: "ai", timeout: 10_000 }), provider);
  if (found.controls.length + found.items.flatMap((entry) => entry.controls).length > MAX_CONTROLS) {
    return { route: null, accounts: [], items: [], controls: [] };
  }
  const siteShape = {
    origin,
    routes: provider.routes,
    routeQueryPatterns: provider.routeQueryPatterns,
    documentPattern: provider.documentPattern,
  };
  const describeControl = async (item: Found, wanted: Wanted | null): Promise<Control> => {
    const dom = await page.getByRef(item.ref).evaluate(
      (element, attribute) => {
        const field = element as unknown as {
          type?: string;
          formAction: string;
          formMethod: string;
          form?: { action: string; method: string };
          getAttribute(name: string): string | null;
        };
        const form = field.type === "submit" ? field.form : undefined;
        return {
          identifier: field.getAttribute(attribute),
          field: field.getAttribute("name"),
          type: field.type,
          form: form
            ? {
                action: field.getAttribute("formaction") ? field.formAction : form.action,
                method: field.formMethod || form.method,
              }
            : null,
        };
      },
      provider.identifier,
      { timeout: 5_000 },
    );
    const name = normalize(item.name, wanted);
    const base = {
      ref: item.ref,
      role: item.role,
      disabled: item.disabled,
      name: isStableName(name) ? name : null,
      identifier: /^[a-z][a-z_-]{1,39}$/.test(dom.identifier ?? "") ? dom.identifier : null,
    };
    if (item.role === "combobox" || item.role === "textbox") {
      const param = dom.field && Object.hasOwn(provider.filters, dom.field) &&
        (item.role === "combobox" || ["text", "search"].includes(dom.type ?? ""))
        ? provider.filters[dom.field] : undefined;
      return { ...base, action: param ? (item.role === "combobox" ? "select" : "fill") : null, ...(param && { param }) };
    }
    const href = dom.form ? (dom.form.method.toLowerCase() === "post" ? null : dom.form.action) : item.url;
    if (href === undefined) return { ...base, action: wanted && item.role === "button" ? "download" : null };
    const url = href !== null && URL.canParse(href, page.url()) ? new URL(href, page.url()) : null;
    const leads = url && classifySiteUrl(url, siteShape);
    if (!leads) return { ...base, action: null };
    return "document" in leads ? { ...base, action: "download" } : { ...base, action: "click", to: leads.route };
  };
  const location = new URL(page.url());
  const destination = classifySiteUrl(location, siteShape);
  const route = destination && "route" in destination ? destination.route : null;
  const [accounts, controls, items] = await Promise.all([
    page.locator(provider.account).allTextContents(),
    Promise.all(found.controls.map((item) => describeControl(item, null))),
    Promise.all(
      found.items.map(async (entry): Promise<ScopedItem> => ({
        ...entry,
        controls: await Promise.all(entry.controls.map((item) => describeControl(item, entry))),
      })),
    ),
  ]);
  return { route, accounts: accounts.map((text) => text.trim()), items, controls };
}

function normalize(name: string, wanted: Wanted | null): string {
  const text = name.replace(/\s+/g, " ").trim();
  return wanted ? text.replaceAll(wanted.number, "{documentNumber}").replaceAll(wanted.period, "{documentPeriod}") : text;
}

export const locate = ({ page }: SiteAutomation, control: Control): Locator => page.getByRef(control.ref);

/** How to find this control again, or null when nothing about it is stable. */
export function targetOf(control: Control): Target | null {
  if (control.name) return { role: control.role, name: control.name, exact: true };
  return control.identifier ? { role: control.role, identifier: control.identifier } : null;
}

const matches = (control: Control, target: Target) =>
  control.role === target.role && ("name" in target ? control.name === target.name : control.identifier === target.identifier);

export type Resolution =
  /** `used` = 0 for the main target, n for the nth alternative */
  | { kind: "found"; control: Control; used: number }
  /** Nothing matches. The only result that a repair may follow */
  | { kind: "missing" }
  | { kind: "item_not_found" | "ambiguous_item" | "ambiguous_control" | "control_disabled" | "navigation_blocked" };

/** The target item, or why there is not exactly one. */
export function findItem(page: PageModel, wanted: Wanted): ScopedItem | "item_not_found" | "ambiguous_item" {
  const selection = selectCandidate(page.items, (entry) => entry.number === wanted.number);
  if (selection.kind === "not_found") return "item_not_found";
  if (selection.kind === "ambiguous") return "ambiguous_item";
  return selection.item.period === wanted.period ? selection.item : "ambiguous_item";
}

/**
 * Finds the one control of a step. Pure: the same code decides on the live page and on the saved pages that test a
 * new version. Never picks the first of several candidates.
 */
export function resolve(step: ControlStep, page: PageModel, wanted: Wanted): Resolution {
  let controls = page.controls;
  if (step.action === "download") {
    if (page.items.length === 0) return { kind: "missing" };
    const item = findItem(page, wanted);
    if (typeof item === "string") return { kind: item };
    if (item.role !== step.scope.role) return { kind: "missing" };
    controls = item.controls;
  }
  for (const [used, target] of [step.target, ...step.alternatives].entries()) {
    const found = selectCandidate(controls, (control) => matches(control, target));
    if (found.kind === "not_found") continue;
    if (found.kind === "ambiguous") return { kind: "ambiguous_control" };
    const control = found.item;
    if (control.action !== step.action || (step.action === "click" && control.to !== leadsTo(step)) ||
        ("input" in step && control.param !== step.input.param)) {
      return { kind: "navigation_blocked" };
    }
    return control.disabled ? { kind: "control_disabled" } : { kind: "found", control, used };
  }
  return { kind: "missing" };
}

/** The most recent period on the page, when exactly one item has it. */
export function latest(page: PageModel): Wanted | null {
  const result = selectLatest(page.items, (entry) => entry.period);
  return result.kind === "selected" ? { number: result.item.number, period: result.item.period } : null;
}

/** The same for every redraw and every order of the rows, and different as soon as a control changes. */
export function pageState(page: PageModel, wanted: Wanted | null): string {
  const line = (scopeLabel: string) => (control: Control) =>
    [scopeLabel, control.action, control.to, control.role, control.name, control.identifier, control.disabled].join("|");
  const lines = [
    ...page.controls.map(line("")),
    ...page.items.flatMap((entry) => entry.controls.map(line(entry.number === wanted?.number ? "wanted" : "other"))),
  ].sort();
  return `${page.route}:${createHash("sha256").update(JSON.stringify([lines, page.items.length])).digest("hex").slice(0, 16)}`;
}

/** What a version keeps of a page to be tested against it later: no numbers, periods, accounts or references. */
export type SavedControl = Omit<Control, "ref">;
export interface SavedPage {
  step: string;
  route: RouteName;
  items: { role: ScopeRole; wanted: boolean; controls: SavedControl[] }[];
  controls: SavedControl[];
}

export function savePage(step: string, page: PageModel, wanted: Wanted | null): SavedPage {
  const strip = ({ ref: _ref, ...control }: Control): SavedControl => (control.action ? control : { ...control, name: null });
  return {
    step,
    route: page.route!,
    items: [...page.items]
      .sort((a, b) => Number(b.number === wanted?.number) - Number(a.number === wanted?.number))
      .slice(0, 3)
      .map((entry) => ({
        role: entry.role,
        wanted: entry.number === wanted?.number,
        controls: entry.controls.map(strip),
      })),
    controls: page.controls.map(strip),
  };
}

/** Only the controls that a step could name without doubt, in the wanted item or outside every item. */
export function replayable(
  page: PageModel,
  wanted: Wanted | null,
): { control: Control; target: Target; item?: ScopedItem }[] {
  const item = wanted && findItem(page, wanted);
  const groups: { controls: Control[]; item?: ScopedItem }[] = [
    { controls: page.controls.filter((control) => control.action !== "download") },
  ];
  if (item && typeof item === "object") groups.push({ controls: item.controls, item });
  return groups.flatMap(({ controls, item: owner }) =>
    controls.flatMap((control) => {
      const target = targetOf(control);
      if (!target || !control.action || control.disabled) return [];
      if (controls.filter((other) => matches(other, target)).length !== 1) return [];
      return [{ control, target, ...(owner && { item: owner }) }];
    }),
  );
}
