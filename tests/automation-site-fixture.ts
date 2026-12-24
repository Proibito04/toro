import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright";
import { vi } from "vitest";
import { z } from "zod";
import { BrowserError } from "../src/automations/browser/errors.js";
import type { SiteSession } from "../src/automations/browser/session.js";
import type { BrowserSession, Execution, Handler, Outcome } from "../src/automations/contracts.js";
import * as handlersModule from "../src/automations/handlers.js";
import { LearningStop, registerProvider, type DocumentIdentity, type Provider } from "../src/automations/learning/index.js";
import { NavigationStop } from "../src/automations/navigation/budget.js";
import { BrowserPilot } from "../src/automations/navigation/pilot.js";
import type { createAutomationRuntime } from "../src/automations/runtime.js";
import { claimArtifact, markArtifactArchived } from "../src/automations/shared/dedup.js";
import { sha256, writeAtomicPrivateFile } from "../src/automations/shared/files.js";
import type { SiteCheckResult, SiteDescriptor, SiteSessionConfig } from "../src/automations/shared/sites.js";
import { SupervisionStop } from "../src/automations/supervision/index.js";
import type { ToroDatabase } from "../src/db/client.js";

/** Neutral local test site identifier. */
export const SITE_ID = "test-site";

/** Synthetic first line for generated test PDFs. */
export const SITE_DOC_HEADER = "Toro test document v1";

/** Made-up accounts for local site tests. The second user exists to test account mismatch and isolation. */
export const SITE_ACCOUNTS: Record<string, string> = { demo: "DEMO-001", altro: "DEMO-002" };
export const SITE_LOGIN = { user: "demo", otherUser: "altro", password: "demo", code: "000000" } as const;

export interface SiteDocument {
  number: string;
  period: string;
  pdf: Buffer;
}

/**
 * Dynamic document catalog served at `/documents`. The server reads this object on every request,
 * so tests can modify layouts, controls, filters, or available documents between runs.
 */
export interface SiteCatalog {
  /** Documents in the order rendered by the page. */
  documents: SiteDocument[];
  /** Control that triggers a document download. Defaults to button "Download PDF". */
  control?: { kind: "button" | "link"; name: string };
  /** How documents are laid out. Defaults to "table". */
  layout?: "table" | "list";
  /** When true, hides documents until the period filter is selected and submitted. */
  filter?: boolean;
  /** Link text on `/account` leading to `/documents`. Defaults to "Documents". */
  menu?: string;
  /** Content rendered inside `<aside>`, outside the `<main>` region read by workflows. */
  aside?: string;
}

export type SiteOverride = (request: IncomingMessage, response: ServerResponse) => boolean;

export interface SiteServer {
  origin: string;
  /** Clears every active session on the server while leaving browser cookies untouched. */
  signOut(): void;
  close(): Promise<void>;
}

/** Builds a minimal valid one-page PDF with one printable ASCII line per entry. */
export function textPdf(lines: string[]): Buffer {
  const text = lines.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`).join("\n");
  const content = `BT\n/F1 12 Tf\n16 TL\n72 770 Td\n${text}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

/** Standard lines for a synthetic test document PDF. */
export function siteDocLines(opts: { account?: string; number?: string; period?: string; issued?: string } = {}): string[] {
  return [
    SITE_DOC_HEADER,
    "Document: statement",
    `Account: ${opts.account ?? "DEMO-001"}`,
    `Number: ${opts.number ?? "DOC-2026-0042"}`,
    `Period: ${opts.period ?? "2026-11"}`,
    `Issued: ${opts.issued ?? "2027-01-15"}`,
  ];
}

/** Generates a synthetic neutral document PDF. */
export function sitePdf(opts: { account?: string; number?: string; period?: string; issued?: string } = {}): Buffer {
  return textPdf(siteDocLines(opts));
}

/** Convenience helper to build a catalog entry with its matching synthetic PDF. */
export function siteDoc(number: string, period: string, account = "DEMO-001"): SiteDocument {
  return { number, period, pdf: sitePdf({ account, number, period }) };
}

/** Extracts the synthetic document number from a test PDF for readable test assertions. */
export const numberOf = (bytes: Buffer): string | undefined =>
  /Number: ([\w-]+)/.exec(bytes.toString("latin1"))?.[1];

/** Verifies PDF framing and parses synthetic neutral document identity fields. */
export function parseSiteDocument(bytes: Buffer, siteId = SITE_ID): DocumentIdentity {
  const raw = bytes.toString("latin1");
  if (!raw.startsWith("%PDF-") || !raw.trimEnd().endsWith("%%EOF")) {
    throw new LearningStop("pdf_truncated");
  }
  const account = /\(Account: ([^)]+)\)/.exec(raw)?.[1]?.trim();
  const number = /\(Number: ([^)]+)\)/.exec(raw)?.[1]?.trim();
  const period = /\(Period: ([^)]+)\)/.exec(raw)?.[1]?.trim();
  if (!account || !number || !period) {
    throw new LearningStop("invalid_document");
  }
  return { provider: siteId, account, number, period };
}

