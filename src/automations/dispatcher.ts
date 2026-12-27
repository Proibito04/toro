import type { JobHandle, JobTrackerService } from "../services/job-tracker.service.js";
import { unwrapQueryError } from "../utils/errors.js";
import type {
  Claim, DeliveryQueue, Dispatch, Execution, Handler, Outcome, Registry, Run, RunStore,
} from "./contracts.js";

const DUE_BATCH = 20;

type Stage = "tick" | "claim" | "execute" | "checkpoint" | "finish";

export interface DispatcherOptions {
  /** How often due dispatches and stale claims are looked for. */
  tickMs: number;
  /** Longest execution of one attempt before its signal aborts. */
  timeoutMs: number;
  /** How long an aborted handler may take to close its resources. */
  graceMs: number;
  /** Must outlive timeout and grace: nobody renews a lease. */
  leaseMs: number;
  /** How often a running attempt checks that it still owns its claim. */
  ownershipMs: number;
  onError?: ErrorListener<Stage>;
  /** Called after the corresponding durable transition, never with raw page content. */
  onSettled?: (runId: string, result: string) => void;
  browserTimeoutMs?: number;
  boundary?: (ctx: Execution) => Promise<void>;
}

const DEFAULTS: DispatcherOptions = {
  tickMs: 1_000,
  timeoutMs: 5 * 60_000,
  graceMs: 5_000,
  leaseMs: 6 * 60_000,
  ownershipMs: 1_000,
};

/** Receives an error's code or class name, never its message: errors can quote private data. */
export type ErrorListener<S extends string> = (stage: S, code: string) => void;

/** What the run history shows as a diagnostic code. Text, addresses and long numbers do not fit. */
const CODE = /^(?!.*\d{4})[a-z][a-z0-9_.:-]{0,63}$/i;
const isCode = (value: unknown): value is string => typeof value === "string" && CODE.test(value);

export function errorCode(error: unknown): string {
  const { code, name } = (unwrapQueryError(error) ?? {}) as { code?: unknown; name?: unknown };
  return [code, name].find(isCode) ?? "unknown";
}

/** A broken listener must not stop the work it watches. */
export function notify<S extends string>(listener: ErrorListener<S> | undefined, stage: S, code: string): void {
  try {
    listener?.(stage, code);
  } catch {
    // Nobody is left to tell.
  }
}

/** Every status a handler may return, and whether the run can execute again after it. */
const REPEATABLE: Record<Outcome["status"], boolean> = {
  transient: true, waiting_for_login: true, waiting_for_approval: true, review: true, failed: true,
  succeeded: false, cancelled: false, rejected: false, expired: false, uncertain: false,
};

/** An effect may have happened that the run does not remember, so repeating it is up to the owner. */
const UNSAVED: Outcome = { status: "uncertain", result: "checkpoint_failed" };

/** Only review outcomes may interrupt work at a supervised boundary. */
export function isOwnerPause(error: unknown): error is Error & {outcome: Outcome} {
  const outcome = (error as {outcome?:Outcome} | null)?.outcome;
  return error instanceof Error && outcome?.status === "review" && isCode(outcome.result);
}

type Interruption = "timeout" | "shutdown" | "ownership_lost" | "cancelled";

class InterruptedError extends Error {
  constructor(readonly code: Interruption) {
    super(`Automation run interrupted: ${code}`);
    this.name = "InterruptedError";
  }
}

class InvalidCodeError extends Error {
  constructor(readonly code: "invalid_step" | "invalid_outcome" | "invalid_result") {
    super(`Automation handler error: ${code}`);
    this.name = "InvalidCodeError";
  }
}

/**
 * Moves due dispatches from Toro's outbox to the delivery queue and executes what comes back.
 * Delivery may repeat; the store's claim decides who runs, how often and when to retry.
 */
