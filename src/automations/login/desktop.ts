import { dashboardSessions } from "../../api/dashboard-session.js";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { PrivateOrigin } from "./access.js";
import { LoginError, type LoginBroker, type WebAccess } from "./index.js";
import { refuseUpgrade, routeUpgrade } from "./upgrade.js";
import { MAX_INPUT_BYTES } from "./viewer.js";

export const DESKTOP_PATH = "/accessi";
const API = `${DESKTOP_PATH}/api`;
const VIEWER_PATH = `${DESKTOP_PATH}/viewer`;
const FIRST_MESSAGE_MS = 5_000;

interface Session extends WebAccess {
  shown: Set<string>;
}

const openBody = z.object({ origin: z.string().url().max(300), opening: z.string().max(64).optional() }).strict();
const cancelBody = z.object({ confirmed: z.boolean().optional() }).strict();
const claimMessage = z.object({ runId: z.string().max(200), opening: z.string().max(64), grant: z.string().max(64) }).strict();

const readClaim = (raw: string) => {
  try {
    return claimMessage.parse(JSON.parse(raw));
  } catch {
    return null;
  }
};

export interface DesktopAccess {
  /** Disconnects every PC at once. Requests, browsers and phones are left alone. */
  revokeAll(): void;
}

/** The sign-in broker uses the same dashboard session as supervision and task management. */
export function registerDesktop(
  app: FastifyInstance, apiKey: string, broker: LoginBroker, privateUrl: string, enabled: () => boolean
): DesktopAccess {
  const dashboard = dashboardSessions(app, apiKey, privateUrl);
  const place = new PrivateOrigin(privateUrl);
  const sessions = new Map<string, Session>();
  /** Sockets that have not shown their grant yet */
  const silent = new Map<WebSocket, Session>();
  const available = () => place.host !== null && enabled();

  const end = (key: string, session: Session) => {
    sessions.delete(key);
    for (const [socket, owner] of silent) if (owner === session) socket.terminate();
    broker.endWeb(session.id);
  };
  const revokeAll = () => {
    for (const [key, session] of [...sessions]) end(key, session);
  };
  dashboard.onEnd(id => {
    const session = sessions.get(id);
    if (session) end(id, session);
  });
  const find = (req: IncomingMessage): Session | undefined => {
    const owner = dashboard.find(req);
    if (!owner || !available()) return;
    let session = sessions.get(owner.id);
    if (!session) {
      session = {
        id: owner.id, deviceId: owner.deviceId, shown: new Set(),
        live: () => sessions.get(owner.id) === session && owner.live() && available(),
      };
      sessions.set(owner.id, session);
    }
    return session;
  };
  const requireSession = (req: FastifyRequest) => {
    const session = find(req.raw);
    if (!session) throw new LoginError(401, "session_required");
    return session;
  };

  const onRequest = async (req: FastifyRequest, reply: FastifyReply) => {
    // The API opens itself to every web page; this part does not
    for (const name of ["origin", "methods", "headers"]) reply.removeHeader(`Access-Control-Allow-${name}`);
    reply.removeHeader("Access-Control-Expose-Headers");
    reply.headers({
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' wss://${place.host}; `
        + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Permissions-Policy": "camera=(), clipboard-read=(), clipboard-write=(), display-capture=(), geolocation=(), microphone=()",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "X-Robots-Tag": "noindex",
    });
    if (!available()) {
      revokeAll();
      return reply.code(404).send({ error: "not_found" });
    }
    const changes = req.method !== "GET";
    const refusal = place.outsider(req.raw, changes);
    if (refusal) return reply.code(refusal.status).send({ error: refusal.error });
    if (req.url.includes("?")) return reply.code(400).send({ error: "query_refused" });
    if (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")
      return reply.code(403).send({ error: "origin_refused" });
    if (changes && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? ""))
      return reply.code(415).send({ error: "json_required" });
    if (changes && req.headers["x-toro-dashboard"] !== "1") return reply.code(403).send({ error: "csrf_refused" });
    if (!find(req.raw)) return reply.code(401).send({ error: "session_required" });
  };
  const options = {
    bodyLimit: 1024,
    onRequest,
    // Own codes only: a browser error can quote the page
    errorHandler: (error: unknown, _req: FastifyRequest, reply: FastifyReply) => {
      if (error instanceof LoginError) {
        return void reply.code(error.statusCode).send({ error: error.message, ...(error.origin && { origin: error.origin }) });
      }
      const status = error instanceof z.ZodError ? 400 : (error as { statusCode?: number } | null)?.statusCode ?? 500;
      void reply.code(status).send({ error: status < 500 ? "invalid_request" : "login_unavailable" });
    },
  };

  /** Reading never opens a browser, takes the page or extends a limit. */
  app.get(`${API}/requests`, options, async (req) => {
    const session = requireSession(req);
    const items = broker.list();
    for (const { runId } of items) session.shown.add(runId);
    return { items };
  });
  app.get<{ Params: { runId: string } }>(`${API}/requests/:runId`, options, async (req) => {
    const session = requireSession(req);
    if (!session.shown.has(req.params.runId)) throw new LoginError(404, "not_found");
    // The run's ID is the reference to its result: the document stays on the server
    return { reference: req.params.runId, ...broker.progress(req.params.runId) };
  });
  app.post<{ Params: { runId: string } }>(`${API}/requests/:runId/open`, options, async (req) => {
    const session = requireSession(req);
    const { origin, opening } = openBody.parse(req.body);
    if (!session.shown.has(req.params.runId)) throw new LoginError(404, "not_found");
    return broker.openWeb(session, req.params.runId, origin, opening);
  });
  app.post<{ Params: { runId: string } }>(`${API}/requests/:runId/cancel`, options, async (req) => {
    const session = requireSession(req);
    const { confirmed } = cancelBody.parse(req.body);
    if (!session.shown.has(req.params.runId)) throw new LoginError(404, "not_found");
    if (!confirmed) throw new LoginError(409, "confirmation_required");
    return broker.cancel(req.params.runId);
  });

  // Not inline: the type definitions do not know closeTimeout yet
  const socketOptions = {
    noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_INPUT_BYTES, closeTimeout: 2_000,
  };
  const sockets = new WebSocketServer(socketOptions);
  routeUpgrade(app, VIEWER_PATH, {
    active: available,
    connect: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on("error", () => socket.destroy());
      try {
        const refusal = place.outsider(req, true);
        if (refusal) return refuseUpgrade(socket, refusal.status);
        if (req.url?.includes("?")) return refuseUpgrade(socket, 400);
        const session = find(req);
        if (!session) return refuseUpgrade(socket, 401);
        sockets.handleUpgrade(req, socket, head, (client) => admit(client, session));
      } catch {
        refuseUpgrade(socket, 500);
      }
    },
  });

  /** The grant comes in the first message, because a browser can set no header and an address ends up in logs. */
  const admit = (client: WebSocket, session: Session) => {
    silent.set(client, session);
    const timer = setTimeout(() => {
      silent.delete(client);
      client.close(1008, "grant_missing");
    }, FIRST_MESSAGE_MS);
    client.on("error", () => undefined);
    client.once("close", () => {
      clearTimeout(timer);
      silent.delete(client);
    });
    client.once("message", (data, isBinary) => {
      if (!silent.delete(client)) return;
      clearTimeout(timer);
      const claim = isBinary ? null : readClaim(data.toString());
      // The same answer for a wrong, used, expired or foreign grant
      if (!claim || !session.live() || !broker.redeemWeb(client, session, claim)) client.close(1008, "grant_refused");
    });
  };

  // Before the server waits for its open sockets
  app.addHook("preClose", async () => {
    for (const socket of silent.keys()) socket.terminate();
  });
  return { revokeAll };
}
