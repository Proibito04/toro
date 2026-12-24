import { isIP } from "node:net";
import { z } from "zod";
import type { Provider } from "../learning/provider.js";
import { sha256 } from "../shared/files.js";
import { classifySiteUrl, isSitePath, validateSiteOrigin, type SiteDescriptor } from "../shared/sites.js";
import { ACCOUNT_NAME, ROUTE_NAME, SITE_NAME } from "../workflow/browser-scope.js";

const path = z.string().refine(isSitePath);
const route = z.string().regex(ROUTE_NAME).refine((value) => !["prototype", "constructor"].includes(value));
const origin = z.string().refine((value) => {
  try {
    const { hostname } = validateSiteOrigin(value, { allowLoopbackHttp: false });
    return !isIP(hostname) && /^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,63}$/.test(hostname) &&
      !/\.(?:localhost|local|internal)$/.test(hostname);
  } catch {
    return false;
  }
});

/** Deployment configuration only. No credentials, JS, arbitrary regular expressions, or arbitrary locators. */
const site = z.object({
  siteId: z.string().regex(SITE_NAME),
  origin,
  accounts: z.array(z.string().regex(ACCOUNT_NAME)).min(1).max(32),
  accountSelector: z.string().regex(/^(?:[.#][A-Za-z][A-Za-z0-9_-]{0,62}|\[data-[a-z][a-z0-9_-]{0,56}\])$/).default("[data-account]"),
  routes: z.record(route, path),
  entryRoute: route,
  loginPaths: z.array(path).max(12).default([]),
  assets: z.array(path).max(64).default([]),
  filters: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)
    .refine((field) => !/pass|secret|auth|otp|card|token|key|code|pin|login|user|email/i.test(field))).max(12).default([]),
  documents: z.object({
    route,
    pathPrefix: path.refine((value) => value.length > 1 && value.endsWith("/")),
    numberPrefix: z.string().regex(/^[A-Z]{2,12}$/),
  }).strict().optional(),
}).strict().refine((value) => {
  const paths = Object.values(value.routes);
  return paths.length <= 32 && new Set(paths).size === paths.length &&
    Object.hasOwn(value.routes, value.entryRoute) &&
    (!value.documents || Object.hasOwn(value.routes, value.documents.route)) &&
    value.loginPaths.every((item) => !paths.includes(item) && !value.assets.includes(item)) &&
    [...paths, ...value.loginPaths, ...value.assets].every((item) => !/\.pdf$/i.test(item));
});

export type ApprovedSite = z.infer<typeof site>;
export const approvedSites = z.string().max(65536).transform((value, ctx) => {
  try {
    const parsed = z.array(site).max(24).parse(JSON.parse(value));
    if (new Set(parsed.map((item) => item.siteId)).size === parsed.length) return parsed;
  } catch {
    // Invalid settings may contain credentials. Do not copy any values into startup diagnostics.
  }
  ctx.addIssue({ code: "custom", message: "Invalid approved browser sites or duplicate site ID" });
  return z.NEVER;
});

/** Initial support is for same-origin, server-rendered portals with an exact visible account marker. */
export function approvedSiteDescriptor(config: ApprovedSite): SiteDescriptor {
  const { siteId, origin, accounts, accountSelector, entryRoute, routes, documents, loginPaths, assets, filters } = config;
  const descriptor: SiteDescriptor = {
    siteId, origin, accounts, routes, filters, staticHtml: true,
    entryPath: routes[entryRoute],
    allowedPaths: [
      ...Object.values(routes).map((value) => "GET " + value),
      ...assets.map((value) => "GET " + value),
      ...loginPaths.flatMap((value) => ["GET " + value, "POST " + value]),
    ],
    documentPattern: documents
      ? new RegExp("^" + documents.pathPrefix.replaceAll(".", "\\.") + "[A-Za-z0-9_-]{1,120}\\.pdf$")
      : undefined,
    async checkAvailability(signal) {
      const timeout = AbortSignal.timeout(8000);
      const response = await fetch(origin + routes[entryRoute], {
        method: "HEAD", redirect: "manual", credentials: "omit", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const location = response.headers.get("location");
      const next = location && URL.canParse(location, origin) ? new URL(location, origin) : null;
      const signIn = [301, 302, 303].includes(response.status) && next?.origin === origin &&
        !next.username && !next.password && !next.search && !next.hash && loginPaths.includes(next.pathname);
      return response.ok || signIn
        ? { available: true, origin }
        : { available: false, reason: "site_unavailable" };
    },
    async verifySession(_context, page, account) {
      const current = new URL(page.url());
      if (current.origin !== origin || current.username || current.password || current.search || current.hash) return "mismatch";
      if (loginPaths.includes(current.pathname)) return "login";
      const target = classifySiteUrl(current, descriptor);
      if (!target || !("route" in target) || !accounts.includes(account)) return "mismatch";
      const marker = page.locator(accountSelector);
      if (await marker.count() !== 1 || !(await marker.isVisible())) return "mismatch";
      const shown = await marker.innerText({ timeout: 3000 });
      return shown.trim() === account && current.href === page.url() ? "signed_in" : "mismatch";
    },
  };
  return descriptor;
}

export function approvedSiteProvider(config: ApprovedSite, descriptor: SiteDescriptor): Provider | undefined {
  const { documents } = config;
  if (!documents) return undefined;
  return {
    name: config.siteId,
    revision: "html-v1-" + sha256(Buffer.from(JSON.stringify(config))).slice(0, 20),
    routes: config.routes,
    entryRoute: config.entryRoute,
    discoveryRoute: documents.route,
    documentPattern: descriptor.documentPattern,
    account: config.accountSelector,
    identifier: "data-control",
    number: new RegExp("\\b" + documents.numberPrefix + "-[A-Za-z0-9-]{1,60}\\b", "g"),
    period: /\b20\d\d-(?:0[1-9]|1[0-2])\b/g,
    filters: {},
    async parseDocument(bytes, signal) {
      const { parseVerifiedPdf } = await import("../learning/pdf.js");
      return parseVerifiedPdf(bytes, config.siteId, signal);
    },
  };
}
