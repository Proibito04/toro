import { setTimeout as sleep } from "node:timers/promises";
import { BrowserError } from "../browser/errors.js";
import type { SiteAutomation } from "../browser/session.js";
import type { Execution } from "../contracts.js";
import { NavigationStop } from "../navigation/budget.js";
import { selectLatest } from "../shared/selection.js";
import type { StagedDownloads } from "./downloads.js";
import { documentCriteria, type DocumentObjective } from "./objective.js";
import { findItem, latest, locate, readPage, resolve, savePage, type Control, type PageModel, type SavedPage } from "./page.js";
import { verifyDocument, type Provider } from "./provider.js";
import { DocumentAmbiguity, LearningStop } from "./stop.js";
import type { LearningStore } from "./store.js";
import {
  describe,
  leadsTo,
  numberParam,
  type ControlStep,
  type Param,
  type RouteName,
  type Selection,
  type Step,
  type Wanted,
} from "./workflow.js";

export interface Hooks {
  /** One authenticated owner choice for a previous tie on this exact run and step. */
  documentChoice?: string;
  /** Awaited before every step, for example while the owner has paused the run */
  boundary?: () => Promise<void>;
  event?: (step: string, outcome: "attempted" | "verified" | "blocked") => void;
}

export interface Job {
  ctx: Execution;
  page: SiteAutomation;
  provider: Provider;
  account: string;
  workflowId: string;
  /** Pinned. Null while there is none */
  versionId: string | null;
  store: LearningStore;
  downloads: StagedDownloads;
  hooks: Hooks;
  /** Null = the owner has not said which item a workflow like this one targets */
  selection: Selection | null;
  requested: Wanted | null;
  objective?: DocumentObjective | null;
}

const CLICK_MS = 5_000;
const APPEAR_MS = 2_000;
const POLL_MS = 100;

export const hasCode = (error: unknown, ...codes: string[]) => error instanceof BrowserError && codes.includes(error.code);

/** One attempt to retrieve one document: reads the page, acts once and verifies what came of it. */
export class WorkflowRun {
  wanted: Wanted | null;
  selection: Selection | null;
  readonly pages: SavedPage[] = [];
  /** Set once the document has been verified */
  document: Buffer | null = null;

  constructor(readonly job: Job) {
    this.wanted = job.store.run(job.ctx.run.id)?.wanted ?? null;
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

  /** The page once it has loaded and shows this account. Without a route, whichever approved page is open. */
  async settle(route?: RouteName, timeoutMs = 15_000): Promise<PageModel> {
    const { page, provider, account } = this.job;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      this.assertActive();
      page.assertHealthy();
      const model = await page.page
        .waitForLoadState("domcontentloaded", { timeout: Math.max(1, deadline - Date.now()) })
        .then(() => readPage(page, provider))
        .catch(() => null);
      if (model?.route && (!route || model.route === route) && model.accounts.length > 0) {
        if (model.accounts.some((shown) => shown !== account)) throw new BrowserError("account_mismatch");
        if (this.job.objective) {
          await this.assertSignedIn();
          this.assertActive();
          if (model.controls.some((control) => control.action === "download")) throw new LearningStop("ambiguous_item");
          if (provider.discoveryRoute && model.route !== provider.discoveryRoute) {
            // Menus can be taught, but a different page cannot supply candidates for this objective.
            model.items = [];
          }
        }
        this.choose(model);
        if (this.job.objective && model.items.length && this.wanted) {
          const item = findItem(model, this.wanted);
          if (typeof item === "string") throw new LearningStop(item);
          const target = this.job.objective.target;
          if (target) item.controls = item.controls.filter((control) => control.name === target);
          const downloads = item.controls.filter((control) => control.action === "download");
          if (downloads.length > 1 && new Set(downloads.map((control) => control.name)).size !== downloads.length) {
            throw new LearningStop("ambiguous_control");
          }
          if (target && downloads.length !== 1) throw new BrowserError("layout_changed");
        }
        return model;
      }
      const late = Date.now() >= deadline;
      if (!model?.route || late) await this.assertSignedIn();
      if (late) throw new LearningStop("unexpected_page");
      await sleep(POLL_MS);
    }
  }

  async goto(route: RouteName): Promise<PageModel> {
    await this.job.page.goto(route);
    return this.settle(route);
  }

