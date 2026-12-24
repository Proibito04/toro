import { z } from "zod";
import type { ToroDatabase } from "../../db/client.js";
import { BrowserError } from "../browser/errors.js";
import type { SiteAutomation, SiteSession } from "../browser/session.js";
import type { BrowserSession, Execution } from "../contracts.js";
import { NavigationStop } from "../navigation/budget.js";
import { siteAccountOf } from "../navigation/owner.js";
import { AutomationConflictError } from "../store.js";
import { StagedDownloads } from "./downloads.js";
import { documentObjective } from "./objective.js";
import { providerFor, type Provider } from "./provider.js";
import { Recovery, type Choice, type RecoveryRequest } from "./recovery.js";
import { acceptDocument, hasCode, WorkflowRun, type Hooks } from "./run.js";
import { LearningStop } from "./stop.js";
import { LearningStore, type Path, type Source, type WorkflowRow } from "./store.js";
import { preview } from "./validate.js";
import {
  buildStep,
  compare,
  TASK,
  workflowSchema,
  type ControlStep,
  type Selection,
  type Step,
  type Wanted,
} from "./workflow.js";

export { migrateLearning } from "./schema.js";
export { LearningStop } from "./stop.js";
export { registerProvider, type DocumentIdentity, type Provider } from "./provider.js";
export type { Choice, Hooks, RecoveryRequest };

export interface LearningOptions {
  /** The target item that a trusted source named for this run. Null = none. */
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
 * Executes and manages learned browser workflows for registered site adapters.
 * Replays approved workflows deterministically with no model; invokes recovery or owner teaching only on drift.
 */
export class Learning {
  private readonly store: LearningStore;
  private readonly downloads: StagedDownloads;
  private readonly providers = new Map<string, Provider>();

  /** Scope deployment adapters to this instance. Never leak a configured portal across runtimes. */
  registerSite(provider: Provider): void {
    this.providers.set(provider.name, provider);
  }

  provider(siteId: string): Provider | null {
    return this.providers.get(siteId) ?? providerFor(siteId);
  }

  constructor(database: ToroDatabase, root: string, private readonly options: LearningOptions = {}) {
    this.store = new LearningStore(database);
    this.downloads = new StagedDownloads(database.sqlite, root, { extension: ".pdf" });
  }

  /** Resolves only with a document verified against this account and target reference. */
  async download(ctx: Execution, session: BrowserSession, recover: Recover, hooks: Hooks = {}): Promise<Buffer> {
    const ref = siteAccountOf(ctx.config.parameters);
    const provider = ref ? this.provider(ref.siteId) : null;
    const objective = documentObjective(ctx.config.parameters);
    if (!ref || !provider || !isScriptable(session)) {
      if (objective || !session.download) throw new BrowserError("unsupported_provider");
      return session.download(ctx.signal);
    }
    this.sweep();
    const saved = await this.staged(ctx);
    if (saved) return saved;

    const row = this.store.workflowFor(provider, ref.account, objective?.task);
    if (objective && row.paused) throw new LearningStop("workflow_paused");
    const { path, versionId } = this.plan(row, ctx);
    const runId = ctx.run.id;
    this.store.saveRun(runId, row.id, versionId, path);
    const started = performance.now();
    try {
      const doc = await this.retrieve(ctx, session, provider, row, path, versionId, recover, hooks);
      this.store.finishRun(runId, null, performance.now() - started);
      return doc;
    } catch (error) {
      const failure = reasonOf(error);
      if (failure === "login_required") this.store.intervened(runId);
      this.store.finishRun(runId, failure, performance.now() - started);
      throw error;
    }
  }

  /**
   * Returns the verified document staged by an earlier attempt of this run, or null.
   * Throws `NavigationStop("unverified")` when an earlier request may have reached the site without saving.
   */
  async staged(ctx: Execution): Promise<Buffer | null> {
    const known = this.store.run(ctx.run.id);
    const ref = siteAccountOf(ctx.config.parameters);
    const provider = ref ? this.provider(ref.siteId) : null;
    if (!known || !provider) return null;
    const objective = documentObjective(ctx.config.parameters);
    const row = this.store.workflow(known.workflowId);
    if (row.provider !== provider.name || row.account !== ref?.account || row.adapter !== provider.revision ||
        row.task !== (objective?.task ?? TASK)) throw new BrowserError("account_mismatch");
    if (!known.wanted) return null;
    if (objective?.requested && (known.wanted.number !== objective.requested.number ||
        known.wanted.period !== objective.requested.period)) throw new LearningStop("wrong_document");
    if (row.paused && objective) throw new LearningStop("workflow_paused");
    if (known.versionId && this.store.isRevoked(known.versionId)) throw new LearningStop("version_revoked");
    const document = this.downloads.open(ctx.run.id);
    if (!document) return null;
    const { account } = row;
    const doc = await acceptDocument({ ctx, provider, account, downloads: this.downloads }, document, known.wanted);
    ctx.guard();
    this.store.finishRun(ctx.run.id, null, 0);
    return doc;
  }

