import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import type { TLSSocket } from "node:tls";

export interface Refusal {
  status: number;
  error: string;
}

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

/** Loopback, home networks, link-local and the range VPNs like Tailscale use. */
const reachable = new BlockList();
reachable.addSubnet("127.0.0.0", 8, "ipv4");
reachable.addSubnet("10.0.0.0", 8, "ipv4");
reachable.addSubnet("172.16.0.0", 12, "ipv4");
reachable.addSubnet("192.168.0.0", 16, "ipv4");
reachable.addSubnet("169.254.0.0", 16, "ipv4");
reachable.addSubnet("100.64.0.0", 10, "ipv4");
reachable.addAddress("::1", "ipv6");
reachable.addSubnet("fc00::", 7, "ipv6");
reachable.addSubnet("fe80::", 10, "ipv6");

/** Public tunnels also connect from loopback. Tailscale Funnel even keeps the private host name. */
const PUBLIC_TUNNEL_HEADERS = ["tailscale-funnel-request", "cf-connecting-ip", "cf-ray", "cdn-loop"];

function within(list: BlockList, address: string | undefined): boolean {
  const plain = address?.replace(/%.*$/, "") ?? "";
  const family = isIP(plain);
  return family !== 0 && list.check(plain, family === 6 ? "ipv6" : "ipv4");
}

export function digest(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

/** The private HTTPS address of this Toro, for a request that must come through it from a private network. */
export class PrivateOrigin {
  /** Null = no HTTPS address is configured, so nobody gets in */
  protected readonly url: URL | null;

  constructor(privateUrl: string) {
    const url = URL.canParse(privateUrl) ? new URL(privateUrl) : null;
    this.url = url?.protocol === "https:" ? url : null;
  }

  get host(): string | null {
    return this.url?.host ?? null;
  }

  get origin(): string | null {
    return this.url?.origin ?? null;
  }

  /** `named` = the caller must say which page it is. A browser always does on sockets and changes. */
  outsider(req: IncomingMessage, named = false): Refusal | null {
    if (!this.url) return { status: 503, error: "private_access_not_configured" };
    if (!this.isPrivate(req, this.url.host)) return { status: 403, error: "private_https_required" };
    // The app sends no Origin. A web page always does on these requests
    const { origin } = req.headers;
    if (origin === undefined ? named : origin !== this.url.origin) return { status: 403, error: "origin_refused" };
    return null;
  }

  /** TLS that ends in Toro, or in a proxy on this machine that says who is behind it. */
  private isPrivate({ headers, socket }: IncomingMessage, host: string): boolean {
    const direct = (socket as TLSSocket).encrypted === true;
    if (!within(direct ? reachable : loopback, socket.remoteAddress)) return false;
    if (PUBLIC_TUNNEL_HEADERS.some((name) => headers[name] !== undefined)) return false;

    const named = [headers.host ?? "", headers["x-forwarded-host"] ?? host];
    if (named.some((name) => String(name).toLowerCase().replace(/:443$/, "") !== host)) return false;

    const protocol = headers["x-forwarded-proto"] ?? (direct ? "https" : "");
    if (protocol !== "https" && protocol !== "wss") return false;

    const chain = headers["x-forwarded-for"];
    if (chain === undefined) return direct;
    // Every hop: a caller can prepend addresses to this list but not remove its own
    return String(chain).split(",").every((address) => within(reachable, address.trim()));
  }
}

/**
 * Who may reach the sign-in screen: the API key as a Bearer header, over HTTPS, at the private
 * address, from a private network. The rest of the API is more lenient (key in the query, plain
 * HTTP), so these checks do not rely on it. Without a key or an HTTPS address nobody gets in.
 */
export class PrivateAccess extends PrivateOrigin {
  private readonly key: Buffer | null;

  constructor(apiKey: string, privateUrl: string) {
    super(privateUrl);
    this.key = apiKey.trim() ? digest(apiKey.trim()) : null;
  }

  refuse(req: IncomingMessage): Refusal | null {
    if (!this.key) return { status: 503, error: "private_access_not_configured" };
    const refusal = this.outsider(req);
    if (refusal) return refusal;
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !timingSafeEqual(digest(token), this.key)) return { status: 401, error: "unauthorized" };
    // Proxies log URLs, so nothing here takes a query and a secret in one is refused
    if (req.url?.includes("?")) return { status: 400, error: "query_refused" };
    return null;
  }
}
