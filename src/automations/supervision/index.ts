import { siteAccountOf } from "../navigation/owner.js";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { ToroDatabase } from "../../db/client.js";
import type { JobTrackerService, RunChange, RunSource, TrackedJob } from "../../services/job-tracker.service.js";
import type { BrowserSession, Controls, Execution } from "../contracts.js";
import { BrowserError } from "../browser/errors.js";
import { digest } from "../login/access.js";
import { Viewer, type CloseReason } from "../login/viewer.js";
import { OwnerAccess } from "./access.js";
import { LiveBrowser, watchPage, type Phase, type Supervised } from "./browser.js";
import { ControlError, SupervisionStop, VIEW_CLOSE } from "./errors.js";
import { isCode, pageLabel, type PageLabel } from "./labels.js";
import { registerRoutes } from "./routes.js";
import { PAUSED_RESULT } from "./schema.js";
import {
  budgetView, card, deadlineOf, DEADLINES, detail, isActive, SENSITIVE_STEP,
  type Actor, type ControlAction, type ControlState, type Deadlines, type EventRow, type RunCard, type RunDetail,
  type RunRow, type SessionView, type StepOutcome, type Surroundings,
} from "./view.js";

export { migrateSupervision, PAUSED_RESULT } from "./schema.js";
export { ControlError, SupervisionStop, VIEW_CLOSE } from "./errors.js";
export type { Phase, Supervised } from "./browser.js";
export type { Actor, ControlAction, Deadlines, RunCard, RunDetail, StepOutcome } from "./view.js";

/**
 * How long the worker waits with the browser open. There is one browser, so others wait as well.
 * An attempt with a shorter limit ends first, which is safe: the pause stays stored.
 */
const PAUSE_MS = 4 * 60_000;
const CONTROL_MS = 10 * 60_000;
const GRANT_MS = 60_000;
/** A forgotten view ends by itself. One more tap opens it again. */
const WATCH_MS = 10 * 60_000;
const MAX_WATCHERS = 3;
const CHECK_MS = 15_000;
const DRAIN_MS = 4_000;
const TICK_MS = 1_000;
const RETENTION_MS = 90 * 24 * 60 * 60_000;
/** A reader that was away longer loads the snapshot */
const RESUME_MS = 24 * 60 * 60_000;
const MAX_CHANGES = 100;
const MAX_ACTIVE = 50;
const MAX_HISTORY = 20;
const MAX_EVENTS = 1_000;
/** Runs whose owner answers on a page of their own, if this server has it */
const TASK_HANDLER = "browser_task";
const REQUEST_PATH = "/richieste";
/** Old problems stay in the history without asking for attention again */
const ATTENTION_MS = 3 * 24 * 60 * 60_000;

export interface SupervisionOptions {
  now?: () => number;
  /** How long the browser stays open for a pause */
  pauseMs?: number;
  /** ...and for the owner */
  controlMs?: number;
  /** Per type of operation */
  deadlines?: Partial<Deadlines>;
  /** Reviewed names of pages. Undefined = show only the origin. */
  pageLabel?: PageLabel;
  /** A safe short name for one run. Default: the name of its automation. */
  goal?: (runId: string, handler: string) => string | undefined;
  usesBrowser?: (handler: string) => boolean;
}

type ViewMode = "watch" | "control";
interface OpenView { viewer: Viewer; mode: ViewMode; client: string; live: LiveBrowser; until: number }
export interface Grant { runId: string; revision: number; mode: ViewMode; client: string; live: LiveBrowser; expiresAt: number }

export interface RunList { active: RunCard[]; history: RunCard[]; cursor: number; at: string; degraded: boolean }

const ROW_SQL = `
  SELECT r.id, r.automation_id AS automationId, r.revision AS runRevision, r.preview, r.while_disabled AS whileDisabled,
    r.status, r.attempts, r.step, r.result, r.lease_until AS leaseUntil, r.created_at AS createdAt, r.updated_at AS updatedAt,
    v.name AS goal, v.handler, a.revision AS currentRevision, a.enabled, a.retired,
    d.available_at AS availableAt, d.dispatched_at AS dispatchedAt,
    COALESCE(s.revision, 1) AS revision, COALESCE(s.control, 'toro') AS control, s.controller,
    s.control_until AS controlUntil, COALESCE(s.epoch, 0) AS epoch, s.alert,
    COALESCE(s.progress_at, r.updated_at) AS progressAt, l.state AS loginState
  FROM automation_runs r
  JOIN automation_revisions v ON v.automation_id = r.automation_id AND v.revision = r.revision
  JOIN automations a ON a.id = r.automation_id
  LEFT JOIN automation_dispatches d ON d.run_id = r.id
  LEFT JOIN automation_supervision s ON s.run_id = r.id
  LEFT JOIN automation_logins l ON l.run_id = r.id`;
const EVENT_SQL = `
  SELECT seq, at, attempt, kind, code, outcome, actor, deadline_at AS deadlineAt, session_id AS sessionId,
    tab_id AS tabId, parent_tab_id AS parentTabId, origin, label
  FROM automation_run_events`;
const ACTIVE_SQL = `r.status IN ('queued', 'running', 'waiting_for_login', 'waiting_for_approval', 'review')`;

function within<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout;
  let abort = () => {};
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
    abort = () => reject(signal!.reason as Error);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  })]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  });
}

