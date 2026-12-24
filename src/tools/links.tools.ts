import { z } from "zod";
import type { CodexService } from "../services/codex.service.js";
import { rankChatsByNormalized, scoreText } from "../services/chat-match.js";
import type { ConversationService } from "../services/conversation.service.js";
import {
  describeLinkRequestForAi,
  platformLabel,
  platformOfSource,
  type LinkOutcome,
  type LinkService,
} from "../services/link.service.js";
import { describeMonitoredChats, type TriageQueueStore } from "../services/triage-queue.js";
import type { TriageService } from "../services/triage.service.js";
import { defineTool, type ToolDefinition, type ToolExecutionContext } from "./define.js";

export interface LinkToolServices {
  conversationService: ConversationService;
  codexService: CodexService;
  linkService?: LinkService;
  triageService?: TriageService;
  triageQueue?: TriageQueueStore;
}

export function buildLinkTools(services: LinkToolServices): ToolDefinition[] {
  const { conversationService, codexService, linkService, triageService } = services;
  const triageQueue = services.triageQueue ?? triageService?.queue;

  const requireTriageQueue = (): TriageQueueStore => {
    if (!triageQueue) throw new Error("Chat monitoring is not configured in this server.");
    return triageQueue;
  };

  const requireLinkService = (): LinkService => {
    if (!linkService) throw new Error("Chat/project linking is not configured in this server.");
    return linkService;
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
          const scored = rankChatsByNormalized(
            candidates,
            args.chat_query,
            (l) => ({ title: l.conversation!.title }),
            { minScore: 45 }
          );
          const exact = scored.filter((x) => x.score >= 95);
          candidates = (exact.length > 0 ? exact : scored).map((x) => x.item);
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
  ];
}