/** Three synthetic neutral documents sharing the same download button. */
export const exampleCatalog = (): SiteCatalog => ({
  documents: [
    siteDoc("DOC-2026-0042", "2026-11"),
    siteDoc("DOC-2026-0043", "2026-12"),
    siteDoc("DOC-2026-0041", "2026-10"),
  ],
});

const page = (body: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Test Portal</title>
<style>body{font:20px sans-serif;margin:32px}input,button{font:inherit;display:block;width:100%;box-sizing:border-box;margin:8px 0 20px;padding:12px}</style>
<h1>Test Portal</h1>${body}</html>`;

const LOGIN = page(`<form method="post" action="/login">
<label>Username<input name="user" autocomplete="off" autofocus></label>
<label>Password<input name="password" type="password" autocomplete="off"></label>
<button>Sign in</button></form><p>Test credentials: demo / demo. Code: 000000.</p>`);

const MFA = page(`<form method="post" action="/mfa">
<label>Code<input name="code" inputmode="numeric" autocomplete="off" autofocus></label>
<button>Verify</button></form>`);

const DIRECT_LINK = '<a data-document href="/document.pdf">Download document</a>';

const home = (account: string, body: string) =>
  page(`<p>Account <strong data-account>${account}</strong></p>${body}`);

/** Opaque download path for a catalog document. Reveals nothing about the document. */
const documentPath = ({ number }: SiteDocument) =>
  `/documents/${createHash("sha256").update(number).digest("hex").slice(0, 12)}.pdf`;

function catalogPage(account: string, catalog: SiteCatalog, period: string): string {
  const { kind, name } = catalog.control ?? { kind: "button", name: "Download PDF" };
  const shown = catalog.filter
    ? catalog.documents.filter((doc) => doc.period === period)
    : catalog.documents;
  const control = (doc: SiteDocument) =>
    kind === "link"
      ? `<a href="${documentPath(doc)}">${name}</a>`
      : `<form action="${documentPath(doc)}"><button>${name}</button></form>`;
  const rows =
    catalog.layout === "list"
      ? `<ul>${shown.map((doc) => `<li>${doc.number} <span>${doc.period}</span> ${control(doc)}</li>`).join("")}</ul>`
      : `<table><tr><th>Number</th><th>Period</th><th>Document</th></tr>${shown
          .map((doc) => `<tr><td>${doc.number}</td><td>${doc.period}</td><td>${control(doc)}</td></tr>`)
          .join("")}</table>`;
  const periods = [...new Set(catalog.documents.map((doc) => doc.period))].sort();
  const filter = `<form action="/documents"><label>Period<select name="period"><option value="">Choose</option>${periods
    .map((value) => `<option${value === period ? " selected" : ""}>${value}</option>`)
    .join("")}</select></label><button>Show</button></form>`;
  return home(
    account,
    `<main><h2>Documents</h2>${catalog.filter ? filter : ""}${rows}</main><aside>${catalog.aside ?? ""}</aside>`,
  );
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) throw new Error("Body too large");
  }
  return new URLSearchParams(body);
}

/**
 * Starts a neutral loopback HTTP test portal with password login, MFA verification, `/session`,
 * `/account`, direct `/document.pdf`, and an optional dynamic `/documents` catalog.
 */
export async function startSiteFixture(
  pdf: Buffer = sitePdf(),
  override?: SiteOverride,
  catalog?: SiteCatalog,
  rememberIn?: string,
): Promise<SiteServer> {
  const sessions = new Map<string, { account: string; verified: boolean }>();
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");
  if (rememberIn && existsSync(rememberIn)) {
    for (const [key, account] of JSON.parse(readFileSync(rememberIn, "utf8")) as [string, string][]) {
      sessions.set(key, { account, verified: true });
    }
  }
  const remember = () => {
    if (!rememberIn) return;
    const verified = [...sessions].flatMap(([key, session]) => (session.verified ? [[key, session.account]] : []));
    writeFileSync(rememberIn, JSON.stringify(verified), { mode: 0o600 });
  };
  let host = "";

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
    );
    const reply = (status: number, type: string, body: string | Buffer) =>
      void response.writeHead(status, { "Content-Type": type }).end(body);
    const redirect = (location: string) => void response.writeHead(303, { Location: location }).end();

    if (request.headers.host !== host) return reply(421, "text/plain", "");
    if (request.method === "POST" && request.headers.origin !== `http://${host}`) return reply(403, "text/plain", "");
    if (override?.(request, response)) return;

    const token = /(?:^|; )site_session=([^;]+)/.exec(request.headers.cookie ?? "")?.[1] ?? "";
    const session = sessions.get(hash(token));
    const start = (account: string, verified: boolean) => {
      sessions.delete(hash(token));
      const next = randomBytes(24).toString("base64url");
      sessions.set(hash(next), { account, verified });
      remember();
      response.setHeader(
        "Set-Cookie",
        `site_session=${next}; Path=/; HttpOnly; SameSite=Strict${rememberIn ? "; Max-Age=2592000" : ""}`,
      );
    };
    const url = new URL(request.url ?? "/", `http://${host}`);
    const doc = catalog?.documents.find((item) => documentPath(item) === url.pathname);
    if (catalog && request.method === "GET" && (url.pathname === "/documents" || doc)) {
      if (!session?.verified) return redirect("/login");
      if (doc) return reply(200, "application/pdf", doc.pdf);
      return reply(
        200,
        "text/html; charset=utf-8",
        catalogPage(session.account, catalog, url.searchParams.get("period") ?? ""),
      );
    }

    switch (`${request.method} ${request.url}`) {
      case "GET /":
        return redirect(session?.verified ? "/account" : "/login");
      case "GET /login":
        return reply(200, "text/html; charset=utf-8", LOGIN);
      case "POST /login": {
        const data = await readForm(request);
        const account = SITE_ACCOUNTS[data.get("user") ?? ""];
        if (!account || data.get("password") !== SITE_LOGIN.password) return redirect("/login");
        start(account, false);
        return redirect("/mfa");
      }
      case "GET /mfa":
        return session ? reply(200, "text/html; charset=utf-8", MFA) : redirect("/login");
      case "POST /mfa": {
        const data = await readForm(request);
        if (!session) return redirect("/login");
        if (data.get("code") !== SITE_LOGIN.code) return redirect("/mfa");
        start(session.account, true);
        return redirect("/account");
      }
      case "GET /session":
        return session?.verified
          ? reply(200, "application/json", JSON.stringify({ account: session.account }))
          : reply(401, "application/json", "{}");
      case "GET /account":
        return session?.verified
          ? reply(
              200,
              "text/html; charset=utf-8",
              home(session.account, catalog ? `<main><a href="/documents">${catalog.menu ?? "Documents"}</a></main>` : DIRECT_LINK),
            )
          : redirect("/login");
      case "GET /document.pdf":
        if (!session?.verified) return redirect("/login");
        response.setHeader("Content-Disposition", 'attachment; filename="document.pdf"');
        return reply(200, "application/pdf", pdf);
      default:
        return reply(404, "text/plain", "");
    }
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => response.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin: `http://${host}`,
    signOut: () => {
      sessions.clear();
      remember();
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Session verifier for `startSiteFixture`: queries `/session` with browser cookies without touching the page. */
export function verifySiteSession(origin: string) {
  return async (context: BrowserContext, _page: Page, account: string): Promise<SiteCheckResult> => {
    const response = await context.request.get(`${origin}/session`, { maxRedirects: 0, timeout: 10_000 });
    try {
      if (response.status() === 401) return "login";
      if (response.status() >= 500 || response.status() === 429) throw new BrowserError("portal_unavailable");
      const body = response.status() === 200 ? ((await response.json().catch(() => null)) as { account?: unknown } | null) : null;
      return body?.account === account ? "signed_in" : "mismatch";
    } finally {
      await response.dispose();
    }
  };
}

/** SiteDescriptor matching `startSiteFixture` for registration in `SiteRegistry`. */
export function siteDescriptor(origin: string, siteId = SITE_ID): Omit<SiteDescriptor, "testOnly"> {
  return {
    siteId,
    origin,
    entryPath: "/",
    allowedPaths: ["GET /", "GET /login", "POST /login", "GET /mfa", "POST /mfa", "GET /account"],
    routes: { account: "/account", documents: "/documents" },
    routeQueryPatterns: { documents: /^(\?(period=(\d{4}-\d{2})?)?)?$/ },
    documentPattern: /^\/(?:document\.pdf|documents\/[a-f0-9]{12}\.pdf)$/,
    verifySession: verifySiteSession(origin),
  };
}

/** Concrete `SiteSessionConfig` for opening `SiteSession` against `startSiteFixture`. */
export function siteSessionConfig(origin: string, account = "DEMO-001", siteId = SITE_ID): SiteSessionConfig {
  return { ...siteDescriptor(origin, siteId), account };
}

/** Workflow learning provider adapter matching `startSiteFixture`. */
export function siteProvider(siteId = SITE_ID, revision = "site-1"): Provider {
  return {
    name: siteId,
    revision,
    routes: { account: "/account", documents: "/documents" },
    entryRoute: "account",
    discoveryRoute: "documents",
    routeQueryPatterns: { documents: /^(\?(period=(\d{4}-\d{2})?)?)?$/ },
    documentPattern: /^\/documents\/[a-f0-9]{12}\.pdf$/,
    account: "[data-account]",
    identifier: "data-control",
    number: /\bDOC-\d{4}-\d{4}\b/g,
    period: /\b20\d{2}-(?:0[1-9]|1[0-2])\b/g,
    filters: { period: "billingPeriod" },
    parseDocument: async (bytes) => parseSiteDocument(bytes, siteId),
  };
}

/**
 * Scripted single-document download against `/account` -> `a[data-document]` (`/document.pdf`).
 * Preserves account checks, DOM checks, origin/path checks, and streamed PDF verification.
 */
export async function downloadDirectDocument(
  session: SiteSession,
  signal: AbortSignal,
  expectedAccount = "DEMO-001",
): Promise<Buffer> {
  return session.automate(signal, async (browser) => {
    await browser.goto("account");
    const state = await browser.check();
    if (state !== "signed_in") {
      throw new BrowserError(state === "login" ? "login_required" : "account_mismatch");
    }
    const shown = await browser.page.locator("[data-account]").allTextContents();
    const links = browser.page.locator("a[data-document]");
    if (
      browser.page.url() !== `${browser.origin}/account` ||
      shown.length !== 1 ||
      (await links.count()) !== 1
    ) {
      throw new BrowserError("layout_changed");
    }
    if (shown[0].trim() !== expectedAccount) {
      throw new BrowserError("account_mismatch");
    }
    const href = await links.getAttribute("href");
    const target = href && URL.canParse(href, browser.origin) ? new URL(href, browser.origin) : null;
    if (!target || target.origin !== browser.origin || target.pathname !== "/document.pdf") {
      throw new BrowserError("download_rejected");
    }
    const bytes = await browser.document(() => links.click({ timeout: 5_000 }), 15_000, () => {});
    if (!bytes) throw new BrowserError("download_rejected");
    return bytes;
  });
}

/** Attaches the scripted direct download adapter to a `SiteSession` (used by adapter-fallback learning tests). */
export function attachDirectDownload(
  session: SiteSession,
  expectedAccount = "DEMO-001",
): SiteSession & { download(signal: AbortSignal): Promise<Buffer> } {
  return Object.assign(session, {
    download: (signal: AbortSignal) => downloadDirectDocument(session, signal, expectedAccount),
  });
}

type RuntimeInstance = Awaited<ReturnType<typeof createAutomationRuntime>>;

export const siteDocumentParamsSchema = z
  .object({
    siteId: z.string().min(1).max(64),
    account: z.string().min(1).max(128),
    recipient: z.string().min(1).max(128).optional(),
  })
  .strict();

/**
 * Installs a neutral `site_doc` browser automation handler into the next `createAutomationRuntime()` call.
 * Call `bind(runtime)` right after `createAutomationRuntime()` resolves and before `runtime.start()`.
 */
export function prepareTestSiteHandler(options: {
  database: ToroDatabase;
  archiveRoot: string;
  siteId?: string;
  useLearning?: boolean;
}) {
  const siteId = options.siteId ?? SITE_ID;
  registerProvider(siteProvider(siteId));

  let boundRuntime: RuntimeInstance | undefined;
  let capturedPilot: BrowserPilot | undefined;

  const originalCallbacks = BrowserPilot.prototype.callbacks;
  const pilotSpy = vi.spyOn(BrowserPilot.prototype, "callbacks").mockImplementation(function (this: BrowserPilot) {
    capturedPilot = this;
    return originalCallbacks.call(this);
  });

  const handler: Handler = {
    name: "site_doc",
    version: 1,
    usesBrowser: true,
    triggers: ["manual", "cron"],
    schema: siteDocumentParamsSchema,
    async execute(ctx: Execution): Promise<Outcome> {
      const runtime = boundRuntime;
      if (!runtime?.logins) return { status: "review", result: "browser_unavailable" };
      const params = siteDocumentParamsSchema.parse(ctx.config.parameters);
      if (!runtime.sites.has(params.siteId)) return { status: "review", result: "unsupported_provider" };
      const site = runtime.sites.sessionConfig(params.siteId, params.account);

      let bytes: Buffer;
      try {
        const opened = await runtime.logins.open(ctx, site, async (session: BrowserSession) => {
          const siteSession = session as SiteSession;
          if (options.useLearning && runtime.learning && capturedPilot) {
            attachDirectDownload(siteSession, params.account);
            return capturedPilot.runLearnedDownload(ctx, siteSession);
          }
          return downloadDirectDocument(siteSession, ctx.signal, params.account);
        });
        if (opened.status === "waiting_for_login") {
          return { status: "waiting_for_login", result: "login_required" };
        }
        bytes = opened.value;
      } catch (error) {
        if (error instanceof SupervisionStop || error instanceof LearningStop) throw error;
        if (error instanceof NavigationStop) {
          return { status: "review", result: `navigation_${error.reason}` };
        }
        if (error instanceof BrowserError) {
          if (["portal_unavailable", "browser_busy", "browser_closed"].includes(error.code)) {
            return { status: "transient", result: error.code };
          }
          return { status: "review", result: error.code };
        }
        throw error;
      }

      ctx.guard();
      ctx.checkpoint("validate");
      const doc = parseSiteDocument(bytes, params.siteId);
      if (doc.account !== params.account) return { status: "review", result: "account_mismatch" };

      ctx.checkpoint("archive");
      const businessKey = `${params.siteId}:${params.account}:${doc.number}:${doc.period}`;
      const claim = claimArtifact(options.database.sqlite, {
        namespace: "site_doc",
        businessKey,
        contentHash: sha256(bytes),
        runId: ctx.run.id,
        metadata: { number: doc.number, period: doc.period },
      });
      if (claim.kind === "conflict") return { status: "review", result: "document_conflict" };
      if (claim.kind === "duplicate" && claim.row.runId !== ctx.run.id) {
        return { status: "succeeded", result: "duplicate_document" };
      }
      if (claim.kind === "claimed" || !claim.row.archivedAt) {
        writeAtomicPrivateFile(options.archiveRoot, join(options.archiveRoot, `${claim.id}.pdf`), bytes);
        markArtifactArchived(options.database.sqlite, claim.id);
      }

      ctx.checkpoint("propose");
      return runtime.approvals.propose(ctx, {
        namespace: "site_doc",
        businessKey,
        actionType: "send_whatsapp_message",
        payload: {
          to: params.recipient ?? "390000000001@s.whatsapp.net",
          text: `Document ${doc.number} (${doc.period}) archived.`,
        },
        previewText: `Document ${doc.number} (${doc.period})`,
      });
    },
  };

  const originalInstalledRegistry = handlersModule.installedRegistry;
  const registrySpy = vi
    .spyOn(handlersModule, "installedRegistry")
    .mockImplementationOnce((services) =>
      originalInstalledRegistry({
        ...services,
        handlers: [...(services?.handlers ?? []), handler],
      }),
    );

  return {
    handler,
    bind(runtime: RuntimeInstance, origin: string) {
      boundRuntime = runtime;
      if (!runtime.sites.has(siteId)) {
        runtime.sites.registerTestSite(siteDescriptor(origin, siteId));
      }
      pilotSpy.mockRestore();
      registrySpy.mockRestore();
    },
    restore() {
      pilotSpy.mockRestore();
      registrySpy.mockRestore();
    },
  };
}
