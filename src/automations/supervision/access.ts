import { dashboardSessions, type DashboardSessions } from "../../api/dashboard-session.js";
import type { FastifyInstance } from "fastify";
import type { IncomingMessage } from "node:http";
import { digest, PrivateAccess, PrivateOrigin, type Refusal } from "../login/access.js";

/** Who asks, as a digest: a phone or a web session. Null when a phone did not say which one it is. */
export interface Caller { client: string | null; expiresAt?: number }

const DEVICE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const clientOf = (kind: "phone" | "web", id: string) => digest(`${kind}:${id}`).toString("base64url");

export class OwnerAccess {
  private readonly app: PrivateAccess;
  readonly place: PrivateOrigin;
  private readonly sessions: DashboardSessions;

  constructor(server: FastifyInstance, apiKey: string, privateUrl: string, onEnd: (client: string) => void, now: () => number) {
    this.app = new PrivateAccess(apiKey, privateUrl);
    this.place = new PrivateOrigin(privateUrl);
    this.sessions = dashboardSessions(server, apiKey, privateUrl, { now });
    this.sessions.onEnd(id => onEnd(clientOf("web", id)));
  }

  api(req: IncomingMessage): Refusal | Caller {
    const refusal = this.app.refuse(req);
    if (refusal) return refusal;
    const device = req.headers["x-toro-device"];
    if (device === undefined) return { client: null };
    if (typeof device !== "string" || !DEVICE.test(device)) return { status: 400, error: "invalid_device" };
    return { client: clientOf("phone", device.toLowerCase()) };
  }

  /** The page itself holds no data, so it only needs the private network. */
  page(req: IncomingMessage): Refusal | null {
    const { method, headers, url } = req;
    // SameSite keeps the cookie away from other sites. Whatever changes something also names its page
    const refusal = this.place.outsider(req, method !== "GET" || headers.upgrade !== undefined);
    if (refusal) return refusal;
    return url?.includes("?") ? { status: 400, error: "query_refused" } : null;
  }

  web(req: IncomingMessage): Refusal | Caller {
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return { status: 403, error: "origin_refused" };
    const refusal = this.page(req);
    if (refusal) return refusal;
    const session = this.sessions.find(req);
    if (!session) return { status: 401, error: "session_required" };
    return { client: clientOf("web", session.id), expiresAt: session.expiresAt };
  }
}
