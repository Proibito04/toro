import { createHash, randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readPrivateFile, writePrivateFile } from "../../utils/private-file.js";
import { parseJson, readT3Body, T3Error, t3Fetch } from "./client.js";

/**
 * What Toro may do in T3. Only `full-access` may add projects and work in full-access threads, and
 * T3 gives it only for a pairing code with all four scopes.
 */
export const T3_ACCESS = "full-access";
export const T3_PAIRING_SCOPES = ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"];

/** Never opened: T3 hands the code back in the answer, and OAuth only needs the address to match. */
const REDIRECT_URI = "http://127.0.0.1/toro/t3/callback";

const sessionSchema = z.object({
  url: z.string(),
  accessToken: z.string().min(1),
  // Keep the token readable for revocation even when the expiry is damaged.
  expiresAt: z.string(),
});
export type T3Session = z.infer<typeof sessionSchema>;

export function t3SessionPath(): string {
  return join(homedir(), ".config", "toro", "t3", "session.json");
}

export interface T3AuthOptions {
  url: string;
  sessionFile?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Toro's sign-in to T3: OAuth with a one-time pairing code, kept in a file only Toro's user can read. */
export class T3Auth {
  private readonly file: string;

  constructor(private readonly options: T3AuthOptions) {
    this.file = options.sessionFile ?? t3SessionPath();
  }

  /** The saved sign-in, or null when Toro never signed in to this T3 server. */
  session(): T3Session | null {
    if (!existsSync(this.file)) return null;
    let session: T3Session;
    try {
      session = sessionSchema.parse(JSON.parse(readPrivateFile(this.file)));
    } catch {
      throw new T3Error("Toro's T3 sign-in file is damaged or readable by others. Run: npm run cli -- t3 connect", "signed_out");
    }
    // A token for one server is never sent to another
    return session.url === this.options.url ? session : null;
  }

  accessToken(): string {
    const session = this.session();
    if (!session) throw new T3Error("Toro is not signed in to T3. On the server run: npm run cli -- t3 connect", "signed_out");
    if (!(Date.parse(session.expiresAt) > Date.now())) {
      throw new T3Error("Toro's T3 sign-in has expired. On the server run: npm run cli -- t3 connect", "signed_out");
    }
    return session.accessToken;
  }

  /** Trades a pairing code (`t3 auth pairing create`) for a sign-in. T3 gives 30 days and no refresh. */
  async signIn(pairingCode: string): Promise<T3Session> {
    const resource = `${this.options.url}/mcp`;
    const client = await this.post("/oauth/mcp/register", { client_name: "Toro", redirect_uris: [REDIRECT_URI] }, z.object({ client_id: z.string() }));
    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(16).toString("base64url");
    const { redirectTo } = await this.post("/oauth/mcp/decision", {
      authorization: {
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: REDIRECT_URI,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        state,
        resource,
      },
      decision: { _tag: "pairing-code", access: T3_ACCESS, code: pairingCode.trim() },
    }, z.object({ redirectTo: z.string().url() }));
    const answer = new URL(redirectTo).searchParams;
    const code = answer.get("code");
    if (!code || answer.get("state") !== state) {
      throw new T3Error(answer.get("error_description") ?? "T3 did not approve the sign-in", "refused");
    }
    const token = await this.post("/oauth/mcp/token", new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
      code_verifier: verifier,
      resource,
    }), z.object({ access_token: z.string().min(1), expires_in: z.number().positive() }));

    const previous = this.previousToken();
    const session: T3Session = {
      url: this.options.url,
      accessToken: token.access_token,
      expiresAt: new Date(Date.now() + token.expires_in * 1000).toISOString(),
    };
    writePrivateFile(this.file, JSON.stringify(session));
    // Only after the new one is saved, so a failed renewal keeps the old sign-in
    if (previous) await this.revoke(previous).catch(() => undefined);
    return session;
  }

  /** Ends the sign-in in T3 and forgets it here. */
  async signOut(): Promise<boolean> {
    const token = this.previousToken();
    if (token) await this.revoke(token);
    rmSync(this.file, { force: true });
    return token !== null;
  }

  private previousToken(): string | null {
    try {
      return this.session()?.accessToken ?? null;
    } catch {
      return null;
    }
  }

  private async revoke(token: string): Promise<void> {
    const res = await t3Fetch(this.options, "/oauth/mcp/revoke", { method: "POST", body: new URLSearchParams({ token }) });
    await res.body?.cancel();
    if (!res.ok) throw new T3Error(`T3 could not end the sign-in (error ${res.status})`, "refused");
  }

  private async post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    const form = body instanceof URLSearchParams;
    const res = await t3Fetch(this.options, path, {
      method: "POST",
      ...(form ? {} : { headers: { "content-type": "application/json" } }),
      body: form ? body : JSON.stringify(body),
    });
    const parsedBody = parseJson(await readT3Body(this.options, res));
    const data =
      typeof parsedBody === "object" && parsedBody !== null && !Array.isArray(parsedBody)
        ? (parsedBody as Record<string, unknown>)
        : null;
    if (!res.ok) {
      const reason = data?.message ?? data?.error_description ?? data?.error;
      throw new T3Error(
        typeof reason === "string" ? reason : `T3 answered with error ${res.status}`,
        res.status >= 500 ? "unreachable" : "refused"
      );
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new T3Error("T3 sent an unexpected sign-in answer", "refused");
    return parsed.data;
  }
}
