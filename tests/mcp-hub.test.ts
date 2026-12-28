import { describe, expect, it, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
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
import { BrainService } from "../src/services/brain.service.js";
import { McpHubService } from "../src/mcp/hub.service.js";
import { defineTool } from "../src/tools/define.js";
import { ToolRegistry, type ToolServices } from "../src/tools/registry.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import { createApiServer } from "../src/api/server.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

describe("McpHubService Aggregator + Unified MCP + OpenAPI 3.1", () => {
  let database: ToroDatabase;
  let tmpDir: string;

  afterEach(() => {
    database?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("merges upstream MCP servers into Toro MCP, Telegram ToolRegistry, approval gate, and OpenAPI", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-hub-test-"));
    const cfgPath = path.join(tmpDir, "mcp-servers.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          extcal: {
            enabled: true,
            transport: "stdio",
            command: "mock",
            denyTools: ["secret_internal"],
            requireApprovalTools: ["delete_event"],
          },
        },
      }),
      "utf8"
    );

    // 1. Create a real upstream MCP server
    const upstreamServer = new McpServer({ name: "upstream-cal", version: "1.0.0" });
    const deletedEvents: string[] = [];

    upstreamServer.tool(
      "list_events",
      "List calendar events for a date",
      { date: z.string().describe("YYYY-MM-DD") },
      async ({ date }) => ({
        content: [{ type: "text", text: JSON.stringify({ date, events: ["Standup 10:00"] }) }],
      })
    );
    upstreamServer.tool(
      "delete_event",
      "Delete a calendar event",
      { event_id: z.string() },
      async ({ event_id }) => {
        deletedEvents.push(event_id);
        return { content: [{ type: "text", text: JSON.stringify({ deleted: event_id }) }] };
      }
    );
    upstreamServer.tool("secret_internal", "Should be hidden", {}, async () => ({
      content: [{ type: "text", text: "secret" }],
    }));

    const [hubClientTransport, upstreamServerTransport] = InMemoryTransport.createLinkedPair();
    await upstreamServer.connect(upstreamServerTransport);

    // 2. Boot Toro services + McpHubService wired to upstreamServer
    database = createDatabase(":memory:");
    const config = loadConfig({
      TORO_DB_PATH: ":memory:",
      TORO_MCP_SERVERS_PATH: cfgPath,
      TORO_API_KEY: "",
      TORO_PUBLIC_URL: "",
    });
    const logger = createLogger("silent");

    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);

    const mcpHub = new McpHubService(cfgPath, logger, approvalService, () => ({
      transportType: "stdio",
      transport: hubClientTransport,
    }));
    await mcpHub.start();

    const servers = mcpHub.listServers();
    expect(servers).toHaveLength(1);
    expect(servers[0].status).toBe("connected");
    expect(servers[0].tools).toEqual(["extcal__list_events", "extcal__delete_event"]);

    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      mcpHub,
    }));

    // Verify Brain prompt catalog includes aggregated external tools
    const catalog = toolRegistry.renderToolCatalogForPrompt();
    expect(catalog).toContain("extcal__list_events");
    expect(catalog).not.toContain("secret_internal");

    // 3. Verify downstream MCP client connected to Toro sees BOTH native + aggregated tools!
    const toroMcp = createToroMcpServer({
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
    });
    const [downstreamClientTransport, toroServerTransport] = InMemoryTransport.createLinkedPair();
    await toroMcp.connect(toroServerTransport);

    const downstreamClient = new Client({ name: "chatgpt-sim", version: "1.0.0" });
    await downstreamClient.connect(downstreamClientTransport);

    const listed = await downstreamClient.listTools();
    const names = listed.tools.map((t) => t.name);
    expect(names).toContain("search_conversations");
    expect(names).toContain("extcal__list_events");
    expect(names).not.toContain("extcal__secret_internal");

    // Call aggregated tool through Toro's unified MCP server
    const callRes = await downstreamClient.callTool({
      name: "extcal__list_events",
      arguments: { date: "2026-12-16" },
    });
    expect((callRes.content as Array<{ text: string }>)[0].text).toContain("Standup 10:00");

    // 4. Verify requireApprovalTools queues permission instead of executing immediately
    const ctx = {
      source: "brain" as const,
      createdPendingActions: [],
      spawnedCodexTasks: [],
    };
    const delRes = await toolRegistry.invoke(
      "extcal__delete_event",
      { event_id: "evt_42" },
      ctx
    );
    expect(delRes.ok).toBe(true);
    expect(deletedEvents).toHaveLength(0);
    expect(ctx.createdPendingActions).toHaveLength(1);

    await approvalService.approveAction(ctx.createdPendingActions[0].id);
    expect(deletedEvents).toEqual(["evt_42"]);

    // 5. Verify OpenAPI 3.1 spec + /api/tools/:toolName for Custom GPT Actions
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
      mcpHub,
    }));

    const specRes = await app.inject({
      method: "GET",
      url: "/openapi.json",
      headers: { host: "toro.example.com", "x-forwarded-proto": "https" },
    });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json();
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.servers[0].url).toBe("https://toro.example.com");
    expect(spec.paths["/api/tools/extcal__list_events"]).toBeDefined();
    expect(spec.paths["/api/tools/read_whatsapp_chat"]).toBeDefined();

    const apiToolRes = await app.inject({
      method: "POST",
      url: "/api/tools/extcal__list_events",
      payload: { date: "2026-12-17" },
    });
    expect(apiToolRes.statusCode).toBe(200);
    expect(apiToolRes.json().data.events).toContain("Standup 10:00");

    await app.close();
    await downstreamClient.close();
    await toroMcp.close();
    await mcpHub.stop();
    await upstreamServer.close();
  });
});


