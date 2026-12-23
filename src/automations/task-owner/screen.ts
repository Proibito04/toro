import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import type { DashboardSession, DashboardSessions } from "../../api/dashboard-session.js";
import type { BrowserSession } from "../contracts.js";
import { digest, type PrivateOrigin } from "../login/access.js";
import { VIEWER_CLOSE } from "../login/index.js";
import { refuseUpgrade, routeUpgrade } from "../login/upgrade.js";
import { MAX_INPUT_BYTES, Viewer, type CloseReason } from "../login/viewer.js";
import type { BrowserTasks } from "../tasks/index.js";
import { TaskError, type PendingKind, type TaskBrowser, type TaskView } from "../tasks/types.js";

/** The executor continues to own the merchant origin. A payment challenge can have a different approved origin. */
export function ownerOrigin(browser: TaskBrowser): string | null {
  const active = browser.ownerOrigin;
  return active === undefined ? browser.origin : active;
}

export const SCREEN_PATH = "/api/browser-tasks/screen";

const GRANT_MS = 60_000;
const FIRST_MESSAGE_MS = 5_000;
const TICK_MS = 1_000;
const DRAIN_LIMIT_MS = 4_000;
/** The owner acts in the page only for these. Everything else is decided from the reviewed data. */
const HANDOFF: ReadonlySet<PendingKind> = new Set<PendingKind>(["login", "payment", "takeover"]);

/** One deliberate tap on "Apri pagina": this task, as the owner saw it, in this very browser. */
interface Opening {
  session?: DashboardSession;
  runId: string;
  revision: number;
  origin: string;
  browser: TaskBrowser;
}

const claimMessage = z.object({ runId: z.string().max(200), grant: z.string().max(64) }).strict();
const readClaim = (raw: string) => {
  try {
    return claimMessage.parse(JSON.parse(raw));
  } catch {
    return null;
  }
};

/**
 * Lets the owner act in a task's page from a private web page. The engine decides when that is
 * possible and holds the browser; this only shows it and passes input on.
 *
 * A web page cannot send the key with a WebSocket. It asks for a grant with the key first, and the
 * socket's first message uses that grant up. One page is open at a time, on one device.
 */
