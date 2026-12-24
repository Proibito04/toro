import { execFile } from "node:child_process";
import { spawnWorker, terminateWorker } from "../utils/child-process.js";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { and, desc, eq, ne } from "drizzle-orm";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import {
  codexRuns,
  codexSessions,
  type CodexRunRow,
  type CodexSessionRow,
  type ProjectRow,
} from "../db/schema.js";
import { childEnvironment } from "../utils/child-env.js";
import { newId, nowIso } from "../utils/ids.js";
import {
  describeAttachmentsForPrompt,
  splitAttachmentPaths,
  validateAttachmentPaths,
} from "./attachment.service.js";
import type { ConversationService } from "./conversation.service.js";
import { CodexAppServer, type CodexThread, type TurnSummary } from "./codex-app-server.js";
import type { JobHandle, JobTrackerService } from "./job-tracker.service.js";
import { ProjectService, type CodexSandboxMode, type RegisterProjectInput } from "./project.service.js";
import type { Logger } from "../utils/logger.js";

const execFileAsync = promisify(execFile);

function imageArgs(attachments: string[]): string[] {
  return splitAttachmentPaths(attachments).images.flatMap((p) => ["--image", p]);
}

export type { CodexSandboxMode, RegisterProjectInput } from "./project.service.js";

export interface StartCodexSessionInput {
  projectSlug?: string; // omit or "host" to run on general computer cwd
  cwd?: string;
  prompt: string;
  title?: string;
  sandboxMode?: CodexSandboxMode;
  useWorktree?: boolean;
  model?: string;
  /** Images are sent as visual inputs. All attachments are listed by path in the prompt. */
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
  /** Called after checking the project and reserving this specific turn. */
  onRunStarted?: () => void;
  /** An incoming project request can supersede an earlier turn's source. */
  origin?: unknown;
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
  readonly projectService: ProjectService;
  private readonly activeRuns = new Map<string, { controller: AbortController; localTurnId?: string }>();
  private onProjectWorked: ((projectId: string) => void) | null = null;

  constructor(
    private readonly database: ToroDatabase,
    private readonly conversationService: ConversationService,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly jobTracker?: JobTrackerService
  ) {
    this.projectService = new ProjectService(database, config.CODEX_DEFAULT_SANDBOX);
  }

  /** Registers a hook invoked whenever Codex work starts on a registered project. */
  setOnProjectWorked(fn: (projectId: string) => void): void {
    this.onProjectWorked = fn;
  }

  // ---- Project Registry (owned by ProjectService; these only pass through) ----

  registerProject(input: RegisterProjectInput): ProjectRow {
    return this.projectService.registerProject(input);
  }

  listProjects(): ProjectRow[] {
    return this.projectService.listProjects();
  }

  getProjectBySlug(slug: string): ProjectRow | null {
    return this.projectService.getProjectBySlug(slug);
  }

  getProjectById(id: string): ProjectRow | null {
    return this.projectService.getProjectById(id);
  }

  removeProject(slug: string): boolean {
    return this.projectService.removeProject(slug);
  }

  // ---- Sessions & Runs ----

  private async connect(): Promise<CodexAppServer | null> {
    const socket = this.config.resolvedCodexSocket;
    if (!socket || !fs.existsSync(socket)) return null;
    try {
      return await CodexAppServer.connect(socket);
    } catch (err) {
      this.logger.warn({ err }, "Could not connect to the local Codex daemon");
      return null;
    }
  }

