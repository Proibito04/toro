import { randomUUID } from "node:crypto";
import type { RouteName } from "../browser/session.js";
import { classify, ROUTES } from "../browser/session.js";
import type { PointerMotion } from "../contracts.js";
import { pointer, position } from "../live/pointer.js";
import { locate, pageState, replayable, type Control, type PageModel } from "./page.js";
import { hasCode, type BillRun } from "./run.js";
import { LearningStop } from "./stop.js";
import { buildStep, describe, leadsTo, visible, withTarget, type ControlStep, type Param, type ScopeRole, type Step, type Target } from "./workflow.js";

/** `input` names the value of this bill that a filter takes. The value itself is never shown. */
export interface Choice { ref: string; role: string; name: string; action: string; input?: Param }

export interface RecoveryRequest {
  readonly mode: "discovery" | "repair";
  /** The owner asked to teach: offer the demonstration and use no model. */
  readonly manual: boolean;
  endTeaching?(reason: "return" | "discard"): void;
  /** Manual only. The pointer never presses a control; act() performs the resolved choice. */
  motion?(event: PointerMotion): Promise<void>;
  hit?(x: number, y: number): Promise<Omit<Choice, "ref"> | null>;
  /** Only what may be done now. Each call replaces the references of the one before. */
  snapshot(): Promise<{ state: string; controls: Choice[] }>;
  /** False = nothing happened that counts, and another try is safe. Throws when the run has to stop. */
  act(action: string, ref: string, input?: string): Promise<{ verified: boolean; artifact?: string }>;
  done(): boolean;
}

interface Offer { role: string; name: string; action: string; param?: Param; target?: Target; bill?: ScopeRole; route?: RouteName }

/** The page stays as it was, or moved to another reviewed page: the next snapshot shows which. */
const HARMLESS = ["unexpected_page", "control_not_ready", "input_rejected"];

/** Turns what an agent or the owner chooses into steps. Whoever chooses sees labels only, and decides no check. */
export class Recovery implements RecoveryRequest {
  readonly mode: "discovery" | "repair";
  private refs = new Map<string, Offer>();
  private state = "";
  private turn: Promise<unknown> = Promise.resolve();
  private open = true;
  private finished = false;
  /** Why the run must stop, whatever the caller makes of the error */
  failure: { error: unknown } | null = null;

  /** `failed` = repair this step only. Otherwise continue after `steps`, which are already verified. */
  constructor(private readonly run: BillRun, public manual: boolean, public steps: Step[], private failed: ControlStep | null = null) {
    this.mode = failed ? "repair" : "discovery";
  }

  done(): boolean {
    return this.finished;
  }

  endTeaching(reason: "return" | "discard"): void {
    this.run.assertActive();
    if (!this.manual || !this.open || this.finished) throw new LearningStop("recovery_unresolved");
    const { ctx, store, workflowId } = this.run.job;
    store.endTeaching(workflowId, ctx.config.id);
    this.refs.clear();
    this.manual = false;
    if (reason === "return") {
      store.updateRun(ctx.run.id, { path: "discovery", modelCalls: null, tokens: null });
    }
  }

  /** The repaired step, once done. */
  get repaired(): ControlStep {
    return this.failed!;
  }

  snapshot() {
    return this.exclusive(async () => {
      const page = await this.run.settle(this.failed?.route);
      this.state = pageState(page, this.run.wanted);
      this.refs = new Map(this.offers(page).map((offer) => [randomUUID(), offer]));
      const controls = [...this.refs].map(([ref, { role, name, action, param }]): Choice => ({ ref, role, name, action, ...(param && { input: param }) }));
      return { state: this.state, controls };
    });
  }

  motion(event: PointerMotion) {
    return this.exclusive(async () => {
      const browser = this.run.job.page;
      this.run.assertActive();
      browser.assertHealthy();
      const target = classify(new URL(browser.page.url()), browser.origin);
      if (!this.manual || this.finished || !target || !("route" in target)) throw new LearningStop("recovery_closed");
      await pointer(browser.page, event);
      browser.assertHealthy();
    });
  }

  /** Hit-test only the eligible controls, including only the requested row in a table of identical
   * buttons. An overlay, disabled button, or an element outside the approved region is a miss. */
  hit(x: number, y: number) {
    return this.exclusive(async () => {
      if (!this.manual || this.finished) return null;
      const page = await this.run.settle();
      const browser = this.run.job.page;
      const at = position(browser.page, x, y);
      const eligible = replayable(page, this.run.wanted);
      const hits = await Promise.all(eligible.map(({ control }) => locate(browser, control).evaluate((element, point) => {
        const node = element as unknown as {
          ownerDocument: { elementFromPoint(x: number, y: number): unknown };
          contains(target: unknown): boolean;
        };
        return node.contains(node.ownerDocument.elementFromPoint(point.x, point.y));
      }, at, { timeout: 1_000 }).catch(() => false)));
      const matching = eligible.filter((_, index) => hits[index]);
      if (matching.length !== 1) return null;
      const [{ control, target }] = matching;
      return { role: control.role, name: label(target), action: control.action!, input: control.param };
    });
  }

  act(action: string, ref: string, input?: string) {
    return this.exclusive(async () => {
      const offer = this.refs.get(ref);
      this.refs.clear();
      if (!offer || this.finished || offer.action !== action || offer.param !== input) return { verified: false };
      const page = await this.run.settle(this.failed?.route);
      if (pageState(page, this.run.wanted) !== this.state) return { verified: false };
      return offer.target ? this.press(offer, page) : this.look(offer, page);
    });
  }

