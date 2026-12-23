import type { JobHandle, JobTrackerService } from "../services/job-tracker.service.js";
import type {
  Claim, DeliveryQueue, Dispatch, Execution, Handler, Outcome, Registry, Run, RunStore,
} from "./contracts.js";

const DUE_BATCH = 20;

type Stage = "tick" | "claim" | "execute" | "finish";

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
  /** Receives an error's code or class name, never its message: handler errors can quote private data. */
  onError?: (stage: Stage, code: string) => void;
}

const DEFAULTS: DispatcherOptions = {
  tickMs: 1_000,
  timeoutMs: 5 * 60_000,
  graceMs: 5_000,
  leaseMs: 6 * 60_000,
  ownershipMs: 1_000,
};

type Interruption = "timeout" | "shutdown" | "ownership_lost" | "cancelled";

class InterruptedError extends Error {
  constructor(readonly code: Interruption) {
    super(`Automation run interrupted: ${code}`);
    this.name = "InterruptedError";
  }
}

/**
 * Moves due dispatches from Toro's outbox to the delivery queue and executes what comes back.
 * Delivery may repeat; the store's claim decides who runs, how often and when to retry.
 */
export class Dispatcher {
  private readonly options: DispatcherOptions;
  private readonly active = new Map<string, (code: Interruption) => void>();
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
    this.store.recover();
    for (const item of this.store.due(DUE_BATCH)) {
      if (this.stopped) return;
      // A crash between these two lines delivers twice, never zero times.
      await this.queue.enqueue(item);
      this.store.dispatched(item);
    }
  }

  private async deliver(item: Dispatch, shutdown: AbortSignal): Promise<void> {
    let claim: Claim | null;
    try {
      claim = this.store.claim(item, this.options.leaseMs);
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
      phase: claim.run.step || "Starting",
      cancel: () => this.cancel(claim.run.id),
    });
    const outcome = await this.execute(claim, shutdown, job);
    this.settle(claim, outcome, job);
  }

  /** Always ends within timeout and grace. Null means this process has nothing to record. */
  private async execute(claim: Claim, shutdown: AbortSignal, job?: JobHandle): Promise<Outcome | null> {
    const { timeoutMs, graceMs, ownershipMs } = this.options;
    const controller = new AbortController();
    const { signal } = controller;
    const interrupt = (code: Interruption) => controller.abort(new InterruptedError(code));
    const interruption = () => (signal.reason as InterruptedError).code;

    let grace: NodeJS.Timeout | undefined;
    const abandoned = new Promise<Outcome | null>((resolve) => {
      signal.addEventListener("abort", () => {
        grace = setTimeout(() => {
          // Still running after its abort: an effect may be in flight, so nobody may repeat it unseen.
          // On shutdown the lease stays, exactly as if the process had been killed.
          resolve(interruption() === "timeout" ? { status: "uncertain", result: "timeout_unsettled" } : null);
        }, graceMs);
      }, { once: true });
    });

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

    const guard = () => {
      signal.throwIfAborted();
      if (this.store.owns(claim)) return;
      interrupt("ownership_lost");
      signal.throwIfAborted();
    };
    const context: Execution = {
      ...claim,
      signal,
      guard,
      checkpoint: (step) => {
        guard();
        this.store.checkpoint(claim, step);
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
        // An outcome returned after the abort still counts: the work it describes has happened.
        return await handler.execute(context);
      } catch (error) {
        if (!signal.aborted) {
          this.report("execute", error);
          return { status: "transient", result: "handler_error" };
        }
        const code = interruption();
        return code === "timeout" || code === "shutdown" ? { status: "transient", result: code } : null;
      }
    };

    try {
      return await Promise.race([run(), abandoned]);
    } finally {
      clearTimeout(deadline);
      clearTimeout(grace);
      clearInterval(ownership);
      shutdown.removeEventListener("abort", onShutdown);
      this.active.delete(claim.run.id);
    }
  }

  private settle(claim: Claim, outcome: Outcome | null, job?: JobHandle): void {
    try {
      if (!outcome || !this.store.owns(claim)) {
        job?.cancel();
        return;
      }
      this.store.finish(claim, outcome);
    } catch (error) {
      // The lease runs out and recovery decides what is left to do.
      this.report("finish", error);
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
    const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
    this.options.onError?.(stage, typeof code === "string" ? code : typeof name === "string" ? name : "unknown");
  }
}
