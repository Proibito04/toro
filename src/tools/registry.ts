import path from "node:path";
import { z, type ZodTypeAny } from "zod";
import type { ConversationRow, PendingActionRow, ProjectRow } from "../db/schema.js";
import type { ProjectModeService } from "../services/project-mode.service.js";
import { validateAttachmentPaths } from "../services/attachment.service.js";
import { whatsAppAttachmentSummary, withoutMediaKeys } from "../services/whatsapp-media.js";
import type { ApprovalService } from "../services/approval.service.js";
import type { CodexExecutionResult, CodexSandboxMode, CodexService } from "../services/codex.service.js";
import type { ConversationService, ConversationSource } from "../services/conversation.service.js";
import { proposeChatEmailReply } from "../services/alert-reply.js";
import type { EmailService, SendEmailInput } from "../services/email.service.js";
import type { ChatgptRequestService } from "../services/chatgpt-request.service.js";
import type { EmailListenerService } from "../services/email-listener.service.js";
import { emailToolAttachmentsSchema } from "../services/email-attachments.js";
import type { GoalPriority, GoalStatus, MemoryCategory, MemoryService } from "../services/memory.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import type { TelegramUserService } from "../services/telegram-user.service.js";
import type { WhatsAppService } from "../services/whatsapp.service.js";
import type { WhatsAppMediaService } from "../services/whatsapp-media.service.js";
import {
  describeLinkRequestForAi,
  platformLabel,
  platformOfSource,
  sourceLabel,
  scoreText,
  type LinkOutcome,
  type LinkService,
} from "../services/link.service.js";
import type { TriageService } from "../services/triage.service.js";
import type { ImportanceRulesStore } from "../services/importance-rules.js";
import { buildChatContextView, type ChatContextService } from "../services/chat-context.service.js";
import { describeMonitoredChats, type TriageQueueStore } from "../services/triage-queue.js";
import type { ExternalMcpTool, McpHubService } from "../mcp/hub.service.js";
import {
  summarizeJsonSchemaParams,
  zodShapeToJsonSchema,
} from "../mcp/json-schema-to-zod.js";
import { pickChat } from "./chat-match.js";
import { defineTool, projectIdOf, type ToolDefinition } from "./define.js";
import { buildAutomationTools, isAutomationAction, withoutAutomationDetails } from "./automations.js";
import { buildPersonalDataTools } from "./personal-data.tools.js";
import { buildReminderTools } from "./reminder.tools.js";
import { buildNoteTools } from "./note.tools.js";
import { buildChatgptTools } from "./chatgpt.tools.js";
import { buildGarminTools } from "./garmin.tools.js";
import { buildT3Tools } from "./t3.tools.js";
import { buildMessageTools } from "./messages.tools.js";
import { buildStyleTools } from "./style.tools.js";
import { buildWhatsAppMediaTools } from "./whatsapp-media.tools.js";
import type { Controls } from "../automations/contracts.js";
import type { CalendarService } from "../services/calendar.service.js";
import type { ContactService } from "../services/contact.service.js";
import type { NoteService } from "../services/note.service.js";
import type { NotebookCatalog } from "../services/notebooks.js";
import type { GarminService } from "../services/garmin/garmin.service.js";
import type { T3Service } from "../services/t3/t3.service.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";

export type { ToolDefinition } from "./define.js";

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
  learning?: {command(action:string,input:unknown):unknown};
  browserChat?: import("../automations/navigation/chat.js").BrowserChat;
  /** Outgoing personal-style humanizer middleware (sits in front of propose_send_*) */
  messageHumanizer?: MessageHumanizerService;
  openProjectTopic?: (project: ProjectRow) => Promise<{
    topicName: string;
    topicUrl: string | null;
    threadId: number;
    created: boolean;
  } | null>;
}

const MAX_ARGUMENTS_PREVIEW = 3000;

export interface SpawnedCodexTask {
  label: string;
  promise: Promise<CodexExecutionResult>;
}

export interface ToolExecutionContext {
  source: "brain" | "mcp" | "api";
  conversationId?: string;
  createdPendingActions: PendingActionRow[];
  /** Only proposals already pending at the start of this conversational turn. */
  approvalVersions?: ReadonlyMap<string, string>;
  spawnedCodexTasks: SpawnedCodexTask[];
  /** Chat<->project link requests created or answered in this turn (the bot renders choice buttons) */
  linkRequestIds?: string[];
  /** Set in Telegram project mode: Codex and second-brain tools are pinned to this project. */
  projectScope?: ProjectScope;
  /** Live progress of background Codex workers started in this turn (label, e.g. "cmd: npm test"). */
  onCodexProgress?: (label: string, update: string) => void;
}

export interface ProjectScope {
  id: string;
  slug: string;
  rootPath: string;
}

/** Tools hidden from the brain (and refused) while in project mode: they are about other projects. */
export const PROJECT_MODE_EXCLUDED_TOOLS = new Set([
  "list_projects",
  "register_project",
  "open_project_topic",
  "list_t3_projects",
  "link_t3_project",
]);

/** Once Toro uses T3, coding work started by the brain runs there and nowhere else. */
const CODEX_WORK_TOOLS = new Set(["start_codex_session", "continue_codex_session", "propose_codex_session"]);

const ATTACHMENTS_ARG = z
  .array(z.string())
  .optional()
  .describe(
    "Absolute paths of files Edoardo sent (from the attachments list) to hand to Codex; images are also shown to it visually"
  );

/** In project mode Codex may only run on the active project. */
function scopedCodexSlug(requested: string | undefined, ctx: ToolExecutionContext): string {
  const scope = ctx.projectScope;
  if (!scope) return requested ?? "host";
  if (requested && requested.trim().toLowerCase() !== scope.slug) {
    throw new Error(
      `Project mode is active for "${scope.slug}": Codex can only run on this project (got "${requested}"). Edoardo can leave project mode with /exit.`
    );
  }
  return scope.slug;
}

function assertCwdInScope(cwd: string | undefined, ctx: ToolExecutionContext): void {
  const scope = ctx.projectScope;
  if (!scope || !cwd) return;
  const rel = path.relative(path.resolve(scope.rootPath), path.resolve(cwd));
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`cwd must be inside the project root ${scope.rootPath} while in project mode`);
  }
}

function assertSessionInScope(
  codexService: CodexService,
  sessionId: string,
  ctx: ToolExecutionContext
): void {
  const scope = ctx.projectScope;
  if (!scope) return;
  const session = codexService.getSession(sessionId);
  if (!session) throw new Error(`Codex session not found: ${sessionId}`);
  if (session.projectId !== scope.id) {
    throw new Error(
      `Codex session ${sessionId} does not belong to project "${scope.slug}" (project mode is active)`
    );
  }
}

function progressFor(
  label: string,
  ctx: ToolExecutionContext
): ((update: string) => void) | undefined {
  const cb = ctx.onCodexProgress;
  return cb ? (update) => cb(label, update) : undefined;
}

/** Who a message goes to, for its approval. The model's own name for an address Toro does not know never stands alone. */
function recipientLabel(chat: ConversationRow | null, address: string, claimed?: string): string {
  const name = (text?: string) => text?.replace(/\s+/g, " ").trim();
  return name(chat?.title) || (name(claimed) ? `${name(claimed)} · ${address}` : address);
}

/** What Edoardo reads before he approves an external tool. It never hides that something is missing. */
function argumentsPreview(args: Record<string, unknown>): string {
  const text = JSON.stringify(args, null, 2);
  const hidden = text.length - MAX_ARGUMENTS_PREVIEW;
  return hidden > 0 ? `${text.slice(0, MAX_ARGUMENTS_PREVIEW)}…\n⚠️ ${hidden} more characters are not shown` : text;
}

/**
 * Codex goes on after the tool has returned, and the chat hears about the result later. The tool returns
 * once the run really began, so a wrong project or folder is its own error.
 */