  /** Trusted code decides which item to target, once per run, before anything depends on it. */
  private choose(model: PageModel): void {
    if (this.wanted) return;
    const { requested, store, ctx } = this.job;
    if (this.selection === "latest") {
      const found = selectLatest(model.items, (item) => item.period);
      if (found.kind === "not_found") return;
      const choice = this.job.objective && this.job.hooks.documentChoice;
      const label = (item: Wanted) => item.number + " (" + item.period + ")";
      if (found.kind === "selected") {
        if (choice && label(found.item) !== choice) throw new LearningStop("ambiguous_item");
        this.wanted = { number: found.item.number, period: found.item.period };
      } else {
        const tied = found.candidates;
        if (!this.job.objective || tied.length > 12 || tied.some((item) =>
          !documentCriteria.number.safeParse(item.number).success || !documentCriteria.period.safeParse(item.period).success ||
          typeof findItem(model, item) === "string")) throw new LearningStop("ambiguous_item");
        const selected = tied.find((item) => label(item) === choice);
        if (!selected) throw new DocumentAmbiguity(tied.map(label).sort());
        this.wanted = { number: selected.number, period: selected.period };
      }
    } else {
      if (!requested) throw new LearningStop("missing_item_reference");
      this.wanted = requested;
    }
    store.updateRun(ctx.run.id, { wanted: this.wanted });
  }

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
      if (["missing", "item_not_found"].includes(found.kind) && Date.now() < deadline) {
        await sleep(POLL_MS);
        continue;
      }
      if (found.kind !== "missing") throw new LearningStop(found.kind);
      targets.forEach((target) => store.located(workflowId, step.step, target, false));
      return { page, control: null };
    }
  }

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

  verified(step: Step): void {
    const { ctx, store, hooks } = this.job;
    ctx.checkpoint("learning:" + step.step.replace(/\d{4,}/g, "num"));
    store.updateRun(ctx.run.id, { lastStep: step.step });
    hooks.event?.(step.step, "verified");
  }

  async perform(step: ControlStep, control: Control, page: PageModel): Promise<void> {
    const { job } = this;
    const { page: browser } = job;
    this.assertActive();
    this.pages.push(savePage(step.step, page, this.wanted));
    const element = locate(browser, control);
    const press = () =>
      element.click({ timeout: CLICK_MS }).catch(() => {
        throw new LearningStop("control_not_ready");
      });
    switch (step.action) {
      case "click": {
        const moved = browser.page
          .waitForEvent("framenavigated", {
            predicate: (frame) => frame === browser.page.mainFrame(),
            timeout: step.timeoutMs,
          })
          .then(
            () => true,
            () => false,
          );
        await browser.act(press);
        for (let result: boolean | undefined; result === undefined; ) {
          result = (await Promise.race([moved, sleep(POLL_MS)])) as boolean | undefined;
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
          const accepted =
            step.action === "select"
              ? element.selectOption(value, { timeout: CLICK_MS }).then((chosen) => chosen.includes(value))
              : element
                  .fill(value, { timeout: CLICK_MS })
                  .then(() => element.inputValue({ timeout: CLICK_MS }))
                  .then((shown) => shown === value);
          if (!(await accepted.catch(() => false))) throw new LearningStop("input_rejected");
        });
        return;
      }
      case "download":
        if (this.selection === null && latest(page)?.number !== this.wanted?.number) this.selection = "requested";
        return this.download(step, press);
    }
  }

  private value(param: Param): string {
    if (!this.wanted) throw new LearningStop("missing_item_reference");
    return numberParam(param) ? this.wanted.number : this.wanted.period;
  }

  private async download(step: ControlStep, press: () => Promise<void>): Promise<void> {
    const { ctx, page, downloads } = this.job;
    const id = downloads.arm(ctx.run.id);
    let asked = false;
    let bytes: Buffer | null;
    try {
      bytes = await page.document(press, this.job.objective?.timeoutMs ?? step.timeoutMs, () => {
        this.assertActive();
        downloads.settle(id, "requested");
        asked = true;
      });
    } catch (error) {
      if (this.job.objective && asked && !ctx.signal.aborted && !hasCode(error, "download_rejected")) {
        // A transport failure after the request left the browser cannot prove that the site did nothing.
        throw new NavigationStop("unverified");
      }
      const answered = !asked || (error instanceof BrowserError && !hasCode(error, "browser_closed", "aborted"));
      if (answered && !(asked && ctx.signal.aborted)) {
        downloads.settle(id, hasCode(error, "download_rejected") ? "rejected" : "no_effect");
      } else if (!ctx.signal.aborted && !(error instanceof BrowserError)) {
        throw new NavigationStop("unverified");
      }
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

/** The document counts only when trusted code has verified its account, number and period. */
export async function acceptDocument(
  { ctx, provider, account, downloads }: Pick<Job, "ctx" | "provider" | "account" | "downloads">,
  { id, bytes }: { id: string; bytes: Buffer },
  wanted: Wanted,
): Promise<Buffer> {
  try {
    await verifyDocument(bytes, provider, account, wanted, ctx.signal);
  } catch (error) {
    if (error instanceof BrowserError) downloads.settle(id, "rejected");
    throw error;
  }
  downloads.settle(id, "verified");
  return bytes;
}
