import type { FastifyInstance, FastifyRequest } from "fastify";
import { z, type AnyZodObject, type ZodTypeAny } from "zod";
import { execute, type Operations } from "../operations/define.js";
import { InvalidInputError } from "../utils/errors.js";

export function registerOperations(app: FastifyInstance, operations: Operations): void {
  for (const operation of Object.values(operations)) {
    const { http } = operation;
    if (!http) continue;
    app.route({
      method: http.method,
      url: http.path,
      ...(http.bodyLimit ? { bodyLimit: http.bodyLimit } : {}),
      handler: async (req, reply) => {
        const result = await execute(operation, requestInput(operation.input, http.method, req), {
          source: "api",
          createdPendingActions: [],
        });
        reply.code(http.status ?? 200);
        return result;
      },
    });
  }
}

/** GET and DELETE read the query string, POST and PATCH the JSON body. Path parameters always win. */
function requestInput(schema: AnyZodObject, method: string, req: FastifyRequest): Record<string, unknown> {
  const params = req.params as Record<string, string>;
  // The declared method: Fastify also answers HEAD on every GET route
  if (method === "GET" || method === "DELETE") {
    // The API key can arrive in the query string. It is authentication, never input
    const { api_key: _key, ...query } = req.query as Record<string, unknown>;
    return { ...coerceQuery(schema, query), ...params };
  }
  const body = req.body === undefined ? {} : req.body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new InvalidInputError("Send a JSON object.");
  }
  return { ...body, ...params };
}

/** Query strings carry text only. Contracts stay strict, so the conversion lives here. */
function coerceQuery(schema: AnyZodObject, query: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(query).map(([key, value]) => {
      let type = schema.shape[key] as ZodTypeAny | undefined;
      while (type instanceof z.ZodOptional || type instanceof z.ZodNullable) type = type.unwrap() as ZodTypeAny;
      if (type instanceof z.ZodArray) {
        const items = Array.isArray(value) ? value : [value];
        return [key, items.map((item) => coerceScalar(type.element as ZodTypeAny, item))];
      }
      return [key, coerceScalar(type, value)];
    })
  );
}

function coerceScalar(type: ZodTypeAny | undefined, value: unknown): unknown {
  while (type instanceof z.ZodOptional || type instanceof z.ZodNullable) type = type.unwrap() as ZodTypeAny;
  if (type instanceof z.ZodNumber && typeof value === "string" && value.trim()) return Number(value);
  if (type instanceof z.ZodBoolean && (value === "true" || value === "false")) return value === "true";
  return value;
}
