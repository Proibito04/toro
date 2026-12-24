import { eq } from "drizzle-orm";
import type { ToroDatabase } from "../../db/client.js";
import { t3Threads } from "../../db/schema.js";
import { T3Error, type T3Client, type T3EventName } from "./client.js";

const feeds: T3EventName[] = ["thread.run_settled", "thread.needs_input", "thread.input_resolved"];
const pollMs = 30_000;

export interface T3Report {
  threadId: string;
  origin: string;
  runId: string;
  type: "needs_input" | "run_settled";
  status: string;
}

interface Thread {
  latestRunId: string | null;
  status: string;
  pendingRequestCount: number;
  pendingQuestionRequestIds?: string[];
  relationshipToParent?: string;
  pendingBackgroundTasks?: unknown[];
  blockedOnThreadWait?: boolean;
}

interface WaitResult {
  timedOut: boolean;
  runId: string | null;
  status: string;
  resultRun?: { runId: string; status: string };
}

export class T3EventWatcher {
  private readonly cursors = new Map<T3EventName, string>();
  private readonly pending = new Set<string>();
  private readonly inputs = new Map<string, string>();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private generation = 0;
  private cycle: Promise<void> = Promise.resolve();
  private sweepAt = 0;

  constructor(
    private readonly database: ToroDatabase,
    private readonly client: Pick<T3Client, "callTool" | "pollEvents">,
    private readonly report: (event: T3Report) => void | Promise<void>,
    private readonly onError: (error: unknown) => void = console.warn,
    private readonly enabled: () => boolean = () => true
  ) {}

  readonly track = (threadId: string, origin: string, takeOver = false): void => {
    const insert = this.database.db.insert(t3Threads).values({ threadId, origin });
    if (takeOver) insert.onConflictDoUpdate({ target: t3Threads.threadId, set: { origin } }).run();
    else insert.onConflictDoNothing().run();
    this.pending.add(threadId);
  };

  start(): void {
    if (this.running) return;
    this.running = true;
    this.sweepAt = 0;
    const gen = ++this.generation;
    this.schedule(0, gen);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.cycle;
  }

  private schedule(delay: number, gen: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // A caller can restart before stop() has finished draining the previous poll.
      this.cycle = this.cycle.then(() => {
        return this.running && gen === this.generation ? this.poll() : pollMs;
      }).catch((error) => {
        this.onError(error);
        return pollMs;
      }).then((next) => {
        if (this.running && gen === this.generation) this.schedule(next, gen);
      });
    }, delay);
    this.timer.unref();
  }

  private async poll(): Promise<number> {
    // A CLI sign-in can enable the watcher without restarting Toro.
    if (!this.enabled()) {
      this.cursors.clear();
      return pollMs;
    }
    let delay = pollMs;
    let sweep = Date.now() >= this.sweepAt;
    let signedOut = false;
    let unreachableCount = 0;
    await Promise.all(feeds.map(async (name) => {
      const cursor = this.cursors.get(name) ?? null;
      try {
        const page = await this.client.pollEvents(name, cursor);
        if (cursor === null || page.truncated) sweep = true;
        for (const { data } of page.events) {
          if (!data.isSubagentChild && typeof data.threadId === "string") this.pending.add(data.threadId);
        }
        this.cursors.set(name, page.cursor);
        // Without a positive finite pace from T3, a missing/invalid value would spin at 0ms.
        const pace = typeof page.nextPollMs === "number" && Number.isFinite(page.nextPollMs) && page.nextPollMs > 0
          ? page.nextPollMs
          : pollMs;
        delay = page.hasMore ? 0 : Math.min(delay, pace);
      } catch (error) {
        this.cursors.delete(name);
        sweep = true;
        if (error instanceof T3Error) {
          if (error.kind === "signed_out") signedOut = true;
          else if (error.kind === "unreachable") unreachableCount++;
        }
        this.onError(error);
      }
    }));

    // Seed before reading so a change during reconciliation lands in the next page.
    if (!this.running) return delay;
    if (signedOut || unreachableCount === feeds.length) {
      // Skip per-thread reads during a full T3 outage or sign-out; sweep immediately on recovery.
      this.sweepAt = 0;
      return delay;
    }
    if (sweep) {
      this.sweepAt = Date.now() + 10 * pollMs;
      for (const row of this.database.db.select().from(t3Threads).all()) this.pending.add(row.threadId);
    }
    for (const threadId of [...this.pending]) {
      if (!this.running) break;
      this.pending.delete(threadId);
      try {
        await this.reconcile(threadId);
      } catch (error) {
        // A deleted thread is looked up again only with the next sweep
        if (error instanceof T3Error && error.code === "thread_not_found") {
          this.inputs.delete(threadId);
          this.onError(error);
          continue;
        }
        this.pending.add(threadId);
        this.onError(error);
        if (error instanceof T3Error && (error.kind === "unreachable" || error.kind === "signed_out")) {
          break;
        }
      }
    }
    return delay;
  }

  private async reconcile(threadId: string): Promise<void> {
    const { db } = this.database;
    const match = eq(t3Threads.threadId, threadId);
    const row = db.select().from(t3Threads).where(match).get();
    if (!row) {
      this.inputs.delete(threadId);
      return;
    }
    const { thread } = await this.client.callTool<{ thread: Thread }>("t3_thread_read", {
      threadId, limit: 1, runLimit: 1, maxCharsPerItem: 1,
    });
    const runId = thread.latestRunId;
    if (!this.running || !runId || thread.relationshipToParent === "subagent") return;
    const { origin } = row;
    if (thread.pendingRequestCount > 0) {
      const sortedIds = thread.pendingQuestionRequestIds ? [...thread.pendingQuestionRequestIds].sort() : undefined;
      const key = JSON.stringify([runId, sortedIds, thread.pendingRequestCount]);
      if (this.inputs.get(threadId) !== key) {
        await this.report({ type: "needs_input", threadId, origin, runId, status: thread.status });
        this.inputs.set(threadId, key);
      }
      return;
    }
    this.inputs.delete(threadId);
    if (row.lastReportedRunId === runId) return;
    if (thread.pendingBackgroundTasks?.length || thread.blockedOnThreadWait) {
      this.pending.add(threadId);
      return;
    }
    if (!["completed", "failed", "cancelled", "interrupted"].includes(thread.status)) return;
    const wait = await this.client.callTool<WaitResult>("t3_thread_wait", {
      threadId, runId, timeoutMs: 1, untilDelegatedWorkSettled: true,
    });
    const result = wait.resultRun ?? wait;
    if (wait.timedOut || result.runId !== runId || result.status !== thread.status) {
      this.pending.add(threadId);
      return;
    }
    if (!this.running) return;
    await this.report({ type: "run_settled", threadId, origin, runId, status: result.status });
    db.update(t3Threads).set({ lastReportedRunId: runId }).where(match).run();
  }
}
