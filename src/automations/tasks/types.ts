import type { Execution, Outcome, RunStatus } from "../contracts.js";

export type TaskKind = "travel" | "support" | "invoice";
export type BudgetMode = "discovery" | "repair";
export type FactSource = "request" | "owner" | "mail" | "directory" | "profile" | "portal" | "derived";

export type Value = string | number | boolean | null | Value[] | { [key: string]: Value };
export interface Fact { name: string; value: Value; source: FactSource; evidence: string | null }

export interface Field {
  name: string;
  label: string;
  type: "text" | "boolean" | "choice";
  options?: { id: string; label: string }[];
}
export interface Option { id: string; label: string; details?: Record<string, Value> }

export type EffectKind = "booking" | "payment" | "support_request" | "remote_draft" | "invoice_transmission";
/**
 * claimed: the single use has been spent and the provider may have the request. uncertain: only its history can
 * tell. void: it certainly never left Toro. superseded: something the owner reviewed has changed.
 */
export type EffectState =
  | "proposed" | "approved" | "claimed" | "verified" | "uncertain" | "void" | "superseded" | "rejected";
export interface EffectView {
  id: string;
  hash: string;
  kind: EffectKind;
  state: EffectState;
  origin: string;
  account: string;
  payload: Record<string, Value>;
  expiresAt: string;
  reference: string | null;
}

export type PendingKind =
  | "details" | "choice" | "approval" | "login" | "payment" | "takeover" | "manual_review" | "browser";
export interface Pending {
  kind: PendingKind;
  question: string;
  fields?: Field[];
  options?: Option[];
  effect?: EffectView;
  /** The fact that a choice sets */
  sets?: string;
  checkpoint?: string;
  /** Which input a manual review covers */
  reviewKey?: string;
  actions: string[];
}

export interface TaskView {
  runId: string;
  kind: TaskKind;
  goal: string;
  revision: number;
  status: RunStatus;
  result: string | null;
  phase: string;
  summary: string;
  facts: (Fact & { label: string })[];
  pending: Pending | null;
  effects: EffectView[];
  reviews: { checkpoint: string; outcome: string; source: "ai" | "owner"; note: string | null }[];
  outcome: Record<string, Value> | null;
  workflow: { available: boolean; steps: number };
}

export interface Hooks {
  event(runId: string, step: string, outcome: "proposed" | "attempted" | "verified" | "blocked",
    actor: "agent" | "worker" | "owner"): void;
  boundary(ctx: Execution): Promise<void>;
  charge<T>(runId: string, mode: BudgetMode, kind: "model" | "tool" | "review", work: () => Promise<T>): Promise<T>;
}

/** Refused before anything changed. The message is Italian and holds no private data. */
export class TaskError extends Error {
  constructor(readonly statusCode: 404 | 409 | 422, message: string) {
    super(message);
    this.name = "TaskError";
  }
}

/** Ends the attempt with a known outcome. Hooks may throw anything that has the same `outcome` property. */
export class Stop extends Error {
  constructor(readonly outcome: Outcome) {
    super(outcome.result);
    this.name = "Stop";
  }
}

/** What this attempt relied on is no longer true, usually because the owner corrected it. Start over from the ledger. */
export class TaskChanged extends Error {}

// ---- Evidence sources. All of them are read-only. ----

/** The text is untrusted: only typed facts are taken from it. */
export interface Mail { id: string; from: string; subject: string; receivedAt: string; text: string }
export interface MailSource { search(topic: "lodging" | "ticket", signal: AbortSignal): Promise<Mail[]> }

/** A reviewed web origin. An unverified one must be confirmed by the owner before the first visit. */
export interface Provider {
  id: string;
  name: string;
  kinds: TaskKind[];
  origin: string;
  verified: boolean;
  account: string;
  /** Reachable only while the owner controls the page, for example a bank's payment check */
  handoffOrigins?: string[];
}
export interface ProviderDirectory { find(kind: TaskKind, name: string | null): Promise<Provider[]> }

export interface Customer {
  ref: string;
  /** What the owner calls this customer */
  names: string[];
  legalName: string;
  taxId: string;
  verified: boolean;
}
/** Exactly one of bps and cents. Applies on top of the fee. */
export interface Charge { label: string; bps?: number; cents?: number }
export interface BillingSettings { version: string; issuer: string; reviewed: boolean; charges: Charge[] }
export interface IssuedInvoice {
  number: string; customerRef: string; description: string; totalCents: number;
  status: "pending" | "accepted" | "rejected";
}
export interface BillingBook {
  customers(hint: string): Promise<Customer[]>;
  settings(): Promise<BillingSettings | null>;
  history(): Promise<IssuedInvoice[]>;
}
export interface Documents { read(ref: string): Promise<{ name: string; bytes: Buffer } | null> }

// ---- Models. They propose; Toro decides. ----

/** One control of the page, without its value. Labels are untrusted. */
export interface Control {
  ref: string;
  role: "link" | "button" | "textbox" | "combobox" | "file";
  name: string;
  required: boolean;
  options?: string[];
  /** How a date must be typed */
  format?: "iso" | "dmy";
}
export type Objective =
  | "offers" | "bookings" | "cases" | "case_form" | "invoice_form" | "invoice_preview" | "invoices";
