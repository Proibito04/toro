/** A completion or stdio tool must not inherit the owner's REST and viewer authority. */
export function childEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "TORO_API_KEY" || key === "TORO_OAUTH_PASSWORD") continue;
    if (typeof value === "string") env[key] = value;
  }
  return env;
}
