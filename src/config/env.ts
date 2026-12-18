import { config as loadDotenv } from "dotenv";
import path from "node:path";
import os from "node:os";
import { z } from "zod";

loadDotenv();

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

const envSchema = z.object({
  TORO_HOST: z.string().default("127.0.0.1"),
  TORO_PORT: z.coerce.number().int().min(1).max(65535).default(3456),
  TORO_DB_PATH: z.string().default("./data/toro.db"),
  TORO_MCP_SERVERS_PATH: z.string().default("./mcp-servers.json"),
  TORO_PUBLIC_URL: emptyToUndefined(z.string().optional()),
  TORO_API_KEY: emptyToUndefined(z.string().optional()),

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

  // Monitored chats: messages stack up for this long (fixed window from the first one), then get triaged together
  TRIAGE_WINDOW_MS: z.coerce.number().int().min(500).default(300000),

  // Important-only notifications (attention.service.ts)
  // WhatsApp contacts whose every message pings you: names (all words must match) or numbers/JIDs, comma-separated
  ATTENTION_VIP_WHATSAPP: z.string().default(""),
  // A chat's messages that may need you are collected this long, then sent as one notification.
  // It is also how fast a monitored chat is checked when someone tags you there.
  ATTENTION_BURST_MS: z.coerce.number().int().min(500).default(300000),
  // Reminders for a message you still have not answered, in minutes after it arrived
  ATTENTION_FOLLOWUP_MINUTES: z.string().default("60,360"),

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
  TZ: z.string().default("Europe/Rome"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type AppConfig = z.infer<typeof envSchema> & {
  resolvedDbPath: string;
  resolvedCodexSocket: string | null;
  resolvedWhatsAppAuthDir: string;
  resolvedMcpServersPath: string;
  resolvedProjectsDirs: string[];
  /** ATTENTION_VIP_WHATSAPP split into entries */
  resolvedVipWhatsApp: string[];
  /** ATTENTION_FOLLOWUP_MINUTES as ascending, positive minutes */
  resolvedFollowupMinutes: number[];
};

export function loadConfig(overrides: Partial<NodeJS.ProcessEnv> = {}): AppConfig {
  const parsed = envSchema.parse({ ...process.env, ...overrides });
  const resolvedDbPath =
    parsed.TORO_DB_PATH === ":memory:"
      ? ":memory:"
      : path.resolve(process.cwd(), parsed.TORO_DB_PATH);
  const resolvedWhatsAppAuthDir = path.resolve(process.cwd(), parsed.WHATSAPP_AUTH_DIR);
  const resolvedMcpServersPath = path.resolve(process.cwd(), parsed.TORO_MCP_SERVERS_PATH);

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
  const resolvedFollowupMinutes = [
    ...new Set(
      parsed.ATTENTION_FOLLOWUP_MINUTES.split(",")
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
    ),
  ].sort((a, b) => a - b);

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
    resolvedProjectsDirs,
    resolvedVipWhatsApp,
    resolvedFollowupMinutes,
  };
}
