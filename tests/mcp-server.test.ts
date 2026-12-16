import { describe, expect, it, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createToroMcpServer } from "../src/mcp/server.js";

describe("Toro MCP Server (Tools & Resources)", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("exposes unified second-brain, conversation, email, and Codex tools plus resources", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");

    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);
    const toolRegistry = new ToolRegistry({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
    });

    const conv = conversationService.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100777",
      chatType: "group",
      title: "Product Group",
    });
    conversationService.appendMessage({
      conversationId: conv.id,
      role: "member",
      senderName: "Sara",
      content: "Let's launch the new onboarding flow next Tuesday.",
    });

    const mcpServer = createToroMcpServer({
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);

    const client = new Client({ name: "toro-test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("read_telegram_chat");
    expect(toolNames).toContain("read_whatsapp_chat");
    expect(toolNames).toContain("propose_send_whatsapp_message");
    expect(toolNames).toContain("propose_send_telegram_message");
    expect(toolNames).toContain("propose_codex_session");
    expect(toolNames).toContain("approve_pending_action");
    expect(toolNames).toContain("search_conversations");
    expect(toolNames).toContain("save_memory");
    expect(toolNames).toContain("create_reminder");
    expect(toolNames).toContain("start_codex_session");
    expect(toolNames).toContain("propose_send_email");

    // Call search_conversations over MCP
    const searchRes = await client.callTool({
      name: "search_conversations",
      arguments: { query: "onboarding Tuesday" },
    });
    const searchText = (searchRes.content as Array<{ text: string }>)[0].text;
    expect(searchText).toContain("Sara");
    expect(searchText).toContain("Product Group");

    // Save a memory & create a goal over MCP
    await client.callTool({
      name: "save_memory",
      arguments: {
        title: "Onboarding launch date",
        content: "Scheduled for next Tuesday per Sara",
        category: "decision",
        pinned: true,
      },
    });
    await client.callTool({
      name: "create_goal",
      arguments: { title: "Ship new onboarding flow", priority: "high" },
    });

    // Read MCP resources
    const overview = await client.readResource({ uri: "toro://context/overview" });
    const overviewText = (overview.contents[0] as { text: string }).text;
    expect(overviewText).toContain("Onboarding launch date");
    expect(overviewText).toContain("Ship new onboarding flow");

    const recent = await client.readResource({ uri: "toro://conversations/recent" });
    expect((recent.contents[0] as { text: string }).text).toContain("Product Group");

    await client.close();
    await mcpServer.close();
  });
});
