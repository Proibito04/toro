import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Logger } from "../../utils/logger.js";

/**
 * Garmin Connect Personal API client (official API, https://developer.garmin.com/gc-developer-program/personal/).
 *
 * - The Personal API key is exchanged for an OAuth2 bearer token (a JWT valid up to 24 h, or until the
 *   key expires). There are no refresh tokens: a new token is obtained from the key when needed.
 *   Tokens are cached in memory and in a 0600 file next to Toro's database, shared by the daemon and
 *   the stdio MCP process. A token rejected with 401 is replaced once.
 * - Requests go through a small concurrency limiter, retry timeouts / 5xx / 429 (honouring
 *   Retry-After, and pausing every request while Garmin rate limits), and identical concurrent GETs
 *   share one request.
 * - JSON responses are cached in memory only (health data is never written to disk), bounded by size.
 */

export const GARMIN_KEY_SETTINGS_URL = "https://connect.garmin.com/app/settings/personalApiToken";
export const GARMIN_TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";

export type GarminErrorCode =
  | "auth"
  | "forbidden"
  | "not_found"
  | "bad_request"
  | "rate_limited"
  | "server"
  | "network"
  | "timeout"
  | "invalid_response";

export class GarminApiError extends Error {
  constructor(
    message: string,
    readonly code: GarminErrorCode,
    readonly status: number | null = null
  ) {
    super(message);
    this.name = "GarminApiError";
  }
}

/** Per-tool-call bookkeeping: how fresh the answer is and how much it cost. */
export interface FetchStats {
  requests: number;
  cacheHits: number;
  /** Fetch time (epoch ms) of the oldest response used */
  oldestDataAt: number | null;
}

export function newFetchStats(): FetchStats {
  return { requests: 0, cacheHits: 0, oldestDataAt: null };
}

export type QueryValue = string | number | boolean | undefined | null | Array<string | number>;

export interface GetOptions {
  params?: Record<string, QueryValue>;
  /** Cache lifetime; 0/undefined = not cached */
  ttlMs?: number;
  /** Skip the cache (the fresh response is still stored) */
  refresh?: boolean;
  stats?: FetchStats;
}

export interface GarminClientOptions {
  apiKey: string;
  baseUrl: string;
  timeoutMs?: number;
  maxConcurrency?: number;
  cacheMaxBytes?: number;
  /** File for the shared bearer-token cache; null = memory only */
  tokenCachePath?: string | null;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Token {
  accessToken: string;
  /** epoch seconds */
  expiresAt: number;
  issuedAt: number;
}

interface CacheEntry {
  value: unknown;
  size: number;
  fetchedAt: number;
  expiresAt: number;
}

const RENEW_BEFORE_S = 3600; // like Garmin's client: renew when < 1 h is left
const MAX_RETRY_AFTER_MS = 30_000;
const AUTH_FAILURE_HOLD_MS = 60_000;
const MAX_BINARY_BYTES = 64 * 1024 * 1024;

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.queue.shift()?.();
    };
  }

  get pending(): number {
    return this.queue.length;
  }
}

function decodeJwtClaims(token: string): { exp?: number; iat?: number } | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const json = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
    return {
      exp: typeof json.exp === "number" ? json.exp : undefined,
      iat: typeof json.iat === "number" ? json.iat : undefined,
    };
  } catch {
    return null;
  }
}

function canonicalQuery(params: Record<string, QueryValue> | undefined): string {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) for (const v of value) search.append(key, String(v));
    else search.append(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : "";
}

function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

