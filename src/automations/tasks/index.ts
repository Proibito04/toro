import { z } from "zod";
import type { ToroDatabase } from "../../db/client.js";
import { BrowserError } from "../browser/errors.js";
import type { Execution, Handler, Outcome, Run, RunStatus, RunStore } from "../contracts.js";
import { NavigationStop } from "../navigation/budget.js";
import { PAUSED_RESULT } from "../supervision/schema.js";
import { dependents, FIELDS, labelOf, parseField } from "./fields.js";
import { fixtureDependencies } from "./fixtures.js";
import { parseIntent, parseReply } from "./intent.js";
import { invoice } from "./invoice.js";
import { TaskLedger, type Effect, type Task } from "./ledger.js";
import { outcomeOf, TaskRun, view, type Host } from "./run.js";
import { support } from "./support.js";
import { summarize } from "./summary.js";
import { travel } from "./travel.js";
import {
  Stop, TaskChanged, TaskError, type Dependencies, type Hooks, type Provider, type TaskBrowser, type TaskKind,
  type TaskView, type Value,
} from "./types.js";

export { migrateTasks } from "./schema.js";
export { createTaskBrowser, type TaskBrowserOptions } from "./browser.js";
export { createTaskFixtures, type TaskFixtures } from "./fixtures.js";
export { redactTask, STEP_LABELS } from "./summary.js";
export { TaskError } from "./types.js";
export type { Dependencies, Hooks, TaskBrowser, TaskView } from "./types.js";

export const taskDefinition: Omit<Handler, "execute"> = {
  name: "browser_task", version: 1, schema: z.object({}).strict(), triggers: ["manual"],
};
const AUTOMATION_NAME = "Attività nel browser";

/** Never reachable from MCP, a chat message or a bulk confirmation. */
export const OWNER_DECISIONS = ["approve", "accept_review"] as const;

const FLOWS: Record<TaskKind, (run: TaskRun) => Promise<Outcome>> = { travel, support, invoice };

/** Same limits as a sign-in for a bill */
const HANDOFF_MS = 30 * 60_000;
const TICK_MS = 1_000;
/** Looks at the provider's history before Toro says that it cannot know */
const MAX_CHECKS = 3;
const MAX_RESTARTS = 4;

const OPEN: readonly RunStatus[] = ["queued", "running", "waiting_for_login", "waiting_for_approval", "review"];
const WAITING: readonly RunStatus[] = ["waiting_for_login", "waiting_for_approval"];
/** May have reached the provider. A permitted draft is not a submission. */
const committed = (effect: Effect) => effect.kind !== "remote_draft" && ["claimed", "verified", "uncertain"].includes(effect.state);

const inputs = {
  answer: z.union([
    z.object({ text: z.string().trim().min(1).max(4000) }).strict(),
    z.object({ values: z.record(z.unknown()).refine((values) => Object.keys(values).length > 0 && Object.keys(values).length <= 40) }).strict(),
  ]),
  choose: z.object({ option: z.string().min(1).max(200) }).strict(),
  approve: z.object({ effectId: z.string().max(200), hash: z.string().length(64) }).strict(),
  accept_review: z.object({ checkpoint: z.string().max(100) }).strict(),
  reject: z.object({}).strict(),
  keep_draft: z.object({}).strict(),
  returned: z.object({}).strict(),
};
type Action = keyof typeof inputs;

interface Held {
  runId: string;
  provider: Provider;
  browser: TaskBrowser;
  /** "ready" once the owner is done and the worker may take it */
  phase: "owner" | "ready";
  until: number;
}

/**
 * Turns the owner's request into one durable run and carries it to verified evidence. The run ledger decides who works
 * and when; this adds what the task knows, what the owner approved and what has left Toro.
 */
