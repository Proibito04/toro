import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  Automation, Claim, DeliveryQueue, Dispatch, Execution, Handler, Outcome, Registry, Run, RunStore,
} from "../src/automations/contracts.js";
import { Dispatcher, type DispatcherOptions } from "../src/automations/dispatcher.js";
import { LitequeQueue } from "../src/automations/queue.js";
import { JobTrackerService, formatJobsReport } from "../src/services/job-tracker.service.js";

const TIMING = { tickMs: 1_000, timeoutMs: 60_000, graceMs: 5_000, leaseMs: 90_000, ownershipMs: 1_000 };
const BACKOFF_MS = 10_000;
const MAX_ATTEMPTS = 3;

const config: Automation = {
  id: "auto-1", name: "Monthly report", handler: "report", version: 1, parameters: {},
  trigger: { kind: "manual" }, mode: "live", revision: 1, enabled: true, retired: false, nextAt: null,
};

interface Row extends Dispatch { dueAt: number; sent: boolean }

/** The run store's rules in memory: outbox, leases, fencing tokens and a persisted retry budget. */
class FakeStore {
  runs = new Map<string, Run>();
  outbox: Row[] = [];
  leases = new Map<string, { token: string; until: number }>();
  paused = false;
  recoveries = 0;
  private serial = 0;

  admit(id: string): void {
    this.runs.set(id, {
      id, automationId: config.id, revision: 1, eventKey: id, preview: false, status: "queued",
      attempts: 0, step: "", result: null, createdAt: "", updatedAt: "",
    });
    this.request(id, 0);
  }
  request(runId: string, delay: number): void {
    this.outbox.push({ runId, dispatchId: `d${++this.serial}`, dueAt: Date.now() + delay, sent: false });
  }
  run(id: string): Run { return this.runs.get(id)!; }

  recover(): void {
    this.recoveries++;
    for (const [runId, lease] of this.leases) {
      if (lease.until > Date.now()) continue;
      this.leases.delete(runId);
      this.retryLater(runId, "lease_expired", 0);
    }
  }
  due(limit: number): Dispatch[] {
    return this.outbox.filter((row) => !row.sent && row.dueAt <= Date.now()).slice(0, limit)
      .map(({ runId, dispatchId }) => ({ runId, dispatchId }));
  }
  dispatched(item: Dispatch): void {
    this.outbox.find((row) => row.dispatchId === item.dispatchId)!.sent = true;
  }
  claim(item: Dispatch, leaseMs: number): Claim | null {
    const run = this.run(item.runId);
    const current = this.outbox.filter((row) => row.runId === item.runId).at(-1);
    if (this.paused || run.status !== "queued" || current?.dispatchId !== item.dispatchId) return null;
    const token = `t${++this.serial}`;
    this.leases.set(run.id, { token, until: Date.now() + leaseMs });
    Object.assign(run, { status: "running", attempts: run.attempts + 1 });
    return { config, run: { ...run }, token };
  }
  owns({ run, token }: Claim): boolean {
    const lease = this.leases.get(run.id);
    return lease?.token === token && lease.until > Date.now();
  }
  checkpoint(claim: Claim, step: string): void {
    if (!this.owns(claim)) throw new Error("fenced");
    this.run(claim.run.id).step = step;
  }
  finish(claim: Claim, outcome: Outcome): void {
    if (!this.owns(claim)) throw new Error("fenced");
    this.leases.delete(claim.run.id);
    if (outcome.status === "transient") this.retryLater(claim.run.id, outcome.result, BACKOFF_MS);
    else Object.assign(this.run(claim.run.id), { status: outcome.status, result: outcome.result });
  }
  cancel(runId: string): Run {
    const run = this.run(runId);
    if (!["queued", "running"].includes(run.status)) throw new Error("Run already ended.");
    this.leases.delete(runId);
    return Object.assign(run, { status: "cancelled" });
  }
  private retryLater(runId: string, result: string, delay: number): void {
    const run = this.run(runId);
    const spent = run.attempts >= MAX_ATTEMPTS;
    Object.assign(run, { status: spent ? "failed" : "queued", result });
    if (!spent) this.request(runId, delay);
  }
}

