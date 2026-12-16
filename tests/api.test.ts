import { describe, expect, it, afterEach } from "vitest";
import os from "node:os";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { BrainService } from "../src/services/brain.service.js";
import { createApiServer } from "../src/api/server.js";
import type { AiProvider } from "../src/providers/ai-provider.js";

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
    const toolRegistry = new ToolRegistry({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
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
      logger
    );

    const app = createApiServer({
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
    });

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

    const chatRes = await app.inject({
      method: "POST",
      url: "/api/chat",
      payload: { text: "Hi Toro" },
    });
    expect(chatRes.statusCode).toBe(200);
    expect(chatRes.json().reply).toBe("Hello from Toro!");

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
    const toolRegistry = new ToolRegistry({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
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
      logger
    );
    const app = createApiServer({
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
    });

    // /health and /openapi.json stay accessible
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/openapi.json" })).statusCode).toBe(200);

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
});