/**
 * What every run is doing, and the owner's hand on it.
 *
 * The ledger stays the only truth about a run: triggers copy its changes here, the hooks add steps,
 * browsers and tabs. An owner's request is stored first and takes effect when the worker reaches
 * boundary(), the only place where nothing is in flight. There the worker waits with the browser
 * open, or gives the run back.
 */
export class Supervision implements RunSource {
  private readonly now: () => number;
  private readonly pauseMs: number;
  private readonly controlMs: number;
  private readonly deadlines: Deadlines;
  private readonly live = new Map<string, LiveBrowser>();
  /** Runs whose worker waits in boundary(), and how to wake it */
  private readonly holding = new Map<string, () => void>();
  private readonly views = new Set<OpenView>();
  private readonly grants = new Map<string, Grant>();
  private readonly listeners = new Set<() => void>();
  private readonly heartbeats = new Map<string, string>();
  /** What a web session holds open, and whose it is */
  private readonly streams = new Map<() => void, string | null>();
  private readonly undo: (() => void)[] = [];
  private readonly timer: NodeJS.Timeout;
  private access?: OwnerAccess;
  private origin: string | null = null;
  private app?: FastifyInstance;
  private announced: number;
  private prunedAt = 0;
  /** A hook could not store what it was told. The work goes on; the list says it may miss something. */
  private degraded = false;
  private closed = false;

