import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { BrainService } from "../src/services/brain.service.js";
import { ChatContextService } from "../src/services/chat-context.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { ImportanceRulesStore } from "../src/services/importance-rules.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

describe("A failed chat context refresh", () => {
  let database: ToroDatabase;
  afterEach(() => database.close());

  function setup() {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
    const logger = createLogger("silent");
    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);
    const aiProvider: AiProvider = {
      name: "test",
      healthCheck: async () => ({ ok: false, details: "offline" }),
      completeStructured: vi.fn().mockRejectedValue(new Error("private provider details")),
    };
    const chatContextService = new ChatContextService(
      config, database, conversationService, aiProvider, approvalService, new ImportanceRulesStore(database), logger
    );
    const services = { conversationService, memoryService, approvalService, emailService, codexService, chatContextService };
    const toolRegistry = new ToolRegistry(withOperations(services));
    const { id } = conversationService.getOrCreateConversation({
      source: "telegram_user", externalId: "555", title: "Test", chatType: "dm",
    });
    conversationService.setConversationContext(id, { context: "Old summary" });
    conversationService.appendMessage({ conversationId: id, role: "member", content: "News" });
    return { ...services, id, config, logger, aiProvider, toolRegistry };
  }

  it.each(["update_chat_context", "get_chat_context"])("returns a tool error to the brain for %s", async (name) => {
    const t = setup();
    const result = await t.toolRegistry.invoke(name, { conversation_id: t.id }, {
      source: "brain", createdPendingActions: [], spawnedCodexTasks: [],
    });
    expect(result).toEqual({ ok: false, error: "Chat context refresh failed." });
    expect(t.chatContextService.getContext(t.id)).toMatchObject({
      context: "Old summary", newMessages: 1, coversUntil: null,
    });
  });

  it("reports an omitted chat even on a forced refresh with no new messages", async () => {
    const t = setup();
    await t.chatContextService.updateChatContext(t.id, { context: "Manual" });
    vi.mocked(t.aiProvider.completeStructured).mockResolvedValueOnce({ chats: [] });
    await expect(t.chatContextService.refreshChat(t.id)).resolves.toMatchObject({ context: "Manual" });
    expect(t.aiProvider.completeStructured).not.toHaveBeenCalled();
    await expect(t.chatContextService.refreshChat(t.id, { force: true })).rejects.toThrow(/context refresh failed/i);
  });

  it("keeps a manual edit that supersedes a successful AI response", async () => {
    const t = setup();
    vi.mocked(t.aiProvider.completeStructured).mockImplementationOnce(async () => {
      await t.chatContextService.updateChatContext(t.id, { context: "Edited" });
      return { chats: [{ chat: "C1", context: "Outdated", alerts: [], reminders: [] }] };
    });
    await expect(t.chatContextService.refreshChat(t.id)).resolves.toMatchObject({ context: "Edited" });
  });

  it("fails REST reads and writes that request AI while keeping cached reads available", async ({ onTestFinished }) => {
    const t = setup();
    const brainService = new BrainService(t.config, t.aiProvider, t.toolRegistry, t.conversationService,
      t.memoryService, t.emailService, t.codexService, t.approvalService, t.logger);
    const app = createApiServer(withOperations({ ...t, brainService }));
    onTestFinished(() => app.close());
    for (const url of [`/api/conversations/${t.id}/context`, "/api/telegram/dialogs/555/context"]) {
      for (const method of ["GET", "POST", "PATCH"] as const) {
        const res = await app.inject({ method, url });
        expect.soft(res.statusCode, `${method} ${url}`).toBe(502);
        expect.soft(res.json()).toEqual({ error: "Chat context refresh failed." });
      }
      const cached = await app.inject({ method: "GET", url: `${url}?refresh=false` });
      expect(cached.statusCode).toBe(200);
      expect(cached.json()).toMatchObject({ context: "Old summary", newMessages: 1 });
    }
    expect(t.aiProvider.completeStructured).toHaveBeenCalledTimes(6);
    const tool = await app.inject({
      method: "POST", url: "/api/tools/update_chat_context", payload: { conversation_id: t.id },
    });
    expect(tool.statusCode).toBe(400);
    expect(tool.json()).toEqual({ error: "Chat context refresh failed." });
  });

  it("fails MCP tools and resource reads instead of serving the old summary", async ({ onTestFinished }) => {
    const t = setup();
    const server = createToroMcpServer(t);
    const client = new Client({ name: "test", version: "1" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    onTestFinished(async () => { await client.close(); await server.close(); });
    for (const name of ["update_chat_context", "get_chat_context"]) {
      const result = await client.callTool({ name, arguments: { conversation_id: t.id } });
      expect.soft(result).toMatchObject({
        isError: true, content: [{ type: "text", text: "Chat context refresh failed." }],
      });
    }
    await expect(client.readResource({ uri: `toro://conversations/${t.id}/context` }))
      .rejects.toThrow(/context refresh failed/i);
  });
});
