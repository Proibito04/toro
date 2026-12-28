import crypto from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { ToroDatabase } from "../../db/client.js";
import {
  styleCorrections,
  styleExamples,
  styleProfiles,
  type ConversationRow,
  type StyleCorrectionRow,
  type StyleExampleRow,
  type StyleProfileRow,
} from "../../db/schema.js";
import { toSafeFtsQuery } from "../../db/fts.js";
import { newId, nowIso, safeJsonParse } from "../../utils/ids.js";
import type { ConversationService } from "../conversation.service.js";
import type { EmailService } from "../email.service.js";
import { detectLanguage, stripEmailQuotesAndSignature } from "./metrics.js";
import type {
  LinguisticMetrics,
  StyleExampleInput,
  StyleLanguage,
  StylePlatform,
  StyleProfileView,
  StyleRegister,
  StyleScopeType,
  StyleStats,
} from "./types.js";

const FORMAL_EMAIL_RE =
  /\b(gentile|egregio|spett\.?le|cordiali saluti|distinti saluti|porgo|alla cortese attenzione|dear (mr|ms|dr|sir|madam)|sincerely|best regards|kind regards)\b/i;

const WORK_HINT_RE =
  /\b(work|lavoro|dev|team|project|progetto|client[ei]?|ufficio|studio|lab|backend|frontend|deploy|bug|issue|ticket|sprint|meeting|call)\b/i;

function hashExample(input: {
  platform: string;
  register: string;
  chatTitle: string;
  contextText: string;
  myReply: string;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      [
        input.platform,
        input.register,
        input.chatTitle.trim().toLowerCase(),
        input.contextText.trim().slice(0, 300),
        input.myReply.trim(),
      ].join("\n---\n")
    )
    .digest("hex");
}

