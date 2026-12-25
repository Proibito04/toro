import { ZodError, type ZodIssue } from "zod";

/** An expected failure with a message that is safe to show to the caller. */
export class AppError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403 | 404 | 409 | 410 | 503) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * Zod copies rejected enum and literal values and unknown keys into the issue. They can be secrets or private
 * text, and issues are returned and logged (E5). The path and what was expected stay.
 */
function withoutInput(issue: ZodIssue): ZodIssue {
  const received = "[redacted]";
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

export class InvalidInputError extends AppError {
  readonly issues: ZodIssue[];

  constructor(message: string, issues: ZodIssue[] = []) {
    super(message, 400);
    this.issues = issues.map(withoutInput);
  }

  /** `fields` are the names the input accepts. They help to find a typo, because the unknown name is not repeated. */
  static fromIssues(issues: ZodIssue[], fields: string[]) {
    const safe = issues.map(withoutInput);
    const message = safe.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    const unknown = safe.some((i) => i.code === "unrecognized_keys" && !i.path.length);
    return new InvalidInputError(unknown ? `${message}. Allowed fields: ${fields.join(", ")}` : message, safe);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) { super(message, 404); }
}

export class ConflictError extends AppError {
  constructor(message: string) { super(message, 409); }
}
