import { z } from "zod";
import type { Definition, Handler, Registry } from "./contracts.js";

const identifier = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const definition = z.object({
  name: z.string().trim().min(1).max(80).regex(/^[\p{L}\p{M}\p{N} _.,()-]+$/u),
  handler: identifier,
  version: z.number().int().positive().safe().default(1),
  mode: z.enum(["preview", "live"]).default("preview"),
  parameters: z.record(z.unknown()).default({}),
  trigger: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("manual") }).strict(),
    z.object({
      kind: z.literal("email"),
      account: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/),
      provider: identifier,
    }).strict(),
    z.object({
      kind: z.literal("cron"),
      expression: z.string().trim().min(1).max(128),
      timezone: z.string().min(1).max(80).default("Europe/Rome"),
      misfire: z.enum(["once", "skip"]).default("once"),
    }).strict(),
  ]),
}).strict();

// Even a permissive handler must not turn a stored setting into a program or secret.
// The audited schema remains responsible for the meaning of individual field values.
function checkInput(value: unknown, depth = 0): void {
  if (depth > 8) throw new Error("Automation input too deep");
  if (typeof value === "string") {
    if (value.length > 1024 || /[\0\r\n]|^(?:\s*[/~]|\.\.?[/\\]|[a-z]:\\)|:\/\//i.test(value)) {
      throw new Error("Unsafe automation setting");
    }
    return;
  }
  if (value === null || typeof value === "boolean" || Number.isFinite(value)) return;
  if (typeof value !== "object" || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) {
    throw new Error("Expected JSON settings");
  }
  for (const [key, child] of Object.entries(value)) {
    if (/^proto$|constructor|prototype|password|credential|secret|token|apikey|privatekey|cookie|script|shell|command|executable|binary|path|^cmd$|^exec$|^code$/i.test(key.replace(/[_-]/g, ""))) {
      throw new Error("Disallowed automation parameter");
    }
    checkInput(child, depth + 1);
  }
}

/** Only server-side imports can add handlers. No persisted setting selects a module. */
export class HandlerRegistry implements Registry {
  private readonly handlers = new Map<string, Handler>();

  constructor(handlers: Handler[]) {
    for (const handler of handlers) {
      const key = this.key(identifier.parse(handler.name), z.number().int().positive().parse(handler.version));
      if (this.handlers.has(key)) throw new Error("Duplicate automation handler version");
      this.handlers.set(key, handler);
    }
  }

  private key(name: string, version: number) {
    return `${name}@${version}`;
  }

  get(name: string, version: number): Handler {
    const handler = this.handlers.get(this.key(name, version));
    if (!handler) throw new Error("Unknown automation handler version");
    return handler;
  }

  validate(input: unknown): Definition {
    checkInput(input);
    if (JSON.stringify(input).length > 8192) throw new Error("Automation settings too large");
    const parsed = definition.safeParse(input);
    if (!parsed.success) throw new Error("Invalid automation definition");
    const def = parsed.data;
    const handler = this.get(def.handler, def.version);
    if (!handler.triggers.includes(def.trigger.kind)) throw new Error("Unsupported automation trigger");
    const result = handler.schema.safeParse(def.parameters);
    if (!result.success) throw new Error("Invalid automation parameters");
    const parameters = result.data;
    checkInput(parameters);
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters) ||
      Object.keys(def.parameters).some(key => !Object.hasOwn(parameters, key))) {
      throw new Error("Unexpected automation parameter");
    }
    if (def.trigger.kind === "email" && def.trigger.provider !== parameters.provider) {
      throw new Error("Provider must match the email trigger");
    }
    return { ...def, parameters };
  }
}

export const heartbeat: Handler = {
  name: "heartbeat",
  version: 1,
  schema: z.object({}).strict(),
  triggers: ["cron", "manual"],
  async execute(ctx) {
    ctx.guard();
    ctx.checkpoint("heartbeat");
    return { status: "succeeded", result: ctx.run.preview ? "heartbeat_preview" : "heartbeat_ok" };
  },
};
