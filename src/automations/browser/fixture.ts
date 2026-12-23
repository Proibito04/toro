import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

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
const bill = (account: string) => page(`<p>Conto <strong data-account>${account}</strong></p>
<a data-invoice href="/invoice.pdf">Scarica la bolletta</a>`);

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
 * Tests can answer a request themselves by returning true from `override`.
 */
export async function startFixture(
  pdf: Buffer,
  override?: (request: IncomingMessage, response: ServerResponse) => boolean,
): Promise<{ origin: string; close(): Promise<void> }> {
  const sessions = new Map<string, { account: string; verified: boolean }>();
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
    const session = sessions.get(token);
    const start = (account: string, verified: boolean) => {
      sessions.delete(token);
      const next = randomBytes(24).toString("base64url");
      sessions.set(next, { account, verified });
      // Without Expires or Max-Age the cookie ends with the browser.
      response.setHeader("Set-Cookie", `fixture_session=${next}; Path=/; HttpOnly; SameSite=Strict`);
    };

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
        return session?.verified ? reply(200, "text/html; charset=utf-8", bill(session.account)) : redirect("/login");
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
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
