import { loadConfig } from "./config/env.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./utils/logger.js";
import { CodexCliProvider } from "./providers/codex-cli-provider.js";
import { ConversationService } from "./services/conversation.service.js";
import { MemoryService } from "./services/memory.service.js";
import { ApprovalService } from "./services/approval.service.js";
import { EmailService } from "./services/email.service.js";
import { CodexService } from "./services/codex.service.js";
import { TriageService } from "./services/triage.service.js";
import { TriageQueueStore } from "./services/triage-queue.js";
import { TelegramUserService } from "./services/telegram-user.service.js";
import { WhatsAppService } from "./services/whatsapp.service.js";
import { LinkService } from "./services/link.service.js";
import { OAuthService } from "./services/oauth.service.js";
import { McpHubService } from "./mcp/hub.service.js";
import { ToolRegistry } from "./tools/registry.js";
import { BrainService } from "./services/brain.service.js";
import { TelegramBotService } from "./bot/telegram.bot.js";
import os from "node:os";
import path from "node:path";
import { AttachmentService } from "./services/attachment.service.js";
import { ProjectModeService } from "./services/project-mode.service.js";
import { JobTrackerService } from "./services/job-tracker.service.js";
import { SchedulerService } from "./services/scheduler.service.js";
import { createApiServer } from "./api/server.js";

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  const database = createDatabase(config.resolvedDbPath);

  const jobTracker = new JobTrackerService();
  const aiProvider = new CodexCliProvider(config, logger);
  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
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
  const telegramUserService = new TelegramUserService(
    config,
    database,
    conversationService,
    triageService,
    logger
  );
  const whatsappService = new WhatsAppService(
    config,
    conversationService,
    triageService,
    logger
  );
  const linkService = new LinkService(database, conversationService, codexService, {
    projectsDirs: config.resolvedProjectsDirs,
    // When a chat name matches nothing cached, pull fresh dialogs from the personal Telegram account
    refreshChats: () => telegramUserService.listDialogs(200),
  });
  const oauthService = new OAuthService(database, config, logger);
  const mcpHub = new McpHubService(config.resolvedMcpServersPath, logger, approvalService);

  // Register permission-gated personal Telegram & WhatsApp sending handlers
  approvalService.registerHandler("send_telegram_message", async (payload) => {
    return telegramUserService.sendMessage({
      externalChatId: String(payload.externalChatId ?? ""),
      text: String(payload.text ?? ""),
      replyToMsgId: typeof payload.replyToMsgId === "string" ? payload.replyToMsgId : undefined,
    });
  });
  approvalService.registerHandler("send_whatsapp_message", async (payload) => {
    return whatsappService.sendMessage({
      jid: String(payload.jid ?? ""),
      text: String(payload.text ?? ""),
    });
  });

  await mcpHub.start();

  const toolRegistry = new ToolRegistry({
    conversationService,
    memoryService,
    emailService,
    codexService,
    approvalService,
    telegramUserService,
    whatsappService,
    linkService,
    triageService,
    mcpHub,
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

  // Telegram "/project <name>" mode + files sent to the bot (stored next to the DB)
  const attachmentService = new AttachmentService(
    config.resolvedDbPath === ":memory:"
      ? path.join(os.tmpdir(), "toro-attachments")
      : path.join(path.dirname(config.resolvedDbPath), "attachments")
  );
  const projectModeService = new ProjectModeService({
    config,
    database,
    codexService,
    conversationService,
    memoryService,
    approvalService,
    attachmentService,
    logger,
  });

  const telegramBotService = new TelegramBotService({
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
  });

  // Wire proactive notifications from Triage, Codex & OAuth -> private Telegram Bot
  triageService.setNotifier(async (notification) => {
    await telegramBotService.sendTriageNotification(notification);
  });
  triageService.setCodexCompletionNotifier(async (text) => {
    await telegramBotService.sendOwnerMessage(text);
  });
  oauthService.setOnGrantNotifier(async ({ clientName, clientId, scope }) => {
    await telegramBotService.sendOwnerMessage(
      `**OAuth 2.1 client connected**\n- Client: **${clientName}** (\`${clientId}\`)\n- Scope: \`${scope}\`\n\nRevoke anytime with \`npm run cli -- oauth revoke ${clientId}\`.`
    );
  });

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
    config,
    logger,
    aiProvider,
    conversationService,
    memoryService,
    approvalService,
    emailService,
    codexService,
    brainService,
    toolRegistry,
    telegramUserService,
    whatsappService,
    mcpHub,
    oauthService,
    jobTracker,
  });

  await apiServer.listen({ host: config.TORO_HOST, port: config.TORO_PORT });
  logger.info(
    { url: `http://${config.TORO_HOST}:${config.TORO_PORT}`, mcp: `http://${config.TORO_HOST}:${config.TORO_PORT}/mcp` },
    "Toro local API + MCP server listening"
  );

  await telegramBotService.start().catch((err) => {
    logger.error({ err }, "Failed starting Telegram bot");
  });

  await telegramUserService.start().catch((err) => {
    logger.error({ err }, "Failed starting Telegram personal account client");
  });

  await whatsappService.start().catch((err) => {
    logger.error({ err }, "Failed starting WhatsApp client");
  });

  scheduler.start();
  // Monitored chats: resume windows left open by a restart, adopt messages queued by other processes
  triageService.start();

  const shutdown = async () => {
    logger.info("Shutting down Toro...");
    scheduler.stop();
    triageService.stop();
    await mcpHub.stop();
    await whatsappService.stop();
    await telegramUserService.stop();
    await telegramBotService.stop();
    await apiServer.close();
    database.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
