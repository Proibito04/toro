import type { Execution, Outcome } from "../contracts.js";
import { digest, type Effect, type EffectDraft, type Task, type TaskLedger } from "./ledger.js";
import { isConsequential } from "./policy.js";
import { normalize } from "./text.js";
import {
  Stop, type BudgetMode, type Dependencies, type EffectView, type FactSource, type Hooks, type Option, type Page, type Pending,
  type PendingKind, type Provider, type ReviewInput, type ReviewOutcome, type TaskBrowser, type Value,
} from "./types.js";

export const outcomeOf = (kind: PendingKind): Outcome => kind === "login"
  ? { status: "waiting_for_login", result: "login_required" }
  : { status: "waiting_for_approval", result: kind === "manual_review" ? "needs_review" : `needs_${kind}` };
export const review = (result: string) => new Stop({ status: "review", result });

const VERDICTS: readonly string[] = ["continue", "ask_owner", "request_bounded_repair", "stop"] satisfies ReviewOutcome[];

/** The part of BrowserTasks that owns the one open browser. */
export interface Host {
  /** The browser the owner has just returned, or a new one. Null while another task holds it. */
  acquire(run: TaskRun, provider: Provider): Promise<TaskBrowser | null>;
  /** Keeps the browser open for the owner after this attempt has ended. */
  hand(run: TaskRun, browser: TaskBrowser): Promise<void>;
}

/** What the owner compares when no reviewer can */
export interface Comparison { richiesti: Record<string, Value>; trovati: Record<string, Value> }

export type Question = Omit<Pending, "effect"> & { effect?: EffectView };

/** One attempt on one revision of a task. Everything that must survive it goes through the ledger. */
export class TaskRun {
  readonly id: string;
  readonly revision: number;
  private browser?: TaskBrowser;
  private mode: BudgetMode | null;

  constructor(
    readonly ctx: Execution, readonly task: Task, readonly ledger: TaskLedger, readonly deps: Dependencies,
    private readonly hooks: Hooks, private readonly host: Host,
  ) {
    this.id = task.runId;
    this.revision = task.revision;
    this.mode = task.mode;
  }

  /** Throws when the run was cancelled, lost or corrected. Needed after every await that leads to an action. */
  alive(): void {
    this.ctx.signal.throwIfAborted();
    this.ctx.guard();
    this.ledger.assertRevision(this.id, this.revision);
  }

  /** The owner may pause or take over between two steps, never inside one. */
  async step(code: string): Promise<void> {
    await this.hooks.boundary(this.ctx);
    this.alive();
    this.ctx.checkpoint(code);
    this.ledger.update(this.id, { phase: code });
  }
  /** Verified steps of this attempt */
  verified = 0;
  event(code: string, outcome: Parameters<Hooks["event"]>[2], actor: Parameters<Hooks["event"]>[3] = "worker"): void {
    if (outcome === "verified") this.verified++;
    this.hooks.event(this.id, code, outcome, actor);
  }

  // ---- Facts ----

  fact<T extends Value>(name: string): T | undefined {
    return this.ledger.facts(this.id).find((fact) => fact.name === name)?.value as T | undefined;
  }
  put(name: string, value: Value, source: FactSource, evidence: string | null = null): void {
    this.ledger.write(() => {
      this.alive();
      this.ledger.setFact(this.id, { name, value, source, evidence });
    });
  }
  drop(...names: string[]): void {
    this.ledger.write(() => {
      this.alive();
      this.ledger.dropFacts(this.id, names);
    });
  }

  // ---- The owner ----

  /** Stores the question under a new revision and gives the worker back. */
  ask(question: Question, draft?: EffectDraft): never {
    this.ledger.write(() => {
      this.alive();
      const revision = this.ledger.bump(this.id);
      this.ledger.supersede(this.id);
      const effect = draft ? this.ledger.propose(this.id, revision, draft) : undefined;
      this.ledger.update(this.id, { pending: { ...question, ...(effect && { effect: view(effect) }) } });
    });
    const outcome = outcomeOf(question.kind);
    this.event(outcome.result, "proposed");
    throw new Stop(outcome);
  }
  choose(question: string, sets: string, options: Option[]): never {
    return this.ask({ kind: "choice", question, sets, options, actions: ["choose", "reject"] });
  }

  latest(kind: Effect["kind"], scope = ""): Effect | undefined {
    return this.ledger.latest(this.id, kind, scope);
  }

  /** The approval for exactly this payload, or a question for the owner. */
  authorize(draft: EffectDraft, question: string, actions: string[] = []): Effect {
    const effect = this.latest(draft.kind, draft.scope);
    if (effect?.state === "approved" && effect.revision === this.revision && !this.ledger.expired(effect) &&
      this.ledger.matches(effect, draft)) return effect;
    return this.ask({ kind: "approval", question, actions: ["approve", "reject", ...actions] }, draft);
  }

