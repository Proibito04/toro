import { z, type ZodTypeAny } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { ProjectModeService } from "../services/project-mode.service.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { EmailService } from "../services/email.service.js";
import type { ChatgptRequestService } from "../services/chatgpt-request.service.js";
import type { EmailListenerService } from "../services/email-listener.service.js";
import type { MemoryService } from "../services/memory.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import type { TelegramUserService } from "../services/telegram-user.service.js";
import type { WhatsAppService } from "../services/whatsapp.service.js";
import type { WhatsAppMediaService } from "../services/whatsapp-media.service.js";
import type { LinkService } from "../services/link.service.js";
import type { TriageService } from "../services/triage.service.js";
import type { ImportanceRulesStore } from "../services/importance-rules.js";
import type { ChatContextService } from "../services/chat-context.service.js";
import type { TriageQueueStore } from "../services/triage-queue.js";
import type { ExternalMcpTool, McpHubService } from "../mcp/hub.service.js";
import { summarizeJsonSchemaParams } from "../mcp/json-schema-to-zod.js";
import type { Controls } from "../automations/contracts.js";
import type { CalendarService } from "../services/calendar.service.js";
import type { ContactService } from "../services/contact.service.js";
import type { NoteService } from "../services/note.service.js";
import type { NotebookCatalog } from "../services/notebooks.js";
import type { GarminService } from "../services/garmin/garmin.service.js";
import type { T3Service } from "../services/t3/t3.service.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import { errorMessage } from "../utils/text.js";
import type { ToolDefinition, ToolExecutionContext } from "./define.js";
import { buildApprovalTools } from "./approvals.tools.js";
import { buildAutomationTools } from "./automations.js";
import { buildChatTools, buildConversationTools, buildChatContextTools } from "./chats.tools.js";
import { buildChatgptTools } from "./chatgpt.tools.js";
import { buildCodexTools, buildCancelCodexTool, type OpenProjectTopic } from "./codex.tools.js";
import { buildEmailTools } from "./email.tools.js";
import { buildGarminTools } from "./garmin.tools.js";
import { buildLinkTools } from "./links.tools.js";
import { buildMemoryTools, buildGoalTools } from "./memory.tools.js";
import { buildMessageTools } from "./messages.tools.js";
import { buildNoteTools } from "./note.tools.js";
import { buildPersonalDataTools } from "./personal-data.tools.js";
import { buildReminderTools } from "./reminder.tools.js";
import { buildStyleTools } from "./style.tools.js";
import { buildT3Tools } from "./t3.tools.js";
import { buildWhatsAppMediaTools } from "./whatsapp-media.tools.js";
import { buildWorkflowTools, type WorkflowCommands } from "./workflows.tools.js";

export type { ProjectScope, SpawnedCodexTask, ToolDefinition, ToolExecutionContext } from "./define.js";

export interface ToolServices {
  conversationService: ConversationService;
  memoryService: MemoryService;
  emailService: EmailService;
  /** Daemon only: reads new mail of the accounts turned on */
  emailListener?: EmailListenerService;
  /** The way back from "Ask ChatGPT" (get_reply_request, submit_reply_draft) */
  chatgptRequests?: ChatgptRequestService;
  codexService: CodexService;
  approvalService: ApprovalService;
  telegramUserService?: TelegramUserService;
  whatsappService?: WhatsAppService;
  /** Downloads WhatsApp attachments on request; absent = no download tool */
  whatsappMedia?: WhatsAppMediaService;
  linkService?: LinkService;
  /** Daemon only: runs monitored-chat windows (also provides the queue) */
  triageService?: TriageService;
  /** Read/toggle monitoring from processes without a live TriageService (stdio MCP) */
  triageQueue?: TriageQueueStore;
  mcpHub?: McpHubService;
  /** Edoardo's general rule of what is important to him */
  importanceRules?: ImportanceRulesStore;
  /** Daemon only: updates chat contexts on demand */
  chatContextService?: ChatContextService;
  /** Optional: resolves project names/folders & opens a project's Telegram subtopic */
  projectModeService?: ProjectModeService;
  /** Shared calendar on the CalDAV server (Radicale); absent = not configured */
  calendarService?: CalendarService;
  /** Address books on the CardDAV server; absent = not configured */
  contactService?: ContactService;
  /** Reminder category names and counts */
  reminderLists?: ReminderListCatalog;
  /** Edoardo's notes (synced with the shared calendar); absent = no note tools */
  noteService?: NoteService;
  /** Legacy notebook aliases for note categories */
  notebooks?: NotebookCatalog;
  /** Garmin Connect Personal API; absent = GARMIN_PERSONAL_API_KEY not set (no garmin_ tools) */
  garminService?: GarminService;
  /** T3 Code, which runs the coding agents; absent = T3_URL is off */
  t3Service?: T3Service;
  /** Saved automations: tools only read them and propose disabled previews; absent = no automation tools */
  automations?: Controls;
  learning?: WorkflowCommands;
  /** Outgoing personal-style humanizer middleware (sits in front of propose_send_*) */
  messageHumanizer?: MessageHumanizerService;
  openProjectTopic?: OpenProjectTopic;
}

