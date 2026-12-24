import { automationClient } from "./automations/client.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config/env.js";
import { createCoreServices, createStyleServices } from "./services/core.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./utils/logger.js";
import { shutdownServices } from "./utils/shutdown.js";
import { LinkService } from "./services/link.service.js";
import { TriageQueueStore } from "./services/triage-queue.js";
import { ImportanceRulesStore } from "./services/importance-rules.js";
import { ChatContextService } from "./services/chat-context.service.js";
import { ToolRegistry } from "./tools/registry.js";
import { McpHubService } from "./mcp/hub.service.js";
import { createToroMcpServer } from "./mcp/server.js";
import { NoteService } from "./services/note.service.js";
import { ChatgptRequestService } from "./services/chatgpt-request.service.js";
import { ReminderListCatalog } from "./services/reminder-lists.js";
import { NotebookCatalog } from "./services/notebooks.js";
import { createGarminService } from "./services/garmin/garmin.service.js";
import { createT3Service } from "./services/t3/t3.service.js";
import { attachmentDirectory, AttachmentService } from "./services/attachment.service.js";
import { WhatsAppMediaService } from "./services/whatsapp-media.service.js";

async function main() {
  const config = loadConfig();
  // IMPORTANT: Stdio MCP owns stdout for JSON-RPC; send all logs to stderr.
  const logger = createLogger(config.LOG_LEVEL, process.stderr);
  const database = createDatabase(config.resolvedDbPath);

  const core = createCoreServices(config, {
    database,
    logger,
    startSenderContacts: (contacts) => contacts.start(),
  });
  const {
    aiProvider, approvalService, calendarService, contactService, senderContacts,
    conversationService, memoryService, emailService, codexService,
  } = core;
  const importanceRules = new ImportanceRulesStore(database);
  const chatContextService = new ChatContextService(
    config,
    database,
    conversationService,
    aiProvider,
    approvalService,
    importanceRules,
    logger
  );

  const mcpHub = new McpHubService(config.resolvedMcpServersPath, logger, approvalService);
  await mcpHub.start();

  const linkService = new LinkService(database, conversationService, codexService, {
    projectsDirs: config.resolvedProjectsDirs,
  });

  // Notes are written to the shared database; the daemon's sync notices them and pushes them to the phone
  const noteService = new NoteService(database);
  const notebooks = new NotebookCatalog(noteService);

  const { messageHumanizer } = createStyleServices(config, core);

  const toolRegistry = new ToolRegistry({
    automations: config.TORO_AUTOMATIONS_ENABLED ? automationClient(database) : undefined,
    conversationService,
    memoryService,
    emailService,
    chatgptRequests: new ChatgptRequestService(database, approvalService, conversationService, emailService),
    codexService,
    approvalService,
    linkService,
    // Downloads from WhatsApp's servers directly; expired files need the daemon (it asks the phone)
    whatsappMedia: new WhatsAppMediaService({
      conversationService,
      attachmentService: new AttachmentService(attachmentDirectory(config.resolvedDbPath)),
      logger,
    }),
    // Monitoring status/toggles only: windows are closed by the Toro daemon, which adopts this queue
    triageQueue: new TriageQueueStore(database, config.TRIAGE_WINDOW_MS),
    mcpHub,
    importanceRules,
    chatContextService,
    calendarService,
    contactService,
    reminderLists: new ReminderListCatalog(memoryService.reminders),
    noteService,
    notebooks,
    messageHumanizer,
    // Garmin Connect (read-only health/training data); absent without GARMIN_PERSONAL_API_KEY
    garminService: createGarminService(config, logger),
    t3Service: createT3Service(config, codexService.projectService),
  });

  const mcpServer = createToroMcpServer({
    toolRegistry,
    conversationService,
    memoryService,
    emailService,
    codexService,
    chatContextService,
    noteService,
    messageHumanizer,
  });

  const transport = new StdioServerTransport();
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const clean = await shutdownServices({
      senderContacts: () => senderContacts?.stop(),
      server: () => mcpServer.close(),
      hub: () => mcpHub.stop(),
      database: () => database.close(),
    }, logger);
    process.exit(clean ? 0 : 1);
  };
  // A client normally closes its pipe without sending a signal. Upstream
  // stdio servers can otherwise keep Toro and its database open indefinitely.
  process.stdin.once("end", shutdown);
  process.stdin.once("error", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await mcpServer.connect(transport);
  logger.info({ db: config.resolvedDbPath }, "Toro MCP stdio server ready");
}

main().catch((err) => {
  process.stderr.write(`Fatal MCP stdio error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
