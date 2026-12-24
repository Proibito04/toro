import type { AppConfig } from "../../config/env.js";
import type { ConversationRow } from "../../db/schema.js";
import type { AiProvider } from "../../providers/ai-provider.js";
import type { Logger } from "../../utils/logger.js";
import { errorMessage } from "../../utils/text.js";
import type { ConversationService } from "../conversation.service.js";
import type { EmailService } from "../email.service.js";
import { senderLabel } from "../sender-contact.service.js";
import { checkEntityPreservation, detectLanguage, formatMetricsForPrompt } from "./metrics.js";
import type { StyleAnalyzerService } from "./style-analyzer.service.js";
import type { StyleStoreService } from "./style-store.service.js";
import type {
  HumanizeInput,
  HumanizeResult,
  StylePlatform,
  StyleRegister,
} from "./types.js";

const HUMANIZE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["text", "changed"],
  properties: {
    text: { type: "string" },
    changed: { type: "boolean" },
  },
};

/**
 * Anti-AI-slop rules inspired by blader/humanizer & harshaneel/humanize,
 * tailored specifically for Italian + English personal chat & email.
 */
const ANTI_AI_SLOP_RULES = [
  "ANTI-AI-SLOP GUARDRAILS (strictly obey):",
  "- Never mention AI, assistant, Toro, or Codex.",
  "- Strip generic AI filler & clichés: 'Certamente!', 'Assolutamente!', 'Ottima domanda!', 'Fammi sapere se hai bisogno di altro!', 'Non esitare a contattarmi', 'Spero che questo ti sia utile', 'I hope this finds you well', 'Happy to help!', 'Let me know if you need anything else!', 'Feel free to reach out!'.",
  "- Do NOT use em-dashes (—) or en-dashes (–) in casual chat; do NOT add markdown headings or bullet lists to short chat replies.",
  "- Do NOT pad short messages with polite fluff or artificial symmetry.",
  "- Match the EXACT language of the draft/conversation (Italian stays Italian, English stays English, natural tech code-switching allowed if Edoardo does it).",
  "- LEARN STYLE, NEVER COPY ERRORS (CRITICAL): Mirror Edoardo's voice, directness, brevity, rhythm, casing, punctuation, and emoji habits—NEVER imitate typos, spelling mistakes, broken grammar, or non-native Italian-to-English calques from the reference examples. When writing in English, produce clean, idiomatic, grammatically correct everyday English in Edoardo's concise direct voice (avoid both broken English AND stiff/academic AI words like 'delve', 'leverage', 'underscore', 'furthermore').",
  "- FACTUAL PRESERVATION (CRITICAL): keep EVERY date, time, number, price, URL, email address, @mention, filename, code symbol, and commitment 100% accurate. Never invent information not present in the draft.",
].join("\n");

