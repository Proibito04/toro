import { z } from "zod";
import type { Definition, Handler, Registry } from "./contracts.js";
import { mailFilter } from "./mail-filter.js";
import { extractWorkflowPayload, toAutomationDefinition, validateWorkflowSecurity } from "./workflow/schema.js";

const identifier = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);

/** Searched in the whole key without its separators and case: `pass_word`, `accesstoken`, `shellScript`. */
const FORBIDDEN_ANYWHERE = new RegExp([
  "password", "passwd", "pwd", "passphrase", "credential", "secret", "token", "cookie", "authori[sz]ation",
  "apikey", "privatekey", "accesskey", "shell", "command", "executable", "binary", "path", "constructor", "prototype",
  "program(?!m)", "(?<!ob|pos)session", "(?<!sub|de|pre|tran|manu)script",
  // Fine as part of a longer key, such as postalCode
  "^(?:code|proto|pins?|cmds?|exec|eval|args?)$",
].join("|"));
/** Searched word by word: nodeScript and jobSession, but not description, subscription, shipping or footprint. */
const FORBIDDEN_WORD = new RegExp([
  "^pin(?:s|code)?$", "^otp", "otps?$", "^arg$", "arg[sv]$", "^cmds?$", "^exec$", "^eval$",
  "(?<!^(?:ob|pos))session", "(?<!^(?:(?:un|re)?sub|de|pre|tran|manu))script",
].join("|"));

function forbiddenKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)(?![A-Z]s(?![a-z]))([A-Z][a-z])/g, "$1 $2") // PINCode, but not PINs
    .toLowerCase().split(/[^a-z]+/).filter(Boolean);
  return FORBIDDEN_ANYWHERE.test(words.join("")) || words.some((word) => FORBIDDEN_WORD.test(word));
}

/** Text that a handler could open: a URL, an absolute or home path, a drive, or any `..` segment. */
function unsafeText(value: string): boolean {
  const text = value.replace(/%2e/gi, ".").replace(/%2f/gi, "/").replace(/%5c/gi, "\\");
  return /[\0\r\n]|:\/\/|^\s*(?:[/\\~]|\.[/\\]|[a-z]:[/\\])|(?:^|[/\\])\s*\.\.\s*(?:$|[/\\])|^\s*file:|\bfile:\S/i.test(text);
}

function findIssue(value: unknown, depth = 0): string | undefined {
  if (depth > 8) return "Settings are nested too deep";
  if (typeof value === "string") {
    return value.length > 1024 || unsafeText(value) ? "A setting is too long, or is a path or URL" : undefined;
  }
  if (value === null || typeof value === "boolean" || Number.isFinite(value)) return;
  if (typeof value !== "object" || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) {
    return "Settings must be plain JSON";
  }
  for (const [key, child] of Object.entries(value)) {
    if (key.length > 100) return "A setting name is too long";
    if (forbiddenKey(key)) return `"${key}" is not allowed: no credentials, scripts, commands or paths`;
    const issue = findIssue(child, depth + 1);
    if (issue) return issue;
  }
}

/**
 * Why a setting cannot be stored, without repeating its value. Even a permissive handler must not
 * turn one into a program or secret. Its audited schema still decides what each field means.
 */
export function settingsIssue(value: unknown): string | undefined {
  return findIssue(value) ?? (JSON.stringify(value).length > 8192 ? "Settings are too large" : undefined);
}

function checkSettings(value: unknown): void {
  const issue = settingsIssue(value);
  if (issue) throw new Error(issue);
}

/**
 * A label for people, such as "Luce/gas: quota dell'ufficio". It is never opened, but Telegram makes
 * a link of "host.tld/page". Refined, not a pattern: JSON Schema clients cannot all read \p{L}.
 */
export const automationName = z.string().trim().min(1).max(80).refine(
  (name) => /^[\p{L}\p{M}\p{N} _.,()'’:/-]+$/u.test(name) && !unsafeText(name) && !/\.\p{L}{2,}(?::\d+)?\//u.test(name),
  "Use letters, numbers, spaces and _ . , ( ) ' : / -, not a path or link",
);

const mailbox = z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/);

const definition = z.object({
  name: automationName,
  handler: identifier,
  version: z.number().int().positive().safe().default(1),
  mode: z.enum(["preview", "live"]).default("preview"),
  parameters: z.record(z.unknown()).default({}),
  trigger: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("manual") }).strict(),
    z.object({ kind: z.literal("mail"), account: mailbox, filter: mailFilter.optional() }).strict(),
    z.object({
      kind: z.literal("cron"),
      expression: z.string().trim().min(1).max(128),
      timezone: z.string().min(1).max(80).default("Europe/Rome"),
      misfire: z.enum(["once", "skip"]).default("once"),
    }).strict(),
  ]),
}).strict();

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
    // Workflow plans have their own bounded, nested schema and allow multiline instructions.
    if (input && typeof input === "object" && "handler" in input && input.handler === "workflow") {
      const security = validateWorkflowSecurity(input);
      if (!security.valid) throw new Error(security.issues[0].message);
      const plan = extractWorkflowPayload(input as Record<string, unknown>);
      this.get(plan.handler, plan.version);
      return toAutomationDefinition(plan);
    }
    checkSettings(input);
    const parsed = definition.safeParse(input);
    if (!parsed.success) {
      // Where to look, without repeating the value
      const at = parsed.error.issues[0]?.path.join(".");
      throw new Error(`Invalid automation definition${at ? `: check ${at}` : ""}`);
    }
    const def = parsed.data;
    const handler = this.get(def.handler, def.version);
    if (!handler.triggers.includes(def.trigger.kind)) throw new Error("Unsupported automation trigger");
    const result = handler.schema.safeParse(def.parameters);
    if (!result.success) throw new Error("Invalid automation parameters");
    const parameters = result.data;
    checkSettings(parameters);
    if (!parameters || typeof parameters !== "object" || Array.isArray(parameters) ||
      Object.keys(def.parameters).some(key => !Object.hasOwn(parameters, key))) {
      throw new Error("Unexpected automation parameter");
    }
    return { ...def, parameters };
  }
}

export const heartbeat: Handler = {
  name: "heartbeat",
  version: 1,
  schema: z.object({}).strict(),
  triggers: ["cron", "manual", "mail"],
  async execute(ctx) {
    ctx.guard();
    ctx.checkpoint("heartbeat");
    return { status: "succeeded", result: ctx.run.preview ? "heartbeat_preview" : "heartbeat_ok" };
  },
};
