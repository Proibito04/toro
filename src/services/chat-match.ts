export type ChatPlatform = "telegram" | "whatsapp";
export type ChatPlatformFilter = ChatPlatform | "any";

export interface ChatMatchFields {
  title: string;
  username?: string | null;
  externalId?: string;
}

export interface ScoredChat<T> {
  item: T;
  score: number;
}

export interface NormalizedMatchOptions {
  /** Pre-parsed query with stopwords/platform hints removed (see `parseQuery`). */
  strippedQuery?: string;
  /** How `externalId` participates in normalized ranking. Default: "none". */
  externalIdMatch?: "none" | "exact_lower" | "exact_or_digits";
  /** Inclusive score threshold (in addition to requiring `score > 0`). Default: 0. */
  minScore?: number;
  /** Tie-break strategy on equal scores. Default: "preserve" (input order). */
  tieBreak?: "preserve" | "title";
  /** Optional cap on returned matches. */
  limit?: number;
}

export interface LiteralMatchOptions {
  /** When the trimmed query is empty, return the leading items instead of scoring against `""`. */
  emptyQueryReturnsAll?: boolean;
  /** Include `username` in literal matching (Telegram chats). */
  includeUsername?: boolean;
  /**
   * How `externalId` participates in literal scoring:
   * - "all": exact (lowercase), substring (60), and tokens (40)
   * - "exact_and_tokens": exact (lowercase) and tokens (40), not substring (60)
   * - "exact_raw": case-sensitive untrimmed exact match only
   */
  externalIdMode: "all" | "exact_and_tokens" | "exact_raw";
  /** Optional cap on returned matches. */
  limit?: number;
}

const STOPWORDS = new Set([
  "chat",
  "gruppo",
  "group",
  "canale",
  "channel",
  "progetto",
  "project",
  "repo",
  "conversazione",
  "conversation",
  "il",
  "lo",
  "la",
  "i",
  "gli",
  "le",
  "di",
  "del",
  "della",
  "dei",
  "con",
  "su",
  "in",
  "on",
  "the",
  "my",
  "mio",
  "mia",
]);

const PLATFORM_WORDS: Record<string, ChatPlatform> = {
  telegram: "telegram",
  tg: "telegram",
  whatsapp: "whatsapp",
  wa: "whatsapp",
  whats: "whatsapp",
};

/** At least this much of a name is in the chat's own: see `scoreText`. Below it they only share some words. */
const WHOLE_NAME = 60;

export function platformOfSource(source: string): ChatPlatform | null {
  if (source === "telegram_user") return "telegram";
  if (source === "whatsapp") return "whatsapp";
  return null;
}

export function platformLabel(platform: ChatPlatform): string {
  return platform === "telegram" ? "Telegram" : "WhatsApp";
}

/** Name of any conversation source, including the ones that cannot be linked to a project. */
export function sourceLabel(source: string): string {
  const platform = platformOfSource(source);
  return platform ? platformLabel(platform) : source === "email" ? "Email" : source;
}