export class Dispatcher {
  private readonly options: DispatcherOptions;
  private readonly active = new Map<string, (code: Interruption) => void>();
  /** Uncertain runs the store could not record. Recovery will queue them again, but they must not execute. */
  private readonly unrecorded = new Map<string, { claim: Claim; outcome: Outcome }>();
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly store: RunStore,
    private readonly registry: Registry,
    private readonly queue: DeliveryQueue,
    private readonly jobs?: JobTrackerService,
    options: Partial<DispatcherOptions> = {}
  ) {
    this.options = { ...DEFAULTS, ...options };
    if (this.options.leaseMs <= this.options.timeoutMs + this.options.graceMs) {
      throw new Error("An automation lease must outlive the execution timeout and its grace period.");
    }
  }

  start(): void {
    if (this.timer || this.stopped) throw new Error("The automation dispatcher can only be started once.");
    this.queue.start((item, signal) => this.deliver(item, signal));
    const tick = () => void this.tick().catch((error) => this.report("tick", error));
    this.timer = setInterval(tick, this.options.tickMs);
    tick();
  }

  /** Admits nothing new, then waits for the queue to drain or abort the current run. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.ticking?.catch(() => undefined);
    await this.queue.stop();
    this.recordUncertain();
  }

  /** Recovers expired claims and hands over every due dispatch. Overlapping calls share one pass. */
  tick(): Promise<void> {
    return (this.ticking ??= this.handOver().finally(() => {
      this.ticking = undefined;
    }));
  }

  cancel(runId: string): Run {
    const run = this.store.cancel(runId);
    this.active.get(runId)?.("cancelled");
    return run;
  }

  private async handOver(): Promise<void> {
    if (this.stopped) return;
    this.recordUncertain();
    this.store.recover();
    for (const item of this.store.due(DUE_BATCH)) {
      if (this.stopped) return;
      // A crash between these two lines delivers twice, never zero times.
      await this.queue.enqueue(item);
      this.store.dispatched(item);
    }
  }

  private usesBrowser(name: string, version: number, parameters: Claim["config"]["parameters"]): boolean {
    if (name === "workflow" && Array.isArray(parameters.checklist)) {
      return parameters.checklist.some(step => typeof step?.action === "string" && step.action.startsWith("browser."));
    }
    try {
      return this.registry.get(name, version).usesBrowser === true;
    } catch {
      return false;
    }
  }

  private async deliver(item: Dispatch, shutdown: AbortSignal): Promise<void> {
    let claim: Claim | null;
    try {
      const { leaseMs, browserTimeoutMs, graceMs } = this.options;
      const browserLeaseMs = browserTimeoutMs && Math.max(leaseMs, browserTimeoutMs + graceMs + 60_000);
      claim = this.store.claim(item, leaseMs, browserLeaseMs, (handler, version, params) => this.usesBrowser(handler, version, params));
    } catch (error) {
      this.report("claim", error);
      return;
    }
    // A duplicate, or a run that was paused, retired or cancelled while it was queued.
    if (!claim) return;

    const job = this.jobs?.startJob({
      id: claim.run.id,
      kind: "automation",
      title: claim.config.name,
      phase: isCode(claim.run.step) ? claim.run.step : "Starting",
      cancel: () => this.cancel(claim.run.id),
    });
    const outcome = this.unrecorded.get(claim.run.id)?.outcome ?? await this.execute(claim, shutdown, job);
    this.settle(claim, outcome, job);
  }

  /** Always ends within timeout and grace. Null means this process has nothing to record. */
  private async execute(claim: Claim, shutdown: AbortSignal, job?: JobHandle): Promise<Outcome | null> {
    const { graceMs, ownershipMs } = this.options;
    const timeoutMs = this.usesBrowser(claim.config.handler, claim.config.version, claim.config.parameters)
      ? this.options.browserTimeoutMs ?? this.options.timeoutMs : this.options.timeoutMs;
    const controller = new AbortController();
    const { signal } = controller;
    const interrupt = (code: Interruption) => controller.abort(new InterruptedError(code));
    const interruption = () => (signal.reason as InterruptedError).code;
    /** The last checkpoint did not reach the store, so a repeated run would not know what this one did. */
    let unsaved = false;

    let grace: NodeJS.Timeout | undefined;
    let onAbort = () => {};
    const abandoned = new Promise<Outcome | null>((resolve) => {
      onAbort = () => {
        grace = setTimeout(() => {
          // Still running after its abort: an effect may be in flight, so nobody may repeat it unseen.
          // On shutdown the lease stays, exactly as if the process had been killed.
          if (interruption() === "timeout") resolve({ status: "uncertain", result: "timeout_unsettled" });
          else resolve(unsaved ? UNSAVED : null);
        }, graceMs);
      };
    });
    signal.addEventListener("abort", onAbort, { once: true });

    const onShutdown = () => interrupt("shutdown");
    shutdown.addEventListener("abort", onShutdown, { once: true });
    if (shutdown.aborted) onShutdown();
    const deadline = setTimeout(() => interrupt("timeout"), timeoutMs);
    const ownership = setInterval(() => {
      try {
        if (!this.store.owns(claim)) interrupt("ownership_lost");
      } catch (error) {
        // Unknown is not lost: guard() still refuses any effect until ownership is confirmed.
        this.report("execute", error);
      }
    }, ownershipMs);
    this.active.set(claim.run.id, interrupt);

    const assertOwned = () => {
      if (this.store.owns(claim)) return;
      interrupt("ownership_lost");
      signal.throwIfAborted();
    };
    const guard = () => {
      signal.throwIfAborted();
      assertOwned();
    };
    const context: Execution = {
      ...claim,
      signal,
      guard,
      checkpoint: (step) => {
        // Unlike guard(), this works after an abort: the step may record an effect that has just happened.
        unsaved = true;
        try {
          if (!isCode(step)) throw new InvalidCodeError("invalid_step");
          assertOwned();
          this.store.checkpoint(claim, step);
        } catch (error) {
          if (!(error instanceof InterruptedError)) this.report("checkpoint", error);
          throw error;
        }
        unsaved = false;
        job?.setPhase(step);
      },
    };
    const run = async (): Promise<Outcome | null> => {
      let handler: Handler;
      try {
        handler = this.registry.get(claim.config.handler, claim.config.version);
      } catch {
        return { status: "failed", result: "handler_unavailable" };
      }
      try {
        guard();
        if (this.options.boundary) await this.options.boundary(context);
        guard();
        // An outcome returned after the abort still counts: the work it describes has happened.
        const outcome = this.checked(await handler.execute(context));
        return unsaved && REPEATABLE[outcome.status] ? UNSAVED : outcome;
      } catch (error) {
        const code = signal.aborted ? interruption() : null;
        if (code === "ownership_lost" || code === "cancelled") return null;
        if (unsaved) return UNSAVED;
        if (code) return { status: "transient", result: code };
        if (isOwnerPause(error)) return this.checked(error.outcome);
        this.report("execute", error);
        return { status: "transient", result: "handler_error" };
      }
    };

    try {
      return await Promise.race([run(), abandoned]);
    } finally {
      clearTimeout(deadline);
      clearTimeout(grace);
      clearInterval(ownership);
      signal.removeEventListener("abort", onAbort);
      shutdown.removeEventListener("abort", onShutdown);
      this.active.delete(claim.run.id);
    }
  }

  /** A handler's outcome reaches the run history and the jobs list, so only known statuses and codes pass. */
  private checked(value: unknown): Outcome {
    const { status, result } = (value ?? {}) as { status?: unknown; result?: unknown };
    if (typeof status !== "string" || !Object.hasOwn(REPEATABLE, status)) {
      // The handler ended without saying how, so its effects are unknown.
      this.report("execute", new InvalidCodeError("invalid_outcome"));
      return { status: "uncertain", result: "invalid_outcome" };
    }
    if (isCode(result)) return { status: status as Outcome["status"], result };
    this.report("execute", new InvalidCodeError("invalid_result"));
    return { status: status as Outcome["status"], result: "invalid_result" };
  }

  /** Tries again to store the outcomes in `unrecorded`, before their lease ends and recovery queues the runs. */
  private recordUncertain(): void {
    for (const [runId, { claim, outcome }] of [...this.unrecorded]) {
      this.settle(claim, outcome);
      if (!this.unrecorded.has(runId)) continue;
      try {
        const status = this.store.run(runId)?.status;
        if (status && status !== "queued" && status !== "running" && !REPEATABLE[status]) {
          this.unrecorded.delete(runId);
        }
      } catch {
        // Keep the entry while the store is unavailable.
      }
    }
  }

  private settle(claim: Claim, outcome: Outcome | null, job?: JobHandle): void {
    try {
      if (!outcome || !this.store.owns(claim)) {
        job?.cancel();
        return;
      }
      this.store.finish(claim, outcome);
      this.unrecorded.delete(claim.run.id);
      try { this.options.onSettled?.(claim.run.id, outcome.result); }
      catch (error) { this.report("checkpoint", error); }
    } catch (error) {
      // The lease runs out and recovery decides what is left to do.
      this.report("finish", error);
      if (outcome?.status === "uncertain") this.unrecorded.set(claim.run.id, { claim, outcome });
      job?.fail("not_recorded");
      return;
    }
    if (!job) return;
    if (outcome.status === "succeeded") job.complete();
    else if (outcome.status === "cancelled") job.cancel();
    else if (outcome.status === "failed" || outcome.status === "transient") job.fail(outcome.result);
    else job.complete(outcome.status.replaceAll("_", " "));
  }

  private report(stage: Stage, error: unknown): void {
    notify(this.options.onError, stage, errorCode(error));
  }
}