export interface PlannerInput {
  /** What the page must show in the end, chosen by Toro */
  objective: Objective;
  description: string;
  /** Names of the validated inputs. Values stay with Toro. */
  inputs: string[];
  controls: Control[];
  done: { action: string; name: string }[];
}
export type Proposal =
  | { action: "click"; ref: string }
  | { action: "fill" | "select"; ref: string; input: string }
  | { action: "stuck" };
export interface Planner { next(input: PlannerInput, signal: AbortSignal): Promise<Proposal> }

export type ReviewOutcome = "continue" | "ask_owner" | "request_bounded_repair" | "stop";
/** One side of a comparison. It has no name, tax number, account, address, document number or run. */
export interface ReviewFacts {
  /** Opaque. The same person has the same one within a run, and another one in every other run. */
  customer: string;
  /** The owner's words, or the portal's, with "…" in place of names and identifiers */
  description: string;
  amountCents?: number;
  amountBasis?: "total" | "fee";
  totalCents?: number;
  /** Every amount of the draft. The label of the owner's own line is redacted like the description. */
  lines?: { label: string; cents: number }[];
}
export interface ReviewInput {
  checkpoint: "understood" | "progress" | "preview";
  confirmed: ReviewFacts;
  proposed: ReviewFacts;
  /** Version of the reviewed billing settings */
  rules: string;
}
export interface Reviewer {
  review(input: ReviewInput, signal: AbortSignal): Promise<{ outcome: ReviewOutcome; note?: string }>;
}

// ---- Known workflows ----

export interface Step {
  action: "click" | "fill" | "select";
  role: Control["role"];
  name: string;
  alternatives?: string[];
  input?: string;
}
/** Reusable knowledge only: no customer, amount or permission. */
export interface Procedure { id: string; version: number; paths: Partial<Record<Objective | "transmit", Step[]>> }
export interface Procedures { find(kind: TaskKind, provider: Provider): Promise<Procedure | null> }

// ---- Browser ----

export interface Row { text: string; lines: string[]; controls: string[] }
export interface Page {
  origin: string;
  /** Path only, for typed checks. Never logged. */
  path: string;
  heading: string;
  controls: Control[];
  rows: Row[];
  /** "Label: value" pairs from definition lists and tables */
  details: Record<string, string>;
  text: string;
  signIn: boolean;
}
/** What a page may send besides reading. Everything else is refused at the network. */
export interface Permit { origin: string; uses: number; path?: string }
export interface Sent { method: string; path: string }

export interface TaskBrowser {
  readonly origin: string;
  /** The page that is open now, if it is the provider or one of its reviewed handoff origins. Otherwise null. */
  readonly ownerOrigin?: string | null;
  open(path: string): Promise<void>;
  read(): Promise<Page>;
  click(ref: string): Promise<void>;
  fill(ref: string, value: string): Promise<void>;
  select(ref: string, option: string): Promise<void>;
  attach(ref: string, files: { name: string; bytes: Buffer }[]): Promise<void>;
  value(ref: string): Promise<string>;
  /** Changes that the page tried without a permit since the last call. */
  refused(): Sent[];
  /** Where a submit button leads. Null when the page does not say, as with a script. */
  destination(ref: string): Promise<{ origin: string; method: string; path: string } | null>;
  /**
   * Lets `work` send at most `uses` changes, then takes the permission back. False only when no request of any kind
   * left the browser, so the attempt certainly had no effect.
   */
  permitted(permit: Permit, work: () => Promise<void>): Promise<boolean>;
  /** Refuses every request while `work` types private values, reads included. */
  sealed(work: () => Promise<void>, permit?: Permit): Promise<void>;
  document(ref: string): Promise<Buffer | null>;
  /** The owner controls the page exclusively until this is called again with "toro". */
  control(who: "owner" | "toro"): Promise<void>;
  view(send: (jpeg: Buffer) => void): Promise<() => Promise<void>>;
  input(event: import("../contracts.js").ViewerInput): Promise<void>;
  close(): Promise<void>;
}
export type TaskBrowserFactory = (provider: Provider, signal: AbortSignal) => Promise<TaskBrowser>;

/**
 * Follows the browser of a task for supervision, with the phases of M10. "login" stands for every handoff: hide the
 * page from observers until "verified". The browser has a `portalPage` when it is a real one.
 */
export type SessionListener = (runId: string, browser: TaskBrowser, phase: "open" | "login" | "verified" | "working" | "closed") => void;

export interface Dependencies {
  mail: MailSource;
  providers: ProviderDirectory;
  billing: BillingBook;
  profile: { passenger: string | null };
  documents: Documents;
  procedures: Procedures;
  planner: Planner | null;
  reviewer: Reviewer | null;
  /** AI reviews of an invoice: always at `required`, and once more after `progressAfter` verified steps (0 = never) */
  checkpoints: { required: string[]; progressAfter: number };
  browser: TaskBrowserFactory;
  session: SessionListener;
  now: () => number;
}