/** Delivers in order through one slot, like the real queue, but only while its consumer is attached. */
class FakeQueue implements DeliveryQueue {
  enqueued: Dispatch[] = [];
  readonly stopping = new AbortController();
  private consume?: (item: Dispatch, signal: AbortSignal) => Promise<void>;
  private slot: Promise<void> = Promise.resolve();

  async enqueue(item: Dispatch): Promise<void> {
    this.enqueued.push(item);
    this.slot = this.slot.then(() => this.consume?.(item, this.stopping.signal));
  }
  start(consume: (item: Dispatch, signal: AbortSignal) => Promise<void>): void { this.consume = consume; }
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.slot;
  }
}

const ok: Outcome = { status: "succeeded", result: "done" };
/** Ends only when its signal aborts, as well-behaved I/O does. */
const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

describe("Dispatcher", () => {
  let store: FakeStore;
  let queue: FakeQueue;
  let jobs: JobTrackerService;
  let errors: string[];
  let dispatcher: Dispatcher;
  let execute: ReturnType<typeof vi.fn<Handler["execute"]>>;

  const build = (options: Partial<DispatcherOptions> = {}, registry?: Registry) =>
    new Dispatcher(
      store as unknown as RunStore,
      registry ?? ({
        get: () => ({ name: "report", version: 1, schema: z.object({}), triggers: ["manual"], execute }),
      } as unknown as Registry),
      queue,
      jobs,
      { ...TIMING, onError: (stage, code) => errors.push(`${stage}:${code}`), ...options }
    );
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** Starts the dispatcher with one admitted run and waits until its handler is running. */
  const running = async () => {
    store.admit("run-1");
    dispatcher.start();
    await advance(0);
    expect(execute).toHaveBeenCalledTimes(1);
    return execute.mock.calls[0][0] as Execution;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    store = new FakeStore();
    queue = new FakeQueue();
    jobs = new JobTrackerService();
    errors = [];
    execute = vi.fn<Handler["execute"]>(async () => ok);
    dispatcher = build();
  });
  afterEach(async () => {
    const stopped = dispatcher.stop();
    await advance(TIMING.graceMs);
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("hands a due run to the queue once and records its result", async () => {
    const context = await running();
    expect(context.config).toEqual(config);
    expect(store.run("run-1")).toMatchObject({ status: "succeeded", result: "done", attempts: 1 });
    await advance(5_000);
    expect(queue.enqueued).toEqual([{ runId: "run-1", dispatchId: "d1" }]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(store.recoveries).toBeGreaterThan(4);
  });

  it("executes a dispatch once when it was enqueued but not acknowledged", async () => {
    const acknowledge = vi.spyOn(store, "dispatched").mockImplementationOnce(() => {
      throw Object.assign(new Error("private detail"), { code: "SQLITE_BUSY" });
    });
    store.admit("run-1");
    dispatcher.start();
    await advance(TIMING.tickMs);
    expect(acknowledge).toHaveBeenCalledTimes(2);
    expect(queue.enqueued).toHaveLength(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(errors).toEqual(["tick:SQLITE_BUSY"]);
  });

  it("does not mark a dispatch as delivered when the queue refused it", async () => {
    vi.spyOn(queue, "enqueue").mockRejectedValueOnce(new Error("disk full"));
    store.admit("run-1");
    await expect(dispatcher.tick()).rejects.toThrow("disk full");
    expect(store.due(10)).toHaveLength(1);
    dispatcher.start();
    await advance(0);
    expect(store.run("run-1").status).toBe("succeeded");
  });

  it("shares one pass between overlapping ticks", async () => {
    store.admit("run-1");
    await Promise.all([dispatcher.tick(), dispatcher.tick()]);
    expect(queue.enqueued).toHaveLength(1);
  });

  it("leaves a held run untouched", async () => {
    store.paused = true;
    store.admit("run-1");
    dispatcher.start();
    await advance(0);
    expect(queue.enqueued).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    expect(jobs.listActive()).toEqual([]);
    expect(store.run("run-1")).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("frees the slot for the next run while one waits for a person", async () => {
    execute.mockImplementation(async ({ run }) =>
      run.id === "run-1" ? { status: "waiting_for_login", result: "login_required" } : ok);
    store.admit("run-1");
    store.admit("run-2");
    dispatcher.start();
    await advance(0);
    expect(store.run("run-1").status).toBe("waiting_for_login");
    expect(store.run("run-2").status).toBe("succeeded");
    expect(jobs.listActive()).toEqual([]);
    const report = formatJobsReport({ active: [], recent: jobs.listRecent() });
    expect(report).toContain("⏸</td><td>Monthly report — <i>waiting for login</i>");
    expect(report).toContain("✅</td><td>Monthly report</td>");
  });

  it("leaves retry timing and the attempt budget to the store and hides what the handler threw", async () => {
    execute.mockRejectedValue(new TypeError("IBAN IT60X0542811101000000123456"));
    await running();
    expect(store.run("run-1")).toMatchObject({ status: "queued", result: "handler_error", attempts: 1 });
    await advance(BACKOFF_MS - 1);
    expect(execute).toHaveBeenCalledTimes(1);
    await advance(TIMING.tickMs + BACKOFF_MS * 3);
    expect(execute).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(store.run("run-1")).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(errors).toEqual(Array(MAX_ATTEMPTS).fill("execute:TypeError"));
    expect(JSON.stringify([[...store.runs.values()], jobs.listRecent()])).not.toContain("IBAN");
  });

  it("fails a run whose handler is not registered, without a retry", async () => {
    dispatcher = build({}, { get: () => { throw new Error("unknown"); } } as unknown as Registry);
    store.admit("run-1");
    dispatcher.start();
    await advance(0);
    expect(store.run("run-1")).toMatchObject({ status: "failed", result: "handler_unavailable" });
  });

  it("shows checkpoints as live progress", async () => {
    let next = () => {};
    execute.mockImplementation(async (context) => {
      context.checkpoint("download");
      await new Promise<void>((resolve) => { next = resolve; });
      return ok;
    });
    await running();
    expect(store.run("run-1").step).toBe("download");
    expect(jobs.listActive()).toMatchObject([
      { id: "run-1", kind: "automation", title: "Monthly report", phase: "download", canCancel: true },
    ]);
    next();
    await advance(0);
    expect(jobs.listRecent()).toMatchObject([{ id: "run-1", status: "completed" }]);
  });

  it("aborts on timeout and schedules a retry once the handler has closed", async () => {
    execute.mockImplementation(({ signal }) => untilAborted(signal));
    const { signal } = await running();
    await advance(TIMING.timeoutMs - 1);
    expect(signal.aborted).toBe(false);
    await advance(1);
    expect(signal.aborted).toBe(true);
    expect(store.run("run-1")).toMatchObject({ status: "queued", result: "timeout" });
  });

  it("keeps the outcome of work that completed during the abort", async () => {
    execute.mockImplementation(({ signal }) => untilAborted(signal).catch(() => ok));
    await running();
    await advance(TIMING.timeoutMs);
    expect(store.run("run-1").status).toBe("succeeded");
  });

  it("marks a handler that ignores its abort as uncertain and blocks its late effects", async () => {
    let wake = () => {};
    let effects = 0;
    let refused: unknown;
    execute.mockImplementationOnce(async ({ guard }) => {
      await new Promise<void>((resolve) => { wake = resolve; });
      try {
        guard();
        effects++;
      } catch (error) {
        refused = error;
      }
      return ok;
    });
    await running();
    store.admit("run-2");
    await advance(TIMING.timeoutMs + TIMING.graceMs - 1);
    expect(store.run("run-1").status).toBe("running");
    await advance(1);
    expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "timeout_unsettled" });
    expect(store.run("run-2").status).toBe("succeeded");
    wake();
    await advance(0);
    expect(refused).toMatchObject({ code: "timeout" });
    expect(effects).toBe(0);
    expect(store.run("run-1").status).toBe("uncertain");
  });

  it("cancels a running job through its abort signal", async () => {
    execute.mockImplementation(({ signal }) => untilAborted(signal));
    const { signal } = await running();
    expect(dispatcher.cancel("run-1").status).toBe("cancelled");
    expect(signal.aborted).toBe(true);
    await advance(0);
    expect(store.run("run-1").status).toBe("cancelled");
    expect(jobs.listRecent()).toMatchObject([{ status: "cancelled" }]);
    expect(() => dispatcher.cancel("run-1")).toThrow("already ended");
  });

  it("cancels from the jobs list and never starts a run cancelled in the queue", async () => {
    execute.mockImplementation(({ signal }) => untilAborted(signal));
    await running();
    store.admit("run-2");
    await advance(TIMING.tickMs);
    dispatcher.cancel("run-2");
    expect(jobs.cancelJob("run-1").ok).toBe(true);
    await advance(0);
    expect(store.run("run-1").status).toBe("cancelled");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("notices within one check that another process took the run away", async () => {
    execute.mockImplementation(({ signal }) => untilAborted(signal));
    const { signal } = await running();
    store.cancel("run-1");
    await advance(TIMING.ownershipMs);
    expect(signal.reason).toMatchObject({ code: "ownership_lost" });
    expect(store.run("run-1").status).toBe("cancelled");
  });

  it("refuses an effect as soon as ownership is lost, before the periodic check", async () => {
    let effects = 0;
    execute.mockImplementation(async ({ guard, checkpoint }) => {
      guard();
      effects++;
      store.cancel("run-1");
      checkpoint("sent");
      effects++;
      return ok;
    });
    const { signal } = await running();
    await advance(0);
    expect(effects).toBe(1);
    expect(signal.aborted).toBe(true);
    expect(store.run("run-1")).toMatchObject({ status: "cancelled", step: "" });
  });

  it("does not treat a failed ownership check as a lost claim", async () => {
    execute.mockImplementation(({ signal }) => untilAborted(signal));
    const { signal } = await running();
    vi.spyOn(store, "owns").mockImplementationOnce(() => { throw new Error("busy"); });
    await advance(TIMING.ownershipMs);
    expect(errors).toEqual(["execute:Error"]);
    expect(signal.aborted).toBe(false);
  });

  it("recovers through the lease when a result could not be recorded", async () => {
    vi.spyOn(store, "finish").mockImplementationOnce(() => { throw new Error("busy"); });
    await running();
    expect(errors).toEqual(["finish:Error"]);
    expect(store.run("run-1").status).toBe("running");
    await advance(TIMING.leaseMs);
    expect(store.run("run-1")).toMatchObject({ status: "succeeded", attempts: 2 });
  });

  it("aborts on shutdown, schedules a retry and admits nothing new", async () => {
    execute.mockImplementation(({ signal }) => untilAborted(signal));
    await running();
    await dispatcher.stop();
    expect(store.run("run-1")).toMatchObject({ status: "queued", result: "shutdown" });
    store.admit("run-2");
    await dispatcher.tick();
    await advance(BACKOFF_MS * 2);
    expect(queue.enqueued).toHaveLength(1);
  });

  it("leaves the lease to recovery when a handler outlives the shutdown", async () => {
    execute.mockImplementation(() => new Promise(() => {}));
    await running();
    const stopped = dispatcher.stop();
    await advance(TIMING.graceMs);
    await stopped;
    expect(store.run("run-1")).toMatchObject({ status: "running", result: null });
    expect(jobs.listActive()).toEqual([]);
  });

  it("runs, retries and drains over the real queue", async () => {
    vi.useRealTimers();
    const dir = mkdtempSync(join(tmpdir(), "toro-dispatcher-"));
    const real = new Dispatcher(
      store as unknown as RunStore,
      { get: () => ({ execute }) } as unknown as Registry,
      new LitequeQueue(join(dir, "automation-queue.db")),
      jobs,
      { ...TIMING, tickMs: 20 }
    );
    try {
      execute.mockResolvedValueOnce({ status: "transient", result: "offline" });
      vi.spyOn(store, "request").mockImplementation((runId) => FakeStore.prototype.request.call(store, runId, 0));
      store.admit("run-1");
      store.admit("run-2");
      real.start();
      await vi.waitFor(() => {
        expect(store.run("run-1")).toMatchObject({ status: "succeeded" });
        expect(store.run("run-2")).toMatchObject({ status: "succeeded" });
      }, 5_000);
      expect(execute).toHaveBeenCalledTimes(3);
    } finally {
      await real.stop();
      rmSync(dir, { recursive: true, force: true });
      vi.useFakeTimers();
    }
  });

  it("rejects a lease that could expire during execution", () => {
    expect(() => build({ leaseMs: TIMING.timeoutMs + TIMING.graceMs })).toThrow("must outlive");
    expect(() => new Dispatcher(store as unknown as RunStore, {} as Registry, queue)).not.toThrow();
  });
});
