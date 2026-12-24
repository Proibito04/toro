import path from "node:path";
import type { AppConfig } from "../../config/env.js";
import type { ProjectRow } from "../../db/schema.js";
import { errorMessage } from "../../utils/text.js";
import type { ProjectService } from "../project.service.js";
import { T3Auth, type T3AuthOptions } from "./auth.js";
import { T3Client } from "./client.js";

/** Statuses a T3 thread can have: `idle` before its first turn, then the status of its latest one. */
export const T3_THREAD_STATUSES = [
  "idle", "preparing", "queued", "starting", "running", "waiting",
  "completed", "interrupted", "failed", "cancelled", "rolled_back",
] as const;
export type T3ThreadStatus = (typeof T3_THREAD_STATUSES)[number];

/** A folder both apps can know. `slug` null = only in T3; `t3ProjectId` null = only in Toro. */
export interface T3ProjectView {
  slug: string | null;
  name: string;
  folder: string;
  t3ProjectId: string | null;
}

export interface T3ThreadView {
  threadId: string;
  title: string;
  /** Toro's slug when the project is also in Toro */
  projectSlug: string | null;
  projectName: string | null;
  status: T3ThreadStatus;
  waitingForInput: boolean;
  provider: string;
  model: string;
  runtimeMode: string;
  createdAt: string;
  updatedAt: string;
}

export interface T3ThreadDetail extends T3ThreadView {
  branch: string | null;
  worktreePath: string | null;
  archived: boolean;
  /** Oldest first */
  messages: Array<{ position: number; from: "user" | "agent"; text: string; truncated: boolean; at: string }>;
  /** Pass as `before` to read the messages before these; null = these are the first ones */
  earlierPosition: number | null;
}

export interface T3StartInput {
  projectSlug?: string;
  title: string;
  message: string;
  providerInstanceId?: string;
  model?: string;
  worktree?: { baseRef: string; startFromOrigin?: boolean; branch?: string };
  clientRequestId: string;
  origin: string;
}

export interface T3Run {
  threadId: string;
  link?: string;
  runId: string | null;
  status: string | null;
}

export interface T3QuestionRequest {
  requestId: string;
  questions: Record<string, unknown>[];
}

export interface T3Status {
  url: string;
  signedIn: boolean;
  expiresAt: string | null;
  version: string;
  projectCount: number;
}

interface RawProject { id: string; title: string; workspaceRoot: string }
interface RawThread {
  threadId: string; projectId: string; title: string; status: T3ThreadStatus; waitingForInput?: boolean;
  providerInstanceId: string; model: string; runtimeMode: string; createdAt: string; updatedAt: string;
}
interface RawThreadDetail extends RawThread {
  branch: string | null; worktreePath: string | null; archived: boolean; pendingQuestionRequestIds?: string[];
}
interface RawItem { position: number; type: string; text: string | null; textTruncated: boolean; updatedAt: string }

/**
 * T3 Code as Toro sees it. T3 owns threads, messages and their state: every call reads them live and
 * Toro stores no copy. Projects are matched by folder, which T3 keeps unique, so no T3 id is stored either.
 */
export class T3Service {
  constructor(
    readonly client: T3Client,
    readonly auth: T3Auth,
    private readonly projects: ProjectService,
    readonly url: string
  ) {}

  /** Follows a thread so its result and questions reach Edoardo. `takeOver`: this request is the one to answer now. */
  onThreadStarted?: (threadId: string, origin: string, takeOver?: boolean) => void;

  /**
   * Toro signed in to T3 at least once: coding work goes there. An expired or damaged sign-in still
   * counts, so the launch fails and says why instead of quietly running somewhere else.
   */
  get inUse(): boolean {
    try {
      return this.auth.session() !== null;
    } catch {
      return true;
    }
  }

  async startThread(input: T3StartInput): Promise<T3Run> {
    const { projectSlug, worktree, title, message, clientRequestId, origin } = input;
    const instanceId = input.providerInstanceId?.trim();
    const model = input.model?.trim();
    if (!clientRequestId.trim() || clientRequestId.trim().length > 256) {
      throw invalid("clientRequestId must contain 1 to 256 characters");
    }
    if (!title.trim() || !message.trim()) throw invalid("Title and message are required");
    if (input.model !== undefined || input.providerInstanceId !== undefined) {
      if (!instanceId || !model) throw invalid("Provide providerInstanceId and model together");
    }
    if (worktree && (!projectSlug || !worktree.baseRef.trim())) throw invalid("A worktree requires a project and baseRef");

    const target = projectSlug === undefined
      ? { scratch: true }
      : {
          projectId: (await this.linkProject(projectSlug)).t3ProjectId,
          workspaceStrategy: worktree ? { ...worktree, type: "worktree" } : { type: "root" },
        };
    const run = await this.callRun("t3_thread_launch", {
      ...target,
      title: title.trim(),
      message,
      clientRequestId: clientRequestId.trim(),
      // External MCP clients cannot approve permission prompts.
      runtimeMode: "full-access",
      ...(model ? { modelSelection: { instanceId, model } } : {}),
    });
    this.onThreadStarted?.(run.threadId, origin);
    return run;
  }

