import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config/env.js";
import {
  OAuthError,
  type OAuthService,
  type RegisterClientInput,
} from "../services/oauth.service.js";
import { errorMessage } from "../utils/text.js";

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function resolvePublicOrigin(req: FastifyRequest, config: AppConfig): string {
  if (config.TORO_PUBLIC_URL) {
    return config.TORO_PUBLIC_URL.replace(/\/+$/, "");
  }
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto =
    typeof protoHeader === "string" && protoHeader.trim()
      ? protoHeader.split(",")[0].trim()
      : "http";
  const hostHeader = req.headers["x-forwarded-host"] ?? req.headers.host;
  const host =
    typeof hostHeader === "string" && hostHeader.trim()
      ? hostHeader.split(",")[0].trim()
      : `${config.TORO_HOST}:${config.TORO_PORT}`;
  return `${proto}://${host}`;
}

function parseBasicAuth(req: FastifyRequest): { clientId?: string; clientSecret?: string } {
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.toLowerCase().startsWith("basic ")) {
    return {};
  }
  try {
    const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon === -1) return {};
    return {
      clientId: decodeURIComponent(decoded.slice(0, colon)),
      clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
    };
  } catch {
    return {};
  }
}

function renderConsentHtml(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  resource: string | null;
  codeChallenge: string;
  codeChallengeMethod: string;
  state?: string;
  errorMessage?: string;
  hasOwnerPassword: boolean;
}): string {
  const hiddenInputs = [
    ["response_type", "code"],
    ["client_id", params.clientId],
    ["redirect_uri", params.redirectUri],
    ["code_challenge", params.codeChallenge],
    ["code_challenge_method", params.codeChallengeMethod],
    ["scope", params.scope],
    ...(params.state ? [["state", params.state]] : []),
    ...(params.resource ? [["resource", params.resource]] : []),
  ]
    .map(
      ([k, v]) =>
        `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`
    )
    .join("\n        ");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Toro MCP</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0d1117; color: #e6edf3; min-height: 100vh;
      display: flex; align-items: center; justify-content: center; padding: 20px;
    }
    .card {
      width: 100%; max-width: 420px; background: #161b22; border: 1px solid #30363d;
      border-radius: 14px; padding: 28px; box-shadow: 0 12px 32px rgba(0,0,0,0.45);
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    .sub { color: #8b949e; font-size: 14px; margin: 0 0 20px; line-height: 1.45; }
    .meta {
      background: #0d1117; border: 1px solid #30363d; border-radius: 8px;
      padding: 12px 14px; font-size: 13px; margin-bottom: 18px;
    }
    .meta div { margin: 4px 0; word-break: break-all; }
    .meta strong { color: #c9d1d9; }
    .err {
      background: rgba(248,81,73,0.14); border: 1px solid #f85149; color: #ffa198;
      border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 16px;
    }
    label { display: block; font-size: 13px; margin-bottom: 6px; color: #c9d1d9; }
    input[type="password"] {
      width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px;
      border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 15px;
      margin-bottom: 18px;
    }
    .actions { display: flex; gap: 10px; }
    button {
      flex: 1; padding: 11px 14px; border-radius: 8px; font-size: 14px; font-weight: 600;
      cursor: pointer; border: none;
    }
    .approve { background: #238636; color: #fff; }
    .approve:hover { background: #2ea043; }
    .deny { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; }
    .deny:hover { background: #30363d; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize Toro MCP</h1>
    <p class="sub"><strong>${escapeHtml(params.clientName)}</strong> is requesting OAuth 2.1 access to your personal Toro server (Telegram, WhatsApp, Email, Second Brain, Codex &amp; MCP Hub).</p>
    <div class="meta">
      <div><strong>Client:</strong> ${escapeHtml(params.clientName)} (${escapeHtml(params.clientId)})</div>
      <div><strong>Scope:</strong> ${escapeHtml(params.scope)}</div>
      ${params.resource ? `<div><strong>Resource:</strong> ${escapeHtml(params.resource)}</div>` : ""}
      <div><strong>Redirect:</strong> ${escapeHtml(params.redirectUri)}</div>
    </div>
    ${params.errorMessage ? `<div class="err">${escapeHtml(params.errorMessage)}</div>` : ""}
    ${
      !params.hasOwnerPassword
        ? `<div class="err">Server misconfigured: set TORO_OAUTH_PASSWORD or TORO_API_KEY in .env before approving OAuth clients.</div>`
        : ""
    }
    <form method="POST" action="/oauth/authorize">
        ${hiddenInputs}
        <label for="password">Toro Owner Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" placeholder="Enter TORO_OAUTH_PASSWORD or TORO_API_KEY" required autofocus />
        <div class="actions">
          <button type="submit" name="decision" value="deny" class="deny" formnovalidate>Deny</button>
          <button type="submit" name="decision" value="approve" class="approve">Approve &amp; Connect</button>
        </div>
    </form>
  </div>
</body>
</html>`;
}

function sendOAuthError(reply: FastifyReply, err: unknown) {
  if (err instanceof OAuthError) {
    return reply
      .code(err.statusCode)
      .header("Cache-Control", "no-store")
      .send({
        error: err.oauthError,
        error_description: err.errorDescription,
      });
  }
  const message = errorMessage(err);
  return reply.code(400).header("Cache-Control", "no-store").send({
    error: "invalid_request",
    error_description: message,
  });
}

/** application/x-www-form-urlencoded: HTML forms, and OAuth 2.1 /authorize, /token and /revoke. */
export function registerFormParser(app: FastifyInstance): void {
  if (app.hasContentTypeParser("application/x-www-form-urlencoded")) return;
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      try {
        const parsed: Record<string, string> = {};
        const params = new URLSearchParams(typeof body === "string" ? body : body.toString("utf8"));
        for (const [k, v] of params.entries()) {
          parsed[k] = v;
        }
        done(null, parsed);
      } catch (err) {
        done(err as Error);
      }
    }
  );
}

export function registerOAuthRoutes(
  app: FastifyInstance,
  oauthService: OAuthService,
  config: AppConfig
): void {
  registerFormParser(app);

  // ---- RFC 9728 Protected Resource Metadata ----
  app.get("/.well-known/oauth-protected-resource", async (req) => {
    const origin = resolvePublicOrigin(req, config);
    return oauthService.getProtectedResourceMetadata(origin);
  });

  app.get("/.well-known/oauth-protected-resource/mcp", async (req) => {
    const origin = resolvePublicOrigin(req, config);
    return oauthService.getProtectedResourceMetadata(origin);
  });

  // ---- RFC 8414 Authorization Server Metadata (+ OpenID discovery alias) ----
  app.get("/.well-known/oauth-authorization-server", async (req) => {
    const origin = resolvePublicOrigin(req, config);
    return oauthService.getAuthorizationServerMetadata(origin);
  });

  app.get("/.well-known/openid-configuration", async (req) => {
    const origin = resolvePublicOrigin(req, config);
    return oauthService.getAuthorizationServerMetadata(origin);
  });

  // ---- RFC 7591 Dynamic Client Registration ----
  app.post<{ Body: RegisterClientInput }>("/oauth/register", async (req, reply) => {
    try {
      const registered = oauthService.registerClient(req.body ?? {});
      return reply.code(201).header("Cache-Control", "no-store").send(registered);
    } catch (err) {
      return sendOAuthError(reply, err);
    }
  });

  // ---- OAuth 2.1 Authorization Endpoint (GET consent screen) ----
  app.get<{
    Querystring: {
      response_type?: string;
      client_id?: string;
      redirect_uri?: string;
      code_challenge?: string;
      code_challenge_method?: string;
      scope?: string;
      state?: string;
      resource?: string;
    };
  }>("/oauth/authorize", async (req, reply) => {
    reply.header("Referrer-Policy", "no-referrer");
    try {
      const validated = oauthService.validateAuthorizeParams(req.query ?? {});
      const html = renderConsentHtml({
        clientName: validated.client.clientName,
        clientId: validated.client.clientId,
        redirectUri: validated.redirectUri,
        scope: validated.scope,
        resource: validated.resource,
        codeChallenge: validated.codeChallenge,
        codeChallengeMethod: validated.codeChallengeMethod,
        state: validated.state,
        hasOwnerPassword: Boolean(oauthService.getOwnerPassword()),
      });
      return reply
        .code(200)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Cache-Control", "no-store")
        .header("X-Frame-Options", "DENY")
        .send(html);
    } catch (err) {
      return sendOAuthError(reply, err);
    }
  });

  // ---- OAuth 2.1 Authorization Endpoint (POST approval/denial) ----
  app.post<{
    Body: {
      response_type?: string;
      client_id?: string;
      redirect_uri?: string;
      code_challenge?: string;
      code_challenge_method?: string;
      scope?: string;
      state?: string;
      resource?: string;
      password?: string;
      decision?: string;
    };
  }>("/oauth/authorize", async (req, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    const body = req.body ?? {};
    let validated;
    try {
      validated = oauthService.validateAuthorizeParams(body);
    } catch (err) {
      return sendOAuthError(reply, err);
    }

    if (body.decision === "deny") {
      const target = new URL(validated.redirectUri);
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", "Owner denied authorization");
      if (validated.state) target.searchParams.set("state", validated.state);
      return reply.redirect(target.toString());
    }

    if (!body.password || !oauthService.verifyOwnerPassword(body.password)) {
      const html = renderConsentHtml({
        clientName: validated.client.clientName,
        clientId: validated.client.clientId,
        redirectUri: validated.redirectUri,
        scope: validated.scope,
        resource: validated.resource,
        codeChallenge: validated.codeChallenge,
        codeChallengeMethod: validated.codeChallengeMethod,
        state: validated.state,
        errorMessage: "Invalid password. Enter your TORO_OAUTH_PASSWORD (or TORO_API_KEY).",
        hasOwnerPassword: Boolean(oauthService.getOwnerPassword()),
      });
      return reply
        .code(401)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("X-Frame-Options", "DENY")
        .send(html);
    }

    const code = oauthService.issueAuthorizationCode({
      client: validated.client,
      redirectUri: validated.redirectUri,
      codeChallenge: validated.codeChallenge,
      scope: validated.scope,
      resource: validated.resource,
    });

    const redirectUrl = new URL(validated.redirectUri);
    redirectUrl.searchParams.set("code", code);
    if (validated.state) {
      redirectUrl.searchParams.set("state", validated.state);
    }
    return reply.redirect(redirectUrl.toString());
  });

  // ---- OAuth 2.1 Token Endpoint (authorization_code & refresh_token) ----
  app.post<{
    Body: {
      grant_type?: string;
      code?: string;
      redirect_uri?: string;
      code_verifier?: string;
      refresh_token?: string;
      client_id?: string;
      client_secret?: string;
      resource?: string;
      scope?: string;
    };
  }>("/oauth/token", async (req, reply) => {
    try {
      const basic = parseBasicAuth(req);
      const body = req.body ?? {};
      const tokens = await oauthService.exchangeToken({
        grant_type: body.grant_type,
        code: body.code,
        redirect_uri: body.redirect_uri,
        code_verifier: body.code_verifier,
        refresh_token: body.refresh_token,
        client_id: basic.clientId ?? body.client_id,
        client_secret: basic.clientSecret ?? body.client_secret,
        resource: body.resource,
        scope: body.scope,
      });

      return reply
        .code(200)
        .header("Cache-Control", "no-store")
        .header("Pragma", "no-cache")
        .send(tokens);
    } catch (err) {
      return sendOAuthError(reply, err);
    }
  });

  // ---- RFC 7009 Token Revocation ----
  app.post<{ Body: { token?: string } }>("/oauth/revoke", async (req, reply) => {
    const token = req.body?.token;
    if (typeof token === "string" && token.trim()) {
      oauthService.revokeToken(token.trim());
    }
    return reply.code(200).header("Cache-Control", "no-store").send({ ok: true });
  });
}
