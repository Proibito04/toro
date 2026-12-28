import { z } from "zod";
import type { OutputSchemas, outputSchemas, ToolOutput, ToolResultType } from "./outputs.js";

/*
 * Every field is readonly: changing one field of a pair, such as `type` without `data`, would break the pair.
 */

/** What Toro knows about a call. Toro fills it in itself, never from the model's arguments. */
export interface ToolExecutionContext {
  readonly source: "brain" | "mcp" | "api";
  readonly conversationId?: string;
  /** The active project, in project mode. */
  readonly projectScope?: { readonly id: string; readonly slug: string; readonly rootPath: string };
}

/** An input refuses unknown fields: end it with `.strict()`. */
export type ToolInput = z.ZodObject<z.ZodRawShape, "strict">;

/** The fields of a tool. For several outputs it is a union, so each name keeps its own data. */
type ToolShape<
  Input extends ToolInput,
  Output extends ToolOutput<OutputSchemas>,
  Parameters,
> = Output extends unknown
  ? {
      /** Unique public name, matched by `ToolCall.action`. */
      readonly name: string;
      /** Tells the model when to use the tool and what it returns. */
      readonly description: string;

      readonly input: Input;
      readonly output: Output;

      // Keep these two as function properties. TypeScript lets a method ask for more than it is given.
      readonly execute: (parameters: Parameters, ctx: ToolExecutionContext) => Promise<z.infer<Output["schema"]>>;
      /** Selects what the model needs to see. The full data stays as it is. */
      readonly present?: (data: z.infer<Output["schema"]>) => unknown;
    }
  : never;

/**
 * In Zod a `.catchall()` lets unknown fields in, despite `.strict()`. Without one its type is `ZodTypeAny`,
 * the only schema type whose `_def` is `any`. For several inputs, the answer includes `false` if any has one.
 */
type HasNoCatchall<Input extends ToolInput> =
  Input extends unknown ? z.util.isAny<Input["_def"]["catchall"]["_def"]> : never;

/**
 * Declare every tool with this type: it checks `execute` against the tool's own input.
 * It is `never` if the input has a `.catchall()`.
 */
export type Tool<
  Input extends ToolInput,
  Output extends ToolOutput<Schemas>,
  Schemas extends OutputSchemas = typeof outputSchemas,
> = false extends HasNoCatchall<Input> ? never : ToolShape<Input, Output, z.infer<Input>>;

/** Any tool. Its input is no longer known here, so `execute` accepts nothing that is not yet validated. */
export type ToolDefinition<Schemas extends OutputSchemas = typeof outputSchemas> =
  ToolShape<ToolInput, ToolOutput<Schemas>, never>;

/**
 * Write a group as `{ ..., tools: [searchEmails, readEmail] } as const satisfies ToolGroup`.
 * Each tool in it then keeps its own input and output. Annotated as `ToolGroup`, they become `ToolDefinition`.
 */
export interface ToolGroup<Schemas extends OutputSchemas = typeof outputSchemas> {
  /** Stable domain name, such as `reminders`. */
  readonly name: string;
  /** Tells the model when to look in this group. */
  readonly description: string;
  readonly tools: readonly ToolDefinition<Schemas>[];
}

export interface ToolCall<TParameters> {
  /** The `Tool.name` to run. */
  readonly action: string;
  readonly parameters: TParameters;
  readonly ctx: ToolExecutionContext;
}

export const toolResultStatus = z.enum(["success", "pending_confirmation", "error"]);
export type ToolResultStatus = z.infer<typeof toolResultStatus>;

/** For several types it is a union: checking `type` narrows `data`. */
export type ToolResult<
  Type extends ToolResultType<Schemas>,
  Schemas extends OutputSchemas = typeof outputSchemas,
> = {
  [K in Type]: { readonly status: ToolResultStatus; readonly type: K; readonly data: z.infer<Schemas[K]> };
}[Type];

export type AnyToolResult<Schemas extends OutputSchemas = typeof outputSchemas> =
  ToolResult<ToolResultType<Schemas>, Schemas>;
