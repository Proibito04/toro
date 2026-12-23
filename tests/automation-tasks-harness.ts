import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { processes } from "../src/automations/browser/processes.js";
import type { Claim, Execution, Outcome } from "../src/automations/contracts.js";
import { AutomationStore } from "../src/automations/store.js";
import { BrowserTasks, createTaskFixtures, migrateTasks, type Dependencies, type Hooks, type TaskFixtures } from "../src/automations/tasks/index.js";
import type { SiteBehaviour } from "../src/automations/tasks/sites.js";
import type { ReviewInput } from "../src/automations/tasks/types.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";

const missing = [
  ...["Xvfb", "flock"].filter((name) => spawnSync("sh", ["-c", `command -v ${name}`]).status !== 0),
  ...(existsSync(chromium.executablePath()) ? [] : ["Playwright Chromium"]),
];
if (missing.length) console.warn(`Skipping the browser task tests. Missing: ${missing.join(", ")}`);

/** The clock starts before the synthetic stay in February 2027. */
export const START = Date.parse("2026-12-23T08:00:00.000Z");
const LEASE_MS = 6 * 60_000;

/** One file database, one demo web and the real isolated browser. `restart` keeps only what a new process would. */
export class Bench {
  clock = START;
  database: ToroDatabase;
  store!: AutomationStore;
  tasks!: BrowserTasks;
  events: string[] = [];
  charges: string[] = [];
  phases: string[] = [];
  reviews: ReviewInput[] = [];
  /** Runs before each step. A test may pause, cancel or crash there. */
  boundary: (ctx: Execution) => Promise<void> = async () => {};
  charge: Hooks["charge"] = async (_run, mode, kind, work) => {
    this.charges.push(`${mode}:${kind}`);
    return work();
  };

  constructor(readonly root: string, readonly fixtures: TaskFixtures, readonly over: Partial<Dependencies>) {
    this.database = createDatabase(join(root, "toro.db"));
    this.start();
  }
  private start() {
    migrateTasks(this.database.sqlite);
    this.store = new AutomationStore(this.database, () => this.clock);
    const hooks: Hooks = {
      event: (_run, step, outcome, actor) => { this.events.push(`${actor} ${step} ${outcome}`); },
      boundary: (ctx) => this.boundary(ctx),
      charge: (...call) => this.charge(...call),
    };
    const { reviewer } = { ...this.fixtures.dependencies, ...this.over };
    this.tasks = new BrowserTasks(this.database, this.store, hooks, {
      ...this.fixtures.dependencies, session: (_run, _browser, phase) => { this.phases.push(phase); }, ...this.over, now: () => this.clock,
      ...(reviewer && { reviewer: { review: (input: ReviewInput, signal: AbortSignal) => {
        this.reviews.push(input);
        return reviewer.review(input, signal);
      } } }),
    });
  }
  get sites() { return this.fixtures.sites; }

  async restart() {
    await this.tasks.close();
    this.database.close();
    this.database = createDatabase(join(this.root, "toro.db"));
    this.start();
    this.tasks.tick();
  }

  claim(): Claim | null {
    this.store.recover();
    const [item] = this.store.due(1);
    return item ? this.store.claim(item, LEASE_MS) : null;
  }
  context(claim: Claim, signal = new AbortController().signal): Execution {
    const guard = () => { if (!this.store.owns(claim)) throw new Error("ownership_lost"); };
    return { ...claim, signal, guard, checkpoint: (step) => { expect(step).toMatch(/^[a-z][a-z0-9_.:-]{0,63}$/); this.store.checkpoint(claim, step); } };
  }
  /** One attempt, as the dispatcher runs it. */
  async attempt(): Promise<Outcome | null> {
    const claim = this.claim();
    if (!claim) return null;
    try {
      const outcome = await this.tasks.execute(this.context(claim));
      if (this.store.owns(claim)) this.store.finish(claim, outcome);
      return outcome;
    } catch (error) {
      if (this.store.owns(claim)) this.store.finish(claim, { status: "transient", result: "handler_error" });
      throw error;
    }
  }
  /** Works until the run waits for the owner or ends, with every automatic retry. */
  async work(runId: string) {
    for (let tries = 0; tries < 8 && this.store.run(runId).status === "queued"; tries++) {
      if (!await this.attempt()) this.clock += 10 * 60_000;
    }
    return this.view(runId);
  }
  view(runId: string) { return this.tasks.inspect(runId); }

  async ask(text: string, requestId = "req-1") {
    const { runId } = this.tasks.intake(text, requestId);
    return this.work(runId);
  }
  async reply(runId: string, action: string, input: unknown = {}) {
    this.tasks.respond(runId, this.view(runId).revision, action, input);
    return this.work(runId);
  }
  /** Decides on what the owner sees now. */
  approve(runId: string) {
    const { effect } = this.view(runId).pending!;
    return this.reply(runId, "approve", { effectId: effect!.id, hash: effect!.hash });
  }
  /** Presses the focused button of the page, as the owner does from the private screen. */
  async onScreen(runId: string, ...inputs: string[]) {
    const browser = this.tasks.handoff(runId)!;
    const stop = await browser.view(() => {});
    for (const text of inputs) await browser.input({ type: "text", text });
    const before = this.sites.sent.length;
    await browser.input({ type: "key", key: "Enter" });
    await vi.waitFor(() => expect(this.sites.sent.length).toBeGreaterThan(before), 5_000);
    await stop();
  }
  posts(path: string) { return this.sites.sent.filter((entry) => entry.path.endsWith(path)); }
}

let open: Bench[] = [];
let root: string;
export async function bench(behaviour: Partial<SiteBehaviour> = {}, over: Partial<Dependencies> = {}) {
  const dir = mkdtempSync(join(root, "bench-"));
  const created = new Bench(dir, await createTaskFixtures(join(dir, "profiles"), behaviour), over);
  open.push(created);
  return created;
}

export function describeTasks(name: string, body: () => void) {
  describe.skipIf(missing.length > 0)(name, { timeout: 90_000 }, () => {
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "toro-tasks-test-"));
      open = [];
    });
    afterEach(async () => {
      for (const { tasks, fixtures, database } of open) {
        await tasks.close();
        await fixtures.close();
        database.close();
      }
      // Holds for every test: nothing keeps running
      await vi.waitFor(() => expect(processes().filter(({ command }) => command.includes(root))).toEqual([]), 5_000);
      rmSync(root, { recursive: true, force: true });
    });
    body();
  });
}
