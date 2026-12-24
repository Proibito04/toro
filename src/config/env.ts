import { config as loadDotenv } from "dotenv";
import path from "node:path";
import os from "node:os";
import { z } from "zod";
import { approvedSites } from "../automations/browser/sites.js";
import { overrides as navigationOverrides } from "../automations/navigation/budget.js";

// A developer's private account configuration must stay out of test workers.
if (!process.env.VITEST) loadDotenv();

const emptyToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), schema);

const boolString = z.preprocess((v) => {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const normalized = v.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off", ""].includes(normalized)) return false;
  }
  return v;
}, z.boolean());

const operationDeadlines = z.string().transform((value, ctx) => {
  try {
    return z.record(z.enum(["download", "model", "page", "step"]),
      z.number().int().min(1_000).max(3_600_000)).parse(JSON.parse(value));
  } catch {
    ctx.addIssue({code: "custom", message: "Invalid browser operation deadlines"});
    return z.NEVER;
  }
});

const envSchema = z.object({
  TORO_HOST: z.string().default("127.0.0.1"),
  TORO_PORT: z.coerce.number().int().min(1).max(65535).default(3456),
  TORO_DB_PATH: z.string().default("./data/toro.db"),
  // The runner and browser support are independent opt-ins.
  TORO_AUTOMATIONS_ENABLED: boolString.default(false),
  TORO_AUTOMATION_BROWSER: boolString.default(false),
  TORO_AUTOMATION_SITES: emptyToUndefined(approvedSites.default("[]")),
  TORO_AUTOMATION_LEARNING: boolString.default(false),
  TORO_AUTOMATION_TASKS: boolString.default(false),
  TORO_BROWSER_DEADLINES_MS: emptyToUndefined(operationDeadlines.optional()),
  TORO_INVOICE_REVIEW_AFTER_STEPS: emptyToUndefined(z.coerce.number().int().min(0).max(1000).default(0)),
  TORO_NAVIGATION_AGENT: z.enum(["off", "local"]).default("off"),
  TORO_NAVIGATION_LIMITS: emptyToUndefined(navigationOverrides.optional()),
  TORO_NAVIGATION_TOKEN_LIMIT: emptyToUndefined(z.coerce.number().int().min(1).max(500_000).optional()),
  TORO_AUTOMATION_DIR: emptyToUndefined(z.string().default(path.join(os.homedir(), ".local/share/toro/automations"))),
  TORO_MCP_SERVERS_PATH: z.string().default("./mcp-servers.json"),
  TORO_PUBLIC_URL: emptyToUndefined(z.string().optional()),
  // HTTPS address only your own devices reach (VPN, Tailscale); the email password page opens here
  TORO_PRIVATE_URL: emptyToUndefined(z.string().optional()),
  TORO_API_KEY: emptyToUndefined(z.string().optional()),
  TORO_DASHBOARD_SESSION_DAYS: emptyToUndefined(z.coerce.number().int().min(1).max(365).optional()),

  // OAuth 2.1 Authorization Server (for ChatGPT MCP connectors & other MCP clients)
  TORO_OAUTH_ENABLED: boolString.default(true),
  // Owner password shown on the /authorize consent screen (falls back to TORO_API_KEY)
  TORO_OAUTH_PASSWORD: emptyToUndefined(z.string().optional()),
  TORO_OAUTH_ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().min(60).default(3600),
  TORO_OAUTH_REFRESH_TOKEN_TTL_SEC: z.coerce.number().int().min(300).default(2592000),

  TELEGRAM_BOT_TOKEN: emptyToUndefined(z.string().optional()),
  TELEGRAM_OWNER_CHAT_ID: emptyToUndefined(z.string().optional()),
  // Send bot replies as Telegram rich messages (tables, headings, collapsible blocks); false = legacy HTML
  TELEGRAM_RICH_MESSAGES: boolString.default(true),

  TELEGRAM_API_ID: emptyToUndefined(z.coerce.number().int().positive().optional()),
  TELEGRAM_API_HASH: emptyToUndefined(z.string().optional()),
  TELEGRAM_SESSION_STRING: emptyToUndefined(z.string().optional()),

  WHATSAPP_ENABLED: boolString.default(true),
  WHATSAPP_AUTH_DIR: z.string().default("./data/whatsapp-auth"),

  CODEX_BIN: z.string().default("codex"),
  CODEX_APP_SERVER_SOCKET: z.string().default(""),
  CODEX_HOME: emptyToUndefined(z.string().optional()),
  CODEX_BRAIN_MODEL: emptyToUndefined(z.string().optional()),
  CODEX_BRAIN_REASONING_EFFORT: emptyToUndefined(
    z.enum(["low", "medium", "high", "xhigh"]).optional()
  ).default("low"),
  CODEX_WORK_MODEL: emptyToUndefined(z.string().optional()),
  CODEX_DEFAULT_SANDBOX: z
    .enum(["read-only", "workspace-write", "danger-full-access"])
    .default("danger-full-access"),
  CODEX_BYPASS_SANDBOX: boolString.default(false),
  CODEX_DEFAULT_CWD: z.string().default(os.homedir()),
  // Comma-separated folders whose subfolders can be linked as projects by name (default: ~/projects)
  TORO_PROJECTS_DIRS: z.string().default(""),
  CODEX_TIMEOUT_MS: z.coerce.number().int().min(5000).default(600000),

  // T3 Code server that runs coding agents (`off` = not used). Plain http only on this machine:
  // Toro's T3 sign-in travels with every request
  T3_URL: z.string().default("http://127.0.0.1:3773"),
  // T3's command line, used once by `npm run cli -- t3 connect`
  T3_BIN: z.string().default("t3"),

  // Monitored chats: messages stack up for this long (fixed window from the first one), then get triaged together
  TRIAGE_WINDOW_MS: z.coerce.number().int().min(500).default(300000),

  // Important-only notifications (attention.service.ts)
  // WhatsApp contacts whose every message pings you: names (all words must match) or numbers/JIDs, comma-separated
  ATTENTION_VIP_WHATSAPP: z.string().default(""),
  // Telegram contacts whose every message pings you: names, @usernames or numeric IDs, comma-separated
  ATTENTION_VIP_TELEGRAM: z.string().default(""),
  // Email senders whose every message pings you: full addresses or @domains, comma-separated
  ATTENTION_VIP_EMAIL: z.string().default(""),
  // A chat's messages that may need you are collected this long, then sent as one notification.
  // It is also how fast a monitored chat is checked when someone tags you there.
  ATTENTION_BURST_MS: z.coerce.number().int().min(500).default(300000),
  // Reminders for urgent (VIP / @mention) messages still unanswered, in minutes after alerting
  ATTENTION_FOLLOWUP_MINUTES: z.string().default("60,360"),
  // Local quiet hours (HH:MM-HH:MM in TZ) when push pings stay silent on the board; empty or "off" disables
  ATTENTION_QUIET_HOURS: z.string().default("22:30-08:30"),
  // Local digest times (comma-separated HH:MM in TZ) for a single calm check-in when items are waiting; empty or "off" disables
  ATTENTION_DIGEST_HOURS: z.string().default("13:00,19:00"),

  // Folder with the two Firebase files that turn on instant notifications in the Android app
  // (service account key + google-services.json); without them the app checks every 15 minutes
  TORO_FIREBASE_DIR: z.string().default("./data/firebase"),

  // Email listener (email-listener.service.ts). It reads only the accounts you turn on with
  // `npm run cli -- email listen <slug>` or in the Android app; false stops it for all of them
  EMAIL_LISTENER_ENABLED: boolString.default(true),
  // New mail arrives at once over IMAP IDLE; this check is the backup and also reads your Sent folder
  EMAIL_POLL_MS: z.coerce.number().int().min(30000).default(300000),
  // Prepare a reply when an important email needs one (nothing is sent without your approval)
  EMAIL_AUTO_DRAFT: boolString.default(true),

  // Rolling context of every tracked chat (chat-context.service.ts)
  CONTEXT_ENABLED: boolString.default(true),
  // How often Toro looks for chats whose context is due
  CONTEXT_SWEEP_MS: z.coerce.number().int().min(10000).default(600000),
  // A chat is summarized once it has been quiet this long (or has many new messages)
  CONTEXT_IDLE_MS: z.coerce.number().int().min(0).default(1200000),
  // At most one context update per chat per this interval (caps AI calls on busy groups)
  CONTEXT_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(3600000),

  // Calendar, tasks and contacts on a CalDAV/CardDAV server (Radicale); empty URL = off
  CALDAV_URL: emptyToUndefined(z.string().url().optional()),
  CALDAV_USERNAME: emptyToUndefined(z.string().optional()),
  CALDAV_PASSWORD: emptyToUndefined(z.string().optional()),
  // One existing calendar for events, tasks and notes. Empty requires exactly one compatible collection.
  CALDAV_CALENDAR: emptyToUndefined(z.string().optional()),
  // Backwards-compatible selector for installations with an explicit event calendar.
  CALDAV_EVENT_CALENDAR: emptyToUndefined(z.string().optional()),
  // Address book for new and imported contacts (created if missing)
  CARDDAV_ADDRESS_BOOK: z.string().default("contatti"),
  // How often Toro checks the shared calendar for changes (cheap: one PROPFIND unless something changed)
  CALDAV_SYNC_INTERVAL_MS: z.coerce.number().int().min(5000).default(15000),
  // Radicale storage folder on this machine: watching it makes phone changes arrive within seconds
  CALDAV_WATCH_DIR: emptyToUndefined(z.string().optional()),

  // Garmin Connect Personal API key (https://connect.garmin.com/app/settings/personalApiToken); empty = off
  GARMIN_PERSONAL_API_KEY: emptyToUndefined(z.string().optional()),
  // Garmin's China region is https://personal.connectapi.garmin.cn
  GARMIN_API_BASE_URL: emptyToUndefined(z.string().url().optional()).default("https://personal.connectapi.garmin.com"),
  GARMIN_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
  // Parallel requests to Garmin: low keeps the Pi and Garmin's (undocumented) rate limits happy
  GARMIN_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(3),
  // In-memory cache of Garmin responses (health data is never written to disk); 0 disables it
  GARMIN_CACHE_MAX_MB: z.coerce.number().min(0).max(512).default(24),

  // Messages (and chats left without messages) older than this are deleted
  RETENTION_DAYS: z.coerce.number().int().min(1).default(90),
  REMINDER_POLL_INTERVAL_MS: z.coerce.number().int().min(5000).default(30000),

  // Personal writing-style learning & outgoing message humanizer (src/services/style/)
  STYLE_HUMANIZER_ENABLED: boolString.default(true),
  STYLE_IMPORTS_DIR: z.string().default("./data/style-imports"),
  // Comma-separated sender names recognized as Edoardo in WhatsApp/Telegram export files
  STYLE_SELF_NAMES: z.string().default("Edoardo"),
  STYLE_AUTO_HARVEST_ENABLED: boolString.default(true),
  STYLE_HARVEST_INTERVAL_MS: z.coerce.number().int().min(60000).default(21600000),
  // auto = OpenAI-compatible HTTP endpoint when STYLE_API_URL is set, else Toro's Codex CLI provider
  STYLE_PROVIDER: z.enum(["auto", "codex", "openai_compat"]).default("auto"),
  STYLE_API_URL: emptyToUndefined(z.string().url().optional()),
  STYLE_API_KEY: emptyToUndefined(z.string().optional()),
  STYLE_MODEL: emptyToUndefined(z.string().optional()),

  TZ: z.string().default("Europe/Rome"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type AppConfig = z.infer<typeof envSchema> & {
  resolvedDbPath: string;
  resolvedCodexSocket: string | null;
  resolvedWhatsAppAuthDir: string;
  resolvedMcpServersPath: string;
  resolvedStyleImportsDir: string;
  resolvedFirebaseDir: string;
  resolvedStyleSelfNames: string[];
  resolvedProjectsDirs: string[];
  /** Origin of the T3 server, or null when off */
  resolvedT3Url: string | null;
  /** ATTENTION_VIP_WHATSAPP split into entries */
  resolvedVipWhatsApp: string[];
  /** ATTENTION_VIP_TELEGRAM split into entries */
  resolvedVipTelegram: string[];
  /** ATTENTION_VIP_EMAIL split into entries */
  resolvedVipEmail: string[];
  /** ATTENTION_FOLLOWUP_MINUTES as ascending, positive minutes */
  resolvedFollowupMinutes: number[];
  /** Local quiet-hours window in minutes since midnight, or null when disabled */
  resolvedQuietHours: { startMin: number; endMin: number } | null;
  /** Local digest times in ascending minutes since midnight */
  resolvedDigestMinutes: number[];
};

function parseClockMinutes(raw: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function parseQuietHours(raw: string): { startMin: number; endMin: number } | null {
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === "off" || clean === "none" || clean === "false") return null;
  const parts = clean.split("-");
  if (parts.length !== 2) return null;
  const startMin = parseClockMinutes(parts[0]);
  const endMin = parseClockMinutes(parts[1]);
  if (startMin === null || endMin === null || startMin === endMin) return null;
  return { startMin, endMin };
}

function parseDigestMinutes(raw: string): number[] {
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === "off" || clean === "none" || clean === "false") return [];
  return [
    ...new Set(
      clean
        .split(",")
        .map(parseClockMinutes)
        .filter((n): n is number => n !== null)
    ),
  ].sort((a, b) => a - b);
}

function parseT3Url(raw: string): string | null {
  const clean = raw.trim();
  if (!clean || clean.toLowerCase() === "off") return null;
  const url = URL.canParse(clean) ? new URL(clean) : null;
  const local = url !== null && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && local))) {
    throw new Error("T3_URL must be an https:// address, http:// on this machine, or off");
  }
  return url.origin;
}