  /** Deletes staged documents whose run has finished or whose artifact is archived. */
  sweep(): void {
    this.downloads.sweep();
  }

  /** Records model/token usage from NavigationBudget for learning metrics. */
  report(runId: string, usage: { modelCalls: number; tokens?: number | null }): void {
    this.store.updateRun(runId, { modelCalls: usage.modelCalls, tokens: usage.tokens ?? null });
  }

  private plan(row: WorkflowRow, ctx: Execution): { path: Path; versionId: string | null } {
    const before = this.store.run(ctx.run.id);
    const pinned = before?.versionId && !this.store.isRevoked(before.versionId) ? before.versionId : row.activeVersion;
    if (row.paused) return { path: "adapter", versionId: null };
    if (row.pending && row.pendingAutomation === ctx.config.id) {
      if (row.pending === "learn") return { path: "discovery", versionId: null };
      if (ctx.run.eventKey.startsWith("manual")) return { path: "teach", versionId: null };
    }
    if (pinned) return { path: "replay", versionId: pinned };
    return { path: before?.path === "discovery" && row.recovery ? "discovery" : "adapter", versionId: null };
  }

  private async retrieve(
    ctx: Execution,
    session: SiteSession,
    provider: Provider,
    row: WorkflowRow,
    path: Path,
    versionId: string | null,
    recover: Recover,
    hooks: Hooks,
  ): Promise<Buffer> {
    if (path === "adapter") {
      if (ctx.config.handler !== "workflow" && typeof (session as BrowserSession).download === "function") {
        try {
          return await (session as BrowserSession).download!(ctx.signal);
        } catch (error) {
          if (!hasCode(error, "layout_changed") || row.paused || !row.recovery) throw error;
          path = "discovery";
          this.store.updateRun(ctx.run.id, { path });
        }
      } else {
        if (row.paused || !row.recovery) throw new BrowserError("layout_changed");
        path = "discovery";
        this.store.updateRun(ctx.run.id, { path });
      }
    }
    return session.automate(ctx.signal, async (page) => {
      const run = this.workflowRun(ctx, page, provider, row, versionId, hooks);
      await (versionId ? this.replay(run, row, versionId, recover) : this.discover(run, provider, row, path === "teach", recover));
      return run.document!;
    });
  }

  private workflowRun(
    ctx: Execution,
    page: SiteAutomation,
    provider: Provider,
    row: WorkflowRow,
    versionId: string | null,
    hooks: Hooks,
  ): WorkflowRun {
    const objective = documentObjective(ctx.config.parameters);
    const learned = versionId ? this.store.version(versionId).definition.selection : row.pendingSelection;
    if (objective && learned && objective.selection !== learned) throw new LearningStop("selection_changed");
    return new WorkflowRun({
      ctx,
      page,
      provider,
      account: row.account,
      workflowId: row.id,
      versionId,
      store: this.store,
      downloads: this.downloads,
      hooks,
      selection: objective?.selection ?? learned,
      objective,
      requested: objective ? objective.requested : this.options.requested?.(ctx) ?? null,
    });
  }

  private async replay(run: WorkflowRun, row: WorkflowRow, versionId: string, recover: Recover): Promise<void> {
    const { definition } = this.store.version(versionId);
    let repaired = false;
    const repair = async (step: ControlStep) => {
      const request = new Recovery(run, false, [], step);
      if (!(await request.hasChoices())) throw new BrowserError("layout_changed");
      this.store.updateRun(run.job.ctx.run.id, { path: "repair" });
      await this.ask(run, request, recover);
      repaired = true;
      return request.repaired;
    };
    const steps = await run.replay(definition.steps, row.recovery ? repair : undefined);
    if (repaired) this.learn(run, row, versionId, "repair", steps, definition.selection);
  }

