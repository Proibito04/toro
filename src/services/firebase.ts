import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/** The Android app these messages are for (android/app/build.gradle.kts) */
const ANDROID_PACKAGE = "it.toro.app";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TIMEOUT_MS = 15_000;

const serviceAccountSchema = z.object({
  type: z.literal("service_account"),
  project_id: z.string().min(1),
  client_email: z.string().min(1),
  private_key: z.string().min(1),
});
const androidConfigSchema = z.object({
  project_info: z.object({ project_number: z.string().min(1), project_id: z.string().min(1) }),
  client: z.array(z.object({
    client_info: z.object({
      mobilesdk_app_id: z.string().min(1),
      android_client_info: z.object({ package_name: z.string() }),
    }),
    api_key: z.array(z.object({ current_key: z.string().min(1) })).min(1),
  })),
});

/** What the app needs to receive messages. It gets this from Toro, so the APK contains no Firebase project. */
export interface FirebaseAppConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  senderId: string;
}

export interface FirebaseSetup {
  app: FirebaseAppConfig;
  clientEmail: string;
  privateKey: string;
}

/**
 * Reads the two files downloaded from the Firebase console: the service account key (Toro signs in
 * with it) and google-services.json. They are told apart by content, so any file name works.
 */
export function loadFirebaseSetup(dir: string): { setup: FirebaseSetup } | { problem: string } {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    // no folder: push was never set up
  }
  let account: z.infer<typeof serviceAccountSchema> | undefined;
  let app: FirebaseAppConfig | undefined;
  for (const name of names) {
    let json: unknown;
    try {
      json = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
    account ??= serviceAccountSchema.safeParse(json).data;
    const android = androidConfigSchema.safeParse(json).data;
    const client = android?.client.find((c) => c.client_info.android_client_info.package_name === ANDROID_PACKAGE);
    if (android && client) {
      app ??= {
        projectId: android.project_info.project_id,
        appId: client.client_info.mobilesdk_app_id,
        apiKey: client.api_key[0].current_key,
        senderId: android.project_info.project_number,
      };
    }
  }
  if (!account && !app) return { problem: `no Firebase files in ${dir}` };
  if (!account) return { problem: `the service account key is missing in ${dir}` };
  if (!app) return { problem: `google-services.json for ${ANDROID_PACKAGE} is missing in ${dir}` };
  if (account.project_id !== app.projectId) return { problem: `the files in ${dir} belong to two Firebase projects` };
  return { setup: { app, clientEmail: account.client_email, privateKey: account.private_key } };
}

export interface FirebaseMessage {
  /** Only opaque flags: Google can read them. The app asks Toro for the content. */
  data: Record<string, string>;
  /** Wakes a sleeping phone at once. Android expects a visible notification in return. */
  urgent: boolean;
  /** While the phone is off only the latest message with the same key is kept */
  collapseKey: string;
}

/** Firebase Cloud Messaging over its HTTP v1 API. */
export class FirebaseClient {
  private access: { token: string; expiresAt: number } | null = null;

  constructor(
    private readonly setup: FirebaseSetup,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now
  ) {}

  /** "gone" = this token will never work again (app removed, token replaced, other project). */
  async send(deviceToken: string, message: FirebaseMessage): Promise<"sent" | "gone"> {
    const res = await this.fetchFn(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.setup.app.projectId)}/messages:send`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${await this.accessToken()}`, "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            token: deviceToken,
            data: message.data,
            android: { priority: message.urgent ? "HIGH" : "NORMAL", ttl: "86400s", collapse_key: message.collapseKey },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }
    );
    if (res.ok) return "sent";
    if (res.status === 401) this.access = null;
    const { error } = (await res.json().catch(() => ({}))) as {
      error?: { status?: string; details?: Array<{ errorCode?: string }> };
    };
    const code = error?.details?.find((d) => d.errorCode)?.errorCode ?? error?.status;
    // The rest of the message never changes, so an invalid argument can only be the token
    if (code === "UNREGISTERED" || code === "SENDER_ID_MISMATCH" || code === "INVALID_ARGUMENT") return "gone";
    throw new Error(`Firebase refused the message (HTTP ${res.status}${code ? `, ${code}` : ""})`);
  }

  private async accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt > this.now()) return this.access.token;
    const iat = Math.floor(this.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
      iss: this.setup.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600,
    })}`;
    const signature = crypto.sign("RSA-SHA256", Buffer.from(unsigned), this.setup.privateKey).toString("base64url");
    const res = await this.fetchFn(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}`,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Google refused the Firebase service account key (HTTP ${res.status})`);
    const { access_token, expires_in } = (await res.json()) as { access_token: string; expires_in: number };
    // Renew a minute early
    this.access = { token: access_token, expiresAt: this.now() + (expires_in - 60) * 1000 };
    return access_token;
  }
}
