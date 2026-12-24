import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, gt } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import {
  conversations,
  linkRequests,
  type ConversationRow,
  type LinkRequestRow,
  type ProjectLinkRow,
  type ProjectRow,
} from "../db/schema.js";
import { newId, nowIso, safeJsonParse } from "../utils/ids.js";
import type { CodexService } from "./codex.service.js";
import type { ConversationService, ConversationSource } from "./conversation.service.js";

export type ChatPlatform = "telegram" | "whatsapp";
export type ChatPlatformFilter = ChatPlatform | "any";
type ChatIdentity = Pick<ConversationRow, "id" | "source" | "externalId" | "title" | "chatType" | "username">;

export interface ChatCandidate {
  conversationId: string;
  platform: ChatPlatform;
  externalId: string;
  title: string;
  chatType: string;
  username: string | null;
  linkedProjects: string[];
  score: number;
}

export interface ProjectCandidate {
  /** true = already in the projects table; false = a folder that gets registered on confirmation */
  registered: boolean;
  projectId: string | null;
  slug: string;
  name: string;
  rootPath: string;
  description: string;
  score: number;
}

export interface LinkRequestView {
  id: string;
  status: string;
  chatQuery: string;
  projectQuery: string;
  platform: ChatPlatformFilter;
  needs: Array<"chat" | "project">;
  chosenChat: ChatCandidate | null;
  chosenProject: ProjectCandidate | null;
  chatCandidates: ChatCandidate[];
  projectCandidates: ProjectCandidate[];
  /** true when nothing matched project_query and the candidates are simply every known project */
  projectNoMatch: boolean;
  autoTriage: boolean;
  notes: string | null;
  expiresAt: string;
}

export interface LinkedResult {
  status: "linked";
  alreadyLinked: boolean;
  projectRegistered: boolean;
  link: ProjectLinkRow;
  project: ProjectRow;
  chat: ChatCandidate;
  requestId: string | null;
}

export interface NeedsChoiceResult {
  status: "needs_choice";
  request: LinkRequestView;
}

export interface NotFoundResult {
  status: "not_found";
  missing: Array<"chat" | "project">;
  chatQuery: string;
  projectQuery: string;
  platform: ChatPlatformFilter;
  hint: string;
}

export type LinkOutcome = LinkedResult | NeedsChoiceResult | NotFoundResult;

export interface RequestLinkInput {
  chatQuery?: string | null;
  projectQuery?: string | null;
  platform?: ChatPlatformFilter | null;
  /** Exact identifiers (skip fuzzy matching for that side) */
  conversationId?: string | null;
  externalChatId?: string | null;
  projectSlug?: string | null;
  autoTriage?: boolean;
  notes?: string | null;
  sourceConversationId?: string | null;
}

export interface LinkServiceOptions {
  /** Folders whose direct subdirectories are offered as (not yet registered) projects */
  projectsDirs?: string[];
  /** Called once when no chat matches, to refresh chats from the live Telegram account */
  refreshChats?: () => Promise<unknown>;
  requestTtlMinutes?: number;
}

const MAX_CHAT_CANDIDATES = 8;
const MAX_PROJECT_CANDIDATES = 10;

const STOPWORDS = new Set([
  "chat",
  "gruppo",
  "group",
  "canale",
  "channel",
  "progetto",
  "project",
  "repo",
  "conversazione",
  "conversation",
  "il",
  "lo",
  "la",
  "i",
  "gli",
  "le",
  "di",
  "del",
  "della",
  "dei",
  "con",
  "su",
  "in",
  "on",
  "the",
  "my",
  "mio",
  "mia",
]);

const PLATFORM_WORDS: Record<string, ChatPlatform> = {
  telegram: "telegram",
  tg: "telegram",
  whatsapp: "whatsapp",
  wa: "whatsapp",
  whats: "whatsapp",
};

