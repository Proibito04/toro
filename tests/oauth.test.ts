import crypto from "node:crypto";
import { describe, expect, it, afterEach } from "vitest";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { OAuthService } from "../src/services/oauth.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createApiServer } from "../src/api/server.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

function makePkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

function formBody(obj: Record<string, string>): string {
  return new URLSearchParams(obj).toString();
}

describe("OAuth 2.1 Authorization Server (MCP Spec: RFC 9728, 8414, 7591, PKCE S256, Rotation)", () => {
  const publicOrigin = "https://toro.example.com:10000";
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  function setupApp() {
    database = createDatabase(":memory:");
    const config = loadConfig({
      TORO_DB_PATH: ":memory:",
      TORO_PUBLIC_URL: publicOrigin,
      TORO_API_KEY: "owner_secret_pw",
      TORO_OAUTH_ENABLED: "true",
    });
    const logger = createLogger("silent");
    const aiProvider: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: async () => ({
        action: "respond",
        thought: "",
        tool_calls: [],
        reply: "ok",
      }) as never,
    };

    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);
    const oauthService = new OAuthService(database, config, logger);
    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
    }));
    const brainService = new BrainService(
      config,
      aiProvider,
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      logger
    );

    const app = createApiServer(withOperations({
      config,
      logger,
      aiProvider,
      conversationService,
      memoryService,
      approvalService,
      emailService,
      codexService,
      brainService,
      toolRegistry,
      oauthService,
    }));

    return { app, oauthService };
  }

  it("completes full ChatGPT MCP OAuth 2.1 flow: discovery -> DCR -> PKCE authorize -> token -> /mcp -> replay protection", async () => {
    const { app } = setupApp();

    // 1. Unauthenticated /mcp returns 401 + WWW-Authenticate pointing to protected resource metadata
    const unauth = await app.inject({
      method: "POST",
      url: "/mcp",
      payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers["www-authenticate"]).toBe(
      `Bearer resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource"`
    );

    // 2. Discovery metadata
    const prm = await app.inject({ method: "GET", url: "/.well-known/oauth-protected-resource/mcp" });
    expect(prm.statusCode).toBe(200);
    expect(prm.json().resource).toBe(`${publicOrigin}/mcp`);
    expect(prm.json().authorization_servers).toEqual([publicOrigin]);

    const asm = await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" });
    expect(asm.statusCode).toBe(200);
    expect(asm.json().code_challenge_methods_supported).toEqual(["S256"]);
    expect(asm.json().issuer).toBe(publicOrigin);
    expect(asm.json().registration_endpoint).toBe(`${publicOrigin}/oauth/register`);

    const spec = await app.inject({ method: "GET", url: "/openapi.json" });
    expect(spec.json().servers[0].url).toBe(publicOrigin);

    // 3. Dynamic Client Registration (RFC 7591)
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const reg = await app.inject({
      method: "POST",
      url: "/oauth/register",
      payload: {
        client_name: "ChatGPT Connector",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      },
    });
    expect(reg.statusCode).toBe(201);
    const { client_id } = reg.json();
    expect(client_id).toMatch(/^toro_cli_/);

    // 4. GET /oauth/authorize rejects plain PKCE and renders HTML for S256
    const pkce = makePkce();
    const badPkce = await app.inject({
      method: "GET",
      url: `/oauth/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${pkce.challenge}&code_challenge_method=plain`,
    });
    expect(badPkce.statusCode).toBe(400);

    const consentPage = await app.inject({
      method: "GET",
      url: `/oauth/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${pkce.challenge}&code_challenge_method=S256&state=xyz123`,
    });
    expect(consentPage.statusCode).toBe(200);
    expect(consentPage.body).toContain("ChatGPT Connector");

    // 5. POST /oauth/authorize with wrong password -> 401
    const wrongPw = await app.inject({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: formBody({
        response_type: "code",
        client_id,
        redirect_uri: redirectUri,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "xyz123",
        decision: "approve",
        password: "wrong_password",
      }),
    });
    expect(wrongPw.statusCode).toBe(401);

    // 6. POST /oauth/authorize with decision=deny -> 302 error=access_denied
    const denied = await app.inject({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: formBody({
        response_type: "code",
        client_id,
        redirect_uri: redirectUri,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        state: "xyz123",
        decision: "deny",
      }),
    });
    expect(denied.statusCode).toBe(302);
    expect(denied.headers["cache-control"]).toBe("no-store");
    expect(denied.headers["referrer-policy"]).toBe("no-referrer");
    expect(denied.headers.location).toContain("error=access_denied");
    expect(denied.headers.location).toContain("state=xyz123");

    // 7. POST /oauth/authorize with valid password -> 302 with code
    const approved = await app.inject({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: formBody({
        response_type: "code",
        client_id,
        redirect_uri: redirectUri,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        scope: "mcp",
        state: "xyz123",
        decision: "approve",
        password: "owner_secret_pw",
      }),
    });
    expect(approved.statusCode).toBe(302);
    expect(approved.headers["cache-control"]).toBe("no-store");
    expect(approved.headers["referrer-policy"]).toBe("no-referrer");
    const redirected = new URL(String(approved.headers.location));
    expect(redirected.searchParams.get("state")).toBe("xyz123");
    const authCode = redirected.searchParams.get("code")!;
    expect(authCode).toMatch(/^toro_code_/);

    // 8. Wrong PKCE verifier fails
    const badVerifier = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: formBody({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: redirectUri,
        client_id,
        code_verifier: "not_the_right_verifier_00000000000000000000000",
      }),
    });
    expect(badVerifier.statusCode).toBe(400);
    expect(badVerifier.json().error).toBe("invalid_grant");

    // 9. Correct PKCE verifier mints access + refresh tokens
    const tokenRes = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: formBody({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: redirectUri,
        client_id,
        code_verifier: pkce.verifier,
      }),
    });
    expect(tokenRes.statusCode).toBe(200);
    expect(tokenRes.headers["cache-control"]).toBe("no-store");
    const { access_token, refresh_token } = tokenRes.json();
    expect(access_token).toMatch(/^toro_at_/);
    expect(refresh_token).toMatch(/^toro_rt_/);

    // 10. Authenticated /mcp call succeeds with OAuth Bearer token
    const mcpOk = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        authorization: `Bearer ${access_token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "chatgpt", version: "1.0.0" },
        },
      },
    });
    expect(mcpOk.statusCode).toBe(200);
    expect(mcpOk.body).toContain("toro-second-brain");

    // The REST API can approve and send: the token must not open it
    for (const url of ["/api/projects", "/api/actions", "/api/mobile/decisions", "/mcp/", "/%6dcp"]) {
      const refused = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${access_token}` } });
      expect([url, refused.statusCode]).toEqual([url, 403]);
    }

    // 11. Auth code replay -> rejected AND revokes issued token family!
    const replay = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: formBody({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: redirectUri,
        client_id,
        code_verifier: pkce.verifier,
      }),
    });
    expect(replay.statusCode).toBe(400);

    const revokedAfterReplay = await app.inject({
      method: "GET",
      url: "/mcp",
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(revokedAfterReplay.statusCode).toBe(401);

    await app.close();
  });

  it("keeps the approved grant on storage failure and never broadens it during rotation", async () => {
    const { app, oauthService } = setupApp();
    try {
      const redirectUri = "https://client.test/callback";
      const resource = publicOrigin + "/mcp";
      const { client_id } = oauthService.registerClient({ redirect_uris: [redirectUri] });
      const pkce = makePkce();
      const code = oauthService.issueAuthorizationCode({
        client: oauthService.getClient(client_id)!, redirectUri, resource,
        codeChallenge: pkce.challenge, scope: "mcp:read",
      });
      const initial = { client_id, code, redirect_uri: redirectUri, code_verifier: pkce.verifier, grant_type: "authorization_code" };
      const failInsert = () => database.sqlite.exec(`
        CREATE TRIGGER reject_token BEFORE INSERT ON oauth_tokens
        BEGIN SELECT RAISE(ABORT, 'no room'); END;
      `);
      const resume = () => database.sqlite.exec("DROP TRIGGER reject_token");
      failInsert();
      await expect(oauthService.exchangeToken(initial)).rejects.toMatchObject({ cause: { message: "no room" } });
      resume();
      expect(oauthService.listClients()[0].activeTokens).toBe(0);
      const pair = await oauthService.exchangeToken(initial);
      const refresh = { client_id, grant_type: "refresh_token", refresh_token: pair.refresh_token };
      await expect(oauthService.exchangeToken({ ...refresh, scope: "mcp:write" })).rejects.toMatchObject({ oauthError: "invalid_scope" });
      await expect(oauthService.exchangeToken({ ...refresh, resource: "https://other.test/mcp" })).rejects.toMatchObject({ oauthError: "invalid_grant" });
      failInsert();
      await expect(oauthService.exchangeToken(refresh)).rejects.toMatchObject({ cause: { message: "no room" } });
      resume();
      expect(oauthService.listClients()[0].activeTokens).toBe(2);
      const rotated = await oauthService.exchangeToken(refresh);
      expect(oauthService.validateAccessToken(rotated.access_token)).toMatchObject({ scope: "mcp:read", resource });
      expect(oauthService.listClients()[0].activeTokens).toBe(3);
      database.sqlite.exec(`
        CREATE TRIGGER reject_delete BEFORE DELETE ON oauth_clients
        BEGIN SELECT RAISE(ABORT, 'delete failed'); END;
      `);
      expect(() => oauthService.revokeClient(client_id)).toThrow(expect.objectContaining({ cause: expect.objectContaining({ message: "delete failed" }) }));
      expect(oauthService.listClients()[0].activeTokens).toBe(3);
      database.sqlite.exec("DROP TRIGGER reject_delete");
      expect(oauthService.revokeClient(client_id)).toBe(true);
      expect(database.sqlite.prepare("SELECT 1 FROM oauth_tokens WHERE client_id = ?").get(client_id)).toBeUndefined();
      expect(oauthService.revokeClient(client_id)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("rotates refresh tokens, detects refresh reuse, and supports RFC 7009 revocation", async () => {
    const { app, oauthService } = setupApp();

    // Register confidential client (HTTP Basic Auth)
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const reg = oauthService.registerClient({
      client_name: "Confidential Client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "client_secret_basic",
    });
    const basicHeader = `Basic ${Buffer.from(`${reg.client_id}:${reg.client_secret}`).toString("base64")}`;

    const pkce = makePkce();
    const client = oauthService.getClient(reg.client_id)!;
    const code = oauthService.issueAuthorizationCode({
      client,
      redirectUri,
      codeChallenge: pkce.challenge,
      scope: "mcp",
      resource: null,
    });

    const initial = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: {
        authorization: basicHeader,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: formBody({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: pkce.verifier,
      }),
    });
    expect(initial.statusCode).toBe(200);
    const t1 = initial.json();

    // Rotate refresh token
    const rotated = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: {
        authorization: basicHeader,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: formBody({
        grant_type: "refresh_token",
        refresh_token: t1.refresh_token,
      }),
    });
    expect(rotated.statusCode).toBe(200);
    const t2 = rotated.json();
    expect(t2.access_token).not.toBe(t1.access_token);
    expect(t2.refresh_token).not.toBe(t1.refresh_token);

    // New access token works
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/mcp",
          headers: { authorization: `Bearer ${t2.access_token}` },
        })
      ).statusCode
    ).toBe(405); // past the door: /mcp only takes POST

    // Reusing old refresh token triggers family revocation!
    const reuse = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: {
        authorization: basicHeader,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: formBody({
        grant_type: "refresh_token",
        refresh_token: t1.refresh_token,
      }),
    });
    expect(reuse.statusCode).toBe(400);

    // Even t2 access token is now revoked!
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/mcp",
          headers: { authorization: `Bearer ${t2.access_token}` },
        })
      ).statusCode
    ).toBe(401);

    // RFC 7009 revocation endpoint
    const revRes = await app.inject({
      method: "POST",
      url: "/oauth/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: formBody({ token: t2.refresh_token }),
    });
    expect(revRes.statusCode).toBe(200);

    await app.close();
  });
});
