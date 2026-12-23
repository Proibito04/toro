import { z } from "zod";
import type { ToroDatabase } from "../../db/client.js";
import { BrowserError } from "../browser/errors.js";
import type { Automation as Page, PortalSession } from "../browser/session.js";
import type { BillParameters, BrowserSession, Execution } from "../contracts.js";
import { NavigationStop } from "../navigation/budget.js";
import { AutomationConflictError } from "../store.js";
import { StagedDownloads } from "./downloads.js";
import { providerFor } from "./provider.js";
import { Recovery, type Choice, type RecoveryRequest } from "./recovery.js";
import { acceptDocument, BillRun, hasCode, type Hooks } from "./run.js";
import { LearningStop } from "./stop.js";
import { LearningStore, type Path, type Source, type WorkflowRow } from "./store.js";
import { preview } from "./validate.js";
import { buildStep, compare, TASK, workflowSchema, type ControlStep, type Selection, type Step, type Wanted } from "./workflow.js";

export { migrateLearning } from "./schema.js";
export { LearningStop } from "./stop.js";
export type { Choice, Hooks, RecoveryRequest };

export interface LearningOptions {
  /** The bill that a trusted source named for this run, for example its email. Null = none */
  requested?: (ctx: Execution) => Wanted | null;
}
type Recover = (request: RecoveryRequest) => Promise<void>;

const id = z.string().regex(/^[a-z]{3,4}_[a-f0-9]{12}$/);
const selection = z.enum(["latest", "requested"]);
const workflow = z.object({ workflowId: id }).strict();
const version = z.object({ versionId: id }).strict();
const teaching = z.object({ automationId: z.string().min(1).max(128), selection: selection.optional() }).strict();
const inputs = {
  list: z.object({}).strict(),
  inspect: z.union([workflow, version]),
  review: workflow.partial(),
  compare: z.object({ from: id, to: id }).strict(),
  preview: version,
  teach: teaching,
  learn: teaching,
  cancel: workflow,
  answer: version.extend({ selection }),
  approve: version.extend({ acceptIncompatible: z.boolean().optional() }),
  reject: version,
  rollback: workflow.extend({ versionId: id, unsafe: z.boolean().optional() }),
  pause: workflow,
  resume: workflow,
  disable: workflow,
  enable: workflow,
  policy: workflow.extend({ autoPromote: z.boolean() }),
  propose: workflow.extend({ definition: workflowSchema }),
  metrics: workflow.partial(),
};

/**
 * Gets a bill from the portal. The reviewed adapter comes first. Once the owner has approved a learned workflow,
 * that one runs instead, with no model. An agent or the owner is asked only when neither can find the way.
 */
export class Learning {
  private readonly store: LearningStore;
  private readonly downloads: StagedDownloads;

  constructor(database: ToroDatabase, root: string, private readonly options: LearningOptions = {}) {
    this.store = new LearningStore(database);
    this.downloads = new StagedDownloads(database.sqlite, root);
  }

  /** Use it instead of `session.download()`. Resolves only with this account's own bill. */
  async download(ctx: Execution, session: BrowserSession, recover: Recover, hooks: Hooks = {}): Promise<Buffer> {
    const bill = ctx.config.parameters as unknown as BillParameters;
    const provider = providerFor(bill.provider);
    if (!provider || !isScriptable(session)) return session.download(ctx.signal);
    this.sweep();
    const saved = await this.staged(ctx);
    if (saved) return saved;

    const row = this.store.workflowFor(provider, bill.account);
    const { path, versionId } = this.plan(row, ctx);
    const runId = ctx.run.id;
    this.store.saveRun(runId, row.id, versionId, path);
    const started = performance.now();
    try {
      const pdf = await this.retrieve(ctx, session, row, path, versionId, recover, hooks);
      this.store.finishRun(runId, null, performance.now() - started);
      return pdf;
    } catch (error) {
      const failure = reasonOf(error);
      if (failure === "login_required") this.store.intervened(runId);
      this.store.finishRun(runId, failure, performance.now() - started);
      throw error;
    }
  }

