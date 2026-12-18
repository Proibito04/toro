import { z, type ZodObject, type ZodRawShape } from "zod";
import type { ToolExecutionContext } from "./registry.js";

export interface ToolDefinition {
  name: string;
  category: "conversations" | "second_brain" | "notes" | "email" | "codex" | "calendar" | "contacts" | "garmin";
  kind: "read" | "safe_write" | "permission_required" | "async_task";
  description: string;
  shape: ZodRawShape;
  schema: ZodObject<ZodRawShape>;
  /** Not listed in the Telegram brain's tool catalog and refused when the brain calls it (MCP/API only). */
  hideFromBrain?: boolean;
  /** MCP returns the result as single-line JSON instead of pretty-printed (fewer tokens for large payloads). */
  compactOutput?: boolean;
  execute: (args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<unknown>;
}

export interface ToolSpec<TShape extends ZodRawShape> {
  name: string;
  category: ToolDefinition["category"];
  kind: ToolDefinition["kind"];
  description: string;
  shape: TShape;
  hideFromBrain?: boolean;
  compactOutput?: boolean;
  execute: (args: z.infer<ZodObject<TShape>>, ctx: ToolExecutionContext) => Promise<unknown>;
}

export function defineTool<TShape extends ZodRawShape>(spec: ToolSpec<TShape>): ToolDefinition {
  const schema = z.object(spec.shape);
  return {
    name: spec.name,
    category: spec.category,
    kind: spec.kind,
    description: spec.description,
    shape: spec.shape,
    schema,
    ...(spec.hideFromBrain ? { hideFromBrain: true } : {}),
    ...(spec.compactOutput ? { compactOutput: true } : {}),
    execute: (args, ctx) => spec.execute(args as z.infer<ZodObject<TShape>>, ctx),
  };
}
