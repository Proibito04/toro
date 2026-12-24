import crypto from "node:crypto";
import { and, count, desc, eq, gt } from "drizzle-orm";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import { oauthAuthCodes, oauthClients, oauthTokens } from "../db/schema.js";
import { safeJsonParse } from "../utils/ids.js";
import type { Logger } from "../utils/logger.js";

export const SUPPORTED_SCOPES = ["mcp", "mcp:read", "mcp:write"] as const;
const AUTH_CODE_TTL_SEC = 300; // 5 minutes

export class OAuthError extends Error {
  constructor(
    public readonly oauthError:
      | "invalid_request"
      | "invalid_client"
      | "invalid_grant"
      | "unauthorized_client"
      | "unsupported_grant_type"
      | "invalid_scope"
      | "access_denied"
      | "invalid_client_metadata",
    public readonly errorDescription: string,
    public readonly statusCode: number = 400
  ) {
    super(errorDescription);
  }
}

export interface RegisterClientInput {
  client_name?: string;
  redirect_uris?: string[];
  grant_types?: string[];
  response_types?: string[];
  token_endpoint_auth_method?: string;
  scope?: string;
}

export interface RegisteredClientResponse {
  client_id: string;
  client_secret?: string;
  client_id_issued_at: number;
  client_secret_expires_at?: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  scope: string;
}