  finish(outcome: Record<string, Value>): void {
    this.ledger.update(this.id, { outcome });
  }
  note(note: string | null): void {
    this.ledger.update(this.id, { note });
  }

  // ---- The browser ----

  async open(provider: Provider): Promise<TaskBrowser> {
    if (this.browser) return this.browser;
    await this.step("browser_opening");
    const browser = await this.host.acquire(this, provider);
    if (!browser) return this.ask({ kind: "browser", question: "Il browser è occupato da un'altra attività. Continuo appena si libera.", actions: [] });
    this.browser = browser;
    this.alive();
    return browser;
  }
  /** The page goes to the owner. Call ask() right after it. */
  async hand(browser: TaskBrowser): Promise<void> {
    await this.host.hand(this, browser);
    this.browser = undefined;
  }
  /** What is still open when the attempt ends. */
  leftover(): TaskBrowser | undefined {
    return this.browser;
  }

  /** Fixed at the first use of a model, so a repair cannot turn into a discovery to get more calls. */
  charge<T>(wanted: BudgetMode, kind: "model" | "tool" | "review", work: () => Promise<T>): Promise<T> {
    if (!this.mode) {
      this.mode = wanted;
      this.ledger.update(this.id, { mode: wanted });
    }
    return this.hooks.charge(this.id, this.mode, kind, work);
  }

  // ---- External effects ----

  /**
   * The only way anything leaves Toro. The approval is spent first, then the browser lets a single request out. From
   * the claim on, whatever goes wrong is settled by reading the provider's own history.
   */
  async submit(
    browser: TaskBrowser, page: Page, proposal: EffectDraft, baseline: string[], question: string,
    options: { actions?: string[]; prepare?: () => Promise<void>; labels?: string[] } = {},
  ): Promise<Effect> {
    const values = (shown: Page) => Promise.all(shown.controls
      .filter(({ role }) => role === "textbox" || role === "combobox" || role === "file")
      .map(({ ref }) => browser.value(ref)));
    const inspect = async (shown: Page) => {
      if (shown.signIn || shown.origin !== proposal.origin) throw review("form_not_verified");
      const button = finalControl(shown.controls, proposal.kind, options.labels);
      const target = button && await browser.destination(button);
      const binding = digest([proposal.binding, shown.path, shown.details, target, options.prepare ? null : await values(shown),
        shown.controls.map(({ ref: _, ...control }) => control)]);
      return { button, target, binding };
    };
    const { binding } = await inspect(page);
    this.alive();
    const draft = { ...proposal, binding };
    const effect = this.authorize(draft, question, options.actions);
    await options.prepare?.();
    // A supervised pause may last minutes. Read the actual destination, preview and inputs again
    // afterwards, and use only element references from that fresh read.
    const before = options.prepare && await values(page);
    await this.step(`submit_${draft.kind}`);
    const fresh = await browser.read();
    const current = await inspect(fresh);
    if (current.binding !== binding || (before && digest(await values(fresh)) !== digest(before))) throw review("form_not_verified");
    this.alive();
    const { button, target } = current;
    if (!button || !target || target.origin !== browser.origin || target.method !== "POST") {
      return this.ownerSubmits(browser, effect, draft, baseline);
    }
    const claimed = this.ledger.claim(this.ctx, this.revision, effect, draft, baseline);
    this.event(`submit_${draft.kind}`, "attempted");
    const left = await browser.permitted({ origin: browser.origin, uses: 1, path: target.path }, () => browser.click(button))
      .catch(() => true);
    if (left) return claimed;
    this.ledger.settle(claimed, "void");
    this.event(`submit_${draft.kind}`, "blocked");
    throw review("submission_not_sent");
  }

  /** The final control cannot be told apart with certainty, so the owner presses it. */
  private async ownerSubmits(browser: TaskBrowser, effect: Effect, draft: EffectDraft, baseline: string[]): Promise<never> {
    this.ledger.claim(this.ctx, this.revision, effect, draft, baseline);
    this.put("_entrusted", effect.id, "derived");
    await this.hand(browser);
    return this.ask({
      kind: "takeover",
      question: "Non riesco a riconoscere con certezza il comando finale. Apri la pagina, controlla i dati e invia tu. Poi torna qui: verificherò il risultato.",
      actions: ["returned", "reject"],
    });
  }

  /**
   * Call it before asking for help on the site. An owner who has declined is not asked again, and what may have left
   * stays open when nobody can look.
   */
  declined(): void {
    const open = this.ledger.effects(this.id).filter(({ state, kind }) => state === "claimed" && kind !== "remote_draft").at(-1);
    if (!open || !this.fact("_declined")) return;
    this.ledger.settle(open, "uncertain");
    throw new Stop({ status: "uncertain", result: "outcome_unverified" });
  }