  /** Convert only Toro's idle exec sessions. Codex retains the source of a resumed
   * thread, so use an interactive fork and keep the original history intact. */
  async shareSessions(sessionId?: string) {
    const server = await this.connect();
    if (!server) throw new Error("The local Codex app server is unavailable");
    const shared: Array<{ sessionId: string; original: string; threadId: string }> = [];
    try {
      const candidates = this.database.db.select().from(codexSessions)
        .where(and(eq(codexSessions.backend, "exec"), ne(codexSessions.status, "running"),
          sessionId ? eq(codexSessions.id, sessionId) : undefined))
        .orderBy(codexSessions.updatedAt).all();
      for (const row of candidates) {
        const original = row.codexThreadId;
        if (!original) continue;
        const [source] = await server.list({ includedThreadIds: [original], limit: 1, exec: true });
        if (source?.id !== original || source.source !== "exec" || source.status.type === "active") continue;
        const cwd = source.cwd;
        if (cwd !== (row.worktreePath ?? row.cwd)) {
          // Some CLI releases only record the managed checkout in the thread metadata.
          if (!row.useWorktree || row.worktreePath || !await this.sameRepository(row.cwd, cwd)) continue;
        }
        const fork = await server.fork(original);
        if (fork.forkedFromId !== original || !await server.lookup(fork.id, cwd)) {
          throw new Error(`Fork ${fork.id} was not visible in Codex for ${row.id}`);
        }
        const changed = this.database.db.update(codexSessions)
          .set({ backend: "app-server", codexThreadId: fork.id, worktreePath: cwd !== row.cwd ? cwd : null })
          .where(and(eq(codexSessions.id, row.id), eq(codexSessions.codexThreadId, original),
            ne(codexSessions.status, "running"))).run();
        if (!changed.changes) throw new Error(`Session changed during import: ${row.id}`);
        shared.push({ sessionId: row.id, original, threadId: fork.id });
        await server.rename(fork.id, row.title).catch((err) =>
          this.logger.warn({ err, threadId: fork.id }, "Could not name Codex thread"));
      }
      return shared;
    } finally {
      server.close();
    }
  }

  /** Local history remains usable without the daemon. External metadata is only
   * returned after confirming visibility for the current Codex account. */
  listSessions(filter?: { projectSlug?: string; limit?: number }) {
    const project = filter?.projectSlug ? this.getProjectBySlug(filter.projectSlug) : null;
    if (filter?.projectSlug && !project) return [];
    const projectMap = new Map(this.listProjects().map((p) => [p.id, p.slug]));
    return this.database.db.select().from(codexSessions)
      .where(and(ne(codexSessions.backend, "external"),
        project ? eq(codexSessions.projectId, project.id) : undefined))
      .orderBy(desc(codexSessions.updatedAt))
      .limit(filter?.limit ?? 20).all()
      .map((row) => ({
        ...row,
        projectSlug: row.projectId ? (projectMap.get(row.projectId) ?? null) : "host",
      }));
  }

  private liveSession(row: CodexSessionRow, thread: CodexThread): CodexSessionRow {
    const status = thread.status.type === "active" || this.activeRuns.has(row.id)
      ? "running"
      : thread.status.type === "systemError" ? "failed" : "idle";
    return {
      ...row,
      status,
      title: thread.name || row.title,
      // The local run log may predate a follow-up made directly in Codex.
      ...(thread.updatedAt > Math.floor(Date.parse(row.updatedAt) / 1000)
        ? { lastPrompt: "", lastResponse: "" } : {}),
      updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
    };
  }

