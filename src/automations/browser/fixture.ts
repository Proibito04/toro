import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { FIXTURE_HEADER, textPdf } from "../billing/fixture.js";

/** Made-up sign-ins. The second user exists to test a mismatched account. */
const USERS: Record<string, string> = { demo: "DEMO-001", altro: "DEMO-002" };
export const FIXTURE_LOGIN = { user: "demo", otherUser: "altro", password: "demo", code: "000000" } as const;

const page = (body: string) => `<!doctype html><html lang="it"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Portale di prova</title>
<style>body{font:20px sans-serif;margin:32px}input,button{font:inherit;display:block;width:100%;box-sizing:border-box;margin:8px 0 20px;padding:12px}</style>
<h1>Portale di prova</h1>${body}</html>`;

const LOGIN = page(`<form method="post" action="/login">
<label>Utente<input name="user" autocomplete="off" autofocus></label>
<label>Password<input name="password" type="password" autocomplete="off"></label>
<button>Accedi</button></form><p>Dati finti: demo, demo. Codice 000000.</p>`);
const MFA = page(`<form method="post" action="/mfa">
<label>Codice<input name="code" inputmode="numeric" autocomplete="off" autofocus></label>
<button>Conferma</button></form>`);
const OLD_LINK = '<a data-invoice href="/invoice.pdf">Scarica la bolletta</a>';
const home = (account: string, body: string) => page(`<p>Conto <strong data-account>${account}</strong></p>${body}`);

export interface FixtureBill { number: string; period: string; pdf: Buffer }
/**
 * A second version of the portal: a page with every bill instead of one link. The server reads this object on
 * every request, so a test changes the portal between two runs by changing its fields.
 */
export interface FixtureHistory {
  /** In the order the page shows them. */
  bills: FixtureBill[];
  /** The control that downloads a bill. Omitted = a button "Download PDF". */
  control?: { kind: "button" | "link"; name: string };
  /** How the bills are laid out. Omitted = table. */
  layout?: "table" | "list";
  /** Shows no bill until the owner chooses its period. */
  filter?: boolean;
  /** Name of the link from the account page. Omitted = "Bollette". */
  menu?: string;
  /** Shown next to the bills, outside the part of the page that Toro reads. */
  aside?: string;
}

/** Three synthetic bills with the same button, for a local demonstration. */
export const exampleHistory = (): FixtureHistory => ({
  bills: [["FX-2026-0042", "2026-11", "83.41"], ["FX-2026-0043", "2026-12", "91.10"], ["FX-2026-0041", "2026-10", "77.05"]]
    .map(([number, period, total]) => ({ number, period, pdf: textPdf([
      FIXTURE_HEADER, "Document: invoice", "Account: DEMO-001", `Number: ${number}`, `Period: ${period}`, "Due: 2027-01-15", `Total: EUR ${total}`,
    ]) })),
});

/** The address of a bill's document. It says nothing about the bill. */
const documentPath = ({ number }: FixtureBill) =>
  `/bills/${createHash("sha256").update(number).digest("hex").slice(0, 12)}.pdf`;

function historyPage(account: string, history: FixtureHistory, period: string): string {
  const { kind, name } = history.control ?? { kind: "button", name: "Download PDF" };
  const shown = history.filter ? history.bills.filter((bill) => bill.period === period) : history.bills;
  const control = (bill: FixtureBill) => kind === "link" ? `<a href="${documentPath(bill)}">${name}</a>`
    : `<form action="${documentPath(bill)}"><button>${name}</button></form>`;
  const rows = history.layout === "list"
    ? `<ul>${shown.map((bill) => `<li>${bill.number} <span>${bill.period}</span> ${control(bill)}</li>`).join("")}</ul>`
    : `<table><tr><th>Numero</th><th>Periodo</th><th>Documento</th></tr>${shown.map((bill) =>
      `<tr><td>${bill.number}</td><td>${bill.period}</td><td>${control(bill)}</td></tr>`).join("")}</table>`;
  const periods = [...new Set(history.bills.map((bill) => bill.period))].sort();
  const filter = `<form action="/bills"><label>Periodo<select name="period"><option value="">Scegli</option>${
    periods.map((value) => `<option${value === period ? " selected" : ""}>${value}</option>`).join("")
  }</select></label><button>Mostra</button></form>`;
  return home(account, `<main><h2>Bollette</h2>${history.filter ? filter : ""}${rows}</main><aside>${history.aside ?? ""}</aside>`);
}

async function form(request: IncomingMessage): Promise<URLSearchParams> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) throw new Error("Body too large");
  }
  return new URLSearchParams(body);
}

