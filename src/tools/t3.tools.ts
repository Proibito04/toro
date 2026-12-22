import type { ApprovalService } from "../services/approval.service.js";
import { answers, identifier, launch, message, proposeThread, requestId, startInput } from "./t3.inputs.js";
import { z } from "zod";
import { T3_THREAD_STATUSES, type T3Service } from "../services/t3/t3.service.js";
import { defineTool, type ToolDefinition } from "./define.js";
import type { ToolExecutionContext } from "./registry.js";

/** T3 Code runs the coding agents. These read it live; Toro keeps no copy of threads or messages. */
export function buildT3Tools(t3: T3Service, approvals?: ApprovalService): ToolDefinition[] {
  /** In project mode only the active project's threads are visible. */
  const scopedSlug = (requested: string | undefined, ctx: ToolExecutionContext) => {
    const scope = ctx.projectScope;
    if (scope && requested && requested.trim().toLowerCase() !== scope.slug) {
      throw new Error(`Project mode is active for "${scope.slug}": only its T3 threads are available (got "${requested}").`);
    }
    return scope?.slug ?? requested;
  };

  async function checkThread(id: string, ctx: ToolExecutionContext) {
    if (ctx.projectScope && (await t3.getThread(id, { limit: 1 })).projectSlug !== ctx.projectScope.slug) {
      throw new Error(`This T3 thread does not belong to project "${ctx.projectScope.slug}"`);
    }
  }

  const startShape = {
    project_slug: identifier.optional().describe("Omit for scratch outside project mode"),
    title: launch.shape.title,
    message,
    provider_instance_id: identifier.optional(),
    model: identifier.optional(),
    worktree: z.object({
      base_ref: identifier,
      start_from_origin: z.boolean().optional(),
      branch: identifier.optional(),
    }).strict().optional().describe('Omit to use the checkout. {"base_ref":"main"} = new git worktree from that branch'),
    client_request_id: requestId.describe("Unique launch ID. Reuse unchanged on retries."),
  };

  return [
    ...(["start_t3_thread", "propose_t3_thread"] as const).map((name) => defineTool({
      name,
      category: "t3",
      kind: name === "start_t3_thread" ? "async_task" : "permission_required",
      description: name === "start_t3_thread"
        ? "Launch a full-access T3 thread in the background when explicitly requested. Supply provider_instance_id and model together or omit both."
        : "Ask the owner to approve a full-access T3 launch before starting recommended work.",
      shape: startShape,
      execute: async (args, ctx) => {
        const w = args.worktree;
        const input = {
          ...startInput.parse({
            projectSlug: scopedSlug(args.project_slug, ctx),
            title: args.title,
            message: args.message,
            providerInstanceId: args.provider_instance_id,
            model: args.model,
            worktree: w && { baseRef: w.base_ref, startFromOrigin: w.start_from_origin, branch: w.branch },
            clientRequestId: args.client_request_id,
          }),
          origin: ctx.conversationId ?? ctx.source,
        };
        return name === "start_t3_thread" ? t3.startThread(input) : proposeThread(t3, approvals, input, ctx);
      },
    })),
    defineTool({
      name: "list_t3_models",
      category: "t3",
      kind: "read",
      description: "Find live T3 provider instances and models to use together.",
      shape: { search: identifier.optional() },
      execute: (args) => t3.listModels(args.search),
    }),
    defineTool({
      name: "send_t3_message",
      category: "t3",
      kind: "async_task",
      description: "Continue a T3 thread in the background. Reuse client_request_id on retries.",
      shape: { thread_id: identifier, message, client_request_id: requestId.optional() },
      execute: async (args, ctx) => {
        await checkThread(args.thread_id, ctx);
        return t3.sendMessage(args.thread_id, args.message, args.client_request_id, ctx.conversationId ?? ctx.source);
      },
    }),
    defineTool({
      name: "stop_t3_thread",
      category: "t3",
      kind: "safe_write",
      description: "Interrupt the active T3 run.",
      shape: { thread_id: identifier },
      execute: async (args, ctx) => {
        await checkThread(args.thread_id, ctx);
        return t3.stopThread(args.thread_id);
      },
    }),
    defineTool({
      name: "list_t3_questions",
      category: "t3",
      kind: "read",
      description: "Read live pending questions and request IDs for a T3 thread.",
      shape: { thread_id: identifier },
      execute: async (args, ctx) => {
        await checkThread(args.thread_id, ctx);
        return t3.listQuestions(args.thread_id);
      },
    }),
    defineTool({
      name: "answer_t3_question",
      category: "t3",
      kind: "safe_write",
      description: 'Answer a pending T3 user question: answers = {"<question id>": "<choice or text>"}. Cannot grant permissions.',
      shape: { thread_id: identifier, request_id: identifier, answers },
      execute: async (args, ctx) => {
        await checkThread(args.thread_id, ctx);
        return t3.answerQuestion(args.thread_id, args.request_id, args.answers);
      },
    }),
    defineTool({
      name: "list_t3_projects",
      category: "t3",
      kind: "read",
      description:
        "List the projects of T3 Code (the app that runs Edoardo's coding agents) and of Toro, joined by folder. slug null = only in T3 (register_project adds it to Toro); t3ProjectId null = only in Toro (link_t3_project adds it to T3). \"No project\" is T3's own space for threads without a project.",
      shape: {},
      execute: async (_, ctx) => {
        const projects = await t3.listProjects();
        return ctx.projectScope ? projects.filter((p) => p.slug === ctx.projectScope?.slug) : projects;
      },
    }),
    defineTool({
      name: "link_t3_project",
      category: "t3",
      kind: "safe_write",
      description:
        "Add a Toro project's folder to T3 Code as a project, so coding threads can run there. Does nothing when T3 already has the folder. Starts no agent and changes no files.",
      shape: { project_slug: z.string().min(1).describe("Toro project slug (from list_t3_projects)") },
      execute: async (args, ctx) => t3.linkProject(scopedSlug(args.project_slug, ctx)!),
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
        max_chars: z.number().int().min(1).max(20_000).optional().describe("Characters per message; raise it when one comes back truncated"),
      },
      execute: async (args, ctx) => {
        const thread = await t3.getThread(args.thread_id, { limit: args.limit, before: args.before, maxChars: args.max_chars });
        if (ctx.projectScope && thread.projectSlug !== ctx.projectScope.slug) {
          throw new Error(`This T3 thread does not belong to project "${ctx.projectScope.slug}" (project mode is active)`);
        }
        return thread;
      },
    }),
  ];
}
