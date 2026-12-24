import type { AiProvider } from "../../providers/ai-provider.js";
import type { Logger } from "../../utils/logger.js";
import { computeLinguisticMetrics, formatMetricsForPrompt } from "./metrics.js";
import type { StyleStoreService } from "./style-store.service.js";
import {
  ALL_STYLE_REGISTERS,
  type StyleProfileView,
  type StyleRegister,
  type StyleScopeType,
} from "./types.js";

const PROFILE_DISTILL_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["profile_text"],
  properties: {
    profile_text: { type: "string" },
  },
};

const EDIT_PREFERENCE_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["preference"],
  properties: {
    preference: { type: "string" },
  },
};

const NEUTRALIZE_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["neutral_draft"],
  properties: {
    neutral_draft: { type: "string" },
  },
};

export interface AnalyzeSummary {
  updatedProfiles: Array<{
    scopeType: StyleScopeType;
    scopeId: string;
    sampleCount: number;
    skippedManualOverride: boolean;
  }>;
  skippedScopes: string[];
}

export interface HoldoutEvalItem {
  register: StyleRegister;
  chatTitle: string;
  contextText: string;
  neutralDraft: string;
  humanizedDraft: string;
  realEdoardo: string;
}

/**
 * Analyzes Edoardo's authentic message corpus (`style_examples`) to build durable,
 * evidence-backed Style Profiles (StylePrism + Voice Spec approach) and learns
 * latent preferences from his Telegram draft edits (PRELUDE / CIPHER pattern).
 */
export class StyleAnalyzerService {
  constructor(
    private readonly store: StyleStoreService,
    private readonly aiProvider: AiProvider,
    private readonly logger: Logger,
    private readonly modelOverride?: string
  ) {}

