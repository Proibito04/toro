import { z, type ZodObject, type ZodRawShape } from "zod";
import type { PendingActionRow } from "../db/schema.js";
import type { OperationKind, ToolCategory } from "../operations/define.js";
import type { CodexExecutionResult } from "../services/codex.service.js";
import type { ToolOutput } from "../tooling/outputs.js";

export interface SpawnedCodexTask {
  label: string;
  promise: Promise<CodexExecutionResult>;
}

export interface ToolExecutionContext {
  source: "brain" | "mcp" | "api";
  conversationId?: string;
  createdPendingActions: PendingActionRow[];
  /** Only proposals already pending at the start of this conversational turn. */
  approvalVersions?: ReadonlyMap<string, string>;
  spawnedCodexTasks: SpawnedCodexTask[];
  /** Chat<->project link requests created or answered in this turn (the bot renders choice buttons) */
  linkRequestIds?: string[];
  /** Set in Telegram project mode: Codex and second-brain tools are pinned to this project. */
  projectScope?: ProjectScope;
  /** Live progress of background Codex workers started in this turn (label, e.g. "cmd: npm test"). */
  onCodexProgress?: (label: string, update: string) => void;
}

export interface ProjectScope {
  id: string;
  slug: string;
  rootPath: string;
}

type Projects = { getProjectBySlug(slug: string): { id: string } | null };

/** An unknown project is an error: reading or saving without one would silently mean something else. */
function requireProjectId(projects: Projects, slug: string): string {
  const project = projects.getProjectBySlug(slug);
  if (!project) throw new Error(`Unknown project: ${slug}`);
  return project.id;
}

/** The project a tool works on: the one it names, or the active one in project mode. */
export function projectIdOf(projects: Projects, slug: string | undefined, ctx: ToolExecutionContext): string | undefined {
  return slug ? requireProjectId(projects, slug) : ctx.projectScope?.id;
}

/** Extra MCP content blocks (e.g. an image), sent after the JSON result. */
export type McpExtraContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolDefinition {
  name: string;
  category: ToolCategory;
  kind: OperationKind | "async_task";
  description: string;
  shape: ZodRawShape;
  schema: ZodObject<ZodRawShape>;
  /** The named result: `execute` returns data that its schema accepts. Tools that have none yet return any data. */
  output?: ToolOutput;
  /** Not listed in the Telegram brain's tool catalog and refused when the brain calls it (MCP/API only). */
  hideFromBrain?: boolean;
  /**
   * Decides for Edoardo (approves or rejects his queue): only the brain, where he says yes himself,
   * may call it. Not listed over MCP or in the OpenAPI spec, and refused from MCP and /api/tools,
   * so a client cannot approve its own proposal or obey a message that tells it to.
   */
  brainOnly?: boolean;
  /** MCP returns the result as single-line JSON instead of pretty-printed (fewer tokens for large payloads). */
  compactOutput?: boolean;
  /** MCP only: content to add to a successful result. The brain and the HTTP API get just the JSON. */
  mcpContent?: (data: unknown, args: Record<string, unknown>) => McpExtraContent[];
  execute: (args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<unknown>;
}

export interface ToolSpec<TShape extends ZodRawShape> {
  name: string;
  category: ToolDefinition["category"];
  kind: ToolDefinition["kind"];
  description: string;
  shape: TShape;
  hideFromBrain?: boolean;
  brainOnly?: boolean;
  compactOutput?: boolean;
  mcpContent?: (data: unknown, args: z.infer<ZodObject<TShape>>) => McpExtraContent[];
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
    ...(spec.brainOnly ? { brainOnly: true } : {}),
    ...(spec.compactOutput ? { compactOutput: true } : {}),
    ...(spec.mcpContent
      ? { mcpContent: (data: unknown, args: Record<string, unknown>) => spec.mcpContent!(data, args as z.infer<ZodObject<TShape>>) }
      : {}),
    execute: (args, ctx) => spec.execute(args as z.infer<ZodObject<TShape>>, ctx),
  };
}
