import { z, type ZodObject, type ZodRawShape } from "zod";
import type { ToolExecutionContext } from "./registry.js";

export interface ToolDefinition {
  name: string;
  category: "conversations" | "second_brain" | "email" | "codex" | "calendar" | "contacts";
  kind: "read" | "safe_write" | "permission_required" | "async_task";
  description: string;
  shape: ZodRawShape;
  schema: ZodObject<ZodRawShape>;
  execute: (args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<unknown>;
}

export function defineTool<TShape extends ZodRawShape>(spec: {
  name: string;
  category: ToolDefinition["category"];
  kind: ToolDefinition["kind"];
  description: string;
  shape: TShape;
  execute: (args: z.infer<ZodObject<TShape>>, ctx: ToolExecutionContext) => Promise<unknown>;
}): ToolDefinition {
  const schema = z.object(spec.shape);
  return {
    name: spec.name,
    category: spec.category,
    kind: spec.kind,
    description: spec.description,
    shape: spec.shape,
    schema,
    execute: (args, ctx) => spec.execute(args as z.infer<ZodObject<TShape>>, ctx),
  };
}