export class TaskScreens {
  private grant: (Opening & { hash: Buffer; expiresAt: number }) | null = null;
  private current: { opening: Opening; viewer: Viewer } | null = null;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly tasks: Pick<BrowserTasks, "inspect" | "handoff">,
    private readonly sessions: DashboardSessions,
  ) {
    sessions.onEnd(id => {
      if (this.grant?.session?.id === id) this.grant = null;
      if (this.current?.opening.session?.id === id) this.current.viewer.close(...VIEWER_CLOSE.accessEnded);
    });
  }

  /** The browser the owner may open for this task now. */
  available(view: TaskView): TaskBrowser | null {
    return view.pending && HANDOFF.has(view.pending.kind) ? this.tasks.handoff(view.runId) : null;
  }

  /** Ends whatever was open, also on another device, and allows one new view of the address the owner reviewed. */
  async open(runId: string, revision: number, origin: string, session?: DashboardSession): Promise<{ grant: string; expiresAt: string }> {
    const browser = this.require(runId, revision, origin);
    await this.release(VIEWER_CLOSE.superseded);
    // The task may have moved on while the previous view finished
    if (this.require(runId, revision, origin) !== browser || (session && !session.live())) throw closed();
    const grant = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + GRANT_MS;
    this.grant = { runId, revision, origin, browser, session, hash: digest(grant), expiresAt };
    return { grant, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Resolves once no input of the owner can reach the page. Without a run it ends any view. */
  async release(reason: CloseReason, runId?: string): Promise<void> {
    if (runId === undefined || this.grant?.runId === runId) this.grant = null;
    const { current } = this;
    if (!current || (runId !== undefined && current.opening.runId !== runId)) return;
    current.viewer.close(...reason);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TaskError(409, "La pagina sta ancora rispondendo. Riprova tra qualche secondo.")), DRAIN_LIMIT_MS);
    });
    await Promise.race([current.viewer.halt(), late]).finally(() => clearTimeout(timer));
  }

  /** Adds the socket. Call it before the server listens. */
  register(app: FastifyInstance, place: PrivateOrigin): void {
    // Not inline: the type definitions do not know closeTimeout yet
    const options = {
      noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_INPUT_BYTES, closeTimeout: 2_000,
    };
    const sockets = new WebSocketServer(options);
    routeUpgrade(app, SCREEN_PATH, {
      active: () => true,
      connect: (req, socket, head) => this.connect(place, sockets, req, socket, head),
    });
    // Before the server waits for its open sockets
    app.addHook("preClose", async () => {
      await this.release(VIEWER_CLOSE.stopping).catch(() => undefined);
      clearInterval(this.timer);
    });
  }

  private require(runId: string, revision: number, origin: string): TaskBrowser {
    const view = this.tasks.inspect(runId);
    if (view.revision !== revision) throw stale();
    const browser = this.available(view);
    if (!browser) throw closed();
    if (ownerOrigin(browser) !== origin) throw new TaskError(409, "L'indirizzo del sito è cambiato. Ricontrollalo prima di aprire la pagina.");
    return browser;
  }

  private connect(place: PrivateOrigin, sockets: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    try {
      const refusal = place.outsider(req, true);
      if (refusal) return refuseUpgrade(socket, refusal.status);
      if (req.url?.includes("?")) return refuseUpgrade(socket, 400);
      // Nobody with the key asked for a view
      if (!this.grant || this.grant.expiresAt <= Date.now()) return refuseUpgrade(socket, 410);
      const session = this.sessions.find(req);
      if (this.grant.session && this.grant.session !== session) return refuseUpgrade(socket, 401);
      sockets.handleUpgrade(req, socket, head, (client) => this.greet(client, session));
    } catch {
      refuseUpgrade(socket, 500);
    }
  }

  /** Nothing is shown and nothing is accepted before the first message proves the grant. */
  private greet(client: WebSocket, session?: DashboardSession): void {
    const silence = setTimeout(() => client.terminate(), FIRST_MESSAGE_MS);
    client.on("error", () => undefined);
    client.once("close", () => clearTimeout(silence));
    client.once("message", (data, isBinary) => {
      clearTimeout(silence);
      const opening = isBinary ? null : this.redeem(data.toString(), session);
      // The same answer for a wrong, used, expired or foreign grant
      if (opening) this.attach(opening, client);
      else client.close(...VIEWER_CLOSE.expired);
    });
  }

  /** Uses the grant up. */
  private redeem(raw: string, session?: DashboardSession): Opening | null {
    const claim = readClaim(raw);
    const { grant } = this;
    if (!claim || !grant || grant.expiresAt <= Date.now() || claim.runId !== grant.runId) return null;
    if (grant.session && grant.session !== session) return null;
    if (!timingSafeEqual(digest(claim.grant), grant.hash)) return null;
    this.grant = null;
    return this.refusal(grant) ? null : grant;
  }

  private attach(opening: Opening, client: WebSocket): void {
    const viewer: Viewer = new Viewer(
      // The viewer only looks and types. A task's browser has no bill to download
      client, opening.browser satisfies Pick<BrowserSession, "view" | "input"> as unknown as BrowserSession,
      () => this.refusal(opening) === null,
      () => {
        if (this.current?.viewer === viewer) this.current = null;
      },
      () => this.refusal(opening),
    );
    this.current = { opening, viewer };
    this.timer ??= setInterval(() => this.watch(), TICK_MS).unref();
  }

  /** A still page sends no frames, so a task that moved on is noticed here. */
  private watch(): void {
    const { current } = this;
    if (!current) return;
    current.viewer.beat();
    const reason = this.refusal(current.opening);
    if (reason) current.viewer.close(...reason);
  }

  /** Asked for every frame and input: why this view may not go on. */
  private refusal({ runId, revision, origin, browser, session }: Opening): CloseReason | null {
    if (session && !session.live()) return VIEWER_CLOSE.accessEnded;
    try {
      const view = this.tasks.inspect(runId);
      if (view.revision !== revision || this.available(view) !== browser) return VIEWER_CLOSE.notWaiting;
    } catch {
      return VIEWER_CLOSE.notWaiting;
    }
    return ownerOrigin(browser) === origin ? null : VIEWER_CLOSE.originChanged;
  }
}

export const stale = () => new TaskError(409, "La richiesta è cambiata. Ricontrolla i dati aggiornati.");
const closed = () => new TaskError(409, "La pagina non è più disponibile. Controlla lo stato della richiesta.");