  async sendMessage(
    threadId: string,
    message: string,
    clientRequestId?: string,
    origin?: string,
    takeOver?: boolean
  ): Promise<T3Run> {
    const run = await this.callRun("t3_thread_send", {
      threadId, message, ...(clientRequestId === undefined ? {} : { clientRequestId }),
    });
    if (origin) this.onThreadStarted?.(threadId, origin, takeOver);
    return run;
  }

  async stopThread(threadId: string): Promise<T3Run> {
    return this.callRun("t3_thread_interrupt", { threadId, stop: true });
  }

  async listQuestions(threadId: string): Promise<T3QuestionRequest[]> {
    const { requestIds } = await this.client.callTool<{ requestIds: string[] }>("t3_pending_request", {
      threadId, action: "list",
    });
    return Promise.all(requestIds.map((requestId) =>
      this.client.callTool<T3QuestionRequest>("t3_pending_request", { threadId, requestId, action: "read" })
    ));
  }

  async answerQuestion(threadId: string, requestId: string, answers: Record<string, unknown>): Promise<unknown> {
    return this.client.callTool("t3_pending_request", { threadId, requestId, action: "respond", answers });
  }

  async listModels(search?: string): Promise<unknown> {
    return this.client.callTool("orchestrator_capabilities", search?.trim() ? { search: search.trim() } : {});
  }

  private async callRun(tool: string, args: Record<string, unknown>): Promise<T3Run> {
    const { threadId, link, runId, status } = await this.client.callTool<T3Run>(tool, args);
    return { threadId, ...(link === undefined ? {} : { link }), runId, status };
  }

  /** Tries T3 for real. Null = Toro never signed in, so T3 is not in use. */
  async status(): Promise<T3Status | null> {
    const session = this.auth.session();
    if (!session) return null;
    const { serverVersion } = await this.client.environment();
    const projectCount = (await this.rawProjects()).length;
    return { url: this.url, signedIn: true, expiresAt: session.expiresAt, version: serverVersion, projectCount };
  }

  /** Every project of both apps, joined by folder. */
  async listProjects(): Promise<T3ProjectView[]> {
    const ownProjects = this.projects.listProjects();
    const ownByFolder = projectsByFolder(ownProjects);
    const inT3 = await this.rawProjects();
    const t3Folders = new Set(inT3.map((p) => path.resolve(p.workspaceRoot)));
    return [
      ...inT3.map((p) => {
        const own = ownByFolder.get(path.resolve(p.workspaceRoot));
        return { slug: own?.slug ?? null, name: own?.name ?? p.title, folder: p.workspaceRoot, t3ProjectId: p.id };
      }),
      ...ownProjects
        .filter((o) => !t3Folders.has(path.resolve(o.rootPath)))
        .map((o) => ({ slug: o.slug, name: o.name, folder: o.rootPath, t3ProjectId: null })),
    ];
  }

  /** Makes sure T3 has a project for this Toro project's folder. Doing it twice changes nothing. */
  async linkProject(slug: string): Promise<T3ProjectView & { created: boolean }> {
    const own = this.requireProject(slug);
    const view = { slug: own.slug, name: own.name, folder: own.rootPath };
    const existing = await this.findByFolder(own.rootPath);
    if (existing) return { ...view, t3ProjectId: existing.id, created: false };
    const project = await this.client.callTool<RawProject>("t3_project_create", { title: own.name, workspaceRoot: own.rootPath });
    return { ...view, t3ProjectId: project.id, created: true };
  }

  /** Threads of one project, or of all of T3, newest activity first as T3 orders them. */
  async listThreads(
    filter: { projectSlug?: string; statuses?: T3ThreadStatus[]; title?: string; limit?: number; cursor?: number } = {}
  ): Promise<{ threads: T3ThreadView[]; total: number; nextCursor: number | null }> {
    const inT3 = await this.rawProjects();
    let target: Record<string, unknown> = { allProjects: true };
    if (filter.projectSlug) {
      const own = this.requireProject(filter.projectSlug);
      const project = inT3.find((p) => sameFolder(p.workspaceRoot, own.rootPath));
      if (!project) return { threads: [], total: 0, nextCursor: null };
      target = { projectId: project.id };
    }
    const page = await this.client.callTool<{ threads: RawThread[]; total: number; nextCursor: number | null }>("t3_thread_list", {
      ...target,
      ...(filter.statuses?.length ? { statuses: filter.statuses } : {}),
      ...(filter.title?.trim() ? { titleContains: filter.title.trim() } : {}),
      ...(filter.cursor ? { cursor: filter.cursor } : {}),
      limit: filter.limit ?? 20,
    });
    const projectIndex = this.indexProjects(inT3);
    return { threads: page.threads.map((t) => this.threadView(t, projectIndex)), total: page.total, nextCursor: page.nextCursor };
  }

