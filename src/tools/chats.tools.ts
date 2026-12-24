import { z } from "zod";
import type { ConversationRow } from "../db/schema.js";
import type { ApprovalService } from "../services/approval.service.js";
import { buildChatContextView, type ChatContextService } from "../services/chat-context.service.js";
import type { ConversationService, ConversationSource } from "../services/conversation.service.js";
import type { ImportanceRulesStore } from "../services/importance-rules.js";
import { platformLabel, platformOfSource, scoreText, sourceLabel, type LinkService } from "../services/link.service.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import type { TelegramUserService } from "../services/telegram-user.service.js";
import { whatsAppAttachmentSummary, withoutMediaKeys } from "../services/whatsapp-media.js";
import type { WhatsAppService } from "../services/whatsapp.service.js";
import { pickChat } from "./chat-match.js";
import { defineTool, type ToolDefinition } from "./define.js";

export interface ChatToolServices {
  conversationService: ConversationService;
  approvalService: ApprovalService;
  telegramUserService?: TelegramUserService;
  whatsappService?: WhatsAppService;
  messageHumanizer?: MessageHumanizerService;
}

/** Who a message goes to, for its approval. The model's own name for an address Toro does not know never stands alone. */
function recipientLabel(chat: ConversationRow | null, address: string, claimed?: string): string {
  const name = (text?: string) => text?.replace(/\s+/g, " ").trim();
  return name(chat?.title) || (name(claimed) ? `${name(claimed)} · ${address}` : address);
}

export function buildChatTools(services: ChatToolServices): ToolDefinition[] {
  const { conversationService, approvalService, telegramUserService, whatsappService, messageHumanizer } = services;

  return [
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
  ];
}

export function buildConversationTools(conversationService: ConversationService): ToolDefinition[] {
  return [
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
  ];
}

export interface ChatContextToolServices {
  conversationService: ConversationService;
  telegramUserService?: TelegramUserService;
  linkService?: LinkService;
  importanceRules?: ImportanceRulesStore;
  chatContextService?: ChatContextService;
}

export function buildChatContextTools(services: ChatContextToolServices): ToolDefinition[] {
  const { conversationService, telegramUserService, linkService, importanceRules, chatContextService } = services;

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

  return [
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
  ];
}
