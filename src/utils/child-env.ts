/** What Toro signs in with. The two URLs can carry a user and password of their own. */
const OWNER_SECRETS = new Set([
  "TORO_API_KEY", "TORO_OAUTH_PASSWORD",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_API_ID", "TELEGRAM_API_HASH", "TELEGRAM_SESSION_STRING",
  "CALDAV_URL", "CALDAV_USERNAME", "CALDAV_PASSWORD",
  "GARMIN_PERSONAL_API_KEY",
  "STYLE_API_URL", "STYLE_API_KEY",
]);

/**
 * A completion or stdio tool must not inherit the owner's REST, viewer or account authority.
 * Codex's own variables stay. An MCP server gets one of these only from its own `env` setting.
 */
export function childEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && !OWNER_SECRETS.has(key)) env[key] = value;
  }
  return env;
}
