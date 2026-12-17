import { spawn, execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { desc, eq } from "drizzle-orm";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import {
  codexRuns,
  codexSessions,
  projects,
  type CodexRunRow,
  type CodexSessionRow,
  type ProjectRow,
} from "../db/schema.js";
import { newId, nowIso } from "../utils/ids.js";
import {
  describeAttachmentsForPrompt,
  splitAttachmentPaths,
  validateAttachmentPaths,
} from "./attachment.service.js";
import type { ConversationService } from "./conversation.service.js";
import type { JobHandle, JobTrackerService } from "./job-tracker.service.js";
import type { Logger } from "../utils/logger.js";

const execFileAsync = promisify(execFile);

function imageArgs(attachments: string[]): string[] {
  return splitAttachmentPaths(attachments).images.flatMap((p) => ["--image", p]);
}

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface RegisterProjectInput {
  slug: string;
  name?: string;
  rootPath: string;
  description?: string;
  defaultSandbox?: CodexSandboxMode;
  defaultWorktree?: boolean;
}

export interface StartCodexSessionInput {
  projectSlug?: string; // omit or "host" to run on general computer cwd
  cwd?: string;
  prompt: string;
  title?: string;
  sandboxMode?: CodexSandboxMode;
  useWorktree?: boolean;
  model?: string;
  /** Files to hand to Codex: images go through `--image`, every path is listed in the prompt. */
  attachments?: string[];
  onProgress?: (update: string) => void;
  /** The chat request this work answers (stored on the session as JSON) */
  origin?: unknown;
  /** Called once the session row exists, before Codex runs */
  onSessionCreated?: (session: CodexSessionRow) => void;
}

export interface ContinueCodexSessionInput {
  sessionId: string;
  prompt: string;
  model?: string;
  attachments?: string[];
  onProgress?: (update: string) => void;
}

export interface CodexExecutionResult {
  session: CodexSessionRow;
  run: CodexRunRow;
  responseText: string;
  gitDiffStat: string | null;
  exitCode: number;
}

interface ParsedCodexJsonl {
  threadId: string | null;
  lastAssistantMessage: string;
  eventsSummary: string[];
  worktreePath: string | null;
}

function extractTextFromCodexEvent(event: Record<string, unknown>): string | null {
  // Handle common Codex CLI --json event shapes
  const item = event.item as Record<string, unknown> | undefined;
  if (item && typeof item === "object") {
    const itemType = String(item.type ?? "");
    if (itemType === "agent_message" || itemType === "message" || itemType === "assistant_message") {
      if (typeof item.text === "string" && item.text.trim()) return item.text.trim();
      if (Array.isArray(item.content)) {
        const parts = item.content
          .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
          .filter(Boolean);
        if (parts.length > 0) return parts.join("\n").trim();
      }
    }
  }

  const msg = event.msg as Record<string, unknown> | undefined;
  if (msg && typeof msg === "object") {
    if (msg.type === "agent_message" && typeof msg.message === "string") {
      return msg.message.trim();
    }
  }

  if (typeof event.last_agent_message === "string" && event.last_agent_message.trim()) {
    return event.last_agent_message.trim();
  }
  if (event.type === "agent_message" && typeof event.text === "string") {
    return event.text.trim();
  }
  return null;
}

function summarizeEvent(event: Record<string, unknown>): string | null {
  const type = String(event.type ?? "");
  const item = event.item as Record<string, unknown> | undefined;
  if (type === "thread.started") return `thread.started (${event.thread_id ?? ""})`;
  if (type === "item.completed" && item) {
    const itemType = String(item.type ?? "");
    if (itemType === "command_execution" && typeof item.command === "string") {
      return `cmd: ${item.command.slice(0, 120)}`;
    }
    if (itemType === "file_change") {
      return `file_change`;
    }
    if (itemType === "agent_message") {
      return `agent_message`;
    }
  }
  if (type === "turn.completed") return "turn.completed";
  if (type === "error" && typeof event.message === "string") return `error: ${event.message}`;
  return null;
}

export class CodexService {
  private readonly activeProcesses = new Map<string, ChildProcess>();
  private onProjectWorked: ((projectId: string) => void) | null = null;

  constructor(
    private readonly database: ToroDatabase,
    private readonly conversationService: ConversationService,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly jobTracker?: JobTrackerService
  ) {}

  /** Registers a hook invoked whenever Codex work starts on a registered project. */
  setOnProjectWorked(fn: (projectId: string) => void): void {
    this.onProjectWorked = fn;
  }

  // ---- Project Registry ----

  registerProject(input: RegisterProjectInput): ProjectRow {
    const slug = input.slug.trim().toLowerCase();
    const resolvedPath = path.resolve(input.rootPath);
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
      throw new Error(`Project directory does not exist: ${resolvedPath}`);
    }

    const existing = this.getProjectBySlug(slug);
    const ts = nowIso();
    if (existing) {
      this.database.db
        .update(projects)
        .set({
          name: input.name ?? existing.name,
          rootPath: resolvedPath,
          description: input.description ?? existing.description,
          defaultSandbox: input.defaultSandbox ?? existing.defaultSandbox,
          defaultWorktree:
            input.defaultWorktree !== undefined ? input.defaultWorktree : existing.defaultWorktree,
          updatedAt: ts,
        })
        .where(eq(projects.id, existing.id))
        .run();
      return this.getProjectById(existing.id)!;
    }

    const row: ProjectRow = {
      id: newId("proj"),
      slug,
      name: input.name ?? slug,
      rootPath: resolvedPath,
      description: input.description ?? "",
      defaultSandbox: input.defaultSandbox ?? this.config.CODEX_DEFAULT_SANDBOX,
      defaultWorktree: input.defaultWorktree ?? false,
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(projects).values(row).run();
    return row;
  }

  listProjects(): ProjectRow[] {
    return this.database.db.select().from(projects).orderBy(projects.slug).all();
  }

  getProjectBySlug(slug: string): ProjectRow | null {
    return (
      this.database.db
        .select()
        .from(projects)
        .where(eq(projects.slug, slug.trim().toLowerCase()))
        .get() ?? null
    );
  }

  getProjectById(id: string): ProjectRow | null {
    return this.database.db.select().from(projects).where(eq(projects.id, id)).get() ?? null;
  }

  removeProject(slug: string): boolean {
    const res = this.database.db
      .delete(projects)
      .where(eq(projects.slug, slug.trim().toLowerCase()))
      .run();
    return res.changes > 0;
  }

  // ---- Sessions & Runs ----

  listSessions(filter?: { projectSlug?: string; limit?: number }): Array<
    CodexSessionRow & { projectSlug: string | null }
  > {
    const limit = filter?.limit ?? 20;
    let projectId: string | undefined;
    if (filter?.projectSlug) {
      const p = this.getProjectBySlug(filter.projectSlug);
      if (!p) return [];
      projectId = p.id;
    }

    const rows = projectId
      ? this.database.db
          .select()
          .from(codexSessions)
          .where(eq(codexSessions.projectId, projectId))
          .orderBy(desc(codexSessions.updatedAt))
          .limit(limit)
          .all()
      : this.database.db
          .select()
          .from(codexSessions)
          .orderBy(desc(codexSessions.updatedAt))
          .limit(limit)
          .all();

    const projectMap = new Map(this.listProjects().map((p) => [p.id, p.slug]));
    return rows.map((r) => ({
      ...r,
      projectSlug: r.projectId ? (projectMap.get(r.projectId) ?? null) : "host",
    }));
  }

  getSession(sessionId: string): CodexSessionRow | null {
    return (
      this.database.db.select().from(codexSessions).where(eq(codexSessions.id, sessionId)).get() ??
      null
    );
  }

  getSessionWithRuns(sessionId: string): {
    session: CodexSessionRow;
    project: ProjectRow | null;
    runs: CodexRunRow[];
  } | null {
    const session = this.getSession(sessionId);
    if (!session) return null;
    const project = session.projectId ? this.getProjectById(session.projectId) : null;
    const runs = this.database.db
      .select()
      .from(codexRuns)
      .where(eq(codexRuns.sessionId, session.id))
      .orderBy(desc(codexRuns.startedAt))
      .all();
    return { session, project, runs };
  }

  cancelSession(sessionId: string): boolean {
    const proc = this.activeProcesses.get(sessionId);
    if (!proc) return false;
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const forceKill = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 4000);
    forceKill.unref?.();
    this.activeProcesses.delete(sessionId);
    this.database.db
      .update(codexSessions)
      .set({ status: "idle", updatedAt: nowIso() })
      .where(eq(codexSessions.id, sessionId))
      .run();
    return true;
  }

  async startSession(input: StartCodexSessionInput): Promise<CodexExecutionResult> {
    let project: ProjectRow | null = null;
    if (input.projectSlug && input.projectSlug.toLowerCase() !== "host") {
      project = this.getProjectBySlug(input.projectSlug);
      if (!project) {
        throw new Error(`Project not found: ${input.projectSlug}`);
      }
      this.onProjectWorked?.(project.id);
    }

    const cwd = path.resolve(input.cwd ?? project?.rootPath ?? this.config.CODEX_DEFAULT_CWD);
    if (!fs.existsSync(cwd)) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }
    const attachments = validateAttachmentPaths(input.attachments);
    const prompt = `${input.prompt}${describeAttachmentsForPrompt(attachments)}`;

    const sandboxMode: CodexSandboxMode =
      input.sandboxMode ??
      (project?.defaultSandbox as CodexSandboxMode | undefined) ??
      this.config.CODEX_DEFAULT_SANDBOX;
    const isGitRepo = await this.isInsideGitRepo(cwd);
    const useWorktree = isGitRepo
      ? (input.useWorktree ?? project?.defaultWorktree ?? false)
      : false;

    const ts = nowIso();
    const sessionId = newId("cdx");
    const conv = this.conversationService.getOrCreateConversation({
      source: "codex",
      externalId: sessionId,
      chatType: "codex",
      title: input.title ?? `${project ? project.slug : "host"}: ${input.prompt.slice(0, 60)}`,
    });

    const sessionRow: CodexSessionRow = {
      id: sessionId,
      projectId: project?.id ?? null,
      cwd,
      codexThreadId: null,
      title: input.title ?? input.prompt.slice(0, 80),
      status: "running",
      sandboxMode,
      useWorktree,
      worktreePath: null,
      lastPrompt: prompt,
      lastResponse: "",
      conversationId: conv.id,
      originJson: input.origin ? JSON.stringify(input.origin) : null,
      createdAt: ts,
      updatedAt: ts,
    };

    this.database.db.insert(codexSessions).values(sessionRow).run();
    input.onSessionCreated?.(sessionRow);

    // Images go right after the subcommand: `--image` takes several values, and the next
    // flag ends the list (otherwise it would swallow the trailing "-" stdin marker).
    const args = ["exec", ...imageArgs(attachments), "--json", "-C", cwd];
    if (this.config.CODEX_BYPASS_SANDBOX) {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    } else {
      args.push("-s", sandboxMode);
    }
    if (useWorktree) {
      args.push("--worktree");
    }
    if (!isGitRepo) {
      args.push("--skip-git-repo-check");
    }
    const model = input.model ?? this.config.CODEX_WORK_MODEL;
    if (model) {
      args.push("-m", model);
    }
    args.push("-");

    return this.executeCodexRun({
      session: sessionRow,
      args,
      prompt,
      cwd,
      isGitRepo,
      onProgress: input.onProgress,
    });
  }

  async continueSession(input: ContinueCodexSessionInput): Promise<CodexExecutionResult> {
    const session = this.getSession(input.sessionId);
    if (!session) {
      throw new Error(`Codex session not found: ${input.sessionId}`);
    }
    if (this.activeProcesses.has(session.id)) {
      throw new Error(`Codex session ${session.id} is already running`);
    }
    if (!session.codexThreadId) {
      throw new Error(
        `Codex session ${session.id} has no recorded codex_thread_id and cannot be resumed`
      );
    }

    const attachments = validateAttachmentPaths(input.attachments);
    const prompt = `${input.prompt}${describeAttachmentsForPrompt(attachments)}`;

    const isGitRepo = await this.isInsideGitRepo(session.cwd);
    const args = ["exec", "resume", session.codexThreadId, ...imageArgs(attachments), "--json"];
    if (this.config.CODEX_BYPASS_SANDBOX) {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    }
    if (!isGitRepo) {
      args.push("--skip-git-repo-check");
    }
    const model = input.model ?? this.config.CODEX_WORK_MODEL;
    if (model) {
      args.push("-m", model);
    }
    args.push("-");

    this.database.db
      .update(codexSessions)
      .set({ status: "running", lastPrompt: prompt, updatedAt: nowIso() })
      .where(eq(codexSessions.id, session.id))
      .run();

    return this.executeCodexRun({
      session: this.getSession(session.id)!,
      args,
      prompt,
      cwd: session.worktreePath ?? session.cwd,
      isGitRepo,
      onProgress: input.onProgress,
    });
  }

  private async executeCodexRun(params: {
    session: CodexSessionRow;
    args: string[];
    prompt: string;
    cwd: string;
    isGitRepo: boolean;
    onProgress?: (update: string) => void;
  }): Promise<CodexExecutionResult> {
    const startedMs = Date.now();
    const runId = newId("run");
    const startedAt = nowIso();

    if (params.session.conversationId) {
      this.conversationService.appendMessage({
        conversationId: params.session.conversationId,
        role: "user",
        senderName: "Edoardo",
        content: params.prompt,
      });
    }

    this.database.db
      .insert(codexRuns)
      .values({
        id: runId,
        sessionId: params.session.id,
        prompt: params.prompt,
        responseText: "",
        eventsSummaryJson: "[]",
        gitDiffStat: null,
        exitCode: null,
        durationMs: null,
        startedAt,
        finishedAt: null,
      })
      .run();

    this.logger.info(
      { sessionId: params.session.id, bin: this.config.CODEX_BIN, args: params.args },
      "Spawning Codex CLI run"
    );

    const parsed: ParsedCodexJsonl = {
      threadId: params.session.codexThreadId,
      lastAssistantMessage: "",
      eventsSummary: [],
      worktreePath: params.session.worktreePath,
    };

    const projectSlug = params.session.projectId
      ? (this.getProjectById(params.session.projectId)?.slug ?? "project")
      : "host";
    const job: JobHandle | undefined = this.jobTracker?.startJob({
      kind: "codex",
      title: `Codex [${projectSlug}]: ${params.session.title}`,
      phase: "Starting Codex worker…",
      meta: { projectSlug, sessionId: params.session.id },
      cancel: () => {
        this.cancelSession(params.session.id);
      },
    });

    const reportProgress = (update: string) => {
      if (job) {
        const pretty = update.startsWith("cmd: ") ? `$ ${update.slice(5)}` : update;
        job.setPhase(pretty);
        job.addMilestone(pretty, "done");
      }
      params.onProgress?.(update);
    };

    const stderrChunks: string[] = [];
    const fallbackStdoutLines: string[] = [];

    let exitCode: number;
    try {
      exitCode = await new Promise<number>((resolve, reject) => {
        const child = spawn(this.config.CODEX_BIN, params.args, {
          cwd: params.cwd,
          env: process.env,
          stdio: ["pipe", "pipe", "pipe"],
        });

        this.activeProcesses.set(params.session.id, child);
        let settled = false;
        let killTimer: NodeJS.Timeout | null = null;

        const timer = setTimeout(() => {
          stderrChunks.push(`Timed out after ${this.config.CODEX_TIMEOUT_MS}ms`);
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            if (!settled) {
              settled = true;
              this.activeProcesses.delete(params.session.id);
              resolve(1);
            }
          }, 4000);
          killTimer.unref?.();
        }, this.config.CODEX_TIMEOUT_MS);

        const cleanup = () => {
          clearTimeout(timer);
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = null;
          }
        };

        let stdoutBuffer = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdoutBuffer += chunk;
          let idx: number;
          while ((idx = stdoutBuffer.indexOf("\n")) !== -1) {
            const line = stdoutBuffer.slice(0, idx).trim();
            stdoutBuffer = stdoutBuffer.slice(idx + 1);
            if (!line) continue;
            this.handleJsonlLine(line, parsed, fallbackStdoutLines, reportProgress);
          }
        });

        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderrChunks.push(chunk);
        });

        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          this.activeProcesses.delete(params.session.id);
          reject(err);
        });

        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          cleanup();
          this.activeProcesses.delete(params.session.id);
          if (stdoutBuffer.trim()) {
            this.handleJsonlLine(stdoutBuffer.trim(), parsed, fallbackStdoutLines, reportProgress);
          }
          resolve(code ?? 1);
        });

        child.stdin.write(params.prompt);
        child.stdin.end();
      });
    } catch (err) {
      job?.fail(err instanceof Error ? err.message : String(err));
      throw err;
    }

    const durationMs = Date.now() - startedMs;
    const finishedAt = nowIso();
    const stderrText = stderrChunks.join("").trim();
    const responseText =
      parsed.lastAssistantMessage ||
      fallbackStdoutLines.join("\n").trim() ||
      (exitCode !== 0 ? `Codex failed (exit ${exitCode}): ${stderrText}` : "(No assistant response)");

    if (exitCode === 0) {
      job?.complete(`exit 0 (${params.session.id})`);
    } else if (!job?.isFinished()) {
      job?.fail(stderrText || `exit ${exitCode}`);
    }

    const gitDiffStat = params.isGitRepo
      ? await this.getGitSummary(parsed.worktreePath ?? params.cwd)
      : null;

    const finalStatus = exitCode === 0 ? "idle" : "failed";

    this.database.db
      .update(codexRuns)
      .set({
        responseText,
        eventsSummaryJson: JSON.stringify(parsed.eventsSummary),
        gitDiffStat,
        exitCode,
        durationMs,
        finishedAt,
      })
      .where(eq(codexRuns.id, runId))
      .run();

    this.database.db
      .update(codexSessions)
      .set({
        codexThreadId: parsed.threadId ?? params.session.codexThreadId,
        worktreePath: parsed.worktreePath ?? params.session.worktreePath,
        status: finalStatus,
        lastResponse: responseText,
        updatedAt: finishedAt,
      })
      .where(eq(codexSessions.id, params.session.id))
      .run();

    if (params.session.conversationId) {
      const logContent = gitDiffStat
        ? `${responseText}\n\n[Git summary]\n${gitDiffStat}`
        : responseText;
      this.conversationService.appendMessage({
        conversationId: params.session.conversationId,
        role: "assistant",
        senderName: "Codex",
        content: logContent,
        metadata: { exitCode, durationMs, threadId: parsed.threadId },
      });
    }

    const updatedSession = this.getSession(params.session.id)!;
    const updatedRun = this.database.db
      .select()
      .from(codexRuns)
      .where(eq(codexRuns.id, runId))
      .get()!;

    return {
      session: updatedSession,
      run: updatedRun,
      responseText,
      gitDiffStat,
      exitCode,
    };
  }

  private handleJsonlLine(
    line: string,
    parsed: ParsedCodexJsonl,
    fallbackLines: string[],
    onProgress?: (update: string) => void
  ): void {
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (typeof event.thread_id === "string" && event.thread_id) {
        parsed.threadId = event.thread_id;
      } else if (typeof event.session_id === "string" && event.session_id) {
        parsed.threadId = event.session_id;
      }
      if (typeof event.worktree_path === "string" && event.worktree_path) {
        parsed.worktreePath = event.worktree_path;
      }

      const text = extractTextFromCodexEvent(event);
      if (text) {
        parsed.lastAssistantMessage = text;
      }

      const summary = summarizeEvent(event);
      if (summary) {
        parsed.eventsSummary.push(summary);
        if (
          onProgress &&
          (summary.startsWith("cmd:") || summary === "file_change" || summary.startsWith("error:"))
        ) {
          onProgress(summary === "file_change" ? "Editing files…" : summary);
        }
      }
    } catch {
      fallbackLines.push(line);
    }
  }

  private async isInsideGitRepo(dir: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: dir,
      });
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  private async getGitSummary(dir: string): Promise<string | null> {
    try {
      const [statusRes, diffRes] = await Promise.all([
        execFileAsync("git", ["status", "--short"], { cwd: dir }),
        execFileAsync("git", ["diff", "--stat"], { cwd: dir }),
      ]);
      const parts = [statusRes.stdout.trim(), diffRes.stdout.trim()].filter(Boolean);
      return parts.length > 0 ? parts.join("\n") : null;
    } catch {
      return null;
    }
  }
}
