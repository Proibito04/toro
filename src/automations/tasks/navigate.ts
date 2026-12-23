import { BrowserError } from "../browser/errors.js";
import { OBJECTIVES } from "./planner.js";
import { isConsequential, safeLabel } from "./policy.js";
import { review, type TaskRun } from "./run.js";
import { normalize } from "./text.js";
import type { BudgetMode, Control, Objective, Page, PlannerInput, Procedure, Proposal, Provider, Step, TaskBrowser } from "./types.js";

/** Per objective. The budget of the run is the outer limit. */
const MAX_STEPS = 25;
const MAX_SAME_FAILURE = 3;

export interface Route {
  provider: Provider;
  objective: Objective;
  /** Validated by Toro. A model sees only the names. */
  inputs?: Record<string, string>;
  /** Toro's own typed check. No model and no page can declare success. */
  done(page: Page): boolean;
  procedure?: Procedure | null;
  /** Continue on the open page instead of starting from the site's home. */
  here?: boolean;
}

/** Shows the page only when it is the reviewed site and nobody has to sign in. */
export async function look(t: TaskRun, browser: TaskBrowser): Promise<Page> {
  const page = await browser.read();
  t.alive();
  if (page.signIn) {
    t.declined();
    await t.hand(browser);
    return t.ask({
      kind: "login",
      question: `Per continuare serve il tuo accesso a ${new URL(browser.origin).host} con l'account ${t.fact("_maskedAccount")}. Entra tu. Toro non registra quello che scrivi.`,
      actions: ["returned", "reject"],
    });
  }
  return page;
}

function matching(page: Page, step: Step): Control | null {
  for (const name of [step.name, ...step.alternatives ?? []]) {
    const found = page.controls.filter((control) => control.role === step.role && normalize(control.name) === normalize(name));
    if (found.length > 1) throw review("ambiguous_control");
    if (found.length === 1) return found[0];
  }
  return null;
}

function spelled(value: string, control: Control): string {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return date && control.format === "dmy" ? `${date[3]}/${date[2]}/${date[1]}` : value;
}
export function optionFor(control: Control, value: string): string | null {
  const wanted = normalize(value);
  const options = control.options ?? [];
  const exact = options.filter((option) => normalize(option) === wanted);
  const found = exact.length ? exact : options.filter((option) => normalize(option).includes(wanted));
  return found.length === 1 ? found[0] : null;
}

async function perform(browser: TaskBrowser, action: Step["action"], control: Control, value?: string): Promise<void> {
  if (action === "click") return browser.click(control.ref);
  if (value === undefined) throw new BrowserError("layout_changed");
  if (action === "fill") return browser.fill(control.ref, spelled(value, control));
  const option = optionFor(control, value);
  if (option === null) throw new BrowserError("layout_changed");
  return browser.select(control.ref, option);
}

/** Two controls that read the same are a choice nobody has made, and a saved step could not tell them apart later. */
const unambiguous = ({ role, name }: Control, all: Control[]) =>
  all.filter((other) => other.role === role && normalize(safeLabel(other.name)) === normalize(safeLabel(name))).length === 1;

/** Only what a first visit may do: read, search and open pages. */
function allowed(proposal: Proposal, page: Page, inputs: Record<string, string>): { control: Control; step: Step; value?: string } | null {
  if (proposal.action === "stuck") return null;
  const control = page.controls.find(({ ref }) => ref === proposal.ref);
  if (!control || isConsequential(control.name)) return null;
  const { role, name } = control;
  if (!unambiguous(control, page.controls)) return null;
  if (proposal.action === "click") {
    return role === "link" || role === "button" ? { control, step: { action: "click", role, name } } : null;
  }
  if (!Object.hasOwn(inputs, proposal.input) || role !== (proposal.action === "fill" ? "textbox" : "combobox")) return null;
  return { control, value: inputs[proposal.input], step: { action: proposal.action, role, name, input: proposal.input } };
}

/** Same page, same controls: a redraw with new references is not progress. */
const stateOf = (page: Page) => JSON.stringify([page.path, page.controls.map(({ role, name }) => [role, name])]);

async function propose(t: TaskRun, route: Route, mode: BudgetMode, page: Page, done: Step[], only?: Step): Promise<Proposal> {
  const { planner } = t.deps;
  if (!planner) return { action: "stuck" };
  const controls = page.controls
    .filter((control) => (!only || control.role === only.role) && unambiguous(control, page.controls))
    // Options can name every customer in a directory. Only the executor resolves a selection.
    .map(({ options: _, ...control }) => ({ ...control, name: safeLabel(control.name) }))
    .filter(({ name }) => name);
  const input: PlannerInput = {
    objective: route.objective, description: OBJECTIVES[route.objective], controls,
    inputs: only ? (only.input ? [only.input] : []) : Object.keys(route.inputs ?? {}),
    done: done.map(({ action, name }) => ({ action, name: safeLabel(name) })),
  };
  const answer = await t.charge(mode, "model", async () => {
    try {
      return await planner.next(input, t.ctx.signal);
    } catch {
      return { action: "stuck" } as const;
    }
  });
  t.alive();
  return answer;
}

