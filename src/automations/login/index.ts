import { randomBytes, timingSafeEqual } from "node:crypto";
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { asc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { automationLogins, type AutomationLoginRow } from "../../db/automation-login.js";
import type { ToroDatabase } from "../../db/client.js";
import { BrowserError } from "../browser/errors.js";
import type {
  Automation, BillParameters, BrowserFactory, BrowserSession, Execution, LoginInfo, Portal, Run, RunStore,
} from "../contracts.js";
import { digest, PrivateAccess } from "./access.js";
import { MAX_INPUT_BYTES, Viewer } from "./viewer.js";

const BASE = "/api/automations/logins";
const VIEWER_PATH = "/api/automations/viewer";

/** The browser stays open this long after the owner's last sign of life */
const IDLE_MS = 10 * 60_000;
/** ...and never longer than this for one sign-in */
const SIGN_IN_MS = 30 * 60_000;
/** A signed-in browser waits this long for the worker, counted from the sign-in and including automatic retries */
const READY_MS = 10 * 60_000;
const GRANT_MS = 60_000;
/** The worker needs a moment to store that the run waits */
const PARK_MS = 60_000;
const TICK_MS = 1_000;
const CHECK_EVERY_MS = 2_000;
const LAUNCH_LIMIT_MS = 90_000;
const CHECK_LIMIT_MS = 15_000;
const DOWNLOAD_LIMIT_MS = 5 * 60_000;
const DRAIN_LIMIT_MS = 4_000;
/** Below the grace period the dispatcher gives an aborted handler */
const CLOSE_LIMIT_MS = 4_000;

/** Why a viewer closed. The phone reads the code; every code but 1000 needs a new grant to continue. */
export const VIEWER_CLOSE = {
  done: [1000, "login_complete"],
  stopping: [1001, "server_stopping"],
  superseded: [4000, "superseded"],
  notWaiting: [4001, "not_waiting"],
  expired: [4002, "expired"],
  mismatch: [4003, "account_mismatch"],
  browser: [4004, "browser_unavailable"],
  loginRequired: [4005, "login_required"],
} as const satisfies Record<string, readonly [number, string]>;
type CloseReason = readonly [number, string];

type SignIn = Awaited<ReturnType<BrowserSession["check"]>>;
type GrantResult = { grant: string; expiresAt: string; origin: string } | { resumed: true };

/** The one open browser and the run it belongs to. */
interface Held {
  runId: string;
  session: BrowserSession;
  /** Aborted once the browser is closed, whatever became of the worker that asked for it */
  control: AbortController;
  /**
   * waiting = the owner may act; verified = the worker may take it; working = the worker has it;
   * kept = signed in, but an outage cut the download short and the run's next attempt may take it
   */
  phase: "waiting" | "verified" | "working" | "kept";
  signIn: SignIn;
  /** The run was seen waiting, so the worker has let go of it */
  parked: boolean;
  openedAt: number;
  until: number;
  checkedAt: number;
  viewer: Viewer | null;
  grant: { hash: Buffer; deviceId: string; expiresAt: number } | null;
}

interface Job {
  run: Run;
  config: Automation;
}

class LoginError extends Error {
  constructor(readonly statusCode: number, code: string) {
    super(code);
  }
}

const deviceBody = z.object({ deviceId: z.string().uuid() }).strict();
const emptyBody = z.object({}).strict();

/** Registered handlers validated the parameters before they were saved. */
const billOf = (config: Automation) => config.parameters as unknown as BillParameters;

/** An edited, paused or retired automation must not act, not even to sign in. */
const isActive = ({ run, config }: Job) => config.enabled && !config.retired && config.revision === run.revision &&
  !run.preview && config.mode === "live" && config.handler === "bill";
const isWaiting = (job: Job) => job.run.status === "waiting_for_login" && isActive(job);

/** Enough to recognize the account, never all of it. */
export function maskAccount(account: string): string {
  const at = account.lastIndexOf("@");
  if (at > 0) return `${at > 1 ? account[0] : ""}•••${account.slice(at)}`;
  return `••••${account.length >= 8 ? account.slice(-4) : ""}`;
}

/** Gives up on the wait, not on the work: callers must clean up what may still finish. */
async function within<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let abort: () => void = () => undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LoginError(503, "timeout")), ms);
        abort = () => reject(signal?.reason as Error);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * Lets the owner sign in to a provider's portal from the phone, inside the browser the job uses.
 *
 * A run that meets a sign-in page gives its worker slot back while the browser stays open here.
 * The owner gets a one-time grant for a live view of that page. Once the page itself shows the
 * right account, the view is closed first and only then the run is queued again, to download in
 * the same browser. There is one browser at a time. What must survive a restart is one row per
 * run; grants and browsers do not.
 */
