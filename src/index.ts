import { Bot } from "grammy";
import { createAutomationRuntime } from "./automations/runtime.js";
import { targetsTelegramOwner } from "./automations/workflow/policy.js";
import { loadConfig } from "./config/env.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./utils/logger.js";
import { shutdownServices } from "./utils/shutdown.js";
import { CodexCliProvider } from "./providers/codex-cli-provider.js";
import { resolveStyleAiProvider } from "./providers/openai-compatible-provider.js";
import { ConversationService } from "./services/conversation.service.js";
import { StyleStoreService } from "./services/style/style-store.service.js";
import { StyleAnalyzerService } from "./services/style/style-analyzer.service.js";
import { MessageHumanizerService } from "./services/style/message-humanizer.service.js";
import { ensureStyleImportFolders } from "./services/style/style-importers.js";
import { SenderContactService } from "./services/sender-contact.service.js";
import { MemoryService } from "./services/memory.service.js";
import { ApprovalService } from "./services/approval.service.js";
import { dismissDraftsWhenHandled } from "./services/answered-drafts.js";
import { EmailService } from "./services/email.service.js";
import { CodexService } from "./services/codex.service.js";
import { TriageService } from "./services/triage.service.js";
import { TriageQueueStore } from "./services/triage-queue.js";
import { AttentionService } from "./services/attention.service.js";
import { ImportanceRulesStore } from "./services/importance-rules.js";
import { ChatContextService } from "./services/chat-context.service.js";
import { ChatgptRequestService } from "./services/chatgpt-request.service.js";
import { EmailListenerService } from "./services/email-listener.service.js";
import { EmailPasswordLinks } from "./services/email-password-links.js";
import { ServiceStatusService } from "./services/service-status.service.js";
import { RetentionService } from "./services/retention.service.js";
import { TelegramUserService } from "./services/telegram-user.service.js";
import { WhatsAppService } from "./services/whatsapp.service.js";
import { LinkService } from "./services/link.service.js";
import { OAuthService } from "./services/oauth.service.js";
import { McpHubService } from "./mcp/hub.service.js";
import { ToolRegistry } from "./tools/registry.js";
import { BrainService } from "./services/brain.service.js";
import { TelegramBotService } from "./bot/telegram.bot.js";
import { attachmentDirectory, AttachmentService } from "./services/attachment.service.js";
import { WhatsAppMediaService } from "./services/whatsapp-media.service.js";
import { ProjectModeService } from "./services/project-mode.service.js";
import { TelegramTopicsService } from "./services/telegram-topics.service.js";
import { JobTrackerService } from "./services/job-tracker.service.js";
import { FirebaseClient, loadFirebaseSetup } from "./services/firebase.js";
import { PushDeviceStore, PushService } from "./services/push.service.js";
import { SchedulerService } from "./services/scheduler.service.js";
import { createPersonalDataServices } from "./services/personal-data.js";
import { ReminderTaskSyncService } from "./services/reminder-task-sync.service.js";
import { ReminderListCatalog } from "./services/reminder-lists.js";
import { NoteService } from "./services/note.service.js";
import { NotebookCatalog } from "./services/notebooks.js";
import { createGarminService } from "./services/garmin/garmin.service.js";
import { T3EventWatcher } from "./services/t3/events.js";
import { createT3Reporter } from "./services/t3/reports.js";
import { createT3Service } from "./services/t3/t3.service.js";
import { NoteSyncService } from "./services/note-sync.service.js";
import { DavStorageWatcher } from "./services/dav/storage-watcher.js";
import { createApiServer } from "./api/server.js";

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  const database = createDatabase(config.resolvedDbPath);

  const jobTracker = new JobTrackerService();
  const aiProvider = new CodexCliProvider(config, logger);
  const approvalService = new ApprovalService(database);
  const { calendarService, contactService } = createPersonalDataServices(config, approvalService);
  const senderContacts = contactService && new SenderContactService(database, contactService, logger);
  senderContacts?.start();
  const conversationService = new ConversationService(database, senderContacts);
  const memoryService = new MemoryService(database, senderContacts);
  const emailService = new EmailService(database, approvalService, logger, undefined, {
    retentionDays: config.RETENTION_DAYS,
  });
  const codexService = new CodexService(database, conversationService, config, logger, jobTracker);
  const triageService = new TriageService(
    config,
    aiProvider,
    conversationService,
    memoryService,
    codexService,
    approvalService,
    logger,
    new TriageQueueStore(database, config.TRIAGE_WINDOW_MS),
    jobTracker
  );
  // Important-only notifications: VIP contacts, tags, direct questions, 1h/6h reminders
  const attentionService = new AttentionService(
    config,
    database,
    conversationService,
    aiProvider,
    logger
  );
  triageService.setAttentionTracker(attentionService);
  // A chat Edoardo answered himself (phone, reaction, closed alert) drops its stale reply drafts
  dismissDraftsWhenHandled(attentionService, approvalService, logger);
  // Edoardo's general rule of what is important: every AI check reads it
  const importanceRules = new ImportanceRulesStore(database);
  triageService.setImportanceRules(importanceRules);
  // Personal writing-style archive, analyzer & outgoing message humanizer (defaults to Codex CLI)
  ensureStyleImportFolders(config.resolvedStyleImportsDir);
  const styleAiProvider = resolveStyleAiProvider(config, aiProvider, logger);
  const styleStore = new StyleStoreService(database);
  const styleAnalyzer = new StyleAnalyzerService(styleStore, styleAiProvider, logger, config.STYLE_MODEL);
  const messageHumanizer = new MessageHumanizerService(
    config,
    styleStore,
    styleAnalyzer,
    conversationService,
    styleAiProvider,
    logger,
    emailService
  );
  triageService.setMessageHumanizer(messageHumanizer);
  attentionService.setMessageHumanizer(messageHumanizer);
  // Running context of every tracked chat (alerts + reminder proposals by the rule)
  const chatContextService = new ChatContextService(
    config,
    database,
    conversationService,
    aiProvider,
    approvalService,
    importanceRules,
    logger,
    attentionService
  );
  // New mail of the accounts Edoardo turned on: sender contexts, alerts and reply drafts
  const emailListener = new EmailListenerService(
    config,
    database,
    emailService,
    conversationService,
    attentionService,
    approvalService,
    aiProvider,
    importanceRules,
    logger
  );
  // "Ask ChatGPT" on alerts, drafts and emails
  const chatgptRequests = new ChatgptRequestService(
    database, approvalService, conversationService, emailService, attentionService
  );
  // Messages older than RETENTION_DAYS (90) are deleted
  const retentionService = new RetentionService(config, database, logger);
  const telegramUserService = new TelegramUserService(
    config,
    database,
    conversationService,
    triageService,
    logger,
    attentionService
  );
  chatContextService.setTelegramUserService(telegramUserService);
  const whatsappService = new WhatsAppService(
    config,
    conversationService,
    triageService,
    logger,
    attentionService
  );
  const linkService = new LinkService(database, conversationService, codexService, {
    projectsDirs: config.resolvedProjectsDirs,
    // When a chat name matches nothing cached, pull fresh dialogs from the personal Telegram account
    refreshChats: () => telegramUserService.listDialogs(200),
  });
  const oauthService = new OAuthService(database, config, logger);
  const mcpHub = new McpHubService(config.resolvedMcpServersPath, logger, approvalService);

  // Register permission-gated personal Telegram & WhatsApp sending handlers
  approvalService.registerHandler("send_telegram_message", async (payload, action) => {
    return telegramUserService.sendMessage({
      externalChatId: String(payload.externalChatId ?? ""),
      text: String(payload.text ?? ""),
      literal: action.requestedBy === "automation",
      replyToMsgId: typeof payload.replyToMsgId === "string" ? payload.replyToMsgId : undefined,
    });
  });
  approvalService.registerHandler("send_whatsapp_message", async (payload, action) => {
    const file = approvalService.getWhatsAppAttachment(action.id);
    if (file) return whatsappService.sendDocument({
      jid: String(payload.jid), document: file.content, fileName: file.filename,
      mimetype: file.contentType, caption: String(payload.text ?? ""),
    });
    return whatsappService.sendMessage({
      jid: String(payload.jid ?? ""),
      text: String(payload.text ?? ""),
    });
  });

  await mcpHub.start();

  // Telegram "/project <name>" mode + files sent to the bot (stored next to the DB)
  const attachmentService = new AttachmentService(attachmentDirectory(config.resolvedDbPath));
  // WhatsApp files are fetched only when a tool asks; the live socket can get expired ones re-uploaded
  const whatsappMedia = new WhatsAppMediaService({
    conversationService,
    attachmentService,
    logger,
    reuploadRequest: () => whatsappService.mediaReuploadRequest(),
  });
  // T3 Code runs the coding agents and owns their threads; Toro reads them live and follows the ones it started
  const t3Service = createT3Service(config, codexService.projectService);
  if (t3Service) triageService.setT3(t3Service);
  const projectModeService = new ProjectModeService({
    config,
    t3Service,
    database,
    codexService,
    conversationService,
    memoryService,
    approvalService,
    attachmentService,
    logger,
  });

  let telegramBotServiceRef: TelegramBotService | null = null;
  // A group ID or a chat remembered from /start cannot receive private workflow output.
  const privateAutomationOwner = /^[1-9]\d*$/.test(config.TELEGRAM_OWNER_CHAT_ID ?? "");

  const reminderService = memoryService.reminders;
  const reminderLists = new ReminderListCatalog(reminderService);
  // One watch on Radicale's storage folder makes phone changes (tasks and notes) arrive within seconds
  const davWatcher = calendarService && config.CALDAV_WATCH_DIR ? new DavStorageWatcher(config.CALDAV_WATCH_DIR, logger) : undefined;
  const reminderTaskSync = calendarService
    ? new ReminderTaskSyncService(database, reminderService, calendarService, logger, {
        intervalMs: config.CALDAV_SYNC_INTERVAL_MS,
        watcher: davWatcher,
      })
    : undefined;

  // Edoardo's notes, synced as VJOURNAL entries on the same calendar
  const noteService = new NoteService(database);
  const notebooks = new NotebookCatalog(noteService);
  const noteSync = calendarService
    ? new NoteSyncService(database, noteService, calendarService, logger, {
        intervalMs: config.CALDAV_SYNC_INTERVAL_MS,
        watcher: davWatcher,
      })
    : undefined;

  // Garmin Connect (read-only health/training data); absent without GARMIN_PERSONAL_API_KEY
  const garminService = createGarminService(config, logger);
  // Telegram /status and /password
  const serviceStatus = new ServiceStatusService({
    config,
    aiProvider,
    emailService,
    telegramUserService,
    whatsappService,
    calendarService,
    contactService,
    garminService,
    mcpHub,
    t3Service,
  });
  const emailPasswordLinks = new EmailPasswordLinks(emailService, config.TORO_PRIVATE_URL);

  const automations = config.TORO_AUTOMATIONS_ENABLED
    ? await createAutomationRuntime({
        config, database, approvalService, emailService, logger, whatsAppReady: () => whatsappService.isConnected(),
        telegramReady: () => telegramUserService.isConnected(),
        integrations: {
          aiProvider: (await aiProvider.healthCheck().catch(() => ({ ok: false }))).ok ? aiProvider : undefined,
          calendar: calendarService, contacts: contactService, reminders: reminderService, whatsapp: whatsappService,
          telegram: {
            isConfigured: () => privateAutomationOwner && !!telegramBotServiceRef?.isReady(),
            canSendExternal: () => telegramUserService.isConnected(),
            sendMessage: ({ chatId, text }) => telegramUserService.sendMessage({ externalChatId: chatId, text, literal: true }),
            async sendOwnerMessage(text) {
              if (!telegramBotServiceRef) throw new Error("Telegram is unavailable.");
              return telegramBotServiceRef.sendWorkflowText(text);
            },
            async sendFile({ bytes, filename, caption, recipient, chatId }) {
              if (!bytes) throw new Error("A Telegram document requires verified file bytes.");
              const target = chatId ?? recipient ?? "owner";
              if (!targetsTelegramOwner({ chatId, recipient })) return telegramUserService.sendDocument(target, bytes, filename, caption);
              if (!privateAutomationOwner || !telegramBotServiceRef?.isReady()) throw new Error("Telegram is unavailable.");
              const receipt = await telegramBotServiceRef.sendOwnerDocument({ data: bytes, fileName: filename, caption });
              if (!receipt.sent || receipt.messageId === null) throw new Error("No Telegram receipt.");
              return { sent: true, messageId: receipt.messageId };
            },
          },
        },
      }, jobTracker)
        .catch(() => {
          logger.error("Automations disabled. Check private directory permissions and queue storage.");
          return undefined;
        })
    : undefined;

  const toolRegistry = new ToolRegistry({
    learning: automations?.learning,
    automations: automations?.controls,
    browserChat: automations?.browserChat,
    conversationService,
    memoryService,
    emailService,
    emailListener,
    chatgptRequests,
    codexService,
    approvalService,
    telegramUserService,
    whatsappService,
    whatsappMedia,
    linkService,
    triageService,
    mcpHub,
    importanceRules,
    chatContextService,
    projectModeService,
    calendarService,
    contactService,
    reminderLists,
    noteService,
    notebooks,
    messageHumanizer,
    garminService,
    t3Service,
    openProjectTopic: (project) =>
      telegramBotServiceRef
        ? telegramBotServiceRef.openProjectTopicForOwner(project)
        : Promise.resolve(null),
  });

  const brainService = new BrainService(
    config,
    aiProvider,
    toolRegistry,
    conversationService,
    memoryService,
    emailService,
    codexService,
    approvalService,
    logger,
    linkService,
    jobTracker
  );

  const topicsService = new TelegramTopicsService(database, logger);

  let telegramBot: Bot | null = null;
  const telegramBotService = new TelegramBotService({
    automations: automations?.controls,
    workflowStudio: automations?.workflowStudio,
    workflowMonitor: automations?.workflowMonitor,
    browserChat: automations?.browserChat,
    config,
    database,
    logger,
    brainService,
    conversationService,
    memoryService,
    emailService,
    codexService,
    approvalService,
    telegramUserService,
    linkService,
    mcpHub,
    projectModeService,
    attachmentService,
    jobTracker,
    triageService,
    attentionService,
    importanceRules,
    chatContextService,
    topicsService,
    reminderLists,
    messageHumanizer,
    chatgptRequests,
    serviceStatus,
    emailPasswordLinks,
    createBot: (token) => {
      telegramBot = new Bot(token);
      return telegramBot;
    },
  });
  telegramBotServiceRef = telegramBotService;
  const t3Watcher = t3Service && new T3EventWatcher(
    database,
    t3Service.client,
    createT3Reporter({
      t3: t3Service,
      approvalService,
      triageService,
      logger,
      notify: (update) => telegramBotService.sendT3Update(update),
      suggestReply: (origin, action, topicId) => telegramBotService.sendT3ReplySuggestion(origin, action, topicId),
    }),
    (err) => logger.warn({ err }, "Could not check T3 thread updates"),
    () => {
      const session = t3Service.auth.session();
      return !!session && Date.parse(session.expiresAt) > Date.now();
    }
  );
  if (t3Service && t3Watcher) t3Service.onThreadStarted = t3Watcher.track;
  emailPasswordLinks.setOnSaved((saved) => {
    void telegramBotService.sendEmailPasswordSaved(saved).catch((err) => {
      logger.warn({ err }, "Could not confirm the new email password in Telegram");
    });
  });

  // Auto-open a persistent project subtopic whenever a chat is linked or Codex starts work on a project
  conversationService.setOnProjectLinked((projectId) => {
    void telegramBotService.ensureProjectTopicById(projectId);
  });
  codexService.setOnProjectWorked((projectId) => {
    void telegramBotService.ensureProjectTopicById(projectId);
  });

  // Wire proactive notifications from Triage, Codex & OAuth -> private Telegram Bot
  triageService.setNotifier(async (notification) => {
    await telegramBotService.sendTriageNotification(notification);
  });
  attentionService.setNotifier(async (notification) => {
    await telegramBotService.sendAttentionNotification(notification);
  });
  attentionService.setDigestNotifier(async (digest) => {
    await telegramBotService.sendAttentionDigest(digest);
  });
  chatContextService.setNotifier(async (notification) => {
    await telegramBotService.sendContextNotification(notification);
  });
  emailListener.setNotifier(async (notification) => {
    await telegramBotService.sendContextNotification(notification);
  });
  triageService.setCodexCompletionNotifier(async (completion) => {
    await telegramBotService.sendCodexCompletion(completion);
  });
  oauthService.setOnGrantNotifier(async ({ clientName, clientId, scope }) => {
    await telegramBotService.sendOwnerMessage(
      `**OAuth 2.1 client connected**\n- Client: **${clientName}** (\`${clientId}\`)\n- Scope: \`${scope}\`\n\nRevoke anytime with \`npm run cli -- oauth revoke ${clientId}\`.`
    );
  });

  // Instant notifications in the Android app, once its Firebase project is set up
  const firebase = loadFirebaseSetup(config.resolvedFirebaseDir);
  if ("problem" in firebase) logger.info(`Push notifications to the Android app are off: ${firebase.problem}`);
  const pushService = "setup" in firebase
    ? new PushService(
        firebase.setup.app,
        new FirebaseClient(firebase.setup),
        new PushDeviceStore(database),
        { attentionService, approvalService, reminders: reminderService, logins: automations?.logins,
          supervision: automations?.supervision, workflowMonitor: automations?.workflowMonitor },
        logger
      )
    : undefined;

  const scheduler = new SchedulerService(
    config,
    memoryService,
    approvalService,
    async (reminder) => {
      await telegramBotService.sendReminderAlert(reminder);
    },
    logger
  );

  const apiServer = createApiServer({
    workflowStudio: automations?.workflowStudio,
    workflowMonitor: automations?.workflowMonitor,
    automations: automations?.controls,
    browserChat: automations?.browserChat,
    logins: automations?.logins,
    supervision:automations?.supervision,
    config,
    database,
    logger,
    aiProvider,
    conversationService,
    memoryService,
    approvalService,
    emailService,
    emailListener,
    emailPasswordLinks,
    chatgptRequests,
    codexService,
    brainService,
    toolRegistry,
    telegramUserService,
    whatsappService,
    chatContextService,
    mcpHub,
    oauthService,
    jobTracker,
    reminderLists,
    noteService,
    notebooks,
    messageHumanizer,
    t3Service,
    projectModeService,
    attachmentService,
    attentionService,
    triageService,
    importanceRules,
    linkService,
    pushService,
  });

  automations?.register(apiServer, {
    notify: privateAutomationOwner ? (message) => telegramBotService.sendOwnerMessage(message) : undefined,
  });
  let interruptedApprovals: ReturnType<ApprovalService["recoverInterruptedActions"]> = [];
  let recoverySettled = false;
  let recoveryError: unknown;
  apiServer.addHook("onRequest", async (_req, reply) => {
    if (!recoverySettled) {
      return reply.code(503).send({ error: "Startup recovery incomplete." });
    }
  });
  const settleInterruptedOnBind = () => {
    try {
      interruptedApprovals = approvalService.recoverInterruptedActions({ emit: false });
      recoverySettled = true;
      if (interruptedApprovals.length > 0) {
        logger.warn(
          { count: interruptedApprovals.length, actionIds: interruptedApprovals.map((action) => action.id) },
          "Marked interrupted approved actions as failed after restart"
        );
      }
    } catch (err) {
      recoveryError = err;
    }
  };
  apiServer.server.once("listening", settleInterruptedOnBind);
  try {
    await apiServer.listen({ host: config.TORO_HOST, port: config.TORO_PORT });
  } finally {
    apiServer.server.off("listening", settleInterruptedOnBind);
  }
  if (recoveryError) {
    await apiServer.close().catch(() => undefined);
    throw recoveryError;
  }
  logger.info(
    { url: `http://${config.TORO_HOST}:${config.TORO_PORT}`, mcp: `http://${config.TORO_HOST}:${config.TORO_PORT}/mcp` },
    "Toro local API + MCP server listening"
  );

  const botStarted = await telegramBotService.start().catch((err) => {
    logger.error({ err }, "Failed starting Telegram bot");
    return false;
  });

  let stopping = false;
  let interruptedNoticeTimer: NodeJS.Timeout | null = null;
  if (botStarted && interruptedApprovals.length > 0) {
    let notified = false;
    const notifyInterruptedOnce = async () => {
      if (notified || stopping || !telegramBotService.isReady()) return;
      notified = true;
      if (interruptedNoticeTimer) {
        clearInterval(interruptedNoticeTimer);
        interruptedNoticeTimer = null;
      }
      const ownerChatId = telegramBotService.getOwnerChatId();
      if (!ownerChatId || !/^[1-9]\d*$/.test(ownerChatId) || !telegramBot) {
        logger.warn("Cannot notify owner about interrupted approvals: no private Telegram owner chat ID available.");
        return;
      }
      const shown = interruptedApprovals.slice(0, 10).map((a) => `- ${a.actionType} (${a.id})`);
      if (interruptedApprovals.length > shown.length) {
        shown.push(`- ...and ${interruptedApprovals.length - shown.length} more.`);
      }
      const heading =
        interruptedApprovals.length === 1
          ? "1 approved action was interrupted by a restart."
          : `${interruptedApprovals.length} approved actions were interrupted by a restart.`;
      const notice = [
        heading,
        "Marked as failed and not re-run. Check whether each action already completed before trying again:",
        ...shown,
      ].join("\n");
      await telegramBot.api
        .sendMessage(ownerChatId, notice, { link_preview_options: { is_disabled: true } })
        .catch((err) => {
          logger.warn({ err }, "Could not notify owner about interrupted approvals");
        });
    };

    if (telegramBotService.isReady()) {
      void notifyInterruptedOnce();
    } else {
      interruptedNoticeTimer = setInterval(() => void notifyInterruptedOnce(), 1_000);
      interruptedNoticeTimer.unref?.();
    }
  }

  await telegramUserService.start().catch((err) => {
    logger.error({ err }, "Failed starting Telegram personal account client");
  });

  await whatsappService.start().catch((err) => {
    logger.error({ err }, "Failed starting WhatsApp client");
  });

  t3Watcher?.start();
  pushService?.start();
  scheduler.start();
  automations?.start();
  reminderTaskSync?.start();
  noteSync?.start();
  // Monitored chats: resume windows left open by a restart, adopt messages queued by other processes
  triageService.start();
  attentionService.start();
  chatContextService.start();
  emailListener.start();
  retentionService.start();
  messageHumanizer.start();

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    if (interruptedNoticeTimer) {
      clearInterval(interruptedNoticeTimer);
      interruptedNoticeTimer = null;
    }
    logger.info("Shutting down Toro...");
    const clean = await shutdownServices({
      senderContacts: () => senderContacts?.stop(),
      push: () => pushService?.stop(),
      scheduler: () => scheduler.stop(),
      reminderTasks: () => reminderTaskSync?.stop(),
      notes: () => noteSync?.stop(),
      davWatcher: () => davWatcher?.stop(),
      triage: () => triageService.stop(),
      attention: () => attentionService.stop(),
      chatContext: () => chatContextService.stop(),
      email: () => emailListener.stop(),
      retention: () => retentionService.stop(),
      humanizer: () => messageHumanizer.stop(),
      automations: () => automations?.stop(),
      t3Watcher: () => t3Watcher?.stop(),
      mcp: () => mcpHub.stop(),
      whatsapp: () => whatsappService.stop(),
      telegramUser: () => telegramUserService.stop(),
      telegramBot: () => telegramBotService.stop(),
      api: () => apiServer.close(),
      database: () => database.close(),
    }, logger);
    process.exit(clean ? 0 : 1);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