  /** Computes deterministic metrics and distills a structured style profile for one scope. */
  async analyzeScope(input: {
    scopeType: StyleScopeType;
    scopeId: string;
    force?: boolean;
    skipLlm?: boolean;
  }): Promise<{ profile: StyleProfileView | null; skippedManualOverride: boolean }> {
    const examples =
      input.scopeType === "global"
        ? this.store.listExamples({ limit: 1500 })
        : input.scopeType === "register"
          ? this.store.listExamples({ register: input.scopeId as StyleRegister, limit: 1000 })
          : input.scopeType === "conversation"
            ? this.store.listExamples({ conversationId: input.scopeId, limit: 300 })
            : this.store.listExamples({ contactId: input.scopeId, limit: 300 });

    if (examples.length === 0) {
      return { profile: null, skippedManualOverride: false };
    }

    // For global/register scopes, balance samples round-robin across chats so one very active
    // conversation doesn't drown out all other chats in the same register.
    const balancedForMetrics =
      input.scopeType === "global" || input.scopeType === "register"
        ? this.balanceAcrossChats(examples, 500)
        : examples;

    const metrics = computeLinguisticMetrics(balancedForMetrics.map((e) => e.myReply));
    const existing = this.store.getProfile(input.scopeType, input.scopeId);

    // Always refresh deterministic metrics; respect manualOverride on profileText unless force=true
    if (existing?.manualOverride && !input.force) {
      const updated = this.store.upsertProfile({
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        metrics,
        sampleCount: examples.length,
      });
      return { profile: updated, skippedManualOverride: true };
    }

    if (input.skipLlm || examples.length < 3) {
      const updated = this.store.upsertProfile({
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        metrics,
        sampleCount: examples.length,
      });
      return { profile: updated, skippedManualOverride: false };
    }

    // Stratified bilingual sample from the chat-balanced pool
    const sampled = this.stratifiedBilingualSample(balancedForMetrics, 50);
    const sampleBlock = sampled
      .map((ex, idx) => {
        const ctx = ex.contextText ? `  [context: ${ex.contextText.replace(/\n/g, " | ").slice(0, 140)}]\n` : "";
        return `#${idx + 1} (${ex.platform}/${ex.register}/${ex.language}${ex.chatTitle ? ` · ${ex.chatTitle}` : ""}):\n${ctx}  Edoardo: ${ex.myReply.slice(0, 450)}`;
      })
      .join("\n");

    const corrections =
      input.scopeType === "conversation"
        ? this.store.getRelevantCorrections({
            platform: (examples[0].platform as "whatsapp" | "telegram" | "email") ?? "telegram",
            register: examples[0].register as StyleRegister,
            conversationId: input.scopeId,
            limit: 6,
          })
        : this.store.listCorrections(8);

    const correctionBlock =
      corrections.length > 0
        ? [
            "",
            "Recent edits where Edoardo corrected AI drafts:",
            ...corrections.map(
              (c) =>
                `- [${c.register}] Draft: "${c.humanizedDraft.slice(0, 160)}" -> Edoardo wrote: "${c.finalText.slice(0, 160)}"${c.inferredPreference ? ` (Rule: ${c.inferredPreference})` : ""}`
            ),
          ].join("\n")
        : "";

    const scopeDesc =
      input.scopeType === "global"
        ? "Edoardo's overall personal writing voice across chats and emails"
        : input.scopeType === "register"
          ? `Edoardo's writing style specifically in register "${input.scopeId}"`
          : `Edoardo's writing style specifically in conversation "${examples[0].chatTitle || input.scopeId}" (${examples[0].platform}, ${examples[0].register})`;

    const systemPrompt = [
      "You are a computational linguist and stylometry specialist building a concise, actionable Voice Spec for an LLM message rewriter.",
      "Analyze Edoardo's authentic messages and deterministic stats below. Extract ONLY evidenced habits—never invent traits.",
      "Structure `profile_text` (max ~1100 characters, plain bullet points) covering:",
      "1. Tone & directness (warmth, formality, tu vs Lei, humor/dryness, how he agrees or pushes back).",
      "2. Rhythm & length (typical sentence length, single vs multi-line bursts, compactness).",
      "3. Mechanics & punctuation (capitalization, trailing periods, commas, ellipsis, exclamation/question marks).",
      "4. Lexical fingerprints (real recurring Italian/English words, discourse markers, openers, closers, code-switching).",
      "5. Emoji policy (exact frequency and which ones he actually uses vs avoids).",
      "6. Explicit DO NOT list (specific AI patterns or phrasing that would immediately sound unlike him).",
      "BILINGUAL & CLEAN-ENGLISH RULE: Edoardo is a native Italian speaker who also writes in English. If both Italian and English samples appear, note any language-specific habits cleanly. NEVER codify English grammar mistakes, missing articles, spelling typos, or Italian-to-English calques as style traits—capture his voice/tone/brevity/structure, NOT his language errors.",
      "Keep it crisp, concrete, and directly usable as instructions for rewriting messages.",
    ].join("\n");

    const userPrompt = [
      `Target scope: ${scopeDesc}`,
      "",
      formatMetricsForPrompt(metrics),
      correctionBlock,
      "",
      `Authentic samples (${sampled.length} of ${examples.length}):`,
      sampleBlock,
    ].join("\n");

    const out = await this.aiProvider.completeStructured<{ profile_text: string }>({
      systemPrompt,
      userPrompt,
      jsonSchema: PROFILE_DISTILL_SCHEMA,
      schemaName: "style_profile_distill",
      model: this.modelOverride,
      timeoutMs: 120_000,
      // The samples quote what other people wrote to Edoardo
      untrusted: [...sampled, ...corrections].some((e) => e.platform === "email"),
    });

    // Edoardo may have written the profile himself during the call. Not even `force` was about that text.
    const current = this.store.getProfile(input.scopeType, input.scopeId);
    if (current?.manualOverride && (!input.force || current.profileText !== existing?.profileText)) {
      const updated = this.store.upsertProfile({
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        metrics,
        sampleCount: examples.length,
      });
      return { profile: updated, skippedManualOverride: true };
    }

    const profileText = out.profile_text.trim().slice(0, 2500);
    const saved = this.store.upsertProfile({
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      profileText,
      metrics,
      sampleCount: examples.length,
      manualOverride: false,
    });
    return { profile: saved, skippedManualOverride: false };
  }

