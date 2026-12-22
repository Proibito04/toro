import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildChatContextView, type ChatContextService } from "../services/chat-context.service.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import { senderLabel } from "../services/sender-contact.service.js";
import type { EmailService } from "../services/email.service.js";
import { sourceLabel, TRACKED_SOURCES } from "../services/link.service.js";
import type { MemoryService } from "../services/memory.service.js";
import { noteDisplayTitle, type NoteService } from "../services/note.service.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import { formatMetricsForPrompt } from "../services/style/metrics.js";
import type { ToolExecutionContext, ToolRegistry } from "../tools/registry.js";
import type { McpExtraContent } from "../tools/define.js";
import { jsonSchemaToZodShape } from "./json-schema-to-zod.js";

export interface McpServerDeps {
  toolRegistry: ToolRegistry;
  conversationService: ConversationService;
  memoryService: MemoryService;
  emailService: EmailService;
  codexService: CodexService;
  chatContextService?: ChatContextService;
  noteService?: NoteService;
  messageHumanizer?: MessageHumanizerService;
}

export function createToroMcpServer(deps: McpServerDeps): McpServer {
  const server = new McpServer({
    name: "toro-second-brain",
    version: "0.1.0",
  });

  // Register every native Toro tool from the Unified ToolRegistry (decisions on Edoardo's queue stay his)
  for (const tool of deps.toolRegistry.listTools()) {
    if (tool.brainOnly) continue;
    // Clients ask for confirmation before tools that are not marked read-only. Proposals destroy nothing either
    const annotations = {
      readOnlyHint: tool.kind === "read",
      ...(tool.kind === "permission_required" ? { destructiveHint: false } : {}),
    };
    server.tool(tool.name, tool.description, tool.shape, annotations, async (args) => {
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
      const text = JSON.stringify(outcome.data, null, tool.compactOutput ? undefined : 2);
      let extra: McpExtraContent[] = [];
      try {
        extra = tool.mcpContent?.(outcome.data, args) ?? [];
      } catch {
        // The JSON result is enough on its own
      }
      return {
        content: [{ type: "text" as const, text }, ...extra],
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
                `[${h.sentAt}] (${h.source} | ${h.conversationTitle}) ${senderLabel(h) ?? h.role}: ${h.content}`
            )
            .join("\n")
        : "(No conversation messages recorded yet.)";

    return {
      contents: [{ uri: uri.href, mimeType: "text/plain", text }],
    };
  });

  server.resource("upcoming-reminders", "toro://reminders/upcoming", async (uri) => {
    const pending = deps.memoryService.reminders.list({ status: "open", limit: 30 });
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

  const noteService = deps.noteService;
  if (noteService) {
    server.resource("recent-notes", "toro://notes/recent", async (uri) => {
      const recent = noteService.list({ status: "active", limit: 30 }).map((n) => ({
        id: n.id,
        title: noteDisplayTitle(n),
        excerpt: n.body.slice(0, 300),
        tags: n.tags,
        notebook: n.notebookSlug,
        date: n.date,
        updatedAt: n.updatedAt,
      }));
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(recent, null, 2) }],
      };
    });
  }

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

  if (deps.messageHumanizer) {
    const humanizer = deps.messageHumanizer;
    server.resource("writing-style-profile", "toro://style/profile", async (uri) => {
      const profiles = humanizer.store.listProfiles();
      const stats = humanizer.store.getStats();
      const blocks = [
        "# Edoardo's Personal Writing Style Profiles",
        `Enabled: ${humanizer.isEnabled()} | Stored examples: ${stats.totalExamples} | Edit corrections: ${stats.correctionsCount}`,
        "",
        ...(profiles.length > 0
          ? profiles.flatMap((p) => [
              `## ${p.scopeType}:${p.scopeId} (${p.sampleCount} samples${p.manualOverride ? ", manual" : ""})`,
              p.profileText || "(no distilled text yet — run `style analyze`)",
              ...(p.metrics ? ["", formatMetricsForPrompt(p.metrics)] : []),
              "",
            ])
          : ["(No style profiles built yet. Drop exports into data/style-imports/ and run `npm run cli -- style import && npm run cli -- style analyze`.)"]),
      ];
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: blocks.join("\n") }],
      };
    });
  }

  server.resource(
    "chat-context",
    new ResourceTemplate("toro://conversations/{conversationId}/context", {
      list: async () => {
        const convs = deps.conversationService
          .listConversations({ limit: 100 })
          .filter(
            (c) =>
              TRACKED_SOURCES.includes(c.source) &&
              !deps.conversationService.isExcluded(c.source, c.externalId)
          );
        return {
          resources: convs.map((c) => ({
            uri: `toro://conversations/${c.id}/context`,
            name: `${c.title} (${sourceLabel(c.source)})`,
            description: `Up-to-date running context for ${c.chatType} "${c.title}"`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    async (uri, variables) => {
      const conversationId = String(variables.conversationId ?? "");
      const conv = deps.conversationService.getConversationById(conversationId);
      if (!conv) {
        throw new Error(`Conversation not found: ${conversationId}`);
      }
      if (deps.conversationService.isExcluded(conv.source, conv.externalId)) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(
                {
                  ...buildChatContextView(deps.conversationService, conv),
                  excluded: true,
                },
                null,
                2
              ),
            },
          ],
        };
      }
      const view = deps.chatContextService
        ? await deps.chatContextService.refreshChat(conv.id)
        : buildChatContextView(deps.conversationService, conv);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(view ?? buildChatContextView(deps.conversationService, conv), null, 2),
          },
        ],
      };
    }
  );

  return server;
}
