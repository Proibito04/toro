import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { EmailService } from "../services/email.service.js";
import type { MemoryService } from "../services/memory.service.js";
import type { ToolExecutionContext, ToolRegistry } from "../tools/registry.js";
import { jsonSchemaToZodShape } from "./json-schema-to-zod.js";

export interface McpServerDeps {
  toolRegistry: ToolRegistry;
  conversationService: ConversationService;
  memoryService: MemoryService;
  emailService: EmailService;
  codexService: CodexService;
}

export function createToroMcpServer(deps: McpServerDeps): McpServer {
  const server = new McpServer({
    name: "toro-second-brain",
    version: "0.1.0",
  });

  // Register every native Toro tool from the Unified ToolRegistry
  for (const tool of deps.toolRegistry.listTools()) {
    server.tool(tool.name, tool.description, tool.shape, async (args) => {
      const ctx: ToolExecutionContext = {
        source: "mcp",
        createdPendingActions: [],
        spawnedCodexTasks: [],
      };
      const outcome = await deps.toolRegistry.invoke(tool.name, args, ctx);
      if (!outcome.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: outcome.error }],
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(outcome.data, null, 2) }],
      };
    });
  }

  // Register every aggregated external MCP tool from McpHubService
  for (const ext of deps.toolRegistry.listExternalTools()) {
    const shape = jsonSchemaToZodShape(ext.inputSchema);
    server.tool(ext.fullName, ext.description, shape, async (args) => {
      const ctx: ToolExecutionContext = {
        source: "mcp",
        createdPendingActions: [],
        spawnedCodexTasks: [],
      };
      const outcome = await deps.toolRegistry.invoke(ext.fullName, args, ctx);
      if (!outcome.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: outcome.error }],
        };
      }
      const text =
        typeof outcome.data === "string" ? outcome.data : JSON.stringify(outcome.data, null, 2);
      return {
        content: [{ type: "text", text }],
      };
    });
  }

  // Register live Second-Brain MCP Resources
  server.resource("context-overview", "toro://context/overview", async (uri) => {
    const digest = deps.memoryService.buildContextDigest();
    const projects = deps.codexService.listProjects();
    const accounts = deps.emailService.listAccounts();
    const links = deps.conversationService.listProjectLinks();

    const text = [
      "# Toro Second-Brain Overview",
      "",
      digest,
      "",
      "## Registered Projects",
      projects.length > 0
        ? projects.map((p) => `- ${p.slug}: ${p.rootPath} (${p.description || "no description"})`).join("\n")
        : "(none)",
      "",
      "## Chat <-> Project Links (Telegram & WhatsApp)",
      links.length > 0
        ? links
            .map((l) => {
              const platform = l.conversation?.source === "whatsapp" ? "WhatsApp" : "Telegram";
              const chat = l.conversation ? `${platform} "${l.conversation.title}"` : l.link.conversationId;
              const notes = l.link.triageInstructions ? ` — ${l.link.triageInstructions}` : "";
              return `- ${l.project.slug} <-> ${chat} (autoTriage=${l.link.autoTriage})${notes}`;
            })
            .join("\n")
        : "(none)",
      "",
      "## Email Accounts",
      accounts.length > 0
        ? accounts.map((a) => `- ${a.slug} (${a.emailAddress})`).join("\n")
        : "(none)",
    ].join("\n");

    return {
      contents: [{ uri: uri.href, mimeType: "text/markdown", text }],
    };
  });

  server.resource("recent-conversations", "toro://conversations/recent", async (uri) => {
    const hits = deps.conversationService.getRecentMessagesAcrossAll(40);
    const text =
      hits.length > 0
        ? hits
            .reverse()
            .map(
              (h) =>
                `[${h.sentAt}] (${h.source} | ${h.conversationTitle}) ${h.senderName ?? h.role}: ${h.content}`
            )
            .join("\n")
        : "(No conversation messages recorded yet.)";

    return {
      contents: [{ uri: uri.href, mimeType: "text/plain", text }],
    };
  });

  server.resource("upcoming-reminders", "toro://reminders/upcoming", async (uri) => {
    const pending = deps.memoryService.listReminders({ status: "pending", limit: 30 });
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(pending, null, 2),
        },
      ],
    };
  });

  server.resource("active-goals", "toro://goals/active", async (uri) => {
    const active = deps.memoryService.listGoals({ status: "active", limit: 30 });
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(active, null, 2),
        },
      ],
    };
  });

  return server;
}
