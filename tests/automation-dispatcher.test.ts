import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  Automation, Claim, DeliveryQueue, Dispatch, Execution, Handler, Outcome, Registry, Run, RunStore,
} from "../src/automations/contracts.js";
import { Dispatcher, type DispatcherOptions } from "../src/automations/dispatcher.js";
import { LitequeQueue } from "../src/automations/queue.js";
import { AutomationStore } from "../src/automations/store.js";
import { createDatabase } from "../src/db/client.js";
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
const PRIVATE = "Mario Rossi IT60X0542811101000000123456";
const busy = () => Object.assign(new Error(PRIVATE), { code: "SQLITE_BUSY" });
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

  it.each([
    ["a handler that uses a browser", "visit", true, 10 * 60_000],
    ["the browser task", "browser_task", undefined, 10 * 60_000],
    ["a workflow with a browser", "workflow", true, 10 * 60_000, "browser.open"],
    ["a workflow without a browser", "workflow", true, TIMING.timeoutMs, "calendar.read"],
    ["any other handler", "report", undefined, TIMING.timeoutMs],
  ])("gives %s its own time limit, inside a lease that outlives it", async (_name, handler, usesBrowser, limit, action) => {
    const database = createDatabase(":memory:");
    try {
      const real = new AutomationStore(database);
      const { nextAt: _nextAt, id: _id, revision: _revision, enabled: _enabled, retired: _retired, ...definition } = config;
      const parameters = action ? { checklist: [{ id: "first", action }] } : definition.parameters;
      const { id } = real.create({ ...definition, handler, parameters }, null);
      real.setState(id, 1, "resume");
      const run = real.admit(id, 1, "event-1");
      execute.mockImplementation(({ signal }) => untilAborted(signal));
      dispatcher = new Dispatcher(real, {
        get: () => ({ name: handler, version: 1, schema: z.object({}), triggers: ["manual"], usesBrowser, execute }),
      } as unknown as Registry, queue, jobs, { ...TIMING, browserTimeoutMs: 10 * 60_000 });
      const started = Date.now();
      dispatcher.start();
      await advance(0);
      const [{ signal }] = execute.mock.calls[0];
      const lease = database.sqlite.prepare("SELECT lease_until FROM automation_runs WHERE id = ?").pluck().get(run.id) as string;
      expect(Date.parse(lease) - started).toBeGreaterThan(limit + TIMING.graceMs);
      await advance(limit - 1);
      expect(signal.aborted).toBe(false);
      await advance(1);
      expect(signal.aborted).toBe(true);
      expect(real.run(run.id)).toMatchObject({ status: "queued", result: "timeout" });
      const stopped = dispatcher.stop();
      await advance(TIMING.graceMs);
      await stopped;
    } finally {
      database.close();
    }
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

  describe("a checkpoint after an effect", () => {
    let effects: number;
    /** Ends the run early while its effect is in flight. */
    const interruptions: Record<string, () => Promise<void>> = {
      timeout: async () => { await advance(TIMING.timeoutMs); },
      shutdown: async () => {
        const stopped = dispatcher.stop();
        await advance(0);
        await stopped;
      },
    };
    const restart = () => {
      queue = new FakeQueue();
      dispatcher = build();
      dispatcher.start();
    };
    /** Performs its effect once per run that does not remember it. The effect ends during the abort. */
    const send = async ({ run, signal, guard, checkpoint }: Execution): Promise<Outcome> => {
      if (run.step === "sent") return ok;
      guard();
      await untilAborted(signal).catch(() => undefined);
      effects++;
      checkpoint("sent");
      guard();
      return ok;
    };

    beforeEach(() => { effects = 0; });

    it.each(["timeout", "shutdown"])("is stored during the grace after a %s, so the retry does not repeat it", async (code) => {
      execute.mockImplementation(send);
      await running();
      await interruptions[code]();
      expect(store.run("run-1")).toMatchObject({ status: "queued", step: "sent", result: code });
      if (code === "shutdown") restart();
      await advance(BACKOFF_MS + TIMING.tickMs);
      expect(store.run("run-1")).toMatchObject({ status: "succeeded", attempts: 2 });
      expect(effects).toBe(1);
      expect(errors).toEqual([]);
    });

    it.each(["timeout", "shutdown"])("leaves the run uncertain when it cannot be stored after a %s", async (code) => {
      execute.mockImplementation(send);
      vi.spyOn(store, "checkpoint").mockImplementation(() => { throw busy(); });
      await running();
      await interruptions[code]();
      expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "checkpoint_failed", step: "" });
      if (code === "shutdown") restart();
      await advance(TIMING.leaseMs * 2);
      expect(effects).toBe(1);
      expect(errors).toEqual(["checkpoint:SQLITE_BUSY"]);
    });

    it.each(["checkpoint", "owns"] as const)("leaves the run uncertain when %s fails without an abort", async (method) => {
      execute.mockImplementation(async ({ guard, checkpoint }) => {
        guard();
        effects++;
        vi.spyOn(store, method).mockImplementationOnce(() => { throw busy(); });
        checkpoint("sent");
        return ok;
      });
      await running();
      expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "checkpoint_failed" });
      await advance(TIMING.leaseMs * 2);
      expect(effects).toBe(1);
      expect(errors).toEqual(["checkpoint:SQLITE_BUSY"]);
    });

    it.each(["transient", "waiting_for_login", "waiting_for_approval", "review", "failed"] as const)(
      "that failed is not hidden by a handler that returns %s", async (status) => {
        vi.spyOn(store, "checkpoint").mockImplementation(() => { throw busy(); });
        execute.mockImplementation(async ({ checkpoint }) => {
          try { checkpoint("sent"); } catch { /* swallowed */ }
          return { status, result: "offline" };
        });
        await running();
        expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "checkpoint_failed" });
      });

    it("that failed does not matter once the run succeeded or a later one was stored", async () => {
      vi.spyOn(store, "checkpoint").mockImplementationOnce(() => { throw busy(); }).mockImplementationOnce(() => { throw busy(); });
      execute.mockImplementation(async ({ run, checkpoint }) => {
        expect(() => checkpoint("sent")).toThrow();
        if (run.id === "run-1") return ok;
        checkpoint("sent");
        return { status: "waiting_for_login", result: "login_required" };
      });
      store.admit("run-1");
      store.admit("run-2");
      dispatcher.start();
      await advance(0);
      expect(store.run("run-1").status).toBe("succeeded");
      expect(store.run("run-2")).toMatchObject({ status: "waiting_for_login", step: "sent" });
    });

    it("that failed is recorded even when the handler outlives the shutdown", async () => {
      vi.spyOn(store, "checkpoint").mockImplementation(() => { throw busy(); });
      execute.mockImplementation(async ({ checkpoint }) => {
        try { checkpoint("sent"); } catch { /* still closing its browser */ }
        return new Promise(() => {});
      });
      await running();
      const stopped = dispatcher.stop();
      await advance(TIMING.graceMs);
      await stopped;
      expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "checkpoint_failed" });
    });

    it("is refused once the claim is lost, even after an abort", async () => {
      let refused: unknown;
      execute.mockImplementation(async ({ signal, checkpoint }) => {
        await untilAborted(signal).catch(() => undefined);
        store.cancel("run-1");
        try { checkpoint("sent"); } catch (error) { refused = error; }
        throw refused;
      });
      await running();
      await advance(TIMING.timeoutMs);
      expect(refused).toMatchObject({ name: "InterruptedError" });
      expect(store.run("run-1")).toMatchObject({ status: "cancelled", step: "" });
      expect(errors).toEqual([]);
    });

    it("never relaxes guard, which still refuses new effects after the abort", async () => {
      let refused: unknown;
      execute.mockImplementation(async ({ signal, guard, checkpoint }) => {
        await untilAborted(signal).catch(() => undefined);
        checkpoint("sent");
        try { guard(); } catch (error) { refused = error; }
        return ok;
      });
      await running();
      await advance(TIMING.timeoutMs);
      expect(refused).toMatchObject({ code: "timeout" });
      expect(store.run("run-1")).toMatchObject({ status: "succeeded", step: "sent" });
    });

    describe("when the uncertain outcome cannot be stored either", () => {
      let finish: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        vi.spyOn(store, "checkpoint").mockImplementation(() => { throw busy(); });
        finish = vi.spyOn(store, "finish").mockImplementation(() => { throw busy(); });
        execute.mockImplementation(async ({ guard, checkpoint }) => {
          guard();
          effects++;
          checkpoint("sent");
          return ok;
        });
      });

      it("records it as soon as the store works again", async () => {
        await running();
        expect(store.run("run-1").status).toBe("running");
        finish.mockRestore();
        await advance(TIMING.tickMs);
        expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "checkpoint_failed", attempts: 1 });
      });

      it("does not execute the run again after its lease expired", async () => {
        await running();
        await advance(TIMING.leaseMs - TIMING.tickMs);
        const owns = vi.spyOn(store, "owns").mockReturnValue(false);
        await advance(TIMING.tickMs);
        owns.mockRestore();
        finish.mockRestore();
        await advance(BACKOFF_MS + TIMING.leaseMs);
        expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "checkpoint_failed" });
        expect(effects).toBe(1);
        expect(jobs.listActive()).toEqual([]);
      });

      it("tries once more on shutdown", async () => {
        await running();
        finish.mockRestore();
        await dispatcher.stop();
        expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "checkpoint_failed" });
      });

      it("prunes cancelled terminal runs from unrecorded instead of polling forever", async () => {
        await running();
        store.cancel("run-1");
        finish.mockRestore();
        const owns = vi.spyOn(store, "owns");
        await advance(TIMING.tickMs);
        owns.mockClear();
        await advance(TIMING.tickMs * 3);
        expect(owns).not.toHaveBeenCalled();
      });
    });

    it("ends uncertain when another connection really locks the database", async () => {
      const dir = mkdtempSync(join(tmpdir(), "toro-dispatcher-"));
      const file = join(dir, "toro.db");
      const database = createDatabase(file);
      const other = new Database(file);
      try {
        database.sqlite.pragma("busy_timeout = 0");
        const real = new AutomationStore(database);
        const { name, handler, version, parameters, trigger, mode } = config;
        const draft = real.create({ name, handler, version, parameters, trigger, mode }, null);
        real.setState(draft.id, draft.revision, "resume");
        const { id } = real.admit(draft.id, draft.revision, "event-1");
        execute.mockImplementation(async ({ guard, checkpoint }) => {
          guard();
          effects++;
          other.exec("BEGIN IMMEDIATE");
          checkpoint("sent");
          return ok;
        });
        store = real as unknown as FakeStore;
        dispatcher = build();
        dispatcher.start();
        await advance(0);
        // The tick that handed the run over cannot write either.
        expect(errors).toEqual(["checkpoint:SQLITE_BUSY", "finish:SQLITE_BUSY", "tick:SQLITE_BUSY"]);
        expect(real.run(id).status).toBe("running");
        other.exec("ROLLBACK");
        await advance(TIMING.tickMs);
        expect(real.run(id)).toMatchObject({ status: "uncertain", result: "checkpoint_failed", step: "", attempts: 1 });
        await advance(TIMING.leaseMs * 2);
        expect(effects).toBe(1);
        await dispatcher.stop();
      } finally {
        other.close();
        database.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("diagnostic codes", () => {
    const visible = () => JSON.stringify([[...store.runs.values()], jobs.listActive(), jobs.listRecent(), errors]);

    it.each([
      "heartbeat", "retrieve", "portal_download", "waiting_for_browser", "step:2", "login_required",
      "earlier_delivery_uncertain", "preview_ok", "missing_total", "a".repeat(64),
    ])("keeps %s", async (code) => {
      execute.mockImplementation(async ({ checkpoint }) => {
        checkpoint(code);
        return { status: "succeeded", result: code };
      });
      await running();
      expect(store.run("run-1")).toMatchObject({ status: "succeeded", step: code, result: code });
      expect(errors).toEqual([]);
    });

    it.each([PRIVATE, "", "mario@example.com", "sent_to_393331234567", "due\nEUR 83", "a".repeat(65), undefined, 7])(
      "refuses the step %j and leaves the run uncertain", async (step) => {
        execute.mockImplementation(async ({ checkpoint }) => {
          checkpoint(step as string);
          return ok;
        });
        await running();
        expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "checkpoint_failed", step: "" });
        expect(errors).toEqual(["checkpoint:invalid_step"]);
        expect(visible()).not.toContain("Mario");
      });

    it.each([PRIVATE, "", "a".repeat(65), undefined, { text: PRIVATE }])(
      "keeps the status but not the result %j", async (result) => {
        execute.mockResolvedValue({ status: "failed", result: result as string });
        await running();
        expect(store.run("run-1")).toMatchObject({ status: "failed", result: "invalid_result" });
        expect(jobs.listRecent()).toMatchObject([{ status: "failed", error: "invalid_result" }]);
        expect(errors).toEqual(["execute:invalid_result"]);
        expect(visible()).not.toContain("Mario");
      });

    it.each([undefined, null, "succeeded", {}, { status: "running", result: "done" }, { status: "queued", result: "done" },
      { status: "toString", result: "done" }, { status: PRIVATE, result: "done" }])(
      "treats the outcome %j as uncertain", async (outcome) => {
        execute.mockResolvedValue(outcome as unknown as Outcome);
        await running();
        expect(store.run("run-1")).toMatchObject({ status: "uncertain", result: "invalid_outcome" });
        await advance(TIMING.leaseMs * 2);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(errors).toEqual(["execute:invalid_outcome"]);
        expect(visible()).not.toContain("Mario");
      });

    it("does not show an unsafe step stored earlier, but still gives it to the handler", async () => {
      execute.mockImplementation(({ signal }) => untilAborted(signal));
      store.admit("run-1");
      store.run("run-1").step = PRIVATE;
      dispatcher.start();
      await advance(0);
      expect(execute.mock.calls[0][0].run.step).toBe(PRIVATE);
      expect(jobs.listActive()).toMatchObject([{ phase: "Starting" }]);
    });

    it.each([
      [Object.assign(new TypeError(PRIVATE), { code: PRIVATE }), "TypeError"],
      [Object.assign(new Error(PRIVATE), { name: PRIVATE }), "unknown"],
      [Object.assign(new Error(PRIVATE), { code: 23505 }), "Error"],
      [{ code: { text: PRIVATE }, name: [PRIVATE] }, "unknown"],
      [PRIVATE, "unknown"],
      [undefined, "unknown"],
    ])("reports a thrown value by its code or class only (%#)", async (thrown, code) => {
      execute.mockRejectedValueOnce(thrown);
      await running();
      expect(errors).toEqual([`execute:${code}`]);
      expect(store.run("run-1").result).toBe("handler_error");
      expect(visible()).not.toContain("Mario");
    });
  });

  it("finishes a run even if the error listener throws", async () => {
    dispatcher = build({ onError: () => { throw new Error("logger closed"); } });
    execute.mockRejectedValueOnce(new Error("offline"));
    await running();
    expect(store.run("run-1")).toMatchObject({ status: "queued", result: "handler_error" });
    expect(jobs.listActive()).toEqual([]);
  });

  it("leaves nothing running when a finished handler still uses its guard", async () => {
    const { guard } = await running();
    expect(() => guard()).toThrow("ownership_lost");
    expect(vi.getTimerCount()).toBe(1); // the tick
  });

  it("rejects a lease that could expire during execution", () => {
    expect(() => build({ leaseMs: TIMING.timeoutMs + TIMING.graceMs })).toThrow("must outlive");
    expect(() => new Dispatcher(store as unknown as RunStore, {} as Registry, queue)).not.toThrow();
  });
});
