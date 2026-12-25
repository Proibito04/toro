import type { ZodIssue } from "zod";

/** An expected failure with a message that is safe to show to the caller. */
export class AppError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403 | 404 | 409 | 410 | 503) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidInputError extends AppError {
  constructor(message: string, readonly issues: ZodIssue[] = []) {
    super(message, 400);
  }

  static fromIssues(issues: ZodIssue[]) {
    return new InvalidInputError(issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "), issues);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) { super(message, 404); }
}

export class ConflictError extends AppError {
  constructor(message: string) { super(message, 409); }
}
