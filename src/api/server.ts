import crypto from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AppConfig } from "../config/env.js";
import type { AiProvider } from "../providers/ai-provider.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { BrainService } from "../services/brain.service.js";
import type { CodexSandboxMode, CodexService } from "../services/codex.service.js";
import type { ConversationService, ConversationSource } from "../services/conversation.service.js";
import type { EmailService } from "../services/email.service.js";
import type {
  GoalPriority,
  GoalStatus,
  MemoryCategory,
  MemoryService,
  ReminderRecurrence,
  ReminderStatus,
} from "../services/memory.service.js";
import type { TelegramUserService } from "../services/telegram-user.service.js";
import type { WhatsAppService } from "../services/whatsapp.service.js";
import type { ToolExecutionContext, ToolRegistry } from "../tools/registry.js";
import type { McpHubService } from "../mcp/hub.service.js";
import type { OAuthService } from "../services/oauth.service.js";
import type { JobTrackerService } from "../services/job-tracker.service.js";
import { createToroMcpServer } from "../mcp/server.js";
import { registerOAuthRoutes, resolvePublicOrigin } from "./oauth.routes.js";
import type { Logger } from "../utils/logger.js";

export interface ApiServerDeps {
  config: AppConfig;
  logger: Logger;
  aiProvider: AiProvider;
  conversationService: ConversationService;
  memoryService: MemoryService;
  approvalService: ApprovalService;
  emailService: EmailService;
  codexService: CodexService;
  brainService: BrainService;
  toolRegistry: ToolRegistry;
  telegramUserService?: TelegramUserService;
  whatsappService?: WhatsAppService;
  mcpHub?: McpHubService;
  oauthService?: OAuthService;
  jobTracker?: JobTrackerService;
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractRequestApiKey(req: FastifyRequest): string | null {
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

  const q = req.query as Record<string, unknown> | undefined;
  if (q && typeof q.api_key === "string" && q.api_key.trim()) {
    return q.api_key.trim();
  }
  return null;
}

export function createApiServer(deps: ApiServerDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  // Register OAuth 2.1 Authorization Server endpoints & discovery metadata
  if (deps.oauthService && deps.oauthService.isEnabled()) {
    registerOAuthRoutes(app, deps.oauthService, deps.config);
  }

  // CORS headers + unified Bearer auth (OAuth 2.1 access token OR static TORO_API_KEY)
  app.addHook("onRequest", async (req, reply) => {
    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    reply.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-API-Key, Accept, Mcp-Session-Id, Last-Event-ID"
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

  // ---- Chat with Brain ----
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

  // ---- Reminders ----
  app.get<{ Querystring: { status?: ReminderStatus; projectSlug?: string; limit?: string } }>(
    "/api/reminders",
    async (req) => {
      const projectId = req.query.projectSlug
        ? deps.codexService.getProjectBySlug(req.query.projectSlug)?.id
        : undefined;
      return deps.memoryService.listReminders({
        status: req.query.status,
        projectId,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
    }
  );

  app.post<{
    Body: {
      title: string;
      dueAt: string;
      notes?: string;
      recurrence?: ReminderRecurrence;
      projectSlug?: string;
      goalId?: string;
    };
  }>("/api/reminders", async (req) => {
    const projectId = req.body.projectSlug
      ? deps.codexService.getProjectBySlug(req.body.projectSlug)?.id ?? null
      : null;
    return deps.memoryService.createReminder({
      title: req.body.title,
      dueAt: req.body.dueAt,
      notes: req.body.notes,
      recurrence: req.body.recurrence,
      projectId,
      goalId: req.body.goalId ?? null,
    });
  });

  app.post<{ Params: { id: string } }>("/api/reminders/:id/complete", async (req) => {
    const res = deps.memoryService.completeReminder(req.params.id);
    if (!res) throw Object.assign(new Error("Reminder not found"), { statusCode: 404 });
    return res;
  });

  app.post<{ Params: { id: string }; Body: { minutes?: number } }>(
    "/api/reminders/:id/snooze",
    async (req) => {
      const res = deps.memoryService.snoozeReminder(req.params.id, req.body?.minutes ?? 60);
      if (!res) throw Object.assign(new Error("Reminder not found"), { statusCode: 404 });
      return res;
    }
  );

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
  app.get<{ Querystring: { source?: ConversationSource; limit?: string } }>(
    "/api/conversations",
    async (req) =>
      deps.conversationService.listConversations({
        source: req.query.source,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      })
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/conversations/:id/messages",
    async (req) =>
      deps.conversationService.getMessages(
        req.params.id,
        req.query.limit ? Number(req.query.limit) : 40
      )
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

  app.post<{
    Body: {
      accountSlug: string;
      to: string;
      cc?: string;
      subject: string;
      text: string;
      inReplyTo?: string;
      confirmed?: boolean;
    };
  }>("/api/email/send", async (req) => {
    if (req.body.confirmed) {
      return deps.emailService.sendEmailDirect(req.body);
    }
    return deps.emailService.proposeSendEmail(req.body, "api");
  });

  // ---- Codex Sessions ----
  app.get<{ Querystring: { projectSlug?: string; limit?: string } }>(
    "/api/codex/sessions",
    async (req) =>
      deps.codexService.listSessions({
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
    const data = deps.codexService.getSessionWithRuns(req.params.id);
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
    cancelled: deps.codexService.cancelSession(req.params.id),
  }));

  // ---- Pending Actions / Permissions ----
  app.get("/api/actions/pending", async () => deps.approvalService.listPendingActions());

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

  app.post<{ Params: { toolName: string }; Body: Record<string, unknown> }>(
    "/api/tools/:toolName",
    async (req, reply) => {
      const ctx: ToolExecutionContext = {
        source: "api",
        createdPendingActions: [],
        spawnedCodexTasks: [],
      };
      const outcome = await deps.toolRegistry.invoke(req.params.toolName, req.body ?? {}, ctx);
      if (!outcome.ok) {
        return reply.code(400).send({ error: outcome.error });
      }
      return { ok: true, data: outcome.data, pendingActions: ctx.createdPendingActions };
    }
  );

  // ---- Streamable HTTP MCP Endpoint (/mcp) — ChatGPT MCP Connectors & Codex/IDE ----
  app.post("/mcp", async (req, reply) => {
    const mcpServer = createToroMcpServer({
      toolRegistry: deps.toolRegistry,
      conversationService: deps.conversationService,
      memoryService: deps.memoryService,
      emailService: deps.emailService,
      codexService: deps.codexService,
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

  return app;
}
