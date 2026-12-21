import { z } from "zod";
import type { ChatType, ConversationService, ConversationSource } from "../services/conversation.service.js";
import type { EmailService } from "../services/email.service.js";
import { platformLabel, platformOfSource, scoreText, type LinkService } from "../services/link.service.js";
import { whatsAppAttachmentSummary } from "../services/whatsapp-media.js";
import { defineTool, type ToolDefinition } from "./define.js";

/** `{ attachment }` for a WhatsApp message with a file, else nothing. */
function attachmentOf(metadataJson: string | null): { attachment?: ReturnType<typeof whatsAppAttachmentSummary> } {
  const attachment = whatsAppAttachmentSummary(metadataJson);
  return attachment ? { attachment } : {};
}

export interface MessageToolServices {
  conversationService: ConversationService;
  emailService: EmailService;
  linkService?: LinkService;
}

function resolveChatQueryToIds(
  conversationService: ConversationService,
  linkService: LinkService | undefined,
  query: string,
  sources?: ConversationSource[]
): {
  matchedIds: string[];
  ambiguous?: Array<{ conversation_id: string; platform: string; title: string; chat_type: string }>;
} {
  const plat =
    sources && sources.length === 1
      ? sources[0] === "telegram_user"
        ? "telegram"
        : sources[0] === "whatsapp"
          ? "whatsapp"
          : "any"
      : "any";

  const candidates = linkService
    ? linkService.findChatCandidates(query, plat)
    : conversationService
        .listConversations({ limit: 5000 })
        .map((c) => {
          const p = platformOfSource(c.source);
          if (!p) return null;
          if (plat !== "any" && p !== plat) return null;
          if (conversationService.isExcluded(c.source, c.externalId)) return null;
          const raw = query.trim();
          let score = Math.max(scoreText(raw, c.title), scoreText(raw, c.username ?? ""));
          if (c.externalId.toLowerCase() === raw.toLowerCase()) score = 100;
          if (score <= 0) return null;
          return {
            conversationId: c.id,
            platform: p,
            externalId: c.externalId,
            title: c.title,
            chatType: c.chatType,
            score,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null)
        .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
        .slice(0, 8);

  if (candidates.length === 0) return { matchedIds: [] };
  const exact = candidates.filter((c) => c.score >= 95);
  if (exact.length === 1) return { matchedIds: [exact[0].conversationId] };
  if (candidates.length === 1) return { matchedIds: [candidates[0].conversationId] };

  // If top match clearly dominates, pick it; otherwise include top exact/high matches and report options
  if (candidates[0].score - candidates[1].score >= 25) {
    return { matchedIds: [candidates[0].conversationId] };
  }

  return {
    matchedIds: (exact.length > 0 ? exact : candidates.slice(0, 3)).map((c) => c.conversationId),
    ambiguous: candidates.slice(0, 6).map((c) => ({
      conversation_id: c.conversationId,
      platform: platformLabel(c.platform),
      title: c.title,
      chat_type: c.chatType,
    })),
  };
}

export function buildMessageTools(services: MessageToolServices): ToolDefinition[] {
  const { conversationService, emailService, linkService } = services;

  return [
    defineTool({
      name: "read_messages",
      category: "conversations",
      kind: "read",
      compactOutput: true,
      description:
        "Read multiple messages across one, several, or all Telegram and WhatsApp chats in a single call, with date range, role ('user' = Edoardo's own messages, 'member' = others), chat type, contact, cursor pagination, and optional per-chat grouping. Automatically skips blacklisted chats. WhatsApp messages with a file carry `attachment`; download_whatsapp_attachment fetches it.",
      shape: {
        conversation_ids: z
          .array(z.string().min(1))
          .max(25)
          .optional()
          .describe("Specific internal conversation IDs (conv_...) to read"),
        chat_queries: z
          .array(z.string().min(1))
          .max(15)
          .optional()
          .describe("Fuzzy chat/group/person names to resolve across Telegram and WhatsApp"),
        sources: z
          .array(z.enum(["telegram_user", "whatsapp", "telegram_bot", "api", "mcp", "codex"]))
          .optional()
          .describe("Platform filter (defaults to ['telegram_user', 'whatsapp'])"),
        chat_types: z
          .array(z.enum(["dm", "group", "supergroup", "channel"]))
          .optional()
          .describe("Optional filter by chat type"),
        role: z
          .enum(["all", "user", "member"])
          .optional()
          .describe("'user' = only Edoardo's sent messages, 'member' = only incoming, 'all' = both (default)"),
        exclude_toro_sent: z
          .boolean()
          .optional()
          .describe("Exclude messages sent by Toro itself (useful when sampling Edoardo's authentic writing)"),
        contact_id: z.string().optional().describe("Filter to messages involving a saved CardDAV contact_id"),
        since: z.string().optional().describe("ISO-8601 lower bound for sentAt (inclusive)"),
        until: z.string().optional().describe("ISO-8601 upper bound for sentAt (inclusive)"),
        cursor: z.string().optional().describe("Pagination cursor returned as nextCursor from a previous call"),
        group_by_chat: z
          .boolean()
          .optional()
          .describe("Group returned messages chronologically per chat (default false)"),
        limit: z.number().int().min(1).max(200).optional().describe("Max messages to return (default 50, max 200)"),
        per_chat_limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max messages per chat when group_by_chat=true"),
        compact: z
          .boolean()
          .optional()
          .describe("Trim long messages (>400 chars) and omit extra metadata for tight context windows"),
      },
      execute: async (args) => {
        const resolvedIds = new Set<string>(args.conversation_ids ?? []);
        const unresolvedQueries: string[] = [];
        const ambiguousQueries: Record<
          string,
          Array<{ conversation_id: string; platform: string; title: string; chat_type: string }>
        > = {};

        for (const q of args.chat_queries ?? []) {
          const res = resolveChatQueryToIds(
            conversationService,
            linkService,
            q,
            args.sources as ConversationSource[] | undefined
          );
          if (res.matchedIds.length === 0) {
            unresolvedQueries.push(q);
          } else {
            for (const id of res.matchedIds) resolvedIds.add(id);
            if (res.ambiguous) ambiguousQueries[q] = res.ambiguous;
          }
        }

        // If the caller explicitly asked for chat_queries and NONE resolved, return empty instead of whole DB
        if (
          (args.chat_queries?.length ?? 0) > 0 &&
          (args.conversation_ids?.length ?? 0) === 0 &&
          resolvedIds.size === 0
        ) {
          return {
            messages: [],
            totalReturned: 0,
            nextCursor: null,
            hasMore: false,
            unresolvedQueries,
          };
        }

        const result = conversationService.queryMessages({
          conversationIds: resolvedIds.size > 0 ? [...resolvedIds] : undefined,
          sources: args.sources as ConversationSource[] | undefined,
          chatTypes: args.chat_types as ChatType[] | undefined,
          role: args.role ?? "all",
          excludeToroSent: args.exclude_toro_sent ?? false,
          contactId: args.contact_id,
          since: args.since,
          until: args.until,
          cursor: args.cursor,
          groupByChat: args.group_by_chat ?? false,
          limit: args.limit ?? 50,
          perChatLimit: args.per_chat_limit,
        });

        const shrink = <T extends { content: string }>(m: T): T =>
          args.compact && m.content.length > 400
            ? { ...m, content: `${m.content.slice(0, 400)}…` }
            : m;

        return {
          ...(args.group_by_chat && result.chats
            ? {
                chats: result.chats.map((c) => ({
                  ...c,
                  messages: c.messages.map(shrink),
                })),
              }
            : { messages: result.messages.map(shrink) }),
          totalReturned: result.totalReturned,
          nextCursor: result.nextCursor,
          hasMore: result.hasMore,
          ...(unresolvedQueries.length > 0 ? { unresolvedQueries } : {}),
          ...(Object.keys(ambiguousQueries).length > 0 ? { ambiguousQueries } : {}),
        };
      },
    }),

    defineTool({
      name: "get_message_context",
      category: "conversations",
      kind: "read",
      compactOutput: true,
      description:
        "Fetch surrounding messages (before and after) for up to 20 message IDs in a single call. Useful after search_conversations, alerts, or reminders to see the full exchange around each hit.",
      shape: {
        message_ids: z.array(z.string().min(1)).min(1).max(20).describe("Internal message IDs (msg_...)"),
        before: z.number().int().min(0).max(30).optional().describe("Messages before each target (default 5)"),
        after: z.number().int().min(0).max(30).optional().describe("Messages after each target (default 5)"),
      },
      execute: async (args) => {
        const windows = conversationService.getMessageWindows(args.message_ids, {
          before: args.before ?? 5,
          after: args.after ?? 5,
        });
        return {
          count: windows.length,
          windows: windows.map((w) => ({
            messageId: w.messageId,
            conversation: w.conversation,
            before: w.before.map((m) => ({
              id: m.id,
              role: m.role,
              senderName: m.senderName,
              ...(m.contact ? { contact: m.contact } : {}),
              content: m.content,
              sentAt: m.sentAt,
            })),
            target: {
              id: w.target.id,
              role: w.target.role,
              senderName: w.target.senderName,
              ...(w.target.contact ? { contact: w.target.contact } : {}),
              content: w.target.content,
              sentAt: w.target.sentAt,
              ...attachmentOf(w.target.metadataJson),
            },
            after: w.after.map((m) => ({
              id: m.id,
              role: m.role,
              senderName: m.senderName,
              ...(m.contact ? { contact: m.contact } : {}),
              content: m.content,
              sentAt: m.sentAt,
            })),
          })),
        };
      },
    }),

    defineTool({
      name: "read_reply_pairs",
      category: "conversations",
      kind: "read",
      compactOutput: true,
      description:
        "Read authentic (incoming message context -> Edoardo's reply) pairs from personal Telegram/WhatsApp chats. Coalesces consecutive bubbles, excludes Toro-sent replies, media placeholders, and blacklisted chats. Ideal for learning or matching Edoardo's writing style.",
      shape: {
        conversation_id: z.string().optional().describe("Exact internal conversation ID (conv_...)"),
        chat_query: z.string().optional().describe("Fuzzy chat/group/person name to focus on one conversation"),
        source: z.enum(["all", "telegram_user", "whatsapp"]).optional(),
        chat_type: z.enum(["all", "dm", "group"]).optional(),
        query: z.string().optional().describe("Optional FTS keyword filter for topically similar replies"),
        min_chars: z.number().int().min(1).max(500).optional().describe("Minimum reply length (default 15)"),
        since: z.string().optional(),
        until: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional().describe("Max pairs to return (default 30)"),
        cursor: z.string().optional(),
      },
      execute: async (args) => {
        let conversationId = args.conversation_id;
        if (!conversationId && args.chat_query) {
          const sources: ConversationSource[] | undefined =
            args.source && args.source !== "all" ? [args.source] : undefined;
          const res = resolveChatQueryToIds(conversationService, linkService, args.chat_query, sources);
          if (res.matchedIds.length === 0) {
            return { pairs: [], totalReturned: 0, nextCursor: null, hasMore: false, notFound: args.chat_query };
          }
          conversationId = res.matchedIds[0];
        }

        return conversationService.getReplyPairs({
          conversationId,
          source: args.source ?? "all",
          chatType: args.chat_type ?? "all",
          query: args.query,
          minChars: args.min_chars ?? 15,
          since: args.since,
          until: args.until,
          limit: args.limit ?? 30,
          cursor: args.cursor,
        });
      },
    }),

    defineTool({
      name: "read_emails_batch",
      category: "email",
      kind: "read",
      compactOutput: true,
      description:
        "Read full bodies and headers of multiple cached emails (up to 20 email_ids) in a single call.",
      shape: {
        email_ids: z.array(z.string().min(1)).min(1).max(20).describe("Cached email IDs (mail_...)"),
        max_body_chars: z
          .number()
          .int()
          .min(100)
          .max(50000)
          .optional()
          .describe("Optional max body characters per email"),
      },
      execute: async (args) => {
        const emails = emailService.readEmailsBatch(args.email_ids, {
          maxBodyChars: args.max_body_chars,
        });
        return { count: emails.length, emails };
      },
    }),
  ];
}
