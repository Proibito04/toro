import { setTimeout as sleep } from "node:timers/promises";
import { BrowserError } from "../browser/errors.js";
import type { Automation, RouteName } from "../browser/session.js";
import type { Execution } from "../contracts.js";
import { NavigationStop } from "../navigation/budget.js";
import type { StagedDownloads } from "./downloads.js";
import { latest, locate, readPage, resolve, savePage, type Control, type PageModel, type SavedPage } from "./page.js";
import { verifyDocument, type Provider } from "./provider.js";
import { LearningStop } from "./stop.js";
import type { LearningStore } from "./store.js";
import { describe, leadsTo, type ControlStep, type Param, type Selection, type Step, type Wanted } from "./workflow.js";

export interface Hooks {
  /** Awaited before every step, for example while the owner has paused the run */
  boundary?: () => Promise<void>;
  event?: (step: string, outcome: "attempted" | "verified" | "blocked") => void;
}

export interface Job {
  ctx: Execution;
  page: Automation;
  provider: Provider;
  account: string;
  workflowId: string;
  /** Pinned. Null while there is none */
  versionId: string | null;
  store: LearningStore;
  downloads: StagedDownloads;
  hooks: Hooks;
  /** Null = the owner has not said which bill a workflow like this one is about */
  selection: Selection | null;
  requested: Wanted | null;
}

const CLICK_MS = 5_000;
/** A page may draw its rows a moment after it has loaded. Only then is a control really missing. */
const APPEAR_MS = 2_000;
const POLL_MS = 100;

export const hasCode = (error: unknown, ...codes: string[]) => error instanceof BrowserError && codes.includes(error.code);

/** One attempt to get one bill: reads the page, acts once and checks what came of it. */
export class BillRun {
  wanted: Wanted | null;
  selection: Selection | null;
  readonly pages: SavedPage[] = [];
  /** Set once the document has been checked */
  document: Buffer | null = null;

  constructor(readonly job: Job) {
    this.wanted = job.store.run(job.ctx.run.id)?.wanted ?? null;
    // Without a named bill there is nothing to ask the owner
    this.selection = job.selection ?? (job.requested ? null : "latest");
  }

  /** Throws when the run was cancelled, lost its lease or uses a version that the owner withdrew. */
  assertActive(): void {
    const { ctx, versionId, store } = this.job;
    ctx.signal.throwIfAborted();
    ctx.guard();
    if (versionId && store.isRevoked(versionId)) throw new LearningStop("version_revoked");
  }

  private async assertSignedIn(): Promise<void> {
    const state = await this.job.page.check();
    if (state !== "signed_in") throw new BrowserError(state === "login" ? "login_required" : "account_mismatch");
  }