/**
 * A pretend provider on a random loopback port with a password, a second factor and a session-only cookie.
 * Tests can answer a request themselves by returning true from `override`. With `history` the portal has the page
 * with every bill, and its account page no longer has the link that the original download looks for.
 */
export async function startFixture(
  pdf: Buffer,
  override?: (request: IncomingMessage, response: ServerResponse) => boolean,
  history?: FixtureHistory,
  /**
   * A private file outside the repository. With it a completed sign-in survives both Chromium and this server,
   * like "remember me" on a real portal. The file holds a hash of each cookie, never the cookie.
   */
  rememberIn?: string,
): Promise<{ origin: string; signOut(): void; close(): Promise<void> }> {
  /** By the hash of their cookie. */
  const sessions = new Map<string, { account: string; verified: boolean }>();
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");
  if (rememberIn && existsSync(rememberIn)) {
    for (const [key, account] of JSON.parse(readFileSync(rememberIn, "utf8")) as [string, string][]) sessions.set(key, { account, verified: true });
  }
  const remember = () => {
    if (!rememberIn) return;
    const verified = [...sessions].flatMap(([key, session]) => session.verified ? [[key, session.account]] : []);
    writeFileSync(rememberIn, JSON.stringify(verified), { mode: 0o600 });
  };
  let host = "";

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'");
    const reply = (status: number, type: string, body: string | Buffer) =>
      void response.writeHead(status, { "Content-Type": type }).end(body);
    const redirect = (location: string) => void response.writeHead(303, { Location: location }).end();

    if (request.headers.host !== host) return reply(421, "text/plain", "");
    if (request.method === "POST" && request.headers.origin !== `http://${host}`) return reply(403, "text/plain", "");
    if (override?.(request, response)) return;

    const token = /(?:^|; )fixture_session=([^;]+)/.exec(request.headers.cookie ?? "")?.[1] ?? "";
    const session = sessions.get(hash(token));
    const start = (account: string, verified: boolean) => {
      sessions.delete(hash(token));
      const next = randomBytes(24).toString("base64url");
      sessions.set(hash(next), { account, verified });
      remember();
      // Without Expires or Max-Age the cookie ends with the browser.
      response.setHeader("Set-Cookie",
        `fixture_session=${next}; Path=/; HttpOnly; SameSite=Strict${rememberIn ? "; Max-Age=2592000" : ""}`);
    };
    const url = new URL(request.url ?? "/", `http://${host}`);
    const bill = history?.bills.find((item) => documentPath(item) === url.pathname);
    if (history && request.method === "GET" && (url.pathname === "/bills" || bill)) {
      if (!session?.verified) return redirect("/login");
      if (bill) return reply(200, "application/pdf", bill.pdf);
      return reply(200, "text/html; charset=utf-8", historyPage(session.account, history, url.searchParams.get("period") ?? ""));
    }

    switch (`${request.method} ${request.url}`) {
      case "GET /": return redirect(session?.verified ? "/account" : "/login");
      case "GET /login": return reply(200, "text/html; charset=utf-8", LOGIN);
      case "POST /login": {
        const data = await form(request);
        const account = USERS[data.get("user") ?? ""];
        if (!account || data.get("password") !== FIXTURE_LOGIN.password) return redirect("/login");
        start(account, false);
        return redirect("/mfa");
      }
      case "GET /mfa": return session ? reply(200, "text/html; charset=utf-8", MFA) : redirect("/login");
      case "POST /mfa": {
        const data = await form(request);
        if (!session) return redirect("/login");
        if (data.get("code") !== FIXTURE_LOGIN.code) return redirect("/mfa");
        start(session.account, true);
        return redirect("/account");
      }
      case "GET /session":
        return session?.verified
          ? reply(200, "application/json", JSON.stringify({ account: session.account }))
          : reply(401, "application/json", "{}");
      case "GET /account":
        return session?.verified ? reply(200, "text/html; charset=utf-8", home(session.account,
          history ? `<main><a href="/bills">${history.menu ?? "Bollette"}</a></main>` : OLD_LINK)) : redirect("/login");
      case "GET /invoice.pdf":
        if (!session?.verified) return redirect("/login");
        response.setHeader("Content-Disposition", 'attachment; filename="bolletta.pdf"');
        return reply(200, "application/pdf", pdf);
      default: return reply(404, "text/plain", "");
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
    /** Ends every session on the server. The browser keeps its cookie. */
    signOut: () => {
      sessions.clear();
      remember();
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