  /** Analyzes global profile, all populated registers, and top active conversations. */
  async analyzeAll(options?: {
    force?: boolean;
    skipLlm?: boolean;
    includeConversations?: boolean;
    minConversationSamples?: number;
  }): Promise<AnalyzeSummary> {
    const updatedProfiles: AnalyzeSummary["updatedProfiles"] = [];
    const skippedScopes: string[] = [];

    const run = async (scopeType: StyleScopeType, scopeId: string) => {
      try {
        const res = await this.analyzeScope({
          scopeType,
          scopeId,
          force: options?.force,
          skipLlm: options?.skipLlm,
        });
        if (res.profile) {
          updatedProfiles.push({
            scopeType,
            scopeId,
            sampleCount: res.profile.sampleCount,
            skippedManualOverride: res.skippedManualOverride,
          });
        } else {
          skippedScopes.push(`${scopeType}:${scopeId}`);
        }
      } catch (err) {
        this.logger.warn({ err, scopeType, scopeId }, "Style profile analysis failed for scope");
        skippedScopes.push(`${scopeType}:${scopeId} (error)`);
      }
    };

    await run("global", "default");
    for (const reg of ALL_STYLE_REGISTERS) {
      await run("register", reg);
    }

    if (options?.includeConversations !== false) {
      const activeConvs = this.store.listActiveStyleConversations(
        options?.minConversationSamples ?? 8,
        15
      );
      for (const c of activeConvs) {
        await run("conversation", c.conversationId);
      }
    }

    return { updatedProfiles, skippedScopes };
  }

  /**
   * PRELUDE / CIPHER pattern: infers a reusable 1-sentence preference rule from
   * how Edoardo edited a drafted reply before sending it.
   */
  async inferCorrectionPreference(correctionId: string): Promise<string | null> {
    const row = this.store.getCorrection(correctionId);
    if (!row) return null;
    if (row.humanizedDraft.trim() === row.finalText.trim()) return null;

    try {
      const out = await this.aiProvider.completeStructured<{ preference: string }>({
        systemPrompt: [
          "Compare the AI-drafted outgoing message against the edited version Edoardo actually sent.",
          "Infer ONE concrete, reusable writing-style preference rule (1-2 short sentences max) explaining what Edoardo prefers in this context (e.g., shorter, lowercase start, drop trailing period, less formal opener, avoid filler closing, direct wording).",
          "Focus purely on reusable style/tone/phrasing habits, not one-off factual edits.",
        ].join("\n"),
        userPrompt: [
          `Platform: ${row.platform} | Register: ${row.register}${row.chatTitle ? ` | Chat: "${row.chatTitle}"` : ""}`,
          ...(row.contextSummary ? [`Context: ${row.contextSummary}`] : []),
          `AI draft: """${row.humanizedDraft}"""`,
          `Edoardo's final edit: """${row.finalText}"""`,
        ].join("\n"),
        jsonSchema: EDIT_PREFERENCE_SCHEMA,
        schemaName: "style_edit_preference",
        model: this.modelOverride,
        timeoutMs: 60_000,
        untrusted: row.platform === "email",
      });

      const pref = out.preference.trim().slice(0, 400);
      if (pref) {
        this.store.setCorrectionPreference(correctionId, pref);
        return pref;
      }
      return null;
    } catch (err) {
      this.logger.warn({ err, correctionId }, "Could not infer edit preference");
      return null;
    }
  }