export function loadConfig(overrides: Partial<NodeJS.ProcessEnv> = {}): AppConfig {
  const parsed = envSchema.parse({ ...process.env, ...overrides });
  const resolvedDbPath =
    parsed.TORO_DB_PATH === ":memory:"
      ? ":memory:"
      : path.resolve(process.cwd(), parsed.TORO_DB_PATH);
  const resolvedWhatsAppAuthDir = path.resolve(process.cwd(), parsed.WHATSAPP_AUTH_DIR);
  const resolvedMcpServersPath = path.resolve(process.cwd(), parsed.TORO_MCP_SERVERS_PATH);
  const resolvedStyleImportsDir = path.resolve(process.cwd(), parsed.STYLE_IMPORTS_DIR);
  const resolvedFirebaseDir = path.resolve(process.cwd(), parsed.TORO_FIREBASE_DIR);
  const resolvedStyleSelfNames = parsed.STYLE_SELF_NAMES.split(",")
    .map((v) => v.trim())
    .filter(Boolean);

  const resolvedProjectsDirs = (
    parsed.TORO_PROJECTS_DIRS.trim()
      ? parsed.TORO_PROJECTS_DIRS.split(",")
      : [path.join(os.homedir(), "projects")]
  )
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => path.resolve(process.cwd(), d.replace(/^~(?=$|\/)/, os.homedir())));

  const resolvedVipWhatsApp = parsed.ATTENTION_VIP_WHATSAPP.split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const resolvedVipTelegram = parsed.ATTENTION_VIP_TELEGRAM.split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const resolvedVipEmail = parsed.ATTENTION_VIP_EMAIL.split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const resolvedFollowupMinutes = [
    ...new Set(
      parsed.ATTENTION_FOLLOWUP_MINUTES.split(",")
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
    ),
  ].sort((a, b) => a - b);
  const resolvedQuietHours = parseQuietHours(parsed.ATTENTION_QUIET_HOURS);
  const resolvedDigestMinutes = parseDigestMinutes(parsed.ATTENTION_DIGEST_HOURS);

  return {
    ...parsed,
    resolvedDbPath,
    resolvedCodexSocket: parsed.CODEX_APP_SERVER_SOCKET === "off"
      ? null
      : path.resolve(parsed.CODEX_APP_SERVER_SOCKET || path.join(
          parsed.CODEX_HOME ?? path.join(os.homedir(), ".codex"),
          "app-server-control", "app-server-control.sock"
        )),
    resolvedWhatsAppAuthDir,
    resolvedMcpServersPath,
    resolvedStyleImportsDir,
    resolvedFirebaseDir,
    resolvedStyleSelfNames,
    resolvedProjectsDirs,
    resolvedT3Url: parseT3Url(parsed.T3_URL),
    resolvedVipWhatsApp,
    resolvedVipTelegram,
    resolvedVipEmail,
    resolvedFollowupMinutes,
    resolvedQuietHours,
    resolvedDigestMinutes,
  };
}