  /** Newest threads as prompt lines. Never throws: a prompt must not fail because T3 is down. */
  async describeThreads(projectSlug?: string): Promise<string> {
    try {
      const { threads } = await this.listThreads({ projectSlug, limit: 8 });
      return threads.map((t) =>
        `- thread_id="${t.threadId}" project="${t.projectSlug ?? t.projectName ?? "none"}" status="${t.status}"${t.waitingForInput ? " WAITING FOR AN ANSWER" : ""} updated="${t.updatedAt}" title="${t.title}"`
      ).join("\n") || "- (none yet)";
    } catch (err) {
      return `- (T3 is not reachable: ${errorMessage(err)})`;
    }
  }

  /** One thread with its newest messages. */
  async getThread(threadId: string, options: { limit?: number; before?: number; maxChars?: number } = {}): Promise<T3ThreadDetail> {
    const [read, inT3] = await Promise.all([
      this.client.callTool<{ thread: RawThreadDetail; items: RawItem[]; earlierPosition?: number | null }>("t3_thread_read", {
        threadId,
        view: "messages",
        limit: options.limit ?? 20,
        ...(options.before === undefined ? {} : { beforePosition: options.before }),
        ...(options.maxChars === undefined ? {} : { maxCharsPerItem: options.maxChars }),
      }),
      this.rawProjects(),
    ]);
    const { thread } = read;
    const projectIndex = this.indexProjects(inT3);
    return {
      ...this.threadView(thread, projectIndex),
      waitingForInput: (thread.pendingQuestionRequestIds?.length ?? 0) > 0 || thread.status === "waiting",
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      archived: thread.archived,
      messages: read.items
        .filter((item) => item.text)
        .map((item) => ({
          position: item.position,
          from: item.type === "user_message" ? ("user" as const) : ("agent" as const),
          text: item.text!,
          truncated: item.textTruncated,
          at: item.updatedAt,
        }))
        .sort((a, b) => a.position - b.position),
      earlierPosition: read.earlierPosition ?? null,
    };
  }

  private indexProjects(inT3: RawProject[]): Map<string, { project: RawProject; own?: ProjectRow }> {
    const ownByFolder = projectsByFolder(this.projects.listProjects());
    return new Map(inT3.map((project) => [project.id, { project, own: ownByFolder.get(path.resolve(project.workspaceRoot)) }]));
  }

  private threadView(thread: RawThread, projectIndex: Map<string, { project: RawProject; own?: ProjectRow }>): T3ThreadView {
    const match = projectIndex.get(thread.projectId);
    const project = match?.project;
    const own = match?.own;
    return {
      threadId: thread.threadId,
      title: thread.title,
      projectSlug: own?.slug ?? null,
      projectName: own?.name ?? project?.title ?? null,
      status: thread.status,
      waitingForInput: thread.waitingForInput ?? false,
      provider: thread.providerInstanceId,
      model: thread.model,
      runtimeMode: thread.runtimeMode,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    };
  }

  private requireProject(slug: string) {
    const own = this.projects.getProjectBySlug(slug);
    if (!own) throw Object.assign(new Error(`Project not found in Toro: ${slug}`), { statusCode: 404 });
    return own;
  }

  private async findByFolder(folder: string): Promise<RawProject | undefined> {
    return (await this.rawProjects()).find((p) => sameFolder(p.workspaceRoot, folder));
  }

  private async rawProjects(): Promise<RawProject[]> {
    const all: RawProject[] = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: { projects: RawProject[]; nextCursor: number | null } =
        await this.client.callTool("t3_project_list", { cursor, limit: 100 });
      all.push(...page.projects);
      // A page that does not move forward would never end
      cursor = typeof page.nextCursor === "number" && Number.isSafeInteger(page.nextCursor) && page.nextCursor > cursor
        ? page.nextCursor
        : null;
    }
    return all;
  }
}

function invalid(message: string) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

/** Preserve the first matching slug when several projects refer to the same checkout. */
function projectsByFolder(projects: ProjectRow[]) {
  const index = new Map<string, ProjectRow>();
  for (const project of projects) {
    const folder = path.resolve(project.rootPath);
    if (!index.has(folder)) index.set(folder, project);
  }
  return index;
}

function sameFolder(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

/** Undefined with `T3_URL=off`. Without a sign-in the service exists but every read says how to connect. */
export function createT3Service(
  config: AppConfig,
  projects: ProjectService,
  overrides: Pick<T3AuthOptions, "sessionFile" | "fetchImpl" | "timeoutMs"> = {}
): T3Service | undefined {
  const url = config.resolvedT3Url;
  if (!url) return undefined;
  const auth = new T3Auth({ url, ...overrides });
  const client = new T3Client({ url, accessToken: () => auth.accessToken(), fetchImpl: overrides.fetchImpl, timeoutMs: overrides.timeoutMs });
  return new T3Service(client, auth, projects, url);
}