const MAX_ARGUMENTS_PREVIEW = 3000;

/** Tools hidden from the brain (and refused) while in project mode: they are about other projects. */
const PROJECT_MODE_EXCLUDED_TOOLS = new Set([
  "list_projects",
  "register_project",
  "open_project_topic",
  "list_t3_projects",
  "link_t3_project",
]);

/** Once Toro uses T3, coding work started by the brain runs there and nowhere else. */
const CODEX_WORK_TOOLS = new Set(["start_codex_session", "continue_codex_session", "propose_codex_session"]);

/** What Edoardo reads before he approves an external tool. It never hides that something is missing. */
function argumentsPreview(args: Record<string, unknown>): string {
  const text = JSON.stringify(args, null, 2);
  const hidden = text.length - MAX_ARGUMENTS_PREVIEW;
  return hidden > 0 ? `${text.slice(0, MAX_ARGUMENTS_PREVIEW)}…\n⚠️ ${hidden} more characters are not shown` : text;
}

function describeZodType(schema: ZodTypeAny): string {
  if (schema instanceof z.ZodOptional) return describeZodType(schema.unwrap());
  if (schema instanceof z.ZodDefault) return describeZodType(schema.removeDefault());
  if (schema instanceof z.ZodEffects) {
    const input = describeZodType(schema.innerType());
    // A refinement can reject values even when its input is unrestricted.
    return input === "any" && schema._def.effect.type === "refinement" ? "unknown" : input;
  }
  if (schema instanceof z.ZodNullable) return `${describeZodType(schema.unwrap())} | null`;
  if (schema instanceof z.ZodString) return "string";
  if (schema instanceof z.ZodNumber) return "number";
  if (schema instanceof z.ZodBoolean) return "boolean";
  if (schema instanceof z.ZodNull) return "null";
  if (schema instanceof z.ZodLiteral) {
    return typeof schema.value === "string" ? JSON.stringify(schema.value) : String(schema.value);
  }
  if (schema instanceof z.ZodEnum) {
    return schema.options.map((value: string) => JSON.stringify(value)).join(" | ");
  }
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    // Two kinds of text, such as a day or a date-time, are one type here
    return [...new Set((schema.options as ZodTypeAny[]).map(describeZodType))].join(" | ");
  }
  if (schema instanceof z.ZodArray) {
    const item = describeZodType(schema.element);
    return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
  }
  if (schema instanceof z.ZodRecord) {
    return `Record<${describeZodType(schema.keySchema)}, ${describeZodType(schema.valueSchema)}>`;
  }
  if (schema instanceof z.ZodObject) {
    const fields = Object.entries(schema.shape as z.ZodRawShape).map(([key, field]) =>
      `${key}${isOptionalField(field) ? "?" : ""}: ${describeZodType(field)}`
    );
    return `{ ${fields.join(", ")} }`;
  }
  return schema instanceof z.ZodAny ? "any" : "unknown";
}

function isOptionalField(schema: ZodTypeAny): boolean {
  const def = (schema as { _def?: Record<string, unknown> })._def;
  const typeName = String(def?.typeName ?? "");
  return typeName === "ZodOptional" || typeName === "ZodDefault";
}