  /**
   * The document that an earlier attempt of this run already has, checked again, or null. Needs no browser. Throws
   * NavigationStop "unverified" when that attempt may have asked the portal and nobody knows what came of it.
   */
  async staged(ctx: Execution): Promise<Buffer | null> {
    const known = this.store.run(ctx.run.id);
    const bill = ctx.config.parameters as unknown as BillParameters;
    const provider = providerFor(bill.provider);
    if (!known?.wanted || !provider) return null;
    const document = this.downloads.open(ctx.run.id);
    if (!document) return null;
    const { account } = this.store.workflow(known.workflowId);
    const pdf = await acceptDocument({ ctx, provider, account, downloads: this.downloads }, document, known.wanted);
    ctx.guard();
    this.store.finishRun(ctx.run.id, null, 0);
    return pdf;
  }

  /** Deletes staged documents that the archive has or that no run needs any more. Every download does it too. */
  sweep(): void {
    this.downloads.sweep();
  }

  /** What the agent of a run used, from the budget. Until this is called the metrics say unknown. */
  report(runId: string, usage: { modelCalls: number; tokens?: number | null }): void {
    this.store.updateRun(runId, { modelCalls: usage.modelCalls, tokens: usage.tokens ?? null });
  }

  private plan(row: WorkflowRow, ctx: Execution): { path: Path; versionId: string | null } {
    const before = this.store.run(ctx.run.id);
    // A run keeps its version across restarts, unless the owner withdrew it
    const pinned = before?.versionId && !this.store.isRevoked(before.versionId) ? before.versionId : row.activeVersion;
    if (row.paused) return { path: "adapter", versionId: null };
    if (row.pending && row.pendingAutomation === ctx.config.id) {
      if (row.pending === "learn") return { path: "discovery", versionId: null };
      // A scheduled run must not wait for an owner who is not there
      if (ctx.run.eventKey.startsWith("manual")) return { path: "teach", versionId: null };
    }
    if (pinned) return { path: "replay", versionId: pinned };
    return { path: before?.path === "discovery" && row.recovery ? "discovery" : "adapter", versionId: null };
  }

  private async retrieve(
    ctx: Execution, session: PortalSession, row: WorkflowRow, path: Path, versionId: string | null, recover: Recover, hooks: Hooks,
  ): Promise<Buffer> {
    if (path === "adapter") {
      try {
        return await session.download(ctx.signal);
      } catch (error) {
        if (!hasCode(error, "layout_changed") || row.paused || !row.recovery) throw error;
        path = "discovery";
        this.store.updateRun(ctx.run.id, { path });
      }
    }
    return session.automate(ctx.signal, async (page) => {
      const run = this.billRun(ctx, page, row, versionId, hooks);
      await (versionId ? this.replay(run, row, versionId, recover) : this.discover(run, row, path === "teach", recover));
      return run.document!;
    });
  }

  private billRun(ctx: Execution, page: Page, row: WorkflowRow, versionId: string | null, hooks: Hooks): BillRun {
    const learned = versionId ? this.store.version(versionId).definition.selection : row.pendingSelection;
    return new BillRun({
      ctx, page, provider: providerFor(row.provider)!, account: row.account, workflowId: row.id, versionId,
      store: this.store, downloads: this.downloads, hooks, selection: learned, requested: this.options.requested?.(ctx) ?? null,
    });
  }

  private async replay(run: BillRun, row: WorkflowRow, versionId: string, recover: Recover): Promise<void> {
    const { definition } = this.store.version(versionId);
    let repaired = false;
    const repair = async (step: ControlStep) => {
      const request = new Recovery(run, false, [], step);
      if (!await request.hasChoices()) throw new BrowserError("layout_changed");
      this.store.updateRun(run.job.ctx.run.id, { path: "repair" });
      await this.ask(run, request, recover);
      repaired = true;
      return request.repaired;
    };
    const steps = await run.replay(definition.steps, row.recovery ? repair : undefined);
    if (repaired) this.learn(run, row, versionId, "repair", steps, definition.selection);
  }

