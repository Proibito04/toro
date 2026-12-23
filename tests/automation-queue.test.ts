import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Dispatch } from "../src/automations/contracts.js";
import { LitequeQueue } from "../src/automations/queue.js";

const dispatch = (n: number): Dispatch => ({ runId: `run-${n}`, dispatchId: `dispatch-${n}` });

describe("LitequeQueue", () => {
  let dir: string;
  let file: string;
  let open: LitequeQueue[];

  const queue = (onError?: ConstructorParameters<typeof LitequeQueue>[1]) => {
    const created = new LitequeQueue(file, onError);
    open.push(created);
    return created;
  };
  const rows = () => {
    const db = new Database(file, { readonly: true });
    try {
      return db.prepare("SELECT payload, status, maxNumRuns FROM tasks ORDER BY id").all() as {
        payload: string;
        status: string;
        maxNumRuns: number;
      }[];
    } finally {
      db.close();
    }
  };
  /** Runs a queue in another process, prints what it receives and kills it without any cleanup. */
  const killedProcess = async (body: string, until: string) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", `
        import { LitequeQueue } from ${JSON.stringify(join(process.cwd(), "src/automations/queue.ts"))};
        const queue = new LitequeQueue(process.argv[1]);
        ${body}
      `, file],
      { stdio: ["ignore", "pipe", "inherit"] }
    );
    const exited = new Promise((resolve) => child.once("exit", resolve));
    let output = "";
    for await (const chunk of child.stdout) {
      output += chunk;
      if (output.includes(until)) break;
    }
    child.kill("SIGKILL");
    await exited;
    expect(output).toContain(until);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "toro-queue-"));
    file = join(dir, "nested", "automation-queue.db");
    open = [];
  });

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(open.map((q) => q.stop()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores nothing but the two IDs and allows a single delivery", async () => {
    await queue().enqueue({ ...dispatch(1), secret: "invoice.pdf" } as Dispatch);
    const [row] = rows();
    expect(JSON.parse(row.payload)).toEqual(dispatch(1));
    expect(row).toMatchObject({ status: "pending", maxNumRuns: 1 });
  });

  it("coalesces duplicate handovers until the transport row is acknowledged", async () => {
    const q = queue();
    await q.enqueue(dispatch(1));
    await q.enqueue(dispatch(1));
    expect(rows()).toHaveLength(1);
    q.start(async () => {});
    await vi.waitFor(() => expect(rows()).toHaveLength(0));
    await q.enqueue(dispatch(1));
    expect(rows()).toHaveLength(1);
  });

  it("delivers one dispatch at a time and forgets it afterwards", async () => {
    const q = queue();
    for (const n of [1, 2, 3]) await q.enqueue(dispatch(n));
    const seen: string[] = [];
    let running = 0;
    let peak = 0;
    q.start(async (item) => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen.push(item.runId);
      running--;
    });
    await vi.waitFor(() => expect(rows()).toEqual([]));
    expect(seen.sort()).toEqual(["run-1", "run-2", "run-3"]);
    expect(peak).toBe(1);
  });

  it("never retries a failed delivery and keeps serving the next one", async () => {
    const q = queue();
    await q.enqueue(dispatch(1));
    const consume = vi.fn(async ({ runId }: Dispatch) => {
      if (runId === "run-1") throw new Error("private detail");
    });
    q.start(consume);
    await vi.waitFor(() => expect(consume).toHaveBeenCalledTimes(1));
    await q.enqueue(dispatch(2));
    await vi.waitFor(() => expect(consume).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(rows()).toEqual([]));
    expect(consume.mock.calls.map(([item]) => item.runId)).toEqual(["run-1", "run-2"]);
  });

  it.each([
    ["reports", (errors: string[]) => (stage: string, code: string) => { errors.push(`${stage}:${code}`); }],
    ["survives a listener that throws on", (errors: string[]) => (stage: string, code: string) => {
      errors.push(`${stage}:${code}`);
      throw new Error("logger closed");
    }],
  ])("%s storage errors while polling and acknowledging", async (_, listen) => {
    const errors: string[] = [];
    const q = queue(listen(errors));
    const inner = (q as unknown as { db: { transaction: unknown; delete: unknown } }).db;
    const transaction = vi.spyOn(inner as never, "transaction" as never).mockImplementationOnce((() => {
      throw Object.assign(new Error("private detail"), { code: "SQLITE_BUSY" });
    }) as never);
    const acknowledge = vi.spyOn(inner as never, "delete" as never).mockImplementationOnce((() => {
      throw Object.assign(new Error("private detail"), { code: "private detail" });
    }) as never);
    const consume = vi.fn(async () => undefined);
    await q.enqueue(dispatch(1));
    q.start(consume);
    await vi.waitFor(() => expect(consume).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalled());
    expect(transaction.mock.calls.length).toBeGreaterThan(1);
    await q.enqueue(dispatch(2));
    await vi.waitFor(() => expect(consume).toHaveBeenCalledTimes(2));
    expect(errors).toEqual(["dequeue:SQLITE_BUSY", "ack:Error"]);
  });

  it("reports an outage once, and again after polling has recovered", async () => {
    const errors: string[] = [];
    const inner = (queue((stage, code) => errors.push(`${stage}:${code}`)) as unknown as {
      queue: { attemptDequeue(options: { timeoutSecs: number }): Promise<unknown>; db: object };
    }).queue;
    const poll = () => inner.attemptDequeue({ timeoutSecs: 1 });
    let code: string | null = null;
    const { transaction } = inner.db as { transaction: (...args: unknown[]) => unknown };
    vi.spyOn(inner.db as never, "transaction" as never).mockImplementation(((...args: unknown[]) => {
      if (code) throw Object.assign(new Error("private detail"), { code });
      return transaction.apply(inner.db, args);
    }) as never);
    for (code of ["SQLITE_BUSY", "SQLITE_BUSY", "SQLITE_FULL", null, "SQLITE_FULL"]) {
      // An empty queue is only looked at, without a transaction.
      (inner as unknown as { wasEmpty: boolean }).wasEmpty = false;
      await expect(poll()).resolves.toBeNull();
    }
    expect(errors).toEqual(["dequeue:SQLITE_BUSY", "dequeue:SQLITE_FULL", "dequeue:SQLITE_FULL"]);
  });

  it("delivers after a kill that followed enqueue", async () => {
    await killedProcess(
      `await queue.enqueue(${JSON.stringify(dispatch(1))}); console.log("queued"); setInterval(() => {}, 1000);`,
      "queued"
    );
    const consume = vi.fn(async () => undefined);
    queue().start(consume);
    await vi.waitFor(() => expect(consume).toHaveBeenCalledWith(dispatch(1), expect.any(AbortSignal)));
  });

  it("delivers again after a kill in the middle of a job", async () => {
    await killedProcess(
      `await queue.enqueue(${JSON.stringify(dispatch(1))});
       queue.start(async () => { console.log("started"); await new Promise((r) => setTimeout(r, 60_000)); });`,
      "started"
    );
    expect(rows()).toMatchObject([{ status: "running" }]);
    const consume = vi.fn(async () => undefined);
    queue().start(consume);
    await vi.waitFor(() => expect(consume).toHaveBeenCalledWith(dispatch(1), expect.any(AbortSignal)));
    await vi.waitFor(() => expect(rows()).toEqual([]));
  });

  it("lets the current delivery finish on stop and leaves the rest for the next start", async () => {
    const q = queue();
    await q.enqueue(dispatch(1));
    await q.enqueue(dispatch(2));
    let finish = () => {};
    const signals: AbortSignal[] = [];
    q.start((_, signal) => {
      signals.push(signal);
      return new Promise((resolve) => { finish = resolve; });
    });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const stopped = q.stop();
    expect(q.stop()).toBe(stopped);
    finish();
    await stopped;
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    expect(rows()).toMatchObject([{ status: "pending" }]);
  });

  it("bounds the drain even when a delivery ignores its abort signal", async () => {
    const errors: string[] = [];
    const q = queue((stage, code) => errors.push(`${stage}:${code}`));
    await q.enqueue(dispatch(1));
    let received: AbortSignal | undefined;
    let finish = () => {};
    q.start((_, signal) => {
      received = signal;
      return new Promise((resolve) => { finish = resolve; });
    });
    await vi.waitFor(() => expect(received).toBeDefined());

    vi.useFakeTimers();
    const stopped = q.stop();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(received!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(received!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    await stopped;
    vi.useRealTimers();

    // The late end meets a closed file. It must not surface as an unhandled rejection.
    finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rows()).toMatchObject([{ status: "running" }]);
    expect(errors).toEqual(["ack:TypeError"]);
  });

  it("starts once and refuses work after stop", async () => {
    const q = queue();
    q.start(async () => undefined);
    expect(() => q.start(async () => undefined)).toThrow("only be started once");
    await q.stop();
    await expect(q.enqueue(dispatch(1))).rejects.toThrow();
  });
});