  /** Match exact project roots. Cache just enough metadata for Toro IDs, approvals
   * and project scoping. Read the actual conversation on demand from Codex. */
  async listSharedSessions(filter?: { projectSlug?: string; limit?: number }) {
    const limit = Math.min(100, Math.max(1, filter?.limit || 20));
    const local = this.listSessions({ ...filter, limit });
    const registered = this.listProjects();
    const slug = filter?.projectSlug?.trim().toLowerCase();
    const scope = slug ? registered.find((p) => p.slug === slug) : undefined;
    if (filter?.projectSlug && !scope) return [];
    const roots = new Map((scope ? [scope] : registered).map((p) => [p.rootPath, p]));
    const server = await this.connect();
    if (!server) return local;
    try {
      const byId = new Map<string, CodexThread>();
      if (roots.size) {
        const threads = await server.list({ cwd: [...roots.keys()], limit });
        for (const t of threads) if (roots.has(t.cwd)) byId.set(t.id, t);
      }
      // Include Toro's host sessions, subdirectories and managed worktrees.
      const extra = local.flatMap((s) =>
        s.backend === "app-server" && s.codexThreadId && !byId.has(s.codexThreadId)
          ? [s.codexThreadId] : []);
      if (extra.length) {
        const threads = await server.list({ includedThreadIds: extra, limit: extra.length });
        for (const t of threads) if (extra.includes(t.id)) byId.set(t.id, t);
      }

      const result = local.filter((s) => s.backend === "exec" || !s.codexThreadId || this.activeRuns.has(s.id));
      for (const thread of byId.values()) {
        const project = roots.get(thread.cwd);
        let row = this.database.db.select().from(codexSessions)
          .where(eq(codexSessions.codexThreadId, thread.id)).get();
        if (!row && project) {
          row = this.database.db.insert(codexSessions).values({
            id: newId("cdx"), projectId: project.id, cwd: thread.cwd, backend: "external",
            codexThreadId: thread.id, sandboxMode: "inherit",
            title: thread.name || thread.preview.replace(/\s+/g, " ").slice(0, 100) || "Codex",
            createdAt: new Date(thread.createdAt * 1000).toISOString(),
            updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
          }).returning().get();
        }
        if (!row || (row.worktreePath ?? row.cwd) !== thread.cwd) continue;
        if (row.backend === "external" && (!project || row.projectId !== project.id)) continue;
        // A host job run at a registered root belongs in the same folder as it
        // does in Codex, even if it originally had no project slug in Toro.
        if (row.backend === "app-server" && !row.projectId && project) row.projectId = project.id;
        if (scope && row.projectId !== scope.id) continue;
        if (result.some((s) => s.id === row.id)) continue;
        const projectSlug = row.projectId ? registered.find((p) => p.id === row.projectId)?.slug ?? null : "host";
        result.push({ ...this.liveSession(row, thread), projectSlug });
      }
      return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
    } catch (err) {
      this.logger.warn({ err }, "Could not read Codex project threads");
      return local;
    } finally {
      server.close();
    }
  }

  getSession(sessionId: string): CodexSessionRow | null {
    const row = this.database.db.select().from(codexSessions).where(eq(codexSessions.id, sessionId)).get();
    if (row?.backend === "app-server" && !row.projectId) {
      row.projectId = this.listProjects().find((p) => p.rootPath === (row.worktreePath ?? row.cwd))?.id ?? null;
    }
    return row ?? null;
  }

  private async visibleThread(server: CodexAppServer, session: CodexSessionRow) {
    if (!session.codexThreadId) return null;
    const cwd = session.worktreePath ?? session.cwd;
    if (session.backend === "external" &&
        (!session.projectId || this.getProjectById(session.projectId)?.rootPath !== cwd)) return null;
    return server.lookup(session.codexThreadId, cwd);
  }

  async getSessionWithRuns(sessionId: string): Promise<{
    session: CodexSessionRow;
    project: ProjectRow | null;
    runs: CodexRunRow[];
    turns: TurnSummary[];
    turnId: string | null;
  } | null> {
    let session = this.getSession(sessionId);
    if (!session) return null;
    const project = session.projectId ? this.getProjectById(session.projectId) : null;
    const runs = this.database.db.select().from(codexRuns)
      .where(eq(codexRuns.sessionId, session.id)).orderBy(desc(codexRuns.startedAt)).all();
    const turns: TurnSummary[] = [];
    if (session.backend !== "exec" && session.codexThreadId) {
      const server = await this.connect();
      try {
        if (server) {
          const thread = await this.visibleThread(server, session);
          if (!thread) return null;
          session = this.liveSession(session, thread);
          turns.push(...await server.recentTurns(thread.id));
          if (turns[0]) {
            session.lastPrompt = turns[0].prompt;
            session.lastResponse = turns[0].responseText;
          }
        } else if (session.backend === "external") return null;
      } finally {
        server?.close();
      }
    }
    // Only offer Stop for the exact turn in this snapshot. An unfinished DB row
    // after a process restart does not prove that the local worker is still alive.
    const active = this.activeRuns.get(sessionId);
    const turnId = turns[0]?.status === "inProgress" ? turns[0].id
      : active?.localTurnId && runs[0]?.id === active.localTurnId && !runs[0].finishedAt
        ? active.localTurnId : null;
    return { session, project, runs, turns, turnId };
  }

