import path from "node:path";
import { z } from "zod";
import type { ProjectRow } from "../db/schema.js";
import type { ApprovalService } from "../services/approval.service.js";
import { validateAttachmentPaths } from "../services/attachment.service.js";
import type { CodexExecutionResult, CodexSandboxMode, CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import { sourceLabel } from "../services/link.service.js";
import type { ProjectModeService } from "../services/project-mode.service.js";
import { defineTool, type ToolDefinition, type ToolExecutionContext } from "./define.js";

export type OpenProjectTopic = (project: ProjectRow) => Promise<{
  topicName: string;
  topicUrl: string | null;
  threadId: number;
  created: boolean;
} | null>;

export interface CodexToolServices {
  codexService: CodexService;
  conversationService: ConversationService;
  approvalService: ApprovalService;
  projectModeService?: ProjectModeService;
  openProjectTopic?: OpenProjectTopic;
}

const ATTACHMENTS_ARG = z
  .array(z.string())
  .optional()
  .describe(
    "Absolute paths of files Edoardo sent (from the attachments list) to hand to Codex; images are also shown to it visually"
  );

/** In project mode Codex may only run on the active project. */
function scopedCodexSlug(requested: string | undefined, ctx: ToolExecutionContext): string {
  const scope = ctx.projectScope;
  if (!scope) return requested ?? "host";
  if (requested && requested.trim().toLowerCase() !== scope.slug) {
    throw new Error(
      `Project mode is active for "${scope.slug}": Codex can only run on this project (got "${requested}"). Edoardo can leave project mode with /exit.`
    );
  }
  return scope.slug;
}

function assertCwdInScope(cwd: string | undefined, ctx: ToolExecutionContext): void {
  const scope = ctx.projectScope;
  if (!scope || !cwd) return;
  const rel = path.relative(path.resolve(scope.rootPath), path.resolve(cwd));
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`cwd must be inside the project root ${scope.rootPath} while in project mode`);
  }
}

function assertSessionInScope(
  codexService: CodexService,
  sessionId: string,
  ctx: ToolExecutionContext
): void {
  const scope = ctx.projectScope;
  if (!scope) return;
  const session = codexService.getSession(sessionId);
  if (!session) throw new Error(`Codex session not found: ${sessionId}`);
  if (session.projectId !== scope.id) {
    throw new Error(
      `Codex session ${sessionId} does not belong to project "${scope.slug}" (project mode is active)`
    );
  }
}

function progressFor(
  label: string,
  ctx: ToolExecutionContext
): ((update: string) => void) | undefined {
  const cb = ctx.onCodexProgress;
  return cb ? (update) => cb(label, update) : undefined;
}

/**
 * Codex goes on after the tool has returned, and the chat hears about the result later. The tool returns
 * once the run really began, so a wrong project or folder is its own error.
 */
async function runCodexInBackground(
  label: string,
  ctx: ToolExecutionContext,
  start: (began: () => void) => Promise<CodexExecutionResult>
): Promise<void> {
  let began!: () => void;
  const beginning = new Promise<void>((resolve) => { began = resolve; });
  const promise = start(began);
  // This also handles a later failure: the brain reads the task only when its whole turn is over
  await Promise.race([beginning, promise]);
  ctx.spawnedCodexTasks.push({ label, promise });
}

