import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { refuseUpgrade, routeUpgrade } from "../login/upgrade.js";
import type { Refusal } from "../login/access.js";
import { MAX_INPUT_BYTES } from "../login/viewer.js";
import { type Caller, type OwnerAccess } from "./access.js";
import { ControlError, VIEW_CLOSE } from "./errors.js";
import type { Supervision } from "./index.js";
import { followRuns } from "./stream.js";

const APP = "/api/automations/supervision";
const PAGE_PATH = "/attivita";
const WEB = `${PAGE_PATH}/api`;
const FIRST_MESSAGE_MS = 5_000;
const PING_MS = 25_000;
/** A page that stopped reading */
const MAX_UNREAD_BYTES = 64 * 1024;

const controlBody = z.object({
  action: z.enum(["pause", "resume", "takeover", "return", "cancel", "retry"]),
  revision: z.number().int().min(1),
}).strict();
const viewBody = z.object({ mode: z.enum(["watch", "control"]), revision: z.number().int().positive() }).strict();
const claimMessage = z.object({ run: z.string().min(1).max(100), grant: z.string().min(1).max(100) }).strict();

interface ForRun { Params: { runId: string } }
const isRefusal = (value: Refusal | Caller | null): value is Refusal => value !== null && "error" in value;

/**
 * The same calls for the app, which sends the owner's key, and for the private page, which has a
 * session of its own. Every refusal is a code: a browser error can quote the page.
 */
export function registerRoutes(
  app: FastifyInstance, supervision: Supervision, access: OwnerAccess, streams: Map<() => void, string | null>,
): void {
  const callers = new WeakMap<IncomingMessage, Caller>();
  const caller = (req: { raw: IncomingMessage }) => callers.get(req.raw)?.client ?? null;
  const options = (authorize: (req: IncomingMessage) => Refusal | Caller | null) => ({
    bodyLimit: 1024,
    onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
      // The API opens itself to every web page; this part does not
      for (const name of ["origin", "methods", "headers"]) reply.removeHeader(`Access-Control-Allow-${name}`);
      reply.removeHeader("Access-Control-Expose-Headers");
      reply.headers({
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
          + `connect-src 'self' wss://${access.place.host}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; `
          + "require-trusted-types-for 'script'; trusted-types 'none'",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      });
      const result = authorize(req.raw);
      if (isRefusal(result)) return reply.code(result.status).send({ error: result.error });
      if (result) callers.set(req.raw, result);
      if (req.method === "POST" && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
        return reply.code(415).send({ error: "json_required" });
      }
    },
    errorHandler: (error: unknown, req: FastifyRequest, reply: FastifyReply) => {
      if (error instanceof ControlError) {
        // Whoever decided on an old state gets the new one to decide again
        const { runId } = req.params as { runId?: string };
        const run = error.statusCode === 409 && runId ? supervision.find(runId, caller(req)) : null;
        return void reply.code(error.statusCode).send({ error: error.message, ...(run && { run }) });
      }
      const status = error instanceof z.ZodError ? 400 : (error as { statusCode?: number } | null)?.statusCode ?? 500;
      void reply.code(status).send({ error: status < 500 ? "invalid_request" : "supervision_unavailable" });
    },
  });
  const phone = options((req) => access.api(req));
  const web = options((req) => access.web(req));

  for (const [base, use] of [[APP, phone], [WEB, web]] as const) {
    app.get(`${base}/runs`, use, async (req) => supervision.list(caller(req)));
    app.get<ForRun>(`${base}/runs/:runId`, use, async (req) => supervision.snapshot(req.params.runId, caller(req)));
    app.post<ForRun>(`${base}/runs/:runId/control`, use, async (req) => {
      const { action, revision } = controlBody.parse(req.body);
      return supervision.control(req.params.runId, action, revision, caller(req));
    });
    app.post<ForRun>(`${base}/runs/:runId/view`, use, async (req) => {
      const { mode, revision } = viewBody.parse(req.body);
      return supervision.grant(req.params.runId, mode, caller(req), revision);
    });
  }

  app.get(`${WEB}/events`, web, async (req, reply) => {
    const head = reply.getHeaders();
    reply.hijack();
    const { raw: res } = reply;
    for (const [name, value] of Object.entries(head)) if (value !== undefined) res.setHeader(name, value);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
    const write = (text: string) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.writableLength > MAX_UNREAD_BYTES) return void res.destroy();
      res.write(text);
    };
    const unfollow = followRuns(supervision, req.headers["last-event-id"], (update, id) =>
      write(`id: ${id}\nevent: runs\ndata: ${JSON.stringify(update)}\n\n`));
    const ping = setInterval(() => write(": ping\n\n"), PING_MS);
    ping.unref();
    const end = () => res.end();
    streams.set(end, caller(req));
    res.on("error", () => undefined);
    res.on("close", () => {
      streams.delete(end);
      clearInterval(ping);
      unfollow();
    });
  });

  // ---- Views of the page. Their grant decides which one and for how long. ----

  // Not inline: the type definitions do not know closeTimeout yet
  const socketOptions = {
    noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_INPUT_BYTES, closeTimeout: 2_000,
  };
  const sockets = new WebSocketServer(socketOptions);
  const route = (path: string, connect: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) => {
    routeUpgrade(app, path, {
      active: () => true,
      connect: (req, socket, head) => {
        socket.on("error", () => socket.destroy());
        try {
          connect(req, socket, head);
        } catch {
          refuseUpgrade(socket, 500);
        }
      },
    });
  };
  route(`${APP}/viewer`, (req, socket, head) => {
    const who = access.api(req);
    if (isRefusal(who)) return refuseUpgrade(socket, who.status);
    const grant = supervision.redeem(String(req.headers["x-toro-grant"]), String(req.headers["x-toro-run"]), who.client);
    // The same answer for a wrong, used, expired or foreign grant
    if (!grant) return refuseUpgrade(socket, 410);
    sockets.handleUpgrade(req, socket, head, (client) => supervision.attach(grant, client));
  });
  route(`${PAGE_PATH}/viewer`, (req, socket, head) => {
    const who = access.web(req);
    if (isRefusal(who)) return refuseUpgrade(socket, who.status);
    sockets.handleUpgrade(req, socket, head, (client) => admit(client, who.client));
  });

  /** The grant comes in the first message, because a browser can set no header and an address ends up in logs. */
  const admit = (socket: WebSocket, client: string | null) => {
    const end = () => socket.terminate();
    streams.set(end, client);
    const silence = setTimeout(end, FIRST_MESSAGE_MS);
    const known = () => {
      clearTimeout(silence);
      streams.delete(end);
    };
    socket.on("error", () => undefined);
    socket.once("close", known);
    socket.once("message", (data, isBinary) => {
      known();
      const claim = isBinary ? null : claimMessage.safeParse(parse(data.toString())).data;
      const grant = claim && supervision.redeem(claim.grant, claim.run, client);
      if (grant) supervision.attach(grant, socket);
      else socket.close(...VIEW_CLOSE.unavailable);
    });
  };
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
