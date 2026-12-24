import { findItem, latest, resolve, type Control, type PageModel, type SavedPage, type ScopedItem } from "./page.js";
import { identityProblem, type DocumentIdentity } from "./provider.js";
import { describe, leadsTo, type Step, type Wanted, type Workflow } from "./workflow.js";

/** Runs a version against saved pages with synthetic items. Nothing here can reach a browser, a file or a message. */

export interface Validation {
  passed: boolean;
  /** Whether it also works on the pages its parent was made for. Null = there is no parent */
  compatible: boolean | null;
  checks: { name: string; passed: boolean }[];
}
export interface Trace {
  steps: { step: string; action: string; target: string | null; alternative: number | null }[];
  /** Null = it would have downloaded the document */
  stopped: string | null;
}
type Outcome = Trace & { item: Wanted | null };

const ACCOUNT = "SAVED-ACCOUNT";
const OTHER_ACCOUNT = "OTHER-ACCOUNT";

interface Scene {
  wanted: Wanted;
  account: string;
  pages: Map<SavedPage, PageModel>;
}

/** Synthesizes items for saved pages. `month` shifts numbers and periods; `change` transforms items for edge cases. */
function stage(
  saved: SavedPage[],
  month: number,
  change: (items: ScopedItem[]) => ScopedItem[] = (items) => items,
  account = ACCOUNT,
): Scene {
  const invent = (age: number): Wanted => ({
    number: `NO-${month}-${age}`,
    period: `${2000 + Math.floor((month - age) / 12)}-${String(((month - age) % 12) + 1).padStart(2, "0")}`,
  });
  const live = (controls: SavedPage["controls"]): Control[] =>
    controls.map((control, index) => ({ ...control, ref: `saved${index}` }));
  const pages = new Map(
    saved.map((page) => {
      let age = 0;
      const sourceItems = page.items ?? [];
      const items = sourceItems.map(
        (entry): ScopedItem => ({ ...invent(entry.wanted ? 0 : ++age), role: entry.role, controls: live(entry.controls) }),
      );
      const first = items.find((entry) => entry.number === invent(0).number);
      if (first && items.length === 1) items.push({ ...first, ...invent(1), controls: live(sourceItems[0].controls) });
      return [page, { route: page.route, accounts: [account], items: change(items), controls: live(page.controls) }];
    }),
  );
  return { wanted: invent(0), account, pages };
}

function pageFor(step: Step, scene: Scene): PageModel | undefined {
  const saved = [...scene.pages.keys()];
  const page =
    saved.find((item) => item.step === step.step && item.route === step.route) ??
    saved.findLast((item) => item.route === step.route);
  return page && scene.pages.get(page);
}

export function simulate(workflow: Workflow, scene: Scene): Outcome {
  const steps: Trace["steps"] = [];
  const stop = (stopped: string): Outcome => ({ steps, stopped, item: null });
  for (const step of workflow.steps) {
    if (scene.account !== ACCOUNT) return stop("account_mismatch");
    if (step.action === "navigate") {
      steps.push({ step: step.step, action: step.action, target: null, alternative: null });
      continue;
    }
    const page = pageFor(step, scene);
    if (!page) return stop("no_saved_page");
    const found = resolve(step, page, scene.wanted);
    if (found.kind !== "found") return stop(found.kind === "missing" ? "layout_changed" : found.kind);
    if (step.action === "click" && found.control.to !== leadsTo(step)) return stop("unexpected_page");
    steps.push({
      step: step.step,
      action: step.action,
      target: describe([step.target, ...step.alternatives][found.used]),
      alternative: found.used || null,
    });
    if (step.action === "download") {
      const item = page.items.find((entry) => entry.controls.includes(found.control))!;
      return { steps, stopped: null, item: { number: item.number, period: item.period } };
    }
  }
  return stop("layout_changed");
}

const right = (outcome: Outcome, { wanted }: Scene) =>
  outcome.item?.number === wanted.number && outcome.item.period === wanted.period;

export function preview(workflow: Workflow, saved: SavedPage[]): Trace {
  const { steps, stopped } = simulate(workflow, stage(saved, 300));
  return { steps, stopped };
}

export function validate(workflow: Workflow, saved: SavedPage[], parentPages: SavedPage[] | null): Validation {
  const reorder = (items: ScopedItem[]) => [...items].reverse();
  const twice = (items: ScopedItem[]) => items.flatMap((entry, index) => (index === 0 ? [entry, { ...entry }] : [entry]));
  const twoControls = (items: ScopedItem[]) =>
    items.map((entry) => ({ ...entry, controls: entry.controls.flatMap((control) => [control, { ...control }]) }));

  const now = stage(saved, 300);
  const next = stage(saved, 301, reorder);
  const expectStop = (scene: Scene, reason: string) => simulate(workflow, scene).stopped === reason;
  const picksLatest = [...next.pages.values()]
    .filter((page) => page.items.length)
    .every((page) => latest(page)?.number === next.wanted.number && typeof findItem(page, next.wanted) === "object");
  const doc: DocumentIdentity = {
    provider: "saved",
    account: OTHER_ACCOUNT,
    ...now.wanted,
  };
  const checks = [
    { name: "changed_page", passed: right(simulate(workflow, now), now) },
    { name: "next_item_reordered", passed: right(simulate(workflow, next), next) && picksLatest },
    { name: "duplicate_item", passed: expectStop(stage(saved, 300, twice), "ambiguous_item") },
    { name: "duplicate_control", passed: expectStop(stage(saved, 300, twoControls), "ambiguous_control") },
    { name: "wrong_account_page", passed: expectStop(stage(saved, 300, undefined, OTHER_ACCOUNT), "account_mismatch") },
    { name: "wrong_account_document", passed: identityProblem(doc, "saved", ACCOUNT, now.wanted) === "account_mismatch" },
  ];
  const before = parentPages && stage(parentPages, 300);
  return {
    passed: checks.every((check) => check.passed),
    compatible: before && right(simulate(workflow, before), before),
    checks,
  };
}
