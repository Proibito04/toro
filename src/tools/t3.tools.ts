import { z } from "zod";
import { T3_THREAD_STATUSES, type T3Service } from "../services/t3/t3.service.js";
import { defineTool, type ToolDefinition } from "./define.js";
import type { ToolExecutionContext } from "./registry.js";

/** T3 Code runs the coding agents. These read it live; Toro keeps no copy of threads or messages. */
export function buildT3Tools(t3: T3Service): ToolDefinition[] {
  /** In project mode only the active project's threads are visible. */
  const scopedSlug = (requested: string | undefined, ctx: ToolExecutionContext) => {
    const scope = ctx.projectScope;
    if (scope && requested && requested.trim().toLowerCase() !== scope.slug) {
      throw new Error(`Project mode is active for "${scope.slug}": only its T3 threads are available (got "${requested}").`);
    }
    return scope?.slug ?? requested;
  };

  return [
    defineTool({
      name: "list_t3_projects",
      category: "t3",
      kind: "read",
      description:
        "List the projects of T3 Code (the app that runs Edoardo's coding agents) and of Toro, joined by folder. slug null = only in T3 (register_project adds it to Toro); t3ProjectId null = only in Toro (link_t3_project adds it to T3). \"No project\" is T3's own space for threads without a project.",
      shape: {},
      execute: () => t3.listProjects(),
    }),
    defineTool({
      name: "link_t3_project",
      category: "t3",
      kind: "safe_write",
      description:
        "Add a Toro project's folder to T3 Code as a project, so coding threads can run there. Does nothing when T3 already has the folder. Starts no agent and changes no files.",
      shape: { project_slug: z.string().min(1).describe("Toro project slug (from list_t3_projects)") },
      execute: (args) => t3.linkProject(args.project_slug),
    }),
    defineTool({
      name: "list_t3_threads",
      category: "t3",
      kind: "read",
      description:
        "List coding threads in T3 Code with their live status, whether they were started in the T3 app or elsewhere. Archived threads are left out.",
      shape: {
        project_slug: z.string().optional().describe("Only this Toro project; omit for every T3 project"),
        status: z.array(z.enum(T3_THREAD_STATUSES)).max(10).optional().describe("Only these statuses, e.g. running or waiting"),
        title: z.string().optional().describe("Only threads whose title contains this"),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.number().int().min(0).optional().describe("nextCursor of the previous page"),
      },
      execute: (args, ctx) =>
        t3.listThreads({
          projectSlug: scopedSlug(args.project_slug, ctx),
          statuses: args.status,
          title: args.title,
          limit: args.limit,
          cursor: args.cursor,
        }),
    }),
    defineTool({
      name: "get_t3_thread",
      category: "t3",
      kind: "read",
      description:
        "Read one T3 Code thread: status, model, branch and its newest messages (oldest first). Older ones: pass earlierPosition as before.",
      shape: {
        thread_id: z.string().min(1).describe("threadId from list_t3_threads"),
        limit: z.number().int().min(1).max(100).optional().describe("Messages to return (default 20)"),
        before: z.number().int().min(0).optional().describe("earlierPosition of the previous page"),
      },
      execute: async (args, ctx) => {
        const thread = await t3.getThread(args.thread_id, { limit: args.limit, before: args.before });
        if (ctx.projectScope && thread.projectSlug !== ctx.projectScope.slug) {
          throw new Error(`This T3 thread does not belong to project "${ctx.projectScope.slug}" (project mode is active)`);
        }
        return thread;
      },
    }),
  ];
}
