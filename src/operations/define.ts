import type { AnyZodObject, z } from "zod";
import type { PendingActionRow } from "../db/schema.js";
import { InvalidInputError } from "../utils/errors.js";

export type OperationKind = "read" | "safe_write" | "permission_required";
export type ToolCategory =
  | "conversations" | "second_brain" | "notes" | "email" | "codex" | "t3" | "calendar" | "contacts" | "garmin";

export interface OperationContext {
  source: "api" | "mcp" | "brain" | "telegram";
  conversationId?: string;
  /** Telegram project mode: the active project. */
  projectScope?: { id: string; slug: string };
  /** Set by the tool adapter: a model reads the result, so lists stay short. `/api/tools` has source "api" too. */
  forModel?: boolean;
  /** An operation that proposes an action adds it here. */
  createdPendingActions: PendingActionRow[];
}

export interface Operation<S extends AnyZodObject, R> {
  /** Stable snake_case id. Also the tool name. */
  name: string;
  kind: OperationKind;
  /** Written for a model that must decide when to call it. */
  description: string;
  input: S;
  /** Absent = no REST route. */
  http?: { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; status?: 200 | 201; bodyLimit?: number };
  /** Absent = not a tool for MCP, the brain or /api/tools. */
  tool?: {
    category: ToolCategory;
    /** Smaller result for models. REST and Telegram always get the full one. */
    present?: (result: R) => unknown;
    hideFromBrain?: boolean;
    brainOnly?: boolean;
    compactOutput?: boolean;
  };
  run(input: z.output<S>, ctx: OperationContext): R | Promise<R>;
}

export type AnyOperation = Operation<any, any>;
/** What a resource factory returns. */
export type Operations = Record<string, AnyOperation>;

export function defineOperation<S extends AnyZodObject, R>(operation: Operation<S, R>): Operation<S, R> {
  return operation;
}

/** The one way to run an operation outside the tool registry. Always validates. */
export async function execute<S extends AnyZodObject, R>(
  operation: Operation<S, R>,
  input: z.input<S>,
  ctx: OperationContext
): Promise<R> {
  const parsed = operation.input.safeParse(input);
  if (!parsed.success) throw InvalidInputError.fromIssues(parsed.error.issues, Object.keys(operation.input.shape));
  return operation.run(parsed.data, ctx);
}