async function runCodexInBackground(
  label: string,
  ctx: ToolExecutionContext,
  start: (began: () => void) => Promise<CodexExecutionResult>
): Promise<void> {
  let began!: () => void;
  const beginning = new Promise<void>((resolve) => { began = resolve; });
  const promise = start(began);
  // This also handles a later failure: the brain reads the task only when its whole turn is over
  await Promise.race([beginning, promise]);
  ctx.spawnedCodexTasks.push({ label, promise });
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
    return schema.options.map(describeZodType).join(" | ");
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

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(private readonly services: ToolServices) {
    for (const tool of this.buildAllTools()) {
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
          error: err instanceof Error ? err.message : String(err),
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
          error: err instanceof Error ? err.message : String(err),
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
                schema: zodShapeToJsonSchema(tool.shape),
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

  private buildAllTools(): ToolDefinition[] {
    const {
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      telegramUserService,
      whatsappService,
      linkService,
      triageService,
      importanceRules,
      chatContextService,
      messageHumanizer,
    } = this.services;
    const triageQueue = this.services.triageQueue ?? triageService?.queue;

    /** One chat from what Edoardo said, or the options to ask him about. */
    const resolveChat = (args: {
      chat_query?: string;
      conversation_id?: string;
      external_chat_id?: string;
      platform?: "telegram" | "whatsapp" | "email" | "any";
      /** For what cannot be undone: a chat that only shares a word with the name is offered, not taken */
      sure?: boolean;
    }):
      | { status: "found"; conversationId: string }
      | { status: "needs_choice" | "not_found"; [k: string]: unknown } => {
      if (args.conversation_id) {
        if (!conversationService.getConversationById(args.conversation_id)) {
          return { status: "not_found", hint: `No chat with conversation_id ${args.conversation_id}` };
        }
        return { status: "found", conversationId: args.conversation_id };
      }
      if (args.external_chat_id) {
        const ext = args.external_chat_id.trim();
        const plat = args.platform ?? "any";
        let conv = null;
        if (plat === "telegram") {
          conv = conversationService.getConversationByExternalId("telegram_user", ext);
        } else if (plat === "whatsapp") {
          conv = conversationService.getConversationByExternalId("whatsapp", ext);
        } else if (ext.includes("@")) {
          conv =
            (plat === "email" ? null : conversationService.getConversationByExternalId("whatsapp", ext)) ??
            conversationService.getConversationByExternalId("email", ext.toLowerCase());
        } else {
          conv =
            conversationService.getConversationByExternalId("telegram_user", ext) ??
            conversationService.getConversationByExternalId("whatsapp", ext);
        }
        if (conv) return { status: "found", conversationId: conv.id };
        return { status: "not_found", hint: `No chat with external_chat_id ${ext}` };
      }
      if (!args.chat_query) throw new Error("Provide chat_query, conversation_id, or external_chat_id");
      const plat = args.platform ?? "any";
      const stored = (matches: (source: string) => boolean) =>
        conversationService
            .listConversations({ limit: 5000 })
            .map((c) => {
              if (!matches(c.source)) return null;
              const raw = args.chat_query!.trim();
              let score = Math.max(scoreText(raw, c.title), scoreText(raw, c.username ?? ""));
              if (c.externalId.toLowerCase() === raw.toLowerCase()) score = 100;
              if (score <= 0) return null;
              return {
                conversationId: c.id,
                source: c.source,
                externalId: c.externalId,
                title: c.title,
                chatType: c.chatType,
                score,
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
            .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
            .slice(0, 8);
      const chats = plat === "email" ? [] : linkService
        ? linkService.findChatCandidates(args.chat_query, plat)
        : stored((source) => {
            const p = platformOfSource(source);
            return p !== null && (plat === "any" || p === plat);
          });
      // People often have both: a chat wins unless Edoardo said "email"
      const candidates = chats.length > 0 || (plat !== "email" && plat !== "any") ? chats : stored((source) => source === "email");
      const pick = pickChat<{ conversationId: string; score: number }>(candidates, args.sure);
      if (pick) return { status: "found", conversationId: pick.conversationId };
      if (candidates.length === 0) {
        return { status: "not_found", hint: `No chat or email sender matches "${args.chat_query}".` };
      }
      return {
        status: "needs_choice",
        options: candidates.slice(0, 8).map((c) => ({
          conversation_id: c.conversationId,
          external_id: c.externalId,
          platform: "platform" in c ? platformLabel(c.platform) : sourceLabel(c.source),
          title: c.title,
          chat_type: c.chatType,
        })),
        instruction:
          "No single chat certainly matches: ask Edoardo which one (say Telegram/WhatsApp), then call again with its conversation_id. Never guess.",
      };
    };

    /** Like resolveChat, but also checks live Telegram dialogs/history when a Telegram chat isn't cached yet. */
    const resolveChatLive = async (args: {
      chat_query?: string;
      conversation_id?: string;
      external_chat_id?: string;
      platform?: "telegram" | "whatsapp" | "email" | "any";
      sync_latest?: boolean;
      sync_limit?: number;
      sure?: boolean;
    }) => {
      const first = resolveChat(args);
      if (first.status !== "not_found") return first;
      if (!telegramUserService?.isConnected() || args.platform === "whatsapp" || args.platform === "email") return first;

      if (args.external_chat_id && !args.external_chat_id.includes("@") && (args.sync_latest ?? true)) {
        try {
          await telegramUserService.syncChatHistory(args.external_chat_id.trim(), args.sync_limit ?? 50);
          return resolveChat(args);
        } catch {
          return first;
        }
      }
      if (args.chat_query) {
        try {
          await telegramUserService.listDialogs(100);
          return resolveChat(args);
        } catch {
          return first;
        }
      }
      return first;
    };

    const requireRules = (): ImportanceRulesStore => {
      if (!importanceRules) throw new Error("Importance rules are not configured in this server.");
      return importanceRules;
    };

    const requireTriageQueue = (): TriageQueueStore => {
      if (!triageQueue) throw new Error("Chat monitoring is not configured in this server.");
      return triageQueue;
    };

    const requireLinkService = (): LinkService => {
      if (!linkService) throw new Error("Chat/project linking is not configured in this server.");
      return linkService;
    };

    /** A model must not decide on an automation's effects, even when told that Edoardo agreed. */
    const assertNotAutomation = ({ action_id, group_id }: { action_id?: string; group_id?: string }) => {
      const rows = [
        ...(group_id ? approvalService.listGroupActions(group_id) : []),
        ...(action_id ? [approvalService.getAction(action_id)] : []),
      ];
      if (rows.some(isAutomationAction)) {
        throw new Error("Edoardo decides on automation approvals himself, with the buttons in Telegram.");
      }
    };

    const formatLinkOutcome = (outcome: LinkOutcome, ctx: ToolExecutionContext) => {
      if (outcome.status === "linked") {
        if (outcome.requestId) ctx.linkRequestIds?.push(outcome.requestId);
        return {
          status: "linked",
          already_linked: outcome.alreadyLinked,
          project_registered_now: outcome.projectRegistered,
          link_id: outcome.link.id,
          project: { slug: outcome.project.slug, name: outcome.project.name, path: outcome.project.rootPath },
          chat: {
            platform: platformLabel(outcome.chat.platform),
            title: outcome.chat.title,
            chat_type: outcome.chat.chatType,
            conversation_id: outcome.chat.conversationId,
            external_id: outcome.chat.externalId,
          },
          auto_triage: outcome.link.autoTriage,
          notes: outcome.link.triageInstructions,
        };
      }
      if (outcome.status === "needs_choice") {
        ctx.linkRequestIds?.push(outcome.request.id);
        return {
          status: "needs_choice",
          ...describeLinkRequestForAi(outcome.request),
          instruction:
            "Not sure which one Edoardo means: do NOT pick yourself. Ask him one short question (mention Telegram/WhatsApp for chats). In Telegram the numbered options are sent as buttons right after your reply; elsewhere list them. When he answers in chat, call resolve_link_request.",
        };
      }
      return outcome;
    };

    return [
      // ===================== CONVERSATIONS & TELEGRAM =====================
      defineTool({
        name: "read_telegram_chat",
        category: "conversations",
        kind: "read",
        description:
          "Find a personal Telegram group, channel, or DM by fuzzy name/username/ID (e.g. 'work', 'backend', 'Marco'), pull the latest messages live from Telegram if connected, and return the messages plus any linked coding project.",
        shape: {
          chat_query: z
            .string()
            .min(1)
            .describe("Group name, person name, username, or numeric chat ID (e.g. 'work group')"),
          sync_latest: z
            .boolean()
            .optional()
            .describe("Fetch fresh messages from Telegram before reading (default true)"),
          limit: z.number().int().min(1).max(100).optional().describe("Max messages to return (default 20)"),
        },
        execute: async (args) => {
          if (telegramUserService) {
            return telegramUserService.readChatByQuery(args.chat_query, {
              syncLatest: args.sync_latest ?? true,
              limit: args.limit ?? 20,
            });
          }

          // Offline / stdio MCP fallback using locally stored telegram_user conversations
          const q = args.chat_query.trim().toLowerCase();
          const tokens = q.split(/\s+/).filter(Boolean);
          const convs = conversationService.listConversations({ source: "telegram_user", limit: 100 });
          const matched = convs
            .map((c) => {
              const title = c.title.toLowerCase();
              const user = (c.username ?? "").toLowerCase();
              let score = 0;
              if (c.externalId === args.chat_query || title === q || user === q) score = 100;
              else if (title.includes(q) || user.includes(q)) score = 60;
              else {
                const hits = tokens.filter((t) => title.includes(t) || user.includes(t));
                if (hits.length > 0) score = (hits.length / tokens.length) * 40;
              }
              return { conv: c, score };
            })
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score);

          if (matched.length === 0) {
            return { found: false, chat: null, syncedLive: false, messages: [], linkedProjects: [], otherMatches: [] };
          }
          const best = matched[0].conv;
          const msgs = conversationService.getMessages(best.id, args.limit ?? 20);
          const linked = conversationService.getLinkedProjectsForConversation(best.id);
          return {
            found: true,
            chat: {
              externalId: best.externalId,
              conversationId: best.id,
              title: best.title,
              chatType: best.chatType,
              username: best.username,
              linkedProjects: linked.map((l) => l.project.slug),
            },
            syncedLive: false,
            messages: msgs.map((m) => ({
              id: m.id,
              externalMsgId: m.externalMsgId,
              senderName: m.senderName,
              ...(m.contact ? { contact: m.contact } : {}),
              role: m.role,
              content: m.content,
              sentAt: m.sentAt,
            })),
            linkedProjects: linked.map((l) => ({
              slug: l.project.slug,
              name: l.project.name,
              rootPath: l.project.rootPath,
              description: l.project.description,
              triageInstructions: l.link.triageInstructions,
            })),
            otherMatches: matched.slice(1, 5).map((m) => ({
              externalId: m.conv.externalId,
              title: m.conv.title,
              chatType: m.conv.chatType,
            })),
          };
        },
      }),

      defineTool({
        name: "propose_send_telegram_message",
        category: "conversations",
        kind: "permission_required",
        description:
          "Draft a reply to send as Edoardo in a personal Telegram group or DM, automatically humanize it into Edoardo's personal writing style (unless humanize=false), and queue a confirmation request so Edoardo can approve it before sending.",
        shape: {
          external_chat_id: z.string().min(1).describe("Telegram chat/group externalId"),
          chat_title: z.string().optional().describe("Human-readable chat/group title for the preview"),
          text: z.string().min(1).describe("Message text to send (humanized into Edoardo's style before preview)"),
          reply_to_msg_id: z.string().optional().describe("Optional externalMsgId to reply to"),
          humanize: z
            .boolean()
            .optional()
            .describe("Rewrite in Edoardo's personal style before queueing approval (default true)"),
          tone_hint: z.string().optional().describe("Optional tone tweak for the style humanizer"),
        },
        execute: async (args, ctx) => {
          const conv = conversationService.getConversationByExternalId(
            "telegram_user",
            args.external_chat_id
          );
          const label = recipientLabel(conv, args.external_chat_id, args.chat_title);
          const humanized =
            messageHumanizer && args.humanize !== false
              ? await messageHumanizer.humanize({
                  text: args.text,
                  platform: "telegram",
                  conversationId: conv?.id ?? null,
                  externalChatId: args.external_chat_id,
                  chatTitle: label,
                  chatType: conv?.chatType ?? null,
                  toneHint: args.tone_hint,
                })
              : null;
          const finalText = humanized ? humanized.text : args.text;
          const action = approvalService.createPendingAction({
            actionType: "send_telegram_message",
            sourceConversationId: conv?.id ?? ctx.conversationId ?? null,
            payload: {
              externalChatId: args.external_chat_id,
              text: finalText,
              ...(humanized
                ? {
                    originalText: args.text,
                    humanized: humanized.changed,
                    register: humanized.register,
                  }
                : {}),
              replyToMsgId: args.reply_to_msg_id,
            },
            previewText: `Reply in Telegram "${label}":\n"${finalText}"`,
            requestedBy: ctx.source,
            ttlMinutes: 120,
          });
          ctx.createdPendingActions.push(action);
          return {
            status: "pending_confirmation",
            actionId: action.id,
            preview: action.previewText,
            ...(humanized ? { humanized: humanized.changed, register: humanized.register } : {}),
            ...(humanized?.changed ? { originalText: args.text } : {}),
            ...(humanized?.warning ? { styleWarning: humanized.warning } : {}),
          };
        },
      }),

      defineTool({
        name: "list_telegram_chats",
        category: "conversations",
        kind: "read",
        description:
          "List Edoardo's personal Telegram chats, groups, and channels (from the MTProto personal account or cached DB) along with their externalId, conversationId, and linked projects.",
        shape: {
          limit: z.number().int().min(1).max(100).optional().describe("Max chats to return (default 30)"),
        },
        execute: async (args) => {
          if (telegramUserService) {
            return telegramUserService.listDialogs(args.limit ?? 30);
          }
          return conversationService.listConversations({
            source: "telegram_user",
            limit: args.limit ?? 30,
          });
        },
      }),

      defineTool({
        name: "sync_telegram_chat",
        category: "conversations",
        kind: "read",
        description:
          "Pull recent message history from a personal Telegram chat or group into the local database so it can be read and searched.",
        shape: {
          external_chat_id: z.string().min(1).describe("Telegram chat/group externalId"),
          limit: z.number().int().min(1).max(200).optional().describe("Number of messages to sync (default 50)"),
        },
        execute: async (args) => {
          if (!telegramUserService) {
            throw new Error("Personal Telegram account service is not configured.");
          }
          return telegramUserService.syncChatHistory(args.external_chat_id, args.limit ?? 50);
        },
      }),

      defineTool({
        name: "list_whatsapp_chats",
        category: "conversations",
        kind: "read",
        description:
          "List Edoardo's personal WhatsApp chats and groups synced via Baileys along with their JID (externalId), conversationId, and linked projects.",
        shape: {
          limit: z.number().int().min(1).max(100).optional(),
        },
        execute: async (args) => {
          if (whatsappService) {
            return whatsappService.listChats(args.limit ?? 30);
          }
          return conversationService.listConversations({
            source: "whatsapp",
            limit: args.limit ?? 30,
          });
        },
      }),

      defineTool({
        name: "read_whatsapp_chat",
        category: "conversations",
        kind: "read",
        description:
          "Find a personal WhatsApp group or DM by fuzzy name, phone number, or JID (e.g. 'famiglia', 'work', 'Marco') and return its recent messages plus any linked coding project. Messages with a file carry `attachment` (kind, name, type, size); fetch one with download_whatsapp_attachment only when you need it.",
        shape: {
          chat_query: z.string().min(1).describe("WhatsApp group name, contact name, phone, or JID"),
          limit: z.number().int().min(1).max(100).optional().describe("Max messages to return (default 20)"),
        },
        execute: async (args) => {
          if (whatsappService) {
            return whatsappService.readChatByQuery(args.chat_query, { limit: args.limit ?? 20 });
          }

          // Offline / stdio MCP fallback using locally stored whatsapp conversations
          const q = args.chat_query.trim().toLowerCase();
          const tokens = q.split(/\s+/).filter(Boolean);
          const convs = conversationService.listConversations({ source: "whatsapp", limit: 100 });
          const matched = convs
            .map((c) => {
              const title = c.title.toLowerCase();
              const id = c.externalId.toLowerCase();
              let score = 0;
              if (id === q || title === q) score = 100;
              else if (title.includes(q) || id.includes(q)) score = 60;
              else {
                const hits = tokens.filter((t) => title.includes(t) || id.includes(t));
                if (hits.length > 0) score = (hits.length / tokens.length) * 40;
              }
              return { conv: c, score };
            })
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score);

          if (matched.length === 0) {
            return { found: false, chat: null, messages: [], linkedProjects: [], otherMatches: [] };
          }
          const best = matched[0].conv;
          const msgs = conversationService.getMessages(best.id, args.limit ?? 20);
          const linked = conversationService.getLinkedProjectsForConversation(best.id);
          return {
            found: true,
            chat: {
              externalId: best.externalId,
              conversationId: best.id,
              title: best.title,
              chatType: best.chatType,
              linkedProjects: linked.map((l) => l.project.slug),
            },
            messages: msgs.map((m) => {
              const attachment = whatsAppAttachmentSummary(m.metadataJson);
              return {
                id: m.id,
                externalMsgId: m.externalMsgId,
                senderName: m.senderName,
                ...(m.contact ? { contact: m.contact } : {}),
                role: m.role,
                content: m.content,
                sentAt: m.sentAt,
                ...(attachment ? { attachment } : {}),
              };
            }),
            linkedProjects: linked.map((l) => ({
              slug: l.project.slug,
              name: l.project.name,
              rootPath: l.project.rootPath,
              description: l.project.description,
              triageInstructions: l.link.triageInstructions,
            })),
            otherMatches: matched.slice(1, 5).map((m) => ({
              externalId: m.conv.externalId,
              title: m.conv.title,
              chatType: m.conv.chatType,
            })),
          };
        },
      }),

      defineTool({
        name: "propose_send_whatsapp_message",
        category: "conversations",
        kind: "permission_required",
        description:
          "Draft a reply to send as Edoardo in a personal WhatsApp group or DM, automatically humanize it into Edoardo's personal writing style (unless humanize=false), and queue a confirmation request so Edoardo can approve it before sending.",
        shape: {
          jid: z.string().min(1).describe("WhatsApp JID (externalId, e.g. 120363...@g.us or 39...@s.whatsapp.net)"),
          chat_title: z.string().optional().describe("Human-readable chat/group title for the preview"),
          text: z.string().min(1).describe("WhatsApp message text to send (humanized into Edoardo's style before preview)"),
          humanize: z
            .boolean()
            .optional()
            .describe("Rewrite in Edoardo's personal style before queueing approval (default true)"),
          tone_hint: z.string().optional().describe("Optional tone tweak for the style humanizer"),
        },
        execute: async (args, ctx) => {
          const conv = conversationService.getConversationByExternalId("whatsapp", args.jid);
          const label = recipientLabel(conv, args.jid, args.chat_title);
          const humanized =
            messageHumanizer && args.humanize !== false
              ? await messageHumanizer.humanize({
                  text: args.text,
                  platform: "whatsapp",
                  conversationId: conv?.id ?? null,
                  externalChatId: args.jid,
                  chatTitle: label,
                  chatType: conv?.chatType ?? null,
                  toneHint: args.tone_hint,
                })
              : null;
          const finalText = humanized ? humanized.text : args.text;
          const action = approvalService.createPendingAction({
            actionType: "send_whatsapp_message",
            sourceConversationId: conv?.id ?? ctx.conversationId ?? null,
            payload: {
              jid: args.jid,
              text: finalText,
              ...(humanized
                ? {
                    originalText: args.text,
                    humanized: humanized.changed,
                    register: humanized.register,
                  }
                : {}),
            },
            previewText: `Reply on WhatsApp "${label}":\n"${finalText}"`,
            requestedBy: ctx.source,
            ttlMinutes: 120,
          });
          ctx.createdPendingActions.push(action);
          return {
            status: "pending_confirmation",
            actionId: action.id,
            preview: action.previewText,
            ...(humanized ? { humanized: humanized.changed, register: humanized.register } : {}),
            ...(humanized?.changed ? { originalText: args.text } : {}),
            ...(humanized?.warning ? { styleWarning: humanized.warning } : {}),
          };
        },
      }),

      ...(this.services.whatsappMedia ? buildWhatsAppMediaTools({ whatsappMedia: this.services.whatsappMedia }) : []),

      // ===================== MULTI-MESSAGE READING & STYLE TOOLS =====================
      ...buildMessageTools({ conversationService, emailService, linkService }),
      ...(messageHumanizer ? buildStyleTools({ messageHumanizer, conversationService }) : []),

      defineTool({
        name: "list_conversations",
        category: "conversations",
        kind: "read",
        description:
          "List stored conversations across personal Telegram chats, WhatsApp chats, bot chats, API, and Codex runs.",
        shape: {
          source: z
            .enum(["telegram_user", "telegram_bot", "whatsapp", "api", "mcp", "codex"])
            .optional()
            .describe("Optional source filter"),
          limit: z.number().int().min(1).max(100).optional(),
        },
        execute: async (args) =>
          conversationService.listConversations({
            source: args.source as ConversationSource | undefined,
            limit: args.limit ?? 30,
          }),
      }),

      defineTool({
        name: "get_conversation_messages",
        category: "conversations",
        kind: "read",
        description: "Read recent messages from a specific conversationId.",
        shape: {
          conversation_id: z.string().min(1).describe("Internal conversation ID (e.g. conv_...)"),
          message_id: z.string().optional().describe("Return just this message, e.g. a reminder's sourceMessageId"),
          limit: z.number().int().min(1).max(100).optional(),
        },
        execute: async (args) => {
          if (!args.message_id) {
            return conversationService.getMessages(args.conversation_id, args.limit ?? 30).map(withoutMediaKeys);
          }
          const message = conversationService.getMessage(args.message_id);
          return message?.conversationId === args.conversation_id ? [withoutMediaKeys(message)] : [];
        },
      }),

      defineTool({
        name: "search_conversations",
        category: "conversations",
        kind: "read",
        description:
          "Full-text search across all stored personal Telegram DMs, groups, bot chats, and Codex summaries.",
        shape: {
          query: z.string().min(1).describe("Keywords to search for"),
          conversation_id: z.string().optional(),
          source: z.string().optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
        execute: async (args) =>
          conversationService.searchConversations(args.query, {
            conversationId: args.conversation_id,
            source: args.source,
            limit: args.limit ?? 15,
          }),
      }),

      defineTool({
        name: "list_project_links",
        category: "conversations",
        kind: "read",
        description:
          "List all saved links connecting Telegram/WhatsApp chats and groups to registered projects (with link_id for unlinking).",
        shape: {
          project_slug: z.string().optional(),
        },
        execute: async (args) => {
          let projectId: string | undefined;
          if (args.project_slug) {
            const p = codexService.getProjectBySlug(args.project_slug);
            if (!p) throw new Error(`Project not found: ${args.project_slug}`);
            projectId = p.id;
          }
          return conversationService.listProjectLinks(projectId);
        },
      }),

      defineTool({
        name: "link_chat_to_project",
        category: "conversations",
        kind: "safe_write",
        description:
          "Remember that a personal Telegram or WhatsApp chat/group belongs to a project (saved permanently, used as context and for auto-triage). Pass the names Edoardo used (chat_query + project_query); fuzzy matching runs across BOTH Telegram and WhatsApp and across registered projects + folders in ~/projects. Returns status='linked', or status='needs_choice' with numbered options when unsure (then ask Edoardo, never guess), or status='not_found'.",
        shape: {
          chat_query: z
            .string()
            .optional()
            .describe("Chat/group/person name as Edoardo said it (e.g. 'famiglia', 'Dev Team', 'Marco')"),
          platform: z
            .enum(["telegram", "whatsapp", "any"])
            .optional()
            .describe("Only if Edoardo said which app; default 'any' searches both"),
          project_query: z
            .string()
            .optional()
            .describe("Project name as Edoardo said it (e.g. 'toro', 'sito personale')"),
          conversation_id: z.string().optional().describe("Exact internal conversationId (conv_...) if already known"),
          external_chat_id: z
            .string()
            .optional()
            .describe("Exact Telegram chat id or WhatsApp JID if already known"),
          project_slug: z.string().optional().describe("Exact registered project slug if already known"),
          auto_triage: z
            .boolean()
            .optional()
            .describe("Auto-triage new messages of this chat for the project (default true; false = context only)"),
          triage_instructions: z
            .string()
            .optional()
            .describe("Optional notes: what this chat is about / what matters for the project"),
        },
        execute: async (args, ctx) => {
          const outcome = await requireLinkService().requestLink({
            chatQuery: args.chat_query,
            projectQuery: args.project_query,
            platform: args.platform,
            conversationId: args.conversation_id,
            externalChatId: args.external_chat_id,
            projectSlug: args.project_slug,
            autoTriage: args.auto_triage,
            notes: args.triage_instructions,
            sourceConversationId: ctx.conversationId ?? null,
          });
          return formatLinkOutcome(outcome, ctx);
        },
      }),

      defineTool({
        name: "resolve_link_request",
        category: "conversations",
        kind: "safe_write",
        description:
          "Answer an open chat<->project link request (status='needs_choice') with Edoardo's pick, e.g. 'la 2' -> chat_choice='2', 'quella su WhatsApp' -> the matching option number, or cancel it.",
        shape: {
          request_id: z.string().min(1).describe("request_id from link_chat_to_project / Open Link Requests"),
          chat_choice: z
            .string()
            .optional()
            .describe("Option number from chat_options (e.g. '2') or a conversation_id"),
          project_choice: z
            .string()
            .optional()
            .describe("Option number from project_options (e.g. '1') or a project slug"),
          cancel: z.boolean().optional().describe("true to drop the request"),
        },
        execute: async (args, ctx) => {
          const svc = requireLinkService();
          if (args.cancel) {
            ctx.linkRequestIds?.push(args.request_id);
            return { status: svc.cancelRequest(args.request_id) ? "cancelled" : "not_open" };
          }
          const outcome = await svc.resolveRequest(args.request_id, {
            chat: args.chat_choice,
            project: args.project_choice,
          });
          return formatLinkOutcome(outcome, ctx);
        },
      }),

      defineTool({
        name: "unlink_chat_from_project",
        category: "conversations",
        kind: "safe_write",
        description: "Remove a chat-to-project link by link_id or by project_slug + conversation_id.",
        shape: {
          link_id: z.string().optional(),
          project_slug: z.string().optional(),
          conversation_id: z.string().optional(),
        },
        execute: async (args) => {
          if (args.link_id) {
            return { removed: conversationService.unlinkProjectLink(args.link_id) };
          }
          if (args.project_slug && args.conversation_id) {
            const p = codexService.getProjectBySlug(args.project_slug);
            if (!p) throw new Error(`Project not found: ${args.project_slug}`);
            return {
              removed: conversationService.unlinkConversationFromProject(p.id, args.conversation_id),
            };
          }
          throw new Error("Provide link_id, or both project_slug and conversation_id");
        },
      }),

      // ===================== CHAT MONITORING (SMART TRIAGE) =====================
      defineTool({
        name: "list_monitored_chats",
        category: "conversations",
        kind: "read",
        description:
          "Show which Telegram/WhatsApp chats Toro monitors for which project. Smart Triage: new messages of a monitored chat stack up for ~5 minutes, then are evaluated together with the project context. Edoardo gets a private notification only when a message needs his answer (he is tagged, asked something directly, or asked to meet), with any proposed memories, reminders or Codex tasks attached; otherwise the summary is only recorded (verdict 'silent'). Shows messages waiting in the open window, when it closes, and the last check (verdict + summary). Context-only links appear with monitoring=false.",
        shape: {
          project_slug: z.string().optional(),
          monitoring_only: z.boolean().optional().describe("true = hide context-only (unmonitored) links"),
        },
        execute: async (args, ctx) => {
          const store = requireTriageQueue();
          // In Telegram project mode, default to the active project.
          const projectSlug = args.project_slug ?? ctx.projectScope?.slug;
          let projectId: string | undefined;
          if (projectSlug) {
            const p = codexService.getProjectBySlug(projectSlug);
            if (!p) throw new Error(`Project not found: ${projectSlug}`);
            projectId = p.id;
          }
          const chats = describeMonitoredChats(conversationService, store, {
            projectId,
            monitoringOnly: args.monitoring_only,
          }).map((c) => ({
            ...c,
            next_check_at: triageService?.nextCheckAt(c.link_id) ?? c.next_check_at,
          }));
          return { window_minutes: store.windowMs / 60_000, chats };
        },
      }),

      defineTool({
        name: "set_chat_monitoring",
        category: "conversations",
        kind: "safe_write",
        description:
          "Turn Smart Triage monitoring on/off for a Telegram or WhatsApp chat, or change what it should watch for (triage_instructions). enabled=true on a chat that is not linked yet links it to the project first, with the same fuzzy matching as link_chat_to_project (needs chat_query + project_query; may return needs_choice -> ask Edoardo, never guess). enabled=false keeps the link as context only and drops the messages waiting in the current window. Prefer link_id from list_monitored_chats when known.",
        shape: {
          enabled: z
            .boolean()
            .describe("true = monitor new messages; false = stop monitoring (link kept as context)"),
          link_id: z.string().optional().describe("Existing chat<->project link id (from list_monitored_chats)"),
          chat_query: z
            .string()
            .optional()
            .describe("Chat/group/person name as Edoardo said it (e.g. 'Dev Team', 'clienti')"),
          platform: z
            .enum(["telegram", "whatsapp", "any"])
            .optional()
            .describe("Only if Edoardo said which app; default 'any'"),
          project_query: z.string().optional().describe("Project name as Edoardo said it"),
          project_slug: z.string().optional().describe("Exact registered project slug if known"),
          conversation_id: z.string().optional().describe("Exact internal conversationId (conv_...) if known"),
          triage_instructions: z
            .string()
            .optional()
            .describe(
              "What matters in this chat for the project (e.g. 'bug reports from clients, release dates, server issues'). Omit to keep the current ones."
            ),
        },
        execute: async (rawArgs, ctx) => {
          const windowMinutes = triageQueue ? triageQueue.windowMs / 60_000 : undefined;
          // In Telegram project mode, "monitora la chat X" means for the active project.
          const args =
            ctx.projectScope && !rawArgs.project_slug && !rawArgs.project_query
              ? { ...rawArgs, project_slug: ctx.projectScope.slug }
              : rawArgs;

          const applyToLink = (found: ReturnType<typeof conversationService.listProjectLinks>[number]) => {
            const link = conversationService.linkConversationToProject({
              projectId: found.project.id,
              conversationId: found.link.conversationId!,
              autoTriage: args.enabled,
              triageInstructions: args.triage_instructions,
            });
            const dropped = !args.enabled && triageQueue ? triageQueue.drop(link.id) : 0;
            return {
              status: "updated",
              link_id: link.id,
              project: found.project.slug,
              chat: found.conversation?.title ?? link.conversationId,
              monitoring: link.autoTriage,
              triage_instructions: link.triageInstructions,
              dropped_pending_messages: dropped,
              window_minutes: windowMinutes,
            };
          };

          const links = conversationService.listProjectLinks().filter((l) => l.link.conversationId);

          if (args.link_id) {
            const found = links.find((l) => l.link.id === args.link_id);
            if (!found) throw new Error(`Link not found: ${args.link_id}. Call list_monitored_chats first.`);
            return applyToLink(found);
          }

          if (args.enabled) {
            // Links the chat if needed; for an existing link it only switches monitoring on.
            const outcome = await requireLinkService().requestLink({
              chatQuery: args.chat_query,
              projectQuery: args.project_query,
              platform: args.platform,
              conversationId: args.conversation_id,
              projectSlug: args.project_slug,
              autoTriage: true,
              notes: args.triage_instructions ?? null,
              sourceConversationId: ctx.conversationId ?? null,
            });
            const formatted = formatLinkOutcome(outcome, ctx);
            return outcome.status === "linked"
              ? { ...formatted, monitoring: true, window_minutes: windowMinutes }
              : formatted;
          }

          // Switching off: only chats that are monitored right now can match.
          let candidates = links.filter((l) => l.link.autoTriage && l.conversation);
          if (args.project_slug) {
            candidates = candidates.filter((l) => l.project.slug === args.project_slug);
          } else if (args.project_query) {
            const q = args.project_query;
            candidates = candidates.filter(
              (l) => Math.max(scoreText(q, l.project.slug), scoreText(q, l.project.name)) >= 60
            );
          }
          if (args.conversation_id) {
            candidates = candidates.filter((l) => l.link.conversationId === args.conversation_id);
          } else if (args.chat_query) {
            const q = args.chat_query;
            const scored = candidates
              .map((l) => ({ l, score: scoreText(q, l.conversation!.title) }))
              .filter((x) => x.score >= 45)
              .sort((a, b) => b.score - a.score);
            const exact = scored.filter((x) => x.score >= 95);
            candidates = (exact.length > 0 ? exact : scored).map((x) => x.l);
          } else if (!args.project_slug && !args.project_query) {
            throw new Error("Provide link_id, chat_query or conversation_id to choose which chat to stop monitoring.");
          }

          if (candidates.length === 1) return applyToLink(candidates[0]);

          const option = (l: (typeof links)[number]) => ({
            link_id: l.link.id,
            project: l.project.slug,
            platform: l.conversation ? (platformOfSource(l.conversation.source) ?? l.conversation.source) : null,
            chat: l.conversation?.title ?? l.link.conversationId,
          });
          if (candidates.length === 0) {
            return {
              status: "not_found",
              hint: "No monitored chat matches. These are the chats monitored now:",
              monitored_chats: links.filter((l) => l.link.autoTriage).map(option),
            };
          }
          return {
            status: "needs_choice",
            options: candidates.map(option),
            instruction: "Several monitored chats match: ask Edoardo which one, then call again with its link_id.",
          };
        },
      }),

      defineTool({
        name: "run_chat_triage_now",
        category: "conversations",
        kind: "safe_write",
        description:
          "Close the open ~5-minute window of a monitored chat (or of all monitored chats) right away and triage the waiting messages now instead of waiting. Anything useful arrives as the usual private notification with approval buttons.",
        shape: {
          link_id: z
            .string()
            .optional()
            .describe("Link id from list_monitored_chats; omit to run every chat with waiting messages"),
        },
        execute: async (args) => {
          if (!triageService) {
            throw new Error("Triage runs only inside the Toro daemon (npm run dev / npm start).");
          }
          const runs = args.link_id
            ? [await triageService.flushLink(args.link_id)].filter((r) => r !== null)
            : await triageService.flushAll();
          return {
            evaluated_windows: runs.length,
            runs: runs.map((r) => ({
              link_id: r.linkId,
              messages: r.messageCount,
              verdict: r.verdict,
              summary: r.summary || r.reason,
            })),
          };
        },
      }),

      // ===================== TRACKING: BLACKLIST, CONTEXTS, IMPORTANCE RULE =====================
      defineTool({
        name: "set_chat_tracking",
        category: "conversations",
        kind: "safe_write",
        description:
          "Blacklist a Telegram/WhatsApp chat (person or group) or an email sender (platform=email) Edoardo does not want tracked (tracked=false), or track it again (tracked=true). Every chat not blacklisted is tracked: Toro stores its messages, keeps a running context and can alert/propose reminders by Edoardo's importance rule. Blacklisting deletes its stored messages and context and stops monitoring it for projects (links stay as context). Use for 'non tracciare più X', 'ignora il gruppo Y', 'ricomincia a seguire Z'.",
        shape: {
          tracked: z.boolean().describe("false = blacklist (stop tracking); true = remove from the blacklist"),
          chat_query: z.string().optional().describe("Chat/group/person name as Edoardo said it"),
          conversation_id: z.string().optional().describe("Exact conversation id (conv_...) when known"),
          exclusion_id: z.string().optional().describe("Blacklist entry id (excl_...) from list_ignored_chats, for tracked=true"),
          platform: z.enum(["telegram", "whatsapp", "email", "any"]).optional().describe("Only if Edoardo said which app"),
        },
        execute: async (args) => {
          if (args.tracked) {
            const list = conversationService.listExclusions();
            let entry = args.exclusion_id ? list.find((e) => e.id === args.exclusion_id) : undefined;
            if (!entry && args.conversation_id) {
              const c = conversationService.getConversationById(args.conversation_id);
              entry = c ? list.find((e) => e.source === c.source && e.externalId === c.externalId) : undefined;
            }
            if (!entry && args.chat_query) {
              const q = args.chat_query;
              const scored = list
                .map((e) => ({ e, score: scoreText(q, e.title) }))
                .filter((x) => x.score >= 45)
                .sort((a, b) => b.score - a.score);
              if (scored.length > 1 && scored[0].score - scored[1].score < 10) {
                return {
                  status: "needs_choice",
                  options: scored.slice(0, 8).map((x) => ({ exclusion_id: x.e.id, title: x.e.title, source: x.e.source })),
                  instruction: "Several blacklisted chats match: ask Edoardo which one, then call again with its exclusion_id.",
                };
              }
              entry = scored[0]?.e;
            }
            if (!entry) {
              return { status: "not_found", ignored_chats: list.map((e) => ({ exclusion_id: e.id, title: e.title, source: e.source })) };
            }
            conversationService.includeChat(entry.id);
            return { status: "tracked_again", chat: entry.title, note: "Messages deleted when it was blacklisted do not come back." };
          }

          const found = resolveChat({ ...args, sure: true });
          if (found.status !== "found") return found;
          const res = conversationService.excludeChat(found.conversationId);
          return {
            status: res.alreadyExcluded ? "already_ignored" : "ignored",
            exclusion_id: res.exclusion.id,
            chat: res.conversation.title,
            platform: sourceLabel(res.conversation.source),
            deleted_messages: res.deletedMessages,
            monitoring_stopped_for_projects: res.monitoringStopped,
          };
        },
      }),

      defineTool({
        name: "list_ignored_chats",
        category: "conversations",
        kind: "read",
        description: "The chats Edoardo blacklisted (not tracked: no messages stored, no context, no alerts).",
        shape: {},
        execute: async () =>
          conversationService.listExclusions().map((e) => ({
            exclusion_id: e.id,
            title: e.title,
            platform: sourceLabel(e.source),
            chat_type: e.chatType,
            since: e.createdAt,
          })),
      }),

      defineTool({
        name: "get_chat_context",
        category: "conversations",
        kind: "read",
        description:
          "Get Toro's up-to-date running context (short summary) of a single Telegram/WhatsApp chat or email sender (platform=email): what it is about, open topics, decisions, questions for Edoardo, upcoming dates. By default (refresh=true) it syncs the latest Telegram messages (when connected) and folds any new messages into the context before returning (if there are no new messages it returns immediately without an AI call). Pass refresh=false to read only the cached context.",
        shape: {
          chat_query: z.string().optional().describe("Chat/group/person name or username as Edoardo said it"),
          conversation_id: z.string().optional().describe("Exact internal conversation ID (conv_...)"),
          external_chat_id: z.string().optional().describe("Exact Telegram chat ID, WhatsApp JID or email address"),
          platform: z.enum(["telegram", "whatsapp", "email", "any"]).optional().describe("Optional platform filter"),
          refresh: z
            .boolean()
            .optional()
            .describe("Update the context with any new messages before returning (default true)"),
          sync_latest: z
            .boolean()
            .optional()
            .describe("For Telegram chats, pull latest messages live from Telegram before updating (default true)"),
        },
        execute: async (args) => {
          const found = await resolveChatLive(args);
          if (found.status !== "found") return found;
          const conv = conversationService.getConversationById(found.conversationId)!;
          if (conversationService.isExcluded(conv.source, conv.externalId)) {
            return {
              status: "ignored",
              conversationId: conv.id,
              externalId: conv.externalId,
              chat: conv.title,
              note: "Edoardo blacklisted this chat: Toro does not track it.",
            };
          }
          if ((args.refresh ?? true) && chatContextService) {
            const view = await chatContextService.refreshChat(conv.id, {
              syncLatest: args.sync_latest ?? true,
            });
            return { status: "found", ...(view ?? buildChatContextView(conversationService, conv)) };
          }
          return {
            status: "found",
            ...(chatContextService?.getContext(conv.id) ?? buildChatContextView(conversationService, conv)),
          };
        },
      }),

      defineTool({
        name: "update_chat_context",
        category: "conversations",
        kind: "safe_write",
        description:
          "Update the running context of a single Telegram or WhatsApp chat. Pass 'context' text to write/replace (or mode='append' to add to) the stored context directly; omit 'context' to sync the latest messages (on Telegram when connected) and update the context with AI from recent messages (use force=true to rebuild even if no new messages arrived).",
        shape: {
          chat_query: z.string().optional().describe("Chat/group/person name or username"),
          conversation_id: z.string().optional().describe("Exact internal conversation ID (conv_...)"),
          external_chat_id: z.string().optional().describe("Exact Telegram chat ID, WhatsApp JID or email address"),
          platform: z.enum(["telegram", "whatsapp", "email", "any"]).optional().describe("Optional platform filter"),
          context: z
            .string()
            .optional()
            .describe("Explicit context text to save directly. Omit to refresh automatically with AI from messages."),
          mode: z
            .enum(["replace", "append"])
            .optional()
            .describe("When 'context' is provided: replace existing context (default) or append to it"),
          mark_messages_covered: z
            .boolean()
            .optional()
            .describe("When writing explicit 'context': advance the watermark to the newest stored message (default true)"),
          sync_latest: z
            .boolean()
            .optional()
            .describe("When refreshing with AI on Telegram: pull latest messages live from Telegram first (default true)"),
          sync_limit: z
            .number()
            .int()
            .min(1)
            .max(200)
            .optional()
            .describe("Max Telegram messages to sync when sync_latest is true (default 50)"),
          force: z
            .boolean()
            .optional()
            .describe("When refreshing with AI: regenerate from recent messages even if no new messages arrived (default false)"),
          instructions: z
            .string()
            .optional()
            .describe("Optional guidance for the AI when refreshing the context"),
        },
        execute: async (args) => {
          const found = await resolveChatLive({ ...args, sure: args.context !== undefined });
          if (found.status !== "found") return found;
          const conv = conversationService.getConversationById(found.conversationId)!;
          if (conversationService.isExcluded(conv.source, conv.externalId)) {
            return {
              status: "ignored",
              conversationId: conv.id,
              externalId: conv.externalId,
              chat: conv.title,
              note: "Edoardo blacklisted this chat: Toro does not track it.",
            };
          }

          if (args.context !== undefined) {
            const view = chatContextService
              ? await chatContextService.updateChatContext(conv.id, {
                  context: args.context,
                  mode: args.mode ?? "replace",
                  markMessagesCovered: args.mark_messages_covered,
                })
              : (() => {
                  let coversUntil: string | null | undefined = undefined;
                  if (args.mark_messages_covered !== false) {
                    const latestSentAt = conversationService.getLatestMessageSentAt(conv.id);
                    if (latestSentAt) {
                      coversUntil =
                        conv.summaryUntil && conv.summaryUntil > latestSentAt
                          ? conv.summaryUntil
                          : latestSentAt;
                    }
                  }
                  const updated = conversationService.setConversationContext(conv.id, {
                    context: args.context!,
                    mode: args.mode ?? "replace",
                    coversUntil,
                  });
                  return updated ? buildChatContextView(conversationService, updated) : null;
                })();
            return {
              status: "updated",
              updateMode: args.mode ?? "replace",
              ...(view ?? buildChatContextView(conversationService, conv)),
            };
          }

          if (!chatContextService) {
            throw new Error(
              "Chat context AI service is not configured in this server; pass 'context' to update it directly."
            );
          }

          const view = await chatContextService.updateChatContext(conv.id, {
            syncLatest: args.sync_latest ?? true,
            syncLimit: args.sync_limit,
            force: args.force ?? false,
            instructions: args.instructions,
          });
          return {
            status: "updated",
            updateMode: "ai_refresh",
            ...(view ?? buildChatContextView(conversationService, conv)),
          };
        },
      }),

      defineTool({
        name: "list_chat_contexts",
        category: "conversations",
        kind: "read",
        description:
          "Running contexts of the chats updated recently, newest first: use for 'cosa mi sono perso?', 'novità nelle chat?', 'riassunto di oggi'.",
        shape: {
          since_hours: z.number().min(1).max(24 * 90).optional().describe("Only contexts updated in the last N hours (default 24)"),
          limit: z.number().int().min(1).max(50).optional(),
        },
        execute: async (args) => {
          const rows = conversationService.listContextRows({
            sinceHours: args.since_hours ?? 24, limit: args.limit, orderByMessage: true,
          });
          return rows.map(({ conversation: c }) => ({
            conversation_id: c.id,
            title: c.title,
            contact: conversationService.directContact(c),
            platform: sourceLabel(c.source),
            chat_type: c.chatType,
            context: c.summary,
            last_message_at: c.summaryUntil,
          }));
        },
      }),

      defineTool({
        name: "get_importance_rules",
        category: "second_brain",
        kind: "read",
        description:
          "Edoardo's general rule of what is important to him. Every alert, reminder proposal and chat check follows it.",
        shape: {},
        execute: async () => ({ rules: requireRules().get(), custom: requireRules().isCustom() }),
      }),

      defineTool({
        name: "set_importance_rules",
        category: "second_brain",
        kind: "safe_write",
        description:
          "Replace Edoardo's general rule of what is important to him (used by every alert and chat check). To add or remove one point, call get_importance_rules first and send the whole new text, in his words and language. reset=true goes back to the default rule.",
        shape: {
          rules: z.string().optional().describe("The complete new rule text"),
          reset: z.boolean().optional(),
        },
        execute: async (args) => {
          const store = requireRules();
          if (args.reset) return { status: "reset", rules: store.reset() };
          if (!args.rules) throw new Error("Provide rules (the whole new text) or reset=true");
          return { status: "saved", rules: store.set(args.rules) };
        },
      }),

      // ===================== SECOND BRAIN (MEMORIES, REMINDERS, GOALS) =====================
      defineTool({
        name: "list_memories",
        category: "second_brain",
        kind: "read",
        description: "List saved second-brain memories/context notes.",
        shape: {
          category: z.enum(["fact", "preference", "context", "decision", "person", "project"]).optional(),
          project_slug: z.string().optional(),
          pinned_only: z.boolean().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
        execute: async (args, ctx) => {
          const projectId = projectIdOf(codexService, args.project_slug, ctx);
          return memoryService.listMemories({
            category: args.category,
            projectId,
            pinnedOnly: args.pinned_only,
            limit: args.limit ?? 30,
          });
        },
      }),

      defineTool({
        name: "search_memories",
        category: "second_brain",
        kind: "read",
        description: "Search saved second-brain memories and context notes using full-text search.",
        shape: {
          query: z.string().min(1),
          project_slug: z.string().optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
        execute: async (args, ctx) => {
          const projectId = projectIdOf(codexService, args.project_slug, ctx);
          return memoryService.searchMemories(args.query, {
            projectId,
            limit: args.limit ?? 15,
          });
        },
      }),

      defineTool({
        name: "save_memory",
        category: "second_brain",
        kind: "safe_write",
        description:
          "Save a persistent fact, preference, decision, person info, or project context into Toro's second brain (what Toro remembers about Edoardo). When Edoardo asks to write down a note for himself, use create_note instead (his notebook, on his phone).",
        shape: {
          title: z.string().min(1),
          content: z.string().min(1),
          category: z
            .enum(["fact", "preference", "context", "decision", "person", "project"])
            .optional(),
          tags: z.array(z.string()).optional(),
          project_slug: z.string().optional(),
          pinned: z.boolean().optional(),
        },
        execute: async (args, ctx) => {
          const projectId = projectIdOf(codexService, args.project_slug, ctx) ?? null;
          return memoryService.saveMemory({
            title: args.title,
            content: args.content,
            category: (args.category as MemoryCategory) ?? "context",
            tags: args.tags,
            projectId,
            sourceConversationId: ctx.conversationId ?? null,
            pinned: args.pinned,
          });
        },
      }),

      defineTool({
        name: "delete_memory",
        category: "second_brain",
        kind: "safe_write",
        description: "Delete a saved memory by its ID.",
        shape: {
          memory_id: z.string().min(1),
        },
        execute: async (args) => ({ deleted: memoryService.deleteMemory(args.memory_id) }),
      }),

      // ===================== REMINDERS (TODOs) =====================
      ...buildReminderTools({
        reminderService: memoryService.reminders,
        conversationService,
        reminderLists: this.services.reminderLists,
        approvalService,
        codexService,
      }),

      // ===================== NOTES (Edoardo's notebook, synced with the phone) =====================
      ...(this.services.noteService
        ? buildNoteTools({
            noteService: this.services.noteService,
            notebooks: this.services.notebooks,
            codexService,
          })
        : []),

      // ===================== ASK CHATGPT (MCP/API only) =====================
      ...(this.services.chatgptRequests ? buildChatgptTools(this.services.chatgptRequests) : []),

      // ===================== GARMIN (Garmin Connect Personal API, MCP/API only for now) =====================
      ...(this.services.garminService ? buildGarminTools({ garminService: this.services.garminService }) : []),

      defineTool({
        name: "list_goals",
        category: "second_brain",
        kind: "read",
        description: "List personal and project goals.",
        shape: {
          status: z.enum(["active", "paused", "completed", "archived"]).optional(),
          project_slug: z.string().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        },
        execute: async (args, ctx) => {
          const projectId = projectIdOf(codexService, args.project_slug, ctx);
          return memoryService.listGoals({
            status: args.status as GoalStatus | undefined,
            projectId,
            limit: args.limit ?? 30,
          });
        },
      }),

      defineTool({
        name: "create_goal",
        category: "second_brain",
        kind: "safe_write",
        description: "Create a new personal or project goal.",
        shape: {
          title: z.string().min(1),
          description: z.string().optional(),
          priority: z.enum(["low", "medium", "high"]).optional(),
          target_date: z.string().optional(),
          project_slug: z.string().optional(),
        },
        execute: async (args, ctx) => {
          const projectId = projectIdOf(codexService, args.project_slug, ctx) ?? null;
          return memoryService.createGoal({
            title: args.title,
            description: args.description,
            priority: (args.priority as GoalPriority) ?? "medium",
            targetDate: args.target_date ?? null,
            projectId,
          });
        },
      }),

      defineTool({
        name: "update_goal",
        category: "second_brain",
        kind: "safe_write",
        description: "Update a goal's status, priority, description, target_date, or progress_notes.",
        shape: {
          goal_id: z.string().min(1),
          title: z.string().optional(),
          description: z.string().optional(),
          status: z.enum(["active", "paused", "completed", "archived"]).optional(),
          priority: z.enum(["low", "medium", "high"]).optional(),
          target_date: z.string().nullable().optional(),
          progress_notes: z.string().optional(),
        },
        execute: async (args) => {
          const res = memoryService.updateGoal(args.goal_id, {
            title: args.title,
            description: args.description,
            status: args.status as GoalStatus | undefined,
            priority: args.priority as GoalPriority | undefined,
            targetDate: args.target_date,
            progressNotes: args.progress_notes,
          });
          if (!res) throw new Error(`Goal not found: ${args.goal_id}`);
          return res;
        },
      }),

      // ===================== EMAIL (IMAP / SMTP) =====================
      defineTool({
        name: "list_email_accounts",
        category: "email",
        kind: "read",
        description:
          "List all configured IMAP/SMTP email accounts. listening=true: Toro reads new mail as it arrives (alerts, sender contexts, reply drafts); `listener` tells what it did in the last 24 hours.",
        shape: {},
        execute: async () => {
          const status = this.services.emailListener?.status() ?? [];
          return emailService.listAccounts().map((account) => ({
            ...account, listener: status.find((s) => s.accountSlug === account.slug),
          }));
        },
      }),

      defineTool({
        name: "set_email_listening",
        category: "email",
        kind: "safe_write",
        brainOnly: true,
        description:
          "Turn the email listener on or off for one account, only when Edoardo asks. On = from now on Toro reads new mail as it arrives, keeps a short context per sender, alerts him and drafts replies.",
        shape: {
          account_slug: z.string().min(1),
          enabled: z.boolean(),
        },
        execute: async (args) => {
          (this.services.emailListener ?? emailService).setListening(args.account_slug, args.enabled);
          return { account_slug: args.account_slug, listening: args.enabled };
        },
      }),

      defineTool({
        name: "sync_emails",
        category: "email",
        kind: "read",
        description:
          "Fetch latest emails via IMAP for one account_slug or all accounts and update the local cache.",
        shape: {
          account_slug: z.string().optional().describe("Omit to sync all enabled accounts"),
          mailbox: z.string().optional().describe("Default INBOX"),
          limit: z.number().int().min(1).max(100).optional(),
        },
        execute: async (args) => {
          if (args.account_slug) {
            return emailService.syncAccount(args.account_slug, {
              mailbox: args.mailbox ?? "INBOX",
              limit: args.limit ?? 25,
            });
          }
          return emailService.syncAllAccounts(args.limit ?? 25);
        },
      }),

      defineTool({
        name: "list_emails",
        category: "email",
        kind: "read",
        description: "List cached emails across all or one email account (returns headers & snippets; optionally filter by mailbox such as 'INBOX' or 'Sent' and since timestamp).",
        shape: {
          account_slug: z.string().optional(),
          mailbox: z.string().optional().describe("Optional mailbox name filter (e.g. 'INBOX', 'Sent', '[Gmail]/Sent Mail')"),
          unread_only: z.boolean().optional(),
          since: z.string().optional().describe("Optional ISO-8601 lower bound for sentAt"),
          limit: z.number().int().min(1).max(50).optional(),
        },
        execute: async (args) =>
          emailService
            .listEmails({
              accountSlug: args.account_slug,
              mailbox: args.mailbox,
              unreadOnly: args.unread_only,
              since: args.since,
              limit: args.limit ?? 20,
            })
            .map(({ textBody: _body, ...summary }) => summary),
      }),

      defineTool({
        name: "search_emails",
        category: "email",
        kind: "read",
        description: "Full-text search across cached emails (sender, subject, and body).",
        shape: {
          query: z.string().min(1),
          account_slug: z.string().optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
        execute: async (args) =>
          emailService
            .searchEmails(args.query, {
              accountSlug: args.account_slug,
              limit: args.limit ?? 15,
            })
            .map(({ textBody: _body, ...summary }) => summary),
      }),

      defineTool({
        name: "read_email",
        category: "email",
        kind: "read",
        description: "Read the full body and headers of a specific cached email by its email_id.",
        shape: {
          email_id: z.string().min(1),
        },
        execute: async (args) => {
          const email = emailService.readEmail(args.email_id);
          if (!email) throw new Error(`Email not found: ${args.email_id}`);
          return email;
        },
      }),

      defineTool({
        name: "propose_send_email",
        category: "email",
        kind: "permission_required",
        description:
          "Draft an SMTP email with optional attachments and queue it for approval before sending. The body is rewritten in Edoardo's email style unless humanize=false.",
        shape: {
          account_slug: z.string().min(1).describe("Slug of the email account to send from"),
          to: z.string().min(1).describe("Recipient email address(es)"),
          cc: z.string().optional(),
          subject: z.string().min(1),
          text: z.string().min(1).describe("Plain-text email body (humanized into Edoardo's style before preview)"),
          in_reply_to: z.string().optional().describe(
            "messageId of the email this answers. Always set it for a reply, also when rewriting one: the new draft replaces the previous one"
          ),
          attachments: emailToolAttachmentsSchema,
          humanize: z
            .boolean()
            .optional()
            .describe("Rewrite in Edoardo's personal email style before queueing approval (default true). false only for words he dictated"),
          tone_hint: z.string().optional().describe("Optional tone tweak (e.g. 'formale', 'informale')"),
        },
        execute: async (args, ctx) => {
          const humanized =
            messageHumanizer && args.humanize !== false
              ? await messageHumanizer.humanize({
                  text: args.text,
                  platform: "email",
                  recipient: args.to,
                  subject: args.subject,
                  toneHint: args.tone_hint,
                })
              : null;
          const finalText = humanized ? humanized.text : args.text;
          const input: SendEmailInput = {
            accountSlug: args.account_slug,
            to: args.to,
            cc: args.cc,
            subject: args.subject,
            text: finalText,
            inReplyTo: args.in_reply_to,
            attachments: args.attachments?.map((file) => {
              if (typeof file === "string") return file;
              const contentType = file.content_type;
              return "path" in file
                ? { path: file.path, filename: file.filename, contentType }
                : { filename: file.filename, contentBase64: file.content_base64, contentType };
            }),
            ...(humanized
              ? {
                  originalText: args.text,
                  humanized: humanized.changed,
                  register: humanized.register,
                }
              : {}),
          };
          // Words he dictated, and what other clients propose, are never replaced
          const { action, replaced } = ctx.source === "brain" && args.in_reply_to?.trim() && args.humanize !== false
            ? proposeChatEmailReply({ approvalService, conversationService, emailService }, input, ctx.createdPendingActions)
            : { action: emailService.proposeSendEmail(input, ctx.source), replaced: [] };
          ctx.createdPendingActions = ctx.createdPendingActions.filter((row) => !replaced.includes(row.id));
          ctx.createdPendingActions.push(action);
          return {
            status: "pending_confirmation",
            actionId: action.id,
            ...(replaced.length > 0 ? { replacedActionIds: replaced } : {}),
            preview: action.previewText,
            ...(humanized ? { humanized: humanized.changed, register: humanized.register } : {}),
            ...(humanized?.changed ? { originalText: args.text } : {}),
            ...(humanized?.warning ? { styleWarning: humanized.warning } : {}),
          };
        },
      }),

      // ===================== T3 CODE =====================
      ...(this.services.t3Service ? buildT3Tools(this.services.t3Service, approvalService) : []),

      // ===================== CODEX PROJECTS & COMPUTER =====================
      defineTool({
        name: "list_projects",
        category: "codex",
        kind: "read",
        description: "List all registered local coding projects, with the Telegram/WhatsApp chats linked to each.",
        shape: {},
        execute: async () => {
          const links = conversationService.listProjectLinks();
          return codexService.listProjects().map((p) => ({
            ...p,
            linkedChats: links
              .filter((l) => l.project.id === p.id && l.conversation)
              .map((l) => {
                return {
                  linkId: l.link.id,
                  platform: sourceLabel(l.conversation!.source),
                  title: l.conversation!.title,
                  conversationId: l.conversation!.id,
                  externalId: l.conversation!.externalId,
                  autoTriage: l.link.autoTriage,
                  notes: l.link.triageInstructions,
                };
              }),
          }));
        },
      }),

      defineTool({
        name: "register_project",
        category: "codex",
        kind: "safe_write",
        description: "Register a local directory as a named coding project for Codex.",
        shape: {
          slug: z.string().min(1),
          root_path: z.string().min(1),
          name: z.string().optional(),
          description: z.string().optional(),
          default_sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
          default_worktree: z.boolean().optional(),
        },
        execute: async (args) =>
          codexService.registerProject({
            slug: args.slug,
            rootPath: args.root_path,
            name: args.name,
            description: args.description,
            defaultSandbox: args.default_sandbox as CodexSandboxMode | undefined,
            defaultWorktree: args.default_worktree,
          }),
      }),

      defineTool({
        name: "open_project_topic",
        category: "codex",
        kind: "safe_write",
        description:
          "Open (or reuse) the dedicated Telegram subtopic for a project so Edoardo can work on it there. Use from the general chat when Edoardo says he wants to work on a project or open a project topic.",
        shape: {
          project: z.string().min(1).describe("Project name, slug, or folder name under projects dirs"),
          path: z.string().optional().describe("Optional absolute/tilde folder path to register the project"),
        },
        execute: async (args) => {
          const pms = this.services.projectModeService;
          const opener = this.services.openProjectTopic;
          if (!pms || !opener) {
            return { ok: false, error: "Project subtopics are not available in this process." };
          }
          const resolved = pms.resolveProject(args.project, args.path);
          if (resolved.status !== "found") {
            return {
              status: resolved.status,
              options: resolved.options.slice(0, 15).map((o) => ({
                slug: o.slug,
                name: o.name,
                rootPath: o.rootPath,
                registered: o.registered,
              })),
            };
          }
          const opened = await opener(resolved.project);
          if (!opened) {
            return {
              status: "topics_unavailable",
              project: resolved.project.slug,
              hint: "Telegram private-chat topics are not enabled; Edoardo can use /project <name> instead.",
            };
          }
          return {
            status: "opened",
            projectSlug: resolved.project.slug,
            projectName: resolved.project.name,
            newlyRegistered: resolved.newlyRegistered,
            created: opened.created,
            topicName: opened.topicName,
            topicUrl: opened.topicUrl,
          };
        },
      }),

      defineTool({
        name: "list_codex_sessions",
        category: "codex",
        kind: "read",
        description: "List recent Toro workers and Codex chats in registered project folders, including active threads.",
        shape: {
          project_slug: z.string().optional(),
          limit: z.number().int().min(1).max(50).optional(),
        },
        execute: async (args, ctx) =>
          codexService.listSharedSessions({
            projectSlug: ctx.projectScope ? scopedCodexSlug(args.project_slug, ctx) : args.project_slug,
            limit: args.limit ?? 15,
          }),
      }),

      defineTool({
        name: "get_codex_session",
        category: "codex",
        kind: "read",
        description: "Read a Codex session's latest shared turns and its Toro run history with git summaries.",
        shape: {
          session_id: z.string().min(1),
        },
        execute: async (args, ctx) => {
          assertSessionInScope(codexService, args.session_id, ctx);
          const data = await codexService.getSessionWithRuns(args.session_id);
          if (!data) throw new Error(`Codex session not found: ${args.session_id}`);
          return data;
        },
      }),

      defineTool({
        name: "start_codex_session",
        category: "codex",
        kind: "async_task",
        description:
          "Start a new Codex CLI session to edit code, add features, fix bugs in a registered project (set project_slug) OR run commands/tasks directly on Edoardo's computer (set project_slug='host' and optionally cwd).",
        shape: {
          project_slug: z
            .string()
            .optional()
            .describe("Registered project slug, or 'host' for general computer commands"),
          cwd: z.string().optional().describe("Optional explicit directory path"),
          prompt: z.string().min(1).describe("Detailed instructions for Codex"),
          title: z.string().optional(),
          sandbox_mode: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
          use_worktree: z.boolean().optional(),
          attachments: ATTACHMENTS_ARG,
          wait_for_result: z
            .boolean()
            .optional()
            .describe("Wait until Codex finishes before returning (defaults false in Telegram chat, true in MCP)"),
        },
        execute: async (args, ctx) => {
          const slug = scopedCodexSlug(args.project_slug, ctx);
          assertCwdInScope(args.cwd, ctx);
          const label = `${slug}: ${args.title ?? args.prompt.slice(0, 50)}`;
          const shouldWait = args.wait_for_result ?? ctx.source !== "brain";
          const start = (onSessionCreated?: () => void) => codexService.startSession({
            projectSlug: slug,
            cwd: args.cwd,
            prompt: args.prompt,
            title: args.title,
            sandboxMode: args.sandbox_mode as CodexSandboxMode | undefined,
            useWorktree: args.use_worktree,
            attachments: args.attachments,
            onProgress: progressFor(label, ctx),
            onSessionCreated,
          });
          if (shouldWait) return start();

          await runCodexInBackground(label, ctx, start);
          return {
            status: "started_in_background",
            projectSlug: slug,
            message: "Codex session started asynchronously; results will be posted when complete.",
          };
        },
      }),

      defineTool({
        name: "continue_codex_session",
        category: "codex",
        kind: "async_task",
        description:
          "Resume an existing Codex session by session_id to send follow-up instructions in the same conversation thread.",
        shape: {
          session_id: z.string().min(1),
          prompt: z.string().min(1),
          attachments: ATTACHMENTS_ARG,
          wait_for_result: z.boolean().optional(),
        },
        execute: async (args, ctx) => {
          assertSessionInScope(codexService, args.session_id, ctx);
          const label = `resume ${args.session_id}`;
          const shouldWait = args.wait_for_result ?? ctx.source !== "brain";
          const resume = (onRunStarted?: () => void) => codexService.continueSession({
            sessionId: args.session_id,
            prompt: args.prompt,
            attachments: args.attachments,
            onProgress: progressFor(label, ctx),
            onRunStarted,
          });
          if (shouldWait) return resume();

          await runCodexInBackground(label, ctx, resume);
          return {
            status: "resumed_in_background",
            sessionId: args.session_id,
            message: "Codex session resumed asynchronously; results will be posted when complete.",
          };
        },
      }),

      defineTool({
        name: "propose_codex_session",
        category: "codex",
        kind: "permission_required",
        description:
          "Propose starting or resuming a Codex CLI session as a recommended next step (e.g. after reading a work group or email) and ask Edoardo for permission before launching it.",
        shape: {
          project_slug: z
            .string()
            .optional()
            .describe("Registered project slug, or 'host' for general computer commands"),
          session_id: z
            .string()
            .optional()
            .describe("Provide to propose resuming an existing Codex session instead of starting a new one"),
          prompt: z.string().min(1).describe("Detailed task prompt for Codex"),
          title: z.string().optional().describe("Short task title"),
          use_worktree: z.boolean().optional(),
          attachments: ATTACHMENTS_ARG,
        },
        execute: async (args, ctx) => {
          const isResume = Boolean(args.session_id);
          if (isResume) assertSessionInScope(codexService, args.session_id!, ctx);
          const slug = scopedCodexSlug(args.project_slug, ctx);
          const proj = slug !== "host" ? codexService.getProjectBySlug(slug) : null;
          if (!isResume && slug !== "host" && !proj) {
            throw new Error(`Project not found: ${slug}`);
          }
          const attachments = validateAttachmentPaths(args.attachments);
          const attachmentNote =
            attachments.length > 0
              ? `\nAttachments: ${attachments.map((p) => p.split("/").pop()).join(", ")}`
              : "";
          const useWorktree = args.use_worktree ?? proj?.defaultWorktree ?? false;

          const action = approvalService.createPendingAction({
            actionType: isResume ? "continue_codex_session" : "start_codex_session",
            projectId: proj?.id ?? null,
            sourceConversationId: ctx.conversationId ?? null,
            payload: isResume
              ? { sessionId: args.session_id, prompt: args.prompt, attachments }
              : {
                  projectSlug: slug,
                  prompt: args.prompt,
                  title: args.title ?? args.prompt.slice(0, 70),
                  useWorktree,
                  attachments,
                },
            previewText: isResume
              ? `Resume Codex session ${args.session_id}:\n${args.prompt}${attachmentNote}`
              : `Run Codex on ${slug}${useWorktree ? " (worktree)" : ""}: ${args.title ?? args.prompt.slice(0, 70)}\nPrompt: ${args.prompt}${attachmentNote}`,
            requestedBy: ctx.source,
            ttlMinutes: 120,
          });
          ctx.createdPendingActions.push(action);
          return {
            status: "pending_confirmation",
            actionId: action.id,
            preview: action.previewText,
          };
        },
      }),

      defineTool({
        name: "list_pending_actions",
        category: "second_brain",
        kind: "read",
        description: "List all pending actions awaiting Edoardo's approval (Telegram replies, emails, Codex runs, etc.).",
        shape: {
          limit: z.number().int().min(1).max(50).optional(),
        },
        execute: async (args) => approvalService.listPendingActions(args.limit ?? 20).map(withoutAutomationDetails),
      }),

      defineTool({
        name: "approve_pending_action",
        category: "second_brain",
        kind: "safe_write",
        brainOnly: true,
        description:
          "Approve and execute a pending action (by action_id) or an entire batch of proposed next steps (by group_id) when Edoardo explicitly says yes in chat.",
        shape: {
          action_id: z.string().optional().describe("Specific pending action ID (act_...)"),
          group_id: z.string().optional().describe("Group ID (grp_...) to approve all actions in that batch"),
        },
        execute: async (args, ctx) => {
          assertNotAutomation(args);
          // A yes can only be about something Edoardo has already seen, whatever the message being read says
          const asked = args.group_id ? approvalService.listGroupActions(args.group_id).map((row) => row.id) : [args.action_id];
          if (ctx.createdPendingActions.some(({ id }) => asked.includes(id))) {
            throw new Error("Edoardo has not seen this proposal yet: it was made in this turn. End the turn. He decides with its buttons or in his next message.");
          }
          if (args.group_id) {
            return approvalService.approveGroup(args.group_id, ctx.approvalVersions);
          }
          if (args.action_id) {
            const version = ctx.approvalVersions?.get(args.action_id);
            if (ctx.approvalVersions && !version) throw new Error("Review this new proposal before approving it.");
            return approvalService.approveAction(args.action_id, version);
          }
          throw new Error("Provide either action_id or group_id");
        },
      }),

      defineTool({
        name: "reject_pending_action",
        category: "second_brain",
        kind: "safe_write",
        brainOnly: true,
        description:
          "Cancel/dismiss a pending action (by action_id) or batch (by group_id) when Edoardo says no/skip/cancel in chat.",
        shape: {
          action_id: z.string().optional(),
          group_id: z.string().optional(),
        },
        execute: async (args) => {
          assertNotAutomation(args);
          if (args.group_id) {
            return { rejectedCount: approvalService.rejectGroup(args.group_id) };
          }
          if (args.action_id) {
            return approvalService.rejectAction(args.action_id);
          }
          throw new Error("Provide either action_id or group_id");
        },
      }),

      defineTool({
        name: "cancel_codex_session",
        category: "codex",
        kind: "safe_write",
        description: "Cancel a currently running Codex session.",
        shape: {
          session_id: z.string().min(1),
        },
        execute: async (args, ctx) => {
          assertSessionInScope(codexService, args.session_id, ctx);
          return { cancelled: await codexService.cancelSession(args.session_id) };
        },
      }),

      ...(this.services.learning ? [
        defineTool({name:"browser_workflows",category:"second_brain",kind:"read",
          description:"Consulta le procedure e le prove locali, senza avviare il browser.",
          shape:{action:z.enum(["list","inspect","review","compare","preview","metrics"]),input:z.record(z.unknown()).default({})},
          execute:async ({action,input})=>this.services.learning!.command(action,input)}),
        defineTool({name:"propose_browser_workflow",category:"second_brain",kind:"permission_required",
          description:"Proponi una versione da verificare. Solo il proprietario può attivarla.",
          shape:{workflowId:z.string().min(1).max(128),definition:z.record(z.unknown())},
          execute:async args=>this.services.learning!.command("propose",args)}),
      ] : []),
      ...(this.services.browserChat ? [
        defineTool({name:"propose_browser_task",category:"second_brain",kind:"permission_required",
          description:"Proponi un’attività nel browser. Il proprietario deve avviarla separatamente.",
          shape:{goal:z.string().min(1).max(1024)},execute:async ({goal})=>this.services.browserChat!.propose(goal)}),
        defineTool({name:"browser_task_status",category:"second_brain",kind:"read",
          description:"Stato sintetico dell’attività, senza dati privati.",
          shape:{runId:z.string().regex(/^[a-z0-9_-]{1,128}$/i)},execute:async ({runId})=>this.services.browserChat!.redacted(runId)}),
      ] : []),
      ...(this.services.automations ? buildAutomationTools(this.services.automations) : []),

      // ===================== CALENDAR, TASKS & CONTACTS (CalDAV / CardDAV) =====================
      ...buildPersonalDataTools({
        conversationService,
        calendarService: this.services.calendarService,
        contactService: this.services.contactService,
        approvalService,
      }),
    ];
  }
}
