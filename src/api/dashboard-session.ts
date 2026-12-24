import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyReply } from "fastify";
import { digest, PrivateOrigin } from "../automations/login/access.js";

const DAY_MS = 86_400_000;
const sessionsByServer = new WeakMap<FastifyInstance, DashboardSessions>();
const token = () => randomBytes(32).toString("base64url");
const cookieName = (origin: string) => origin.startsWith("https:") ? "__Host-toro" : "toro-local";
export interface DashboardSession {
  id: string;
  deviceId: string;
  origin: string;
  expiresAt: number;
  live(): boolean;
}

/** One owner sign-in for all dashboard requests. No credentials in URLs or browser storage. */
export class DashboardSessions {
  private readonly place: PrivateOrigin;
  private readonly sessions = new Map<string, DashboardSession>();
  private readonly listeners = new Set<(id: string) => void>();
  private readonly attempts = new Map<string, { count: number; until: number }>();
  private readonly ttlMs: number;

  constructor(app: FastifyInstance, apiKey: string, privateUrl: string, private readonly now: () => number, days = 30) {
    this.ttlMs = days * DAY_MS;
    this.place = new PrivateOrigin(privateUrl);
    const key = apiKey?.trim() ? digest(apiKey.trim()) : null;
    const url = "/api/dashboard/session";
    const guard = (req: IncomingMessage, reply: FastifyReply) => {
      reply.headers({ "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin" });
      if (!key) return void reply.code(503).send({ error: "Set TORO_API_KEY to enable the dashboard." });
      if (req.url?.includes("?")) return void reply.code(400).send({ error: "Query parameters are not accepted." });
      const origin = this.origin(req);
      if (!origin) return void reply.code(403).send({ error: "Open Toro on localhost or its configured private HTTPS address." });
      return origin;
    };
    app.get(url, async (req, reply) => {
      if (!guard(req.raw, reply)) return;
      const session = this.find(req.raw);
      return { signedIn: !!session, expiresAt: session?.expiresAt };
    });
    app.post(url, { bodyLimit: 256 }, async (req, reply) => {
      const origin = guard(req.raw, reply);
      if (!origin) return;
      // Only a local TLS terminator supplies the peer. Ignore earlier hops
      // supplied by the caller and all forwarding headers on direct TLS.
      const peer = "encrypted" in req.raw.socket && req.raw.socket.encrypted
        ? req.ip
        : String(req.headers["x-forwarded-for"] ?? req.ip).split(",").at(-1)!.trim();
      const failures = this.attempts.get(peer);
      if (failures && failures.until > this.now() && failures.count >= 8) {
        return reply.code(429).send({ error: "Too many attempts. Try again in a minute." });
      }
      const secret = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
      if (!secret || !key || !timingSafeEqual(digest(secret), key)) {
        if (failures && failures.until > this.now()) failures.count++;
        else this.attempts.set(peer, { count: 1, until: this.now() + 60_000 });
        return reply.code(401).send({ error: "That secret key was not accepted." });
      }
      this.attempts.delete(peer);
      this.leave(req.raw, reply);
      const value = token();
      const id = digest(value).toString("base64url");
      const expiresAt = this.now() + this.ttlMs;
      this.sessions.set(id, { id, origin, deviceId: token(), expiresAt,
        live: () => this.sessions.has(id) && this.now() < expiresAt });
      if (this.sessions.size > 8) this.end(this.sessions.keys().next().value!);
      reply.removeHeader("Set-Cookie");
      reply.header("Set-Cookie", this.cookie(origin, value));
      return { signedIn: true, expiresAt };
    });
    app.delete(url, async (req, reply) => {
      if (!guard(req.raw, reply)) return;
      this.leave(req.raw, reply);
      return { signedIn: false };
    });
    const timer = setInterval(() => this.sweep(), 5_000).unref();
    app.addHook("preClose", async () => {
      clearInterval(timer);
      for (const id of this.sessions.keys()) this.end(id);
    });
  }

  private cookie(origin: string, value: string) {
    return cookieName(origin) + "=" + value + "; Path=/; " + (origin.startsWith("https:") ? "Secure; " : "")
      + "HttpOnly; SameSite=Strict; Max-Age=" + (value ? this.ttlMs / 1000 : 0);
  }

  origin(req: IncomingMessage, navigation = false): string | null {
    const { headers, socket, method } = req;
    if (!navigation && headers["sec-fetch-site"] && headers["sec-fetch-site"] !== "same-origin") return null;
    const named = method !== "GET" || !!headers.upgrade;
    if (!this.place.outsider(req, named)) return this.place.origin;
    // Direct loopback is useful for the local dashboard. Portal screens still enforce private HTTPS.
    if (!/^(::1|(::ffff:)?127\.0\.0\.1)$/.test(socket.remoteAddress ?? "") ||
      !/^(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?$/.test(headers.host ?? "") ||
      Object.keys(headers).some(h => /^(x-forwarded-|cf-|tailscale-|forwarded$|cdn-loop$)/.test(h))) return null;
    const origin = "http://" + headers.host;
    return (headers.origin === undefined ? !named : headers.origin === origin) ? origin : null;
  }

  find(req: IncomingMessage) {
    const origin = this.origin(req);
    if (!origin) return;
    const prefix = cookieName(origin) + "=";
    const value = req.headers.cookie?.split(";").map(s => s.trim()).find(s => s.startsWith(prefix))?.slice(prefix.length);
    if (!value) return;
    const session = this.sessions.get(digest(value).toString("base64url"));
    if (session?.origin === origin && session.live()) return session;
  }

  leave(req: IncomingMessage, reply: FastifyReply) {
    const session = this.find(req);
    if (session) this.end(session.id);
    const origin = this.origin(req);
    if (origin) reply.header("Set-Cookie", this.cookie(origin, ""));
  }

  onEnd(fn: (id: string) => void) { this.listeners.add(fn); }
  sweep() {
    for (const [id, session] of this.sessions) if (!session.live()) this.end(id);
    for (const [key, state] of this.attempts) if (state.until <= this.now()) this.attempts.delete(key);
  }
  private end(id: string) {
    this.sessions.delete(id);
    for (const fn of this.listeners) fn(id);
  }
}

export function dashboardSessions(
  app: FastifyInstance, key: string, url: string,
  { now = () => Date.now(), days }: { now?: () => number; days?: number } = {},
) {
  let store = sessionsByServer.get(app);
  if (!store) {
    store = new DashboardSessions(app, key, url, now, days);
    sessionsByServer.set(app, store);
  }
  return store;
}
