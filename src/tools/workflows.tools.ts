import { z } from "zod";
import { defineTool, type ToolDefinition } from "./define.js";

export interface WorkflowCommands {
  command(action: string, input: unknown): unknown;
}

export function buildWorkflowTools(services: { learning?: WorkflowCommands }): ToolDefinition[] {
  if (!services.learning) return [];
  return [
    defineTool({
      name: "browser_workflows",
      category: "second_brain",
      kind: "read",
      description: "Consulta le procedure e le prove locali, senza avviare il browser.",
      shape: {
        action: z.enum(["list", "inspect", "review", "compare", "preview", "metrics"]),
        input: z.record(z.unknown()).default({}),
      },
      execute: async ({ action, input }) => services.learning!.command(action, input),
    }),
    defineTool({
      name: "propose_browser_workflow",
      category: "second_brain",
      kind: "permission_required",
      description: "Proponi una versione da verificare. Solo il proprietario può attivarla.",
      shape: { workflowId: z.string().min(1).max(128), definition: z.record(z.unknown()) },
      execute: async (args) => services.learning!.command("propose", args),
    }),
  ];
}