export function normalizeForMatch(input: string): string {
  return input
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@.+-]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function compact(normalized: string): string {
  return normalized.replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Strips filler words ("chat", "gruppo", "progetto", ...) and detects a platform hint ("su whatsapp"). */
export function parseQuery(raw: string): { text: string; platform: ChatPlatform | null } {
  const tokens = normalizeForMatch(raw).split(" ").filter(Boolean);
  let platform: ChatPlatform | null = null;
  const kept: string[] = [];
  for (const t of tokens) {
    if (Object.hasOwn(PLATFORM_WORDS, t)) {
      platform = PLATFORM_WORDS[t];
      continue;
    }
    if (STOPWORDS.has(t)) continue;
    kept.push(t);
  }
  return { text: kept.join(" "), platform };
}

/** 0..100 similarity between a (normalized) query and a candidate field. */
export function scoreText(query: string, hay: string): number {
  const q = normalizeForMatch(query);
  const h = normalizeForMatch(hay);
  if (!q || !h) return 0;
  if (q === h) return 100;
  const qc = compact(q);
  const hc = compact(h);
  if (qc && qc === hc) return 95;
  if (q.length < 2) return 0;
  if (h.startsWith(q) || (qc.length >= 2 && hc.startsWith(qc))) return 80;
  if (` ${h} `.includes(` ${q} `)) return 75;
  if (h.includes(q) || (qc.length >= 3 && hc.includes(qc))) return 60;
  const tokens = q.split(" ").filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;
  const hits = tokens.filter((t) => h.includes(t) || hc.includes(t));
  return hits.length > 0 ? Math.round((hits.length / tokens.length) * 45) : 0;
}

export function bestScore(raw: string, stripped: string, fields: string[]): number {
  let best = 0;
  for (const f of fields) {
    if (!f) continue;
    best = Math.max(best, scoreText(raw, f));
    if (stripped && stripped !== normalizeForMatch(raw)) {
      best = Math.max(best, scoreText(stripped, f));
    }
  }
  return best;
}

/**
 * Ranks chat candidates using normalized `scoreText` similarity, preserving each caller's
 * externalId matching rule, score threshold, tie-breaking and result limit.
 */
export function rankChatsByNormalized<T>(
  items: readonly T[],
  query: string,
  fieldsOf: (item: T) => ChatMatchFields,
  options: NormalizedMatchOptions = {}
): Array<ScoredChat<T>> {
  const raw = query.trim();
  const rawNorm = normalizeForMatch(raw);
  const rawLower = raw.toLowerCase();
  const stripped = options.strippedQuery ?? "";
  const externalIdMatch = options.externalIdMatch ?? "none";
  const minScore = options.minScore ?? 0;
  const digits = externalIdMatch === "exact_or_digits" ? raw.replace(/\D/g, "") : "";

  const scored: Array<ScoredChat<T> & { title: string }> = [];
  for (const item of items) {
    const fields = fieldsOf(item);
    let score = bestScore(raw, stripped, [fields.title, fields.username ?? ""]);
    if (externalIdMatch !== "none" && fields.externalId !== undefined) {
      const extId = fields.externalId.toLowerCase();
      if (externalIdMatch === "exact_lower") {
        if (extId === rawLower) score = 100;
      } else if (extId === rawLower || extId === rawNorm) {
        score = 100;
      } else if (digits.length >= 6 && extId.replace(/\D/g, "").includes(digits)) {
        score = Math.max(score, 70);
      }
    }
    if (score <= 0 || score < minScore) continue;
    scored.push({ item, score, title: fields.title });
  }

  if (options.tieBreak === "title") {
    scored.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  } else {
    scored.sort((a, b) => b.score - a.score);
  }

  const sliced = options.limit !== undefined ? scored.slice(0, options.limit) : scored;
  return sliced.map(({ item, score }) => ({ item, score }));
}

/**
 * Ranks chat candidates using literal lowercase exact/substring/token scoring, preserving
 * each caller's empty-query behavior, field inclusion, externalId matching and result limit.
 */
export function rankChatsByLiteral<T>(
  items: readonly T[],
  query: string,
  fieldsOf: (item: T) => ChatMatchFields,
  options: LiteralMatchOptions
): Array<ScoredChat<T>> {
  const q = query.trim().toLowerCase();
  if (!q && options.emptyQueryReturnsAll) {
    const sliced = options.limit !== undefined ? items.slice(0, options.limit) : items;
    return sliced.map((item) => ({ item, score: 0 }));
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<ScoredChat<T>> = [];

  for (const item of items) {
    const fields = fieldsOf(item);
    const title = fields.title.toLowerCase();
    const user = options.includeUsername ? (fields.username ?? "").toLowerCase() : null;
    const rawId = fields.externalId ?? "";
    const id = rawId.toLowerCase();

    const exactId = options.externalIdMode === "exact_raw" ? rawId === query : id === q;
    let score = 0;
    if (exactId || title === q || (user !== null && user === q)) {
      score = 100;
    } else if (
      title.includes(q) ||
      (user !== null && user.includes(q)) ||
      (options.externalIdMode === "all" && id.includes(q))
    ) {
      score = 60;
    } else if (tokens.length > 0) {
      const checkIdInTokens = options.externalIdMode !== "exact_raw";
      const hits = tokens.filter(
        (t) => title.includes(t) || (user !== null && user.includes(t)) || (checkIdInTokens && id.includes(t))
      );
      if (hits.length > 0) {
        score = (hits.length / tokens.length) * 40;
      }
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return options.limit !== undefined ? scored.slice(0, options.limit) : scored;
}

/**
 * The one chat a name stands for, or null when Edoardo has to choose.
 * `sure` is for what cannot be taken back: there the only candidate is not enough when it merely shares a word.
 */
export function pickChat<T extends { score: number }>(candidates: T[], sure = false): T | null {
  const exact = candidates.filter((c) => c.score >= 95);
  if (exact.length === 1) return exact[0];
  const [only] = candidates;
  return candidates.length === 1 && (!sure || only.score >= WHOLE_NAME) ? only : null;
}