export class BrowserTasks implements Host {
  private readonly ledger: TaskLedger;
  private readonly deps: Dependencies;
  private readonly ownFixtures?: { close(): Promise<void> };
  /** The one browser of a task that is open between two attempts */
  private held: Held | null = null;
  /** The run whose attempt has a browser now */
  private using: string | null = null;
  private timer?: NodeJS.Timeout;
  private closing: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly database: ToroDatabase, private readonly store: RunStore, private readonly hooks: Hooks,
    dependencies: Partial<Dependencies> = {},
  ) {
    const fixtures = fixtureDependencies(dependencies);
    this.deps = fixtures.dependencies;
    this.ownFixtures = fixtures;
    this.ledger = new TaskLedger(database, () => this.deps.now());
  }

  canHandle(text: string): boolean {
    return parseIntent(text) !== null;
  }

  intake(text: string, requestId: string) {
    if (!/^[\w:.-]{1,200}$/.test(requestId)) throw new TaskError(422, "Identificativo della richiesta non valido.");
    const { runId, duplicate } = this.ledger.write(() => {
      const existing = this.ledger.runOf(requestId);
      if (existing) return { runId: existing, duplicate: true };
      const intent = parseIntent(text);
      if (!intent) throw new TaskError(422, "Posso occuparmi di biglietti, richieste di assistenza e fatture. Riformula la richiesta.");
      const config = this.automation();
      const run = this.store.admit(config.id, config.revision, `task:${requestId}`);
      this.ledger.create(run.id, requestId, intent.kind, text.normalize("NFC").trim(), intent.facts);
      return { runId: run.id, duplicate: false };
    });
    if (!duplicate) this.hooks.event(runId, "accepted", "verified", "owner");
    const { kind, revision, status, summary } = this.inspect(runId);
    return { runId, duplicate, kind, revision, status, summary };
  }

  /** One automation holds every task. A paused one refuses new requests, which makes it the owner's switch. */
  private automation() {
    const existing = this.store.list().find(({ handler, retired }) => handler === taskDefinition.name && !retired);
    if (existing) {
      if (!existing.enabled || existing.mode !== "live") throw new TaskError(409, "Le attività nel browser sono in pausa.");
      return existing;
    }
    const created = this.store.create({
      name: AUTOMATION_NAME, handler: taskDefinition.name, version: taskDefinition.version, parameters: {},
      trigger: { kind: "manual" }, mode: "live",
    }, null);
    return this.store.setState(created.id, created.revision, "resume");
  }

  inspect(runId: string): TaskView {
    const task = this.ledger.get(runId);
    const run = this.store.run(runId);
    const effects = this.ledger.effects(runId);
    const facts = this.ledger.facts(runId);
    // Read the state again: the stored question may be older than the decision
    const pending = task.pending && WAITING.includes(run.status) ? task.pending : null;
    const current = pending?.effect && effects.find(({ id }) => id === pending.effect!.id);
    const steps = facts.filter(({ name }) => name.startsWith("_route.")).reduce((sum, { value }) => sum + (value as Value[]).length, 0);
    return {
      runId, kind: task.kind, goal: task.goal, revision: task.revision, status: run.status, result: run.result, phase: task.phase,
      summary: summarize(task, run, facts, effects),
      facts: facts.filter(({ name }) => !name.startsWith("_")).map((fact) => ({ ...fact, label: labelOf(task.kind, fact.name) })),
      pending: pending && { ...pending, ...(current && { effect: view(current) }) },
      effects: effects.map(view), reviews: this.ledger.reviews(runId), outcome: task.outcome,
      workflow: { available: run.status === "succeeded" && steps > 0, steps },
    };
  }

  /** A document of this task, such as a ticket. For the owner's private surfaces only. */
  document(runId: string, id: string): { name: string; bytes: Buffer } {
    const document = this.ledger.document(runId, id);
    if (!document) throw new TaskError(404, "Documento non trovato.");
    return document;
  }

  respond(runId: string, revision: number, action: string, input: unknown): TaskView {
    if (!Object.hasOwn(inputs, action)) throw new TaskError(422, "Azione non prevista.");
    const parsed = inputs[action as Action].safeParse(input ?? {});
    if (!parsed.success) throw new TaskError(422, "I dati inviati non sono validi.");
    const expired = this.ledger.write(() => {
      const task = this.ledger.get(runId);
      const run = this.store.run(runId);
      if (task.revision !== revision) throw new TaskError(409, "La richiesta è cambiata. Ricontrolla i dati aggiornati.");
      if (!OPEN.includes(run.status)) throw new TaskError(409, "Questa attività è già conclusa.");
      if (run.status === "running" && task.pending) throw new TaskError(409, "Sto ancora preparando i dati. Riprova tra poco.");
      if (action !== "answer" && !(WAITING.includes(run.status) && task.pending?.actions.includes(action))) {
        throw new TaskError(409, "Ora questa azione non è disponibile.");
      }
      return this.apply(task, run, action as Action, parsed.data as never);
    });
    if (expired) throw new TaskError(409, "La proposta è scaduta. Controllo di nuovo i dati e te la ripropongo.");
    if (this.held?.runId === runId) {
      // At once: nothing the owner sends from now on may reach the page
      this.held.phase = "ready";
      void this.held.browser.control("toro").catch(() => undefined);
      this.deps.session(runId, this.held.browser, "verified");
    }
    this.hooks.event(runId, `owner_${action}`, "verified", "owner");
    return this.inspect(runId);
  }

  /** Inside the transaction of respond(). True when an approval came too late. */
  private apply(task: Task, run: Run, action: Action, input: Record<string, unknown>): boolean {
    const { runId, pending } = task;
    const source = "owner" as const;
    let late = false;
    switch (action) {
      case "answer": {
        const values = this.answers(task, input);
        const asked = (name: string) => pending?.fields?.some((field) => field.name === name);
        if (this.ledger.effects(runId).some(committed) && !Object.keys(values).every(asked)) {
          throw new TaskError(409, "La richiesta è già stata inviata, quindi non posso più correggerla.");
        }
        const given = Object.keys(values);
        this.ledger.dropFacts(runId, given.flatMap(dependents).filter((name) => !given.includes(name)));
        for (const [name, value] of Object.entries(values)) this.ledger.setFact(runId, { name, value, source, evidence: null });
        this.ledger.supersede(runId);
        this.ledger.bump(runId);
        break;
      }
      case "choose": {
        if (!pending!.options!.some(({ id }) => id === input.option)) throw new TaskError(422, "Questa scelta non è tra quelle proposte.");
        this.ledger.setFact(runId, { name: pending!.sets!, value: input.option as string, source, evidence: null });
        this.ledger.bump(runId);
        break;
      }
      case "approve": {
        const effect = this.ledger.effect(pending!.effect!.id);
        if (effect.id !== input.effectId || effect.hash !== input.hash || effect.state !== "proposed" || effect.revision !== task.revision) {
          throw new TaskError(409, "Questa conferma non corrisponde più alla proposta attuale.");
        }
        late = this.ledger.expired(effect);
        if (late) {
          this.ledger.supersede(runId);
          this.ledger.bump(runId);
        } else this.ledger.decide(effect, "approved");
        break;
      }
      case "accept_review": {
        if (input.checkpoint !== pending!.checkpoint) throw new TaskError(409, "Questa revisione non è quella in attesa.");
        this.ledger.saveReview(runId, pending!.checkpoint!, pending!.reviewKey!, "continue", source, null);
        this.ledger.bump(runId);
        break;
      }
      case "reject":
        if (this.ledger.effects(runId).some((effect) => effect.state === "claimed" && effect.kind !== "remote_draft")) {
          // It may have left already, or the owner may have paid or sent it first. The site has the last word.
          this.ledger.setFact(runId, { name: "_declined", value: true, source, evidence: null });
          break;
        }
        this.end(task, "rejected", "owner_rejected");
        return false;
      case "keep_draft":
        this.end(task, "succeeded", "draft_kept");
        return false;
      case "returned":
        break;
    }
    this.ledger.update(runId, { pending: null, note: null });
    if (run.status === "review") this.store.retry(runId);
    else if (WAITING.includes(run.status)) this.store.resolve(runId, run.status as "waiting_for_login", "queued", "owner_replied");
    return late;
  }

  private end(task: Task, status: "rejected" | "succeeded", result: string): void {
    const { runId, pending } = task;
    if (pending!.effect) this.ledger.decide(this.ledger.effect(pending!.effect.id), "rejected");
    this.ledger.supersede(runId);
    this.ledger.update(runId, { pending: null, note: null });
    this.store.resolve(runId, pending!.kind === "login" ? "waiting_for_login" : "waiting_for_approval", status, result);
  }

  private answers(task: Task, input: Record<string, unknown>): Record<string, Value> {
    const asked = task.pending?.fields ?? [];
    const options = (name: string) => asked.find((field) => field.name === name)?.options;
    if (typeof input.text !== "string") {
      return Object.fromEntries(Object.entries(input.values as Record<string, unknown>)
        .map(([name, value]) => [name, parseField(task.kind, name, value, options(name))]));
    }
    const fields = asked.length ? asked : Object.entries(FIELDS[task.kind])
      // Without a question, only words that can mean one thing count
      .filter(([name]) => ["origin", "returnTrip", "amountBasis"].includes(name))
      .map(([name, { label }]) => ({ name, label, type: name === "returnTrip" ? "boolean" as const : "choice" as const }));
    const found = Object.entries(parseReply(input.text, fields)).map(([name, value]) => [name, parseField(task.kind, name, value, options(name))]);
    if (!found.length) throw new TaskError(422, "Non ho capito quale dato vuoi indicare. Usa i campi della richiesta.");
    return Object.fromEntries(found);
  }

  // ---- The worker's side ----

  async execute(ctx: Execution): Promise<Outcome> {
    // Nothing of a real task may run as a preview
    if (ctx.run.preview || ctx.config.mode !== "live") return { status: "succeeded", result: "preview_ok" };
    const { id } = ctx.run;
    for (let restarts = 0; restarts < MAX_RESTARTS; restarts++) {
      const task = this.ledger.find(id);
      if (!task) return { status: "review", result: "task_missing" };
      // The process ended after the question and before the run was marked as waiting
      if (task.pending) {
        if (task.pending.kind === "browser") this.start();
        return outcomeOf(task.pending.kind);
      }
      const run = new TaskRun(ctx, task, this.ledger, this.deps, this.hooks, this);
      try {
        const outcome = await FLOWS[task.kind](run);
        run.alive();
        this.ledger.supersede(id);
        return outcome;
      } catch (error) {
        if (!(error instanceof TaskChanged)) return this.failure(ctx, error);
        ctx.guard();
      } finally {
        // Another run may be using the browser while this one only asked for it
        if (this.using === id) this.using = null;
        const browser = run.leftover();
        if (browser) await this.discard(id, browser);
      }
    }
    return { status: "transient", result: "task_changed" };
  }

  private failure(ctx: Execution, error: unknown): Outcome {
    let outcome: Outcome | undefined;
    if (error instanceof Error && typeof (error as Partial<Stop>).outcome?.status === "string") outcome = (error as Stop).outcome;
    else if (ctx.signal.aborted) throw error;
    else if (error instanceof NavigationStop) {
      outcome = error.reason === "busy" ? { status: "transient", result: "navigation_busy" }
        : { status: "review", result: `navigation_${error.reason}` };
    } else if (error instanceof BrowserError) {
      const temporary = ["portal_unavailable", "browser_busy", "browser_closed", "browser_unavailable", "display_unavailable"].includes(error.code);
      outcome = { status: temporary ? "transient" : "review", result: error.code };
    }
    if (!outcome) throw error;
    // The owner pays or submits in person: what they did is known only to the provider as well
    const open = this.ledger.effects(ctx.run.id).filter((effect) => effect.state === "claimed" && effect.kind !== "remote_draft").at(-1);
    // A changed account, unsupported history or other failed check after a claim cannot
    // establish success or rejection. Paused navigation can still resume its read-only check.
    const blocked = outcome.status === "review" && !outcome.result.startsWith("navigation_") && outcome.result !== PAUSED_RESULT;
    if (blocked) this.ledger.supersede(ctx.run.id);
    if (open && (blocked || (outcome.status === "transient" && this.ledger.checked(open) >= MAX_CHECKS))) {
      const fact = (name: string) => this.ledger.facts(ctx.run.id).find((entry) => entry.name === name)?.value;
      // Toro never pressed the button, the owner says no, and the site's own list has just confirmed it
      if (outcome.result === "reconciling" && fact("_declined") && fact("_entrusted") === open.id) {
        this.ledger.settle(open, "void");
        return { status: "rejected", result: "submission_declined" };
      }
      this.ledger.settle(open, "uncertain");
      this.hooks.event(ctx.run.id, `submit_${open.kind}`, "blocked", "worker");
      return { status: "uncertain", result: "outcome_unverified" };
    }
    return outcome;
  }

  // ---- The one browser ----

  async acquire(run: TaskRun, provider: Provider): Promise<TaskBrowser | null> {
    await this.closing;
    if ((this.held && this.held.runId !== run.id) || (this.using && this.using !== run.id)) {
      this.start();
      return null;
    }
    const { held } = this;
    this.held = null;
    this.using = run.id;
    let browser = held?.browser;
    try {
      if (browser && held!.provider.origin === provider.origin && held!.provider.account === provider.account &&
          held!.provider.id === provider.id) await browser.control("toro");
      else {
        if (browser) await this.discard(run.id, browser);
        browser = undefined;
        browser = await this.deps.browser(provider, run.ctx.signal);
        this.deps.session(run.id, browser, "open");
      }
      this.deps.session(run.id, browser, "working");
      return browser;
    } catch (error) {
      // Nobody else knows about it yet
      if (browser) await this.discard(run.id, browser);
      throw error;
    }
  }

  async hand(run: TaskRun, browser: TaskBrowser): Promise<void> {
    const provider = (await this.deps.providers.find(run.task.kind, null)).find(({ id, origin }) =>
      id === run.fact("providerId") && origin === browser.origin);
    run.alive();
    if (!provider || this.stopped) throw new BrowserError("browser_closed");
    this.deps.session(run.id, browser, "login");
    await browser.control("owner");
    run.alive();
    this.held = { runId: run.id, provider: { ...provider }, browser, phase: "owner", until: this.deps.now() + HANDOFF_MS };
    this.start();
  }

  /** The page that the owner must act on now. */
  handoff(runId: string): TaskBrowser | null {
    const { held } = this;
    if (held?.runId !== runId || held.phase !== "owner" || this.deps.now() >= held.until) return null;
    return WAITING.includes(this.store.run(runId).status) ? held.browser : null;
  }

  private async discard(runId: string, browser: TaskBrowser): Promise<void> {
    const work = browser.close().catch(() => undefined).then(() => this.deps.session(runId, browser, "closed"));
    this.closing = Promise.all([this.closing, work]).then(() => undefined);
    await this.closing;
  }

  private start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      // A locked database changes nothing: the next pass tries again
      try { this.tick(); } catch { /* next pass */ }
    }, TICK_MS);
    this.timer.unref();
  }

  tick(): void {
    if (this.stopped) return;
    const { held } = this;
    if (held) {
      const { status } = this.store.run(held.runId);
      // Queued or running: the worker is about to take it back
      const wanted = WAITING.includes(status) || status === "running" || (status === "queued" && held.phase === "ready");
      if (!wanted || this.deps.now() >= held.until) {
        this.held = null;
        void this.discard(held.runId, held.browser);
      }
    }
    const waiting = this.ledger.waitingForBrowser();
    if (waiting.length) this.start();
    if (this.held || this.using) return;
    for (const runId of waiting) {
      const woken = this.ledger.write(() => {
        const { status } = this.store.run(runId);
        if (WAITING.includes(status)) {
          this.ledger.update(runId, { pending: null });
          return this.store.resolve(runId, "waiting_for_approval", "queued", "browser_available");
        }
        if (status !== "running") this.ledger.update(runId, { pending: null });
        return false;
      });
      if (woken) return;
    }
    if (!this.held && !waiting.length && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    const { held } = this;
    this.held = null;
    if (held) await this.discard(held.runId, held.browser);
    await this.closing;
    await this.ownFixtures?.close();
  }
}