  constructor(
    private readonly database: ToroDatabase,
    private readonly controls: Controls,
    private readonly jobs: JobTrackerService,
    private readonly usage: (runId: string) => unknown,
    private readonly options: SupervisionOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.pauseMs = options.pauseMs ?? PAUSE_MS;
    this.controlMs = options.controlMs ?? CONTROL_MS;
    this.deadlines = { ...DEADLINES, ...options.deadlines };
    this.recover();
    this.announced = this.cursor();
    this.undo.push(jobs.attachRuns(this), jobs.onChange(() => this.announce()));
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  // ---- Hooks of the runtime. Except boundary(), none of them can fail the work it reports. ----

  lifecycle(runId: string, session: Supervised, phase: Phase): void {
    this.quietly(() => {
      for (const other of this.live.values()) {
        // One session serves one run at a time, and a run has one browser
        if ((other.runId === runId) !== (other.session === session)) this.endSession(other, "closed");
      }
      let live = this.live.get(runId);
      if (phase === "closed") return live && this.endSession(live, "closed");
      const isNew = !live;
      live ??= this.openSession(runId, session);
      live.observe();
      if (phase === live.phase && !isNew) return;
      live.phase = phase;
      // Before the owner's own view of the sign-in page opens
      if (phase === "login") this.endViews((view) => view.live === live, VIEW_CLOSE.sensitive);
      const { id } = live;
      this.write(() => {
        this.run("UPDATE automation_browser_sessions SET phase = ? WHERE id = ?", phase, id);
        this.record(runId, { kind: "browser", code: `session_${phase}`, sessionId: id, origin: session.origin });
        this.bump(runId);
      });
    });
  }

  event(runId: string, step: string, outcome: StepOutcome, actor: Actor): void {
    this.quietly(() => {
      const code = isCode(step) ? step : "step";
      if (outcome === "attempted" && SENSITIVE_STEP.test(code)) {
        for (const [key, grant] of this.grants) if (grant.runId === runId) this.grants.delete(key);
        this.endViews((view) => view.live.runId === runId && view.mode === "watch", VIEW_CLOSE.sensitive);
      }
      this.write(() => {
        // Looking around for hours must not push out what happened
        if (outcome === "proposed" && this.count(runId) >= MAX_EVENTS) return;
        const session = this.live.get(runId)?.view();
        const tab = session?.tabs.find((item) => item.acting);
        this.record(runId, {
          kind: "step", code, outcome, actor, sessionId: session?.id, tabId: tab?.id,
          deadlineAt: outcome === "attempted" ? this.iso(deadlineOf(code, actor, this.deadlines)) : null,
        });
        if (outcome === "verified") this.progress(runId);
      });
    });
  }

  /**
   * Call it before every action. Returns at once unless the owner paused the run or wants the page.
   * Throws SupervisionStop when the worker must let go, and whatever ended the attempt meanwhile.
   */
  async boundary(ctx: Execution): Promise<void> {
    ctx.signal.throwIfAborted();
    const runId = ctx.run.id;
    const { control, step } = this.require(runId);
    if (control === "toro") return;
    ctx.guard();
    const live = this.live.get(runId);
    // Nothing to keep open: the worker is of more use elsewhere. The run counts as paused once it has let go
    if (!live || live.phase === "login") throw new SupervisionStop(PAUSED_RESULT);
    if (this.holding.has(runId)) throw new Error("This run already waits for its owner");
    const before = { step, verified: live.phase !== "open" };
    try {
      await this.hold(ctx, live, before);
    } catch (error) {
      this.settle(runId, error);
      throw error;
    } finally {
      this.holding.delete(runId);
    }
  }

  /** Grows each time the owner has had the page: what was known about it before is stale. */
  epoch(runId: string): number {
    return this.row(runId)?.epoch ?? 0;
  }

  /** Runs that need the owner and that nothing else announces. A key stays the same while its reason lasts. */
  attention(): { key: string; runId: string }[] {
    const since = this.now() - ATTENTION_MS;
    const working = this.working();
    return this.rows(`WHERE ${ACTIVE_SQL} OR r.status IN ('uncertain', 'failed') ORDER BY r.updated_at DESC LIMIT ?`, MAX_ACTIVE)
      .filter((row) => !row.preview && Date.parse(row.updatedAt) > since)
      .flatMap((row) => {
        const { state, control, need } = this.card(row, null, working);
        // Sign-in and external-action approvals have their own notices. Task waits do not.
        const elsewhere = row.handler !== TASK_HANDLER && (need?.kind === "login" || need?.kind === "approval");
        const asks = need && control.state === "toro" && !elsewhere;
        // A stop counts once tick() has written it down
        const reason = row.status === "running" ? row.alert : state === "unverified" ? state : asks ? need.kind : null;
        if (!reason) return [];
        const began = this.get<number>("SELECT MAX(seq) FROM automation_run_events WHERE run_id = ? AND kind = ?",
          row.id, row.status === "running" ? "health" : "status") ?? 0;
        return [{ key: `run:${row.id}:${reason}:${began}`, runId: row.id }];
      });
  }

  /** One run in full, or the list. Holds nothing that may not be shown to the owner. */
  snapshot(): RunList;
  snapshot(runId: string, client?: string | null): RunDetail;
  snapshot(runId?: string): RunList | RunDetail;
  snapshot(runId?: string, client: string | null = null): RunList | RunDetail {
    return runId === undefined ? this.list(client) : this.detail(this.require(runId), client);
  }

  /** `client` = who asks, so the answer says what that phone or web session may do. */
  list(client: string | null = null): RunList {
    const working = this.working();
    const cards = (where: string, limit: number) => this.rows(where, limit).map((row) => this.card(row, client, working));
    return {
      // A private handoff can keep Chromium open even after the worker has yielded its slot.
      active: cards(`WHERE ${ACTIVE_SQL} ORDER BY
        EXISTS (SELECT 1 FROM automation_browser_sessions b WHERE b.run_id = r.id AND b.closed_at IS NULL) DESC,
        (r.status = 'running') DESC, r.created_at DESC, r.rowid DESC LIMIT ?`, MAX_ACTIVE).reverse(),
      history: cards(`WHERE NOT ${ACTIVE_SQL} ORDER BY r.updated_at DESC, r.rowid DESC LIMIT ?`, MAX_HISTORY),
      cursor: this.cursor(),
      at: this.iso(),
      degraded: this.degraded,
    };
  }

  /** The same as snapshot(), for a run that may not exist. */
  find(runId: string, client: string | null = null): RunDetail | null {
    const row = this.row(runId);
    return row ? this.detail(row, client) : null;
  }

  /** Adds the owner's API, the private page and the view socket. Call it before the server listens. */
  register(app: FastifyInstance, apiKey: string, privateUrl: string): void {
    this.app = app;
    this.origin = URL.canParse(privateUrl) ? new URL(privateUrl).origin : null;
    this.access = new OwnerAccess(app, apiKey, privateUrl, (client) => {
      this.endViews((view) => view.client === client, VIEW_CLOSE.expired);
      for (const [key, grant] of this.grants) if (grant.client === client) this.grants.delete(key);
      for (const [end, owner] of [...this.streams]) if (owner === client) end();
    }, this.now);
    registerRoutes(app, this, this.access, this.streams);
    // Before the server waits for its open connections
    app.addHook("preClose", async () => this.disconnect());
  }

  /** Daemon shutdown. What the owner asked for stays stored; views and sessions of the web page end. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const undo of this.undo.splice(0)) undo();
    this.disconnect();
    for (const live of [...this.live.values()]) this.quietly(() => this.endSession(live, "closed"));
    this.listeners.clear();
  }

  private disconnect(): void {
    this.endViews(() => true, VIEW_CLOSE.stopping);
    this.grants.clear();
    for (const end of [...this.streams.keys()]) end();
  }

  // ---- What the jobs list and the live updates read ----

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  cursor(): number {
    return this.get<number>("SELECT seq FROM sqlite_sequence WHERE name = 'automation_run_events'") ?? 0;
  }

  since(cursor: number): { reset: boolean; cursor: number; changes: RunChange[] } {
    const latest = this.cursor();
    if (cursor === latest) return { reset: false, cursor, changes: [] };
    // Unknown when the database was replaced or the event was deleted
    const at = cursor === 0 ? this.iso() : this.get<string>("SELECT at FROM automation_run_events WHERE seq = ?", cursor);
    const known = cursor < latest && at !== undefined && Date.parse(at) > this.now() - RESUME_MS;
    const changes = !known ? [] : this.prepare(`
      SELECT e.run_id AS runId, MAX(e.seq) AS seq, COALESCE(s.revision, 1) AS revision FROM automation_run_events e
      LEFT JOIN automation_supervision s ON s.run_id = e.run_id
      WHERE e.seq > ? GROUP BY e.run_id ORDER BY seq LIMIT ?
    `).all(cursor, MAX_CHANGES + 1) as RunChange[];
    const reset = !known || changes.length > MAX_CHANGES;
    return { reset, cursor: latest, changes: reset ? [] : changes };
  }

  job(id: string): TrackedJob | null {
    const row = this.row(id);
    if (!row) return null;
    const view = this.card(row);
    const outcome = view.result?.outcome;
    const updatedAt = Date.parse(row.updatedAt);
    return {
      id, kind: "automation", title: view.goal,
      status: outcome === "success" ? "completed" : outcome === "cancelled" ? "cancelled" : outcome ? "failed"
        : view.state === "queued" || view.state === "retry" ? "queued" : "running",
      phase: view.stateLabel, steps: [], startedAt: Date.parse(row.createdAt), phaseStartedAt: updatedAt, updatedAt,
      ...(view.result && { finishedAt: updatedAt, summary: view.result.label }),
      // Dismissing a run that waits for a review is not the same as stopping it
      canCancel: row.status !== "review" && view.allowed.includes("cancel"),
    };
  }

  /** From the jobs list, where nobody sees a revision. The ledger still refuses what cannot be undone. */
  cancel(id: string): void {
    const row = this.require(id);
    this.control(id, "cancel", row.revision, null);
  }

  // ---- The owner's requests ----

  /** Stores one request, if the owner decided on the state the run is still in. */
  control(runId: string, action: ControlAction, revision: number, client: string | null): RunDetail {
    this.write(() => {
      const row = this.require(runId);
      if (row.revision !== revision) throw new ControlError(409, "changed");
      if (!this.card(row, client).allowed.includes(action)) throw new ControlError(409, "not_allowed");
      this.apply(row, action, client);
      // The revision check and the ledger change must also be atomic across workers.
      if (action === "cancel") this.controls.cancel(runId);
    });
    if (action === "cancel") {
      this.endViews((view) => view.live.runId === runId, VIEW_CLOSE.unavailable);
    }
    this.holding.get(runId)?.();
    this.announce();
    return this.detail(this.require(runId), client);
  }

  private apply(row: RunRow, action: ControlAction, client: string | null): void {
    const { id, control } = row;
    switch (action) {
      case "pause":
        return this.set(id, "pause_requested", "pause_requested");
      case "takeover":
        if (!client) throw new ControlError(400, "device_required");
        return this.set(id, "takeover_requested", "takeover_requested", "owner", { controller: client });
      case "resume":
        if (!isActive(row.status) || row.status === "review") {
          this.set(id, "toro", "retry_requested");
          return void this.again(id);
        }
        if (control === "pause_requested") return this.set(id, "toro", "request_withdrawn");
        if (this.holding.has(id)) return this.set(id, "returning", "returning");
        // The worker is just letting go: a moment later this is a review
        if (row.status === "running") throw new ControlError(409, "changed");
        return this.set(id, "toro", "request_withdrawn");
      case "return":
        return control === "owner" ? this.set(id, "returning", "returning", "owner", { controller: client })
          : this.set(id, "toro", "request_withdrawn");
      case "retry":
        this.set(id, "toro", "retry_requested");
        return void this.again(id);
      case "cancel":
        this.record(id, { kind: "control", code: "cancel_requested", actor: "owner" });
        return this.bump(id);
    }
  }

  private again(id: string): void {
    try {
      this.controls.retry(id);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode) throw error;
      throw new ControlError(409, "not_allowed");
    }
  }

