import { describe, expect, it, afterEach, vi } from "vitest";
import os from "node:os";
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
import type { TelegramUserService } from "../src/services/telegram-user.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { BrainService } from "../src/services/brain.service.js";
import { createApiServer } from "../src/api/server.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

describe("Local Fastify REST API", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("handles health, projects, links, memories, reminders, goals, and chat endpoints", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
    const logger = createLogger("silent");

    const aiProvider: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "mock ok" }),
      completeStructured: async () => ({
        action: "respond",
        thought: "simple reply",
        tool_calls: [],
        reply: "Hello from Toro!",
      }) as never,
    };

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
    const brainService = new BrainService(
      config,
      aiProvider,
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      logger
    );

    const app = createApiServer(withOperations({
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
    }));

    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().ok).toBe(true);

    const projRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { slug: "demo", rootPath: os.tmpdir(), description: "Demo project" },
    });
    expect(projRes.statusCode).toBe(200);
    expect(projRes.json().slug).toBe("demo");

    const linkRes = await app.inject({
      method: "POST",
      url: "/api/projects/demo/links",
      payload: { externalChatId: "-100111", autoTriage: true },
    });
    expect(linkRes.statusCode).toBe(200);

    const memRes = await app.inject({
      method: "POST",
      url: "/api/memories",
      payload: { title: "Server IP", content: "10.0.0.5", category: "fact", projectSlug: "demo" },
    });
    expect(memRes.statusCode).toBe(200);

    const searchMem = await app.inject({ method: "GET", url: "/api/memories/search?q=Server" });
    expect(searchMem.statusCode).toBe(200);
    expect(searchMem.json()).toHaveLength(1);

    // A typo in a project filter must never read or write across projects.
    for (const resource of ["memories", "memories/search", "goals", "reminders"]) {
      const read = await app.inject({ method: "GET", url: `/api/${resource}?projectSlug=missing&q=Server` });
      expect(read.statusCode).toBe(400);
      expect(read.json().error).toMatch(/Unknown project/);
    }
    for (const resource of ["memories", "goals"]) {
      const write = await app.inject({ method: "POST", url: `/api/${resource}`,
        payload: { title: "Test", content: "Test", projectSlug: "missing" } });
      expect(write.statusCode).toBe(400);
    }
    expect(memoryService.listMemories()).toHaveLength(1);
    expect(memoryService.listGoals()).toHaveLength(0);

    const chatRes = await app.inject({
      method: "POST",
      url: "/api/chat",
      payload: { text: "Hi Toro" },
    });
    expect(chatRes.statusCode).toBe(200);
    expect(chatRes.json().reply).toBe("Hello from Toro!");

    const task = await app.inject({
      method: "POST", url: "/api/reminders",
      payload: { title: "Check", projectSlug: "demo", categories: ["#Casa", "casa", "Città"] },
    });
    expect(task.json().categories).toEqual(["Demo", "Casa", "Città"]);
    const selected = await app.inject({ method: "GET", url: "/api/reminders?category=CITT%C3%80" });
    expect(selected.json().map((r: { id: string }) => r.id)).toEqual([task.json().id]);
    const edit = await app.inject({ method: "PATCH", url: "/api/reminders/" + task.json().id, payload: { categories: [] } });
    expect(edit.json()).toMatchObject({ categories: [], projectId: null });
    expect((await app.inject({ method: "GET", url: "/api/reminder-categories" })).json()).toEqual([{ name: null, open: 1 }]);
    expect((await app.inject({ method: "POST", url: "/api/reminders", payload: { title: "Bad", categories: "Home" } })).statusCode).toBe(400);

    const chat = conversationService.getOrCreateConversation({ source: "whatsapp", externalId: "555@s.whatsapp.net" });
    const { message } = conversationService.appendMessage({ conversationId: chat.id, role: "member", senderName: "Anna", content: "Call me" });
    const fromMessage = { title: "Phone Anna", sourceMessageId: message.id };
    const madeUpContact = await app.inject({
      method: "POST", url: "/api/reminders", payload: { ...fromMessage, contactId: "fake" },
    });
    expect(madeUpContact.statusCode).toBe(400);
    const fromChat = await app.inject({ method: "POST", url: "/api/reminders", payload: fromMessage });
    expect(fromChat.json()).toMatchObject({
      sourceMessageId: message.id, sourceConversationId: chat.id, sourceLabel: "WhatsApp · Anna", contactId: null,
    });
    const missing = await app.inject({
      method: "POST", url: "/api/reminders", payload: { title: "Call", sourceMessageId: "missing" },
    });
    expect(missing.statusCode).toBe(400);

    // Smoke test Streamable HTTP /mcp initialize handshake
    const mcpRes = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" },
        },
      },
    });
    expect(mcpRes.statusCode).toBe(200);
    expect(mcpRes.body).toContain("toro-second-brain");

    // Both the REST fallback (without the AI context service) and the tool
    // must find recent summaries behind unrelated, newer conversation rows.
    conversationService.setConversationContext(chat.id, { context: "Important call" });
    database.sqlite.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 5000)
      INSERT INTO conversations (id, source, external_id, title, created_at, updated_at)
      SELECT 'other'||i, 'whatsapp', i, 'New chat', '2099', '2099' FROM n
    `);
    const contexts = await app.inject({ method: "GET", url: "/api/conversations/contexts?limit=1" });
    expect(contexts.json()).toMatchObject([{ conversationId: chat.id, context: "Important call" }]);
    const tool = await toolRegistry.invoke("list_chat_contexts", { limit: 1 }, {
      source: "api", createdPendingActions: [], spawnedCodexTasks: [],
    });
    expect(tool).toMatchObject({ ok: true, data: [{ conversation_id: chat.id, context: "Important call" }] });

    await app.close();
  });

  it("enforces TORO_API_KEY via Bearer, X-API-Key, or ?api_key when configured", async () => {
    database = createDatabase(":memory:");
    const secret = "test_secret_api_key_123";
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: secret });
    const logger = createLogger("silent");
    const aiProvider: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: async () => ({
        action: "respond",
        thought: "",
        tool_calls: [],
        reply: "ok",
      }) as never,
    };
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
    const brainService = new BrainService(
      config,
      aiProvider,
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      logger
    );
    const app = createApiServer(withOperations({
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
    }));

    // /health and /openapi.json stay accessible
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/openapi.json" })).statusCode).toBe(200);

    // Health polls share one subprocess. Only an authenticated owner should
    // see provider failures, which can include local paths or command output.
    let finish!: (value: { ok: boolean; details: string }) => void;
    const pending = new Promise<{ ok: boolean; details: string }>(resolve => { finish = resolve; });
    const probe = vi.spyOn(aiProvider, "healthCheck").mockReturnValueOnce(pending);
    const first = app.inject({ method: "GET", url: "/health" }).then(res => res.json());
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    const second = app.inject({ method: "GET", url: "/health", headers: { "x-api-key": secret } }).then(res => res.json());
    await new Promise(resolve => setImmediate(resolve));
    finish({ ok: false, details: "Private provider diagnostics" });
    expect((await first).aiProvider.details).not.toContain("Private");
    expect((await second).aiProvider.details).toBe("Private provider diagnostics");
    expect(probe).toHaveBeenCalledOnce();
    probe.mockResolvedValueOnce({ ok: true, details: "https://private.example.test/endpoint" });
    const healthy = await app.inject({ method: "GET", url: "/health" });
    expect(healthy.headers["cache-control"]).toBe("no-store");
    expect(healthy.json().aiProvider).toMatchObject({ ok: true, details: "Provider available" });
    expect(probe).toHaveBeenCalledTimes(2);
    probe.mockRejectedValueOnce(new Error("Private provider exception"));
    const down = await app.inject({ method: "GET", url: "/health" });
    expect(down.statusCode).toBe(200);
    expect(down.json().aiProvider).toMatchObject({ ok: false, details: "Provider unavailable" });
    probe.mockRestore();

    // Without key -> 401
    expect((await app.inject({ method: "GET", url: "/api/projects" })).statusCode).toBe(401);

    // Wrong key -> 401
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/projects",
          headers: { authorization: "Bearer wrong" },
        })
      ).statusCode
    ).toBe(401);

    // Bearer -> 200
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/projects",
          headers: { authorization: `Bearer ${secret}` },
        })
      ).statusCode
    ).toBe(200);

    // X-API-Key -> 200
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/projects",
          headers: { "x-api-key": secret },
        })
      ).statusCode
    ).toBe(200);

    // Query param -> 200
    expect(
      (await app.inject({ method: "GET", url: `/api/projects?api_key=${secret}` })).statusCode
    ).toBe(200);

    await app.close();
  });

  it("reads and updates single-chat context via conversation and Telegram endpoints", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
    const logger = createLogger("silent");

    let aiCalls = 0;
    const aiProvider: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "mock ok" }),
      completeStructured: async (p: StructuredCompletionParams) => {
        aiCalls++;
        if (p.schemaName === "chat_context_update") {
          const suffix = p.userPrompt.includes("focus on deadlines") ? " [deadlines]" : "";
          return {
            chats: [
              {
                chat: "C1",
                context: `Updated context #${aiCalls}${suffix}`,
                alerts: [],
                reminders: [],
              },
            ],
          } as never;
        }
        return { action: "respond", thought: "", tool_calls: [], reply: "ok" } as never;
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

    let syncedExternalIds: string[] = [];
    const fakeTelegramUser = {
      isConnected: () => true,
      syncChatHistory: async (externalId: string) => {
        syncedExternalIds.push(externalId);
        const conv = conversationService.getOrCreateConversation({
          source: "telegram_user",
          externalId,
          chatType: "dm",
          title: "Marco",
        });
        conversationService.appendMessage({
          conversationId: conv.id,
          externalMsgId: "tg-1",
          role: "member",
          senderName: "Marco",
          content: "Deadline is Friday at 15:00",
          sentAt: "2026-12-16T10:00:00.000Z",
        });
        return { conversationId: conv.id, title: conv.title, syncedCount: 1 };
      },
      listDialogs: async () => [],
    } as unknown as TelegramUserService;
    chatContextService.setTelegramUserService(fakeTelegramUser);

    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      telegramUserService: fakeTelegramUser,
      chatContextService,
      importanceRules: rules,
    }));
    const brainService = new BrainService(
      config,
      aiProvider,
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      logger
    );
    const app = createApiServer(withOperations({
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
      telegramUserService: fakeTelegramUser,
      chatContextService,
    }));

    // 1) Read Telegram chat context directly by Telegram externalId (syncs + AI-updates automatically)
    const tgCtxRes = await app.inject({
      method: "GET",
      url: "/api/telegram/dialogs/555123/context",
    });
    expect(tgCtxRes.statusCode).toBe(200);
    const tgCtx = tgCtxRes.json();
    expect(tgCtx).toMatchObject({
      externalId: "555123",
      title: "Marco",
      platform: "Telegram",
      context: "Updated context #1",
      newMessages: 0,
    });
    expect(syncedExternalIds).toContain("555123");
    const convId = tgCtx.conversationId as string;

    // 2) Cached read with refresh=false triggers no additional AI call
    const cachedRes = await app.inject({
      method: "GET",
      url: `/api/conversations/${convId}/context?refresh=false`,
    });
    expect(cachedRes.statusCode).toBe(200);
    expect(cachedRes.json().context).toBe("Updated context #1");
    expect(aiCalls).toBe(1);

    // 3) Manual update (replace & append) via PATCH /api/conversations/:id/context
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/conversations/${convId}/context`,
      payload: { context: "Manual base context" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().context).toBe("Manual base context");

    const appendRes = await app.inject({
      method: "PATCH",
      url: `/api/telegram/dialogs/555123/context`,
      payload: { context: "Extra note", mode: "append" },
    });
    expect(appendRes.statusCode).toBe(200);
    expect(appendRes.json().context).toBe("Manual base context\nExtra note");

    // 4) Force AI refresh with instructions via POST /api/conversations/:id/context
    const forceRes = await app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/context`,
      payload: { force: true, instructions: "focus on deadlines" },
    });
    expect(forceRes.statusCode).toBe(200);
    expect(forceRes.json().context).toBe("Updated context #2 [deadlines]");
    expect(aiCalls).toBe(2);

    // 5) List contexts endpoint
    const listRes = await app.inject({
      method: "GET",
      url: "/api/conversations/contexts?source=telegram_user",
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json()).toHaveLength(1);
    expect(listRes.json()[0].conversationId).toBe(convId);

    // 6) Unknown conversation -> 404
    const notFound = await app.inject({
      method: "GET",
      url: "/api/conversations/conv_missing/context",
    });
    expect(notFound.statusCode).toBe(404);

    // 7) Blacklisted chat refuses context update
    conversationService.excludeChat(convId);
    const excludedUpdate = await app.inject({
      method: "POST",
      url: `/api/conversations/${convId}/context`,
      payload: { context: "should fail" },
    });
    expect(excludedUpdate.statusCode).toBe(400);

    await app.close();
  });
});
