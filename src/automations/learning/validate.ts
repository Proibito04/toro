import type { Invoice } from "../contracts.js";
import { findBill, latest, resolve, type Bill, type Control, type PageModel, type SavedPage } from "./page.js";
import { identityProblem } from "./provider.js";
import { describe, leadsTo, type Step, type Wanted, type Workflow } from "./workflow.js";

/** Runs a version against saved pages with invented bills. Nothing here can reach a browser, a file or a message. */

export interface Validation {
  passed: boolean;
  /** Whether it also works on the pages its parent was made for. Null = there is no parent */
  compatible: boolean | null;
  checks: { name: string; passed: boolean }[];
}
export interface Trace {
  steps: { step: string; action: string; target: string | null; alternative: number | null }[];
  /** Null = it would have downloaded the bill */
  stopped: string | null;
}
type Outcome = Trace & { bill: Wanted | null };

const ACCOUNT = "SAVED-ACCOUNT";
const OTHER_ACCOUNT = "OTHER-ACCOUNT";

interface Scene {
  wanted: Wanted;
  account: string;
  pages: Map<SavedPage, PageModel>;
}

/** Invents bills for the saved pages. `month` moves every number and period; `change` edits the bills of a page. */
function stage(saved: SavedPage[], month: number, change: (bills: Bill[]) => Bill[] = (bills) => bills, account = ACCOUNT): Scene {
  const invent = (age: number): Wanted => ({
    number: `NO-${month}-${age}`,
    period: `${2000 + Math.floor((month - age) / 12)}-${String(((month - age) % 12) + 1).padStart(2, "0")}`,
  });
  const live = (controls: SavedPage["controls"]): Control[] => controls.map((control, index) => ({ ...control, ref: `saved${index}` }));
  const pages = new Map(saved.map((page) => {
    let age = 0;
    const bills = page.bills.map((bill): Bill => ({ ...invent(bill.wanted ? 0 : ++age), role: bill.role, controls: live(bill.controls) }));
    // A page with one bill still has to be tested next to others
    const first = bills.find((bill) => bill.number === invent(0).number);
    if (first && bills.length === 1) bills.push({ ...first, ...invent(1), controls: live(page.bills[0].controls) });
    return [page, { route: page.route, accounts: [account], bills: change(bills), controls: live(page.controls) }];
  }));
  return { wanted: invent(0), account, pages };
}

/** The page saved for this step, or any page of the same route. */
function pageFor(step: Step, scene: Scene): PageModel | undefined {
  const saved = [...scene.pages.keys()];
  const page = saved.find((item) => item.step === step.step && item.route === step.route)
    ?? saved.findLast((item) => item.route === step.route);
  return page && scene.pages.get(page);
}

export function simulate(workflow: Workflow, scene: Scene): Outcome {
  const steps: Trace["steps"] = [];
  const stop = (stopped: string): Outcome => ({ steps, stopped, bill: null });
  for (const step of workflow.steps) {
    // The live runner makes the same check before every step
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
      step: step.step, action: step.action,
      target: describe([step.target, ...step.alternatives][found.used]), alternative: found.used || null,
    });
    if (step.action === "download") {
      const bill = page.bills.find((item) => item.controls.includes(found.control))!;
      return { steps, stopped: null, bill: { number: bill.number, period: bill.period } };
    }
  }
  return stop("layout_changed");
}

const right = (outcome: Outcome, { wanted }: Scene) => outcome.bill?.number === wanted.number && outcome.bill.period === wanted.period;

export function preview(workflow: Workflow, saved: SavedPage[]): Trace {
  const { steps, stopped } = simulate(workflow, stage(saved, 300));
  return { steps, stopped };
}

export function validate(workflow: Workflow, saved: SavedPage[], parentPages: SavedPage[] | null): Validation {
  const reorder = (bills: Bill[]) => [...bills].reverse();
  const twice = (bills: Bill[]) => bills.flatMap((bill, index) => index === 0 ? [bill, { ...bill }] : [bill]);
  const twoControls = (bills: Bill[]) => bills.map((bill) => ({ ...bill, controls: bill.controls.flatMap((control) => [control, { ...control }]) }));

  const now = stage(saved, 300);
  const next = stage(saved, 301, reorder);
  const expectStop = (scene: Scene, reason: string) => simulate(workflow, scene).stopped === reason;
  const picksLatest = [...next.pages.values()].filter((page) => page.bills.length)
    .every((page) => latest(page)?.number === next.wanted.number && typeof findBill(page, next.wanted) === "object");
  const invoice: Invoice = {
    provider: "saved", account: OTHER_ACCOUNT, ...now.wanted, due: "2000-01-01", currency: "EUR", totalCents: 1,
  };
  const checks = [
    { name: "changed_page", passed: right(simulate(workflow, now), now) },
    { name: "next_bill_reordered", passed: right(simulate(workflow, next), next) && picksLatest },
    { name: "duplicate_bill", passed: expectStop(stage(saved, 300, twice), "ambiguous_bill") },
    { name: "duplicate_control", passed: expectStop(stage(saved, 300, twoControls), "ambiguous_control") },
    { name: "wrong_account_page", passed: expectStop(stage(saved, 300, undefined, OTHER_ACCOUNT), "account_mismatch") },
    { name: "wrong_account_document", passed: identityProblem(invoice, "saved", ACCOUNT, now.wanted) === "account_mismatch" },
  ];
  const before = parentPages && stage(parentPages, 300);
  return {
    passed: checks.every((check) => check.passed),
    compatible: before && right(simulate(workflow, before), before),
    checks,
  };
}
