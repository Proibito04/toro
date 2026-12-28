import type { FastifyInstance, FastifyReply } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createToroMcpServer } from "../mcp/server.js";
import { EMAIL_BODY_LIMIT } from "../services/email-attachments.js";
import type { ToolExecutionContext } from "../tools/registry.js";
import { resolvePublicOrigin } from "./oauth.routes.js";
import type { ApiServerDeps } from "./server.js";

export function registerToolRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  // ---- OAuth Client Management ----
  app.get("/api/oauth/clients", async () => deps.oauthService?.listClients() ?? []);

  app.delete<{ Params: { clientId: string } }>("/api/oauth/clients/:clientId", async (req) => ({
    revoked: deps.oauthService?.revokeClient(req.params.clientId) ?? false,
  }));

  // ---- MCP Hub Management ----
  app.get("/api/mcp/servers", async () => deps.mcpHub?.listServers() ?? []);

  app.post("/api/mcp/reload", async () => {
    if (!deps.mcpHub) return [];
    return deps.mcpHub.reload();
  });

  // ---- Unified Tool Invocation & OpenAPI 3.1 Spec (for ChatGPT Custom GPT Actions) ----
  app.get("/openapi.json", async (req) => {
    const baseUrl = resolvePublicOrigin(req, deps.config);
    return deps.toolRegistry.buildOpenApiSpec(baseUrl);
  });

  const invokeTool = async (name: string, body: unknown, reply: FastifyReply) => {
    const ctx: ToolExecutionContext = {
      source: "api",
      createdPendingActions: [],
      spawnedCodexTasks: [],
    };
    const outcome = await deps.toolRegistry.invoke(name, body ?? {}, ctx);
    if (!outcome.ok) {
      return reply.code(400).send({ error: outcome.error });
    }
    return { ok: true, data: outcome.data, pendingActions: ctx.createdPendingActions };
  };
  app.post("/api/tools/propose_send_email", { bodyLimit: EMAIL_BODY_LIMIT }, (req, reply) =>
    invokeTool("propose_send_email", req.body, reply)
  );
  app.post<{ Params: { toolName: string } }>("/api/tools/:toolName", (req, reply) =>
    invokeTool(req.params.toolName, req.body, reply)
  );

  // ---- Streamable HTTP MCP Endpoint (/mcp) — ChatGPT MCP Connectors & Codex/IDE ----
  app.post("/mcp", { bodyLimit: EMAIL_BODY_LIMIT }, async (req, reply) => {
    const mcpServer = createToroMcpServer({
      toolRegistry: deps.toolRegistry,
      conversationService: deps.conversationService,
      memoryService: deps.memoryService,
      emailService: deps.emailService,
      codexService: deps.codexService,
      chatContextService: deps.chatContextService,
      noteService: deps.noteService,
      messageHumanizer: deps.messageHumanizer,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    reply.hijack();
    reply.raw.setHeader("Access-Control-Allow-Origin", "*");
    reply.raw.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } finally {
      await transport.close().catch(() => undefined);
      await mcpServer.close().catch(() => undefined);
    }
  });

  app.get("/mcp", async (_req, reply) => {
    return reply.code(405).send({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Stateless MCP endpoint: use POST /mcp." },
      id: null,
    });
  });

  app.delete("/mcp", async (_req, reply) => {
    return reply.code(200).send({ ok: true });
  });
}
