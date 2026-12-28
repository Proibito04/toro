import type { BrowserContext, Page } from "playwright";
import { BrowserError } from "../browser/errors.js";
import { ACCOUNT_NAME, ROUTE_NAME, SITE_NAME } from "../workflow/browser-scope.js";

export type SiteCheckResult = "signed_in" | "login" | "mismatch";

export type SiteAvailability =
  | { available: true; origin: string }
  | { available: false; reason: string };

/**
 * Descriptor for a code-registered approved site (or a loopback-only test site).
 * Persisted settings can select a registered `siteId` but can never inject arbitrary URLs or routes.
 */
export interface SiteDescriptor {
  readonly siteId: string;
  readonly origin: string;
  /** A deployment may limit which identities the owner can select. */
  readonly accounts?: readonly string[];
  /** Static, server-rendered pages with explicit sign-in endpoints. */
  readonly staticHtml?: boolean;
  /** HTML names of read-only filters that a workflow can fill. */
  readonly filters?: readonly string[];
  /** Path opened when a new browser session starts (defaults to "/"). */
  readonly entryPath?: string;
  /** Explicit `"METHOD /path"` allowlist for interactive browsing & sign-in on this origin. */
  readonly allowedPaths?: readonly string[];
  /** Named routes reachable by scripted automation (routeName -> pathname). */
  readonly routes?: Readonly<Record<string, string>>;
  /** Optional query-string regex allowlist per named route. */
  readonly routeQueryPatterns?: Readonly<Record<string, RegExp>>;
  /** Optional pathname regex for downloadable documents on this origin. */
  readonly documentPattern?: RegExp;
  /** Custom session verification callback running against Playwright's context & page. */
  readonly verifySession?: (context: BrowserContext, page: Page, account: string) => Promise<SiteCheckResult>;
  /** Optional probe executed before activating an automation bound to this site. */
  readonly checkAvailability?: (signal?: AbortSignal) => Promise<SiteAvailability>;
  /** True for loopback-only test sites. */
  readonly testOnly?: boolean;
}

/** Concrete per-run session parameters passed to `openSession` / `BrowserFactory`. */
export interface SiteSessionConfig {
  readonly siteId: string;
  readonly account: string;
  readonly staticHtml?: boolean;
  readonly origin: string;
  readonly entryPath?: string;
  readonly allowedPaths?: readonly string[];
  readonly routes?: Readonly<Record<string, string>>;
  readonly routeQueryPatterns?: Readonly<Record<string, RegExp>>;
  readonly documentPattern?: RegExp;
  readonly verifySession?: (context: BrowserContext, page: Page, account: string) => Promise<SiteCheckResult>;
}

/** Canonical same-origin paths only. No encoded delimiters, dot segments, or protocol-relative URLs. */
export function isSitePath(value: string): boolean {
  return /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*\/?)?$/.test(value) && value.length <= 240;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);

/**
 * Validates that `value` is a bare origin (`https://...`, or loopback `http://127.0.0.1:<port>`
 * when `allowLoopbackHttp` is true) with no credentials, path, query, or fragment.
 */
export function validateSiteOrigin(value: string, options: { allowLoopbackHttp?: boolean } = {}): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.origin !== value || url.username || url.password) {
    throw new BrowserError("unsupported_provider");
  }
  if (url.protocol === "https:") return url;
  if (
    options.allowLoopbackHttp !== false &&
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.port !== ""
  ) {
    return url;
  }
  throw new BrowserError("unsupported_provider");
}

/** Classifies a URL against a site's approved routes and document pattern. */
export function classifySiteUrl(
  url: URL,
  config: Pick<SiteSessionConfig, "origin" | "routes" | "routeQueryPatterns" | "documentPattern">,
): { route: string } | { document: true } | null {
  if (url.origin !== config.origin || url.username || url.password || url.hash || !isSitePath(url.pathname)) return null;
  if (config.documentPattern && new RegExp(config.documentPattern).test(url.pathname) && !url.search) {
    return { document: true };
  }
  if (!config.routes) return null;
  for (const [name, pathname] of Object.entries(config.routes)) {
    if (pathname !== url.pathname) continue;
    const queryPattern = config.routeQueryPatterns?.[name];
    const queryOk = queryPattern ? new RegExp(queryPattern).test(url.search) : !url.search;
    if (queryOk) return { route: name };
  }
  return null;
}

/** Checks whether a browser request is permitted during interactive/login browsing. */
export function isAllowedSiteRequest(
  method: string,
  url: URL,
  config: Pick<SiteSessionConfig, "origin" | "allowedPaths">,
): boolean {
  if (url.origin !== config.origin || url.username || url.password || url.hash) return false;
  if (config.allowedPaths !== undefined) {
    return !url.search && config.allowedPaths.includes(`${method.toUpperCase()} ${url.pathname}`);
  }
  return method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
}