  private async discover(run: BillRun, row: WorkflowRow, manual: boolean, recover: Recover): Promise<void> {
    const runId = run.job.ctx.run.id;
    const draft = manual ? null : this.store.run(runId)?.draft;
    // In a demonstration the owner shows us how to reach the bills. Discovery may take the shortcut.
    const first = manual ? "account" : "bill_history";
    const known = [...(draft ? [JSON.parse(draft) as Step[]] : []), [buildStep(`open_${first}`, first, { action: "navigate" })]];
    let steps: Step[] = [];
    for (const start of known) {
      if (steps.length) break;
      steps = await run.replay(start).catch((error) => {
        if (hasCode(error, "unexpected_page", "layout_changed")) return [];
        throw error;
      });
    }
    if (!steps.length) await run.goto("account");
    const request = new Recovery(run, manual, steps);
    await this.ask(run, request, recover);
    this.store.updateRun(runId, { draft: null });
    this.learn(run, row, row.activeVersion, request.manual ? "teach" : "discovery", request.steps, run.selection);
  }

  private async ask(run: BillRun, request: Recovery, recover: Recover): Promise<void> {
    const { ctx } = run.job;
    if (request.manual) this.store.intervened(ctx.run.id);
    // Unknown until report(): a model may be asked from here on
    else this.store.updateRun(ctx.run.id, { modelCalls: null, tokens: null });
    const refused = await recover(request).then(() => null, (error: unknown) => ({ error }));
    await request.close();
    run.assertActive();
    if (request.done()) return;
    if (request.failure) throw request.failure.error;
    throw refused ? refused.error : new LearningStop("recovery_unresolved");
  }

  /** The bill is already safe. A problem here must not lose it, so it only shows as a missing candidate. */
  private learn(run: BillRun, row: WorkflowRow, parentId: string | null, source: Source, steps: Step[], chosen: Selection | null): void {
    run.assertActive();
    try {
      const version = this.store.addCandidate(row.id, {
        parentId, source, runId: run.job.ctx.run.id, definition: { schema: 1, task: TASK, selection: chosen, steps },
        pages: run.pages.filter((page) => steps.some((step) => step.step === page.step)),
      });
      // A scheduled run may learn something while the owner's own demonstration is still to come
      if (source === "teach") this.store.endTeaching(row.id, run.job.ctx.config.id);
      else if (source === "discovery" && row.pending === "learn") this.store.setPending(row.id, null, null, null);
      if (this.store.mayPromote(row, version)) this.store.activate(version.id, "toro");
      run.job.hooks.event?.("save_candidate", "verified");
    } catch {
      run.job.hooks.event?.("save_candidate", "blocked");
    }
  }