const PURE_LINK_OR_CODE_RE = /^(https?:\/\/\S+|```[\s\S]*```|`[^`]+`)$/i;

/**
 * Sits in front of every outgoing AI message (Telegram, WhatsApp, Email, Codex handoff, Alerts drafts)
 * and rewrites it into Edoardo's authentic personal voice using:
 *   1. Global + Register + Per-Chat distilled Style Profiles + deterministic metrics
 *   2. Live per-chat + durable FTS few-shot exemplars of Edoardo's real replies
 *   3. PRELUDE/CIPHER edit corrections from Edoardo's past Telegram edits
 *   4. Deterministic entity-preservation guardrails (fail-open so sending is never blocked)
 */
export class MessageHumanizerService {
  private firstHarvestTimer: NodeJS.Timeout | null = null;
  private harvestTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfig,
    readonly store: StyleStoreService,
    readonly analyzer: StyleAnalyzerService,
    private readonly conversationService: ConversationService,
    private readonly aiProvider: AiProvider,
    private readonly logger: Logger,
    private readonly emailService?: EmailService
  ) {}

  isEnabled(): boolean {
    return this.config.STYLE_HUMANIZER_ENABLED;
  }

  /** Starts periodic background harvesting of authentic outgoing messages before 90-day retention runs. */
  start(): void {
    if (this.harvestTimer || !this.config.STYLE_AUTO_HARVEST_ENABLED) return;
    // Initial gentle harvest shortly after startup
    const harvest = (syncSentEmail: boolean) => {
      this.harvestNow({ syncSentEmail }).catch((err) =>
        this.logger.warn({ err }, "[style] background harvest failed; the next one tries again"));
    };
    this.firstHarvestTimer = setTimeout(() => harvest(false), 20_000);
    this.firstHarvestTimer.unref?.();

    this.harvestTimer = setInterval(() => harvest(true), this.config.STYLE_HARVEST_INTERVAL_MS);
    this.harvestTimer.unref?.();
    this.logger.info(
      `[style] auto-harvester started (every ${Math.round(this.config.STYLE_HARVEST_INTERVAL_MS / 60_000)}m)`
    );
  }

  stop(): void {
    if (this.firstHarvestTimer) {
      clearTimeout(this.firstHarvestTimer);
      this.firstHarvestTimer = null;
    }
    if (this.harvestTimer) {
      clearInterval(this.harvestTimer);
      this.harvestTimer = null;
    }
  }

  /** Harvests authentic messages from SQLite (+ optionally syncs IMAP Sent folders) into durable style_examples. */
  async harvestNow(options?: {
    syncSentEmail?: boolean;
    chatLimit?: number;
    emailLimit?: number;
  }): Promise<{
    sentSync: Array<{ accountSlug: string; syncedCount: number; mailbox: string; error?: string }>;
    chatInserted: number;
    chatSkipped: number;
    emailInserted: number;
    emailSkipped: number;
  }> {
    let sentSync: Array<{ accountSlug: string; syncedCount: number; mailbox: string; error?: string }> = [];
    if (options?.syncSentEmail && this.emailService && this.emailService.listAccounts().length > 0) {
      try {
        sentSync = await this.emailService.syncSentEmails({ limit: options.emailLimit ?? 80 });
      } catch (err) {
        this.logger.warn({ err }, "[style] failed syncing Sent emails during harvest");
      }
    }

    const res = this.store.harvestFromDatabase(this.conversationService, this.emailService, {
      chatLimit: options?.chatLimit,
      emailLimit: options?.emailLimit,
    });
    if (options?.syncSentEmail) this.emailService?.pruneOldEmails();
    if (res.chatInserted > 0 || res.emailInserted > 0) {
      this.logger.info(
        { chatInserted: res.chatInserted, emailInserted: res.emailInserted },
        "[style] harvested new authentic writing examples"
      );
    }
    return { sentSync, ...res };
  }

  /**
   * Rewrites an outgoing AI draft in Edoardo's personal style.
   * Always fails open: on disabled, pure-URL/code, error, or entity-loss fallback, returns the original draft safely.
   */
  async humanize(input: HumanizeInput): Promise<HumanizeResult> {
    const originalText = input.text.trim();
    const conv = this.resolveConversation(input);
    const register = this.resolveRegister(input, conv);

    if (
      !this.isEnabled() ||
      input.skip ||
      !originalText ||
      PURE_LINK_OR_CODE_RE.test(originalText)
    ) {
      return {
        text: originalText,
        originalText,
        changed: false,
        skipped: true,
        platform: input.platform,
        register,
        usedProfileScopes: [],
        usedExampleCount: 0,
        usedCorrectionCount: 0,
      };
    }

    const contact = conv ? this.conversationService.directContact(conv) : undefined;
    const draftLanguage = detectLanguage(originalText);

    // 1. Gather hierarchical Style Profiles (global -> register -> conversation -> contact)
    const profiles = [
      this.store.getProfile("global", "default"),
      this.store.getProfile("register", register),
      conv ? this.store.getProfile("conversation", conv.id) : null,
      contact ? this.store.getProfile("contact", contact.id) : null,
    ].filter((p): p is NonNullable<typeof p> => p !== null);

    const usedProfileScopes = profiles.map((p) => `${p.scopeType}:${p.scopeId}`);

    // Pick the most specific deterministic metrics available
    const bestMetrics =
      [...profiles].reverse().find((p) => p.metrics && p.metrics.sampleCount >= 5)?.metrics ??
      profiles[0]?.metrics ??
      null;

    // 2. Gather real few-shot examples (live DB pairs from this exact chat + durable style_examples)
    const rawLivePairs =
      conv && input.platform !== "email"
        ? this.conversationService.getReplyPairs({
            conversationId: conv.id,
            minChars: 8,
            limit: 12,
          }).pairs
        : [];
    // Prefer same-language replies in bilingual chats
    const liveChatPairs =
      draftLanguage === "it" || draftLanguage === "en"
        ? [
            ...rawLivePairs.filter((p) => {
              const lang = detectLanguage(p.myReply);
              return lang === draftLanguage || lang === "mixed";
            }),
            ...rawLivePairs.filter((p) => {
              const lang = detectLanguage(p.myReply);
              return lang !== draftLanguage && lang !== "mixed";
            }),
          ]
        : rawLivePairs;

    const queryText = [input.subject, originalText].filter(Boolean).join(" ").slice(0, 300);
    const storedExamples = this.store.selectFewShotExamples({
      platform: input.platform,
      register,
      conversationId: conv?.id ?? null,
      contactId: contact?.id ?? null,
      language: draftLanguage,
      queryText,
      limit: 10,
    });

    // Deduplicate combined few-shots (prioritizing exact-chat live pairs first, then durable archive)
    const fewShots: Array<{ context: string; reply: string; label: string }> = [];
    const seenReplies = new Set<string>();
    for (const p of liveChatPairs) {
      const key = p.myReply.trim().toLowerCase();
      if (seenReplies.has(key)) continue;
      seenReplies.add(key);
      fewShots.push({
        context: p.contextText,
        reply: p.myReply,
        label: `same chat "${p.chatTitle}"`,
      });
      if (fewShots.length >= 6) break;
    }
    for (const ex of storedExamples) {
      if (fewShots.length >= 10) break;
      const key = ex.myReply.trim().toLowerCase();
      if (seenReplies.has(key)) continue;
      seenReplies.add(key);
      fewShots.push({
        context: ex.contextText,
        reply: ex.myReply,
        label: ex.conversationId && conv && ex.conversationId === conv.id
          ? `same chat "${ex.chatTitle}"`
          : `${ex.platform}/${ex.register}${ex.chatTitle ? ` · ${ex.chatTitle}` : ""}`,
      });
    }

    // 3. Gather recent live thread messages for immediate conversational tone
    const liveThread =
      conv && input.platform !== "email"
        ? this.conversationService
            .getMessages(conv.id, 6)
            .map((m) => {
              const who = m.role === "user" ? "Edoardo (me)" : (senderLabel(m) ?? "member");
              return `- ${who}: ${m.content.replace(/\n/g, " ").slice(0, 220)}`;
            })
        : [];

    // 4. Gather relevant PRELUDE/CIPHER edit corrections
    const corrections = this.store.getRelevantCorrections({
      platform: input.platform,
      register,
      conversationId: conv?.id ?? null,
      limit: 4,
    });

    // 5. Build prompt
    const profileSections = profiles
      .filter((p) => p.profileText.trim())
      .map((p) => `[${p.scopeType}:${p.scopeId}${p.manualOverride ? " (manual rule)" : ""}]\n${p.profileText.trim()}`);

    const systemPrompt = [
      "You are Edoardo's personal message humanizer inside Toro.",
      "Your ONLY job is to rewrite the drafted outgoing message so it sounds 100% like Edoardo actually typed it himself for this exact recipient and platform.",
      "",
      ANTI_AI_SLOP_RULES,
      "",
      "STYLE PRIORITY ORDER (most specific wins):",
      "1. Real examples from the SAME chat & recent edit corrections from Edoardo.",
      "2. Per-chat / per-register Voice Spec & deterministic metrics below.",
      "3. Global Voice Spec.",
      "If the draft is already completely natural in Edoardo's voice, keep changes minimal (or return it unchanged with changed=false).",
      "Return ONLY JSON: { \"text\": \"...\", \"changed\": true|false }.",
    ].join("\n");

    const promptParts: string[] = [
      `Target channel: ${input.platform} | Register: ${register} | Draft language: ${draftLanguage}`,
      ...(draftLanguage === "en"
        ? ["English note: keep Edoardo's direct, concise voice and tone, but write clean, natural, grammatically correct English (do not copy any grammar/spelling slips from examples)."]
        : []),
      ...(conv ? [`Chat: "${conv.title}" (${conv.chatType})`] : input.chatTitle ? [`Chat: "${input.chatTitle}"`] : []),
      ...(input.recipient ? [`Recipient: ${input.recipient}`] : []),
      ...(input.subject ? [`Email subject: ${input.subject}`] : []),
      ...(input.toneHint ? [`Extra tone hint from Edoardo: ${input.toneHint}`] : []),
      ...(input.variationHint ? [`Variation request: ${input.variationHint}`] : []),
    ];

    if (profileSections.length > 0) {
      promptParts.push("", "=== EDOARDO'S VOICE SPEC ===", profileSections.join("\n\n"));
    }

    if (bestMetrics) {
      promptParts.push("", "=== MEASURED WRITING METRICS ===", formatMetricsForPrompt(bestMetrics));
    }

    if (corrections.length > 0) {
      promptParts.push(
        "",
        "=== LEARNED FROM EDOARDO'S PAST EDITS (follow strictly) ===",
        ...corrections.map((c, i) => {
          const pref = c.inferredPreference ? ` => Rule: ${c.inferredPreference}` : "";
          return `${i + 1}. AI drafted: "${c.humanizedDraft.slice(0, 180)}" -> Edoardo changed to: "${c.finalText.slice(0, 180)}"${pref}`;
        })
      );
    }

    if (fewShots.length > 0) {
      promptParts.push(
        "",
        "=== AUTHENTIC EXAMPLES WRITTEN BY EDOARDO (mirror this exact voice, casing, punctuation & brevity) ===",
        ...fewShots.map((ex, i) => {
          const ctx = ex.context ? `  Context: ${ex.context.replace(/\n/g, " | ").slice(0, 180)}\n` : "";
          return `#${i + 1} (${ex.label}):\n${ctx}  Edoardo: ${ex.reply.slice(0, 450)}`;
        })
      );
    }

    if (liveThread.length > 0) {
      promptParts.push("", "=== LATEST MESSAGES IN THIS CHAT ===", ...liveThread);
    }

    promptParts.push(
      "",
      "=== DRAFT TO REWRITE IN EDOARDO'S VOICE ===",
      originalText
    );

    try {
      const out = await this.aiProvider.completeStructured<{ text: string; changed: boolean }>({
        systemPrompt,
        userPrompt: promptParts.join("\n"),
        jsonSchema: HUMANIZE_JSON_SCHEMA,
        schemaName: "humanize_outgoing_message",
        model: this.config.STYLE_MODEL,
        // An email draft can carry words of whoever wrote the email
        untrusted: input.platform === "email",
        timeoutMs: 60_000,
      });

      const rewritten = (out.text ?? "").trim();
      if (!rewritten) {
        return {
          text: originalText,
          originalText,
          changed: false,
          skipped: false,
          platform: input.platform,
          register,
          usedProfileScopes,
          usedExampleCount: fewShots.length,
          usedCorrectionCount: corrections.length,
          warning: "Humanizer returned empty output; kept original draft.",
        };
      }

      // Deterministic guardrail check: ensure URLs, emails, @mentions, numbers/times survived intact
      const check = checkEntityPreservation(originalText, rewritten);
      if (!check.ok) {
        this.logger.warn(
          { missing: check.missing, platform: input.platform, register },
          "[style] humanizer dropped protected entities; falling back to original draft"
        );
        return {
          text: originalText,
          originalText,
          changed: false,
          skipped: false,
          platform: input.platform,
          register,
          usedProfileScopes,
          usedExampleCount: fewShots.length,
          usedCorrectionCount: corrections.length,
          warning: `Kept original draft because protected details were altered: ${check.missing.join(", ")}`,
        };
      }

      return {
        text: rewritten,
        originalText,
        changed: rewritten !== originalText,
        skipped: false,
        platform: input.platform,
        register,
        usedProfileScopes,
        usedExampleCount: fewShots.length,
        usedCorrectionCount: corrections.length,
      };
    } catch (err) {
      this.logger.warn({ err, platform: input.platform, register }, "[style] humanizer failed; failing open with original draft");
      return {
        text: originalText,
        originalText,
        changed: false,
        skipped: false,
        platform: input.platform,
        register,
        usedProfileScopes,
        usedExampleCount: fewShots.length,
        usedCorrectionCount: corrections.length,
        warning: errorMessage(err),
      };
    }
  }

  /**
   * Records Edoardo's manual edit of a proposed message into `style_corrections`
   * and triggers asynchronous PRELUDE/CIPHER preference inference.
   */
  recordEdit(input: {
    platform: StylePlatform;
    register?: StyleRegister;
    conversationId?: string | null;
    chatTitle?: string;
    contextSummary?: string;
    rawDraft: string;
    humanizedDraft: string;
    finalText: string;
    inferAsync?: boolean;
  }) {
    const conv = input.conversationId
      ? this.conversationService.getConversationById(input.conversationId)
      : null;
    const register =
      input.register ??
      (input.platform === "email"
        ? this.store.classifyEmailRegister(input.finalText)
        : conv
          ? this.store.classifyChatRegister(this.conversationService, conv)
          : "casual_dm");

    const row = this.store.recordCorrection({
      platform: input.platform,
      register,
      conversationId: conv?.id ?? input.conversationId ?? null,
      chatTitle: input.chatTitle || conv?.title || "",
      contextSummary: input.contextSummary ?? "",
      rawDraft: input.rawDraft,
      humanizedDraft: input.humanizedDraft,
      finalText: input.finalText,
    });

    // Also add Edoardo's final edited reply as an authentic style example!
    if (input.finalText.trim().length >= 8) {
      try {
        this.store.addExample({
          platform: input.platform,
          register,
          chatType: input.platform === "email" ? "email" : conv?.chatType === "dm" ? "dm" : "group",
          conversationId: conv?.id ?? input.conversationId ?? null,
          chatTitle: input.chatTitle || conv?.title || "",
          contextText: input.contextSummary ?? "",
          myReply: input.finalText.trim(),
          origin: "db_harvest",
          sentAt: row.createdAt,
        });
      } catch {
        // ignore duplicate/empty errors
      }
    }

    if (input.inferAsync !== false && input.humanizedDraft.trim() !== input.finalText.trim()) {
      void this.analyzer.inferCorrectionPreference(row.id);
    }

    return row;
  }

  private resolveConversation(input: HumanizeInput): ConversationRow | null {
    if (input.conversationId) {
      return this.conversationService.getConversationById(input.conversationId);
    }
    if (input.externalChatId && input.platform !== "email") {
      const source = input.platform === "whatsapp" ? "whatsapp" : "telegram_user";
      return this.conversationService.getConversationByExternalId(source, input.externalChatId);
    }
    return null;
  }

  resolveRegister(input: HumanizeInput, conv: ConversationRow | null): StyleRegister {
    if (input.register) return input.register;
    if (input.platform === "email") {
      return this.store.classifyEmailRegister(input.text);
    }
    if (conv) {
      return this.store.classifyChatRegister(this.conversationService, conv);
    }
    const isGroup = input.chatType === "group" || input.chatType === "supergroup";
    return isGroup ? "casual_group" : "casual_dm";
  }
}
