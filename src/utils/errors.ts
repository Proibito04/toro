import { DrizzleQueryError } from "drizzle-orm";
import { z, ZodError, type ZodIssue, type ZodTypeAny } from "zod";

/** An expected failure with a message that is safe to show to the caller. */
export class AppError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403 | 404 | 409 | 410 | 503) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * Zod copies rejected enum and literal values and unknown keys into the issue. They can be secrets or private
 * text, and issues go into the message and the response (E5). The path and what was expected stay. A free-form map puts its own
 * keys in the path, so only what looks like a field name stays there.
 */
function withoutInput(original: ZodIssue): ZodIssue {
  const received = "[redacted]";
  const path = original.path.map((part) => (typeof part === "number" || /^\w{1,40}$/.test(part) ? part : received));
  const issue = { ...original, path };
  switch (issue.code) {
    case "invalid_enum_value":
      return { ...issue, received, message: issue.message.replace(`, received '${issue.received}'`, "") };
    case "invalid_literal":
      return { ...issue, received };
    case "unrecognized_keys":
      return { ...issue, keys: issue.keys.map(() => received), message: "Unrecognized key(s) in object" };
    case "invalid_union":
      return { ...issue, unionErrors: issue.unionErrors.map((error) => new ZodError(error.issues.map(withoutInput))) };
    default:
      return issue;
  }
}

/**
 * The fields of the object at `path`, one list for each alternative of a union. They help to find a typo, because
 * the unknown name is not repeated. Empty when there is no object.
 */
function fieldsAt(schema: ZodTypeAny | undefined, path: ZodIssue["path"]): string[][] {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return fieldsAt(schema.unwrap(), path);
  if (schema instanceof z.ZodDefault) return fieldsAt(schema.removeDefault(), path);
  if (schema instanceof z.ZodEffects) return fieldsAt(schema.innerType(), path);
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    return (schema.options as ZodTypeAny[]).flatMap((option) => fieldsAt(option, path));
  }
  const [key, ...rest] = path;
  if (schema instanceof z.ZodArray && key !== undefined) return fieldsAt(schema.element, rest);
  if (!(schema instanceof z.ZodObject)) return [];
  return key === undefined ? [Object.keys(schema.shape)] : fieldsAt(schema.shape[key], rest);
}

export class InvalidInputError extends AppError {
  readonly issues: ZodIssue[];

  constructor(message: string, issues: ZodIssue[] = []) {
    super(message, 400);
    this.issues = issues.map(withoutInput);
  }

  /** `schema` is the one that refused the input. */
  static fromIssues(issues: ZodIssue[], schema: ZodTypeAny) {
    const safe = issues.map(withoutInput);
    const message = safe.map((i) => {
      // A misspelled field that is required makes a whole union invalid
      const objects = i.code === "unrecognized_keys" || i.code === "invalid_union" ? fieldsAt(schema, i.path) : [];
      const allowed = objects.length ? `. Allowed fields: ${objects.map((f) => f.join(", ") || "none").join(" | ")}` : "";
      return `${i.path.join(".") || "input"}: ${i.message}${allowed}`;
    }).join("; ");
    return new InvalidInputError(message, safe);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) { super(message, 404); }
}

export class ConflictError extends AppError {
  constructor(message: string) { super(message, 409); }
}

/** SQLite's own error, with its code. Drizzle wraps it in one whose message quotes the SQL. */
export const unwrapQueryError = (err: unknown): unknown => (err instanceof DrizzleQueryError ? err.cause : err);

/** A name or a code, never a sentence. */
const token = (value: unknown) =>
  typeof value === "number" || (typeof value === "string" && /^[\w-]{1,60}$/.test(value)) ? value : undefined;

const errorKind = ({ name, code, method, error_code }: Error & Record<string, unknown>) =>
  ({ type: token(name), code: token(code), method: token(method), error_code: token(error_code) });

/**
 * What a log may keep of an error that can quote private text (E5): its kind and where it happened, not its
 * message. A Telegram error also carries the whole request, and a network error the address with the bot token.
 */
export function errorDetails(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: typeof err };
  const { message, stack, cause, error } = err as Error & { error?: unknown };
  const inner = cause ?? error;
  const frames = (stack ?? "").replace(message, "").split("\n").filter((line) => /^ +at .*:\d+:\d+\)?$/.test(line));
  return {
    ...errorKind(err as Error & Record<string, unknown>),
    ...(inner instanceof Error && { cause: errorKind(inner as Error & Record<string, unknown>) }),
    stack: frames.slice(0, 8).join("\n"),
  };
}