export function buildCodexTools(services: CodexToolServices): ToolDefinition[] {
  const { codexService, conversationService, approvalService } = services;

  return [
    defineTool({
      name: "list_projects",
      category: "codex",
      kind: "read",
      description: "List all registered local coding projects, with the Telegram/WhatsApp chats linked to each.",
      shape: {},
      execute: async () => {
        const links = conversationService.listProjectLinks();
        return codexService.listProjects().map((p) => ({
          ...p,
          linkedChats: links
            .filter((l) => l.project.id === p.id && l.conversation)
            .map((l) => {
              return {
                linkId: l.link.id,
                platform: sourceLabel(l.conversation!.source),
                title: l.conversation!.title,
                conversationId: l.conversation!.id,
                externalId: l.conversation!.externalId,
                autoTriage: l.link.autoTriage,
                notes: l.link.triageInstructions,
              };
            }),
        }));
      },
    }),

    defineTool({
      name: "register_project",
      category: "codex",
      kind: "safe_write",
      description: "Register a local directory as a named coding project for Codex.",
      shape: {
        slug: z.string().min(1),
        root_path: z.string().min(1),
        name: z.string().optional(),
        description: z.string().optional(),
        default_sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
        default_worktree: z.boolean().optional(),
      },
      execute: async (args) =>
        codexService.registerProject({
          slug: args.slug,
          rootPath: args.root_path,
          name: args.name,
          description: args.description,
          defaultSandbox: args.default_sandbox as CodexSandboxMode | undefined,
          defaultWorktree: args.default_worktree,
        }),
    }),

    defineTool({
      name: "open_project_topic",
      category: "codex",
      kind: "safe_write",
      description:
        "Open (or reuse) the dedicated Telegram subtopic for a project so Edoardo can work on it there. Use from the general chat when Edoardo says he wants to work on a project or open a project topic.",
      shape: {
        project: z.string().min(1).describe("Project name, slug, or folder name under projects dirs"),
        path: z.string().optional().describe("Optional absolute/tilde folder path to register the project"),
      },
      execute: async (args) => {
        const pms = services.projectModeService;
        const opener = services.openProjectTopic;
        if (!pms || !opener) {
          return { ok: false, error: "Project subtopics are not available in this process." };
        }
        const resolved = pms.resolveProject(args.project, args.path);
        if (resolved.status !== "found") {
          return {
            status: resolved.status,
            options: resolved.options.slice(0, 15).map((o) => ({
              slug: o.slug,
              name: o.name,
              rootPath: o.rootPath,
              registered: o.registered,
            })),
          };
        }
        const opened = await opener(resolved.project);
        if (!opened) {
          return {
            status: "topics_unavailable",
            project: resolved.project.slug,
            hint: "Telegram private-chat topics are not enabled; Edoardo can use /project <name> instead.",
          };
        }
        return {
          status: "opened",
          projectSlug: resolved.project.slug,
          projectName: resolved.project.name,
          newlyRegistered: resolved.newlyRegistered,
          created: opened.created,
          topicName: opened.topicName,
          topicUrl: opened.topicUrl,
        };
      },
    }),

    defineTool({
      name: "list_codex_sessions",
      category: "codex",
      kind: "read",
      description: "List recent Toro workers and Codex chats in registered project folders, including active threads.",
      shape: {
        project_slug: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      execute: async (args, ctx) =>
        codexService.listSharedSessions({
          projectSlug: ctx.projectScope ? scopedCodexSlug(args.project_slug, ctx) : args.project_slug,
          limit: args.limit ?? 15,
        }),
    }),

    defineTool({
      name: "get_codex_session",
      category: "codex",
      kind: "read",
      description: "Read a Codex session's latest shared turns and its Toro run history with git summaries.",
      shape: {
        session_id: z.string().min(1),
      },
      execute: async (args, ctx) => {
        assertSessionInScope(codexService, args.session_id, ctx);
        const data = await codexService.getSessionWithRuns(args.session_id);
        if (!data) throw new Error(`Codex session not found: ${args.session_id}`);
        return data;
      },
    }),

    defineTool({
      name: "start_codex_session",
      category: "codex",
      kind: "async_task",
      description:
        "Start a new Codex CLI session to edit code, add features, fix bugs in a registered project (set project_slug) OR run commands/tasks directly on Edoardo's computer (set project_slug='host' and optionally cwd).",
      shape: {
        project_slug: z
          .string()
          .optional()
          .describe("Registered project slug, or 'host' for general computer commands"),
        cwd: z.string().optional().describe("Optional explicit directory path"),
        prompt: z.string().min(1).describe("Detailed instructions for Codex"),
        title: z.string().optional(),
        sandbox_mode: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
        use_worktree: z.boolean().optional(),
        attachments: ATTACHMENTS_ARG,
        wait_for_result: z
          .boolean()
          .optional()
          .describe("Wait until Codex finishes before returning (defaults false in Telegram chat, true in MCP)"),
      },
      execute: async (args, ctx) => {
        const slug = scopedCodexSlug(args.project_slug, ctx);
        assertCwdInScope(args.cwd, ctx);
        const label = `${slug}: ${args.title ?? args.prompt.slice(0, 50)}`;
        const shouldWait = args.wait_for_result ?? ctx.source !== "brain";
        const start = (onSessionCreated?: () => void) => codexService.startSession({
          projectSlug: slug,
          cwd: args.cwd,
          prompt: args.prompt,
          title: args.title,
          sandboxMode: args.sandbox_mode as CodexSandboxMode | undefined,
          useWorktree: args.use_worktree,
          attachments: args.attachments,
          onProgress: progressFor(label, ctx),
          onSessionCreated,
        });
        if (shouldWait) return start();

        await runCodexInBackground(label, ctx, start);
        return {
          status: "started_in_background",
          projectSlug: slug,
          message: "Codex session started asynchronously; results will be posted when complete.",
        };
      },
    }),

    defineTool({
      name: "continue_codex_session",
      category: "codex",
      kind: "async_task",
      description:
        "Resume an existing Codex session by session_id to send follow-up instructions in the same conversation thread.",
      shape: {
        session_id: z.string().min(1),
        prompt: z.string().min(1),
        attachments: ATTACHMENTS_ARG,
        wait_for_result: z.boolean().optional(),
      },
      execute: async (args, ctx) => {
        assertSessionInScope(codexService, args.session_id, ctx);
        const label = `resume ${args.session_id}`;
        const shouldWait = args.wait_for_result ?? ctx.source !== "brain";
        const resume = (onRunStarted?: () => void) => codexService.continueSession({
          sessionId: args.session_id,
          prompt: args.prompt,
          attachments: args.attachments,
          onProgress: progressFor(label, ctx),
          onRunStarted,
        });
        if (shouldWait) return resume();

        await runCodexInBackground(label, ctx, resume);
        return {
          status: "resumed_in_background",
          sessionId: args.session_id,
          message: "Codex session resumed asynchronously; results will be posted when complete.",
        };
      },
    }),

    defineTool({
      name: "propose_codex_session",
      category: "codex",
      kind: "permission_required",
      description:
        "Propose starting or resuming a Codex CLI session as a recommended next step (e.g. after reading a work group or email) and ask Edoardo for permission before launching it.",
      shape: {
        project_slug: z
          .string()
          .optional()
          .describe("Registered project slug, or 'host' for general computer commands"),
        session_id: z
          .string()
          .optional()
          .describe("Provide to propose resuming an existing Codex session instead of starting a new one"),
        prompt: z.string().min(1).describe("Detailed task prompt for Codex"),
        title: z.string().optional().describe("Short task title"),
        use_worktree: z.boolean().optional(),
        attachments: ATTACHMENTS_ARG,
      },
      execute: async (args, ctx) => {
        const isResume = Boolean(args.session_id);
        if (isResume) assertSessionInScope(codexService, args.session_id!, ctx);
        const slug = scopedCodexSlug(args.project_slug, ctx);
        const proj = slug !== "host" ? codexService.getProjectBySlug(slug) : null;
        if (!isResume && slug !== "host" && !proj) {
          throw new Error(`Project not found: ${slug}`);
        }
        const attachments = validateAttachmentPaths(args.attachments);
        const attachmentNote =
          attachments.length > 0
            ? `\nAttachments: ${attachments.map((p) => p.split("/").pop()).join(", ")}`
            : "";
        const useWorktree = args.use_worktree ?? proj?.defaultWorktree ?? false;

        const action = approvalService.createPendingAction({
          actionType: isResume ? "continue_codex_session" : "start_codex_session",
          projectId: proj?.id ?? null,
          sourceConversationId: ctx.conversationId ?? null,
          payload: isResume
            ? { sessionId: args.session_id, prompt: args.prompt, attachments }
            : {
                projectSlug: slug,
                prompt: args.prompt,
                title: args.title ?? args.prompt.slice(0, 70),
                useWorktree,
                attachments,
              },
          previewText: isResume
            ? `Resume Codex session ${args.session_id}:\n${args.prompt}${attachmentNote}`
            : `Run Codex on ${slug}${useWorktree ? " (worktree)" : ""}: ${args.title ?? args.prompt.slice(0, 70)}\nPrompt: ${args.prompt}${attachmentNote}`,
          requestedBy: ctx.source,
          ttlMinutes: 120,
        });
        ctx.createdPendingActions.push(action);
        return {
          status: "pending_confirmation",
          actionId: action.id,
          preview: action.previewText,
        };
      },
    }),
  ];
}

export function buildCancelCodexTool(codexService: CodexService): ToolDefinition {
  return defineTool({
    name: "cancel_codex_session",
    category: "codex",
    kind: "safe_write",
    description: "Cancel a currently running Codex session.",
    shape: {
      session_id: z.string().min(1),
    },
    execute: async (args, ctx) => {
      assertSessionInScope(codexService, args.session_id, ctx);
      return { cancelled: await codexService.cancelSession(args.session_id) };
    },
  });
}