/** The input of a tool in the OpenAPI spec, with the same limits that invoke() enforces. */
function inputJsonSchema(tool: ToolDefinition): Record<string, unknown> {
  const { $schema: _dialect, ...schema } = zodToJsonSchema(tool.schema, { $refStrategy: "none" }) as Record<string, unknown>;
  return schema;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(private readonly services: ToolServices) {
    for (const tool of this.buildAllTools()) {
      if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
      this.tools.set(tool.name, tool);
    }
  }

  listTools(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /** T3 when Toro uses it for coding work; undefined = Codex workers. */
  get codingT3(): T3Service | undefined {
    return this.services.t3Service?.inUse ? this.services.t3Service : undefined;
  }

  listExternalTools(): ExternalMcpTool[] {
    return this.services.mcpHub?.listAggregatedTools() ?? [];
  }

  getTool(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  async invoke(
    name: string,
    rawArgs: unknown,
    ctx: ToolExecutionContext
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
    const tool = this.tools.get(name);
    if (tool && ctx.projectScope && PROJECT_MODE_EXCLUDED_TOOLS.has(name)) {
      return {
        ok: false,
        error: `"${name}" is not available in project mode (scoped to "${ctx.projectScope.slug}").`,
      };
    }
    if (tool?.hideFromBrain && ctx.source === "brain") {
      return { ok: false, error: `"${name}" is only available over MCP and the API.` };
    }
    if (ctx.source === "brain" && CODEX_WORK_TOOLS.has(name) && this.codingT3) {
      return { ok: false, error: `"${name}" is replaced by T3: use start_t3_thread, send_t3_message or propose_t3_thread.` };
    }
    if (tool?.brainOnly && ctx.source !== "brain") {
      return {
        ok: false,
        error: `"${name}" is reserved for Edoardo: he decides this himself in Telegram or the Android app.`,
      };
    }
    if (tool) {
      const parsed = tool.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
          .join("; ");
        return {
          ok: false,
          error: `Invalid arguments for "${name}": ${issues}`,
        };
      }

      try {
        const data = await tool.execute(parsed.data, ctx);
        return { ok: true, data };
      } catch (err) {
        return {
          ok: false,
          error: errorMessage(err),
        };
      }
    }

    // Fallback: check aggregated external MCP servers
    const ext = this.services.mcpHub?.getTool(name);
    if (ext && this.services.mcpHub) {
      const argsObj =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};

      if (ext.requireApproval) {
        const action = this.services.approvalService.createPendingAction({
          actionType: "external_mcp_tool",
          sourceConversationId: ctx.conversationId ?? null,
          payload: { fullName: ext.fullName, args: argsObj },
          previewText: `Run external MCP tool \`${ext.fullName}\`:\n${argumentsPreview(argsObj)}`,
          requestedBy: ctx.source,
          ttlMinutes: 120,
        });
        ctx.createdPendingActions.push(action);
        return {
          ok: true,
          data: {
            status: "pending_confirmation",
            actionId: action.id,
            preview: action.previewText,
          },
        };
      }

      try {
        const data = await this.services.mcpHub.callToolDirect(ext.fullName, argsObj);
        return { ok: true, data };
      } catch (err) {
        return {
          ok: false,
          error: errorMessage(err),
        };
      }
    }

    const available = [
      ...this.tools.keys(),
      ...this.listExternalTools().map((t) => t.fullName),
    ];
    return {
      ok: false,
      error: `Unknown tool "${name}". Available tools: ${available.join(", ")}`,
    };
  }

  renderToolCatalogForPrompt(options?: { projectMode?: boolean }): string {
    const lines: string[] = [];
    const onT3 = this.codingT3 !== undefined;
    for (const tool of this.listTools()) {
      if (onT3 && CODEX_WORK_TOOLS.has(tool.name)) continue;
      if (options?.projectMode && PROJECT_MODE_EXCLUDED_TOOLS.has(tool.name)) continue;
      if (tool.hideFromBrain) continue;
      const params = Object.entries(tool.shape)
        .map(([key, zodType]) => {
          const opt = isOptionalField(zodType) ? "?" : "";
          const desc = zodType.description ? ` /* ${zodType.description} */` : "";
          return `${key}${opt}: ${describeZodType(zodType)}${desc}`;
        })
        .join(", ");
      lines.push(`- ${tool.name}(${params}) [${tool.kind}]: ${tool.description}`);
    }

    const extTools = this.listExternalTools();
    if (extTools.length > 0) {
      lines.push("", "=== AGGREGATED EXTERNAL MCP TOOLS ===");
      for (const ext of extTools) {
        const params = summarizeJsonSchemaParams(ext.inputSchema);
        const kind = ext.requireApproval ? "permission_required" : "external_mcp";
        lines.push(`- ${ext.fullName}(${params}) [${kind}]: ${ext.description}`);
      }
    }

    return lines.join("\n");
  }

  /**
   * Generates an OpenAPI 3.1 specification for ChatGPT Custom GPT Actions,
   * exposing both native Toro tools and aggregated external MCP tools.
   */
  buildOpenApiSpec(serverUrl: string): Record<string, unknown> {
    const paths: Record<string, unknown> = {};

    for (const tool of this.listTools()) {
      if (tool.brainOnly) continue;
      paths[`/api/tools/${tool.name}`] = {
        post: {
          operationId: tool.name,
          summary: tool.description.slice(0, 120),
          description: tool.description,
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: inputJsonSchema(tool),
              },
            },
          },
          responses: {
            "200": {
              description: "Tool execution result",
              content: {
                "application/json": {
                  schema: { type: "object" },
                },
              },
            },
          },
        },
      };
    }

    for (const ext of this.listExternalTools()) {
      paths[`/api/tools/${ext.fullName}`] = {
        post: {
          operationId: ext.fullName,
          summary: ext.description.slice(0, 120),
          description: ext.description,
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: ext.inputSchema,
              },
            },
          },
          responses: {
            "200": {
              description: "External MCP tool execution result",
              content: {
                "application/json": {
                  schema: { type: "object" },
                },
              },
            },
          },
        },
      };
    }

    return {
      openapi: "3.1.0",
      info: {
        title: "Toro Personal Life & Aggregated MCP API",
        version: "0.1.0",
        description:
          "Unified personal assistant API exposing Telegram, WhatsApp, multi-account Email, Second Brain (memories, goals, reminders), notes, Codex, and aggregated external MCP servers.",
      },
      servers: [{ url: serverUrl }],
      components: {
        securitySchemes: {
          oauth2: {
            type: "oauth2",
            flows: {
              authorizationCode: {
                authorizationUrl: `${serverUrl.replace(/\/+$/, "")}/oauth/authorize`,
                tokenUrl: `${serverUrl.replace(/\/+$/, "")}/oauth/token`,
                scopes: {
                  mcp: "Full Toro MCP access",
                  "mcp:read": "Read-only Toro MCP access",
                  "mcp:write": "Write Toro MCP access",
                },
              },
            },
          },
          bearerAuth: {
            type: "http",
            scheme: "bearer",
          },
        },
      },
      security: [{ oauth2: ["mcp"] }, { bearerAuth: [] }],
      paths,
    };
  }

  /** Registration order also determines the order in prompts and OpenAPI. */
  private buildAllTools(): ToolDefinition[] {
    const {
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      linkService,
      messageHumanizer,
    } = this.services;

    return [
      ...buildChatTools(this.services),
      ...(this.services.whatsappMedia ? buildWhatsAppMediaTools({ whatsappMedia: this.services.whatsappMedia }) : []),
      ...buildMessageTools({ conversationService, emailService, linkService }),
      ...(messageHumanizer ? buildStyleTools({ messageHumanizer, conversationService }) : []),
      ...buildConversationTools(conversationService),
      ...buildLinkTools(this.services),
      ...buildChatContextTools(this.services),

      ...buildMemoryTools(this.services),
      ...buildReminderTools({
        reminderService: memoryService.reminders,
        conversationService,
        reminderLists: this.services.reminderLists,
        approvalService,
        codexService,
      }),
      ...(this.services.noteService
        ? buildNoteTools({
            noteService: this.services.noteService,
            notebooks: this.services.notebooks,
            codexService,
          })
        : []),
      ...(this.services.chatgptRequests ? buildChatgptTools(this.services.chatgptRequests) : []),
      ...(this.services.garminService ? buildGarminTools({ garminService: this.services.garminService }) : []),
      ...buildGoalTools(this.services),
      ...buildEmailTools(this.services),

      ...(this.services.t3Service ? buildT3Tools(this.services.t3Service, approvalService) : []),
      ...buildCodexTools(this.services),
      ...buildApprovalTools(approvalService),
      buildCancelCodexTool(codexService),
      ...buildWorkflowTools(this.services),
      ...(this.services.automations ? buildAutomationTools(this.services.automations) : []),
      ...buildPersonalDataTools({
        conversationService,
        calendarService: this.services.calendarService,
        contactService: this.services.contactService,
        approvalService,
      }),
    ];
  }
}
