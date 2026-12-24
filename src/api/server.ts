import { registerDashboard } from "./dashboard.js";
import crypto from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Controls } from "../automations/contracts.js";
import type { AppConfig } from "../config/env.js";
import type { AiProvider } from "../providers/ai-provider.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { BrainService } from "../services/brain.service.js";
import {
  buildChatContextView,
  type ChatContextService,
  type ChatContextView,
  type UpdateChatContextInput,
} from "../services/chat-context.service.js";
import type { CodexSandboxMode, CodexService } from "../services/codex.service.js";
import type { ConversationService, ConversationSource } from "../services/conversation.service.js";
import type { EmailService } from "../services/email.service.js";
import type { ChatgptRequestService } from "../services/chatgpt-request.service.js";
import type { EmailListenerService } from "../services/email-listener.service.js";
import type { EmailPasswordLinks } from "../services/email-password-links.js";
import { TRACKED_SOURCES } from "../services/link.service.js";
import { EMAIL_BODY_LIMIT, emailAttachmentsSchema } from "../services/email-attachments.js";
import type { GoalPriority, GoalStatus, MemoryCategory, MemoryService } from "../services/memory.service.js";
import { reminderSourceOfMessage, type ReminderRecurrence, type ReminderStatusFilter } from "../services/reminder.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import type { NoteService } from "../services/note.service.js";
import type { NotebookCatalog } from "../services/notebooks.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import type { T3Service } from "../services/t3/t3.service.js";
import type { TelegramUserService } from "../services/telegram-user.service.js";
import type { WhatsAppService } from "../services/whatsapp.service.js";
import { isAutomationAction } from "../tools/automations.js";
import type { ToolExecutionContext, ToolRegistry } from "../tools/registry.js";
import type { McpHubService } from "../mcp/hub.service.js";
import type { OAuthService } from "../services/oauth.service.js";
import type { JobTrackerService } from "../services/job-tracker.service.js";
import { createToroMcpServer } from "../mcp/server.js";
import { withoutMediaKeys } from "../services/whatsapp-media.js";
import { registerReconciliation } from "../automations/reconciliation.js";
import { registerAutomationRoutes } from "./automations.routes.js";
import { registerWorkflowRoutes } from "./workflows.routes.js";
import { registerOAuthRoutes, resolvePublicOrigin } from "./oauth.routes.js";
import { registerEmailPasswordRoutes } from "./email-password.routes.js";
import { registerNoteRoutes } from "./notes.routes.js";
import { registerT3Routes } from "./t3.routes.js";
import { registerDecisionRoutes } from "./decisions.routes.js";
import { registerMobileRoutes } from "./mobile.routes.js";
import type { Logger } from "../utils/logger.js";

export interface ApiServerDeps {
  browserChat?: import("../automations/navigation/chat.js").BrowserChat;
  config: AppConfig;
  logger: Logger;
  aiProvider: AiProvider;
  conversationService: ConversationService;
  memoryService: MemoryService;
  approvalService: ApprovalService;
  emailService: EmailService;
  /** Daemon only: reads new mail of the accounts turned on */
  emailListener?: EmailListenerService;
  /** Absent = no page to set an email password */
  emailPasswordLinks?: EmailPasswordLinks;
  chatgptRequests?: ChatgptRequestService;
  codexService: CodexService;
  brainService: BrainService;
  toolRegistry: ToolRegistry;
  telegramUserService?: TelegramUserService;
  whatsappService?: WhatsAppService;
  chatContextService?: ChatContextService;
  mcpHub?: McpHubService;
  oauthService?: OAuthService;
  jobTracker?: JobTrackerService;
  reminderLists?: ReminderListCatalog;
  /** Edoardo's notes; absent = no /api/notes routes */
  noteService?: NoteService;
  notebooks?: NotebookCatalog;
  messageHumanizer?: MessageHumanizerService;
  /** Absent = no /api/t3 routes */
  t3Service?: T3Service;
  /** Absent = no /api/automations routes */
  automations?: Controls;
  workflowStudio?: import("../automations/workflow/studio.js").WorkflowStudio;
  workflowMonitor?: import("../automations/workflow/monitor.js").WorkflowMonitor;
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Query strings end up in logs and history, so owner-only routes accept the key in a header alone. */
function headerApiKey(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.trim()) {
    const trimmed = auth.trim();
    if (trimmed.toLowerCase().startsWith("bearer ")) {
      return trimmed.slice(7).trim();
    }
    return trimmed;
  }

  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return null;
}

function extractRequestApiKey(req: FastifyRequest): string | null {
  const fromHeader = headerApiKey(req);
  if (fromHeader) return fromHeader;

  const q = req.query as Record<string, unknown> | undefined;
  if (q && typeof q.api_key === "string" && q.api_key.trim()) {
    return q.api_key.trim();
  }
  return null;
}