export function normalizeForMatch(input: string): string {
  return input
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@.+-]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function compact(normalized: string): string {
  return normalized.replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Strips filler words ("chat", "gruppo", "progetto", ...) and detects a platform hint ("su whatsapp"). */
export function parseQuery(raw: string): { text: string; platform: ChatPlatform | null } {
  const tokens = normalizeForMatch(raw).split(" ").filter(Boolean);
  let platform: ChatPlatform | null = null;
  const kept: string[] = [];
  for (const t of tokens) {
    if (Object.hasOwn(PLATFORM_WORDS, t)) {
      platform = PLATFORM_WORDS[t];
      continue;
    }
    if (STOPWORDS.has(t)) continue;
    kept.push(t);
  }
  return { text: kept.join(" "), platform };
}

/** 0..100 similarity between a (normalized) query and a candidate field. */
export function scoreText(query: string, hay: string): number {
  const q = normalizeForMatch(query);
  const h = normalizeForMatch(hay);
  if (!q || !h) return 0;
  if (q === h) return 100;
  const qc = compact(q);
  const hc = compact(h);
  if (qc && qc === hc) return 95;
  if (q.length < 2) return 0;
  if (h.startsWith(q) || (qc.length >= 2 && hc.startsWith(qc))) return 80;
  if (` ${h} `.includes(` ${q} `)) return 75;
  if (h.includes(q) || (qc.length >= 3 && hc.includes(qc))) return 60;
  const tokens = q.split(" ").filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;
  const hits = tokens.filter((t) => h.includes(t) || hc.includes(t));
  return hits.length > 0 ? Math.round((hits.length / tokens.length) * 45) : 0;
}

function bestScore(raw: string, stripped: string, fields: string[]): number {
  let best = 0;
  for (const f of fields) {
    if (!f) continue;
    best = Math.max(best, scoreText(raw, f));
    if (stripped && stripped !== normalizeForMatch(raw)) {
      best = Math.max(best, scoreText(stripped, f));
    }
  }
  return best;
}

/**
 * The top match is trusted only if no other candidate comes close. A rival on the *other* platform
 * counts from further away, so "Famiglia" on both Telegram and WhatsApp always produces a list.
 */
function isConfident<T extends { score: number }>(
  sorted: T[],
  crossPlatform: (a: T, b: T) => boolean = () => false
): boolean {
  const [top, second] = sorted;
  if (!top || top.score < 60) return false;
  if (!second) return true;
  const margin = crossPlatform(top, second) ? 40 : 20;
  return second.score < top.score - margin;
}

export function platformOfSource(source: string): ChatPlatform | null {
  if (source === "telegram_user") return "telegram";
  if (source === "whatsapp") return "whatsapp";
  return null;
}

export function platformLabel(platform: ChatPlatform): string {
  return platform === "telegram" ? "Telegram" : "WhatsApp";
}

export { TRACKED_SOURCES } from "./conversation.service.js";

/** Name of any conversation source, including the ones that cannot be linked to a project. */
export function sourceLabel(source: string): string {
  const platform = platformOfSource(source);
  return platform ? platformLabel(platform) : source === "email" ? "Email" : source;
}

function sourcesFor(platform: ChatPlatformFilter): ConversationSource[] {
  if (platform === "telegram") return ["telegram_user"];
  if (platform === "whatsapp") return ["whatsapp"];
  return ["telegram_user", "whatsapp"];
}

function slugify(input: string): string {
  const s = normalizeForMatch(input)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "project";
}

export class LinkService {
  private readonly projectsDirs: string[];
  private readonly ttlMinutes: number;

  constructor(
    private readonly database: ToroDatabase,
    private readonly conversationService: ConversationService,
    private readonly codexService: CodexService,
    private readonly options: LinkServiceOptions = {}
  ) {
    this.projectsDirs = (options.projectsDirs ?? []).map((d) => path.resolve(d));
    this.ttlMinutes = options.requestTtlMinutes ?? 24 * 60;
  }

  // ===================== CANDIDATE SEARCH =====================

  private toChatCandidate(conv: ChatIdentity, score: number, includeLinks = true): ChatCandidate | null {
    const platform = platformOfSource(conv.source);
    if (!platform) return null;
    return {
      conversationId: conv.id,
      platform,
      externalId: conv.externalId,
      title: conv.title,
      chatType: conv.chatType,
      username: conv.username,
      linkedProjects: includeLinks
        ? this.conversationService.getLinkedProjectsForConversation(conv.id).map(l => l.project.slug)
        : [],
      score,
    };
  }

  findChatCandidates(query: string, platform: ChatPlatformFilter = "any"): ChatCandidate[] {
    const parsed = parseQuery(query);
    const effectivePlatform: ChatPlatformFilter =
      platform !== "any" ? platform : (parsed.platform ?? "any");
    const raw = query.trim();
    const rawNorm = normalizeForMatch(raw);
    const rawLower = raw.toLowerCase();
    const digits = raw.replace(/\D/g, "");

    const scored: ChatCandidate[] = [];
    for (const source of sourcesFor(effectivePlatform)) {
      // Ranking uses only identity fields. Leave potentially large summaries in SQLite.
      const convs = this.database.db.select({
        id: conversations.id, source: conversations.source, externalId: conversations.externalId,
        title: conversations.title, chatType: conversations.chatType, username: conversations.username,
      }).from(conversations).where(eq(conversations.source, source))
        .orderBy(desc(conversations.updatedAt)).limit(5000).all();
      for (const conv of convs) {
        let score = bestScore(raw, parsed.text, [conv.title, conv.username ?? ""]);
        const extId = conv.externalId.toLowerCase();
        if (extId === rawLower || extId === rawNorm) score = 100;
        else if (digits.length >= 6 && extId.replace(/\D/g, "").includes(digits)) {
          score = Math.max(score, 70);
        }
        if (score <= 0) continue;
        const cand = this.toChatCandidate(conv, score, false);
        if (cand) scored.push(cand);
      }
    }

    const best = scored
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .slice(0, MAX_CHAT_CANDIDATES);
    // Links do not affect ranking. Load only the slugs on the shortlist.
    return this.conversationService.withLinkedProjects(best);
  }

  /** Registered projects plus unregistered subfolders of the configured projects dirs. */
  listProjectOptions(): ProjectCandidate[] {
    const registered = this.codexService.listProjects();
    const registeredPaths = new Set(registered.map((p) => path.resolve(p.rootPath)));
    const out: ProjectCandidate[] = registered.map((p) => ({
      registered: true,
      projectId: p.id,
      slug: p.slug,
      name: p.name,
      rootPath: p.rootPath,
      description: p.description,
      score: 0,
    }));

    for (const dir of this.projectsDirs) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
        const full = path.join(dir, e.name);
        if (registeredPaths.has(full)) continue;
        registeredPaths.add(full);
        out.push({
          registered: false,
          projectId: null,
          slug: slugify(e.name),
          name: e.name,
          rootPath: full,
          description: "",
          score: 0,
        });
      }
    }
    return out;
  }

  findProjectCandidates(query: string): ProjectCandidate[] {
    const parsed = parseQuery(query);
    const raw = query.trim();
    return this.listProjectOptions()
      .map((p) => {
        let score = bestScore(raw, parsed.text, [p.slug, p.name, path.basename(p.rootPath)]);
        if (path.resolve(p.rootPath) === path.resolve(raw)) score = 100;
        if (score === 0 && p.description) {
          // Description hits are weak evidence: never enough on their own to auto-pick.
          score = Math.min(40, bestScore(raw, parsed.text, [p.description]));
        }
        // Prefer already-registered projects on ties.
        return { ...p, score: score > 0 && p.registered ? score + 0.5 : score };
      })
      .filter((p) => p.score > 0)
      .sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
      .slice(0, MAX_PROJECT_CANDIDATES);
  }

  // ===================== LINK FLOW =====================

  async requestLink(input: RequestLinkInput): Promise<LinkOutcome> {
    const platform: ChatPlatformFilter = input.platform ?? "any";
    const chatQuery = (input.chatQuery ?? "").trim();
    const projectQuery = (input.projectQuery ?? "").trim();

    // ---- chat side ----
    let chosenChat: ChatCandidate | null = null;
    let chatCandidates: ChatCandidate[] = [];

    const exactConv = this.resolveExactConversation(input.conversationId, input.externalChatId);
    if (exactConv) {
      chosenChat = this.toChatCandidate(exactConv, 100);
      if (!chosenChat) throw new Error("Only Telegram or WhatsApp chats can be linked to projects.");
    } else if (input.conversationId || input.externalChatId) {
      throw new Error(
        `Chat not found: ${input.conversationId ?? input.externalChatId}. Use chat_query with the chat name instead.`
      );
    } else {
      if (!chatQuery) throw new Error("Provide chat_query (the chat/group name) or conversation_id.");
      chatCandidates = this.findChatCandidates(chatQuery, platform);
      if (chatCandidates.length === 0 && this.options.refreshChats) {
        await this.options.refreshChats().catch(() => undefined);
        chatCandidates = this.findChatCandidates(chatQuery, platform);
      }
      if (isConfident(chatCandidates, (a, b) => a.platform !== b.platform)) {
        chosenChat = chatCandidates[0];
      }
    }

    // ---- project side ----
    let chosenProject: ProjectCandidate | null = null;
    let projectCandidates: ProjectCandidate[] = [];
    let projectNoMatch = false;

    if (input.projectSlug) {
      const p = this.codexService.getProjectBySlug(input.projectSlug);
      if (p) {
        chosenProject = {
          registered: true,
          projectId: p.id,
          slug: p.slug,
          name: p.name,
          rootPath: p.rootPath,
          description: p.description,
          score: 100,
        };
      }
    }
    if (!chosenProject) {
      const q = projectQuery || input.projectSlug || "";
      if (!q) throw new Error("Provide project_query (the project name) or project_slug.");
      projectCandidates = this.findProjectCandidates(q);
      if (isConfident(projectCandidates)) {
        chosenProject = projectCandidates[0];
      } else if (projectCandidates.length === 0) {
        projectNoMatch = true;
        projectCandidates = this.listProjectOptions()
          .sort((a, b) => Number(b.registered) - Number(a.registered) || a.slug.localeCompare(b.slug))
          .slice(0, MAX_PROJECT_CANDIDATES);
      }
    }

    const effectiveProjectQuery = projectQuery || input.projectSlug || "";

    if (!chosenChat && chatCandidates.length === 0) {
      return {
        status: "not_found",
        missing: projectCandidates.length === 0 && !chosenProject ? ["chat", "project"] : ["chat"],
        chatQuery,
        projectQuery: effectiveProjectQuery,
        platform,
        hint: `No ${platform === "any" ? "Telegram or WhatsApp" : platformLabel(platform)} chat matches "${chatQuery}". Ask Edoardo for the exact chat/group name (or the platform).`,
      };
    }
    if (!chosenProject && projectCandidates.length === 0) {
      return {
        status: "not_found",
        missing: ["project"],
        chatQuery,
        projectQuery: effectiveProjectQuery,
        platform,
        hint: `No registered project or project folder matches "${effectiveProjectQuery}". Ask Edoardo for the project folder path, then register_project.`,
      };
    }

    if (chosenChat && chosenProject) {
      return this.finalize({
        chat: chosenChat,
        project: chosenProject,
        autoTriage: input.autoTriage ?? true,
        notes: input.notes ?? null,
        requestId: null,
      });
    }

    const ts = nowIso();
    if (input.sourceConversationId) {
      // Only the newest open request per chat with Toro stays active.
      this.database.db
        .update(linkRequests)
        .set({ status: "superseded", updatedAt: ts })
        .where(
          and(
            eq(linkRequests.status, "open"),
            eq(linkRequests.sourceConversationId, input.sourceConversationId)
          )
        )
        .run();
    }

    const row: LinkRequestRow = {
      id: newId("lreq"),
      sourceConversationId: input.sourceConversationId ?? null,
      chatQuery,
      projectQuery: effectiveProjectQuery,
      platform,
      chatCandidatesJson: JSON.stringify(chosenChat ? [chosenChat] : chatCandidates),
      projectCandidatesJson: JSON.stringify(
        chosenProject ? [chosenProject] : projectCandidates.map((p) => ({ ...p, noMatch: projectNoMatch }))
      ),
      chosenConversationId: chosenChat?.conversationId ?? null,
      chosenProjectJson: chosenProject ? JSON.stringify(chosenProject) : null,
      autoTriage: input.autoTriage ?? true,
      notes: input.notes ?? null,
      status: "open",
      resultLinkId: null,
      expiresAt: new Date(Date.now() + this.ttlMinutes * 60_000).toISOString(),
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(linkRequests).values(row).run();
    return { status: "needs_choice", request: this.toView(row) };
  }

  /**
   * Answer an open request. A choice is a 1-based option number ("2"), or for chats a
   * conversation_id/externalId, for projects a slug/folder path.
   */
  async resolveRequest(
    requestId: string,
    choice: { chat?: string | number | null; project?: string | number | null }
  ): Promise<LinkedResult | NeedsChoiceResult> {
    const row = this.getOpenRow(requestId);
    const view = this.toView(row);
    const patch: Partial<LinkRequestRow> = {};

    if (choice.chat !== undefined && choice.chat !== null && choice.chat !== "") {
      const picked = this.pickChat(view, choice.chat);
      patch.chosenConversationId = picked.conversationId;
      if (!view.chatCandidates.some((c) => c.conversationId === picked.conversationId)) {
        patch.chatCandidatesJson = JSON.stringify([picked]);
      }
    }
    if (choice.project !== undefined && choice.project !== null && choice.project !== "") {
      const picked = this.pickProject(view, choice.project);
      patch.chosenProjectJson = JSON.stringify(picked);
    }
    if (Object.keys(patch).length === 0) {
      throw new Error("Provide chat_choice and/or project_choice (option number or id).");
    }

    patch.updatedAt = nowIso();
    this.database.db.update(linkRequests).set(patch).where(eq(linkRequests.id, row.id)).run();
    const updated = this.getRow(row.id)!;
    const updatedView = this.toView(updated);

    if (updatedView.chosenChat && updatedView.chosenProject) {
      return this.finalize({
        chat: updatedView.chosenChat,
        project: updatedView.chosenProject,
        autoTriage: updated.autoTriage,
        notes: updated.notes,
        requestId: updated.id,
      });
    }
    return { status: "needs_choice", request: updatedView };
  }

  cancelRequest(requestId: string): boolean {
    const res = this.database.db
      .update(linkRequests)
      .set({ status: "cancelled", updatedAt: nowIso() })
      .where(and(eq(linkRequests.id, requestId), eq(linkRequests.status, "open")))
      .run();
    return res.changes > 0;
  }

  getRequestView(requestId: string): LinkRequestView | null {
    const row = this.getRow(requestId);
    return row ? this.toView(row) : null;
  }

  listOpenRequests(sourceConversationId?: string): LinkRequestView[] {
    const conditions = [eq(linkRequests.status, "open"), gt(linkRequests.expiresAt, nowIso())];
    if (sourceConversationId) {
      conditions.push(eq(linkRequests.sourceConversationId, sourceConversationId));
    }
    return this.database.db
      .select()
      .from(linkRequests)
      .where(and(...conditions))
      .orderBy(desc(linkRequests.createdAt))
      .limit(5)
      .all()
      .map((r) => this.toView(r));
  }

  // ===================== INTERNALS =====================

  private resolveExactConversation(
    conversationId?: string | null,
    externalChatId?: string | null
  ): ConversationRow | null {
    if (conversationId) {
      return this.conversationService.getConversationById(conversationId);
    }
    if (externalChatId) {
      const isWa = externalChatId.includes("@");
      return this.conversationService.getConversationByExternalId(
        isWa ? "whatsapp" : "telegram_user",
        externalChatId
      );
    }
    return null;
  }

  private pickChat(view: LinkRequestView, choice: string | number): ChatCandidate {
    const str = String(choice).trim();
    const idx = /^\d{1,2}$/.test(str) ? Number(str) : NaN;
    if (Number.isInteger(idx) && idx >= 1 && idx <= view.chatCandidates.length) {
      return view.chatCandidates[idx - 1];
    }
    const inList = view.chatCandidates.find(
      (c) => c.conversationId === str || c.externalId === str
    );
    if (inList) return inList;
    const conv = this.resolveExactConversation(
      str.startsWith("conv_") ? str : null,
      str.startsWith("conv_") ? null : str
    );
    const cand = conv ? this.toChatCandidate(conv, 100) : null;
    if (!cand) {
      throw new Error(
        `Chat choice "${str}" is not one of the ${view.chatCandidates.length} options. Use the option number, or call link_chat_to_project again with a better chat_query.`
      );
    }
    return cand;
  }

  private pickProject(view: LinkRequestView, choice: string | number): ProjectCandidate {
    const str = String(choice).trim();
    const idx = /^\d{1,2}$/.test(str) ? Number(str) : NaN;
    if (Number.isInteger(idx) && idx >= 1 && idx <= view.projectCandidates.length) {
      return view.projectCandidates[idx - 1];
    }
    const lowered = str.toLowerCase();
    const inList = view.projectCandidates.find(
      (p) => p.slug === lowered || p.rootPath === str || p.projectId === str
    );
    if (inList) return inList;
    const registered = this.codexService.getProjectBySlug(str);
    if (registered) {
      return {
        registered: true,
        projectId: registered.id,
        slug: registered.slug,
        name: registered.name,
        rootPath: registered.rootPath,
        description: registered.description,
        score: 100,
      };
    }
    const asFolder = this.listProjectOptions().find((p) => p.rootPath === path.resolve(str));
    if (asFolder) return asFolder;
    throw new Error(
      `Project choice "${str}" is not one of the ${view.projectCandidates.length} options. Use the option number or a registered project slug.`
    );
  }

  private ensureProject(candidate: ProjectCandidate): { project: ProjectRow; registeredNow: boolean } {
    if (candidate.registered && candidate.projectId) {
      const p = this.codexService.getProjectById(candidate.projectId);
      if (p) return { project: p, registeredNow: false };
    }
    const resolvedPath = path.resolve(candidate.rootPath);
    const samePath = this.codexService
      .listProjects()
      .find((p) => path.resolve(p.rootPath) === resolvedPath);
    if (samePath) return { project: samePath, registeredNow: false };

    // Never let a new folder overwrite another project's slug (registerProject upserts by slug).
    let slug = candidate.slug;
    for (let n = 2; this.codexService.getProjectBySlug(slug); n++) {
      slug = `${candidate.slug}-${n}`;
    }
    const project = this.codexService.registerProject({
      slug,
      name: candidate.name,
      rootPath: resolvedPath,
    });
    return { project, registeredNow: true };
  }

  private finalize(input: {
    chat: ChatCandidate;
    project: ProjectCandidate;
    autoTriage: boolean;
    notes: string | null;
    requestId: string | null;
  }): LinkedResult {
    const conv = this.conversationService.getConversationById(input.chat.conversationId);
    if (!conv) throw new Error(`Chat no longer exists: ${input.chat.title}`);
    const { project, registeredNow } = this.ensureProject(input.project);

    const alreadyLinked = this.conversationService
      .getLinkedProjectsForConversation(conv.id)
      .some((l) => l.project.id === project.id);

    const link = this.conversationService.linkConversationToProject({
      projectId: project.id,
      conversationId: conv.id,
      autoTriage: input.autoTriage,
      triageInstructions: input.notes ?? undefined,
    });

    if (input.requestId) {
      this.database.db
        .update(linkRequests)
        .set({ status: "completed", resultLinkId: link.id, updatedAt: nowIso() })
        .where(eq(linkRequests.id, input.requestId))
        .run();
    }

    const chat = this.toChatCandidate(conv, input.chat.score) ?? input.chat;
    return {
      status: "linked",
      alreadyLinked,
      projectRegistered: registeredNow,
      link,
      project,
      chat,
      requestId: input.requestId,
    };
  }

  private getRow(id: string): LinkRequestRow | null {
    return this.database.db.select().from(linkRequests).where(eq(linkRequests.id, id)).get() ?? null;
  }

  private getOpenRow(id: string): LinkRequestRow {
    const row = this.getRow(id);
    if (!row) throw new Error(`Link request not found: ${id}`);
    if (row.status !== "open") throw new Error(`Link request ${id} is already ${row.status}.`);
    if (row.expiresAt <= nowIso()) throw new Error(`Link request ${id} has expired; ask again.`);
    return row;
  }

  private toView(row: LinkRequestRow): LinkRequestView {
    const chatCandidates = safeJsonParse<ChatCandidate[]>(row.chatCandidatesJson, []);
    const projectCandidatesRaw = safeJsonParse<Array<ProjectCandidate & { noMatch?: boolean }>>(
      row.projectCandidatesJson,
      []
    );
    const projectNoMatch = projectCandidatesRaw.some((p) => p.noMatch === true);
    const projectCandidates = projectCandidatesRaw.map(({ noMatch: _n, ...p }) => p);
    const chosenChat = row.chosenConversationId
      ? (chatCandidates.find((c) => c.conversationId === row.chosenConversationId) ?? null)
      : null;
    const chosenProject = row.chosenProjectJson
      ? safeJsonParse<ProjectCandidate | null>(row.chosenProjectJson, null)
      : null;
    const needs: Array<"chat" | "project"> = [];
    if (!chosenChat) needs.push("chat");
    if (!chosenProject) needs.push("project");

    return {
      id: row.id,
      status: row.status,
      chatQuery: row.chatQuery,
      projectQuery: row.projectQuery,
      platform: row.platform as ChatPlatformFilter,
      needs,
      chosenChat,
      chosenProject,
      chatCandidates,
      projectCandidates,
      projectNoMatch,
      autoTriage: row.autoTriage,
      notes: row.notes,
      expiresAt: row.expiresAt,
    };
  }
}

/** Compact, numbered description of a request for the LLM / tool results. */
export function describeLinkRequestForAi(view: LinkRequestView): Record<string, unknown> {
  return {
    request_id: view.id,
    needs: view.needs,
    chat_query: view.chatQuery,
    project_query: view.projectQuery,
    chosen_chat: view.chosenChat
      ? `${platformLabel(view.chosenChat.platform)} "${view.chosenChat.title}"`
      : null,
    chosen_project: view.chosenProject ? view.chosenProject.slug : null,
    chat_options: view.needs.includes("chat")
      ? view.chatCandidates.map((c, i) => ({
          n: i + 1,
          platform: platformLabel(c.platform),
          title: c.title,
          chat_type: c.chatType,
          conversation_id: c.conversationId,
        }))
      : [],
    project_options: view.needs.includes("project")
      ? view.projectCandidates.map((p, i) => ({
          n: i + 1,
          slug: p.slug,
          path: p.rootPath,
          registered: p.registered,
        }))
      : [],
    project_query_matched_nothing: view.projectNoMatch,
  };
}