/** The site defeated Toro. The owner may show the page, and Toro checks it again with the same typed test. */
async function giveUp(t: TaskRun, browser: TaskBrowser, objective: Objective): Promise<never> {
  t.event(`find_${objective}`, "blocked", "agent");
  t.declined();
  if (t.fact(`_helped.${objective}`)) throw review("page_not_verified");
  t.put(`_helped.${objective}`, true, "derived");
  await t.hand(browser);
  return t.ask({
    kind: "takeover",
    question: `Non riesco a trovare da solo la pagina giusta su ${new URL(browser.origin).host}, quindi non ho verificato nulla. Aprila tu, senza inviare niente, poi ridammi il controllo.`,
    actions: ["returned", "reject"],
  });
}

/**
 * Reaches a page that passes `done`. Known steps are replayed locally, without a model. A step whose control has
 * changed is repaired alone. Only a site without known steps is explored, and what worked is kept for this run.
 */
export async function reach(t: TaskRun, browser: TaskBrowser, route: Route): Promise<Page> {
  const { objective, inputs = {}, done } = route;
  const code = `find_${objective}`;
  const saved = route.procedure?.paths[objective];
  const mode = saved ? "repair" : "discovery";
  const memory = `_route.${objective}`;
  const known = t.fact<never>(memory) as Step[] | undefined ?? saved;
  await t.step(code);
  let page: Page;
  if (t.fact(`_helped.${objective}`)) {
    // The owner may have left the right page open. Its address is enough to come back in this run.
    const path = t.fact<string>(`_path.${objective}`);
    if (path) await browser.open(path);
    const shown = await browser.read().catch(() => null);
    if (shown && !shown.signIn && done(shown)) {
      t.put(`_path.${objective}`, shown.path, "derived");
      return shown;
    }
  }
  if (!route.here) await browser.open("/");
  page = await look(t, browser);
  const taken: Step[] = [];
  let failure = { key: "", count: 0 };
  /** A failed attempt changes nothing: the network lets no change out here. */
  const failed = (key: string) => {
    failure = failure.key === key ? { key, count: failure.count + 1 } : { key, count: 1 };
    if (failure.count >= MAX_SAME_FAILURE) throw review("no_progress");
  };
  const act = async (step: Step, control: Control, value?: string) => {
    await perform(browser, step.action, control, value);
    taken.push(step);
    failure = { key: "", count: 0 };
    page = await look(t, browser);
  };
  /** One model answer and one browser action, each charged before it starts. */
  const assisted = async (only?: Step): Promise<boolean> => {
    browser.refused();
    const proposal = await propose(t, route, mode, page, taken, only);
    if (proposal.action === "stuck") return false;
    const next = allowed(proposal, page, inputs);
    const target = "ref" in proposal ? page.controls.find(({ ref }) => ref === proposal.ref)?.name ?? "" : "";
    const key = JSON.stringify([stateOf(page), proposal.action, target]);
    if (!next || (only && (next.step.action !== only.action || next.step.input !== only.input))) {
      t.event(code, "blocked", "agent");
      failed(key);
      return true;
    }
    await t.step(code);
    t.event(code, "attempted", "agent");
    const worked = await t.charge(mode, "tool", async () => {
      try {
        await perform(browser, next.step.action, next.control, next.value);
        return true;
      } catch (error) {
        if (error instanceof BrowserError && error.code === "layout_changed") return false;
        throw error;
      }
    });
    if (!worked) {
      failed(key);
      page = await look(t, browser);
      return true;
    }
    const before = stateOf(page);
    page = await look(t, browser);
    if (next.step.action === "click" && stateOf(page) === before) {
      // The site needs to send something just to go on, and nobody has allowed that.
      if (browser.refused().length) return false;
      failed(key);
    } else failure = { key: "", count: 0 };
    taken.push(next.step);
    return true;
  };

  for (const step of known ?? []) {
    if (done(page)) break;
    await t.step(code);
    const control = matching(page, step);
    if (control && !isConsequential(control.name)) {
      await act(step, control, step.input ? inputs[step.input] : undefined);
      continue;
    }
    const count = taken.length;
    for (let tries = 0; tries < MAX_SAME_FAILURE && taken.length === count; tries++) {
      if (!await assisted(step)) return giveUp(t, browser, objective);
    }
    if (taken.length === count) throw review("repair_failed");
    t.event("repair_step", "verified", "agent");
  }
  if (saved && !done(page)) throw review("unexpected_page");

  for (let steps = 0; !done(page); steps++) {
    if (steps >= MAX_STEPS) throw review("no_progress");
    if (!await assisted()) return giveUp(t, browser, objective);
  }
  t.event(code, "verified", known ? "worker" : "agent");
  if (taken.length) t.put(memory, taken as never, "derived");
  return page;
}