/**
 * Code-only registry of approved sites and test sites.
 * Persisted automation definitions reference a site by `siteId`; unregistered sites are refused.
 */
export class SiteRegistry {
  private readonly sites = new Map<string, SiteDescriptor>();

  register(descriptor: SiteDescriptor): void {
    if (!SITE_NAME.test(descriptor.siteId)) {
      throw new Error(`Invalid site identifier: ${descriptor.siteId}`);
    }
    if (this.sites.has(descriptor.siteId)) {
      throw new Error(`Duplicate site registration: ${descriptor.siteId}`);
    }
    const origin = validateSiteOrigin(descriptor.origin, { allowLoopbackHttp: descriptor.testOnly === true });
    if (descriptor.testOnly && origin.protocol !== "http:") throw new BrowserError("unsupported_provider");
    if (descriptor.entryPath !== undefined && !isSitePath(descriptor.entryPath)) {
      throw new Error("Site entryPath must start with '/' and be a canonical path");
    }
    if (Object.entries(descriptor.routes ?? {}).some(([name, path]) => !ROUTE_NAME.test(name) || !isSitePath(path)) ||
        descriptor.allowedPaths?.some((entry) => !/^(?:GET|HEAD|POST) /.test(entry) || !isSitePath(entry.slice(entry.indexOf(" ") + 1))) ||
        descriptor.accounts?.some((account) => !ACCOUNT_NAME.test(account))) {
      throw new BrowserError("unsupported_provider");
    }
    this.sites.set(descriptor.siteId, Object.freeze({
      ...descriptor,
      routes: descriptor.routes && Object.freeze({ ...descriptor.routes }),
      routeQueryPatterns: descriptor.routeQueryPatterns && Object.freeze({ ...descriptor.routeQueryPatterns }),
      allowedPaths: descriptor.allowedPaths && Object.freeze([...descriptor.allowedPaths]),
      accounts: descriptor.accounts && Object.freeze([...descriptor.accounts]),
      filters: descriptor.filters && Object.freeze([...descriptor.filters]),
    }));
  }

  /** Registers a loopback-only test site (`http://127.0.0.1:<port>`). */
  registerTestSite(descriptor: Omit<SiteDescriptor, "testOnly">): void {
    const url = validateSiteOrigin(descriptor.origin, { allowLoopbackHttp: true });
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
      throw new Error("Test sites must bind a loopback HTTP origin (127.0.0.1:<port>)");
    }
    this.register({ ...descriptor, testOnly: true });
  }

  get(siteId: string): SiteDescriptor | undefined {
    return this.sites.get(siteId);
  }

  require(siteId: string): SiteDescriptor {
    const site = this.sites.get(siteId);
    if (!site) throw new BrowserError("unsupported_provider");
    return site;
  }

  has(siteId: string): boolean {
    return this.sites.has(siteId);
  }

  list(): SiteDescriptor[] {
    return [...this.sites.values()];
  }

  /** Produces a concrete per-run session descriptor for `siteId` and `account`. */
  sessionConfig(siteId: string, account: string): SiteSessionConfig {
    const descriptor = this.require(siteId);
    if (!ACCOUNT_NAME.test(account) || (descriptor.accounts && !descriptor.accounts.includes(account))) {
      throw new BrowserError("account_mismatch");
    }
    return {
      siteId: descriptor.siteId,
      account,
      origin: descriptor.origin,
      ...(descriptor.staticHtml && { staticHtml: true }),
      entryPath: descriptor.entryPath,
      allowedPaths: descriptor.allowedPaths,
      routes: descriptor.routes,
      routeQueryPatterns: descriptor.routeQueryPatterns,
      documentPattern: descriptor.documentPattern,
      verifySession: descriptor.verifySession,
    };
  }

  /** Verifies that `siteId` is registered and reachable before activation. */
  async checkAvailability(siteId: string, signal?: AbortSignal): Promise<SiteAvailability> {
    const descriptor = this.sites.get(siteId);
    if (!descriptor) return { available: false, reason: "site_not_registered" };
    try {
      validateSiteOrigin(descriptor.origin, { allowLoopbackHttp: descriptor.testOnly === true });
    } catch {
      return { available: false, reason: "invalid_site_origin" };
    }
    if (!descriptor.checkAvailability) {
      return { available: true, origin: descriptor.origin };
    }
    try {
      const result = await descriptor.checkAvailability(signal);
      if (result.available && result.origin !== descriptor.origin) return { available: false, reason: "site_unavailable" };
      return result;
    } catch {
      return { available: false, reason: "site_unavailable" };
    }
  }
}
