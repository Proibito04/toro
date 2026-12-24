import type { FastifyRequest } from "fastify";
import { timingSafeEqualStr } from "../utils/secrets.js";

/** Query strings end up in logs and history, so owner-only routes accept the key in a header alone. */
function headerApiKey(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.trim()) {
    const trimmed = auth.trim();
    if (trimmed.toLowerCase().startsWith("bearer ")) {
      return trimmed.slice(7).trim();
    }
    return trimmed;
  }

  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return null;
}

export function extractRequestApiKey(req: FastifyRequest): string | null {
  const fromHeader = headerApiKey(req);
  if (fromHeader) return fromHeader;

  const q = req.query as Record<string, unknown> | undefined;
  if (q && typeof q.api_key === "string" && q.api_key.trim()) {
    return q.api_key.trim();
  }
  return null;
}

/** Never accept legacy query keys or OAuth grants for an owner decision. */
export function hasOwnerKey(req: FastifyRequest, expected?: string): boolean {
  const provided = headerApiKey(req);
  return Boolean(expected && provided && timingSafeEqualStr(provided, expected));
}
