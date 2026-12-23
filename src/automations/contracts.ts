import type { ZodTypeAny } from "zod";
import type { MailFilter } from "./mail-filter.js";

export type Trigger =
  | { kind: "manual" }
  | { kind: "cron"; expression: string; timezone: string; misfire: "once" | "skip" }
  /** An invoice from an audited provider. */
  | { kind: "email"; account: string; provider: string }
  /** Any new inbox email that passes the owner's filter. */
  | { kind: "mail"; account: string; filter?: MailFilter };

export interface Definition {
  name: string;
  handler: string;
  version: number;
  parameters: Record<string, unknown>;
  trigger: Trigger;
  mode: "preview" | "live";
}
export interface Automation extends Definition {
  id: string;
  revision: number;
  enabled: boolean;
  retired: boolean;
  nextAt: string | null;
}
export type RunStatus = "queued" | "running" | "waiting_for_login" | "waiting_for_approval" |
  "review" | "uncertain" | "failed" | "cancelled" | "succeeded" | "rejected" | "expired";
export interface Run {
  id: string;
  automationId: string;
  revision: number;
  eventKey: string;
  preview: boolean;
  status: RunStatus;
  attempts: number;
  step: string;
  result: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Attempt {
  number: number;
  startedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  result: string | null;
}
export interface Dispatch { runId: string; dispatchId: string }
export interface Claim { config: Automation; run: Run; token: string }
export interface Outcome {
  status: Exclude<RunStatus, "queued" | "running"> | "transient";
  /** Short, non-sensitive diagnostic codes only. */
  result: string;
}
export interface Execution extends Claim {
  signal: AbortSignal;
  /** Check ownership immediately before an effect, including after any await. */
  guard(): void;
  checkpoint(step: string): void;
}
export interface Handler {
  name: string;
  version: number;
  schema: ZodTypeAny;
  triggers: Trigger["kind"][];
  execute(context: Execution): Promise<Outcome>;
}
export interface Registry {
  get(name: string, version: number): Handler;
  validate(input: unknown): Definition;
}
export interface RunStore {
  list(): Automation[];
  get(id: string): Automation;
  create(def: Definition, nextAt: string | null): Automation;
  update(id: string, revision: number, def: Definition, nextAt: string | null): Automation;
  setState(id: string, revision: number, state: "pause" | "resume" | "retire", nextAt?: string | null): Automation;
  history(id: string, limit?: number): Run[];
  run(id: string): Run;
  attempts?(runId: string): Attempt[];
  admit(id: string, revision: number, eventKey: string, options?: { preview?: boolean; review?: string }): Run;
  advance(id: string, revision: number, due: string, nextAt: string | null, skip: boolean): Run | null;
  cancel(runId: string): Run;
  retry(runId: string): Run;
  recover(): void;
  due(limit: number): Dispatch[];
  dispatched(item: Dispatch): void;
  claim(item: Dispatch, leaseMs: number, browserLeaseMs?: number): Claim | null;
  owns(claim: Claim): boolean;
  checkpoint(claim: Claim, step: string): void;
  finish(claim: Claim, outcome: Outcome): void;
  /** Compare and swap a waiting run. Queued inserts a new dispatch in the same transaction. */
  resolve(runId: string, expected: "waiting_for_login" | "waiting_for_approval", status: RunStatus, result: string): boolean;
}
export interface DeliveryQueue {
  enqueue(item: Dispatch): Promise<void>;
  start(consume: (item: Dispatch, signal: AbortSignal) => Promise<void>): void;
  stop(): Promise<void>;
}
export interface Controls {
  list(): Automation[];
  inspect(id: string): { config: Automation; warning?: string; next: string[]; last: Run | null };
  create(input: unknown): Automation;
  update(id: string, revision: number, input: unknown): Automation;
  change(id: string, revision: number, state: "pause" | "resume" | "retire"): Automation;
  submit(id: string, revision: number, preview: boolean, requestId?: string): Run;
  inspectRun?(runId: string): { run: Run; attempts: Attempt[] };
  history(id: string): Run[];
  cancel(runId: string): Run;
  retry(runId: string): Run;
}

export interface BillParameters {
  provider: string;
  account: string;
  recipient: string;
  shareBps: number;
}
export interface Invoice {
  provider: string;
  account: string;
  number: string;
  period: string;
  due: string;
  currency: "EUR";
  totalCents: number;
}
export interface InvoiceParser { parse(bytes: Buffer): Promise<Invoice> }
export interface ApprovalBridge {
  propose(ctx: Execution, invoiceId: string, invoice: Invoice, shareCents: number): Outcome;
  reconcile(): void;
}
export interface Portal {
  open(ctx: Execution): Promise<Buffer | "waiting_for_login">;
  close(): Promise<void>;
}
export interface LoginInfo { runId: string; provider: string; origin: string; maskedAccount: string; job: string }
/** Normalized coordinates measured from the top left of the visible frame. */
export type PointerMotion =
  | { type: "move"; x: number; y: number }
  | { type: "scroll"; dy: number };
export type ViewerInput =
  | PointerMotion
  | { type: "tap"; x: number; y: number }
  | { type: "text"; text: string }
  | { type: "key"; key: "Enter" | "Tab" | "Backspace" | "ArrowUp" | "ArrowDown" };
/** A single dedicated display and the same persistent browser throughout login and retrieval. */
export interface BrowserSession {
  readonly origin: string;
  check(): Promise<"signed_in" | "login" | "mismatch">;
  download(signal: AbortSignal): Promise<Buffer>;
  view(send: (jpeg: Buffer) => void): Promise<() => Promise<void>>;
  input(event: ViewerInput): Promise<void>;
  close(): Promise<void>;
}
export type BrowserFactory = (parameters: BillParameters, signal: AbortSignal) => Promise<BrowserSession>;
