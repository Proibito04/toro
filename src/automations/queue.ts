import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { buildDBClient, Runner, SqliteQueue } from "liteque";
import type { DeliveryQueue, Dispatch } from "./contracts.js";
import { errorCode, notify, type ErrorListener } from "./dispatcher.js";

const QUEUE_NAME = "automation-dispatch";
const POLL_MS = 250;
/** Only a backstop: the consumer must end each delivery itself, because Liteque frees the slot while the late promise still runs. */
const DELIVERY_TIMEOUT_SECS = 3600;
/** On stop, the current delivery first gets time to end normally, then time to react to its abort signal. */
const DRAIN_MS = 10_000;
const ABORT_MS = 10_000;

type Stage = "dequeue" | "ack";

/**
 * Liteque ends its polling loop on a storage error, and a failed acknowledgment becomes an unhandled rejection.
 * Neither may take Toro down: an unacknowledged delivery only comes back as a duplicate.
 */
class DispatchQueue extends SqliteQueue<Dispatch> {
  /** Liteque's stop() still dequeues one more job when it arrives while another one is running. */
  closed = false;
  onError?: ErrorListener<Stage>;
  /** The error every poll has met since the last one that worked. */
  private outage?: string;

  override async attemptDequeue(options: { timeoutSecs: number }) {
    if (this.closed) return null;
    try {
      const job = await super.attemptDequeue(options);
      this.outage = undefined;
      return job;
    } catch (error) {
      // Reported once per outage: polling repeats it four times a second.
      const code = errorCode(error);
      if (code !== this.outage) notify(this.onError, "dequeue", code);
      this.outage = code;
      return null;
    }
  }

  override async finalize(...args: Parameters<SqliteQueue<Dispatch>["finalize"]>) {
    await super.finalize(...args).catch((error) => notify(this.onError, "ack", errorCode(error)));
  }
}

/**
 * Durable at-least-once delivery of dispatch IDs, serial by default, in a file of its own.
 * Attempts, backoff and deduplication belong to Toro's run store. One process may start each file.
 */
export class LitequeQueue implements DeliveryQueue {
  private readonly db: ReturnType<typeof buildDBClient>;
  private readonly queue: DispatchQueue;
  private readonly aborting = new AbortController();
  private runner?: Runner<Dispatch>;
  private loop?: Promise<void>;
  private stopped?: Promise<void>;

  /** `onError` hears about storage errors the queue survives: a poll or an acknowledgment that failed. */
  constructor(file: string, onError?: ErrorListener<Stage>, private readonly concurrency = 1) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = buildDBClient(file, { runMigrations: true });
    // Toro records a dispatch as delivered after enqueue returns, so the row must survive a power cut.
    this.db.$client.pragma("synchronous = FULL");
    this.queue = new DispatchQueue(QUEUE_NAME, this.db, {
      defaultJobArgs: { numRetries: 0 },
      keepFailedJobs: false,
    });
    this.queue.onError = onError;
  }

  async enqueue({ runId, dispatchId }: Dispatch): Promise<void> {
    // Coalesce repeated handovers while the original is pending. The run store
    // remains authoritative after Liteque removes a successful delivery.
    await this.queue.enqueue({ runId, dispatchId }, { idempotencyKey: dispatchId });
  }

  start(consume: (item: Dispatch, signal: AbortSignal) => Promise<void>): void {
    if (this.runner || this.stopped) throw new Error("The automation queue can only be started once.");
    // Whatever is still "running" belongs to a process that died. Liteque would drop it once expired.
    this.db.$client
      .prepare("UPDATE tasks SET status = 'pending', numRunsLeft = maxNumRuns, expireAt = NULL WHERE queue = ? AND status = 'running'")
      .run(QUEUE_NAME);
    this.runner = new Runner<Dispatch>(
      this.queue,
      { run: ({ data, abortSignal }) => consume(data, AbortSignal.any([abortSignal, this.aborting.signal])) },
      { concurrency: this.concurrency, pollIntervalMs: POLL_MS, timeoutSecs: DELIVERY_TIMEOUT_SECS }
    );
    this.loop = this.runner.run();
  }

  stop(): Promise<void> {
    return (this.stopped ??= this.drain());
  }

  private async drain(): Promise<void> {
    this.queue.closed = true;
    this.runner?.stop();
    if (this.loop && !(await endsWithin(this.loop, DRAIN_MS))) {
      this.aborting.abort();
      await endsWithin(this.loop, ABORT_MS);
    }
    this.db.$client.close();
  }
}

async function endsWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}