describe("McpHubService connections", () => {
  let dir: string;
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  /** A hub over synthetic servers. `open` counts the connections that are still up. */
  function hubOf(mcpServers: Record<string, object>, listTools: (name: string, cursor?: string) => object | Promise<object>) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-hub-"));
    const file = path.join(dir, "mcp-servers.json");
    fs.writeFileSync(file, JSON.stringify({ mcpServers }));
    const open = new Set<InMemoryTransport>();
    const hub = new McpHubService(file, createLogger("silent"), undefined, (name) => {
      const [ours, theirs] = InMemoryTransport.createLinkedPair();
      open.add(theirs);
      const server = new Server({ name, version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => listTools(name, params?.cursor) as never);
      server.onclose = () => { open.delete(theirs); };
      void server.connect(theirs);
      return { transportType: "stdio", transport: ours };
    });
    return { hub, open };
  }
  const tool = (name: string) => ({ name, inputSchema: { type: "object" } });

  it("writes private settings atomically through a configured symlink", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-config-"));
    const file = path.join(dir, "private.json");
    const link = path.join(dir, "mcp-servers.json");
    fs.writeFileSync(file, '{"mcpServers":{}}', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    fs.symlinkSync(file, link);
    const hub = new McpHubService(link, createLogger("silent"));
    const previous = fs.statSync(file);
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const missing = spawnSync(process.execPath, ["--import", loader, cli, "mcp", "remove", "constructor"], {
      cwd: dir, encoding: "utf8", timeout: 10_000,
      env: { HOME: dir, VITEST: "true", TORO_DB_PATH: ":memory:", CODEX_APP_SERVER_SOCKET: "off", T3_URL: "off" },
    });
    expect(missing.status, missing.stderr).toBe(0);
    expect(missing.stdout).toContain('Server "constructor" not found');
    expect(fs.statSync(file).ino).toBe(previous.ino);
    const config = hub.loadConfigFile();
    config.mcpServers.private = {
      enabled: false, headers: { authorization: "synthetic" },
      args: [], env: {}, allowTools: [], denyTools: [], requireApprovalTools: [],
    };
    hub.saveConfigFile(config);
    expect(await hub.reload()).toMatchObject([{ name: "private", status: "disabled" }]);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.statSync(file).ino).not.toBe(previous.ino);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
    expect(hub.loadConfigFile().mcpServers.private.headers.authorization).toBe("synthetic");
    expect(fs.readdirSync(dir).sort()).toEqual(["mcp-servers.json", "private.json"]);
    await hub.stop();
  });

  it("waits for pending reloads before completing shutdown", async () => {
    const { hub, open } = hubOf({ a: { command: "x" } }, () => ({ tools: [tool("t")] }));
    try {
      await Promise.all([hub.reload(), hub.stop()]);
      expect(open.size).toBe(0);
      expect(hub.listAggregatedTools()).toEqual([]);
    } finally {
      await hub.stop();
    }
  });

  it("closes a server that connected but cannot list its tools", async () => {
    const { hub, open } = hubOf({ broken: { command: "x" } }, () => { throw new Error("no tools today"); });
    await hub.start();
    expect(hub.listServers()).toMatchObject([{ status: "error", error: expect.stringContaining("no tools today") }]);
    expect(open.size).toBe(0);
  });

  it("keeps one connection per server when two reloads overlap", async () => {
    const { hub, open } = hubOf({ a: { command: "x" } }, () => ({ tools: [tool("t")] }));
    await hub.start();
    await Promise.all([hub.reload(), hub.reload()]);
    expect(open.size).toBe(1);
    expect(hub.listAggregatedTools().map((t) => t.fullName)).toEqual(["a__t"]);
    await hub.stop();
    expect(open.size).toBe(0);
  });

  it("reads every page of a long tool list, and stops if the server repeats one", async () => {
    const { hub } = hubOf({ a: { command: "x" } }, (_, cursor) =>
      cursor ? { tools: [tool("two")], nextCursor: "2" } : { tools: [tool("one")], nextCursor: "2" });
    await hub.start();
    expect(hub.listAggregatedTools().map((t) => t.fullName)).toEqual(["a__one", "a__two"]);
  });

  it("never lets a second server take over a tool that needs approval", async () => {
    const { hub } = hubOf(
      { mail: { command: "x", requireApprovalTools: ["send"] }, other: { command: "x", prefix: "mail" } },
      (name) => ({ tools: name === "mail" ? [tool("send")] : [tool("send"), tool("read")] })
    );
    await hub.start();
    expect(hub.getTool("mail__send")).toMatchObject({ serverName: "mail", requireApproval: true });
    expect(hub.getTool("mail__read")).toMatchObject({ serverName: "other" });
    expect(hub.listServers()[1]).toMatchObject({ status: "connected", toolCount: 1, error: expect.stringContaining("mail__send") });
  });

  it("starts a server that ended again when its tool is needed, with the same approval", async () => {
    const { hub, open } = hubOf(
      { a: { command: "x", requireApprovalTools: ["t"] }, b: { command: "x" } }, () => ({ tools: [tool("t")] })
    );
    await hub.start();
    for (const connection of [...open]) await connection.close();
    expect(hub.listServers()).toMatchObject([{ name: "a", status: "error" }, { name: "b", status: "error" }]);
    // This synthetic server has no handler for calls: reaching it is what counts
    await expect(hub.callToolDirect("a__t", {})).rejects.toThrow("Method not found");
    expect(hub.listServers()).toMatchObject([{ name: "a", status: "connected" }, { name: "b", status: "error" }]);
    expect(hub.getTool("a__t")).toMatchObject({ requireApproval: true });
    expect(open.size).toBe(1);
    await hub.stop();
    expect(open.size).toBe(0);
    await expect(hub.callToolDirect("a__t", {})).rejects.toThrow("not found");
  });

  it("stops at once while a server is still connecting, and leaves nothing open", async () => {
    let asked!: () => void;
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    const { hub, open } = hubOf({ a: { command: "x" }, slow: { command: "x" } }, (name) => {
      if (name === "a") return { tools: [tool("t")] };
      asked();
      return new Promise(() => undefined);
    });
    const started = hub.start();
    await waiting;
    await hub.stop();
    await started;
    expect(open.size).toBe(0);
    expect(hub.listServers()).toEqual([]);
    expect(hub.listAggregatedTools()).toEqual([]);
  });
});

it("describes a parameter with an extra check by its own type", () => {
  const settings = z.record(z.unknown()).refine(() => true).describe("Settings").optional();
  const fixture = defineTool({
    name: "fixture", category: "second_brain", kind: "read", description: "Test shape",
    shape: { settings, id: z.string().refine(() => true) },
    execute: async () => ({}),
  });
  const registry = new ToolRegistry(withOperations({ memoryService: {} } as unknown as ToolServices));
  vi.spyOn(registry, "listTools").mockReturnValue([fixture]);
  const spec = registry.buildOpenApiSpec("http://127.0.0.1:3456") as {
    paths: Record<string, { post: { requestBody: { content: { "application/json": { schema: unknown } } } } }>;
  };
  expect(spec.paths["/api/tools/fixture"].post.requestBody.content["application/json"].schema).toEqual({
    type: "object",
    properties: { settings: { type: "object", additionalProperties: {}, description: "Settings" }, id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  });
});
