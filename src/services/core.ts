import type { AppConfig } from "../config/env.js";
import { createDatabase, type ToroDatabase } from "../db/client.js";
import { CodexCliProvider } from "../providers/codex-cli-provider.js";
import { resolveStyleAiProvider } from "../providers/openai-compatible-provider.js";
import { createLogger, type Logger } from "../utils/logger.js";
import { ApprovalService } from "./approval.service.js";
import { CodexService } from "./codex.service.js";
import { ConversationService } from "./conversation.service.js";
import { EmailService } from "./email.service.js";
import type { JobTrackerService } from "./job-tracker.service.js";
import { MemoryService } from "./memory.service.js";
import { createPersonalDataServices } from "./personal-data.js";
import { SenderContactService } from "./sender-contact.service.js";
import { MessageHumanizerService } from "./style/message-humanizer.service.js";
import { StyleAnalyzerService } from "./style/style-analyzer.service.js";
import { StyleStoreService } from "./style/style-store.service.js";

interface ServerOptions {
  database: ToroDatabase;
  logger: Logger;
  jobTracker?: JobTrackerService;
  startSenderContacts: (contacts: SenderContactService) => void;
}

/** The CLI opens DAV only for explicit commands and uses the default email retention. */
export function createCoreServices(config: AppConfig, server?: ServerOptions) {
  const logger = server?.logger ?? createLogger("warn");
  const database = server?.database ?? createDatabase(config.resolvedDbPath);

  const createAiProvider = () => new CodexCliProvider(config, logger);
  function createStores(senders?: SenderContactService) {
    return {
      conversationService: new ConversationService(database, senders),
      memoryService: new MemoryService(database, senders),
    };
  }

  // The CLI builds its stores first and provider last. Servers attach sender lookup first.
  const cliStores = server ? undefined : createStores();
  const serverProvider = server && createAiProvider();
  const approvalService = new ApprovalService(database);
  const { calendarService, contactService } = server ? createPersonalDataServices(config, approvalService) : {};
  const senderContacts = contactService && new SenderContactService(database, contactService, logger);
  if (senderContacts) server?.startSenderContacts(senderContacts);

  const { conversationService, memoryService } = cliStores ?? createStores(senderContacts);
  const emailOptions = server ? { retentionDays: config.RETENTION_DAYS } : undefined;
  const emailService = new EmailService(database, approvalService, logger, undefined, emailOptions);
  const codexService = new CodexService(database, conversationService, config, logger, server?.jobTracker);
  const aiProvider = serverProvider ?? createAiProvider();

  return {
    database, logger, aiProvider, approvalService, calendarService, contactService, senderContacts,
    conversationService, memoryService, emailService, codexService,
  };
}

/** The CLI only needs these services for style commands. */
export function createStyleServices(config: AppConfig, core: ReturnType<typeof createCoreServices>) {
  const { database, aiProvider, logger, conversationService, emailService } = core;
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
  return { styleAiProvider, styleStore, styleAnalyzer, messageHumanizer };
}
