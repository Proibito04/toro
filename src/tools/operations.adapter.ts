import type { AnyOperation, Operations } from "../operations/define.js";
import type { ToolDefinition } from "./define.js";

export function toTools(operations: Operations): ToolDefinition[] {
  return Object.values(operations).filter((operation) => operation.tool).map(toTool);
}

/** ToolRegistry.invoke() has already validated the arguments with `schema`. */
function toTool(operation: AnyOperation): ToolDefinition {
  const { present, ...options } = operation.tool!;
  return {
    ...options,
    name: operation.name,
    kind: operation.kind,
    description: operation.description,
    shape: operation.input.shape,
    // The operation's own schema: rebuilding it from the shape would lose .strict()
    schema: operation.input,
    execute: async (args, ctx) => {
      const result = await operation.run(args, { ...ctx, forModel: true });
      return present ? present(result) : result;
    },
  };
}