export class LoginBroker implements Portal {
  private held: Held | null = null;
  private launching: { runId: string; abort: () => void } | null = null;
  /** The previous browser going away. The next one waits: they may share a profile */
  private closing: Promise<void> = Promise.resolve();
  /** Opening, checking and handing over happen one at a time */
  private turn: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private announced = "[]";
  private timer?: NodeJS.Timeout;
  private sweeping: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly database: ToroDatabase,
    private readonly store: RunStore,
    private readonly factory: BrowserFactory,
    // The local fixture binds a new port after each restart. Never show the old one.
    private readonly reviewedOrigin?: string
  ) {}

  /** Sign-ins the owner can act on now, oldest first. */
  list(): LoginInfo[] {
    return this.rows().flatMap(({ runId, state, origin }) => {
      const job = state === "waiting" ? this.job(runId) : null;
      if (!job || !isWaiting(job)) return [];
      const { provider, account } = billOf(job.config);
      return [{ runId, provider, origin: this.reviewedOrigin ?? origin, maskedAccount: maskAccount(account), job: job.config.name }];
    });
  }

  /** Called when the list changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Downloads the document, or leaves the browser on the sign-in page and gives the worker back.
   * The run comes here again after the sign-in and finds the same browser, also when it retries
   * by itself because the portal was briefly unavailable.
   */
  async open(ctx: Execution): Promise<Buffer | "waiting_for_login"> {
    if (!isActive(ctx)) throw new LoginError(409, "automation_inactive");
    this.start();
    const held = await this.exclusive(() => this.acquire(ctx), ctx.signal);
    if (!held) return "waiting_for_login";
    let kept = false;
    try {
      ctx.checkpoint("portal_download");
      ctx.guard();
      const document = await within(held.session.download(ctx.signal), DOWNLOAD_LIMIT_MS, ctx.signal);
      ctx.guard();
      this.forget(ctx.run.id);
      return document;
    } catch (error) {
      kept = this.keep(held, ctx, error);
      throw error;
    } finally {
      if (!kept) await this.release(held, VIEWER_CLOSE.superseded);
    }
  }

  /** Daemon shutdown only. Unfinished sign-ins stay on the list for the next start. */
  async close(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.launching?.abort();
    if (this.held) void this.release(this.held, VIEWER_CLOSE.stopping);
    await within(this.turn, CLOSE_LIMIT_MS).catch(() => undefined);
    await within(this.closing, CLOSE_LIMIT_MS).catch(() => undefined);
  }

  /**
   * Ends what expired or was cancelled elsewhere, looks for a finished sign-in and hands a free
   * browser to the next run. Runs by itself every second once registered.
   */
  async tick(): Promise<void> {
    if (this.stopped) return;
    // Outside the queue: a slow page check must not keep a cancelled view alive
    this.enforce();
    this.sweeping ??= this.exclusive(() => this.sweep()).finally(() => {
      this.sweeping = null;
    });
    await this.sweeping;
    this.announce();
  }

  /** Adds the routes and the viewer socket. Call it before the server listens. */
  register(app: FastifyInstance, apiKey: string, privateUrl: string): void {
    const access = new PrivateAccess(apiKey, privateUrl);
    const options = {
      bodyLimit: 1024,
      onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
        // The API opens itself to every web page; this part does not
        for (const name of ["origin", "methods", "headers"]) reply.removeHeader(`Access-Control-Allow-${name}`);
        reply.header("Cache-Control", "no-store");
        const refusal = access.refuse(req.raw);
        if (refusal) return reply.code(refusal.status).send({ error: refusal.error });
        if (req.method === "POST" && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
          return reply.code(415).send({ error: "json_required" });
        }
      },
      // Own codes only: a browser error can quote the page
      errorHandler: (error: unknown, _req: FastifyRequest, reply: FastifyReply) => {
        if (error instanceof LoginError) return void reply.code(error.statusCode).send({ error: error.message });
        const status = error instanceof z.ZodError ? 400 : (error as { statusCode?: number } | null)?.statusCode ?? 500;
        void reply.code(status).send({ error: status < 500 ? "invalid_request" : "login_unavailable" });
      },
    };

    app.get(BASE, options, async () => ({ items: this.list() }));
    app.post<{ Params: { runId: string } }>(`${BASE}/:runId/grant`, options, async (req) => {
      const { deviceId } = deviceBody.parse(req.body);
      return this.exclusive(() => this.grant(req.params.runId, deviceId.toLowerCase()));
    });
    app.post<{ Params: { runId: string } }>(`${BASE}/:runId/cancel`, options, async (req) => {
      emptyBody.parse(req.body);
      return this.cancel(req.params.runId);
    });

    // Not inline: the type definitions do not know closeTimeout yet
    const socketOptions = {
      noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_INPUT_BYTES, closeTimeout: 2_000,
    };
    const sockets = new WebSocketServer(socketOptions);
    const isViewer = (req: IncomingMessage) => req.url?.split("?")[0] === VIEWER_PATH;
    const server = app.server as Server & { shouldUpgradeCallback?: (req: IncomingMessage) => boolean };
    // Node stops answering every request with an Upgrade header as soon as someone listens for one
    server.shouldUpgradeCallback = (req) => isViewer(req) || server.listenerCount("upgrade") > 1;
    server.on("upgrade", (req, socket, head) => {
      if (isViewer(req)) this.connect(access, sockets, req, socket, head);
      else if (server.listenerCount("upgrade") === 1) refuseUpgrade(socket, 404);
    });
    // Before the server waits for its open sockets
    app.addHook("preClose", () => this.close());
    this.start();
  }

  private start(): void {
    if (this.timer || this.stopped) return;
    // A failed pass (a locked database) changes nothing and the next one tries again
    this.timer = setInterval(() => void this.tick().catch(() => undefined), TICK_MS);
    this.timer.unref();
  }

  // ---- The worker's side ----

  /** A signed-in browser for this run, or null when the run has to wait. */
  private async acquire(ctx: Execution): Promise<Held | null> {
    const runId = ctx.run.id;
    ctx.signal.throwIfAborted();
    ctx.guard();
    if (this.held && this.held.runId !== runId) {
      ctx.checkpoint("waiting_for_browser");
      this.save(runId, "deferred", "");
      return null;
    }
    const before = this.held?.phase;
    const verified = before === "verified" || before === "kept";
    // The upkeep may not have looked yet
    if (this.held && verified && Date.now() >= this.held.until) {
      await this.release(this.held, VIEWER_CLOSE.expired);
      return this.acquire(ctx);
    }
    const held = this.held ?? await this.launch(runId, ctx.config, "working", ctx.signal);
    held.phase = "working";
    held.grant = null;
    try {
      held.viewer?.close(...VIEWER_CLOSE.superseded);
      await this.drain(held, ctx.signal);
      const signIn = await this.ask(held, ctx.signal);
      ctx.guard();
      if (this.held !== held) throw new LoginError(503, "browser_unavailable");
      if (signIn === "signed_in") {
        // Only a new sign-in starts the time, never a retry
        if (!before || before === "waiting") held.until = Date.now() + READY_MS;
        return held;
      }
      if (before !== "kept") {
        ctx.checkpoint("waiting_for_login");
        this.save(runId, "waiting", held.session.origin);
        const now = Date.now();
        Object.assign(held, { phase: "waiting", signIn, parked: false, openedAt: now, until: now + IDLE_MS } satisfies Partial<Held>);
        return null;
      }
    } catch (error) {
      if (!verified || !this.keep(held, ctx, error)) await this.release(held, VIEWER_CLOSE.browser);
      throw error;
    }
    // A browser is kept only for its sign-in. Without it, its page may be an error the owner cannot leave
    await this.release(held, VIEWER_CLOSE.superseded);
    return this.acquire(ctx);
  }

  /**
   * After a brief outage of the portal the browser stays for the run's automatic retry: closing it
   * can end the session and cost the owner another MFA. False = close it. The upkeep closes a kept
   * browser once its time is up or its run is no longer queued, for example after the last retry.
   */
  private keep(held: Held, ctx: Execution, error: unknown): boolean {
    if (!(error instanceof BrowserError) || error.code !== "portal_unavailable") return false;
    try {
      ctx.signal.throwIfAborted();
      ctx.guard();
    } catch {
      return false;
    }
    if (this.stopped || this.held !== held) return false;
    held.phase = "kept";
    return !this.ended(held);
  }

  private async launch(runId: string, config: Automation, phase: Held["phase"], signal?: AbortSignal): Promise<Held> {
    await within(this.closing, CLOSE_LIMIT_MS, signal);
    if (this.stopped) throw new LoginError(503, "server_stopping");
    // The browser outlives the worker's attempt, so it only follows that signal while starting
    const control = new AbortController();
    const abort = () => control.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    this.launching = { runId, abort: () => control.abort() };
    const browser = Promise.resolve().then(() => this.factory(billOf(config), control.signal));
    try {
      const session = await within(browser, LAUNCH_LIMIT_MS, control.signal);
      if (this.reviewedOrigin && session.origin !== this.reviewedOrigin) throw new LoginError(503, "unexpected_origin");
      const now = Date.now();
      this.held = {
        runId, session, control, phase, signIn: "login", parked: phase === "waiting",
        openedAt: now, until: now + IDLE_MS, checkedAt: now, viewer: null, grant: null,
      };
      return this.held;
    } catch (error) {
      control.abort();
      // It may still appear later, and must not stay
      this.closing = browser.then((session) => session.close()).catch(() => undefined);
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.launching = null;
    }
  }

  /** The owner is out at once; the browser closes in the background and the wait for it is bounded. */
  private async release(held: Held, reason: CloseReason): Promise<void> {
    if (this.held === held) {
      this.held = null;
      held.grant = null;
      held.viewer?.close(...reason);
      this.closing = this.drain(held)
        .catch(() => undefined)
        .then(() => held.session.close())
        .catch(() => undefined)
        .finally(() => held.control.abort());
    }
    await within(this.closing, CLOSE_LIMIT_MS).catch(() => undefined);
  }

  /** Waits until no input of the owner can reach the page any more. */
  private async drain(held: Held, signal?: AbortSignal): Promise<void> {
    if (held.viewer) await within(held.viewer.halt(), DRAIN_LIMIT_MS, signal);
  }

  /** Null = the page does not answer. */
  private async check(held: Held): Promise<SignIn | null> {
    return this.ask(held).catch(() => null);
  }

  /** A page that is just loading gets two more chances. */
  private async ask(held: Held, signal?: AbortSignal): Promise<SignIn> {
    for (let attempt = 1; ; attempt++) {
      held.checkedAt = Date.now();
      try {
        return await within(held.session.check(), CHECK_LIMIT_MS, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (attempt === 3 || error instanceof LoginError || this.held !== held) throw error;
        await within(new Promise<void>((resolve) => setTimeout(resolve, 1_000)), CHECK_LIMIT_MS, signal);
      }
    }
  }

  // ---- The owner's side ----

  /** Every call ends the previous grant and view, also on another phone. */
  private async grant(runId: string, deviceId: string): Promise<GrantResult> {
    const job = this.job(runId);
    const row = this.rows().find((item) => item.runId === runId);
    if (!job || !row) throw new LoginError(404, "not_found");
    // The second of two taps
    if (row.state === "verified" && ["queued", "running"].includes(job.run.status)) return { resumed: true };
    if (!isWaiting(job)) throw new LoginError(409, isActive(job) ? "not_waiting" : "automation_inactive");

    let held = this.held;
    if (held && held.runId !== runId) {
      const inUse = held.phase !== "waiting" || held.viewer?.open || (held.grant && held.grant.expiresAt > Date.now());
      if (inUse) throw new LoginError(409, "browser_busy");
      // The owner chose this sign-in; the other one opens again when tapped
      await this.release(held, VIEWER_CLOSE.superseded);
      held = null;
    }

    let signIn: SignIn | null = null;
    if (held) {
      this.touch(held);
      held.grant = null;
      held.viewer?.close(...VIEWER_CLOSE.superseded);
      signIn = await this.drain(held).then(() => this.check(held as Held), () => null);
      if (!signIn) await this.release(held, VIEWER_CLOSE.browser);
    }
    if (!held || !signIn) {
      this.requireWaiting(runId);
      try {
        held = await this.launch(runId, job.config, "waiting");
        signIn = await this.check(held);
      } catch {
        this.requireWaiting(runId);
      }
      if (!held || !signIn) {
        if (held) await this.release(held, VIEWER_CLOSE.browser);
        throw new LoginError(503, "browser_unavailable");
      }
    }

    // Cancelled, paused or stopped while the browser was busy
    const waiting = this.job(runId);
    if (this.held !== held || !waiting || !isWaiting(waiting)) {
      await this.release(held, VIEWER_CLOSE.notWaiting);
      throw new LoginError(409, "not_waiting");
    }
    held.signIn = signIn;
    if (signIn === "signed_in") {
      if (this.resume(held)) return { resumed: true };
      await this.release(held, VIEWER_CLOSE.notWaiting);
      throw new LoginError(409, "not_waiting");
    }
    this.save(runId, "waiting", held.session.origin);
    this.touch(held);
    const grant = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + GRANT_MS;
    held.grant = { hash: digest(grant), deviceId, expiresAt };
    return { grant, expiresAt: new Date(expiresAt).toISOString(), origin: held.session.origin };
  }

  private requireWaiting(runId: string): void {
    const job = this.job(runId);
    if (!job || !isWaiting(job)) throw new LoginError(409, "not_waiting");
  }

  /**
   * The owner does not want to sign in now. The run moves to review, not to cancelled: a cancelled
   * run cannot be retried and its event never starts another one, so the document would be lost.
   */
  private async cancel(runId: string): Promise<{ cancelled: true }> {
    if (!this.store.resolve(runId, "waiting_for_login", "review", "login_cancelled")) {
      const run = this.job(runId)?.run;
      if (!run) throw new LoginError(404, "not_found");
      if (run.status === "review" && run.result === "login_cancelled") return { cancelled: true };
      throw new LoginError(409, "not_waiting");
    }
    this.forget(runId);
    this.announce();
    if (this.launching?.runId === runId) this.launching.abort();
    if (this.held?.runId === runId) await this.release(this.held, VIEWER_CLOSE.notWaiting);
    return { cancelled: true };
  }

  private connect(access: PrivateAccess, sockets: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    try {
      const refusal = access.refuse(req);
      if (refusal) return refuseUpgrade(socket, refusal.status);
      const held = this.redeem(req);
      // The same answer for a wrong, used, expired or foreign grant
      if (!held) return refuseUpgrade(socket, 410);
      sockets.handleUpgrade(req, socket, head, (client) => this.attach(held, client));
    } catch {
      refuseUpgrade(socket, 500);
    }
  }

  /** Uses the grant up. */
  private redeem({ headers }: IncomingMessage): Held | null {
    const held = this.held;
    const grant = held?.grant;
    if (!held || !grant || held.phase !== "waiting" || grant.expiresAt <= Date.now()) return null;
    if (headers["x-toro-run"] !== held.runId) return null;
    if (String(headers["x-toro-device"]).toLowerCase() !== grant.deviceId) return null;
    if (!timingSafeEqual(digest(String(headers["x-toro-grant"])), grant.hash)) return null;
    held.grant = null;
    return this.mayAct(held) ? held : null;
  }

  private attach(held: Held, client: WebSocket): void {
    held.viewer = new Viewer(client, held.session, () => this.mayAct(held), () => this.touch(held));
    this.touch(held);
  }

  /** Asked for every input: a tap that arrives late must not reach a page that moved on. */
  private mayAct(held: Held): boolean {
    const job = this.job(held.runId);
    if (this.held !== held || held.phase !== "waiting" || Date.now() >= held.until || !job || !isWaiting(job)) return false;
    this.touch(held);
    return true;
  }

  private touch(held: Held): void {
    if (held.phase === "waiting") held.until = Math.min(Date.now() + IDLE_MS, held.openedAt + SIGN_IN_MS);
  }

  // ---- Upkeep ----

  private enforce(): void {
    const held = this.held;
    // The worker's own signal and claim bound its work
    if (!held || held.phase === "working") return;
    held.viewer?.beat();
    const reason = this.ended(held);
    if (reason) void this.release(held, reason);
  }

  private ended(held: Held): CloseReason | null {
    const job = this.job(held.runId);
    if (!job || !isActive(job)) return VIEWER_CLOSE.notWaiting;
    const { status } = job.run;
    if (held.phase === "verified" || held.phase === "kept") {
      if (status !== "queued" && status !== "running") return VIEWER_CLOSE.notWaiting;
    } else if (status === "waiting_for_login") {
      held.parked = true;
    } else if (held.parked || status !== "running" || Date.now() - held.openedAt > PARK_MS) {
      return VIEWER_CLOSE.notWaiting;
    }
    return Date.now() >= held.until ? VIEWER_CLOSE.expired : null;
  }

  private async sweep(): Promise<void> {
    await this.probe();
    for (const { runId, state } of this.rows()) {
      const job = this.job(runId);
      if (!job || this.held?.runId === runId) continue;
      if (!["queued", "running", "waiting_for_login"].includes(job.run.status)) this.forget(runId);
      else if (state === "deferred" && !this.held && isWaiting(job)) {
        // Nobody has to sign in as far as we know: let the run look for itself
        this.store.resolve(runId, "waiting_for_login", "queued", "browser_available");
        this.forget(runId);
      }
    }
  }

  /** Looks at the page itself, also with no phone connected: MFA may finish in another app. */
  private async probe(): Promise<void> {
    const held = this.held;
    if (!held || held.phase !== "waiting" || !held.parked || Date.now() - held.checkedAt < CHECK_EVERY_MS) return;
    let signIn = await this.check(held);
    if (signIn === "signed_in" && this.held === held) {
      // The owner's hands off the page first, then the answer that counts
      held.grant = null;
      signIn = await this.drain(held).then(() => this.check(held), () => null);
      if (signIn === "signed_in" && this.held === held && this.resume(held)) {
        held.viewer?.close(...VIEWER_CLOSE.done);
        return;
      }
      if (signIn === "login") held.viewer?.close(...VIEWER_CLOSE.loginRequired);
    }
    if (this.held !== held) return;
    if (!signIn) return this.release(held, VIEWER_CLOSE.browser);
    if (signIn === "signed_in") return this.release(held, VIEWER_CLOSE.notWaiting);
    // Says so once; the owner may come back to sign out of the wrong account
    if (signIn === "mismatch" && held.signIn !== "mismatch") held.viewer?.close(...VIEWER_CLOSE.mismatch);
    held.signIn = signIn;
  }

  /** Queues the run again, once: only the caller that finds it waiting wins. */
  private resume(held: Held): boolean {
    const job = this.job(held.runId);
    if (!job || !isWaiting(job)) return false;
    if (!this.store.resolve(held.runId, "waiting_for_login", "queued", "login_verified")) return false;
    held.phase = "verified";
    held.grant = null;
    held.until = Date.now() + READY_MS;
    this.save(held.runId, "verified", held.session.origin);
    this.announce();
    return true;
  }

  /** `signal` ends the wait for the turn; the work itself must watch it too. */
  private async exclusive<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.turn;
    let done: () => void = () => undefined;
    const mine = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.turn = previous.then(() => mine);
    try {
      // Every step inside a turn is bounded, so this ends
      await (signal ? Promise.race([previous, aborted(signal)]) : previous);
      return await work();
    } finally {
      done();
    }
  }

  private announce(): void {
    const current = JSON.stringify(this.list());
    if (current === this.announced) return;
    this.announced = current;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A notification problem must not stop a sign-in
      }
    }
  }

  private job(runId: string): Job | null {
    try {
      const run = this.store.run(runId);
      return { run, config: this.store.get(run.automationId) };
    } catch {
      return null;
    }
  }

  private rows(): AutomationLoginRow[] {
    return this.database.db.select().from(automationLogins).orderBy(asc(automationLogins.createdAt)).all();
  }

  private save(runId: string, state: AutomationLoginRow["state"], origin: string): void {
    const now = new Date().toISOString();
    this.database.db.insert(automationLogins)
      .values({ runId, state, origin, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: automationLogins.runId, set: { state, origin, updatedAt: now } })
      .run();
  }

  private forget(runId: string): void {
    this.database.db.delete(automationLogins).where(eq(automationLogins.runId, runId)).run();
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason as Error);
    else signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
  });
}

function refuseUpgrade(socket: Duplex, status: number): void {
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
