import Fastify, { type FastifyInstance } from "fastify";
import { vi } from "vitest";
import type {
  Automation, BrowserFactory, BrowserSession, Execution, Run, RunStatus, RunStore, ViewerInput,
} from "../src/automations/contracts.js";
import { LoginBroker } from "../src/automations/login/index.js";
import type { SiteSessionConfig } from "../src/automations/shared/sites.js";
import { loginSql } from "../src/db/automation-login.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";

export const API_KEY = "fixture-key";
export const PRIVATE_URL = "https://toro.fixture.test";
export const PORTAL_ORIGIN = "https://portal.fixture.test";
export const SITE_ID = "test-site";
export const DEVICE = "0b0e7c1e-6a51-4c39-9d5e-2f6f6b1f7a01";
export const OTHER_DEVICE = "5d1c1f0a-93b7-4a55-8d0c-7c3d1a9be202";
export const PDF = Buffer.from("%PDF-1.7 synthetic");
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

/** What Tailscale Serve or Caddy on the same machine adds. */
export const PROXY = { host: "toro.fixture.test", "x-forwarded-proto": "https", "x-forwarded-for": "100.101.102.103" };
export const HEADERS = { ...PROXY, authorization: `Bearer ${API_KEY}` };

/** The part of the store the broker relies on: states and the compare-and-swap. */
export class FakeStore {
  readonly configs = new Map<string, Automation>();
  readonly runs = new Map<string, Run>();
  /** Every accepted resolve(), to prove a run is queued once */
  readonly resolved: string[] = [];

  add(id: string, account = "IT-004471902"): Run {
    this.configs.set(`auto-${id}`, {
      id: `auto-${id}`, name: `Sync ${id}`, handler: "site_doc", version: 1, mode: "live", trigger: { kind: "manual" },
      parameters: { siteId: SITE_ID, account },
      revision: 1, enabled: true, retired: false, nextAt: null,
    });
    const run: Run = {
      id, automationId: `auto-${id}`, revision: 1, eventKey: id, preview: false, status: "running", attempts: 1,
      step: "", result: null, createdAt: "", updatedAt: "",
    };
    this.runs.set(id, run);
    return run;
  }
  run(id: string): Run {
    const run = this.runs.get(id);
    if (!run) throw new Error("no run");
    return { ...run };
  }
  get(id: string): Automation {
    const config = this.configs.get(id);
    if (!config) throw new Error("no automation");
    return { ...config };
  }
  set(id: string, status: RunStatus): void {
    this.runs.get(id)!.status = status;
  }
  resolve(id: string, expected: RunStatus, status: RunStatus, result: string): boolean {
    const run = this.runs.get(id);
    if (run?.status !== expected) return false;
    Object.assign(run, { status, result });
    this.resolved.push(`${id}:${status}:${result}`);
    return true;
  }
}

/** One browser. `signedIn` is its session-only cookie: a new instance starts without it. */
export class FakeBrowser implements BrowserSession {
  origin: string;
  state: "signed_in" | "login" | "mismatch";
  readonly inputs: ViewerInput[] = [];
  downloads = 0;
  closed = false;
  views = 0;
  show: ((jpeg: Buffer) => void) | null = null;
  check = vi.fn(async () => this.state);
  download = vi.fn(async (_signal: AbortSignal) => {
    this.log.push("download");
    this.downloads++;
    return PDF;
  });
  input = vi.fn(async (event: ViewerInput) => {
    this.inputs.push(event);
  });
  close = vi.fn(async () => {
    this.log.push("browser closed");
    this.closed = true;
  });

  constructor(state: FakeBrowser["state"], private readonly log: string[], origin = PORTAL_ORIGIN) {
    this.state = state;
    this.origin = origin;
  }
  async view(send: (jpeg: Buffer) => void) {
    this.views++;
    this.show = send;
    send(JPEG);
    return async () => {
      this.log.push("view stopped");
      this.show = null;
    };
  }
}