  /**
   * Holdout evaluation: picks real examples from Edoardo's archive, generates robotic/neutral
   * AI drafts conveying the same meaning, runs the provided humanize callback, and returns
   * side-by-side comparisons against Edoardo's real messages.
   */
  async evaluateHoldout(
    humanizeFn: (input: {
      text: string;
      platform: "whatsapp" | "telegram" | "email";
      register: StyleRegister;
      conversationId?: string | null;
      chatTitle?: string | null;
    }) => Promise<{ text: string }>,
    options?: { register?: StyleRegister; count?: number }
  ): Promise<HoldoutEvalItem[]> {
    const count = Math.max(1, Math.min(options?.count ?? 10, 30));
    const pool = this.store.listExamples({
      register: options?.register,
      limit: 200,
    });
    const eligible = pool.filter((e) => e.myReply.length >= 25 && e.myReply.length <= 600);
    const chosen = this.stratifiedSample(eligible, count);
    const results: HoldoutEvalItem[] = [];

    for (const ex of chosen) {
      const neutral = await this.aiProvider.completeStructured<{ neutral_draft: string }>({
        systemPrompt:
          "Rewrite the message below as a polite, generic, slightly formal default AI assistant draft preserving the exact same factual meaning and language, so we can test a personal style humanizer on it.",
        userPrompt: [
          `Platform: ${ex.platform} (${ex.register})`,
          ...(ex.contextText ? [`Context:\n${ex.contextText}`] : []),
          `Original message:\n${ex.myReply}`,
        ].join("\n"),
        jsonSchema: NEUTRALIZE_SCHEMA,
        schemaName: "style_eval_neutralize",
        model: this.modelOverride,
        timeoutMs: 60_000,
        untrusted: ex.platform === "email",
      });

      const neutralDraft = neutral.neutral_draft.trim();
      const humanized = await humanizeFn({
        text: neutralDraft,
        platform: ex.platform as "whatsapp" | "telegram" | "email",
        register: ex.register as StyleRegister,
        conversationId: ex.conversationId,
        chatTitle: ex.chatTitle,
      });

      results.push({
        register: ex.register as StyleRegister,
        chatTitle: ex.chatTitle,
        contextText: ex.contextText,
        neutralDraft,
        humanizedDraft: humanized.text,
        realEdoardo: ex.myReply,
      });
    }

    return results;
  }

  private balanceAcrossChats<T extends { chatTitle: string; register: string }>(
    items: T[],
    target: number
  ): T[] {
    const buckets = new Map<string, T[]>();
    for (const item of items) {
      const key = `${item.register}|${item.chatTitle.trim().toLowerCase() || "unknown"}`;
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      list.push(item);
    }
    const queues = [...buckets.values()];
    const out: T[] = [];
    let idx = 0;
    while (out.length < target) {
      let added = false;
      for (const q of queues) {
        if (idx < q.length) {
          out.push(q[idx]);
          added = true;
          if (out.length >= target) break;
        }
      }
      if (!added) break;
      idx++;
    }
    return out;
  }

  private stratifiedSample<T extends { myReply: string }>(items: T[], target: number): T[] {
    if (items.length <= target) return items;
    const step = items.length / target;
    const picked: T[] = [];
    for (let i = 0; i < target; i++) {
      picked.push(items[Math.min(items.length - 1, Math.floor(i * step))]);
    }
    return picked;
  }

  private stratifiedBilingualSample<T extends { myReply: string; language: string }>(
    items: T[],
    target: number
  ): T[] {
    if (items.length <= target) return items;
    const it = items.filter((e) => e.language === "it");
    const en = items.filter((e) => e.language === "en");
    const other = items.filter((e) => e.language !== "it" && e.language !== "en");
    if (it.length >= 3 && en.length >= 3) {
      const enQuota = Math.min(en.length, Math.max(8, Math.round(target * 0.35)));
      const otherQuota = Math.min(other.length, Math.round(target * 0.1));
      const itQuota = Math.max(1, target - enQuota - otherQuota);
      return [
        ...this.stratifiedSample(it, itQuota),
        ...this.stratifiedSample(en, enQuota),
        ...this.stratifiedSample(other, otherQuota),
      ].slice(0, target);
    }
    return this.stratifiedSample(items, target);
  }
}