export function createApiServer(deps: ApiServerDeps): FastifyInstance {
  // T3 thread ids can pass Fastify's default of 100 characters
  const app = Fastify({ logger: false, routerOptions: { maxParamLength: 500 } });

  // Register OAuth 2.1 Authorization Server endpoints & discovery metadata
  if (deps.oauthService && deps.oauthService.isEnabled()) {
    registerOAuthRoutes(app, deps.oauthService, deps.config);
  }

  if (deps.emailPasswordLinks) registerEmailPasswordRoutes(app, deps.emailPasswordLinks);

  const dashboard = registerDashboard(app, deps);
  app.addHook("onRequest", async (req, reply) => {
    if (dashboard(req, reply)) return;
    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    reply.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-API-Key, Idempotency-Key, Accept, Mcp-Session-Id, Last-Event-ID"
    );
    reply.header("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    if (req.method === "OPTIONS") {
      return reply.code(204).send();
    }

    const expectedKey = deps.config.TORO_API_KEY;
    const oauthEnabled = Boolean(deps.oauthService && deps.oauthService.isEnabled());
    if (!expectedKey && !oauthEnabled) {
      return;
    }

    const pathOnly = req.url.split("?")[0];
    const isPublic =
      pathOnly === "/health" ||
      pathOnly === "/openapi.json" ||
      pathOnly.startsWith("/.well-known/") ||
      // Its one-time link is the authorization
      pathOnly.startsWith("/email-password/") ||
      pathOnly.startsWith("/oauth/");

    if (isPublic) return;

    const provided = extractRequestApiKey(req);
    const validApiKey = Boolean(expectedKey && provided && safeTokenEqual(provided, expectedKey));
    const validOAuth = Boolean(
      oauthEnabled && provided && deps.oauthService!.validateAccessToken(provided)
    );

    if (!validApiKey && !validOAuth) {
      if (oauthEnabled) {
        const origin = resolvePublicOrigin(req, deps.config);
        reply.header(
          "WWW-Authenticate",
          `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
        );
      }
      return reply.code(401).send({
        error: "Unauthorized: valid OAuth 2.1 Bearer access token or API key required.",
      });
    }
    // An MCP client may propose, never approve: the REST API could do both
    if (!validApiKey && pathOnly !== "/mcp") {
      return reply.code(403).send({ error: "OAuth access tokens only work on /mcp. Use the API key here." });
    }
  });

  /**
   * Automations can spend, send and sign in: only the owner's key in a header will do, and
   * without a configured key nobody can, unlike the rest of the API.
   */
  const requireOwner = async (req: FastifyRequest, reply: FastifyReply) => {
    const expected = deps.config.TORO_API_KEY;
    if (!expected) {
      return reply.code(403).send({ error: "Set TORO_API_KEY in .env to manage automations." });
    }
    const provided = headerApiKey(req);
    if (!provided || !safeTokenEqual(provided, expected)) {
      return reply.code(401).send({ error: "Send the API key in the Authorization or X-API-Key header." });
    }
  };

  // The same goes for decisions on what an automation proposes, whichever route takes them
  app.addHook("preHandler", async (req, reply) => {
    const route = req.routeOptions.url ?? "";
    if (route === "/api/jobs/:id/cancel" && deps.jobTracker?.getJob((req.params as { id: string }).id)?.kind === "automation") {
      return requireOwner(req, reply);
    }
    if (!/^\/api\/(actions|mobile\/decisions)\//.test(route)) return;
    const { id, groupId } = req.params as { id?: string; groupId?: string };
    const rows = groupId ? deps.approvalService.listGroupActions(groupId) : id ? [deps.approvalService.getAction(id)] : [];
    if (rows.some(isAutomationAction)) return requireOwner(req, reply);
  });

  app.setErrorHandler((err: unknown, _req, reply) => {
    deps.logger.error({ err }, "HTTP API error");
    const message = err instanceof Error ? err.message : String(err);
    const statusCode =
      typeof err === "object" &&
      err !== null &&
      "statusCode" in err &&
      typeof (err as { statusCode: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 400;
    void reply.code(statusCode).send({ error: message });
  });

  // ---- Health ----
  app.get("/health", async () => {
    const aiHealth = await deps.aiProvider.healthCheck();
    return {
      ok: true,
      service: "toro",
      aiProvider: { name: deps.aiProvider.name, ...aiHealth },
      oauthEnabled: Boolean(deps.oauthService && deps.oauthService.isEnabled()),
      telegramUserConnected: deps.telegramUserService?.isConnected() ?? false,
      whatsappConnected: deps.whatsappService?.isConnected() ?? false,
      projectsCount: deps.codexService.listProjects().length,
      emailAccountsCount: deps.emailService.listAccounts().length,
      nativeToolsCount: deps.toolRegistry.listTools().length,
      externalMcpToolsCount: deps.toolRegistry.listExternalTools().length,
      externalMcpServers: deps.mcpHub?.listServers() ?? [],
      activeJobsCount: deps.jobTracker?.listActive().length ?? 0,
    };
  });

  // ---- Active & Recent Jobs ----
  app.get("/api/jobs", async () => {
    return {
      active: deps.jobTracker?.listActive() ?? [],
      recent: deps.jobTracker?.listRecent(10) ?? [],
    };
  });

  app.post<{ Params: { id: string } }>("/api/jobs/:id/cancel", async (req, reply) => {
    if (!deps.jobTracker) {
      return reply.code(404).send({ ok: false, error: "Job tracker not enabled" });
    }
    const res = deps.jobTracker.cancelJob(req.params.id);
    if (!res.ok) {
      return reply.code(400).send({ ok: false, error: res.reason ?? "Could not cancel job" });
    }
    return { ok: true, job: res.job };
  });

  // ---- Chat with Brain (fallback when mobile routes aren't registered) ----
  if (!deps.database) {
    app.post<{ Body: { text: string; conversationKey?: string; senderName?: string } }>(
      "/api/chat",
      async (req) => {
        const { text, conversationKey = "local-api", senderName = "Edoardo" } = req.body ?? {};
        if (!text || !text.trim()) {
          throw Object.assign(new Error("Missing 'text' in request body"), { statusCode: 400 });
        }
        const result = await deps.brainService.handleMessage({
          source: "api",
          externalId: conversationKey,
          text: text.trim(),
          senderName,
        });
        return {
          conversationId: result.conversationId,
          reply: result.reply,
          toolCallsExecuted: result.toolCallsExecuted,
          pendingActions: result.pendingActions,
          spawnedCodexTasks: result.spawnedCodexTasks.map((t) => t.label),
        };
      }
    );
  }

  // ---- Memories ----
  app.get<{
    Querystring: { category?: string; projectSlug?: string; pinnedOnly?: string; limit?: string };
  }>("/api/memories", async (req) => {
    const projectId = req.query.projectSlug
      ? deps.codexService.getProjectBySlug(req.query.projectSlug)?.id
      : undefined;
    return deps.memoryService.listMemories({
      category: req.query.category,
      projectId,
      pinnedOnly: req.query.pinnedOnly === "true",
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
  });

  app.get<{ Querystring: { q: string; projectSlug?: string; limit?: string } }>(
    "/api/memories/search",
    async (req) => {
      const projectId = req.query.projectSlug
        ? deps.codexService.getProjectBySlug(req.query.projectSlug)?.id
        : undefined;
      return deps.memoryService.searchMemories(req.query.q ?? "", {
        projectId,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
    }
  );

  app.post<{
    Body: {
      title: string;
      content: string;
      category?: MemoryCategory;
      tags?: string[];
      projectSlug?: string;
      pinned?: boolean;
    };
  }>("/api/memories", async (req) => {
    const projectId = req.body.projectSlug
      ? deps.codexService.getProjectBySlug(req.body.projectSlug)?.id ?? null
      : null;
    return deps.memoryService.saveMemory({
      title: req.body.title,
      content: req.body.content,
      category: req.body.category,
      tags: req.body.tags,
      projectId,
      pinned: req.body.pinned,
    });
  });

  app.delete<{ Params: { id: string } }>("/api/memories/:id", async (req) => ({
    deleted: deps.memoryService.deleteMemory(req.params.id),
  }));

  // ---- Reminders (TODOs): the same ReminderService the Telegram buttons and the tools use ----
  const reminders = deps.memoryService.reminders;
  const projectIdOf = (slug: string | null | undefined) => {
    if (slug === undefined) return undefined;
    if (slug === null || slug === "") return null;
    const project = deps.codexService.getProjectBySlug(slug);
    if (!project) throw Object.assign(new Error(`Unknown project: ${slug}`), { statusCode: 400 });
    return project.id;
  };
  const listSlugOf = async (list: string | null | undefined) => {
    if (list === undefined) return undefined;
    if (list === null || list === "") return null;
    return deps.reminderLists ? (await deps.reminderLists.resolve(list)).slug : list;
  };
  type ReminderBody = {
    title?: string;
    sourceMessageId?: string;
    dueAt?: string | null;
    notes?: string;
    recurrence?: ReminderRecurrence;
    list?: string | null;
    categories?: string[];
    projectSlug?: string | null;
    goalId?: string;
  };

  app.get<{
    Querystring: { status?: ReminderStatusFilter; list?: string; category?: string; projectSlug?: string; contactId?: string; dueBefore?: string; q?: string; limit?: string };
  }>("/api/reminders", async (req) =>
    reminders.list({
      status: req.query.status ?? "open",
      contactId: req.query.contactId,
      listSlug: await listSlugOf(req.query.list),
      category: req.query.category,
      projectId: projectIdOf(req.query.projectSlug) ?? undefined,
      dueBefore: req.query.dueBefore,
      query: req.query.q,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    })
  );

  app.get("/api/reminder-categories", async () => reminders.categoriesInUse());
  app.get("/api/reminder-lists", async () =>
    deps.reminderLists ? deps.reminderLists.lists() : reminders.categoriesInUse()
  );

  app.get<{ Params: { id: string } }>("/api/reminders/:id", async (req) => reminders.require(req.params.id));

  app.post<{ Body: ReminderBody }>("/api/reminders", async (req, reply) => {
    const body = req.body ?? {};
    const created = reminders.create({
      title: body.title ?? "",
      dueAt: body.dueAt ?? null,
      notes: body.notes,
      recurrence: body.recurrence,
      categories: body.categories,
      listSlug: (await listSlugOf(body.list)) ?? null,
      projectId: projectIdOf(body.projectSlug) ?? null,
      goalId: body.goalId ?? null,
      ...(body.sourceMessageId !== undefined
        ? reminderSourceOfMessage(deps.conversationService, body.sourceMessageId)
        : { source: "api" as const }),
    });
    reply.code(201);
    return created;
  });

  app.patch<{ Params: { id: string }; Body: ReminderBody }>("/api/reminders/:id", async (req) => {
    const body = req.body ?? {};
    return reminders.update(req.params.id, {
      title: body.title,
      dueAt: body.dueAt,
      notes: body.notes,
      recurrence: body.recurrence,
      categories: body.categories,
      listSlug: await listSlugOf(body.list),
      projectId: projectIdOf(body.projectSlug),
    });
  });

  app.post<{ Params: { id: string } }>("/api/reminders/:id/complete", async (req) => reminders.complete(req.params.id));

  app.post<{ Params: { id: string } }>("/api/reminders/:id/reopen", async (req) => reminders.reopen(req.params.id));

  app.post<{ Params: { id: string }; Body: { minutes?: number; until?: string } }>(
    "/api/reminders/:id/snooze",
    async (req) =>
      req.body?.until
        ? reminders.snoozeUntil(req.params.id, req.body.until)
        : reminders.snooze(req.params.id, req.body?.minutes ?? 60)
  );

  app.delete<{ Params: { id: string } }>("/api/reminders/:id", async (req) => reminders.delete(req.params.id));

  // ---- Notes: the same NoteService the tools and the phone sync use ----
  if (deps.noteService) {
    registerNoteRoutes(app, { noteService: deps.noteService, notebooks: deps.notebooks, codexService: deps.codexService });
  }

  // ---- Goals ----
  app.get<{ Querystring: { status?: GoalStatus; projectSlug?: string; limit?: string } }>(
    "/api/goals",
    async (req) => {
      const projectId = req.query.projectSlug
        ? deps.codexService.getProjectBySlug(req.query.projectSlug)?.id
        : undefined;
      return deps.memoryService.listGoals({
        status: req.query.status,
        projectId,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
    }
  );

  app.post<{
    Body: {
      title: string;
      description?: string;
      priority?: GoalPriority;
      targetDate?: string;
      projectSlug?: string;
    };
  }>("/api/goals", async (req) => {
    const projectId = req.body.projectSlug
      ? deps.codexService.getProjectBySlug(req.body.projectSlug)?.id ?? null
      : null;
    return deps.memoryService.createGoal({
      title: req.body.title,
      description: req.body.description,
      priority: req.body.priority,
      targetDate: req.body.targetDate ?? null,
      projectId,
    });
  });

  app.patch<{
    Params: { id: string };
    Body: {
      title?: string;
      description?: string;
      status?: GoalStatus;
      priority?: GoalPriority;
      targetDate?: string | null;
      progressNotes?: string;
    };
  }>("/api/goals/:id", async (req) => {
    const updated = deps.memoryService.updateGoal(req.params.id, req.body ?? {});
    if (!updated) throw Object.assign(new Error("Goal not found"), { statusCode: 404 });
    return updated;
  });

  // ---- Conversations & Personal Telegram ----
  const parseOptionalBool = (value: string | undefined, fallback: boolean): boolean => {
    if (value === undefined) return fallback;
    const norm = value.trim().toLowerCase();
    if (norm === "false" || norm === "0" || norm === "no") return false;
    if (norm === "true" || norm === "1" || norm === "yes") return true;
    return fallback;
  };

  const readSingleChatContext = async (
    conversationId: string,
    query?: { refresh?: string; syncLatest?: string; syncLimit?: string; force?: string }
  ): Promise<ChatContextView & { excluded?: boolean }> => {
    const conv = deps.conversationService.getConversationById(conversationId);
    if (!conv) {
      throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
    }
    if (deps.conversationService.isExcluded(conv.source, conv.externalId)) {
      return { ...buildChatContextView(deps.conversationService, conv), excluded: true };
    }
    const shouldRefresh = parseOptionalBool(query?.refresh, true);
    if (shouldRefresh && deps.chatContextService) {
      const updated = await deps.chatContextService.refreshChat(conv.id, {
        syncLatest: parseOptionalBool(query?.syncLatest, true),
        syncLimit: query?.syncLimit ? Number(query.syncLimit) : undefined,
        force: parseOptionalBool(query?.force, false),
      });
      if (updated) return updated;
    }
    return deps.chatContextService?.getContext(conv.id) ?? buildChatContextView(deps.conversationService, conv);
  };

  const updateSingleChatContext = async (
    conversationId: string,
    body?: UpdateChatContextInput
  ): Promise<ChatContextView> => {
    const conv = deps.conversationService.getConversationById(conversationId);
    if (!conv) {
      throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
    }
    if (deps.conversationService.isExcluded(conv.source, conv.externalId)) {
      throw Object.assign(new Error(`Chat "${conv.title}" is blacklisted (excluded from tracking).`), {
        statusCode: 400,
      });
    }
    if (deps.chatContextService) {
      const updated = await deps.chatContextService.updateChatContext(conv.id, body ?? {});
      if (!updated) throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
      return updated;
    }
    if (body?.context !== undefined) {
      let coversUntil: string | null | undefined = undefined;
      if (body.markMessagesCovered !== false) {
        const latestSentAt = deps.conversationService.getLatestMessageSentAt(conv.id);
        if (latestSentAt) {
          coversUntil =
            conv.summaryUntil && conv.summaryUntil > latestSentAt
              ? conv.summaryUntil
              : latestSentAt;
        }
      }
      const updatedRow = deps.conversationService.setConversationContext(conv.id, {
        context: body.context,
        mode: body.mode ?? "replace",
        coversUntil,
      });
      if (!updatedRow) throw Object.assign(new Error("Conversation not found"), { statusCode: 404 });
      return buildChatContextView(deps.conversationService, updatedRow);
    }
    throw Object.assign(
      new Error("Chat context AI service is not configured; provide 'context' in body to update directly."),
      { statusCode: 503 }
    );
  };

  const resolveTelegramConversation = async (
    externalId: string,
    options?: { syncIfMissing?: boolean; syncLimit?: number }
  ) => {
    let conv = deps.conversationService.getConversationByExternalId("telegram_user", externalId);
    if (
      !conv &&
      options?.syncIfMissing !== false &&
      deps.telegramUserService?.isConnected()
    ) {
      await deps.telegramUserService.syncChatHistory(externalId, options?.syncLimit ?? 50);
      conv = deps.conversationService.getConversationByExternalId("telegram_user", externalId);
    }
    if (!conv) {
      throw Object.assign(new Error(`Telegram conversation not found: ${externalId}`), {
        statusCode: 404,
      });
    }
    return conv;
  };

  app.get<{ Querystring: { source?: ConversationSource; limit?: string } }>(
    "/api/conversations",
    async (req) =>
      deps.conversationService.listConversations({
        source: req.query.source,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      })
  );

  app.get<{
    Querystring: {
      source?: ConversationSource;
      sinceHours?: string;
      limit?: string;
      includeEmpty?: string;
    };
  }>("/api/conversations/contexts", async (req) => {
    const source = req.query.source;
    const sinceHours = req.query.sinceHours ? Number(req.query.sinceHours) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    const includeEmpty = parseOptionalBool(req.query.includeEmpty, false);
    if (deps.chatContextService) {
      return deps.chatContextService.listContexts({ source, sinceHours, limit, includeEmpty });
    }
    const sinceIso =
      sinceHours !== undefined ? new Date(Date.now() - sinceHours * 3600_000).toISOString() : null;
    return deps.conversationService
      .listConversations({ source, limit: 5000 })
      .filter((c) => {
        if (!source && !TRACKED_SOURCES.includes(c.source)) return false;
        if (deps.conversationService.isExcluded(c.source, c.externalId)) return false;
        if (!includeEmpty && !c.summary) return false;
        if (sinceIso && (c.summaryUpdatedAt ?? "") < sinceIso) return false;
        return true;
      })
      .sort((a, b) =>
        (b.summaryUntil ?? b.summaryUpdatedAt ?? "").localeCompare(
          a.summaryUntil ?? a.summaryUpdatedAt ?? ""
        )
      )
      .slice(0, limit)
      .map((c) => buildChatContextView(deps.conversationService, c));
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/conversations/:id/messages",
    async (req) =>
      deps.conversationService
        .getMessages(req.params.id, req.query.limit ? Number(req.query.limit) : 40)
        .map(withoutMediaKeys)
  );

  app.get<{
    Params: { id: string };
    Querystring: { refresh?: string; syncLatest?: string; syncLimit?: string; force?: string };
  }>("/api/conversations/:id/context", async (req) =>
    readSingleChatContext(req.params.id, req.query)
  );

  app.post<{ Params: { id: string }; Body: UpdateChatContextInput }>(
    "/api/conversations/:id/context",
    async (req) => updateSingleChatContext(req.params.id, req.body ?? {})
  );

  app.patch<{ Params: { id: string }; Body: UpdateChatContextInput }>(
    "/api/conversations/:id/context",
    async (req) => updateSingleChatContext(req.params.id, req.body ?? {})
  );

  app.get<{ Querystring: { q: string; conversationId?: string; source?: string; limit?: string } }>(
    "/api/conversations/search",
    async (req) =>
      deps.conversationService.searchConversations(req.query.q ?? "", {
        conversationId: req.query.conversationId,
        source: req.query.source,
        limit: req.query.limit ? Number(req.query.limit) : 20,
      })
  );

  app.get<{ Querystring: { limit?: string } }>("/api/telegram/dialogs", async (req) => {
    if (!deps.telegramUserService) {
      return deps.conversationService.listConversations({
        source: "telegram_user",
        limit: req.query.limit ? Number(req.query.limit) : 40,
      });
    }
    return deps.telegramUserService.listDialogs(req.query.limit ? Number(req.query.limit) : 40);
  });

  app.post<{ Params: { externalId: string }; Body: { limit?: number } }>(
    "/api/telegram/dialogs/:externalId/sync",
    async (req) => {
      if (!deps.telegramUserService) {
        throw Object.assign(new Error("Telegram personal account client not configured"), {
          statusCode: 503,
        });
      }
      return deps.telegramUserService.syncChatHistory(
        req.params.externalId,
        req.body?.limit ?? 50
      );
    }
  );

  app.get<{
    Params: { externalId: string };
    Querystring: { refresh?: string; syncLatest?: string; syncLimit?: string; force?: string };
  }>("/api/telegram/dialogs/:externalId/context", async (req) => {
    const syncIfMissing =
      parseOptionalBool(req.query.refresh, true) && parseOptionalBool(req.query.syncLatest, true);
    const conv = await resolveTelegramConversation(req.params.externalId, {
      syncIfMissing,
      syncLimit: req.query.syncLimit ? Number(req.query.syncLimit) : undefined,
    });
    return readSingleChatContext(conv.id, req.query);
  });

  app.post<{ Params: { externalId: string }; Body: UpdateChatContextInput }>(
    "/api/telegram/dialogs/:externalId/context",
    async (req) => {
      const conv = await resolveTelegramConversation(req.params.externalId, {
        syncIfMissing: req.body?.syncLatest !== false,
        syncLimit: req.body?.syncLimit,
      });
      return updateSingleChatContext(conv.id, req.body ?? {});
    }
  );

  app.patch<{ Params: { externalId: string }; Body: UpdateChatContextInput }>(
    "/api/telegram/dialogs/:externalId/context",
    async (req) => {
      const conv = await resolveTelegramConversation(req.params.externalId, {
        syncIfMissing: req.body?.syncLatest !== false,
        syncLimit: req.body?.syncLimit,
      });
      return updateSingleChatContext(conv.id, req.body ?? {});
    }
  );

  app.get<{ Querystring: { limit?: string } }>("/api/whatsapp/chats", async (req) => {
    const limit = req.query.limit ? Number(req.query.limit) : 40;
    if (deps.whatsappService) {
      return deps.whatsappService.listChats(limit);
    }
    return deps.conversationService.listConversations({ source: "whatsapp", limit });
  });

  // ---- Projects & Chat Links ----
  app.get("/api/projects", async () => deps.codexService.listProjects());

  app.post<{
    Body: {
      slug: string;
      name?: string;
      rootPath: string;
      description?: string;
      defaultSandbox?: CodexSandboxMode;
      defaultWorktree?: boolean;
    };
  }>("/api/projects", async (req) => deps.codexService.registerProject(req.body));

  app.delete<{ Params: { slug: string } }>("/api/projects/:slug", async (req) => ({
    deleted: deps.codexService.removeProject(req.params.slug),
  }));

  app.get<{ Params: { slug: string } }>("/api/projects/:slug/links", async (req) => {
    const project = deps.codexService.getProjectBySlug(req.params.slug);
    if (!project) throw Object.assign(new Error("Project not found"), { statusCode: 404 });
    return deps.conversationService.listProjectLinks(project.id);
  });

  app.post<{
    Params: { slug: string };
    Body: {
      conversationId?: string;
      externalChatId?: string;
      autoTriage?: boolean;
      triageInstructions?: string;
    };
  }>("/api/projects/:slug/links", async (req) => {
    const project = deps.codexService.getProjectBySlug(req.params.slug);
    if (!project) throw Object.assign(new Error("Project not found"), { statusCode: 404 });

    let conv = req.body.conversationId
      ? deps.conversationService.getConversationById(req.body.conversationId)
      : null;
    if (!conv && req.body.externalChatId) {
      conv = deps.conversationService.getOrCreateConversation({
        source: "telegram_user",
        externalId: req.body.externalChatId,
        chatType: "group",
        title: req.body.externalChatId,
      });
    }
    if (!conv) {
      throw Object.assign(new Error("Provide conversationId or externalChatId"), {
        statusCode: 400,
      });
    }

    return deps.conversationService.linkConversationToProject({
      projectId: project.id,
      conversationId: conv.id,
      autoTriage: req.body.autoTriage ?? true,
      triageInstructions: req.body.triageInstructions ?? null,
    });
  });

  app.delete<{ Params: { linkId: string } }>("/api/links/:linkId", async (req) => ({
    deleted: deps.conversationService.unlinkProjectLink(req.params.linkId),
  }));

  // ---- Email (IMAP/SMTP) ----
  app.get("/api/email/accounts", async () => deps.emailService.listAccounts());

  app.post<{
    Body: {
      slug: string;
      emailAddress: string;
      displayName?: string;
      imapHost: string;
      imapPort?: number;
      imapSecure?: boolean;
      smtpHost: string;
      smtpPort?: number;
      smtpSecure?: boolean;
      username: string;
      password: string;
      smtpUsername?: string;
      smtpPassword?: string;
    };
  }>("/api/email/accounts", async (req) => deps.emailService.addAccount(req.body));

  app.delete<{ Params: { slug: string } }>("/api/email/accounts/:slug", async (req) => ({
    deleted: deps.emailService.removeAccount(req.params.slug),
  }));

  app.post<{ Params: { slug: string } }>("/api/email/accounts/:slug/test", async (req) =>
    deps.emailService.testAccount(req.params.slug)
  );

  // Which accounts Toro listens to: alerts, sender contexts and drafts come only from these
  app.get("/api/email/listener", async () => ({
    enabled: deps.config.EMAIL_LISTENER_ENABLED,
    accounts: deps.emailListener?.status() ?? [],
  }));
  app.post<{ Params: { slug: string } }>("/api/email/accounts/:slug/listening", async (req) => {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    if (!deps.emailService.getAccountBySlug(req.params.slug)) {
      throw Object.assign(new Error("Email account not found"), { statusCode: 404 });
    }
    (deps.emailListener ?? deps.emailService).setListening(req.params.slug, enabled);
    return { accountSlug: req.params.slug, listening: enabled };
  });

  app.post<{ Params: { slug: string }; Body: { mailbox?: string; limit?: number } }>(
    "/api/email/accounts/:slug/sync",
    async (req) => deps.emailService.syncAccount(req.params.slug, req.body ?? {})
  );

  app.get<{ Querystring: { accountSlug?: string; unreadOnly?: string; q?: string; limit?: string } }>(
    "/api/email/messages",
    async (req) => {
      const limit = req.query.limit ? Number(req.query.limit) : 20;
      if (req.query.q) {
        return deps.emailService.searchEmails(req.query.q, {
          accountSlug: req.query.accountSlug,
          limit,
        });
      }
      return deps.emailService.listEmails({
        accountSlug: req.query.accountSlug,
        unreadOnly: req.query.unreadOnly === "true",
        limit,
      });
    }
  );

  app.get<{ Params: { id: string } }>("/api/email/messages/:id", async (req) => {
    const mail = deps.emailService.readEmail(req.params.id);
    if (!mail) throw Object.assign(new Error("Email not found"), { statusCode: 404 });
    return mail;
  });

  const sendEmailBody = z.object({
    accountSlug: z.string().min(1),
    to: z.string().min(1),
    cc: z.string().optional(),
    subject: z.string(),
    text: z.string(),
    inReplyTo: z.string().optional(),
    attachments: emailAttachmentsSchema.optional(),
    confirmed: z.boolean().optional(),
  });
  app.post("/api/email/send", { bodyLimit: EMAIL_BODY_LIMIT }, async (req) => {
    const { confirmed, ...input } = sendEmailBody.parse(req.body);
    if (confirmed) return deps.emailService.sendEmailDirect(input);
    return deps.emailService.proposeSendEmail(input, "api");
  });

  // ---- Codex Sessions ----
  app.get<{ Querystring: { projectSlug?: string; limit?: string } }>(
    "/api/codex/sessions",
    async (req) =>
      deps.codexService.listSharedSessions({
        projectSlug: req.query.projectSlug,
        limit: req.query.limit ? Number(req.query.limit) : 20,
      })
  );

  app.post<{
    Body: {
      projectSlug?: string;
      cwd?: string;
      prompt: string;
      title?: string;
      sandboxMode?: CodexSandboxMode;
      useWorktree?: boolean;
      model?: string;
    };
  }>("/api/codex/sessions", async (req) => deps.codexService.startSession(req.body));

  app.get<{ Params: { id: string } }>("/api/codex/sessions/:id", async (req) => {
    const data = await deps.codexService.getSessionWithRuns(req.params.id);
    if (!data) throw Object.assign(new Error("Codex session not found"), { statusCode: 404 });
    return data;
  });

  app.post<{ Params: { id: string }; Body: { prompt: string; model?: string } }>(
    "/api/codex/sessions/:id/message",
    async (req) =>
      deps.codexService.continueSession({
        sessionId: req.params.id,
        prompt: req.body.prompt,
        model: req.body.model,
      })
  );

  app.post<{ Params: { id: string } }>("/api/codex/sessions/:id/cancel", async (req) => ({
    cancelled: await deps.codexService.cancelSession(req.params.id),
  }));

  // ---- T3 Code ----
  if (deps.t3Service) registerT3Routes(app, deps.t3Service, deps.approvalService);

  // ---- Automations ----
  if (deps.automations) {
    const options = { requireOwner, logger: deps.logger };
    registerAutomationRoutes(app, deps.automations, { ...options, monitor: deps.workflowMonitor });
    if (deps.workflowStudio) registerWorkflowRoutes(app, deps.workflowStudio, options);
    if (deps.database) registerReconciliation(app, deps.database, requireOwner);
  }

  // ---- Pending Actions / Permissions ----
  app.get("/api/actions/pending", async (req) => {
    const key = headerApiKey(req);
    const owner = key && deps.config.TORO_API_KEY && safeTokenEqual(key, deps.config.TORO_API_KEY);
    return deps.approvalService.listPendingActions().filter(row => owner || !isAutomationAction(row));
  });

  app.post<{ Params: { id: string } }>("/api/actions/:id/approve", async (req) =>
    deps.approvalService.approveAction(req.params.id)
  );

  app.post<{ Params: { id: string } }>("/api/actions/:id/reject", async (req) => {
    const act = deps.approvalService.rejectAction(req.params.id);
    if (!act) throw Object.assign(new Error("Action not found"), { statusCode: 404 });
    return act;
  });

  app.post<{ Params: { groupId: string } }>("/api/actions/groups/:groupId/approve", async (req) =>
    deps.approvalService.approveGroup(req.params.groupId)
  );

  app.post<{ Params: { groupId: string } }>("/api/actions/groups/:groupId/reject", async (req) => ({
    rejectedCount: deps.approvalService.rejectGroup(req.params.groupId),
  }));

  // ---- OAuth Client Management ----
  app.get("/api/oauth/clients", async () => deps.oauthService?.listClients() ?? []);

  app.delete<{ Params: { clientId: string } }>("/api/oauth/clients/:clientId", async (req) => ({
    revoked: deps.oauthService?.revokeClient(req.params.clientId) ?? false,
  }));

  // ---- MCP Hub Management ----
  app.get("/api/mcp/servers", async () => deps.mcpHub?.listServers() ?? []);

  app.post("/api/mcp/reload", async () => {
    if (!deps.mcpHub) return [];
    return deps.mcpHub.reload();
  });

  // ---- Unified Tool Invocation & OpenAPI 3.1 Spec (for ChatGPT Custom GPT Actions) ----
  app.get("/openapi.json", async (req) => {
    const baseUrl = resolvePublicOrigin(req, deps.config);
    return deps.toolRegistry.buildOpenApiSpec(baseUrl);
  });

  const invokeTool = async (name: string, body: unknown, reply: FastifyReply) => {
    const ctx: ToolExecutionContext = {
      source: "api",
      createdPendingActions: [],
      spawnedCodexTasks: [],
    };
    const outcome = await deps.toolRegistry.invoke(name, body ?? {}, ctx);
    if (!outcome.ok) {
      return reply.code(400).send({ error: outcome.error });
    }
    return { ok: true, data: outcome.data, pendingActions: ctx.createdPendingActions };
  };
  app.post("/api/tools/propose_send_email", { bodyLimit: EMAIL_BODY_LIMIT }, (req, reply) =>
    invokeTool("propose_send_email", req.body, reply)
  );
  app.post<{ Params: { toolName: string } }>("/api/tools/:toolName", (req, reply) =>
    invokeTool(req.params.toolName, req.body, reply)
  );

  // ---- Streamable HTTP MCP Endpoint (/mcp) — ChatGPT MCP Connectors & Codex/IDE ----
  app.post("/mcp", { bodyLimit: EMAIL_BODY_LIMIT }, async (req, reply) => {
    const mcpServer = createToroMcpServer({
      toolRegistry: deps.toolRegistry,
      conversationService: deps.conversationService,
      memoryService: deps.memoryService,
      emailService: deps.emailService,
      codexService: deps.codexService,
      chatContextService: deps.chatContextService,
      noteService: deps.noteService,
      messageHumanizer: deps.messageHumanizer,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    reply.hijack();
    reply.raw.setHeader("Access-Control-Allow-Origin", "*");
    reply.raw.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } finally {
      await transport.close().catch(() => undefined);
      await mcpServer.close().catch(() => undefined);
    }
  });

  app.get("/mcp", async (_req, reply) => {
    return reply.code(405).send({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Stateless MCP endpoint: use POST /mcp." },
      id: null,
    });
  });

  app.delete("/mcp", async (_req, reply) => {
    return reply.code(200).send({ ok: true });
  });

  // ---- Mobile & Reviewed Decision APIs ----
  registerDecisionRoutes(app, deps);
  if (deps.database) {
    registerMobileRoutes(app, deps);
  }

  return app;
}
