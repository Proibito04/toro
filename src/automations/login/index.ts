import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { asc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { automationLogins, type AutomationLoginRow } from "../../db/automation-login.js";
import type { ToroDatabase } from "../../db/client.js";
import { BrowserError } from "../browser/errors.js";
import type {
  Automation, BillParameters, BrowserFactory, BrowserSession, Execution, LoginInfo, Portal, Run, RunStatus, RunStore,
} from "../contracts.js";
import { digest, PrivateAccess } from "./access.js";
import { refuseUpgrade, routeUpgrade } from "./upgrade.js";
import { MAX_INPUT_BYTES, Viewer, type CloseReason } from "./viewer.js";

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
/** Sign-ins a portal may ask for again in the middle of one browser's work */
const MAX_INTERRUPTIONS = 3;
/** After these the phone waits for its owner. After any other end it asks for a new grant by itself */
const PHONE_WAITS_AFTER: ReadonlySet<number | null | undefined> = new Set([1001, 4000, 4001, 4002, 4003, 4004]);

/**
 * Why a viewer closed. Both viewers read the code; every code but 1000 needs a new grant to
 * continue. The phone treats a code it does not know as a lost connection.
 */
export const VIEWER_CLOSE = {
  done: [1000, "login_complete"],
  stopping: [1001, "server_stopping"],
  superseded: [4000, "superseded"],
  notWaiting: [4001, "not_waiting"],
  expired: [4002, "expired"],
  mismatch: [4003, "account_mismatch"],
  browser: [4004, "browser_unavailable"],
  loginRequired: [4005, "login_required"],
  originChanged: [4006, "origin_changed"],
  /** Desktop only: disconnected, expired or switched off */
  accessEnded: [4007, "access_ended"],
} as const satisfies Record<string, CloseReason>;

type SignIn = Awaited<ReturnType<BrowserSession["check"]>>;
type GrantResult = { grant: string; expiresAt: string; origin: string } | { resumed: true };
type Account = Pick<BillParameters, "provider" | "account">;

/** Where a browser session is: open, waiting for the owner, signed in by the owner, in use by its run, gone. */
export type SessionPhase = "open" | "login" | "verified" | "working" | "closed";

export interface LoginCallbacks {
  /**
   * Replaces `session.download()` for a run whose account was just checked. It ends early when
   * `ctx.signal` aborts, and rejects with BrowserError "login_required" to ask the owner to sign in
   * again; the run then comes back with the same session.
   */
  download?: (ctx: Execution, session: BrowserSession) => Promise<Buffer>;
  /** How long `download` above may take, waits for the owner excluded. The standard download keeps its own limit. */
  downloadTimeoutMs?: number;
  /** Told about every change, in order. "login" comes before the owner can touch the page. */
  lifecycle?: (runId: string, session: BrowserSession, phase: SessionPhase) => void;
}

/** A signed-in dashboard session. The broker checks `live` before every frame and input. */
export interface WebAccess {
  id: string;
  deviceId: string;
  /** False once it expired, was disconnected or desktop access is off */
  live: () => boolean;
}

/** Who has the page. A new one starts with every tap on "Accedi" or "Apri browser", also in another tab. */
interface Owner {
  deviceId: string;
  web?: WebAccess;
  /** Desktop only: names this opening, so that only the same tab can reconnect to it */
  opening?: string;
}

/** One sign-in, from when the owner is first needed. It outlives a browser that failed or was closed for another run. */
interface Attempt {
  began: number;
  /** Phones that had the page and their last view of it, to stop one that would return by itself */
  phones: Map<string, Viewer | null>;
}

/** The one open browser and the run it belongs to. */
interface Held {
  runId: string;
  account: Account;
  session: BrowserSession;
  /** The portal address the owner was last shown */
  origin: string;
  /** It changed since: nothing continues until the owner opens the page at the new one */
  unreviewed: boolean;
  interruptions: number;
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
  attempt: Attempt;
  until: number;
  checkedAt: number;
  viewer: Viewer | null;
  owner: Owner | null;
  grant: { hash: Buffer; owner: Owner; expiresAt: number } | null;
}

interface Job {
  run: Run;
  config: Automation;
}

export class LoginError extends Error {
  /** `origin` = the portal address to review, when that is what stopped it */
  constructor(readonly statusCode: number, code: string, readonly origin?: string) {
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
 * Lets the owner sign in to a provider's portal from the phone or the dashboard, inside the browser
 * the job uses.
 *
 * A run that meets a sign-in page gives its worker slot back while the browser stays open here.
 * The owner gets a one-time grant for a live view of that page. Once the page itself shows the
 * right account, the view is closed first and only then the run is queued again, to download in
 * the same browser. There is one browser at a time. What must survive a restart is one row per
 * run; grants and browsers do not.
 */
export class LoginBroker implements Portal {
  private held: Held | null = null;
  private launching: { runId: string; account: Account; abort: () => void } | null = null;
  /** Open sign-ins by run */
  private readonly attempts = new Map<string, Attempt>();
  /** How recent sign-ins ended, for the page that asked. Never decides anything */
  private readonly ended = new Map<string, { how: "successful" | "cancelled"; at: number }>();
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
    private readonly reviewedOrigin?: string,
    private readonly callbacks: LoginCallbacks = {}
  ) {}

  /** Sign-ins the owner can act on now, oldest first. */
  list(): LoginInfo[] {
    return this.rows().flatMap(({ runId, state, origin }) => {
      const job = state === "waiting" ? this.job(runId) : null;
      if (!job || !isWaiting(job)) return [];
      const { provider, account } = billOf(job.config);
      return [{ runId, provider, origin: this.reviewedOrigin ?? this.current(runId, origin), maskedAccount: maskAccount(account), job: job.config.name }];
    });
  }

  /** The page is open now, so the address is the one it has now. */
  private current(runId: string, saved: string): string {
    return this.held?.runId === runId ? this.held.session.origin : saved;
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
      const { download, downloadTimeoutMs = DOWNLOAD_LIMIT_MS } = this.callbacks;
      const work = download ? Promise.resolve().then(() => download(ctx, held.session)) : held.session.download(ctx.signal);
      // Also ends when someone else closed the browser
      const signal = AbortSignal.any([ctx.signal, held.control.signal]);
      const document = await within(work, download ? downloadTimeoutMs : DOWNLOAD_LIMIT_MS, signal);
      ctx.guard();
      this.forget(ctx.run.id);
      return document;
    } catch (error) {
      let cause = error;
      if (error instanceof BrowserError && error.code === "login_required") {
        try {
          kept = await this.exclusive(() => this.interrupt(held, ctx), ctx.signal);
          if (kept) return "waiting_for_login";
        } catch (failure) {
          cause = failure;
        }
      }
      kept = this.keep(held, ctx, cause);
      throw cause;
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
   * Closes this account's browser, also one that is still opening, and resolves once it is gone and
   * its profile is free. Rejects when that takes too long: the profile may still be in use. A
   * sign-in that was waiting stays on the list and opens a new browser when the owner asks.
   */
  async stopAccount(provider: string, account: string): Promise<void> {
    const matches = (item: Account | undefined) => item?.provider === provider && item.account === account;
    const stop = async () => {
      if (this.launching && matches(this.launching.account)) this.launching.abort();
      if (this.held && matches(this.held.account)) await this.release(this.held, VIEWER_CLOSE.browser);
    };
    // At once, then again after whoever was busy with it
    await stop();
    await this.exclusive(stop);
    await within(this.closing, CLOSE_LIMIT_MS);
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
      return this.exclusive(() => this.grant(req.params.runId, { deviceId: deviceId.toLowerCase() }));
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
    routeUpgrade(app, VIEWER_PATH, {
      active: () => true,
      connect: (req, socket, head) => this.connect(access, sockets, req, socket, head),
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
    held.owner = null;
    try {
      held.viewer?.close(...VIEWER_CLOSE.superseded);
      await this.drain(held, ctx.signal);
      const signIn = await this.ask(held, ctx.signal);
      ctx.guard();
      if (this.held !== held) throw new LoginError(503, "browser_unavailable");
      if (held.session.origin !== held.origin) throw new LoginError(503, "unexpected_origin");
      if (signIn === "signed_in") {
        // Only a new sign-in starts the time, never a retry
        if (!before || before === "waiting") held.until = Date.now() + READY_MS;
        this.emit(held, "working");
        return held;
      }
      if (before !== "kept") {
        this.park(held, ctx, signIn);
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

  /** Leaves the browser on the sign-in page for the owner. The worker stores the wait next. */
  private park(held: Held, ctx: Execution, signIn: SignIn): void {
    ctx.checkpoint("waiting_for_login");
    this.save(held.runId, "waiting", held.session.origin);
    const attempt = this.begin(held.runId);
    this.ended.delete(held.runId);
    Object.assign(held, {
      phase: "waiting", signIn, parked: false, attempt, until: attempt.began + IDLE_MS,
    } satisfies Partial<Held>);
    this.emit(held, "login");
  }

  private begin(runId: string): Attempt {
    const attempt: Attempt = { began: Date.now(), phones: new Map() };
    this.attempts.set(runId, attempt);
    return attempt;
  }

  /**
   * The portal asked for the sign-in again halfway through: the owner gets the same page, as for a
   * first sign-in. False = the work has failed.
   */
  private async interrupt(held: Held, ctx: Execution): Promise<boolean> {
    if (this.stopped || this.held !== held || held.interruptions === MAX_INTERRUPTIONS) return false;
    held.interruptions++;
    const signIn = await this.ask(held, ctx.signal);
    ctx.guard();
    // A portal that says both would send the run straight back here, without the owner
    if (this.held !== held || signIn === "signed_in" || held.session.origin !== held.origin) return false;
    this.park(held, ctx, signIn);
    return true;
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
    return !this.ending(held);
  }

  private async launch(runId: string, config: Automation, phase: Held["phase"], signal?: AbortSignal): Promise<Held> {
    await within(this.closing, CLOSE_LIMIT_MS, signal);
    if (this.stopped) throw new LoginError(503, "server_stopping");
    // The browser outlives the worker's attempt, so it only follows that signal while starting
    const control = new AbortController();
    const abort = () => control.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const bill = billOf(config);
    const account = { provider: bill.provider, account: bill.account };
    this.launching = { runId, account, abort: () => control.abort() };
    const browser = Promise.resolve().then(() => this.factory(bill, control.signal));
    try {
      const session = await within(browser, LAUNCH_LIMIT_MS, control.signal);
      if (this.reviewedOrigin && session.origin !== this.reviewedOrigin) throw new LoginError(503, "unexpected_origin");
      const now = Date.now();
      const open = phase === "waiting" ? this.attempts.get(runId) : undefined;
      const attempt = open && now < open.began + SIGN_IN_MS ? open : this.begin(runId);
      const held: Held = {
        runId, account, session, origin: session.origin, unreviewed: false, interruptions: 0, control, phase,
        signIn: "login", parked: phase === "waiting", attempt,
        until: Math.min(now + IDLE_MS, attempt.began + SIGN_IN_MS), checkedAt: now, viewer: null, owner: null, grant: null,
      };
      this.held = held;
      this.emit(held, "open");
      if (phase === "waiting") this.emit(held, "login");
      return held;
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
      held.owner = null;
      held.viewer?.close(...reason);
      // The next opening after a time limit is a new sign-in
      if (reason === VIEWER_CLOSE.expired) this.attempts.delete(held.runId);
      this.closing = this.drain(held)
        .catch(() => undefined)
        .then(() => held.session.close())
        .catch(() => undefined)
        .finally(() => {
          held.control.abort(new BrowserError("browser_closed"));
          this.emit(held, "closed");
        });
    }
    await within(this.closing, CLOSE_LIMIT_MS).catch(() => undefined);
  }

  /** Waits until no input of the owner can reach the page any more. */
  private async drain(held: Held, signal?: AbortSignal): Promise<void> {
    if (held.viewer) await within(held.viewer.halt(), DRAIN_LIMIT_MS, signal);
  }

  /** Whoever watches must not be able to stop a sign-in. */
  private emit(held: Held, phase: SessionPhase): void {
    try {
      this.callbacks.lifecycle?.(held.runId, held.session, phase);
    } catch {
      // Only a view of the work is lost
    }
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

  /**
   * Opens a pending sign-in from the dashboard, like a tap on "Accedi" does on the phone. `origin` is the
   * portal address the owner has just reviewed. `opening` = the same tab lost its connection: it may
   * return to its own view, never take it back from someone else.
   */
  openWeb(web: WebAccess, runId: string, origin: string, opening?: string): Promise<GrantResult & { opening?: string }> {
    return this.exclusive(async () => {
      if (!web.live()) throw new LoginError(401, "access_ended");
      if (opening !== undefined) {
        const owner = this.held?.runId === runId ? this.held.owner : null;
        if (owner?.opening !== opening || owner.web?.id !== web.id) {
          throw new LoginError(409, owner ? "opened_elsewhere" : "reopen_required");
        }
      }
      const owner = { deviceId: web.deviceId, web, opening: opening ?? randomBytes(16).toString("base64url") };
      const result = await this.grant(runId, owner, origin);
      return "grant" in result ? { ...result, opening: owner.opening } : result;
    });
  }

  /** The first message of a desktop socket. True = the socket now shows the page. */
  redeemWeb(client: WebSocket, web: WebAccess, claim: { runId: string; opening: string; grant: string }): boolean {
    const held = this.claimable(claim.runId, claim.grant);
    const owner = held?.grant?.owner;
    if (!held || !owner?.web || owner.web.id !== web.id || owner.deviceId !== web.deviceId) return false;
    if (owner.opening !== claim.opening) return false;
    if (!this.use(held)) return false;
    this.attach(held, owner, client);
    return true;
  }

  /** A PC that may no longer look. The request and its browser stay. Null = every PC. */
  endWeb(id: string | null, reason: CloseReason = VIEWER_CLOSE.accessEnded): void {
    const held = this.held;
    if (!held?.owner?.web || (id !== null && held.owner.web.id !== id)) return;
    held.owner = null;
    held.grant = null;
    held.viewer?.close(...reason);
  }

  /** How a sign-in and its run are doing: two answers, because one never proves the other. */
  progress(runId: string): { signIn: "waiting" | "successful" | "cancelled" | "closed"; automation: RunStatus; browserLeftMs: number | null } {
    const job = this.job(runId);
    if (!job) throw new LoginError(404, "not_found");
    const waiting = isWaiting(job) && this.rows().some((row) => row.runId === runId && row.state === "waiting");
    const held = this.held?.runId === runId && this.held.phase === "waiting" ? this.held : null;
    return {
      signIn: waiting ? "waiting" : this.ended.get(runId)?.how ?? "closed",
      automation: job.run.status,
      browserLeftMs: held && Math.max(0, held.until - Date.now()),
    };
  }

  /** Every call ends the previous grant and view, also on another device. */
  private async grant(runId: string, by: Owner, reviewed?: string): Promise<GrantResult> {
    const job = this.job(runId);
    const row = this.rows().find((item) => item.runId === runId);
    if (!job || !row) throw new LoginError(404, "not_found");
    // The second of two taps
    if (row.state === "verified" && ["queued", "running"].includes(job.run.status)) return { resumed: true };
    if (!isWaiting(job)) throw new LoginError(409, isActive(job) ? "not_waiting" : "automation_inactive");

    let held = this.held;
    if (held && held.runId !== runId) {
      // The same PC may change its mind before the page appears
      const pending = held.grant && held.grant.expiresAt > Date.now() && (!by.web || held.owner?.web?.id !== by.web.id);
      const inUse = held.phase !== "waiting" || held.viewer?.open || pending;
      if (inUse) throw new LoginError(409, "browser_busy");
      // The owner chose this sign-in; the other one opens again when tapped
      await this.release(held, VIEWER_CLOSE.superseded);
      held = null;
    }
    if (held) {
      this.stopReturning(held, by);
      this.requireReviewed(held, reviewed);
    }

    let signIn: SignIn | null = null;
    if (held) {
      this.touch(held);
      this.hand(held, by);
      held.viewer?.close(...VIEWER_CLOSE.superseded);
      signIn = await this.drain(held).then(() => this.check(held as Held), () => null);
      if (!signIn) await this.release(held, VIEWER_CLOSE.browser);
    }
    if (!held || !signIn) {
      this.requireWaiting(runId);
      held = await this.launch(runId, job.config, "waiting").catch(() => null);
      if (!held) {
        this.requireWaiting(runId);
        throw new LoginError(503, "browser_unavailable");
      }
      held.unreviewed = reviewed !== undefined && reviewed !== held.origin;
      this.requireReviewed(held, reviewed);
      this.hand(held, by);
      signIn = await this.check(held);
      if (!signIn) {
        await this.release(held, VIEWER_CLOSE.browser);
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
    this.requireReviewed(held, reviewed);
    // Disconnected while the browser was busy
    if (by.web && (held.owner !== by || !by.web.live())) {
      this.endWeb(by.web.id);
      throw new LoginError(401, "access_ended");
    }
    held.owner = by;
    // The phone compares the address itself and connects only to the one its owner saw
    if (reviewed !== undefined) held.unreviewed = false;
    if (signIn === "signed_in" && !held.unreviewed) {
      if (this.resume(held)) return { resumed: true };
      await this.release(held, VIEWER_CLOSE.notWaiting);
      throw new LoginError(409, "not_waiting");
    }
    this.save(runId, "waiting", held.session.origin);
    this.touch(held);
    const grant = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + GRANT_MS;
    held.grant = { hash: digest(grant), owner: by, expiresAt };
    return { grant, expiresAt: new Date(expiresAt).toISOString(), origin: held.session.origin };
  }

  /** A new owner of the page. Nothing of the previous one counts any more. */
  private hand(held: Held, by: Owner): void {
    held.grant = null;
    held.owner = by;
    if (!by.web) held.attempt.phones.set(by.deviceId, null);
  }

  /**
   * The phone asks for a new grant by itself after a lost connection or a moment in another app, and
   * the request looks like a tap. If a PC took the page meanwhile and the phone does not know, it is
   * told once, with an answer after which it waits for its owner.
   */
  private stopReturning(held: Held, by: Owner): void {
    const { phones } = held.attempt;
    if (by.web || !held.owner?.web || !phones.has(by.deviceId)) return;
    if (PHONE_WAITS_AFTER.has(phones.get(by.deviceId)?.told)) return;
    phones.delete(by.deviceId);
    throw new LoginError(409, "browser_busy");
  }

  /** The owner of a PC reviewed this address and no other. */
  private requireReviewed(held: Held, reviewed: string | undefined): void {
    this.moved(held);
    if (this.held !== held) throw new LoginError(503, "browser_unavailable");
    if (reviewed === undefined || reviewed === held.origin) return;
    this.save(held.runId, "waiting", held.origin);
    this.announce();
    throw new LoginError(409, "origin_changed", held.origin);
  }

  /** The portal's address is no longer the one the owner saw: the view ends until they review the new one. */
  private moved(held: Held): boolean {
    const { origin } = held.session;
    if (origin === held.origin) return false;
    held.origin = origin;
    held.unreviewed = true;
    held.owner = null;
    held.grant = null;
    // Never one that nobody approved for this provider
    if (this.reviewedOrigin && origin !== this.reviewedOrigin) void this.release(held, VIEWER_CLOSE.browser);
    else held.viewer?.close(...VIEWER_CLOSE.originChanged);
    if (this.held === held) this.save(held.runId, "waiting", origin);
    this.announce();
    return true;
  }

  private requireWaiting(runId: string): void {
    const job = this.job(runId);
    if (!job || !isWaiting(job)) throw new LoginError(409, "not_waiting");
  }

  /**
   * The owner does not want to sign in now. The run moves to review, not to cancelled: a cancelled
   * run cannot be retried and its event never starts another one, so the document would be lost.
   */
  async cancel(runId: string): Promise<{ cancelled: true }> {
    if (!this.store.resolve(runId, "waiting_for_login", "review", "login_cancelled")) {
      const run = this.job(runId)?.run;
      if (!run) throw new LoginError(404, "not_found");
      if (run.status === "review" && run.result === "login_cancelled") return { cancelled: true };
      throw new LoginError(409, "not_waiting");
    }
    this.forget(runId);
    this.settle(runId, "cancelled");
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
      if (!held?.owner) return refuseUpgrade(socket, 410);
      const { owner } = held;
      sockets.handleUpgrade(req, socket, head, (client) => this.attach(held, owner, client));
    } catch {
      refuseUpgrade(socket, 500);
    }
  }

  private redeem({ headers }: IncomingMessage): Held | null {
    const held = this.claimable(headers["x-toro-run"], String(headers["x-toro-grant"]));
    const owner = held?.grant?.owner;
    if (!held || !owner || owner.web || String(headers["x-toro-device"]).toLowerCase() !== owner.deviceId) return null;
    return this.use(held) ? held : null;
  }

  /** The open browser, if this is its unused grant. The caller still checks whose it is. */
  private claimable(runId: unknown, grant: string): Held | null {
    const held = this.held;
    if (!held?.grant || held.phase !== "waiting" || held.grant.expiresAt <= Date.now() || runId !== held.runId) return null;
    return timingSafeEqual(digest(grant), held.grant.hash) ? held : null;
  }

  /** Uses the grant up. */
  private use(held: Held): boolean {
    held.grant = null;
    if (this.moved(held) || !this.mayAct(held, held.owner)) return false;
    held.unreviewed = false;
    return true;
  }

  private attach(held: Held, owner: Owner, client: WebSocket): void {
    const viewer = new Viewer(client, held.session, () => this.mayAct(held, owner), (code) => {
      // Closed by the owner, not lost: nobody has the page any more
      if ((code === 1000 || code === 1001) && viewer.told === null && owner.web && held.owner === owner) held.owner = null;
      this.touch(held);
    }, () => this.refusal(held, owner));
    held.viewer = viewer;
    if (!owner.web) held.attempt.phones.set(owner.deviceId, viewer);
    this.touch(held);
  }

  /** Why this view may not go on. */
  private refusal(held: Held, owner: Owner | null): CloseReason | null {
    if (this.held !== held || held.phase !== "waiting") return VIEWER_CLOSE.notWaiting;
    if (this.moved(held)) return VIEWER_CLOSE.originChanged;
    if (owner?.web?.live() === false) return VIEWER_CLOSE.accessEnded;
    return owner && held.owner === owner ? null : VIEWER_CLOSE.superseded;
  }

  /** Asked for every input: a tap that arrives late must not reach a page that moved on. */
  private mayAct(held: Held, owner: Owner | null): boolean {
    if (this.refusal(held, owner) || Date.now() >= held.until) return false;
    const job = this.job(held.runId);
    if (!job || !isWaiting(job)) return false;
    this.touch(held);
    return true;
  }

  private touch(held: Held): void {
    if (held.phase === "waiting") held.until = Math.min(Date.now() + IDLE_MS, held.attempt.began + SIGN_IN_MS);
  }

  // ---- Upkeep ----

  private enforce(): void {
    const held = this.held;
    // The worker's own signal and claim bound its work
    if (!held || held.phase === "working") return;
    held.viewer?.beat();
    if (held.owner?.web?.live() === false) this.endWeb(held.owner.web.id);
    const reason = this.ending(held);
    if (reason) void this.release(held, reason);
  }

  private ending(held: Held): CloseReason | null {
    const job = this.job(held.runId);
    if (!job || !isActive(job)) return VIEWER_CLOSE.notWaiting;
    const { status } = job.run;
    if (held.phase === "verified" || held.phase === "kept") {
      if (status !== "queued" && status !== "running") return VIEWER_CLOSE.notWaiting;
    } else if (status === "waiting_for_login") {
      held.parked = true;
    } else if (held.parked || status !== "running" || Date.now() - held.attempt.began > PARK_MS) {
      return VIEWER_CLOSE.notWaiting;
    }
    return Date.now() >= held.until ? VIEWER_CLOSE.expired : null;
  }

  private async sweep(): Promise<void> {
    await this.probe();
    const old = Date.now() - SIGN_IN_MS;
    for (const [runId, { at }] of this.ended) if (at < old) this.ended.delete(runId);
    for (const [runId, { began }] of this.attempts) if (began < old) this.attempts.delete(runId);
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
    if (this.moved(held)) return;
    let signIn = await this.check(held);
    if (signIn === "signed_in" && this.held === held && (held.unreviewed || this.moved(held))) {
      // Signed in, but at an address the owner has not seen
      held.signIn = signIn;
      return;
    }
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
    if (!job || !isWaiting(job) || held.unreviewed || held.session.origin !== held.origin) return false;
    if (!this.store.resolve(held.runId, "waiting_for_login", "queued", "login_verified")) return false;
    held.phase = "verified";
    held.grant = null;
    held.owner = null;
    this.settle(held.runId, "successful");
    held.until = Date.now() + READY_MS;
    this.save(held.runId, "verified", held.session.origin);
    this.emit(held, "verified");
    this.announce();
    return true;
  }

  private settle(runId: string, how: "successful" | "cancelled"): void {
    this.attempts.delete(runId);
    this.ended.set(runId, { how, at: Date.now() });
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
