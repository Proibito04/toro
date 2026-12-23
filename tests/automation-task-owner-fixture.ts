import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { vi } from "vitest";
import { WebSocket } from "ws";
import type { ViewerInput } from "../src/automations/contracts.js";
import { AutomationStore } from "../src/automations/store.js";
import { registerTaskOwner } from "../src/automations/task-owner/index.js";
import { TaskError, type EffectView, type Pending, type TaskBrowser, type TaskView } from "../src/automations/tasks/types.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";

export const API_KEY = "fixture-owner-key";
export const PRIVATE_URL = "https://toro.fixture.test";
export const SITE = "https://bus.fixture.test";
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

/** What Tailscale Serve or Caddy on the same machine adds. */
export const PROXY = { host: "toro.fixture.test", "x-forwarded-proto": "https", "x-forwarded-for": "100.101.102.103" };
export const HEADERS = { ...PROXY, authorization: `Bearer ${API_KEY}` };

const cleanup: Array<() => unknown> = [];
export async function cleanUp(): Promise<void> {
  for (const undo of cleanup.splice(0).reverse()) await undo();
}
export const later = (undo: () => unknown) => void cleanup.push(undo);

/** The part of a task's browser that the owner's screen uses. */
export class FakePage {
  origin = SITE;
  frame: Buffer = JPEG;
  views = 0;
  readonly inputs: ViewerInput[] = [];
  show: ((jpeg: Buffer) => void) | null = null;
  constructor(readonly log: string[] = []) {}

  async view(send: (jpeg: Buffer) => void) {
    this.views++;
    this.show = send;
    send(this.frame);
    return async () => {
      this.log.push("view stopped");
      if (this.show === send) this.show = null;
    };
  }
  input = vi.fn(async (event: ViewerInput) => {
    this.inputs.push(event);
    this.log.push("input");
  });
}

export function effect(id: string, payload: EffectView["payload"], more: Partial<EffectView> = {}): EffectView {
  return {
    id, hash: createHash("sha256").update(id + JSON.stringify(payload)).digest("hex"), kind: "support_request", state: "proposed",
    origin: SITE, account: "••••042", payload, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), reference: null, ...more,
  };
}

/** The engine's documented contract: one revision at a time, one use per approval. */
export class FakeTasks {
  readonly views = new Map<string, TaskView>();
  readonly pages = new Map<string, FakePage>();
  readonly log: string[] = [];
  readonly documents = new Map<string, { name: string; bytes: Buffer }>();

  document = vi.fn((runId: string, id: string) => {
    const found = this.documents.get(`${runId}/${id}`);
    if (!found) throw new TaskError(404, "Documento non trovato.");
    return found;
  });
  inspect = vi.fn((runId: string): TaskView => {
    const view = this.views.get(runId);
    if (!view) throw new TaskError(404, "Attività non trovata.");
    return structuredClone(view);
  });
  handoff = vi.fn((runId: string): TaskBrowser | null => (this.pages.get(runId) as unknown as TaskBrowser | undefined) ?? null);
  respond = vi.fn((runId: string, revision: number, action: string, input: unknown): TaskView => {
    const view = this.views.get(runId);
    if (!view) throw new TaskError(404, "Attività non trovata.");
    if (view.revision !== revision) throw new TaskError(409, "La richiesta è cambiata.");
    if (action !== "answer" && !view.pending?.actions.includes(action)) throw new TaskError(409, "Questa azione non è disponibile ora.");
    if (action === "approve") {
      const { effectId, hash } = input as { effectId: string; hash: string };
      const found = view.effects.find((item) => item.id === effectId);
      if (found?.state !== "proposed" || found.hash !== hash) throw new TaskError(409, "La proposta è cambiata.");
      found.state = "approved";
    }
    this.log.push(action);
    if (action === "returned") this.pages.delete(runId);
    this.change(runId, { pending: null, status: "queued" });
    return this.inspect(runId);
  });

  change(runId: string, change: Partial<TaskView>): void {
    const view = this.views.get(runId)!;
    Object.assign(view, change, { revision: view.revision + 1 });
  }
}

export interface Fixture {
  database: ToroDatabase;
  store: AutomationStore;
  tasks: FakeTasks;
  /** A run in the real ledger and its task in the fake engine */
  add(change?: Partial<TaskView>, handler?: string): string;
  /** The task waits for this, and only this */
  wait(runId: string, pending: Partial<Pending> & Pick<Pending, "kind">): TaskView;
  /** The task waits for the owner in the page */
  hand(runId: string, kind?: "login" | "payment" | "takeover"): FakePage;
}