  /** One use, one minute, one device, one browser. */
  grant(runId: string, mode: ViewMode, client: string | null, revision: number): { grant: string; expiresAt: string; origin: string } {
    if (!client) throw new ControlError(400, "device_required");
    const row = this.require(runId);
    if (row.revision !== revision) throw new ControlError(409, "changed");
    const live = this.live.get(runId);
    const view = this.card(row, client);
    if (!live || (mode === "watch" ? !view.allowed.includes("watch") : !this.mayDrive(live, client))) {
      throw new ControlError(409, view.control.state === "owner" && !view.control.mine ? "controlled_elsewhere" : "not_available");
    }
    if (mode === "watch" && this.watchFull(live, client)) {
      throw new ControlError(409, "too_many_views");
    }
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt <= this.now() || (grant.live === live && grant.client === client && grant.mode === mode)) this.grants.delete(key);
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + GRANT_MS;
    this.grants.set(digest(token).toString("base64url"), { runId, revision, mode, client, live, expiresAt });
    return { grant: token, expiresAt: new Date(expiresAt).toISOString(), origin: live.session.origin };
  }

  private watchFull(live: LiveBrowser, client: string): boolean {
    return [...this.views].filter((item) =>
      item.live === live && item.mode === "watch" && item.client !== client).length >= MAX_WATCHERS;
  }

  /** Uses the grant up. Null for a wrong, used, expired or foreign one, or when the page has moved on. */
  redeem(token: string, runId: string, client: string | null): Grant | null {
    const key = digest(token).toString("base64url");
    const grant = this.grants.get(key);
    if (!grant || grant.runId !== runId || grant.client !== client) return null;
    this.grants.delete(key);
    if (grant.mode === "watch" && this.watchFull(grant.live, client)) return null;
    return grant.expiresAt > this.now() && this.row(runId)?.revision === grant.revision && this.isAllowed(grant)
      ? grant : null;
  }

  attach(grant: Grant, socket: WebSocket): void {
    const { mode, client, live } = grant;
    // Reopening this page must leave the same device's other tasks alone.
    this.endViews((view) => view.live === live && view.client === client && view.mode === mode, VIEW_CLOSE.superseded);
    const session = mode === "control" ? live.session : {
      view: async (send: (jpeg: Buffer) => void) =>
        watchPage(() => live.onOrigin() ? live.page : undefined, send, () => viewer.close(...VIEW_CLOSE.sensitive)),
    };
    const viewer: Viewer = new Viewer(
      socket, session as BrowserSession, () => mode === "control" && this.mayDrive(live, client),
      () => void this.views.delete(view), () => this.isAllowed(grant) ? null : VIEW_CLOSE.unavailable,
    );
    const view: OpenView = { viewer, mode, client, live, until: this.now() + (mode === "watch" ? WATCH_MS : this.controlMs) };
    this.views.add(view);
    if (mode === "watch") this.quietly(() => this.record(live.runId, { kind: "control", code: "watch_opened", actor: "owner" }));
  }

  /** Asked for every input: a tap that arrives late must not reach a page that is no longer his. */
  private mayDrive(live: LiveBrowser, client: string): boolean {
    const row = this.row(live.runId);
    return !!row && this.live.get(live.runId) === live && live.onOrigin() && live.phase !== "login" && row.status === "running" &&
      row.control === "owner" && row.controller === client && row.controlUntil !== null &&
      Date.parse(row.controlUntil) > this.now();
  }

  private isAllowed({ mode, live, client }: { mode: ViewMode; live: LiveBrowser; client: string }): boolean {
    if (mode === "control") return this.mayDrive(live, client);
    const row = this.row(live.runId);
    // Every frame checks current ownership. Avoid loading and formatting the full event
    // history, task budget and jobs list on each frame.
    return !!row && this.live.get(live.runId) === live && !!live.page && this.shareable(row, live);
  }

  // ---- The worker's side of a pause ----

  private async hold(ctx: Execution, live: LiveBrowser, before: { step: string; verified: boolean }): Promise<void> {
    const runId = ctx.run.id;
    for (;;) {
      ctx.signal.throwIfAborted();
      ctx.guard();
      if (this.live.get(runId) !== live) throw new SupervisionStop("resume_page_lost");
      // Armed before the state is read, so a request in between is not missed
      const woken = new Promise<void>((resolve) => this.holding.set(runId, resolve));
      const { control, controlUntil } = this.require(runId);
      const until = controlUntil ? Date.parse(controlUntil) : 0;
      if (control === "toro") return;
      if (control === "pause_requested") this.set(runId, "paused", "paused", "worker", { until: this.iso(this.pauseMs) });
      else if (control === "takeover_requested") {
        // Nobody else looks on while he types
        this.endViews((view) => view.live === live, VIEW_CLOSE.unavailable);
        const request = this.require(runId);
        try {
          await live.session.control?.("owner");
        } catch (error) {
          // A refused handoff must stop for review before the next browser action.
          if (error instanceof BrowserError && error.code === "login_required") throw new SupervisionStop("resume_login_required");
          if (error instanceof BrowserError && error.code === "account_mismatch") throw new SupervisionStop("resume_wrong_account");
          throw new SupervisionStop("resume_page_lost");
        }
        // A withdrawal (or a new claim) can race an asynchronous handoff. Fence input before continuing.
        if (!this.takeOver(runId, request.revision)) await this.takeBack(live);
      } else if (control === "returning") {
        await this.takeBack(live);
        await this.revalidate(ctx, live, before);
        this.set(runId, "toro", "resumed", "worker");
        return;
      } else if (until <= this.now()) throw new SupervisionStop(PAUSED_RESULT);
      else await this.nap(woken, Math.min(TICK_MS, until - this.now()), ctx.signal);
    }
  }

  /** Only if he still wants it: the request may have been withdrawn while the views closed. */
  private takeOver(runId: string, revision: number): boolean {
    const won = this.write(() => {
      const row = this.require(runId);
      if (row.status !== "running" || row.control !== "takeover_requested" || row.revision !== revision) return false;
      this.run("UPDATE automation_supervision SET epoch = epoch + 1 WHERE run_id = ?", runId);
      this.set(runId, "owner", "owner", "worker", { controller: row.controller, until: this.iso(this.controlMs) });
      return true;
    });
    this.announce();
    return won;
  }

  private async nap(woken: Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
    await within(woken, ms, signal).catch(() => {});
  }

  /** The owner may have gone anywhere. Any doubt ends the attempt instead of the next click. */
  private async revalidate(ctx: Execution, live: LiveBrowser, before: { step: string; verified: boolean }): Promise<void> {
    if (this.require(ctx.run.id).step !== before.step) throw new SupervisionStop("resume_step_changed");
    if (!live.onOrigin()) throw new SupervisionStop(live.page ? "resume_wrong_origin" : "resume_page_lost");
    // A session that cannot tell was only paused, never handed over
    const signIn = live.session.check
      ? await within(live.session.check(), CHECK_MS, ctx.signal).catch(() => null) : "signed_in";
    ctx.signal.throwIfAborted();
    ctx.guard();
    if (signIn === null || this.live.get(ctx.run.id) !== live) throw new SupervisionStop("resume_page_lost");
    if (!live.onOrigin()) throw new SupervisionStop(live.page ? "resume_wrong_origin" : "resume_page_lost");
    if (this.require(ctx.run.id).step !== before.step) throw new SupervisionStop("resume_step_changed");
    if (signIn === "mismatch") throw new SupervisionStop("resume_wrong_account");
    // Before the first sign-in the worker still has to look for itself
    if (signIn === "login" && before.verified) throw new SupervisionStop("resume_login_required");
  }

  /** The wait ended without a resume. Nobody keeps a hand on the page, and a pause stays a pause. */
  private settle(runId: string, error: unknown): void {
    this.endViews((view) => view.live.runId === runId, VIEW_CLOSE.expired);
    this.quietly(() => {
      const row = this.row(runId);
      if (!row || row.control === "toro") return;
      const refused = error instanceof SupervisionStop && error.code !== PAUSED_RESULT;
      this.set(runId, refused ? "toro" : "paused", refused ? "resume_refused" : "hold_expired", "worker");
    });
  }

  // ---- Browser sessions ----

  private openSession(runId: string, session: Supervised): LiveBrowser {
    const attempt = this.require(runId).attempts;
    const live = new LiveBrowser(runId, attempt, session, this.iso(), this.options.pageLabel ?? pageLabel, () => this.iso(),
      ({ code, tab, progress }) => this.quietly(() => this.write(() => {
        if (code === "page_changed" && this.count(runId) >= MAX_EVENTS) return;
        this.record(runId, {
          kind: "browser", code, sessionId: live.id, tabId: tab.id, parentTabId: tab.parentId, origin: tab.origin, label: tab.label,
        });
        if (progress && live.page && live.view().tabs.some((item) => item.id === tab.id && item.acting)) this.progress(runId);
      })),
      () => this.quietly(() => this.endSession(live, "disconnected")));
    this.run(`INSERT INTO automation_browser_sessions (id, context_id, run_id, attempt, origin, phase, opened_at)
      VALUES (?, ?, ?, ?, ?, 'open', ?)`, live.id, live.contextId, runId, attempt, session.origin, live.openedAt);
    this.live.set(runId, live);
    return live;
  }

  private endSession(live: LiveBrowser, reason: "closed" | "disconnected"): void {
    if (this.live.get(live.runId) !== live) return;
    this.live.delete(live.runId);
    live.end();
    for (const [key, grant] of this.grants) if (grant.live === live) this.grants.delete(key);
    this.endViews((view) => view.live === live, VIEW_CLOSE.browser);
    this.write(() => {
      this.run("UPDATE automation_browser_sessions SET closed_at = ?, end_reason = ? WHERE id = ? AND closed_at IS NULL",
        this.iso(), reason, live.id);
      this.record(live.runId, { kind: "browser", code: `session_${reason}`, sessionId: live.id, origin: live.session.origin });
      this.bump(live.runId);
    });
    this.holding.get(live.runId)?.();
  }

  /** At once for the owner's input. The promises say when the page is done with the last one. */
  private endViews(which: (view: OpenView) => boolean, [code, reason]: CloseReason): Promise<void>[] {
    return [...this.views].filter(which).map((view) => {
      this.views.delete(view);
      view.viewer.close(code, reason);
      return view.viewer.halt();
    });
  }

  /** The owner's hands off the page first, then Toro's back on it. */
  private async takeBack(live: LiveBrowser): Promise<void> {
    // Resolves once the page has taken the last input it was given
    const halted = this.endViews((view) => view.live === live, VIEW_CLOSE.done);
    await within(Promise.all(halted).then(() => live.session.control?.("toro")), DRAIN_MS).catch(() => {
      throw new SupervisionStop("resume_page_lost");
    });
  }

  // ---- Upkeep ----

  /** After a crash: no browser survived, and nobody has a hand on a page. */
  private recover(): void {
    this.write(() => {
      const orphans = this.prepare("SELECT id, run_id AS runId, origin FROM automation_browser_sessions WHERE closed_at IS NULL")
        .all() as { id: string; runId: string; origin: string }[];
      for (const { id, runId, origin } of orphans) {
        this.run("UPDATE automation_browser_sessions SET closed_at = ?, end_reason = 'orphaned' WHERE id = ?", this.iso(), id);
        this.record(runId, { kind: "browser", code: "session_orphaned", sessionId: id, origin });
      }
      const held = this.prepare(`SELECT run_id FROM automation_supervision
        WHERE control IN ('takeover_requested', 'owner', 'returning')`).pluck().all() as string[];
      // He may have changed something on the page, so only he can say when to go on
      for (const runId of held) this.set(runId, "paused", "controller_lost", "worker");
      this.prune();
    });
  }

  private prune(): void {
    this.prunedAt = this.now();
    const old = `run_id IN (SELECT id FROM automation_runs r WHERE NOT ${ACTIVE_SQL} AND r.updated_at < ?)`;
    this.run(`DELETE FROM automation_run_events WHERE ${old}`, this.iso(-RETENTION_MS));
    this.run(`DELETE FROM automation_browser_sessions WHERE ${old}`, this.iso(-RETENTION_MS));
  }

  /** Runs by itself every second. */
  tick(): void {
    if (this.closed) return;
    this.quietly(() => {
      for (const view of [...this.views]) {
        if (view.until <= this.now()) this.endViews((item) => item === view, VIEW_CLOSE.expired);
        else if (!this.isAllowed(view)) this.endViews((item) => item === view, VIEW_CLOSE.unavailable);
        else view.viewer.beat();
      }
      const working = this.working();
      for (const id of this.heartbeats.keys()) if (!working.has(id)) this.heartbeats.delete(id);
      for (const id of working) this.heartbeats.set(id, this.iso());
      for (const row of this.rows("WHERE r.status = 'running' LIMIT ?", MAX_ACTIVE)) this.watch(row, working);
      if (this.now() - this.prunedAt > 24 * 60 * 60_000) this.write(() => this.prune());
    });
    this.announce();
  }

  /** Writes down once that a run stopped moving, and once that it moves again. */
  private watch(row: RunRow, working: ReadonlySet<string>): void {
    const view = this.card(row, null, working);
    const alert = view.health.worker === "lost" ? "worker_lost" : view.state === "stalled" ? "stalled" : null;
    if (alert === row.alert) return;
    this.write(() => {
      this.ensure(row.id);
      const { changes } = this.run("UPDATE automation_supervision SET alert = ? WHERE run_id = ? AND alert IS ?", alert, row.id, row.alert);
      if (changes) this.record(row.id, { kind: "health", code: alert ?? "recovered" });
    });
  }

  private announce(): void {
    if (this.closed) return;
    this.quietly(() => {
      const latest = this.cursor();
      if (latest === this.announced) return;
      this.announced = latest;
      for (const listener of this.listeners) {
        try {
          listener();
        } catch {
          // A broken reader must not stop the others
        }
      }
    }, false);
  }

  // ---- Reading ----

  private detail(row: RunRow, client: string | null): RunDetail {
    const runId = row.id;
    let budget: RunDetail["budget"];
    try {
      budget = budgetView(this.usage(runId));
    } catch {
      budget = "unknown";
    }
    const current = this.live.get(runId)?.view();
    const past = this.prepare(`SELECT id, context_id AS contextId, attempt, phase, origin, opened_at AS openedAt,
      closed_at AS closedAt, end_reason AS endReason FROM automation_browser_sessions
      WHERE run_id = ? AND closed_at IS NOT NULL ORDER BY opened_at DESC LIMIT 10`).all(runId) as Omit<SessionView, "tabs">[];
    const sessions = [...past.reverse().map((session) => ({ ...session, tabs: [] })), ...(current ? [current] : [])];
    return detail(row, this.events(row), this.around(row, client), sessions, budget);
  }

  private card(row: RunRow, client: string | null = null, working?: ReadonlySet<string>): RunCard {
    return card(row, this.events(row, true), this.around(row, client, working));
  }

  private shareable(row: RunRow, live: LiveBrowser | undefined): live is LiveBrowser {
    // The request owner can still have a private screen after its worker has parked.
    const privateWait = row.status === "waiting_for_login" ||
      (row.status === "waiting_for_approval" && (row.result === "needs_payment" || row.result === "needs_takeover"));
    return !!live && isActive(row.status) && row.status !== "review" && !privateWait &&
      (row.control === "toro" || row.control === "pause_requested" || row.control === "paused") &&
      (live.phase === "verified" || live.phase === "working") &&
      live.onOrigin() && !this.isPrivate(row.id);
  }

  private around(row: RunRow, client: string | null, working: ReadonlySet<string> = this.working()): Surroundings {
    const live = this.live.get(row.id);
    const ready = this.shareable(row, live);
    const waitsForBrowser = row.status === "waiting_for_login" || row.status === "waiting_for_approval";
    return {
      now: this.now(),
      deadlines: this.deadlines,
      working: working.has(row.id),
      heartbeatAt: this.heartbeats.get(row.id) ?? null,
      session: live?.view() ?? null,
      reachable: ready && !!live.session.check,
      watchable: ready && !!live.page,
      browserLost: !live && isActive(row.status) && this.get<string>(`SELECT end_reason FROM automation_browser_sessions WHERE run_id = ?
        ORDER BY opened_at DESC, rowid DESC LIMIT 1`, row.id)?.match(/disconnected|orphaned/) != null,
      browserWait: waitsForBrowser && [...this.live.keys()].some(id => id !== row.id && this.account(id) === this.account(row.id))
        ? "profile_lock" : "browser_slot",
      otherRunning: row.status === "queued" &&
        this.get("SELECT 1 FROM automation_runs WHERE status = 'running' AND id <> ? LIMIT 1", row.id) !== undefined,
      client,
      link: this.origin && `${this.origin}/attivita#${encodeURIComponent(row.id)}`,
      request: row.handler === TASK_HANDLER && this.app?.hasRoute({ method: "GET", url: REQUEST_PATH })
        ? `${this.origin}${REQUEST_PATH}#${encodeURIComponent(row.id)}` : null,
      usesBrowser: row.handler === "workflow"
        ? Boolean(this.siteAccount(row.id))
        : (this.options.usesBrowser ?? ((handler) => handler !== "heartbeat"))(row.handler),
    };
  }

  /** The step in progress is one that nobody may look at. */
  private isPrivate(runId: string): boolean {
    const last = this.prepare(`SELECT code, outcome FROM automation_run_events WHERE run_id = ? AND kind = 'step'
      ORDER BY seq DESC LIMIT 1`).get(runId) as { code: string; outcome: string } | undefined;
    return !!last && last.outcome !== "verified" && last.outcome !== "blocked" && SENSITIVE_STEP.test(last.code);
  }

  /** Site and account, only to compare them. */
  private account(runId: string): string {
    const ref = this.siteAccount(runId);
    return ref ? JSON.stringify([ref.siteId, ref.account]) : runId;
  }

  private siteAccount(runId: string) {
    const json = this.get<string>(`SELECT v.parameters_json FROM automation_runs r JOIN automation_revisions v
      ON v.automation_id = r.automation_id AND v.revision = r.revision WHERE r.id = ?`, runId);
    return json && siteAccountOf(JSON.parse(json));
  }

  private working(): Set<string> {
    return new Set(this.jobs.listActive().filter((job) => job.kind === "automation").map((job) => job.id));
  }

  private events(row: RunRow, summary = false): EventRow[] {
    // These cards only display a checkpoint and the stream cursor. The latest
    // event can be a status change or a browser event after that checkpoint.
    const simple = row.status === "succeeded" || row.status === "queued" ||
      row.status === "waiting_for_login" || row.status === "waiting_for_approval";
    if (summary && simple && row.control === "toro") {
      return this.prepare(`${EVENT_SQL} WHERE seq IN (
        (SELECT MAX(seq) FROM automation_run_events WHERE run_id = @id),
        (SELECT MAX(seq) FROM automation_run_events WHERE @step <> '' AND run_id = @id
          AND attempt = @attempt AND kind = 'step' AND code = @step)
      ) ORDER BY seq`).all({ id: row.id, step: row.step, attempt: row.attempts }) as EventRow[];
    }

    const recent = (this.prepare(`${EVENT_SQL} WHERE run_id = ? ORDER BY seq DESC LIMIT ?`)
      .all(row.id, MAX_EVENTS) as EventRow[]).reverse();
    if (recent.length < MAX_EVENTS || row.status === "running") return recent;

    // The timeline is bounded, but a long run must not lose evidence of an
    // unconfirmed effect and become retryable. The last decisive outcome per
    // code suffices for openEffect. Keep the last verification for partial
    // success, even if a later attempt of that step failed.
    const older = this.prepare(`${EVENT_SQL} WHERE seq IN (
      SELECT MAX(seq) FROM automation_run_events WHERE run_id = @id AND seq < @before
        AND outcome IN ('attempted', 'blocked', 'verified') GROUP BY code
      UNION ALL
      SELECT MAX(seq) FROM automation_run_events WHERE run_id = @id AND seq < @before AND outcome = 'verified'
      UNION ALL
      SELECT MAX(seq) FROM automation_run_events WHERE run_id = @id AND seq < @before
        AND attempt = @attempt AND kind = 'step' AND code = @step
    ) ORDER BY seq`).all({ id: row.id, before: recent[0].seq, step: row.step, attempt: row.attempts }) as EventRow[];
    return older.concat(recent);
  }

  private rows(where: string, limit: number): RunRow[] {
    return (this.prepare(`${ROW_SQL} ${where}`).all(limit) as RunRow[]).map((row) => this.named(row));
  }

  private row(runId: string): RunRow | undefined {
    const row = this.prepare(`${ROW_SQL} WHERE r.id = ?`).get(runId) as RunRow | undefined;
    return row && this.named(row);
  }

  private named(row: RunRow): RunRow {
    return { ...row, goal: this.options.goal?.(row.id, row.handler) ?? row.goal };
  }

  private require(runId: string): RunRow {
    const row = this.row(runId);
    if (!row) throw new ControlError(404, "not_found");
    return row;
  }

  // ---- Writing ----

  private set(
    runId: string, control: ControlState, code: string, actor: Actor = "owner",
    { controller = null, until = null }: { controller?: string | null; until?: string | null } = {},
  ): void {
    this.write(() => {
      this.ensure(runId);
      this.run(`UPDATE automation_supervision SET control = ?, controller = ?, control_until = ?, revision = revision + 1
        WHERE run_id = ?`, control, controller, until, runId);
      this.record(runId, { kind: "control", code, actor });
    });
    // Inside a caller's transaction the readers are told once it is over
    if (!this.database.sqlite.inTransaction) this.announce();
  }

  private record(runId: string, event: {
    kind: EventRow["kind"]; code: string; outcome?: StepOutcome; actor?: Actor; deadlineAt?: string | null;
    sessionId?: string; tabId?: string; parentTabId?: string | null; origin?: string | null; label?: string | null;
  }): void {
    this.run(`INSERT INTO automation_run_events (run_id, at, attempt, kind, code, outcome, actor, deadline_at,
        session_id, tab_id, parent_tab_id, origin, label)
      SELECT id, ?, attempts, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM automation_runs WHERE id = ?`,
      this.iso(), event.kind, event.code, event.outcome ?? null, event.actor ?? "worker", event.deadlineAt ?? null,
      event.sessionId ?? null, event.tabId ?? null, event.parentTabId ?? null, event.origin ?? null, event.label ?? null, runId);
  }

  private bump(runId: string): void {
    this.ensure(runId);
    this.run("UPDATE automation_supervision SET revision = revision + 1 WHERE run_id = ?", runId);
  }

  private progress(runId: string): void {
    this.ensure(runId);
    this.run("UPDATE automation_supervision SET progress_at = ? WHERE run_id = ?", this.iso(), runId);
  }

  /** Runs older than these tables have no row yet. */
  private ensure(runId: string): void {
    this.run(`INSERT INTO automation_supervision (run_id, progress_at) SELECT id, updated_at FROM automation_runs
      WHERE id = ? AND NOT EXISTS (SELECT 1 FROM automation_supervision WHERE run_id = automation_runs.id)`, runId);
  }

  private count(runId: string): number {
    return this.get<number>("SELECT COUNT(*) FROM automation_run_events WHERE run_id = ?", runId) ?? 0;
  }

  /** Reporting must never break the work it reports. */
  private quietly(work: () => unknown, tell = true): void {
    try {
      work();
    } catch {
      this.degraded = true;
    }
    if (tell && !this.closed) this.announce();
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }

  private prepare(sql: string) {
    return this.database.sqlite.prepare(sql);
  }

  private run(sql: string, ...values: unknown[]) {
    return this.prepare(sql).run(...values);
  }

  /** The first column of the first row. */
  private get<T>(sql: string, ...values: unknown[]): T | undefined {
    return this.prepare(sql).pluck().get(...values) as T | undefined;
  }

  private write<T>(work: () => T): T {
    return this.database.sqlite.transaction(work).immediate();
  }
}
