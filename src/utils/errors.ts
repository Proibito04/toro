import { ZodError, type ZodIssue } from "zod";

/** An expected failure with a message that is safe to show to the caller. */
export class AppError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403 | 404 | 409 | 410 | 503) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * Zod copies a rejected enum or literal value into the issue. It can be a secret or private text, and issues
 * are returned and logged (E5). The path and what was expected stay.
 */
function withoutInput(issue: ZodIssue): ZodIssue {
  const received = "[redacted]";
  switch (issue.code) {
    case "invalid_enum_value":
      return { ...issue, received, message: issue.message.replace(`, received '${issue.received}'`, "") };
    case "invalid_literal":
      return { ...issue, received };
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

  static fromIssues(issues: ZodIssue[]) {
    const safe = issues.map(withoutInput);
    return new InvalidInputError(safe.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "), safe);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) { super(message, 404); }
}

export class ConflictError extends AppError {
  constructor(message: string) { super(message, 409); }
}
