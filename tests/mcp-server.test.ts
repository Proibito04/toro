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
import { ChatContextService } from "../src/services/chat-context.service.js";
import { ImportanceRulesStore } from "../src/services/importance-rules.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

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
    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
    }));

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
    // Decisions on the approval queue are Edoardo's: listing it is fine, deciding is not
    expect(toolNames).toContain("list_pending_actions");
    expect(toolNames).not.toContain("approve_pending_action");
    expect(toolNames).not.toContain("reject_pending_action");
    expect(toolNames).toContain("search_conversations");
    expect(toolNames).toContain("save_memory");
    expect(toolNames).toContain("create_reminder");
    expect(toolNames).toContain("start_codex_session");
    expect(toolNames).toContain("propose_send_email");
    expect(toolNames).toContain("get_chat_context");
    expect(toolNames).toContain("update_chat_context");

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

  it("reads and updates single-chat context via MCP tools and resource template", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");

    let aiCalls = 0;
    const aiProvider: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: async (p: StructuredCompletionParams) => {
        aiCalls++;
        return {
          chats: [
            {
              chat: "C1",
              context: p.userPrompt.includes("focus on launch")
                ? `AI summary #${aiCalls} (launch)`
                : `AI summary #${aiCalls}`,
              alerts: [],
              reminders: [],
            },
          ],
        } as never;
      },
    };

    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);
    const rules = new ImportanceRulesStore(database);
    const chatContextService = new ChatContextService(
      config,
      database,
      conversationService,
      aiProvider,
      approvalService,
      rules,
      logger
    );
    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      chatContextService,
      importanceRules: rules,
    }));

    const conv = conversationService.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100888",
      chatType: "group",
      title: "Launch Squad",
    });
    conversationService.appendMessage({
      conversationId: conv.id,
      role: "member",
      senderName: "Elena",
      content: "We ship v2 next Monday.",
      sentAt: "2026-12-16T10:00:00.000Z",
    });

    const mcpServer = createToroMcpServer({
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
      chatContextService,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);

    const client = new Client({ name: "toro-context-client", version: "1.0.0" });
    await client.connect(clientTransport);

    // 1) get_chat_context auto-updates context from new messages by default
    const getRes = await client.callTool({
      name: "get_chat_context",
      arguments: { external_chat_id: "-100888", platform: "telegram" },
    });
    const getData = JSON.parse((getRes.content as Array<{ text: string }>)[0].text);
    expect(getData).toMatchObject({
      status: "found",
      conversationId: conv.id,
      externalId: "-100888",
      platform: "Telegram",
      context: "AI summary #1",
      newMessages: 0,
    });
    expect(aiCalls).toBe(1);

    // 2) update_chat_context with direct text (replace + append)
    const replaceRes = await client.callTool({
      name: "update_chat_context",
      arguments: {
        chat_query: "Launch Squad",
        context: "v2 launch confirmed for Monday.",
      },
    });
    const replaceData = JSON.parse((replaceRes.content as Array<{ text: string }>)[0].text);
    expect(replaceData).toMatchObject({
      status: "updated",
      updateMode: "replace",
      context: "v2 launch confirmed for Monday.",
    });

    const appendRes = await client.callTool({
      name: "update_chat_context",
      arguments: {
        conversation_id: conv.id,
        context: "Elena owns release notes.",
        mode: "append",
      },
    });
    const appendData = JSON.parse((appendRes.content as Array<{ text: string }>)[0].text);
    expect(appendData).toMatchObject({
      status: "updated",
      updateMode: "append",
      context: "v2 launch confirmed for Monday.\nElena owns release notes.",
    });

    // 3) update_chat_context with AI force-refresh + instructions
    const refreshRes = await client.callTool({
      name: "update_chat_context",
      arguments: {
        conversation_id: conv.id,
        force: true,
        instructions: "focus on launch",
      },
    });
    const refreshData = JSON.parse((refreshRes.content as Array<{ text: string }>)[0].text);
    expect(refreshData).toMatchObject({
      status: "updated",
      updateMode: "ai_refresh",
      context: "AI summary #2 (launch)",
    });
    expect(aiCalls).toBe(2);

    // 4) Dynamic MCP resource toro://conversations/{id}/context reflects updated context
    conversationService.appendMessage({
      conversationId: conv.id,
      role: "member",
      senderName: "Elena",
      content: "Also added rollback plan.",
      sentAt: "2026-12-16T11:00:00.000Z",
    });
    const resRead = await client.readResource({
      uri: `toro://conversations/${conv.id}/context`,
    });
    const resourceJson = JSON.parse((resRead.contents[0] as { text: string }).text);
    expect(resourceJson).toMatchObject({
      conversationId: conv.id,
      externalId: "-100888",
      context: "AI summary #3",
      newMessages: 0,
    });
    expect(aiCalls).toBe(3);

    // Untracked or excluded conversations must not crowd out the resource list.
    const ignored = conversationService.getOrCreateConversation({ source: "whatsapp", externalId: "ignored", title: "Hidden" });
    conversationService.excludeChat(ignored.id);
    database.sqlite.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 100)
      INSERT INTO conversations (id, source, external_id, title, created_at, updated_at)
      SELECT 'other'||i, 'api', i, 'New API chat', '2099', '2099' FROM n
    `);
    const { resources } = await client.listResources();
    expect(resources.filter(r => r.uri.endsWith("/context")).map(r => r.uri))
      .toEqual([`toro://conversations/${conv.id}/context`]);

    await client.close();
    await mcpServer.close();
  });

  it("lets only the brain approve or reject Edoardo's proposals", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");
    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);
    const toolRegistry = new ToolRegistry(withOperations({ conversationService, memoryService, emailService, codexService, approvalService }));
    const sent: unknown[] = [];
    approvalService.registerHandler("send_telegram_message", async (payload) => {
      sent.push(payload);
      return { ok: true };
    });
    const propose = (requestedBy: "mcp" | "brain") =>
      approvalService.createPendingAction({
        actionType: "send_telegram_message",
        payload: { externalChatId: "-100777", text: "Arrivo alle 8" },
        previewText: "Arrivo alle 8",
        requestedBy,
      });
    const ctx = (source: "mcp" | "api" | "brain") => ({ source, createdPendingActions: [], spawnedCodexTasks: [] });

    const own = propose("mcp");
    for (const source of ["mcp", "api"] as const) {
      for (const name of ["approve_pending_action", "reject_pending_action"]) {
        const outcome = await toolRegistry.invoke(name, { action_id: own.id }, ctx(source));
        expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining("reserved for Edoardo") });
      }
    }
    expect(approvalService.getAction(own.id)?.status).toBe("pending");
    expect(sent).toHaveLength(0);
    const spec = toolRegistry.buildOpenApiSpec("http://127.0.0.1:3456") as { paths: Record<string, unknown> };
    expect(spec.paths).not.toHaveProperty("/api/tools/approve_pending_action");
    expect(spec.paths).toHaveProperty("/api/tools/list_pending_actions");

    // Edoardo saying yes in the bot chat still works
    const approved = await toolRegistry.invoke("approve_pending_action", { action_id: own.id }, ctx("brain"));
    expect(approved).toMatchObject({ ok: true, data: { executed: true } });
    expect(sent).toHaveLength(1);
  });
});