export class GarminClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly cacheMaxBytes: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly semaphore: Semaphore;
  private readonly fingerprint: string;

  private token: Token | null = null;
  private tokenLoadedFromDisk = false;
  private tokenPromise: Promise<Token> | null = null;
  private authFailure: { until: number; error: GarminApiError } | null = null;
  private coolDownUntil = 0;

  private readonly cache = new Map<string, CacheEntry>();
  private cacheBytes = 0;
  private readonly inFlight = new Map<string, Promise<{ value: unknown; fetchedAt: number }>>();

  private counters = { requests: 0, cacheHits: 0, retries: 0, tokenExchanges: 0, errors: 0 };
  private lastError: { at: number; message: string } | null = null;
  private lastSuccessAt: number | null = null;

  constructor(private readonly opts: GarminClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.cacheMaxBytes = opts.cacheMaxBytes ?? 24 * 1024 * 1024;
    this.maxRetries = opts.maxRetries ?? 2;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 500;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.semaphore = new Semaphore(Math.max(1, opts.maxConcurrency ?? 3));
    // Cached tokens are only reused for the same key and region (Garmin's client does the same)
    this.fingerprint = createHash("sha256").update(`${this.baseUrl}\0${opts.apiKey.trim()}`).digest("hex");
  }

  // ------------------------------------------------------------------ public API

  /** GET a JSON endpoint. Returns null when Garmin has no data (204 / empty body). */
  async getJson<T = unknown>(pathname: string, options: GetOptions = {}): Promise<T | null> {
    const key = `${pathname}${canonicalQuery(options.params)}`;
    const ttl = this.cacheMaxBytes > 0 ? options.ttlMs ?? 0 : 0;
    const now = this.now();

    if (ttl > 0 && !options.refresh) {
      const hit = this.cache.get(key);
      if (hit && hit.expiresAt > now) {
        this.cache.delete(key);
        this.cache.set(key, hit); // LRU: most recent last
        this.counters.cacheHits++;
        this.note(options.stats, hit.fetchedAt, true);
        return hit.value as T;
      }
    }

    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const res = await this.request(key, "application/json");
        let text = "";
        if (res) {
          try {
            text = await res.text();
          } catch (err) {
            throw this.fail(this.networkError(err, pathname));
          }
        }
        const fetchedAt = this.now();
        let value: unknown = null;
        if (text.trim()) {
          try {
            value = JSON.parse(text);
          } catch {
            throw new GarminApiError(`Garmin returned invalid JSON for ${pathname}.`, "invalid_response", res?.status ?? null);
          }
        }
        if (ttl > 0) this.store(key, value, text.length, fetchedAt, ttl);
        return { value, fetchedAt };
      })();
      this.inFlight.set(key, pending);
      pending.finally(() => this.inFlight.delete(key)).catch(() => undefined);
    }
    const { value, fetchedAt } = await pending;
    this.note(options.stats, fetchedAt, false);
    return value as T;
  }

  /** GET a binary endpoint (activity files). Never cached. */
  async getBytes(pathname: string, options: { stats?: FetchStats; accept?: string } = {}): Promise<Uint8Array> {
    const res = await this.request(
      pathname,
      options.accept ?? "application/zip, application/x-zip-compressed, application/octet-stream"
    );
    if (!res) throw new GarminApiError(`Garmin returned no file for ${pathname}.`, "not_found", 204);
    const length = Number(res.headers.get("content-length") ?? 0);
    if (Number.isFinite(length) && length > MAX_BINARY_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      throw this.fail(new GarminApiError(`The file at ${pathname} is too large (${length} bytes).`, "invalid_response", res.status));
    }
    const bytes = await this.readBytesBounded(res, pathname);
    if (bytes.byteLength === 0) throw new GarminApiError(`Garmin returned an empty file for ${pathname}.`, "not_found", res.status);
    this.note(options.stats, this.now(), false);
    return bytes;
  }

  private async readBytesBounded(res: Response, pathname: string): Promise<Uint8Array> {
    if (!res.body) {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        throw this.fail(this.networkError(err, pathname));
      }
      if (bytes.byteLength > MAX_BINARY_BYTES) {
        throw this.fail(new GarminApiError(`The file at ${pathname} is too large (${bytes.byteLength} bytes).`, "invalid_response", res.status));
      }
      return bytes;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BINARY_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw this.fail(new GarminApiError(`The file at ${pathname} exceeds ${MAX_BINARY_BYTES} bytes.`, "invalid_response", res.status));
        }
        chunks.push(value);
      }
    } catch (err) {
      if (err instanceof GarminApiError) throw err;
      throw this.fail(this.networkError(err, pathname));
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  /** Make sure a usable token exists (exchanging the key if needed) and describe it. */
  async ensureToken(force = false): Promise<{ expiresAt: string; keyExpiresAt: string | null }> {
    const token = await this.getToken(force);
    return { expiresAt: new Date(token.expiresAt * 1000).toISOString(), keyExpiresAt: this.keyExpiry(token) };
  }

  clearCache(): void {
    this.cache.clear();
    this.cacheBytes = 0;
  }

  status() {
    const now = this.now();
    const token = this.token;
    return {
      base_url: this.baseUrl,
      token: token
        ? {
            valid: token.expiresAt * 1000 > now,
            expires_at: new Date(token.expiresAt * 1000).toISOString(),
            ...(this.keyExpiry(token) ? { api_key_expires_at: this.keyExpiry(token) } : {}),
          }
        : { valid: false, note: "No token yet: one is obtained from the API key on the first request." },
      rate_limited_until: this.coolDownUntil > now ? new Date(this.coolDownUntil).toISOString() : null,
      in_queue: this.semaphore.pending,
      cache: {
        entries: this.cache.size,
        size_kb: Math.round(this.cacheBytes / 1024),
        max_kb: Math.round(this.cacheMaxBytes / 1024),
      },
      counters: { ...this.counters },
      last_success_at: this.lastSuccessAt ? new Date(this.lastSuccessAt).toISOString() : null,
      last_error: this.lastError ? { at: new Date(this.lastError.at).toISOString(), message: this.lastError.message } : null,
    };
  }

  // ------------------------------------------------------------------ internals

  private note(stats: FetchStats | undefined, fetchedAt: number, hit: boolean): void {
    if (!stats) return;
    if (hit) stats.cacheHits++;
    else stats.requests++;
    if (stats.oldestDataAt === null || fetchedAt < stats.oldestDataAt) stats.oldestDataAt = fetchedAt;
  }

  private store(key: string, value: unknown, size: number, fetchedAt: number, ttl: number): void {
    if (size > this.cacheMaxBytes / 4) return; // a single huge payload should not flush everything
    const old = this.cache.get(key);
    if (old) {
      this.cacheBytes -= old.size;
      this.cache.delete(key);
    }
    this.cache.set(key, { value, size, fetchedAt, expiresAt: fetchedAt + ttl });
    this.cacheBytes += size;
    const now = this.now();
    for (const [k, entry] of this.cache) {
      if (this.cacheBytes <= this.cacheMaxBytes) break;
      if (k === key && entry.expiresAt > now) continue;
      this.cache.delete(k);
      this.cacheBytes -= entry.size;
    }
  }

  private keyExpiry(token: Token): string | null {
    // Tokens live 24 h unless the key expires first: a shorter token reveals the key's expiry
    return token.expiresAt - token.issuedAt < 23 * 3600 ? new Date(token.expiresAt * 1000).toISOString() : null;
  }

  private tokenUsable(token: Token | null): token is Token {
    if (!token) return false;
    const nowS = this.now() / 1000;
    const left = token.expiresAt - nowS;
    if (left <= 60) return false;
    // Renew early, but do not loop on a key that expires within the hour
    return left > RENEW_BEFORE_S || nowS - token.issuedAt < 600;
  }

  private async getToken(force = false, rejectedAccessToken?: string): Promise<Token> {
    if (!force && this.tokenUsable(this.token)) return this.token;
    if (force && rejectedAccessToken && this.tokenUsable(this.token) && this.token.accessToken !== rejectedAccessToken) {
      return this.token;
    }
    if (this.authFailure && this.authFailure.until > this.now()) throw this.authFailure.error;
    if (!this.tokenPromise) {
      this.tokenPromise = (async () => {
        if (!force && !this.tokenLoadedFromDisk) {
          this.tokenLoadedFromDisk = true;
          const fromDisk = await this.readTokenFile();
          if (this.tokenUsable(fromDisk)) return (this.token = fromDisk);
        }
        const fresh = await this.exchangeKey();
        this.token = fresh;
        await this.writeTokenFile(fresh);
        return fresh;
      })().finally(() => {
        this.tokenPromise = null;
      });
    }
    return this.tokenPromise;
  }

  private async exchangeKey(): Promise<Token> {
    const url = `${this.baseUrl}${GARMIN_TOKEN_PATH}`;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        this.counters.tokenExchanges++;
        res = await this.fetchImpl(url, {
          method: "POST",
          headers: { Accept: "*/*", Authorization: `ApiKey ${this.opts.apiKey.trim()}` },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt < this.maxRetries) {
          await this.backoff(attempt);
          continue;
        }
        throw this.fail(this.networkError(err, "the token service"));
      }
      if (res.ok) {
        const text = (await res.text()).trim();
        return this.parseToken(text);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < this.maxRetries) {
        await this.waitForRetry(res, attempt);
        continue;
      }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        const error = new GarminApiError(
          `Garmin rejected the Personal API key (HTTP ${res.status}): it has probably expired or been deleted. ` +
            `Create a new key at ${GARMIN_KEY_SETTINGS_URL}, set GARMIN_PERSONAL_API_KEY in Toro's .env and restart Toro.`,
          "auth",
          res.status
        );
        this.authFailure = { until: this.now() + AUTH_FAILURE_HOLD_MS, error };
        throw this.fail(error);
      }
      throw this.fail(new GarminApiError(`Could not obtain a Garmin access token (HTTP ${res.status}).`, res.status === 429 ? "rate_limited" : "server", res.status));
    }
  }

  private parseToken(text: string): Token {
    let raw = text;
    if (raw.startsWith("{")) {
      try {
        const json = JSON.parse(raw) as Record<string, unknown>;
        raw = String(json.access_token ?? json.accessToken ?? json.token ?? "");
      } catch {
        raw = "";
      }
    }
    const claims = decodeJwtClaims(raw);
    if (!claims?.exp) {
      throw this.fail(new GarminApiError("Garmin's token service did not return a JWT with an expiry.", "invalid_response"));
    }
    const nowS = Math.floor(this.now() / 1000);
    return { accessToken: raw, expiresAt: claims.exp, issuedAt: claims.iat ?? nowS };
  }

  private async readTokenFile(): Promise<Token | null> {
    const file = this.opts.tokenCachePath;
    if (!file) return null;
    try {
      const json = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
      if (json.fingerprint !== this.fingerprint || typeof json.access_token !== "string") return null;
      return {
        accessToken: json.access_token,
        expiresAt: Number(json.expires_at),
        issuedAt: Number(json.issued_at ?? 0),
      };
    } catch {
      return null;
    }
  }

  private async writeTokenFile(token: Token): Promise<void> {
    const file = this.opts.tokenCachePath;
    if (!file) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const body = JSON.stringify({
        fingerprint: this.fingerprint,
        access_token: token.accessToken,
        expires_at: token.expiresAt,
        issued_at: token.issuedAt,
      });
      await fs.writeFile(tmp, body, { mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      this.opts.logger?.warn({ err: err instanceof Error ? err.message : String(err) }, "Could not cache the Garmin token on disk");
    }
  }

  /** Authenticated GET with retries. Returns null for 204 No Content. */
  private async request(pathAndQuery: string, accept: string): Promise<Response | null> {
    if (!pathAndQuery.startsWith("/") || pathAndQuery.startsWith("//")) {
      throw this.fail(new GarminApiError(`Invalid Garmin API path: ${pathAndQuery}`, "bad_request"));
    }
    const url = `${this.baseUrl}${pathAndQuery}`;
    const baseOrigin = new URL(this.baseUrl).origin;
    if (new URL(url).origin !== baseOrigin) {
      throw this.fail(new GarminApiError(`Refusing cross-origin Garmin request: ${pathAndQuery}`, "bad_request"));
    }
    const label = pathAndQuery.split("?")[0];
    let renewedToken = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken();
      const wait = this.coolDownUntil - this.now();
      if (wait > 0) await this.sleep(wait);

      const release = await this.semaphore.acquire();
      let res: Response;
      try {
        this.counters.requests++;
        res = await this.fetchImpl(url, {
          headers: { Accept: accept, Authorization: `Bearer ${token.accessToken}` },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        release();
        if (attempt < this.maxRetries) {
          this.counters.retries++;
          await this.backoff(attempt);
          continue;
        }
        throw this.fail(this.networkError(err, label));
      }
      release();

      if (res.status === 401 && !renewedToken) {
        // Revoked or expired early: get a new token from the key and retry once
        renewedToken = true;
        await res.body?.cancel().catch(() => undefined);
        await this.getToken(true, token.accessToken);
        attempt--;
        continue;
      }
      if ((res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < this.maxRetries) {
        this.counters.retries++;
        await this.waitForRetry(res, attempt);
        continue;
      }
      if (res.status === 204) {
        this.lastSuccessAt = this.now();
        return null;
      }
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).trim().slice(0, 300);
        throw this.fail(this.httpError(res.status, label, detail));
      }
      this.lastSuccessAt = this.now();
      return res;
    }
  }

  private async waitForRetry(res: Response, attempt: number): Promise<void> {
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 429) {
      const ms = Math.min(retryAfterMs(res.headers.get("retry-after"), this.now()) ?? this.delay(attempt) * 4, MAX_RETRY_AFTER_MS);
      // Every request waits while Garmin is rate limiting, not only this one
      this.coolDownUntil = Math.max(this.coolDownUntil, this.now() + ms);
      this.opts.logger?.warn({ waitMs: ms }, "Garmin is rate limiting requests");
      await this.sleep(ms);
      return;
    }
    await this.backoff(attempt);
  }

  private delay(attempt: number): number {
    const base = this.retryBaseDelayMs * 3 ** attempt;
    return base + Math.floor(Math.random() * base * 0.25);
  }

  private backoff(attempt: number): Promise<void> {
    return this.sleep(this.delay(attempt));
  }

  private networkError(err: unknown, label: string): GarminApiError {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return new GarminApiError(`Garmin did not answer in time (${label}); try again or narrow the date range.`, "timeout");
    }
    const cause = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    return new GarminApiError(`Could not reach Garmin (${label}): ${cause}`, "network");
  }

  private httpError(status: number, label: string, detail: string): GarminApiError {
    if (status === 401) {
      return new GarminApiError(`Garmin refused the access token for ${label} (HTTP 401). The Personal API key may have expired; create a new one at ${GARMIN_KEY_SETTINGS_URL}.`, "auth", status);
    }
    if (status === 403) return new GarminApiError(`Garmin denied access to ${label} (HTTP 403).`, "forbidden", status);
    if (status === 404) return new GarminApiError(`Garmin has nothing at ${label} (HTTP 404): check the ID or date.`, "not_found", status);
    if (status === 429) return new GarminApiError("Garmin is rate limiting requests (HTTP 429). Wait a minute, or use a smaller range.", "rate_limited", status);
    if (status === 400) return new GarminApiError(`Garmin rejected the request to ${label} (HTTP 400)${detail ? `: ${detail}` : ""}`, "bad_request", status);
    return new GarminApiError(`Garmin returned HTTP ${status} for ${label}.`, "server", status);
  }

  private fail(error: GarminApiError): GarminApiError {
    this.counters.errors++;
    this.lastError = { at: this.now(), message: error.message };
    this.opts.logger?.warn({ code: error.code, status: error.status }, `Garmin: ${error.message}`);
    return error;
  }
}