export interface OAuthClientRecord {
  clientId: string;
  clientSecretHash: string | null;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: string;
  scope: string;
  createdAt: number;
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface ValidatedAccessToken {
  clientId: string;
  clientName: string;
  scope: string;
  resource: string | null;
  expiresAt: number;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("base64url");
}

function randomToken(prefix: string, bytes: number = 32): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString("base64url")}`;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedRedirectUri(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.hash) return false; // OAuth 2.1 forbids fragments in redirect_uri
    if (u.protocol === "https:") return true;
    if (
      u.protocol === "http:" &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class OAuthService {
  private onGrantCallback: ((info: { clientName: string; clientId: string; scope: string }) => Promise<void>) | null =
    null;

  constructor(
    private readonly database: ToroDatabase,
    private readonly config: AppConfig,
    private readonly logger: Logger
  ) {}

  setOnGrantNotifier(
    fn: (info: { clientName: string; clientId: string; scope: string }) => Promise<void>
  ): void {
    this.onGrantCallback = fn;
  }

  isEnabled(): boolean {
    return this.config.TORO_OAUTH_ENABLED;
  }

  getOwnerPassword(): string | null {
    return this.config.TORO_OAUTH_PASSWORD || this.config.TORO_API_KEY || null;
  }

  verifyOwnerPassword(provided: string): boolean {
    const expected = this.getOwnerPassword();
    if (!expected) return false;
    return timingSafeEqualStr(provided, expected);
  }

  // ---- Metadata (RFC 9728 & RFC 8414) ----

  getProtectedResourceMetadata(origin: string) {
    const base = origin.replace(/\/+$/, "");
    return {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: [...SUPPORTED_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "Toro Personal Life & Aggregated MCP Hub",
    };
  }

  getAuthorizationServerMetadata(origin: string) {
    const base = origin.replace(/\/+$/, "");
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "client_secret_basic",
      ],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [...SUPPORTED_SCOPES],
    };
  }

  // ---- Dynamic Client Registration (RFC 7591) ----

  registerClient(input: RegisterClientInput): RegisteredClientResponse {
    const redirectUris = Array.isArray(input.redirect_uris) ? input.redirect_uris : [];
    if (redirectUris.length === 0 || !redirectUris.every((u) => typeof u === "string" && isAllowedRedirectUri(u))) {
      throw new OAuthError(
        "invalid_client_metadata",
        "redirect_uris must be a non-empty array of valid https:// (or localhost) URLs without fragments"
      );
    }

    const authMethod = input.token_endpoint_auth_method ?? "none";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(authMethod)) {
      throw new OAuthError(
        "invalid_client_metadata",
        `Unsupported token_endpoint_auth_method: ${authMethod}`
      );
    }

    const grantTypes =
      Array.isArray(input.grant_types) && input.grant_types.length > 0
        ? input.grant_types
        : ["authorization_code", "refresh_token"];
    const allowedGrants = new Set(["authorization_code", "refresh_token"]);
    if (!grantTypes.every((g) => allowedGrants.has(g))) {
      throw new OAuthError("invalid_client_metadata", "Unsupported grant_types requested");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const clientId = randomToken("toro_cli", 16);
    const clientSecret = authMethod === "none" ? undefined : randomToken("toro_sec", 24);
    const clientName = (input.client_name ?? "MCP Client").trim().slice(0, 120) || "MCP Client";
    const scope = (input.scope ?? "mcp").trim() || "mcp";

    this.database.db
      .insert(oauthClients)
      .values({
        clientId,
        clientSecretHash: clientSecret ? sha256Hex(clientSecret) : null,
        clientName,
        redirectUrisJson: JSON.stringify(redirectUris),
        grantTypesJson: JSON.stringify(grantTypes),
        tokenEndpointAuthMethod: authMethod,
        scope,
        createdAt: nowSec,
      })
      .run();

    this.logger.info({ clientId, clientName, authMethod }, "Registered OAuth 2.1 client");

    return {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: nowSec,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: ["code"],
      token_endpoint_auth_method: authMethod,
      scope,
    };
  }

  getClient(clientId: string): OAuthClientRecord | null {
    const row = this.database.db
      .select()
      .from(oauthClients)
      .where(eq(oauthClients.clientId, clientId))
      .get();
    if (!row) return null;
    return {
      clientId: row.clientId,
      clientSecretHash: row.clientSecretHash,
      clientName: row.clientName,
      redirectUris: safeJsonParse<string[]>(row.redirectUrisJson, []),
      grantTypes: safeJsonParse<string[]>(row.grantTypesJson, []),
      tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
      scope: row.scope,
      createdAt: row.createdAt,
    };
  }

  listClients(): Array<Omit<OAuthClientRecord, "clientSecretHash"> & { activeTokens: number }> {
    const nowSec = Math.floor(Date.now() / 1000);
    const rows = this.database.db
      .select({ client: oauthClients, activeTokens: count(oauthTokens.tokenHash) })
      .from(oauthClients)
      .leftJoin(oauthTokens, and(eq(oauthTokens.clientId, oauthClients.clientId),
        eq(oauthTokens.revoked, 0), gt(oauthTokens.expiresAt, nowSec)))
      .groupBy(oauthClients.clientId)
      .orderBy(desc(oauthClients.createdAt))
      .all();

    return rows.map(({ client: row, activeTokens }) => {
      return {
        clientId: row.clientId,
        clientName: row.clientName,
        redirectUris: safeJsonParse<string[]>(row.redirectUrisJson, []),
        grantTypes: safeJsonParse<string[]>(row.grantTypesJson, []),
        tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
        scope: row.scope,
        createdAt: row.createdAt,
        activeTokens,
      };
    });
  }

  revokeClient(clientId: string): boolean {
    this.database.db
      .update(oauthTokens)
      .set({ revoked: 1 })
      .where(eq(oauthTokens.clientId, clientId))
      .run();
    const res = this.database.db
      .delete(oauthClients)
      .where(eq(oauthClients.clientId, clientId))
      .run();
    return res.changes > 0;
  }

  // ---- Authorization Code Issuance (PKCE S256 Mandatory) ----

  validateAuthorizeParams(params: {
    response_type?: string;
    client_id?: string;
    redirect_uri?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    scope?: string;
    state?: string;
    resource?: string;
  }): {
    client: OAuthClientRecord;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    scope: string;
    state?: string;
    resource: string | null;
  } {
    if (!params.client_id) {
      throw new OAuthError("invalid_request", "Missing required parameter: client_id");
    }
    const client = this.getClient(params.client_id);
    if (!client) {
      throw new OAuthError("invalid_client", `Unknown client_id: ${params.client_id}`);
    }

    const redirectUri = params.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : "");
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      throw new OAuthError("invalid_request", "redirect_uri is missing or not registered for this client");
    }

    if (params.response_type !== "code") {
      throw new OAuthError("invalid_request", "Only response_type=code is supported");
    }

    if (!params.code_challenge || params.code_challenge.length < 43 || params.code_challenge.length > 128) {
      throw new OAuthError("invalid_request", "PKCE code_challenge (43-128 chars) is required by OAuth 2.1");
    }

    const method = params.code_challenge_method ?? "";
    if (method !== "S256") {
      throw new OAuthError("invalid_request", "Only code_challenge_method=S256 is supported by OAuth 2.1");
    }

    const requestedScope = (params.scope ?? client.scope ?? "mcp").trim() || "mcp";

    return {
      client,
      redirectUri,
      codeChallenge: params.code_challenge,
      codeChallengeMethod: "S256",
      scope: requestedScope,
      state: params.state,
      resource: params.resource?.trim() || null,
    };
  }

  issueAuthorizationCode(params: {
    client: OAuthClientRecord;
    redirectUri: string;
    codeChallenge: string;
    scope: string;
    resource: string | null;
  }): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const code = randomToken("toro_code", 24);
    const familyId = randomToken("fam", 12);

    this.database.db
      .insert(oauthAuthCodes)
      .values({
        codeHash: sha256Hex(code),
        clientId: params.client.clientId,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        codeChallengeMethod: "S256",
        scope: params.scope,
        resource: params.resource,
        familyId,
        used: 0,
        expiresAt: nowSec + AUTH_CODE_TTL_SEC,
        createdAt: nowSec,
      })
      .run();

    return code;
  }

  // ---- Token Exchange (authorization_code & refresh_token) ----

  async exchangeToken(params: {
    grant_type?: string;
    code?: string;
    redirect_uri?: string;
    code_verifier?: string;
    refresh_token?: string;
    client_id?: string;
    client_secret?: string;
    resource?: string;
    scope?: string;
  }): Promise<TokenResponse> {
    const grantType = params.grant_type;
    if (grantType === "authorization_code") {
      return this.handleAuthorizationCodeGrant(params);
    }
    if (grantType === "refresh_token") {
      return this.handleRefreshTokenGrant(params);
    }
    throw new OAuthError("unsupported_grant_type", `Unsupported grant_type: ${grantType ?? ""}`);
  }

  private async handleAuthorizationCodeGrant(params: {
    code?: string;
    redirect_uri?: string;
    code_verifier?: string;
    client_id?: string;
    client_secret?: string;
    resource?: string;
  }): Promise<TokenResponse> {
    if (!params.code || !params.code_verifier || !params.redirect_uri) {
      throw new OAuthError(
        "invalid_request",
        "code, redirect_uri, and code_verifier are required for authorization_code grant"
      );
    }

    const codeHash = sha256Hex(params.code);
    const row = this.database.db
      .select()
      .from(oauthAuthCodes)
      .where(eq(oauthAuthCodes.codeHash, codeHash))
      .get();

    if (!row) {
      throw new OAuthError("invalid_grant", "Invalid authorization code");
    }

    // OAuth 2.1 replay detection: reusing an already-used code revokes all tokens from its family
    if (row.used !== 0) {
      this.revokeFamily(row.familyId);
      this.logger.warn({ clientId: row.clientId, familyId: row.familyId }, "OAuth auth code replay detected; revoked token family");
      throw new OAuthError("invalid_grant", "Authorization code has already been used");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (row.expiresAt <= nowSec) {
      throw new OAuthError("invalid_grant", "Authorization code expired");
    }

    const clientId = params.client_id ?? row.clientId;
    const client = this.authenticateClient(clientId, params.client_secret);

    if (client.clientId !== row.clientId) {
      throw new OAuthError("invalid_grant", "Authorization code was not issued to this client");
    }
    if (params.redirect_uri !== row.redirectUri) {
      throw new OAuthError("invalid_grant", "redirect_uri mismatch");
    }

    // Verify PKCE S256
    const computedChallenge = sha256Base64Url(params.code_verifier);
    if (!timingSafeEqualStr(computedChallenge, row.codeChallenge)) {
      throw new OAuthError("invalid_grant", "PKCE code_verifier verification failed");
    }

    const tokens = this.exchangeGrant(row, params.resource, () => this.database.sqlite
      .prepare("UPDATE oauth_auth_codes SET used = 1 WHERE code_hash = ? AND used = 0")
      .run(codeHash).changes);

    this.logger.info(
      { clientId: client.clientId, clientName: client.clientName, scope: row.scope },
      "Issued OAuth 2.1 token pair"
    );

    if (this.onGrantCallback) {
      void this.onGrantCallback({
        clientName: client.clientName,
        clientId: client.clientId,
        scope: row.scope,
      }).catch(() => undefined);
    }

    return tokens;
  }

  private handleRefreshTokenGrant(params: {
    refresh_token?: string;
    client_id?: string;
    client_secret?: string;
    scope?: string;
    resource?: string;
  }): TokenResponse {
    if (!params.refresh_token) {
      throw new OAuthError("invalid_request", "Missing required parameter: refresh_token");
    }

    const tokenHash = sha256Hex(params.refresh_token);
    const row = this.database.db
      .select()
      .from(oauthTokens)
      .where(and(eq(oauthTokens.tokenHash, tokenHash), eq(oauthTokens.tokenType, "refresh")))
      .get();

    if (!row) {
      throw new OAuthError("invalid_grant", "Invalid refresh token");
    }

    // OAuth 2.1 refresh-token reuse detection: revokes the whole token family
    if (row.revoked !== 0) {
      this.revokeFamily(row.familyId);
      this.logger.warn(
        { clientId: row.clientId, familyId: row.familyId },
        "OAuth refresh token reuse detected; revoked entire token family"
      );
      throw new OAuthError("invalid_grant", "Refresh token has been revoked or already rotated");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (row.expiresAt <= nowSec) {
      throw new OAuthError("invalid_grant", "Refresh token expired");
    }

    const clientId = params.client_id ?? row.clientId;
    const client = this.authenticateClient(clientId, params.client_secret);
    if (client.clientId !== row.clientId) {
      throw new OAuthError("invalid_grant", "Refresh token does not belong to this client");
    }

    const scope = params.scope?.trim() || row.scope;
    const granted = new Set(row.scope.split(/\s+/));
    if (scope.split(/\s+/).some(value => !granted.has(value))) {
      throw new OAuthError("invalid_scope", "Refresh cannot extend the approved scope");
    }
    return this.exchangeGrant({ ...row, scope }, params.resource, () => this.database.sqlite
      .prepare("UPDATE oauth_tokens SET revoked = 1 WHERE token_hash = ? AND revoked = 0")
      .run(tokenHash).changes);
  }

  /** Consumption and issuance must commit together, including across daemon processes. */
  private exchangeGrant(
    grant: { clientId: string; scope: string; resource: string | null; familyId: string },
    requestedResource: string | undefined,
    consume: () => number,
  ): TokenResponse {
    const resource = requestedResource?.trim() || grant.resource;
    if (grant.resource && resource !== grant.resource) {
      throw new OAuthError("invalid_grant", "Resource differs from the approved resource");
    }
    const tokens = this.database.sqlite.transaction(() => {
      if (consume() === 1) return this.mintTokenPair({ ...grant, resource });
      // Commit the replay revocation before reporting the error.
      this.revokeFamily(grant.familyId);
      return null;
    }).immediate();
    if (!tokens) throw new OAuthError("invalid_grant", "Grant already consumed");
    return tokens;
  }

  private authenticateClient(clientId: string, clientSecret?: string): OAuthClientRecord {
    const client = this.getClient(clientId);
    if (!client) {
      throw new OAuthError("invalid_client", "Unknown client_id", 401);
    }

    if (client.clientSecretHash) {
      if (!clientSecret || !timingSafeEqualStr(sha256Hex(clientSecret), client.clientSecretHash)) {
        throw new OAuthError("invalid_client", "Invalid client_secret", 401);
      }
    }
    return client;
  }

  private mintTokenPair(params: {
    clientId: string;
    scope: string;
    resource: string | null;
    familyId: string;
  }): TokenResponse {
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = randomToken("toro_at", 32);
    const refreshToken = randomToken("toro_rt", 32);
    const accessTtl = this.config.TORO_OAUTH_ACCESS_TOKEN_TTL_SEC;
    const refreshTtl = this.config.TORO_OAUTH_REFRESH_TOKEN_TTL_SEC;

    this.database.db
      .insert(oauthTokens)
      .values([
        {
          tokenHash: sha256Hex(accessToken),
          tokenType: "access",
          clientId: params.clientId,
          scope: params.scope,
          resource: params.resource,
          familyId: params.familyId,
          revoked: 0,
          expiresAt: nowSec + accessTtl,
          createdAt: nowSec,
        },
        {
          tokenHash: sha256Hex(refreshToken),
          tokenType: "refresh",
          clientId: params.clientId,
          scope: params.scope,
          resource: params.resource,
          familyId: params.familyId,
          revoked: 0,
          expiresAt: nowSec + refreshTtl,
          createdAt: nowSec,
        },
      ])
      .run();

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: refreshToken,
      scope: params.scope,
    };
  }

  // ---- Access Token Validation & Revocation (RFC 7009) ----

  validateAccessToken(token: string): ValidatedAccessToken | null {
    if (!token || !token.startsWith("toro_at_")) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    const tokenHash = sha256Hex(token);

    const row = this.database.db
      .select()
      .from(oauthTokens)
      .where(and(eq(oauthTokens.tokenHash, tokenHash), eq(oauthTokens.tokenType, "access")))
      .get();

    if (!row || row.revoked !== 0 || row.expiresAt <= nowSec) {
      return null;
    }

    const client = this.getClient(row.clientId);
    return {
      clientId: row.clientId,
      clientName: client?.clientName ?? row.clientId,
      scope: row.scope,
      resource: row.resource,
      expiresAt: row.expiresAt,
    };
  }

  revokeToken(token: string): void {
    if (!token) return;
    const tokenHash = sha256Hex(token);
    const row = this.database.db
      .select()
      .from(oauthTokens)
      .where(eq(oauthTokens.tokenHash, tokenHash))
      .get();

    if (!row) return;
    if (row.tokenType === "refresh") {
      this.revokeFamily(row.familyId);
    } else {
      this.database.db
        .update(oauthTokens)
        .set({ revoked: 1 })
        .where(eq(oauthTokens.tokenHash, tokenHash))
        .run();
    }
  }

  revokeFamily(familyId: string): void {
    this.database.db
      .update(oauthTokens)
      .set({ revoked: 1 })
      .where(eq(oauthTokens.familyId, familyId))
      .run();
  }
}
