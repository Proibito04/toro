import { z } from "zod";
import type { ConversationService } from "../services/conversation.service.js";
import type { MessageHumanizerService } from "../services/style/message-humanizer.service.js";
import {
  ALL_STYLE_REGISTERS,
  type StylePlatform,
  type StyleRegister,
  type StyleScopeType,
} from "../services/style/types.js";
import { defineTool, type ToolDefinition } from "./define.js";

export interface StyleToolServices {
  messageHumanizer: MessageHumanizerService;
  conversationService: ConversationService;
}

const REGISTER_ENUM = z.enum(ALL_STYLE_REGISTERS as unknown as [StyleRegister, ...StyleRegister[]]);

export function buildStyleTools(services: StyleToolServices): ToolDefinition[] {
  const { messageHumanizer, conversationService } = services;

  return [
    defineTool({
      name: "humanize_message",
      category: "conversations",
      kind: "read",
      description:
        "Rewrite a drafted outgoing message in Edoardo's personal writing style (matching his tone, length, casing, punctuation, emoji habits, and real past replies for that chat/register) while keeping every fact, date, time, URL, and number intact.",
      shape: {
        text: z.string().min(1).describe("Draft message text to rewrite in Edoardo's style"),
        platform: z
          .enum(["telegram", "whatsapp", "email"])
          .optional()
          .describe("Target channel (default 'whatsapp' or inferred from conversation_id)"),
        conversation_id: z.string().optional().describe("Target internal conversation_id (conv_...) for per-chat style matching"),
        external_chat_id: z.string().optional().describe("Target Telegram chat id or WhatsApp JID"),
        chat_title: z.string().optional().describe("Optional chat or recipient title"),
        recipient: z.string().optional().describe("Optional email recipient"),
        subject: z.string().optional().describe("Optional email subject"),
        register: REGISTER_ENUM.optional().describe("Explicit register override (casual_dm, casual_group, work_dm, work_group, email_informal, email_formal)"),
        tone_hint: z.string().optional().describe("Optional extra instruction (e.g. 'un po\\' più formale', 'super breve')"),
      },
      execute: async (args) => {
        let platform: StylePlatform = (args.platform as StylePlatform | undefined) ?? "whatsapp";
        if (!args.platform && args.conversation_id) {
          const conv = conversationService.getConversationById(args.conversation_id);
          if (conv?.source === "telegram_user") platform = "telegram";
          else if (conv?.source === "whatsapp") platform = "whatsapp";
          else if (conv?.source === "email") platform = "email";
        }
        return messageHumanizer.humanize({
          text: args.text,
          platform,
          conversationId: args.conversation_id,
          externalChatId: args.external_chat_id,
          chatTitle: args.chat_title,
          recipient: args.recipient,
          subject: args.subject,
          register: args.register,
          toneHint: args.tone_hint,
        });
      },
    }),

    defineTool({
      name: "get_style_profile",
      category: "second_brain",
      kind: "read",
      description:
        "Inspect Edoardo's learned personal writing-style profiles (global, per register, or per conversation), deterministic writing stats, and counts of stored examples and edit corrections.",
      shape: {
        scope_type: z.enum(["global", "register", "conversation", "contact"]).optional(),
        scope_id: z.string().optional().describe("e.g. 'default', 'casual_dm', 'work_group', or a conversation_id"),
      },
      execute: async (args) => {
        const stats = messageHumanizer.store.getStats();
        if (args.scope_type) {
          const scopeId = args.scope_id ?? (args.scope_type === "global" ? "default" : "");
          if (scopeId) {
            const profile = messageHumanizer.store.getProfile(args.scope_type as StyleScopeType, scopeId);
            return { enabled: messageHumanizer.isEnabled(), profile, stats };
          }
          return {
            enabled: messageHumanizer.isEnabled(),
            profiles: messageHumanizer.store.listProfiles(args.scope_type as StyleScopeType),
            stats,
          };
        }
        return {
          enabled: messageHumanizer.isEnabled(),
          profiles: messageHumanizer.store.listProfiles(),
          stats,
        };
      },
    }),

    defineTool({
      name: "update_style_profile",
      category: "second_brain",
      kind: "safe_write",
      description:
        "Save or update Edoardo's personal writing-style instructions for a scope (global, register, or conversation). Marks manual_override=true so automatic refreshes preserve his rules; pass reset=true to allow automatic re-analysis again.",
      shape: {
        scope_type: z
          .enum(["global", "register", "conversation", "contact"])
          .optional()
          .describe("Default 'global'"),
        scope_id: z
          .string()
          .optional()
          .describe("Default 'default' for global, or register name / conversation_id"),
        profile_text: z.string().optional().describe("Complete style rules text to save"),
        reset: z.boolean().optional().describe("true = clear manual override so auto-analysis can regenerate it"),
      },
      execute: async (args) => {
        const scopeType = (args.scope_type ?? "global") as StyleScopeType;
        const scopeId = args.scope_id ?? (scopeType === "global" ? "default" : "");
        if (!scopeId) {
          throw new Error("Provide scope_id when scope_type is not 'global'.");
        }
        if (args.reset) {
          const cleared = messageHumanizer.store.resetManualOverride(scopeType, scopeId);
          return { status: "reset", scopeType, scopeId, cleared };
        }
        if (!args.profile_text?.trim()) {
          throw new Error("Provide profile_text or reset=true.");
        }
        const saved = messageHumanizer.store.upsertProfile({
          scopeType,
          scopeId,
          profileText: args.profile_text.trim().slice(0, 2500),
          manualOverride: true,
        });
        return { status: "saved", profile: saved };
      },
    }),

    defineTool({
      name: "refresh_style_profile",
      category: "second_brain",
      kind: "safe_write",
      description:
        "Harvest Edoardo's latest authentic sent messages from SQLite (and optionally IMAP Sent emails) into the durable style archive, then recompute linguistic stats and distill updated style profiles.",
      shape: {
        sync_sent_email: z.boolean().optional().describe("Also pull fresh Sent emails over IMAP (default false)"),
        scope_type: z.enum(["global", "register", "conversation"]).optional(),
        scope_id: z.string().optional(),
        force: z.boolean().optional().describe("Overwrite manually edited profiles too (default false)"),
      },
      execute: async (args) => {
        const harvest = await messageHumanizer.harvestNow({
          syncSentEmail: args.sync_sent_email ?? false,
        });
        if (args.scope_type) {
          const scopeId = args.scope_id ?? (args.scope_type === "global" ? "default" : "");
          if (!scopeId) throw new Error("Provide scope_id when scope_type is not 'global'.");
          const single = await messageHumanizer.analyzer.analyzeScope({
            scopeType: args.scope_type,
            scopeId,
            force: args.force ?? false,
          });
          return { harvest, profile: single.profile, skippedManualOverride: single.skippedManualOverride };
        }
        const analysis = await messageHumanizer.analyzer.analyzeAll({
          force: args.force ?? false,
        });
        return { harvest, analysis, stats: messageHumanizer.store.getStats() };
      },
    }),
  ];
}