function toProfileView(row: StyleProfileRow): StyleProfileView {
  const parsed = safeJsonParse<Partial<LinguisticMetrics>>(row.metricsJson, {});
  const metrics: LinguisticMetrics | null =
    typeof parsed.sampleCount === "number" ? (parsed as LinguisticMetrics) : null;
  return {
    id: row.id,
    scopeType: row.scopeType as StyleScopeType,
    scopeId: row.scopeId,
    profileText: row.profileText,
    metrics,
    sampleCount: row.sampleCount,
    manualOverride: row.manualOverride,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Durable SQLite repository for Edoardo's personal writing style:
 * - `style_profiles`: global, per-register, and per-chat style rules + deterministic metrics
 * - `style_examples`: FTS5-indexed archive of authentic writing samples (immune to 90-day retention)
 * - `style_corrections`: PRELUDE/CIPHER edit-feedback log
 */
export class StyleStoreService {
  constructor(private readonly database: ToroDatabase) {}

  // ===================== PROFILES =====================

  getProfile(scopeType: StyleScopeType, scopeId: string): StyleProfileView | null {
    const row = this.database.db
      .select()
      .from(styleProfiles)
      .where(and(eq(styleProfiles.scopeType, scopeType), eq(styleProfiles.scopeId, scopeId)))
      .get();
    return row ? toProfileView(row) : null;
  }

  listProfiles(scopeType?: StyleScopeType): StyleProfileView[] {
    const rows = scopeType
      ? this.database.db
          .select()
          .from(styleProfiles)
          .where(eq(styleProfiles.scopeType, scopeType))
          .orderBy(desc(styleProfiles.updatedAt))
          .all()
      : this.database.db.select().from(styleProfiles).orderBy(desc(styleProfiles.updatedAt)).all();
    return rows.map(toProfileView);
  }

  upsertProfile(input: {
    scopeType: StyleScopeType;
    scopeId: string;
    profileText?: string;
    metrics?: LinguisticMetrics | null;
    sampleCount?: number;
    manualOverride?: boolean;
  }): StyleProfileView {
    const existing = this.database.db
      .select()
      .from(styleProfiles)
      .where(and(eq(styleProfiles.scopeType, input.scopeType), eq(styleProfiles.scopeId, input.scopeId)))
      .get();
    const ts = nowIso();

    if (existing) {
      this.database.db
        .update(styleProfiles)
        .set({
          profileText: input.profileText !== undefined ? input.profileText : existing.profileText,
          metricsJson: input.metrics !== undefined ? JSON.stringify(input.metrics ?? {}) : existing.metricsJson,
          sampleCount: input.sampleCount !== undefined ? input.sampleCount : existing.sampleCount,
          manualOverride: input.manualOverride !== undefined ? input.manualOverride : existing.manualOverride,
          updatedAt: ts,
        })
        .where(eq(styleProfiles.id, existing.id))
        .run();
      return this.getProfile(input.scopeType, input.scopeId)!;
    }

    const row: StyleProfileRow = {
      id: newId("stprof"),
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      profileText: input.profileText ?? "",
      metricsJson: JSON.stringify(input.metrics ?? {}),
      sampleCount: input.sampleCount ?? 0,
      manualOverride: input.manualOverride ?? false,
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(styleProfiles).values(row).run();
    return toProfileView(row);
  }

  resetManualOverride(scopeType: StyleScopeType, scopeId: string): boolean {
    const res = this.database.db
      .update(styleProfiles)
      .set({ manualOverride: false, updatedAt: nowIso() })
      .where(and(eq(styleProfiles.scopeType, scopeType), eq(styleProfiles.scopeId, scopeId)))
      .run();
    return res.changes > 0;
  }

  // ===================== EXAMPLES =====================

  addExample(input: StyleExampleInput): { example: StyleExampleRow; inserted: boolean } {
    const myReply = input.myReply.trim();
    if (!myReply) {
      throw new Error("Style example myReply cannot be empty.");
    }
    const chatTitle = (input.chatTitle ?? "").trim();
    const contextText = (input.contextText ?? "").trim();
    const contentHash = hashExample({
      platform: input.platform,
      register: input.register,
      chatTitle,
      contextText,
      myReply,
    });

    const existing = this.database.db
      .select()
      .from(styleExamples)
      .where(eq(styleExamples.contentHash, contentHash))
      .get();
    if (existing) {
      // Backfill conversationId/contactId if now known
      if ((!existing.conversationId && input.conversationId) || (!existing.contactId && input.contactId)) {
        this.database.db
          .update(styleExamples)
          .set({
            conversationId: existing.conversationId ?? input.conversationId ?? null,
            contactId: existing.contactId ?? input.contactId ?? null,
          })
          .where(eq(styleExamples.id, existing.id))
          .run();
      }
      return { example: existing, inserted: false };
    }

    // The same reply harvested again: retention may have deleted its context, or its chat joined a project
    const again = input.conversationId ? this.database.db
      .select()
      .from(styleExamples)
      .where(and(eq(styleExamples.conversationId, input.conversationId), eq(styleExamples.sentAt, input.sentAt),
        eq(styleExamples.myReply, myReply)))
      .get() : undefined;
    if (again) {
      if (again.register === input.register) return { example: again, inserted: false };
      const updated = { register: input.register, contentHash: hashExample({ ...again, register: input.register }) };
      // The original context may differ from today's input after retention.
      const duplicate = updated.contentHash !== contentHash && this.database.db.select().from(styleExamples)
        .where(eq(styleExamples.contentHash, updated.contentHash)).get();
      if (duplicate) return { example: duplicate, inserted: false };
      this.database.db.update(styleExamples).set(updated).where(eq(styleExamples.id, again.id)).run();
      return { example: { ...again, ...updated }, inserted: false };
    }

    const row: StyleExampleRow = {
      id: newId("stex"),
      contentHash,
      platform: input.platform,
      register: input.register,
      chatType: input.chatType ?? (input.platform === "email" ? "email" : input.register.includes("group") ? "group" : "dm"),
      conversationId: input.conversationId ?? null,
      contactId: input.contactId ?? null,
      chatTitle,
      contextText,
      myReply,
      language: input.language ?? detectLanguage(myReply),
      origin: input.origin,
      sentAt: input.sentAt,
      createdAt: nowIso(),
    };
    this.database.db.insert(styleExamples).values(row).run();
    return { example: row, inserted: true };
  }

  addExamples(inputs: StyleExampleInput[]): { inserted: number; skipped: number } {
    let inserted = 0;
    let skipped = 0;
    this.database.sqlite.transaction(() => {
      for (const item of inputs) {
        if (!item.myReply?.trim()) {
          skipped++;
          continue;
        }
        const res = this.addExample(item);
        if (res.inserted) inserted++;
        else skipped++;
      }
    })();
    return { inserted, skipped };
  }

  listExamples(filter?: {
    platform?: StylePlatform;
    register?: StyleRegister;
    conversationId?: string;
    contactId?: string;
    languages?: StyleLanguage[];
    /** At most 2000, or Infinity for all of them */
    limit?: number;
  }): StyleExampleRow[] {
    const limit = filter?.limit === Infinity ? -1 : Math.max(1, Math.min(filter?.limit ?? 100, 2000));
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.platform) {
      clauses.push("platform = ?");
      params.push(filter.platform);
    }
    if (filter?.register) {
      clauses.push("register = ?");
      params.push(filter.register);
    }
    if (filter?.conversationId) {
      clauses.push("conversation_id = ?");
      params.push(filter.conversationId);
    }
    if (filter?.contactId) {
      clauses.push("contact_id = ?");
      params.push(filter.contactId);
    }
    if (filter?.languages && filter.languages.length > 0) {
      clauses.push(`language IN (${filter.languages.map(() => "?").join(", ")})`);
      params.push(...filter.languages);
    }
    params.push(limit);

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.database.sqlite
      .prepare(
        `SELECT
          id, content_hash AS contentHash, platform, register, chat_type AS chatType,
          conversation_id AS conversationId, contact_id AS contactId, chat_title AS chatTitle,
          context_text AS contextText, my_reply AS myReply, language, origin,
          sent_at AS sentAt, created_at AS createdAt
         FROM style_examples
         ${where}
         ORDER BY sent_at DESC
         LIMIT ?`
      )
      .all(...params) as StyleExampleRow[];
  }

  searchExamplesFts(
    query: string,
    filter?: {
      platform?: StylePlatform;
      register?: StyleRegister;
      conversationId?: string;
      languages?: StyleLanguage[];
      limit?: number;
    }
  ): StyleExampleRow[] {
    const fts = toSafeFtsQuery(query, "OR");
    if (!fts) return [];
    const limit = Math.max(1, Math.min(filter?.limit ?? 10, 50));
    const clauses = ["style_examples_fts MATCH ?"];
    const params: unknown[] = [fts];

    if (filter?.platform) {
      clauses.push("e.platform = ?");
      params.push(filter.platform);
    }
    if (filter?.register) {
      clauses.push("e.register = ?");
      params.push(filter.register);
    }
    if (filter?.conversationId) {
      clauses.push("e.conversation_id = ?");
      params.push(filter.conversationId);
    }
    if (filter?.languages && filter.languages.length > 0) {
      clauses.push(`e.language IN (${filter.languages.map(() => "?").join(", ")})`);
      params.push(...filter.languages);
    }
    params.push(limit);

    return this.database.sqlite
      .prepare(
        `SELECT
          e.id, e.content_hash AS contentHash, e.platform, e.register, e.chat_type AS chatType,
          e.conversation_id AS conversationId, e.contact_id AS contactId, e.chat_title AS chatTitle,
          e.context_text AS contextText, e.my_reply AS myReply, e.language, e.origin,
          e.sent_at AS sentAt, e.created_at AS createdAt
         FROM style_examples_fts
         JOIN style_examples e ON e.id = style_examples_fts.example_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY bm25(style_examples_fts), e.sent_at DESC
         LIMIT ?`
      )
      .all(...params) as StyleExampleRow[];
  }

  /**
   * Selects up to `limit` high-signal few-shot examples for humanizing an outgoing message.
   * When `language` is known ('it' or 'en'), prefers same-language (+ 'mixed') examples first
   * across conversation -> contact -> register+FTS -> register -> platform, then falls back
   * across languages only if needed so register/tone stays grounded.
   */
  selectFewShotExamples(input: {
    platform: StylePlatform;
    register: StyleRegister;
    conversationId?: string | null;
    contactId?: string | null;
    language?: StyleLanguage;
    queryText?: string;
    limit?: number;
  }): StyleExampleRow[] {
    const limit = Math.max(1, Math.min(input.limit ?? 8, 20));
    const chosen: StyleExampleRow[] = [];
    const seenIds = new Set<string>();
    const pushUnique = (rows: StyleExampleRow[], maxToTake: number) => {
      let added = 0;
      for (const r of rows) {
        if (chosen.length >= limit || added >= maxToTake) break;
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
        chosen.push(r);
        added++;
      }
    };

    const runPass = (languages?: StyleLanguage[]) => {
      if (input.conversationId) {
        if (input.queryText) {
          pushUnique(
            this.searchExamplesFts(input.queryText, {
              conversationId: input.conversationId,
              languages,
              limit: 4,
            }),
            3
          );
        }
        pushUnique(
          this.listExamples({ conversationId: input.conversationId, languages, limit: 10 }),
          Math.min(6, limit)
        );
      }

      if (chosen.length < limit && input.contactId) {
        pushUnique(
          this.listExamples({ contactId: input.contactId, languages, limit: 6 }),
          limit - chosen.length
        );
      }

      if (chosen.length < limit && input.queryText) {
        pushUnique(
          this.searchExamplesFts(input.queryText, {
            register: input.register,
            languages,
            limit: 6,
          }),
          Math.min(4, limit - chosen.length)
        );
      }

      if (chosen.length < limit) {
        pushUnique(
          this.listExamples({ register: input.register, languages, limit: 20 }),
          limit - chosen.length
        );
      }

      if (chosen.length < limit) {
        pushUnique(
          this.listExamples({ platform: input.platform, languages, limit: 20 }),
          limit - chosen.length
        );
      }
    };

    if (input.language === "it" || input.language === "en") {
      runPass([input.language, "mixed"]);
    }
    if (chosen.length < limit) {
      runPass(undefined);
    }

    return chosen;
  }

  /** Lists conversation IDs that have at least `minExamples` stored style examples. */
  listActiveStyleConversations(minExamples: number = 8, limit: number = 30): Array<{
    conversationId: string;
    chatTitle: string;
    platform: StylePlatform;
    register: StyleRegister;
    count: number;
  }> {
    return this.database.sqlite
      .prepare(
        `SELECT
          conversation_id AS conversationId,
          MAX(chat_title) AS chatTitle,
          platform,
          register,
          COUNT(*) AS count
         FROM style_examples
         WHERE conversation_id IS NOT NULL
         GROUP BY conversation_id
         HAVING COUNT(*) >= ?
         ORDER BY count DESC
         LIMIT ?`
      )
      .all(minExamples, limit) as Array<{
      conversationId: string;
      chatTitle: string;
      platform: StylePlatform;
      register: StyleRegister;
      count: number;
    }>;
  }

  // ===================== CORRECTIONS (PRELUDE / CIPHER) =====================

  recordCorrection(input: {
    platform: StylePlatform;
    register: StyleRegister;
    conversationId?: string | null;
    chatTitle?: string;
    contextSummary?: string;
    rawDraft: string;
    humanizedDraft: string;
    finalText: string;
    inferredPreference?: string | null;
  }): StyleCorrectionRow {
    const row: StyleCorrectionRow = {
      id: newId("stcor"),
      platform: input.platform,
      register: input.register,
      conversationId: input.conversationId ?? null,
      chatTitle: (input.chatTitle ?? "").trim(),
      contextSummary: (input.contextSummary ?? "").trim(),
      rawDraft: input.rawDraft.trim(),
      humanizedDraft: input.humanizedDraft.trim(),
      finalText: input.finalText.trim(),
      inferredPreference: input.inferredPreference ?? null,
      createdAt: nowIso(),
    };
    this.database.db.insert(styleCorrections).values(row).run();
    return row;
  }

  setCorrectionPreference(correctionId: string, preference: string): void {
    this.database.db
      .update(styleCorrections)
      .set({ inferredPreference: preference.trim() })
      .where(eq(styleCorrections.id, correctionId))
      .run();
  }

  getCorrection(id: string): StyleCorrectionRow | null {
    return this.database.db.select().from(styleCorrections).where(eq(styleCorrections.id, id)).get() ?? null;
  }

  /** Newest first; Infinity = all of them. */
  listCorrections(limit: number = 50): StyleCorrectionRow[] {
    return this.database.db
      .select()
      .from(styleCorrections)
      .orderBy(desc(styleCorrections.createdAt))
      .limit(limit === Infinity ? -1 : limit)
      .all();
  }

  /** Retrieves relevant past edits (CIPHER-style): same conversation first, then same register, then platform. */
  getRelevantCorrections(input: {
    platform: StylePlatform;
    register: StyleRegister;
    conversationId?: string | null;
    limit?: number;
  }): StyleCorrectionRow[] {
    const limit = Math.max(1, Math.min(input.limit ?? 4, 10));
    const chosen: StyleCorrectionRow[] = [];
    const seen = new Set<string>();
    const add = (rows: StyleCorrectionRow[]) => {
      for (const r of rows) {
        if (chosen.length >= limit) break;
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        chosen.push(r);
      }
    };

    if (input.conversationId) {
      add(
        this.database.db
          .select()
          .from(styleCorrections)
          .where(eq(styleCorrections.conversationId, input.conversationId))
          .orderBy(desc(styleCorrections.createdAt))
          .limit(limit)
          .all()
      );
    }

    if (chosen.length < limit) {
      add(
        this.database.db
          .select()
          .from(styleCorrections)
          .where(eq(styleCorrections.register, input.register))
          .orderBy(desc(styleCorrections.createdAt))
          .limit(limit)
          .all()
      );
    }

    if (chosen.length < limit) {
      add(
        this.database.db
          .select()
          .from(styleCorrections)
          .where(eq(styleCorrections.platform, input.platform))
          .orderBy(desc(styleCorrections.createdAt))
          .limit(limit)
          .all()
      );
    }

    return chosen;
  }

  // ===================== AUTOMATIC HARVESTING FROM TORO DB =====================

  /** Classifies a Telegram/WhatsApp conversation into one of the 4 chat registers. */
  classifyChatRegister(
    conversationService: ConversationService,
    conv: Pick<ConversationRow, "id" | "chatType" | "title" | "source" | "externalId">
  ): StyleRegister {
    const isGroup = conv.chatType === "group" || conv.chatType === "supergroup";
    const linked = conversationService.getLinkedProjectsForConversation(conv.id);
    if (linked.length > 0) {
      return isGroup ? "work_group" : "work_dm";
    }
    const direct = conversationService.directContact(conv as ConversationRow);
    if (direct?.organization) {
      return isGroup ? "work_group" : "work_dm";
    }
    if (WORK_HINT_RE.test(conv.title)) {
      return isGroup ? "work_group" : "work_dm";
    }
    return isGroup ? "casual_group" : "casual_dm";
  }

  classifyEmailRegister(text: string): StyleRegister {
    return FORMAL_EMAIL_RE.test(text) ? "email_formal" : "email_informal";
  }

  /**
   * Harvests authentic outgoing messages from Toro's live SQLite DB (Telegram/WhatsApp messages
   * + cached Sent emails) into the durable `style_examples` archive so 90-day retention never
   * erases Edoardo's writing style.
   */
  harvestFromDatabase(
    conversationService: ConversationService,
    emailService?: EmailService,
    options?: { chatLimit?: number; emailLimit?: number; minChars?: number }
  ): { chatInserted: number; chatSkipped: number; emailInserted: number; emailSkipped: number } {
    const minChars = options?.minChars ?? 12;
    const chatTarget = options?.chatLimit ?? 600;
    const inputs: StyleExampleInput[] = [];

    // Paginate reply pairs from messages table
    let cursor: string | undefined;
    let collected = 0;
    const registers = new Map<string, StyleRegister>();

    // A page of only short answers has no pairs, but older ones can. Bounded, because it blocks the event loop
    for (let pages = 0; pages < 10 && collected < chatTarget; pages++) {
      const page = conversationService.getReplyPairs({
        minChars,
        limit: Math.min(200, chatTarget - collected),
        cursor,
      });
      for (const pair of page.pairs) {
        const platform: StylePlatform = pair.source === "whatsapp" ? "whatsapp" : "telegram";
        let register = registers.get(pair.conversationId);
        if (!register) {
          const conv = conversationService.getConversationById(pair.conversationId);
          register = conv
            ? this.classifyChatRegister(conversationService, conv)
            : pair.chatType === "dm" ? "casual_dm" : "casual_group";
          registers.set(pair.conversationId, register);
        }

        inputs.push({
          platform,
          register,
          chatType: pair.chatType === "dm" ? "dm" : "group",
          conversationId: pair.conversationId,
          contactId: pair.contactId ?? null,
          chatTitle: pair.chatTitle,
          contextText: pair.contextText,
          myReply: pair.myReply,
          origin: "db_harvest",
          sentAt: pair.sentAt,
        });
      }

      collected += page.pairs.length;
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    const chatRes = this.addExamples(inputs);

    // Harvest cached Sent emails (emails from any Sent mailbox, OR where from_addr matches an account's email)
    let emailInserted = 0;
    let emailSkipped = 0;
    if (emailService) {
      const accounts = emailService.listAccounts();
      const accountEmails = new Set(accounts.map((a) => a.emailAddress.toLowerCase()));
      const emailLimit = options?.emailLimit ?? 300;
      const rows = this.database.sqlite
        .prepare(
          `SELECT
            e.id, e.mailbox, e.from_addr AS fromAddr, e.to_addrs AS toAddrs,
            e.subject, e.text_body AS textBody, e.sent_at AS sentAt
           FROM email_cache e
           WHERE LOWER(e.mailbox) LIKE '%sent%' OR LOWER(e.mailbox) LIKE '%inviat%'
           ORDER BY e.sent_at DESC
           LIMIT ?`
        )
        .all(emailLimit) as Array<{
        id: string;
        mailbox: string;
        fromAddr: string;
        toAddrs: string;
        subject: string;
        textBody: string;
        sentAt: string;
      }>;

      const emailInputs: StyleExampleInput[] = [];
      for (const mail of rows) {
        const fromLower = mail.fromAddr.toLowerCase();
        // If accounts exist, verify this email was actually authored by one of Edoardo's addresses
        if (
          accountEmails.size > 0 &&
          ![...accountEmails].some((addr) => fromLower.includes(addr))
        ) {
          continue;
        }
        const cleaned = stripEmailQuotesAndSignature(mail.textBody);
        if (cleaned.length < Math.max(minChars, 20)) continue;
        // Skip automated bounces or huge raw dumps
        if (cleaned.length > 4000) continue;

        const register = this.classifyEmailRegister(cleaned);
        const ctxParts = [
          mail.toAddrs ? `To: ${mail.toAddrs.slice(0, 120)}` : "",
          mail.subject ? `Subject: ${mail.subject.slice(0, 160)}` : "",
        ].filter(Boolean);

        emailInputs.push({
          platform: "email",
          register,
          chatType: "email",
          chatTitle: mail.toAddrs.slice(0, 120),
          contextText: ctxParts.join("\n"),
          myReply: cleaned,
          origin: "imap_sent",
          sentAt: mail.sentAt,
        });
      }

      const emailRes = this.addExamples(emailInputs);
      emailInserted = emailRes.inserted;
      emailSkipped = emailRes.skipped;
    }

    return {
      chatInserted: chatRes.inserted,
      chatSkipped: chatRes.skipped,
      emailInserted,
      emailSkipped,
    };
  }

  // ===================== STATS =====================

  getStats(): StyleStats {
    const totalRow = this.database.sqlite
      .prepare(`SELECT COUNT(*) AS n FROM style_examples`)
      .get() as { n: number };
    const byPlatformRows = this.database.sqlite
      .prepare(`SELECT platform AS k, COUNT(*) AS n FROM style_examples GROUP BY platform`)
      .all() as Array<{ k: string; n: number }>;
    const byRegisterRows = this.database.sqlite
      .prepare(`SELECT register AS k, COUNT(*) AS n FROM style_examples GROUP BY register`)
      .all() as Array<{ k: string; n: number }>;
    const byOriginRows = this.database.sqlite
      .prepare(`SELECT origin AS k, COUNT(*) AS n FROM style_examples GROUP BY origin`)
      .all() as Array<{ k: string; n: number }>;
    const corrTotal = this.database.sqlite
      .prepare(`SELECT COUNT(*) AS n FROM style_corrections`)
      .get() as { n: number };
    const corrPref = this.database.sqlite
      .prepare(`SELECT COUNT(*) AS n FROM style_corrections WHERE inferred_preference IS NOT NULL AND inferred_preference != ''`)
      .get() as { n: number };

    const profiles = this.listProfiles();

    return {
      totalExamples: totalRow.n,
      byPlatform: Object.fromEntries(byPlatformRows.map((r) => [r.k, r.n])),
      byRegister: Object.fromEntries(byRegisterRows.map((r) => [r.k, r.n])),
      byOrigin: Object.fromEntries(byOriginRows.map((r) => [r.k, r.n])),
      profilesCount: profiles.length,
      profiles: profiles.map((p) => ({
        scopeType: p.scopeType,
        scopeId: p.scopeId,
        sampleCount: p.sampleCount,
        manualOverride: p.manualOverride,
        hasProfileText: Boolean(p.profileText.trim()),
        updatedAt: p.updatedAt,
      })),
      correctionsCount: corrTotal.n,
      correctionsWithPreferenceCount: corrPref.n,
    };
  }
}
