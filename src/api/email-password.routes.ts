import type { FastifyInstance, FastifyReply } from "fastify";
import type { EmailPasswordLinks, PasswordSubmitResult } from "../services/email-password-links.js";
import { escapeHtml, registerFormParser } from "./oauth.routes.js";

const EXPIRED = "This link has expired. Send /password to Toro in Telegram for a new one.";

const PROBLEMS: Record<Exclude<PasswordSubmitResult["status"], "saved" | "expired">, string> = {
  refused: "The mail server refused this password. The old one was not changed.",
  unreachable: "The mail server does not answer, so the password could not be checked. Nothing was changed.",
  invalid: "Type the password.",
};

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; padding: 20px; min-height: 100vh; box-sizing: border-box; display: flex; align-items: center;
      justify-content: center; font-family: system-ui, sans-serif; background: #0d1117; color: #e6edf3;
    }
    main { width: 100%; max-width: 400px; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 20px; line-height: 1.45; color: #9da7b3; overflow-wrap: anywhere; }
    .problem { color: #ffa198; }
    label { display: block; margin-bottom: 6px; }
    input, button { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 8px; font-size: 16px; }
    input { margin-bottom: 16px; border: 1px solid #30363d; background: #161b22; color: inherit; }
    button { border: 0; background: #238636; color: #fff; font-weight: 600; }
  </style>
</head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body>
</html>`;
}

function formPage(account: { slug: string; emailAddress: string }, problem?: string): string {
  return page(`New password for ${account.slug}`, `
    <p>${escapeHtml(account.emailAddress)}</p>
    ${problem ? `<p class="problem" role="alert">${escapeHtml(problem)}</p>` : ""}
    <form method="POST">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="off" required autofocus />
      <button type="submit">Check and save</button>
    </form>
    <p style="margin-top:16px">Checking takes a few seconds. Gmail and some other providers need an app password here.</p>`);
}

/** The page behind the one-time links of EmailPasswordLinks: the link itself is the authorization. */
export function registerEmailPasswordRoutes(app: FastifyInstance, links: EmailPasswordLinks): void {
  registerFormParser(app);

  const send = (reply: FastifyReply, code: number, html: string) => reply
    .code(code)
    .header("Content-Type", "text/html; charset=utf-8")
    .header("Cache-Control", "no-store")
    .header("Referrer-Policy", "no-referrer")
    .header("X-Robots-Tag", "noindex")
    .header("Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
    .send(html);
  const expired = (reply: FastifyReply) => send(reply, 410, page("Link expired", `<p>${EXPIRED}</p>`));

  app.get<{ Params: { token: string } }>("/email-password/:token", async (req, reply) => {
    const account = links.account(req.params.token);
    return account ? send(reply, 200, formPage(account)) : expired(reply);
  });

  app.post<{ Params: { token: string }; Body: { password?: string } | null }>(
    "/email-password/:token",
    { bodyLimit: 4096 },
    async (req, reply) => {
      const { token } = req.params;
      const account = links.account(token);
      if (!account) return expired(reply);
      const result = await links.submit(token, String(req.body?.password ?? ""));
      if (result.status === "expired") return expired(reply);
      if (result.status !== "saved") {
        const problem = PROBLEMS[result.status];
        return links.account(token)
          ? send(reply, 422, formPage(account, problem))
          : send(reply, 422, page("Password not changed", `<p class="problem">${problem}</p><p>${EXPIRED}</p>`));
      }
      const works = result.imapOk && result.smtpOk ? "Toro can read and send mail again."
        : result.imapOk ? "Toro can read mail, but the sending server did not accept the login. Check /status in Telegram."
        : "Toro can send mail, but the reading server did not accept the login. Check /status in Telegram.";
      return send(reply, 200, page("Password saved", `<p>${works} You can close this page.</p>`));
    }
  );
}
