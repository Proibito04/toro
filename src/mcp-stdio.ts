import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config/env.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./utils/logger.js";
import { CodexCliProvider } from "./providers/codex-cli-provider.js";
import { ConversationService } from "./services/conversation.service.js";
import { SenderContactService } from "./services/sender-contact.service.js";
import { MemoryService } from "./services/memory.service.js";
import { ApprovalService } from "./services/approval.service.js";
import { EmailService } from "./services/email.service.js";
import { CodexService } from "./services/codex.service.js";
import { LinkService } from "./services/link.service.js";
import { TriageQueueStore } from "./services/triage-queue.js";
import { ImportanceRulesStore } from "./services/importance-rules.js";
import { ChatContextService } from "./services/chat-context.service.js";
import { ToolRegistry } from "./tools/registry.js";
import { McpHubService } from "./mcp/hub.service.js";
import { createToroMcpServer } from "./mcp/server.js";
import { createPersonalDataServices } from "./services/personal-data.js";

async function main() {
  const config = loadConfig();
  // IMPORTANT: Stdio MCP owns stdout for JSON-RPC; send all logs to stderr.
  const logger = createLogger(config.LOG_LEVEL, process.stderr);
  const database = createDatabase(config.resolvedDbPath);

  const aiProvider = new CodexCliProvider(config, logger);
  const approvalService = new ApprovalService(database);
  const { calendarService, contactService } = createPersonalDataServices(config, approvalService);
  const senderContacts = contactService && new SenderContactService(database, contactService, logger);
  senderContacts?.start();
  const conversationService = new ConversationService(database, senderContacts);
  const memoryService = new MemoryService(database, senderContacts);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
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

  const toolRegistry = new ToolRegistry({
    conversationService,
    memoryService,
    emailService,
    codexService,
    approvalService,
    linkService,
    // Monitoring status/toggles only: windows are closed by the Toro daemon, which adopts this queue
    triageQueue: new TriageQueueStore(database, config.TRIAGE_WINDOW_MS),
    mcpHub,
    importanceRules,
    chatContextService,
    calendarService,
    contactService,
  });

  const mcpServer = createToroMcpServer({
    toolRegistry,
    conversationService,
    memoryService,
    emailService,
    codexService,
    chatContextService,
  });

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  logger.info({ db: config.resolvedDbPath }, "Toro MCP stdio server ready");

  const shutdown = async () => {
    senderContacts?.stop();
    await mcpServer.close().catch(() => undefined);
    await mcpHub.stop().catch(() => undefined);
    database.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`Fatal MCP stdio error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