export function fixture(): Fixture {
  const database = createDatabase(":memory:");
  later(() => database.close());
  const store = new AutomationStore(database);
  const tasks = new FakeTasks();
  const automations = new Map<string, string>();
  let count = 0;
  const automation = (handler: string) => {
    const known = automations.get(handler);
    if (known) return known;
    const { id } = store.create({ name: handler, handler, version: 1, parameters: {}, trigger: { kind: "manual" }, mode: "live" }, null);
    store.setState(id, 1, "resume");
    automations.set(handler, id);
    return id;
  };
  const self: Fixture = {
    database, store, tasks,
    add(change = {}, handler = "browser_task") {
      const { id } = store.admit(automation(handler), 1, `event-${++count}`);
      tasks.views.set(id, {
        runId: id, kind: "support", goal: "Apri un ticket sulla fattura doppia", revision: 1, status: "queued", result: null,
        phase: "accepted", summary: "Richiesta ricevuta.", facts: [], pending: null, effects: [], reviews: [], outcome: null,
        workflow: { available: false, steps: 0 }, ...change,
      });
      return id;
    },
    wait(runId, pending) {
      const full: Pending = { question: "Che cosa faccio?", actions: [], ...pending };
      const { effects } = tasks.inspect(runId);
      const others = effects.filter(({ id }) => id !== full.effect?.id)
        .map((item) => (item.state === "proposed" ? { ...item, state: "superseded" as const } : item));
      tasks.change(runId, {
        pending: full, effects: full.effect ? [...others, structuredClone(full.effect)] : others,
        status: pending.kind === "login" ? "waiting_for_login" : "waiting_for_approval",
      });
      return tasks.inspect(runId);
    },
    hand(runId, kind = "login") {
      const page = new FakePage(tasks.log);
      tasks.pages.set(runId, page);
      self.wait(runId, { kind, actions: ["returned"] });
      return page;
    },
  };
  return self;
}

/** The routes behind a server that opens itself to every origin, as Toro's API does. */
export function serve(
  { database, tasks }: { database: ToroDatabase; tasks: Parameters<typeof registerTaskOwner>[2] }, key = API_KEY, url = PRIVATE_URL,
) {
  const app = Fastify();
  app.addHook("onRequest", async (_req, reply) => {
    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Access-Control-Allow-Headers", "Authorization");
    reply.header("Access-Control-Allow-Methods", "GET, POST");
    reply.header("Access-Control-Expose-Headers", "WWW-Authenticate");
  });
  app.get("/health", async () => ({ ok: true }));
  registerTaskOwner(app, database, tasks, key, url);
  later(() => app.close());
  const call = (method: "GET" | "POST", path: string, payload?: object, headers: Record<string, string> = HEADERS) =>
    app.inject({ method, url: `/api/browser-tasks${path}`, headers, ...(payload && { payload }) });
  return {
    app, call,
    respond: (runId: string, revision: number, action: string, input: object = {}) =>
      call("POST", `/${runId}/respond`, { revision, action, input }),
    decide: (runId: string, revision: number, action: string, input: object) =>
      call("POST", `/${runId}/decision`, { revision, action, input }),
    open: (runId: string, revision: number, origin = SITE) => call("POST", `/${runId}/screen`, { revision, origin }),
  };
}

export const SOCKET_HEADERS = { ...PROXY, origin: PRIVATE_URL };

/** The owner's side of an open page */
export interface Owner {
  socket: WebSocket;
  frames: Buffer[];
  closed: Promise<[number, string]>;
  send(event: unknown): void;
}

export async function dial(app: FastifyInstance, headers: Record<string, string> = SOCKET_HEADERS, path = "/api/browser-tasks/screen") {
  if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  later(() => socket.terminate());
  const frames: Buffer[] = [];
  socket.on("message", (data) => frames.push(data as Buffer));
  const closed = new Promise<[number, string]>((resolve) => {
    socket.on("close", (code, reason) => resolve([code, reason.toString()]));
  });
  const owner: Owner = { socket, frames, closed, send: (event) => socket.send(JSON.stringify(event)) };
  return new Promise<Owner | number>((resolve, reject) => {
    socket.on("open", () => resolve(owner));
    socket.on("unexpected-response", (req, res) => {
      resolve(res.statusCode!);
      req.destroy();
    });
    socket.on("error", reject);
  });
}