  /** For authenticated owner surfaces. docs/learning.md lists every action, its input and its result. */
  command(action: string, input: unknown): unknown {
    const name = z.enum(Object.keys(inputs) as [keyof typeof inputs, ...(keyof typeof inputs)[]]).parse(action);
    const { store } = this;
    const show = (workflowId: string) => store.view(store.workflow(workflowId));
    const showVersion = (versionId: string) => store.versionView(store.version(versionId));
    switch (name) {
      case "list":
        inputs.list.parse(input);
        return store.workflows().map((row) => store.view(row));
      case "inspect": {
        const target = inputs.inspect.parse(input);
        if ("versionId" in target) return { ...showVersion(target.versionId), definition: store.version(target.versionId).definition };
        return { ...show(target.workflowId), versions: store.versions(target.workflowId).map((row) => store.versionView(row)) };
      }
      case "review": {
        const { workflowId } = inputs.review.parse(input);
        const rows = workflowId ? [store.workflow(workflowId)] : store.workflows();
        return rows.flatMap((row) => store.versions(row.id)).filter(({ status }) => status === "candidate" || status === "stale")
          .map((row) => store.versionView(row));
      }
      case "compare": {
        const { from, to } = inputs.compare.parse(input);
        const [a, b] = [store.version(from), store.version(to)];
        if (a.workflowId !== b.workflowId) throw new AutomationConflictError("different_workflows");
        return { from, to, changes: compare(a.definition, b.definition) };
      }
      case "preview": {
        const { definition, pages } = store.version(inputs.preview.parse(input).versionId);
        return { live: false, ...preview(definition, pages) };
      }
      case "teach":
      case "learn": {
        const { automationId, selection: chosen } = inputs[name].parse(input);
        const { provider: portal, account } = store.automationAccount(automationId);
        const provider = providerFor(portal);
        if (!provider) throw new AutomationConflictError("unsupported_provider");
        const row = store.workflowFor(provider, account);
        if (row.paused) throw new AutomationConflictError("workflow_paused");
        store.setPending(row.id, name, automationId, chosen ?? null);
        return show(row.id);
      }
      case "cancel": {
        const { workflowId } = inputs.cancel.parse(input);
        store.setPending(store.workflow(workflowId).id, null, null, null);
        return show(workflowId);
      }
      case "answer": {
        const { versionId, selection: chosen } = inputs.answer.parse(input);
        const old = store.version(versionId);
        if (old.status !== "candidate" || old.definition.selection !== null) throw new AutomationConflictError("no_open_question");
        const next = store.addCandidate(old.workflowId, { ...old, source: "answer", definition: { ...old.definition, selection: chosen } });
        store.supersede(versionId);
        return showVersion(next.id);
      }
      case "approve": {
        const { versionId, acceptIncompatible } = inputs.approve.parse(input);
        const activated = store.activate(versionId, "owner", acceptIncompatible);
        const after = show(store.version(versionId).workflowId);
        return activated ? { activated, workflow: after } : { activated, reason: "stale", workflow: after };
      }
      case "reject": {
        const { versionId } = inputs.reject.parse(input);
        store.reject(versionId);
        return showVersion(versionId);
      }
      case "rollback": {
        const { workflowId, versionId, unsafe } = inputs.rollback.parse(input);
        store.rollback(workflowId, versionId, unsafe ?? false);
        return show(workflowId);
      }
      case "pause":
      case "resume":
      case "disable":
      case "enable": {
        const { workflowId } = inputs[name].parse(input);
        if (name === "pause" || name === "resume") store.setFlag(workflowId, "paused", name === "pause");
        else store.setFlag(workflowId, "recovery", name === "enable");
        return show(workflowId);
      }
      case "policy": {
        const { workflowId, autoPromote } = inputs.policy.parse(input);
        store.setFlag(workflowId, "auto_promote", autoPromote);
        return show(workflowId);
      }
      case "propose": {
        const { workflowId, definition } = inputs.propose.parse(input);
        const { activeVersion } = store.workflow(workflowId);
        // Tested on the pages that this same definition was learned from, or on those of the active version
        const known = store.versions(workflowId).find((row) => JSON.stringify(row.definition) === JSON.stringify(definition));
        const pages = known?.pages ?? (activeVersion ? store.version(activeVersion).pages : []);
        return store.versionView(store.addCandidate(workflowId, { parentId: activeVersion, source: "proposal", definition, pages, runId: null }));
      }
      case "metrics": {
        const { workflowId } = inputs.metrics.parse(input);
        return (workflowId ? [store.workflow(workflowId)] : store.workflows()).map((row) => store.metrics(row.id));
      }
    }
  }
}

/** Test doubles and other portals have only the original download. */
const isScriptable = (session: BrowserSession): session is PortalSession => typeof (session as Partial<PortalSession>).automate === "function";

/** A short code for the metrics, never a message. */
function reasonOf(error: unknown): string {
  if (error instanceof BrowserError) return error.code;
  if (error instanceof NavigationStop) return `navigation_${error.reason}`;
  const { outcome } = (error ?? {}) as { outcome?: { result?: unknown } };
  return typeof outcome?.result === "string" && /^[a-z_]{3,40}$/.test(outcome.result) ? outcome.result : "interrupted";
}