  async cancelSession(sessionId: string, expectedTurnId?: string): Promise<boolean> {
    if (expectedTurnId !== undefined && !expectedTurnId.trim()) return false;
    const active = this.activeRuns.get(sessionId);
    if (active && (expectedTurnId === undefined || active.localTurnId === expectedTurnId)) {
      if (active.controller.signal.aborted) return false;
      active.controller.abort(new Error("Codex cancelled"));
      return true;
    }
    const session = this.getSession(sessionId);
    if (!session || session.backend === "exec") return false;
    const server = await this.connect();
    if (!server) return false;
    try {
      const thread = await this.visibleThread(server, session);
      if (thread?.status.type !== "active") return false;
      const [turn] = await server.recentTurns(thread.id, 1);
      if (turn?.status !== "inProgress" || (expectedTurnId && turn.id !== expectedTurnId)) return false;
      await server.interrupt(thread.id, turn.id);
      return true;
    } finally {
      server.close();
    }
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
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`Working directory does not exist: ${cwd}`);
    }
    const attachments = validateAttachmentPaths(input.attachments);
    const prompt = `${input.prompt}${describeAttachmentsForPrompt(attachments)}`;

    const sandboxMode: CodexSandboxMode =
      input.sandboxMode ??
      (project?.defaultSandbox as CodexSandboxMode | undefined) ??
      this.config.CODEX_DEFAULT_SANDBOX;
    const isGitRepo = await this.isInsideGitRepo(cwd);
    const useWorktree = input.useWorktree ?? project?.defaultWorktree ?? false;
    if (useWorktree && !isGitRepo) throw new Error("Cannot verify the Git repository for the requested worktree.");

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
      backend: "exec",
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
    try {
      input.onSessionCreated?.(sessionRow);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.database.db
        .update(codexSessions)
        .set({ status: "failed", lastResponse: msg, updatedAt: nowIso() })
        .where(eq(codexSessions.id, sessionId))
        .run();
      throw err;
    }

    return this.runSession(sessionRow, prompt, attachments, isGitRepo, input);
  }

  async continueSession(input: ContinueCodexSessionInput): Promise<CodexExecutionResult> {
    const session = this.getSession(input.sessionId);
    if (!session) throw new Error(`Codex session not found: ${input.sessionId}`);
    if (!session.codexThreadId) {
      throw new Error(`Codex session ${session.id} has no recorded codex_thread_id and cannot be resumed`);
    }

    const attachments = validateAttachmentPaths(input.attachments);
    const prompt = `${input.prompt}${describeAttachmentsForPrompt(attachments)}`;
    const isGitRepo = await this.isInsideGitRepo(session.worktreePath ?? session.cwd);
    return this.runSession(session, prompt, attachments, isGitRepo, input);
  }

  private async runSession(
    session: CodexSessionRow,
    prompt: string,
    attachments: string[],
    isGitRepo: boolean,
    input: StartCodexSessionInput | ContinueCodexSessionInput
  ) {
    const busy = () => new Error(`Codex session ${session.id} is already running`);
    if (this.activeRuns.has(session.id)) throw busy();
    const controller = new AbortController();
    this.activeRuns.set(session.id, { controller });
    const cwd = session.worktreePath ?? session.cwd;
    const model = input.model ?? (session.backend === "external" ? undefined : this.config.CODEX_WORK_MODEL);
    let server: CodexAppServer | null = null;
    try {
      // Only a new job can fall back to exec. Never replay a submitted prompt on a
      // second backend or try to take over the daemon's thread writer lock.
      if (session.backend !== "exec" || (!session.codexThreadId && !session.useWorktree)) {
        server = await this.connect();
      }
      if (session.codexThreadId) {
        if (session.backend !== "exec") {
          if (!server) throw new Error("Reconnect the local Codex app server to continue this thread");
          const live = await this.visibleThread(server, session);
          if (!live) throw new Error("Codex thread is unavailable in this project or account");
          if (live.status.type === "active") throw busy();
        }
        this.database.db.update(codexSessions)
          .set({ status: "running", lastPrompt: prompt, updatedAt: nowIso(),
            ...(input.origin ? { originJson: JSON.stringify(input.origin) } : {}) })
          .where(eq(codexSessions.id, session.id)).run();
      }

      const result = await this.executeCodexRun({
        session, server, controller, attachments, model, prompt, cwd, isGitRepo,
        onProgress: input.onProgress,
        onRunStarted: "onRunStarted" in input ? input.onRunStarted : undefined,
      });
      // Only the CLI can provision a managed worktree. Once its writer exits,
      // make the completed history available for follow-ups from both clients.
      if (!server && session.useWorktree && result.session.codexThreadId &&
          this.config.resolvedCodexSocket && fs.existsSync(this.config.resolvedCodexSocket)) {
        await this.shareSessions(session.id).catch((err) =>
          this.logger.warn({ err, sessionId: session.id }, "Could not share Codex worktree session"));
        result.session = this.getSession(session.id)!;
      }
      return result;
    } finally {
      server?.close();
      this.activeRuns.delete(session.id);
    }
  }

  private async executeCodexRun(params: {
    session: CodexSessionRow;
    server: CodexAppServer | null;
    controller: AbortController;
    attachments: string[];
    model?: string;
    prompt: string;
    cwd: string;
    isGitRepo: boolean;
    onProgress?: (update: string) => void;
    onRunStarted?: () => void;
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

    let job: JobHandle | undefined;
    let persisted = false;
    try {
      if (!params.server) this.activeRuns.get(params.session.id)!.localTurnId = runId;
      params.onRunStarted?.();
      this.logger.info(
        { sessionId: params.session.id, backend: params.server ? "app-server" : "exec" },
        "Starting Codex run"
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
      job = this.jobTracker?.startJob({
        kind: "codex",
        title: `Codex [${projectSlug}]: ${params.session.title}`,
        phase: "Starting Codex worker…",
        meta: { projectSlug, sessionId: params.session.id },
        cancel: () => {
          params.controller.abort(new Error("Codex cancelled"));
        },
      });

      const reportProgress = (update: string) => {
        if (job) {
          const pretty = update.startsWith("cmd: ") ? `$ ${update.slice(5)}` : update;
          job.setPhase(pretty);
          job.addMilestone(pretty, "done");
        }
        try {
          params.onProgress?.(update);
        } catch (err) {
          this.logger.warn({ err, sessionId: params.session.id }, "Codex progress callback failed");
        }
      };

      const stderrChunks: string[] = [];
      const fallbackStdoutLines: string[] = [];

      const { session, server, controller, model, cwd } = params;
      const { signal } = controller;
      const timer = setTimeout(() => {
        controller.abort(new Error(`Codex timed out after ${this.config.CODEX_TIMEOUT_MS}ms`));
      }, this.config.CODEX_TIMEOUT_MS);
      timer.unref?.();
      let exitCode = 1;
      try {
        signal.throwIfAborted();
        if (server) {
          const thread = await server.open({
            threadId: session.codexThreadId ?? undefined,
            cwd, model,
            // A Codex-created chat retains its own settings, including approvals.
            sandbox: session.backend === "external" ? undefined
              : this.config.CODEX_BYPASS_SANDBOX ? "danger-full-access" : session.sandboxMode,
          });
          if (thread.status.type === "active") throw new Error("Codex thread is already active");
          if (thread.cwd !== cwd || (session.codexThreadId && session.codexThreadId !== thread.id)) {
            throw new Error("Codex opened a different thread or project");
          }
          parsed.threadId = thread.id;
          parsed.eventsSummary.push(`thread.started (${thread.id})`);
          if (!session.codexThreadId) {
            this.database.db.update(codexSessions)
              .set({ backend: "app-server", codexThreadId: thread.id })
              .where(eq(codexSessions.id, session.id)).run();
            signal.throwIfAborted();
            await server.rename(thread.id, session.title).catch((err) =>
              this.logger.warn({ err, threadId: thread.id }, "Could not name Codex thread"));
          }
          parsed.lastAssistantMessage = await server.runTurn({
            threadId: thread.id, prompt: params.prompt, images: splitAttachmentPaths(params.attachments).images,
            signal, model,
            onProgress: (update) => {
              parsed.eventsSummary.push(update);
              reportProgress(update);
            },
          });
          parsed.eventsSummary.push("turn.completed");
          exitCode = 0;
        } else {
          const args = session.codexThreadId
            ? ["exec", "resume", session.codexThreadId, ...imageArgs(params.attachments), "--json"]
            : ["exec", ...imageArgs(params.attachments), "--json", "-C", cwd];
          if (this.config.CODEX_BYPASS_SANDBOX) args.push("--dangerously-bypass-approvals-and-sandbox");
          else if (!session.codexThreadId) args.push("-s", session.sandboxMode);
          if (!session.codexThreadId && session.useWorktree) args.push("--worktree");
          if (!params.isGitRepo) args.push("--skip-git-repo-check");
          if (model) args.push("-m", model);
          args.push("-");
          exitCode = await this.runCli(args, cwd, params.prompt, signal, stderrChunks, (line) =>
            this.handleJsonlLine(line, parsed, fallbackStdoutLines, reportProgress));
        }
      } catch (err) {
        const error = signal.aborted ? signal.reason : err;
        stderrChunks.push(error instanceof Error ? error.message : String(error));
        parsed.eventsSummary.push(`error: ${stderrChunks.at(-1)}`);
      } finally {
        clearTimeout(timer);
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
      persisted = true;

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
    } catch (err) {
      if (!persisted) {
        const msg = err instanceof Error ? err.message : String(err);
        const finishedAt = nowIso();
        const durationMs = Date.now() - startedMs;
        if (job && !job.isFinished()) job.fail(msg);
        this.database.db
          .update(codexRuns)
          .set({ responseText: msg, exitCode: 1, durationMs, finishedAt })
          .where(eq(codexRuns.id, runId))
          .run();
        this.database.db
          .update(codexSessions)
          .set({ status: "failed", lastResponse: msg, updatedAt: finishedAt })
          .where(eq(codexSessions.id, params.session.id))
          .run();
      }
      throw err;
    }
  }

  private runCli(
    args: string[], cwd: string, prompt: string, signal: AbortSignal,
    stderr: string[], onLine: (line: string) => void
  ): Promise<number> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const child = spawnWorker(this.config.CODEX_BIN, args, cwd);
      let killTimer: NodeJS.Timeout | undefined;
      let settled = false;
      const cleanup = () => {
        clearTimeout(killTimer);
        killTimer = undefined;
        signal.removeEventListener("abort", stop);
      };
      const stop = () => {
        if (settled) return;
        killTimer = terminateWorker(child, () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(signal.reason);
        });
      };
      signal.addEventListener("abort", stop, { once: true });
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (settled) return;
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) onLine(line);
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (!settled) stderr.push(chunk);
      });
      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      // Codex may stop before it has read the prompt. Its exit code and stderr say why.
      child.stdin.on("error", () => undefined);
      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (buffer.trim()) onLine(buffer.trim());
        if (signal.aborted) reject(signal.reason);
        else resolve(code ?? 1);
      });
      child.stdin.end(prompt);
    });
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

  private async sameRepository(a: string, b: string): Promise<boolean> {
    const commonDir = async (cwd: string) => {
      const { stdout } = await execFileAsync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd, env: childEnvironment(), timeout: 10_000,
      });
      return fs.realpathSync(stdout.trim());
    };
    try {
      return await commonDir(a) === await commonDir(b);
    } catch {
      return false;
    }
  }

  private async isInsideGitRepo(dir: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: dir, env: childEnvironment(), timeout: 10_000,
      });
      return stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  private async getGitSummary(dir: string): Promise<string | null> {
    // Git can run programs named in the configuration of a repository that Codex just edited
    const options = { cwd: dir, env: childEnvironment(), timeout: 10_000 };
    try {
      const [statusRes, diffRes] = await Promise.all([
        execFileAsync("git", ["status", "--short"], options),
        execFileAsync("git", ["diff", "--stat"], options),
      ]);
      const parts = [statusRes.stdout.trimEnd(), diffRes.stdout.trim()].filter(Boolean);
      return parts.length > 0 ? parts.join("\n") : null;
    } catch {
      return null;
    }
  }
}