export interface Fixture {
  database: ToroDatabase;
  store: FakeStore;
  broker: LoginBroker;
  browsers: FakeBrowser[];
  factory: ReturnType<typeof vi.fn<BrowserFactory>>;
  /** Order of what happened to browsers and views */
  log: string[];
  /** What the next browsers show first; "login" when empty */
  first: FakeBrowser["state"][];
  site(runId: string, origin?: string): SiteSessionConfig;
  restart(reviewedOrigin?: string): LoginBroker;
  execution(runId: string, signal?: AbortSignal): Execution & { steps: string[] };
  /** The worker: runs open() and stores a wait like the dispatcher does */
  work(
    runId: string,
    signal?: AbortSignal,
    action?: (session: BrowserSession) => Promise<Buffer>,
  ): Promise<Buffer | "waiting_for_login">;
  /** Moves the clock and lets the broker look */
  tick(ms?: number): Promise<void>;
}

const cleanup: Array<() => unknown> = [];
export async function cleanUp(): Promise<void> {
  for (const undo of cleanup.splice(0).reverse()) await undo();
}
export const later = (undo: () => unknown) => void cleanup.push(undo);

export function siteResolver(origin = PORTAL_ORIGIN) {
  return ({ config }: { config: Automation }): SiteSessionConfig | null => {
    const siteId = typeof config.parameters.siteId === "string" ? config.parameters.siteId : null;
    const account = typeof config.parameters.account === "string" ? config.parameters.account : null;
    return siteId && account ? { siteId, account, origin } : null;
  };
}

export function fixture(): Fixture {
  const database = createDatabase(":memory:");
  database.sqlite.exec(loginSql);
  const store = new FakeStore();
  const browsers: FakeBrowser[] = [];
  const log: string[] = [];
  const first: FakeBrowser["state"][] = [];
  let browserOrigin = PORTAL_ORIGIN;
  const factory = vi.fn<BrowserFactory>(async () => {
    const browser = new FakeBrowser(first.shift() ?? "login", log, browserOrigin);
    browsers.push(browser);
    return browser;
  });
  const start = (reviewedOrigin = PORTAL_ORIGIN) => {
    const broker = new LoginBroker(database, store as unknown as RunStore, factory, siteResolver(reviewedOrigin));
    later(() => broker.close());
    return broker;
  };
  later(() => database.close());
  const self: Fixture = {
    database, store, browsers, factory, log, first,
    broker: start(),
    site(runId, origin = PORTAL_ORIGIN) {
      const config = store.get(store.run(runId).automationId);
      return {
        siteId: String(config.parameters.siteId),
        account: String(config.parameters.account),
        origin,
      };
    },
    restart: (origin = PORTAL_ORIGIN) => (self.broker = start(origin)),
    execution(runId, signal = new AbortController().signal) {
      const run = store.run(runId);
      const steps: string[] = [];
      const guard = () => {
        signal.throwIfAborted();
        if (store.run(runId).status !== "running") throw new Error("claim lost");
      };
      return {
        config: store.get(run.automationId), run, token: "token", signal, guard, steps,
        checkpoint: (step) => {
          guard();
          steps.push(step);
        },
      };
    },
    async work(runId, signal, action) {
      store.set(runId, "running");
      const ctx = self.execution(runId, signal);
      const result = await self.broker.open(
        ctx,
        self.site(runId, browserOrigin),
        action ?? ((session) => session.download!(ctx.signal)),
      );
      if (result.status === "waiting_for_login") {
        store.set(runId, "waiting_for_login");
        return "waiting_for_login";
      }
      return result.value;
    },
    async tick(ms = 2_000) {
      vi.setSystemTime(Date.now() + ms);
      await self.broker.tick();
    },
  };
  return self;
}

/** The broker behind a server that opens itself to every origin, as Toro's API does. */
export function serve({ broker }: Pick<Fixture, "broker">, app: FastifyInstance = Fastify(), key = API_KEY, url = PRIVATE_URL) {
  app.addHook("onRequest", async (_req, reply) => {
    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Access-Control-Allow-Headers", "Authorization");
  });
  app.get("/health", async () => ({ ok: true }));
  broker.register(app, key, url);
  later(() => app.close());
  const call = (method: "GET" | "POST", path: string, payload?: object, headers: Record<string, string> = HEADERS) =>
    app.inject({ method, url: `/api/automations/logins${path}`, headers, ...(payload && { payload }) });
  return {
    app,
    call,
    grant: (runId: string, deviceId = DEVICE) => call("POST", `/${runId}/grant`, { deviceId }),
    cancel: (runId: string) => call("POST", `/${runId}/cancel`, {}),
  };
}