  private async discover(
    run: WorkflowRun,
    provider: Provider,
    row: WorkflowRow,
    manual: boolean,
    recover: Recover,
  ): Promise<void> {
    const runId = run.job.ctx.run.id;
    const draft = manual ? null : this.store.run(runId)?.draft;
    const routeNames = Object.keys(provider.routes);
    const entry = provider.entryRoute ?? routeNames[0];
    const first = manual ? entry : provider.discoveryRoute ?? entry;
    if (!first || !entry) throw new BrowserError("navigation_blocked");
    const known = [
      ...(draft ? [JSON.parse(draft) as Step[]] : []),
      [buildStep(`open_${first}`, first, { action: "navigate" })],
    ];
    let steps: Step[] = [];
    for (const start of known) {
      if (steps.length) break;
      steps = await run.replay(start).catch((error) => {
        if (hasCode(error, "unexpected_page", "layout_changed")) return [];
        throw error;
      });
    }
    if (!steps.length) await run.goto(entry);
    const request = new Recovery(run, manual, steps);
    await this.ask(run, request, recover);
    this.store.updateRun(runId, { draft: null });
    this.learn(run, row, row.activeVersion, request.manual ? "teach" : "discovery", request.steps, run.selection);
  }

  private async ask(run: WorkflowRun, request: Recovery, recover: Recover): Promise<void> {
    const { ctx } = run.job;
    if (request.manual) this.store.intervened(ctx.run.id);
    else this.store.updateRun(ctx.run.id, { modelCalls: null, tokens: null });
    const refused = await recover(request).then(
      () => null,
      (error: unknown) => ({ error }),
    );
    await request.close();
    run.assertActive();
    if (request.done()) return;
    if (request.failure) throw request.failure.error;
    throw refused ? refused.error : new LearningStop("recovery_unresolved");
  }

  private learn(
    run: WorkflowRun,
    row: WorkflowRow,
    parentId: string | null,
    source: Source,
    steps: Step[],
    chosen: Selection | null,
  ): void {
    run.assertActive();
    try {
      const version = this.store.addCandidate(row.id, {
        parentId,
        source,
        runId: run.job.ctx.run.id,
        definition: { schema: 1, task: TASK, selection: chosen, steps },
        pages: run.pages.filter((page) => steps.some((step) => step.step === page.step)),
      });
      if (source === "teach") this.store.endPending(row.id, "teach", run.job.ctx.config.id);
      else if (source === "discovery" && row.pending === "learn") this.store.endPending(row.id, "learn", run.job.ctx.config.id);
      if (this.store.mayPromote(row, version)) this.store.activate(version.id, "toro");
      run.job.hooks.event?.("save_candidate", "verified");
    } catch {
      run.job.hooks.event?.("save_candidate", "blocked");
    }
  }

  /** For authenticated owner surfaces. */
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
        if ("versionId" in target) {
          return { ...showVersion(target.versionId), definition: store.version(target.versionId).definition };
        }
        return {
          ...show(target.workflowId),
          versions: store.versions(target.workflowId).map((row) => store.versionView(row)),
        };
      }
      case "review": {
        const { workflowId } = inputs.review.parse(input);
        const rows = workflowId ? [store.workflow(workflowId)] : store.workflows();
        return rows
          .flatMap((row) => store.versions(row.id))
          .filter(({ status }) => status === "candidate" || status === "stale")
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
        const { provider: siteId, account, objective } = store.automationAccount(automationId);
        if (objective && chosen && objective.selection !== chosen) throw new AutomationConflictError("selection_changed");
        const provider = this.provider(siteId);
        if (!provider) throw new AutomationConflictError("unsupported_provider");
        const row = store.workflowFor(provider, account, objective?.task);
        if (row.paused) throw new AutomationConflictError("workflow_paused");
        store.setPending(row.id, name, automationId, objective?.selection ?? chosen ?? null);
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
        if (old.status !== "candidate" || old.definition.selection !== null) {
          throw new AutomationConflictError("no_open_question");
        }
        const next = store.addCandidate(old.workflowId, {
          ...old,
          source: "answer",
          definition: { ...old.definition, selection: chosen },
        });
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
        const known = store
          .versions(workflowId)
          .find((row) => JSON.stringify(row.definition) === JSON.stringify(definition));
        const pages = known?.pages ?? (activeVersion ? store.version(activeVersion).pages : []);
        return store.versionView(
          store.addCandidate(workflowId, {
            parentId: activeVersion,
            source: "proposal",
            definition,
            pages,
            runId: null,
          }),
        );
      }
      case "metrics": {
        const { workflowId } = inputs.metrics.parse(input);
        return (workflowId ? [store.workflow(workflowId)] : store.workflows()).map((row) => store.metrics(row.id));
      }
    }
  }
}

const isScriptable = (session: BrowserSession): session is SiteSession =>
  typeof (session as Partial<SiteSession>).automate === "function";

function reasonOf(error: unknown): string {
  if (error instanceof BrowserError) return error.code;
  if (error instanceof NavigationStop) return `navigation_${error.reason}`;
  const { outcome } = (error ?? {}) as { outcome?: { result?: unknown } };
  return typeof outcome?.result === "string" && /^[a-z_]{3,40}$/.test(outcome.result) ? outcome.result : "interrupted";
}