  /** The page once it has loaded and shows this account. Without a route, whichever reviewed page is open. */
  async settle(route?: RouteName, timeoutMs = 15_000): Promise<PageModel> {
    const { page, provider, account } = this.job;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      this.assertActive();
      page.assertHealthy();
      // Both fail while the page is being replaced, and half a list would show the wrong bill as the newest
      const model = await page.page.waitForLoadState("domcontentloaded", { timeout: Math.max(1, deadline - Date.now()) })
        .then(() => readPage(page, provider)).catch(() => null);
      if (model?.route && (!route || model.route === route) && model.accounts.length > 0) {
        if (model.accounts.some((shown) => shown !== account)) throw new BrowserError("account_mismatch");
        this.choose(model);
        return model;
      }
      const late = Date.now() >= deadline;
      // A sign-in page is none of the reviewed ones, and nothing but the owner gets past it
      if (!model?.route || late) await this.assertSignedIn();
      if (late) throw new LearningStop("unexpected_page");
      await sleep(POLL_MS);
    }
  }

  async goto(route: RouteName): Promise<PageModel> {
    await this.job.page.goto(route);
    return this.settle(route);
  }

  /** Trusted code decides which bill this is, once per run, and before anything depends on it. */
  private choose(model: PageModel): void {
    if (this.wanted) return;
    const { requested, store, ctx } = this.job;
    if (this.selection === "latest") {
      if (model.bills.length === 0) return;
      this.wanted = latest(model);
      if (!this.wanted) throw new LearningStop("ambiguous_bill");
    } else {
      if (!requested) throw new LearningStop("missing_bill_reference");
      this.wanted = requested;
    }
    store.updateRun(ctx.run.id, { wanted: this.wanted });
  }

  /** The control of a step on the page as it is now, or null when nothing on the page matches it. */
  private async find(step: ControlStep): Promise<{ page: PageModel; control: Control | null }> {
    const { store, workflowId, ctx } = this.job;
    await this.assertSignedIn();
    const targets = [step.target, ...step.alternatives].map(describe);
    const deadline = Date.now() + APPEAR_MS;
    for (;;) {
      const page = await this.settle(step.route, step.timeoutMs);
      const found = resolve(step, page, this.wanted ?? { number: "", period: "" });
      if (found.kind === "found") {
        targets.slice(0, found.used).forEach((target) => store.located(workflowId, step.step, target, false));
        store.located(workflowId, step.step, targets[found.used], true);
        if (found.used) store.updateRun(ctx.run.id, { alternative: targets[found.used] });
        return { page, control: found.control };
      }
      if (["missing", "bill_not_found"].includes(found.kind) && Date.now() < deadline) {
        await sleep(POLL_MS);
        continue;
      }
      if (found.kind !== "missing") throw new LearningStop(found.kind);
      targets.forEach((target) => store.located(workflowId, step.step, target, false));
      return { page, control: null };
    }
  }

  /**
   * Repeats known steps in order and returns them. `repair` is asked for a step whose control is gone; it must
   * also carry the step out, and returns what to do from now on.
   */
  async replay(steps: Step[], repair?: (step: ControlStep) => Promise<ControlStep>): Promise<Step[]> {
    const done: Step[] = [];
    if (steps[0].action !== "navigate") await this.goto(steps[0].route);
    for (const step of steps) {
      await this.job.hooks.boundary?.();
      this.assertActive();
      this.job.hooks.event?.(step.step, "attempted");
      try {
        done.push(await this.repeat(step, repair));
      } catch (error) {
        this.job.hooks.event?.(step.step, "blocked");
        throw error;
      }
      this.verified(step);
    }
    return done;
  }

  private async repeat(step: Step, repair?: (step: ControlStep) => Promise<ControlStep>): Promise<Step> {
    if (step.action === "navigate") {
      await this.goto(step.route);
      return step;
    }
    const { page, control } = await this.find(step);
    if (!control) {
      if (!repair) throw new BrowserError("layout_changed");
      return repair(step);
    }
    await this.perform(step, control, page);
    return step;
  }

  /** Only a verified outcome moves the checkpoint. */
  verified(step: Step): void {
    const { ctx, store, hooks } = this.job;
    ctx.checkpoint(`learning:${step.step}`);
    store.updateRun(ctx.run.id, { lastStep: step.step });
    hooks.event?.(step.step, "verified");
  }

  /** Does one step with a control of `page`, and returns only when its outcome is verified. */
  async perform(step: ControlStep, control: Control, page: PageModel): Promise<void> {
    const { job } = this;
    const { page: browser } = job;
    this.assertActive();
    this.pages.push(savePage(step.step, page, this.wanted));
    const element = locate(browser, control);
    // Playwright presses only what is visible, still and not covered, so a refusal means nothing was pressed
    const press = () => element.click({ timeout: CLICK_MS }).catch(() => { throw new LearningStop("control_not_ready"); });
    switch (step.action) {
      case "click": {
        const moved = browser.page.waitForEvent("framenavigated", {
          predicate: (frame) => frame === browser.page.mainFrame(), timeout: step.timeoutMs,
        }).then(() => true, () => false);
        await browser.act(press);
        for (let result: boolean | undefined; result === undefined;) {
          result = await Promise.race([moved, sleep(POLL_MS)]) as boolean | undefined;
          browser.assertHealthy();
          if (result === false) throw new LearningStop("unexpected_page");
        }
        await this.settle(leadsTo(step), step.timeoutMs);
        return;
      }
      case "select":
      case "fill": {
        const value = this.value(step.input.param);
        await browser.act(async () => {
          const accepted = step.action === "select"
            ? element.selectOption(value, { timeout: CLICK_MS }).then((chosen) => chosen.includes(value))
            : element.fill(value, { timeout: CLICK_MS }).then(() => element.inputValue({ timeout: CLICK_MS })).then((shown) => shown === value);
          if (!await accepted.catch(() => false)) throw new LearningStop("input_rejected");
        });
        return;
      }
      case "download":
        // It was the named bill and not the newest one, so the owner needs no question
        if (this.selection === null && latest(page)?.number !== this.wanted?.number) this.selection = "requested";
        return this.download(step, press);
    }
  }

  private value(param: Param): string {
    if (!this.wanted) throw new LearningStop("missing_bill_reference");
    return param === "invoiceNumber" ? this.wanted.number : this.wanted.period;
  }

  private async download(step: ControlStep, press: () => Promise<void>): Promise<void> {
    const { ctx, page, downloads } = this.job;
    const id = downloads.arm(ctx.run.id);
    let asked = false;
    let bytes: Buffer | null;
    try {
      bytes = await page.document(press, step.timeoutMs, () => {
        this.assertActive();
        downloads.settle(id, "requested");
        asked = true;
      });
    } catch (error) {
      const answered = !asked || (error instanceof BrowserError && !hasCode(error, "browser_closed", "aborted"));
      if (answered && !(asked && ctx.signal.aborted)) downloads.settle(id, hasCode(error, "download_rejected") ? "rejected" : "no_effect");
      else if (!ctx.signal.aborted && !(error instanceof BrowserError)) throw new NavigationStop("unverified");
      throw error;
    }
    if (!bytes) {
      downloads.settle(id, "no_effect");
      throw new LearningStop("download_not_started");
    }
    downloads.stage(id, bytes);
    this.document = await acceptDocument(this.job, { id, bytes }, this.wanted!);
  }
}

/** The document counts only when trusted code has read its account, number and period. */
export async function acceptDocument(
  { ctx, provider, account, downloads }: Pick<Job, "ctx" | "provider" | "account" | "downloads">,
  { id, bytes }: { id: string; bytes: Buffer }, wanted: Wanted,
): Promise<Buffer> {
  try {
    await verifyDocument(bytes, provider.name, account, wanted, ctx.signal);
  } catch (error) {
    if (error instanceof BrowserError) downloads.settle(id, "rejected");
    throw error;
  }
  downloads.settle(id, "verified");
  return bytes;
}
