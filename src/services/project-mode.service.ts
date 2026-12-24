import { execFile } from "node:child_process";
import { childEnvironment } from "../utils/child-env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import type { CodexSessionRow, ProjectRow } from "../db/schema.js";
import { nowIso } from "../utils/ids.js";
import type { Logger } from "../utils/logger.js";
import type { ApprovalService } from "./approval.service.js";
import type { AttachmentService } from "./attachment.service.js";
import type { CodexService } from "./codex.service.js";
import type { T3Service, T3ThreadView } from "./t3/t3.service.js";
import type { ConversationService } from "./conversation.service.js";
import type { MemoryService } from "./memory.service.js";

const execFileAsync = promisify(execFile);

const T3_STATUS_WAIT_MS = 3000;

const SETTING_PREFIX = "telegram_project_mode:";

const SKIPPED_TOP_LEVEL = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
  "target",
  ".turbo",
  ".cache",
]);

const DOC_CANDIDATES = ["AGENTS.md", "CLAUDE.md", "README.md", "readme.md", "README"];

export interface ProjectModeState {
  projectSlug: string;
  enteredAt: string;
  pinnedMessageId?: number;
}

export interface ProjectStatusSnapshot {
  project: ProjectRow;
  git: {
    branch: string;
    changedFiles: number;
    status: string;
    log: string;
  } | null;
  runningWorkers: number;
  recentSessions: CodexSessionRow[];
  linkedChats: string[];
  waitingAttachments: number;
}

export interface ProjectOption {
  registered: boolean;
  slug: string;
  name: string;
  rootPath: string;
  description: string;
}

export type ResolveProjectResult =
  | { status: "found"; project: ProjectRow; newlyRegistered: boolean }
  | { status: "ambiguous"; options: ProjectOption[] }
  | { status: "not_found"; options: ProjectOption[] };

