import { EventEmitter, once } from "node:events";
import { request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import type { Page } from "playwright";
import { expect, vi } from "vitest";
import { WebSocket } from "ws";
import { z } from "zod";
import type { BrowserSession, DeliveryQueue, Dispatch, Execution, Handler, Outcome, ViewerInput } from "../src/automations/contracts.js";
import { AutomationControls } from "../src/automations/controls.js";
import { Dispatcher, type DispatcherOptions } from "../src/automations/dispatcher.js";
import { HandlerRegistry } from "../src/automations/registry.js";
import { AutomationStore } from "../src/automations/store.js";
import { Supervision, type Phase, type RunCard, type SupervisionOptions } from "../src/automations/supervision/index.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";

export const API_KEY = "fixture-key";
export const PRIVATE_URL = "https://toro.fixture.test";
export const ORIGIN = "https://portal.fixture.test";
export const PHONE = "0b0e7c1e-6a51-4c39-9d5e-2f6f6b1f7a01";
export const TABLET = "5d1c1f0a-93b7-4a55-8d0c-7c3d1a9be202";
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
/** What a private HTTPS proxy on the same machine adds. */
export const PROXY = { host: "toro.fixture.test", "x-forwarded-proto": "https", "x-forwarded-for": "100.101.102.103" };
export const OWNER = { ...PROXY, authorization: `Bearer ${API_KEY}`, "x-toro-device": PHONE };

const cleanup: Array<() => unknown> = [];
export const later = (undo: () => unknown) => void cleanup.push(undo);
export async function cleanUp(): Promise<void> {
  for (const undo of cleanup.splice(0).reverse()) await undo();
}

/** The parts of a Playwright page that supervision may use. Nothing here is a real browser. */
export class FakePage extends EventEmitter {
  closed = false;
  /** A visible private field */
  sensitive = false;
  shots = 0;
  constructor(private readonly owner: FakeContext, private address: string, private readonly parent: FakePage | null = null) {
    super();
  }
  url() { return this.address; }
  isClosed() { return this.closed; }
  mainFrame() { return this; }
  context() { return this.owner; }
  async opener() { return this.parent; }
  frames() { return [this]; }
  locator() { return { filter: () => ({ count: async () => this.sensitive ? 1 : 0 }) }; }
  async screenshot() {
    this.shots++;
    return JPEG;
  }
  goto(path: string) {
    this.address = URL.canParse(path) ? path : ORIGIN + path;
    this.emit("framenavigated", this);
  }
  close() {
    this.closed = true;
    this.owner.list = this.owner.list.filter((page) => page !== this);
    this.emit("close");
  }
}

export class FakeContext extends EventEmitter {
  list: FakePage[] = [];
  pages() { return this.list; }
  async newCDPSession(page: FakePage) {
    const stream = new EventEmitter();
    const frame = async () => {
      const data = (await page.screenshot()).toString("base64");
      stream.emit("Page.screencastFrame", { data, sessionId: 1 });
    };
    let timer: NodeJS.Timeout | undefined;
    return Object.assign(stream, {
      send: async (method: string) => {
        if (method === "Page.startScreencast") {
          await frame();
          timer = setTimeout(frame, 80);
        }
        if (method === "Page.stopScreencast") clearTimeout(timer);
      },
      detach: async () => { clearTimeout(timer); },
    });
  }
  open(address = `${ORIGIN}/`, parent: FakePage | null = null) {
    const page = new FakePage(this, address, parent);
    this.list.push(page);
    this.emit("page", page);
    return page;
  }
}

/** One private browser. It accepts input only while a view is open, like the real session. */
export class FakeSession implements BrowserSession {
  readonly origin = ORIGIN;
  readonly context = new FakeContext();
  readonly page = this.context.open();
  readonly inputs: ViewerInput[] = [];
  state: "signed_in" | "login" | "mismatch" = "signed_in";
  viewing = 0;
  show: ((jpeg: Buffer) => void) | null = null;
  check = vi.fn(async () => this.state);
  download = vi.fn(async () => Buffer.from("%PDF-1.7 synthetic"));
  get portalPage(): Page { return this.page as unknown as Page; }
  async view(send: (jpeg: Buffer) => void) {
    this.viewing++;
    this.show = send;
    send(JPEG);
    return async () => {
      this.viewing--;
      this.show = null;
    };
  }
  async input(event: ViewerInput) {
    if (!this.show) throw new Error("no view");
    this.inputs.push(event);
  }
  async close() { this.context.emit("close"); }
}

/** Runs each dispatch at once, as many at a time as asked. */
class DirectQueue implements DeliveryQueue {
  private consume?: (item: Dispatch, signal: AbortSignal) => Promise<void>;
  private readonly waiting: Dispatch[] = [];
  private readonly running = new Set<Promise<void>>();
  private readonly aborting = new AbortController();
  constructor(private readonly workers: number) {}
  async enqueue(item: Dispatch) {
    this.waiting.push(item);
    this.next();
  }
  start(consume: (item: Dispatch, signal: AbortSignal) => Promise<void>) {
    this.consume = consume;
    this.next();
  }
  async stop() {
    this.aborting.abort();
    await Promise.all(this.running);
  }
  private next() {
    while (this.consume && this.waiting.length && this.running.size < this.workers) {
      const work: Promise<void> = this.consume(this.waiting.shift()!, this.aborting.signal).finally(() => {
        this.running.delete(work);
        this.next();
      });
      this.running.add(work);
    }
  }
}

/** What the handler of a test does. It gets the hooks that the real runtime calls. */
export type Work = (ctx: Execution, desk: Desk) => Promise<Outcome>;
export interface DeskOptions {
  database?: ToroDatabase;
  workers?: number;
  usage?: (runId: string) => unknown;
  /** One more page of the server */
  page?: string;
  supervision?: SupervisionOptions;
  dispatcher?: Partial<DispatcherOptions>;
}

/** The real ledger, controls, dispatcher and jobs list around a synthetic handler and browser. */
export class Desk {
  readonly database: ToroDatabase;
  readonly store: AutomationStore;
  readonly controls: AutomationControls;
  readonly jobs = new JobTrackerService();
  readonly dispatcher: Dispatcher;
  readonly supervision: Supervision;
  readonly work = new Map<string, Work>();
  /** Added to the clock of supervision */
  skew = 0;
  private phones?: FastifyInstance;

  constructor(private readonly options: DeskOptions = {}) {
    this.database = options.database ?? createDatabase(":memory:");
    this.store = new AutomationStore(this.database);
    // The second has the name that the runtime gives to the owner's own requests
    const handlers = ["visit", "browser_task"].map((name): Handler => ({
      name, version: 1, schema: z.object({ provider: z.string(), account: z.string() }).strict(), triggers: ["manual"],
      execute: (ctx) => this.work.get(ctx.config.name)!(ctx, this),
    }));
    const registry = new HandlerRegistry(handlers);
    this.dispatcher = new Dispatcher(this.store, registry, new DirectQueue(options.workers ?? 1), this.jobs, {
      tickMs: 10, ownershipMs: 20, graceMs: 50, boundary: (ctx) => this.supervision.boundary(ctx), ...options.dispatcher,
    });
    this.controls = new AutomationControls(this.store, registry, undefined, (id) => this.dispatcher.cancel(id));
    this.supervision = new Supervision(this.database, this.controls, this.jobs, options.usage ?? (() => null), {
      now: () => Date.now() + this.skew, ...options.supervision,
    });
    later(async () => {
      await this.dispatcher.stop();
      this.supervision.close();
    });
  }

  /** Saves an automation and queues one run of it. */
  add(name: string, work: Work, account = "DEMO-001"): string {
    this.work.set(name, work);
    const { id, revision } = this.controls.create({
      name, handler: "visit", version: 1, mode: "live", trigger: { kind: "manual" }, parameters: { provider: "fixture", account },
    });
    this.controls.change(id, revision, "resume");
    return this.controls.submit(id, revision, false).id;
  }

  /** Queues a request of the owner. Like the real tasks, it does not go through the controls of automations. */
  request(name: string, work: Work): string {
    this.work.set(name, work);
    const { id, revision } = this.store.create({
      name, handler: "browser_task", version: 1, mode: "live", trigger: { kind: "manual" },
      parameters: { provider: "fixture", account: "DEMO-001" },
    }, null);
    this.store.setState(id, revision, "resume");
    return this.store.admit(id, revision, name).id;
  }

  card(runId: string): RunCard {
    return this.supervision.snapshot(runId);
  }
  codes(runId: string): string[] {
    return this.database.sqlite.prepare(`SELECT kind || ':' || code || COALESCE(':' || outcome, '')
      FROM automation_run_events WHERE run_id = ? ORDER BY seq`).pluck().all(runId) as string[];
  }
  lifecycle(ctx: Execution, session: FakeSession, ...phases: Phase[]): void {
    for (const phase of phases) this.supervision.lifecycle(ctx.run.id, session, phase);
  }
  until(runId: string, check: (card: RunCard) => void): Promise<void> {
    return vi.waitFor(() => check(this.card(runId)), { timeout: 5_000, interval: 5 });
  }

  /** The owner's API as the app sees it. */
  async app(): Promise<FastifyInstance> {
    if (!this.phones) {
      this.phones = Fastify();
      this.supervision.register(this.phones, API_KEY, PRIVATE_URL);
      if (this.options.page) this.phones.get(this.options.page, async () => "");
      later(() => this.phones!.close());
      await this.phones.listen({ host: "127.0.0.1", port: 0 });
    }
    return this.phones;
  }
  async ask(method: "GET" | "POST", path: string, payload?: object, headers: Record<string, string> = OWNER) {
    const app = await this.app();
    return app.inject({ method, url: path, headers, ...(payload && { payload }) });
  }
  control(runId: string, action: string, headers: Record<string, string> = OWNER, revision = this.card(runId).revision) {
    return this.ask("POST", `${API}/runs/${runId}/control`, { action, revision }, headers);
  }
  async grant(runId: string, mode: "watch" | "control", headers: Record<string, string> = OWNER) {
    return this.ask("POST", `${API}/runs/${runId}/view`, { mode, revision: this.card(runId).revision }, headers);
  }
  async view(runId: string, mode: "watch" | "control", headers: Record<string, string> = OWNER): Promise<Peer> {
    const answer = await this.grant(runId, mode, headers);
    expect(answer.statusCode, answer.body).toBe(200);
    const peer = await dial(await this.app(), `${API}/viewer`, { ...headers, "x-toro-run": runId, "x-toro-grant": answer.json().grant });
    if (typeof peer === "number") throw new Error(`refused with ${peer}`);
    return peer;
  }
}

export const API = "/api/automations/supervision";

export interface Peer {
  socket: WebSocket;
  frames: Buffer[];
  closed: Promise<[number, string]>;
  send(event: unknown): void;
}

/** Resolves with the open socket, or with the HTTP status that refused it. */
export async function dial(app: FastifyInstance, path: string, headers: Record<string, string>): Promise<Peer | number> {
  const { port } = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  later(() => socket.terminate());
  const frames: Buffer[] = [];
  socket.on("message", (data) => frames.push(data as Buffer));
  const closed = new Promise<[number, string]>((resolve) => {
    socket.on("close", (code, reason) => resolve([code, reason.toString()]));
  });
  return new Promise((resolve, reject) => {
    socket.on("open", () => resolve({ socket, frames, closed, send: (event) => socket.send(JSON.stringify(event)) }));
    socket.on("unexpected-response", (req, res) => {
      resolve(res.statusCode!);
      req.destroy();
    });
    socket.on("error", reject);
  });
}

/** A promise that a test settles by hand. */
export function gate<T = void>() {
  let open!: (value: T) => void;
  const passed = new Promise<T>((resolve) => { open = resolve; });
  return { open, passed };
}

export interface Update { id: string | null; event: string; data: Record<string, unknown> }

/** Reads an event stream like a phone or a page does. */
export async function listen(app: FastifyInstance, path: string, headers: Record<string, string> = {}) {
  if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const updates: Update[] = [];
  let text = "";
  // fetch() would replace the Host header
  const req = request({ host: "127.0.0.1", port, path, headers });
  later(() => req.destroy());
  req.on("error", () => undefined);
  req.end();
  const [res] = await once(req, "response") as [IncomingMessage];
  const ended = new Promise<void>((resolve) => res.on("close", resolve));
  res.on("data", (chunk: Buffer) => {
    text += chunk.toString();
    const blocks = text.split("\n\n");
    text = blocks.pop()!;
    for (const block of blocks) {
      const field = (name: string) => block.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? null;
      if (field("event")) updates.push({ id: field("id"), event: field("event")!, data: JSON.parse(field("data")!) });
    }
  });
  const runs = () => updates.filter((update) => update.event === "runs");
  return { status: res.statusCode!, headers: res.headers, updates, runs, ended, drop: () => req.destroy() };
}
