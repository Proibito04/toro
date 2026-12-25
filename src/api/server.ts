import { registerDashboard } from "./dashboard.js";
import { extractRequestApiKey, hasOwnerKey } from "./api-key.js";
import { timingSafeEqualStr } from "../utils/secrets.js";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Controls } from "../automations/contracts.js";
import type { AppConfig } from "../config/env.js";
import type { AiProvider } from "../providers/ai-provider.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { BrainService } from "../services/brain.service.js";
import type { ChatContextService } from "../services/chat-context.service.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { EmailService } from "../services/email.service.js";
import type { ChatgptRequestService } from "../services/chatgpt-request.service.js";
import type { EmailListenerService } from "../services/email-listener.service.js";
import type { EmailPasswordLinks } from "../services/email-password-links.js";
import type { MemoryService } from "../services/memory.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import type { NoteService } from "../services/note.service.js";
import type { NotebookCatalog } from "../services/notebooks.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import type { T3Service } from "../services/t3/t3.service.js";
import type { TelegramUserService } from "../services/telegram-user.service.js";
import type { WhatsAppService } from "../services/whatsapp.service.js";
import { isAutomationAction } from "../tools/automations.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { McpHubService } from "../mcp/hub.service.js";
import type { OAuthService } from "../services/oauth.service.js";
import type { JobTrackerService } from "../services/job-tracker.service.js";
import { registerReconciliation } from "../automations/reconciliation.js";
import { registerAutomationRoutes } from "./automations.routes.js";
import { registerWorkflowRoutes } from "./workflows.routes.js";
import { registerOAuthRoutes, resolvePublicOrigin } from "./oauth.routes.js";
import { registerEmailPasswordRoutes } from "./email-password.routes.js";
import { registerStatusRoutes } from "./status.routes.js";
import { registerFallbackChatRoute, registerConversationRoutes } from "./conversations.routes.js";
import { registerMemoryRoutes } from "./memories.routes.js";
import { registerReminderRoutes } from "./reminders.routes.js";
import { registerNoteRoutes } from "./notes.routes.js";
import { registerGoalRoutes } from "./goals.routes.js";
import { registerProjectRoutes } from "./projects.routes.js";
import { registerEmailRoutes } from "./email.routes.js";
import { registerCodexRoutes } from "./codex.routes.js";
import { registerT3Routes } from "./t3.routes.js";
import { registerActionRoutes } from "./actions.routes.js";
import { registerToolRoutes } from "./tools.routes.js";
import { registerDecisionRoutes } from "./decisions.routes.js";
import { registerMobileRoutes } from "./mobile.routes.js";
import type { Logger } from "../utils/logger.js";
import { AppError, errorDetails, InvalidInputError } from "../utils/errors.js";
import { errorMessage } from "../utils/text.js";

export interface ApiServerDeps {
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
    const validApiKey = Boolean(expectedKey && provided && timingSafeEqualStr(provided, expectedKey));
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
    if (!hasOwnerKey(req, expected)) {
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

  app.setErrorHandler((err: unknown, req, reply) => {
    const message = errorMessage(err);
    const declared =
      typeof err === "object" &&
      err !== null &&
      "statusCode" in err &&
      typeof (err as { statusCode: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : undefined;
    const statusCode = declared ?? 400;
    if (err instanceof AppError || (declared !== undefined && declared < 500)) {
      // The caller made this failure: its message, issues and URL can repeat private text or a secret (E5)
      deps.logger.error({ err: errorDetails(err), statusCode, route: req.routeOptions.url }, "HTTP API error");
    } else {
      deps.logger.error({ err }, "HTTP API error");
    }
    const issues = err instanceof InvalidInputError && err.issues.length ? err.issues : undefined;
    void reply.code(statusCode).send({ error: message, ...(issues && { issues }) });
  });

  registerStatusRoutes(app, deps);
  if (!deps.database) registerFallbackChatRoute(app, deps);

  registerMemoryRoutes(app, deps);
  registerReminderRoutes(app, deps);
  // ---- Notes: the same NoteService the tools and the phone sync use ----
  if (deps.noteService) {
    registerNoteRoutes(app, { noteService: deps.noteService, notebooks: deps.notebooks, codexService: deps.codexService });
  }
  registerGoalRoutes(app, deps);

  registerConversationRoutes(app, deps);
  registerProjectRoutes(app, deps);
  registerEmailRoutes(app, deps);
  registerCodexRoutes(app, deps);

  // ---- T3 Code ----
  if (deps.t3Service) registerT3Routes(app, deps.t3Service, deps.approvalService);

  // ---- Automations ----
  if (deps.automations) {
    const options = { requireOwner, logger: deps.logger };
    registerAutomationRoutes(app, deps.automations, {
      ...options, monitor: deps.workflowMonitor, supervision: deps.supervision,
    });
    if (deps.workflowStudio) registerWorkflowRoutes(app, deps.workflowStudio, options);
    if (deps.database) registerReconciliation(app, deps.database, requireOwner);
  }

  registerActionRoutes(app, deps);
  registerToolRoutes(app, deps);

  // ---- Mobile & Reviewed Decision APIs ----
  registerDecisionRoutes(app, deps);
  if (deps.database) {
    registerMobileRoutes(app, deps);
  }

  return app;
}