export function slugifyProjectName(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}… [+${t.length - max} chars]` : t;
}

/**
 * "Project mode" for the private Telegram bot: while active, every message in the chat is
 * scoped to one registered project (its own chat history, context and Codex workers).
 * State is persisted in app_settings so it survives daemon restarts.
 */
export class ProjectModeService {
  constructor(
    private readonly deps: {
      config: AppConfig;
      database: ToroDatabase;
      codexService: CodexService;
      /** Coding work runs in T3 when Toro is signed in to it */
      t3Service?: T3Service;
      conversationService: ConversationService;
      memoryService: MemoryService;
      approvalService: ApprovalService;
      attachmentService: AttachmentService;
      logger: Logger;
    }
  ) {}

  // ---------- state ----------

  getState(chatId: number | string): ProjectModeState | null {
    const raw = this.deps.database.getSetting(`${SETTING_PREFIX}${chatId}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as ProjectModeState;
      return parsed && typeof parsed.projectSlug === "string" && parsed.projectSlug ? parsed : null;
    } catch {
      return null;
    }
  }

  /** Active project for this chat, or null. Silently leaves project mode if the project was removed. */
  getActiveProject(chatId: number | string): ProjectRow | null {
    const state = this.getState(chatId);
    if (!state) return null;
    const project = this.deps.codexService.getProjectBySlug(state.projectSlug);
    if (!project) {
      this.exit(chatId);
      return null;
    }
    return project;
  }

  enter(chatId: number | string, project: ProjectRow): ProjectModeState {
    const state: ProjectModeState = { projectSlug: project.slug, enteredAt: nowIso() };
    this.deps.database.setSetting(`${SETTING_PREFIX}${chatId}`, JSON.stringify(state));
    this.deps.logger.info({ chatId: String(chatId), project: project.slug }, "Entered project mode");
    return state;
  }

  /** Stores (or clears) the Telegram message ID of the pinned project status banner. */
  setPinnedMessageId(chatId: number | string, messageId: number | null): ProjectModeState | null {
    const state = this.getState(chatId);
    if (!state) return null;
    const next: ProjectModeState = {
      projectSlug: state.projectSlug,
      enteredAt: state.enteredAt,
      ...(messageId !== null ? { pinnedMessageId: messageId } : {}),
    };
    this.deps.database.setSetting(`${SETTING_PREFIX}${chatId}`, JSON.stringify(next));
    return next;
  }

  exit(chatId: number | string): ProjectModeState | null {
    const prev = this.getState(chatId);
    // app_settings has no delete helper: an empty value means "not in project mode".
    this.deps.database.setSetting(`${SETTING_PREFIX}${chatId}`, "");
    return prev;
  }

  /** Each project gets its own persistent chat history, separate from the normal bot chat. */
  conversationExternalId(chatId: number | string, projectSlug: string): string {
    return `${chatId}:project:${projectSlug}`;
  }

  // ---------- project lookup ----------

  /** Registered projects, then unregistered subfolders of the configured projects dirs. */
  listOptions(): ProjectOption[] {
    const registered = this.deps.codexService.listProjects();
    const seenPaths = new Set(registered.map((p) => path.resolve(p.rootPath)));
    const out: ProjectOption[] = registered.map((p) => ({
      registered: true,
      slug: p.slug,
      name: p.name,
      rootPath: p.rootPath,
      description: p.description,
    }));

    for (const dir of this.deps.config.resolvedProjectsDirs ?? []) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
        const full = path.resolve(dir, e.name);
        if (seenPaths.has(full)) continue;
        const slug = slugifyProjectName(e.name);
        if (!slug) continue;
        seenPaths.add(full);
        out.push({
          registered: false,
          slug,
          name: e.name,
          rootPath: full,
          description: "",
        });
      }
    }
    return out;
  }

  /**
   * Finds the project for `/project <query>`. Unregistered folders under the projects dirs
   * are registered on the fly; `explicitPath` registers (or re-points) the slug at that folder.
   */
  resolveProject(query: string, explicitPath?: string): ResolveProjectResult {
    const q = query.trim();
    const slug = slugifyProjectName(q);

    if (explicitPath) {
      const existed = slug ? this.deps.codexService.getProjectBySlug(slug) : null;
      const project = this.deps.codexService.registerProject({
        slug,
        name: existed?.name ?? q,
        rootPath: explicitPath.replace(/^~(?=$|\/)/, process.env.HOME || os.homedir()),
      });
      return { status: "found", project, newlyRegistered: !existed };
    }

    if (!slug) return { status: "not_found", options: this.listOptions() };

    const bySlug = this.deps.codexService.getProjectBySlug(slug);
    if (bySlug) return { status: "found", project: bySlug, newlyRegistered: false };

    const options = this.listOptions();
    const norm = (s: string) => slugifyProjectName(s);
    const exact = options.filter(
      (o) => norm(o.slug) === slug || norm(o.name) === slug || norm(path.basename(o.rootPath)) === slug
    );
    const matches =
      exact.length > 0
        ? exact
        : options.filter(
            (o) =>
              norm(o.slug).includes(slug) ||
              norm(o.name).includes(slug) ||
              norm(path.basename(o.rootPath)).includes(slug)
          );

    if (matches.length === 1) {
      return this.materialize(matches[0]);
    }
    if (matches.length > 1) {
      // Prefer a single registered match over unregistered folders with the same name.
      const registered = matches.filter((m) => m.registered);
      if (registered.length === 1 && exact.length > 0) return this.materialize(registered[0]);
      return { status: "ambiguous", options: matches };
    }
    return { status: "not_found", options };
  }

  private materialize(option: ProjectOption): ResolveProjectResult {
    if (option.registered) {
      const project = this.deps.codexService.getProjectBySlug(option.slug);
      if (project) return { status: "found", project, newlyRegistered: false };
    }
    const project = this.deps.codexService.registerProject({
      slug: option.slug,
      name: option.name,
      rootPath: option.rootPath,
    });
    this.deps.logger.info({ slug: project.slug, path: project.rootPath }, "Auto-registered project");
    return { status: "found", project, newlyRegistered: true };
  }

  // ---------- context ----------

  async getGitSnapshot(rootPath: string): Promise<{
    branch: string;
    status: string;
    log: string;
  } | null> {
    const git = async (args: string[], preserveLeadingSpace = false) => {
      const { stdout } = await execFileAsync("git", args, { cwd: rootPath, env: childEnvironment(), timeout: 5000 });
      return preserveLeadingSpace ? stdout.trimEnd() : stdout.trim();
    };
    try {
      if ((await git(["rev-parse", "--is-inside-work-tree"])) !== "true") return null;
    } catch {
      return null;
    }
    const [branch, status, log] = await Promise.all([
      git(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "?"),
      git(["status", "--short"], true).catch(() => ""),
      git(["log", "--oneline", "-8"]).catch(() => ""),
    ]);
    return { branch, status, log };
  }

  /** Live status snapshot for the pinned banner, `/project`, and input placeholder. */
  async getStatusSnapshot(
    project: ProjectRow,
    opts: { waitingAttachments?: number } = {}
  ): Promise<ProjectStatusSnapshot> {
    const [git, allRecent] = await Promise.all([
      this.getGitSnapshot(project.rootPath),
      this.deps.codexService.listSharedSessions({ projectSlug: project.slug, limit: 10 }),
    ]);
    const runningWorkers = allRecent.filter((s) => s.status === "running").length;
    const links = this.deps.conversationService
      .listProjectLinks()
      .filter((l) => l.project.id === project.id);

    return {
      project,
      git: git
        ? {
            ...git,
            changedFiles: git.status ? git.status.split("\n").length : 0,
          }
        : null,
      runningWorkers,
      recentSessions: allRecent.slice(0, 3),
      linkedChats: links.map((l) => l.conversation?.title ?? l.link.conversationId ?? l.link.id),
      waitingAttachments: opts.waitingAttachments ?? 0,
    };
  }

  /**
   * Compact single-line headline shown as line 1 of the pinned message
   * (Telegram displays this line directly in the pinned bar at the top of the chat).
   */
  formatStatusHeadline(snapshot: ProjectStatusSnapshot): string {
    const parts = [`📂 **${snapshot.project.slug}**`];
    if (snapshot.git) {
      parts.push(snapshot.git.branch);
      parts.push(snapshot.git.changedFiles > 0 ? `${snapshot.git.changedFiles} changed` : "clean");
    }
    if (snapshot.runningWorkers > 0) {
      parts.push(`⚙️ ${snapshot.runningWorkers} worker${snapshot.runningWorkers === 1 ? "" : "s"}`);
    }
    if (snapshot.waitingAttachments > 0) {
      parts.push(`📎 ${snapshot.waitingAttachments} file${snapshot.waitingAttachments === 1 ? "" : "s"}`);
    }
    return parts.join(" · ");
  }

  /** One-message status card shown when entering project mode or checking `/project`. */
  async describeForEntry(
    project: ProjectRow,
    opts: {
      waitingAttachments?: number;
      snapshot?: ProjectStatusSnapshot;
      notes?: string[];
      inTopic?: boolean;
    } = {}
  ): Promise<string> {
    const [snapshot, threads] = await Promise.all([
      opts.snapshot
        ? Promise.resolve(opts.snapshot)
        : this.getStatusSnapshot(project, { waitingAttachments: opts.waitingAttachments }),
      this.latestThreads(project.slug),
    ]);

    // First what to type, then the work in progress, then the details
    const lines = [
      this.formatStatusHeadline(snapshot),
      "Write here what you need: a question, a bug, a change. Screenshots and files work too.",
    ];
    if (snapshot.waitingAttachments > 0) {
      lines.push(`${snapshot.waitingAttachments} file(s) ready for your next message`);
    }
    if (opts.notes && opts.notes.length > 0) {
      lines.push("", ...opts.notes);
    }

    if (threads.length > 0) {
      lines.push("", "**Work in T3**");
      for (const t of threads) {
        lines.push(`- ${t.title} (${t.waitingForInput ? "needs your answer" : t.status.replace(/_/g, " ")})`);
      }
    }
    if (snapshot.recentSessions.length > 0) {
      lines.push("", "**Codex sessions**");
      for (const s of snapshot.recentSessions) lines.push(`- ${s.title} (${s.status}) \`${s.id}\``);
    }

    lines.push("", "**Project**");
    if (project.name !== project.slug) lines.push(project.name);
    if (project.description) lines.push(project.description);
    lines.push(`Path: \`${project.rootPath}\``);
    if (snapshot.linkedChats.length > 0) {
      lines.push(`Linked chats: ${snapshot.linkedChats.join(", ")}`);
    }
    lines.push(
      "",
      opts.inTopic
        ? "_`/project` refreshes this status, `/codex` starts a Codex session directly._"
        : "_`/project` refreshes this status, `/exit` leaves the project._"
    );
    return lines.join("\n");
  }

  /** Newest T3 threads for the status card, which must not fail or wait long because T3 is down. */
  private async latestThreads(projectSlug: string): Promise<T3ThreadView[]> {
    const t3 = this.deps.t3Service;
    if (!t3?.inUse) return [];
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        t3.listThreads({ projectSlug, limit: 3 }).then((page) => page.threads),
        new Promise<T3ThreadView[]>((resolve) => {
          timer = setTimeout(() => resolve([]), T3_STATUS_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** Full project context injected into every brain turn while in project mode. */
  async buildContext(
    project: ProjectRow,
    opts: { query: string; conversationId: string; attachmentScope?: string }
  ): Promise<string> {
    const [git, t3Threads, sessions] = await Promise.all([
      this.getGitSnapshot(project.rootPath),
      this.deps.t3Service?.inUse ? this.deps.t3Service.describeThreads(project.slug) : Promise.resolve(null),
      this.deps.codexService.listSharedSessions({ projectSlug: project.slug, limit: 6 }),
    ]);

    const sections: string[] = [];

    sections.push(
      "=== PROJECT ===",
      `slug="${project.slug}" name="${project.name}"`,
      `root_path="${project.rootPath}"`,
      `default_sandbox="${project.defaultSandbox}" default_worktree=${project.defaultWorktree}`,
      project.description ? `description: ${project.description}` : "description: (none)"
    );

    sections.push("", "=== GIT ===");
    if (git) {
      sections.push(
        `branch: ${git.branch}`,
        "status --short:",
        git.status ? clip(git.status.split("\n").slice(0, 40).join("\n"), 2500) : "(clean)",
        "recent commits:",
        git.log || "(none)"
      );
    } else {
      sections.push("(not a git repository)");
    }

    sections.push("", "=== TOP-LEVEL FILES ===", this.listTopLevel(project.rootPath));

    const docs = this.readDocs(project.rootPath);
    if (docs) sections.push("", "=== PROJECT DOCS (excerpts) ===", docs);

    sections.push(
      "",
      "=== PROJECT MEMORY (second brain) ===",
      this.deps.memoryService.buildContextDigest(opts.query, project.id) || "(nothing saved yet)"
    );

    if (t3Threads !== null) {
      sections.push("", "=== T3 THREADS ON THIS PROJECT (newest first; read one with get_t3_thread) ===");
      sections.push(t3Threads);
    }
    sections.push("", "=== CODEX WORKERS ON THIS PROJECT (newest first) ===");
    if (sessions.length === 0) {
      sections.push("- (none yet)");
    } else {
      sessions.forEach((s, idx) => {
        sections.push(
          `- session_id="${s.id}" status="${s.status}" updated="${s.updatedAt}" title="${s.title}"${s.worktreePath ? ` worktree="${s.worktreePath}"` : ""}`
        );
        if (s.lastResponse) {
          sections.push(`  last result: ${clip(s.lastResponse.replace(/\n+/g, " "), idx === 0 ? 1500 : 300)}`);
        }
      });
    }

    const links = this.deps.conversationService
      .listProjectLinks()
      .filter((l) => l.project.id === project.id);
    sections.push("", "=== CHATS LINKED TO THIS PROJECT ===");
    sections.push(
      links.length > 0
        ? links
            .map(
              (l) =>
                `- ${l.conversation?.source ?? "?"} externalId="${l.conversation?.externalId ?? "?"}" title="${l.conversation?.title ?? l.link.conversationId}"`
            )
            .join("\n")
        : "- (none)"
    );

    const pending = this.deps.approvalService
      .listPendingActions(20)
      .filter((a) => a.projectId === project.id || a.sourceConversationId === opts.conversationId);
    sections.push("", "=== PENDING APPROVALS FOR THIS PROJECT ===");
    sections.push(
      pending.length > 0
        ? pending
            .map(
              (a) =>
                `- action_id="${a.id}"${a.groupId ? ` group_id="${a.groupId}"` : ""} type="${a.actionType}" preview="${a.previewText.replace(/\n/g, " | ").slice(0, 180)}"`
            )
            .join("\n")
        : "- (none)"
    );

    const recent = this.deps.attachmentService.listRecent(opts.attachmentScope ?? project.slug, 10);
    sections.push("", "=== FILES EDOARDO SENT FOR THIS PROJECT (newest first) ===");
    sections.push(
      recent.length > 0
        ? recent
            .map((a) => `- path="${a.path}" kind=${a.kind} size=${a.sizeBytes}B saved=${a.savedAt}`)
            .join("\n")
        : "- (none)"
    );

    return sections.join("\n");
  }

  private listTopLevel(rootPath: string): string {
    try {
      const entries = fs
        .readdirSync(rootPath, { withFileTypes: true })
        .filter((e) => !SKIPPED_TOP_LEVEL.has(e.name))
        .filter((e) => !e.name.startsWith(".") || [".github", ".env.example"].includes(e.name))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      const names = entries.slice(0, 60).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      if (entries.length > 60) names.push(`… (+${entries.length - 60} more)`);
      return names.join("  ") || "(empty)";
    } catch (err) {
      return `(cannot read: ${err instanceof Error ? err.message : String(err)})`;
    }
  }

  private readDocs(rootPath: string): string {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(rootPath);
    } catch {
      return "";
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const name of DOC_CANDIDATES) {
      if (out.length >= 2) break;
      const full = path.join(rootPath, name);
      try {
        const real = fs.realpathSync(full);
        const rel = path.relative(realRoot, real);
        if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
        const stat = fs.statSync(real);
        if (seen.has(real.toLowerCase()) || !stat.isFile()) continue;
        seen.add(real.toLowerCase());
        const text = readDocExcerpt(real, stat.size, 2200);
        out.push(`--- ${name} ---\n${text}`);
      } catch {
        // missing doc file
      }
    }
    return out.join("\n\n");
  }
}

const MAX_FULL_DOC_BYTES = 65_536;
const LARGE_DOC_READ_BYTES = 16_384;

function readDocExcerpt(filePath: string, sizeBytes: number, maxChars: number): string {
  if (sizeBytes <= MAX_FULL_DOC_BYTES) {
    return clip(fs.readFileSync(filePath, "utf8"), maxChars);
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(Math.min(sizeBytes, LARGE_DOC_READ_BYTES));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const prefix = buf.subarray(0, bytesRead).toString("utf8").trim();
    const shown = prefix.length > maxChars ? prefix.slice(0, maxChars) : prefix;
    return `${shown}… [truncated from ${sizeBytes}B]`;
  } finally {
    fs.closeSync(fd);
  }
}