  /** True when there is something to choose from. Otherwise asking would only spend budget. */
  async hasChoices(): Promise<boolean> {
    return (await this.snapshot()).controls.length > 0;
  }

  /** Ends the caller's access and waits for an action that has already begun, because its outcome counts. */
  async close(): Promise<void> {
    this.open = false;
    await this.turn;
    this.refs.clear();
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.turn.then(async () => {
      if (this.failure) throw this.failure.error;
      if (!this.open) throw new LearningStop("recovery_closed");
      try {
        return await work();
      } catch (error) {
        this.failure = { error };
        throw error;
      }
    });
    this.turn = turn.catch(() => {});
    return turn;
  }

  private offers(page: PageModel): Offer[] {
    const { failed } = this;
    const controls = replayable(page, this.run.wanted).map(({ control, target, bill }) => ({ control, target, bill: bill?.role }));
    const offer = ({ control, target, bill }: { control: Control; target: Target; bill?: ScopeRole }): Offer => ({
      role: control.role, name: label(target), action: control.action!, param: control.param, target, bill,
    });
    if (failed) {
      return controls.filter(({ control }) => control.action === failed.action
        && (failed.action !== "click" || control.to === leadsTo(failed))
        && (!("input" in failed) || control.param === failed.input.param)).map(offer);
    }
    const routes = (Object.keys(ROUTES) as RouteName[]).filter((route) => route !== page.route);
    return [
      ...controls.map(offer).sort((a, b) => Number(!!b.bill) - Number(!!a.bill)),
      ...routes.map((route) => ({ role: "route", name: route, action: "navigate", route })),
      { role: "condition", name: visible(page.route!), action: "wait" },
      { role: "region", name: page.route!, action: "scroll" },
    ];
  }

  /** Actions that are not part of a workflow, and opening a page by its registered name. */
  private async look(offer: Offer, page: PageModel): Promise<{ verified: boolean }> {
    const { run } = this;
    if (offer.route) {
      const step = buildStep(this.name(`open_${offer.route}`), offer.route, { action: "navigate" });
      return this.attempt(step, async () => { await run.goto(offer.route!); });
    }
    if (offer.action === "scroll") await run.job.page.act(() => run.job.page.page.mouse.wheel(0, 600));
    await new Promise((resolve) => setTimeout(resolve, 500));
    // Only a page that has something new counts as progress
    return { verified: pageState(await run.settle(page.route!), run.wanted) !== this.state };
  }

  private async press(offer: Offer, page: PageModel): Promise<{ verified: boolean; artifact?: string }> {
    const target = offer.target!;
    // Resolved again on the page as it is now, never by the old reference
    const found = replayable(page, this.run.wanted)
      .find((item) => describe(item.target) === describe(target) && item.bill?.role === offer.bill);
    if (!found) return { verified: false };
    const { control, bill } = found;
    let step: ControlStep;
    if (this.failed) {
      step = withTarget(this.failed, target);
      if (step.action === "download") step = { ...step, scope: { ...step.scope, role: bill!.role } };
    } else {
      const route = page.route!;
      step = (control.action === "click" ? buildStep(this.name(`open_${control.to}`), route, { action: "click", target, to: control.to! })
        : control.action === "download" ? buildStep("download_requested_bill", route, { action: "download", target, role: bill!.role })
          : buildStep(this.name(control.param === "invoiceNumber" ? "set_invoice_number" : "set_billing_period"), route,
            { action: control.action as "select" | "fill", target, param: control.param! })) as ControlStep;
    }
    const result = await this.attempt(step, () => this.run.perform(step, control, page));
    if (result.verified && (this.failed || step.action === "download")) {
      if (this.failed) this.failed = step;
      this.finished = true;
    }
    return { ...result, ...(result.verified && step.action === "download" && { artifact: randomUUID() }) };
  }

  private async attempt(step: Step, work: () => Promise<void>): Promise<{ verified: boolean }> {
    const { run } = this;
    try {
      await work();
    } catch (error) {
      if (step.action !== "download" && hasCode(error, ...HARMLESS)) return { verified: false };
      throw error;
    }
    if (!this.failed) {
      this.steps = withoutDetour([...this.steps, step]);
      // The owner starts again after an interruption, an agent continues
      if (!this.manual) run.job.store.updateRun(run.job.ctx.run.id, { draft: JSON.stringify(this.steps) });
      run.verified(step);
    }
    return { verified: true };
  }

  private name(base: string): string {
    const taken = (name: string) => this.steps.some((step) => step.step === name);
    if (!taken(base)) return base;
    let number = 2;
    while (taken(`${base}_${number}`)) number++;
    return `${base}_${number}`;
  }
}

/** Drops a walk that came back to a page it had already shown, unless it changed a filter on the way. */
function withoutDetour(steps: Step[]): Step[] {
  const last = steps.at(-1)!;
  const place = leadsTo(last);
  if (!place) return steps;
  for (let index = steps.length - 2; index >= 0; index--) {
    if (steps[index].action === "select" || steps[index].action === "fill") return steps;
    if (leadsTo(steps[index]) === place) return steps.slice(0, index + 1);
  }
  // Opening a page by its name needs nothing that came before
  return last.action === "navigate" ? [last] : steps;
}

/** What a model may read: the words of the label, without the places where this bill's values go. */
const label = (target: Target) => ("name" in target ? target.name.replace(/\{\w+\}/g, " ") : target.identifier.replace(/[_-]/g, " "))
  .replace(/\s+/g, " ").trim();