  /** Read-only. Several looks at the history may be needed before the provider shows the result. */
  async settle(effect: Effect, find: () => Promise<{ reference: string } | null>): Promise<Effect> {
    if (effect.state === "verified") return effect;
    if (effect.state === "uncertain") throw new Stop({ status: "uncertain", result: "outcome_unverified" });
    await this.step("reconciling");
    const match = await find();
    if (!match) throw new Stop({ status: "transient", result: "reconciling" });
    this.ledger.settle(effect, "verified", match.reference);
    this.event(`submit_${effect.kind}`, "verified");
    return this.ledger.effect(effect.id);
  }

  /** The same real-world thing, already sent or in flight for another request. */
  elsewhere(business: string): Effect | undefined {
    const others = this.ledger.elsewhere(this.id, business);
    if (others.some(({ state }) => state !== "verified")) throw review("prior_outcome_unverified");
    return others.at(-1);
  }

  // ---- Semantic review ----

  /**
   * A read-only opinion at a meaningful point. It can stop Toro and never permits anything: every deterministic check
   * has already passed. The same question is not asked twice. The reviewer gets `input` and nothing else. `shown` holds
   * the real values, for the owner and for telling two pieces of evidence apart.
   */
  async checkpoint(input: ReviewInput, shown: Comparison): Promise<"continue" | "repair"> {
    const key = digest([input, shown]);
    const known = this.ledger.review(this.id, input.checkpoint, key);
    if (known === "continue") return "continue";
    const manual = (question: string) => this.manualReview(input, shown, question);
    if (known === "ask_owner") return manual("La revisione segnala un dubbio. Controlla i dati e conferma, oppure correggili.");
    await this.step(`review_${input.checkpoint}`);
    const { reviewer } = this.deps;
    // A failure is an answer that never came. Only the budget may end the attempt from here.
    const answer = reviewer && await this.charge("repair", "review", async () => {
      try {
        const result = await reviewer.review(input, this.ctx.signal);
        return VERDICTS.includes(result?.outcome) ? result : null;
      } catch {
        return null;
      }
    });
    this.alive();
    if (!answer) {
      this.event(`review_${input.checkpoint}`, "blocked", "agent");
      return manual("La revisione automatica non è disponibile. Controlla tu i dati prima di continuare.");
    }
    const note = typeof answer.note === "string" ? answer.note.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 300) || null : null;
    if (answer.outcome === "request_bounded_repair") {
      this.event(`review_${input.checkpoint}`, "blocked", "agent");
      return "repair";
    }
    this.ledger.saveReview(this.id, input.checkpoint, key, answer.outcome, "ai", note);
    this.event(`review_${input.checkpoint}`, answer.outcome === "continue" ? "verified" : "blocked", "agent");
    if (answer.outcome === "continue") return "continue";
    if (answer.outcome === "stop") throw review("stopped_by_review");
    return manual(`La revisione segnala un dubbio${note ? `: ${note}` : ""}. Controlla i dati e conferma, oppure correggili.`);
  }
  manualReview(
    input: ReviewInput, shown: Comparison,
    question = "L'anteprima non convince la revisione nemmeno dopo un secondo tentativo. Controlla tu i dati.",
  ): never {
    return this.ask({
      kind: "manual_review", checkpoint: input.checkpoint, reviewKey: digest([input, shown]), question,
      actions: ["accept_review", "reject"], options: [{ id: "confronto", label: "Dati da confrontare", details: { ...shown } }],
    });
  }
}

export function view({ id, hash, kind, state, origin, account, payload, expiresAt, reference }: Effect): EffectView {
  return { id, hash, kind, state, origin, account, payload, expiresAt, reference };
}

/** An unambiguous consequential control must also perform the requested operation. */
const FINAL: Partial<Record<Effect["kind"], RegExp>> = {
  booking: /^(?:prenota(?: il posto)?|reserve(?: seat)?|book(?: seat)?)$/,
  support_request: /^(?:invia|inoltra|submit|send)(?: (?:la )?(?:richiesta|segnalazione|ticket|request|case|complaint))?$/,
  invoice_transmission: /^(?:trasmetti(?: la)?|emetti(?: la)?|transmit|issue)(?: (?:fattura|invoice))?$/,
};
export function finalControl(controls: Page["controls"], kind: Effect["kind"], labels?: string[]): string | null {
  const found = controls.filter(({ role, name }) => role === "button" && isConsequential(name));
  if (found.length !== 1) return null;
  const name = normalize(found[0].name);
  return FINAL[kind]?.test(name) && (!labels || labels.includes(name)) ? found[0].ref : null;
}
