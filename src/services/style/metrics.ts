import type { LinguisticMetrics, StyleLanguage } from "./types.js";

const ITALIAN_MARKERS = new Set([
  "che", "non", "per", "con", "sono", "una", "del", "della", "anche", "come", "tutto",
  "bene", "grazie", "ciao", "oggi", "domani", "ora", "adesso", "allora", "comunque",
  "guarda", "fammi", "sapere", "posso", "puoi", "faccio", "fatto", "ok", "va", "perfetto",
  "certo", "scusa", "dimmi", "appena", "dopo", "prima", "quando", "dove", "perché",
  "perche", "quindi", "così", "cosi", "questo", "questa", "quello", "niente", "ancora",
  "sempre", "solo", "molto", "poco", "troppo", "abbastanza", "subito", "magari", "dai",
]);

const ENGLISH_MARKERS = new Set([
  "the", "and", "that", "have", "for", "not", "with", "you", "this", "but", "from",
  "they", "would", "there", "their", "what", "about", "which", "when", "make", "like",
  "just", "know", "take", "into", "your", "some", "could", "them", "than", "then",
  "look", "only", "come", "over", "think", "also", "back", "after", "work", "well",
  "thanks", "please", "sure", "sounds", "great", "tomorrow", "today", "update", "check",
]);

const EMOJI_RE = /\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu;

export function detectLanguage(text: string): StyleLanguage {
  const words = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  if (words.length === 0) return "unknown";

  let it = 0;
  let en = 0;
  for (const w of words) {
    if (ITALIAN_MARKERS.has(w)) it++;
    if (ENGLISH_MARKERS.has(w)) en++;
  }

  if (it === 0 && en === 0) {
    if (/[àèéìòù]/i.test(text)) return "it";
    return "unknown";
  }
  if (it > 0 && en > 0) {
    const ratio = Math.min(it, en) / Math.max(it, en);
    if (ratio >= 0.45 && Math.min(it, en) >= 2) return "mixed";
  }
  return it >= en ? "it" : "en";
}

export function extractEmojis(text: string): string[] {
  const matches = text.match(EMOJI_RE);
  if (!matches) return [];
  // Filter out plain ASCII/digit keycaps
  return matches.filter((m) => !/^[#*0-9]+$/.test(m));
}

/** True where a mail program begins the quoted thread: "On … wrote:", "Il … ha scritto:", "Da: …" (Italian & English). */
export function startsQuotedThread(lines: string[], i: number): boolean {
  const line = lines[i].trim();
  return /^on .+ wrote:$/i.test(line) ||
    /^il (giorno )?.+ ha scritto:$/i.test(line) ||
    /^-{2,}\s*(original message|messaggio originale|forwarded message|messaggio inoltrato)\s*-{2,}$/i.test(line) ||
    /^(from|da):\s.+@./i.test(line) ||
    // The header can wrap: "On ... \n ... wrote:"
    (/^(on|il) /i.test(line) && i + 1 < lines.length && /(wrote|ha scritto):\s*$/i.test(lines[i + 1].trim()));
}

/**
 * Strips quoted reply threads, forwarded headers, and common email signatures
 * so only Edoardo's own written email body remains.
 */
export function stripEmailQuotesAndSignature(rawBody: string): string {
  const lines = rawBody.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Standard signature delimiter
    if (trimmed === "--" || trimmed === "-- " || trimmed === "___" || /^_{5,}$/.test(trimmed) || /^-{5,}$/.test(trimmed)) {
      break;
    }

    // Mobile client footers
    if (/^(sent from my |inviato da |get outlook for |inviato dal mio )/i.test(trimmed)) {
      break;
    }

    if (startsQuotedThread(lines, i)) break;

    // Skip quoted lines
    if (trimmed.startsWith(">")) continue;

    kept.push(line);
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function computeLinguisticMetrics(samples: string[]): LinguisticMetrics {
  const clean = samples.map((s) => s.trim()).filter(Boolean);
  if (clean.length === 0) {
    return {
      sampleCount: 0,
      medianChars: 0,
      p75Chars: 0,
      medianWords: 0,
      lowercaseStartRate: 0,
      trailingPeriodRate: 0,
      multiLineRate: 0,
      exclamationRate: 0,
      questionRate: 0,
      ellipsisRate: 0,
      emojiMessageRate: 0,
      topEmojis: [],
      commonOpeners: [],
      commonClosers: [],
      languageBreakdown: { it: 0, en: 0, mixed: 0, unknown: 0 },
    };
  }

  const charLens: number[] = [];
  const wordLens: number[] = [];
  let letterStartCount = 0;
  let lowercaseStartCount = 0;
  let declarativeCount = 0;
  let trailingPeriodCount = 0;
  let multiLineCount = 0;
  let exclamationCount = 0;
  let questionCount = 0;
  let ellipsisCount = 0;
  let emojiMsgCount = 0;

  const emojiFreq = new Map<string, number>();
  const openerFreq = new Map<string, number>();
  const closerFreq = new Map<string, number>();
  const languageBreakdown: Record<StyleLanguage, number> = { it: 0, en: 0, mixed: 0, unknown: 0 };

  for (const text of clean) {
    charLens.push(text.length);
    const words = text.split(/\s+/).filter(Boolean);
    wordLens.push(words.length);

    if (text.includes("\n")) multiLineCount++;
    if (text.includes("!")) exclamationCount++;
    if (text.includes("?")) questionCount++;
    if (text.includes("...") || text.includes("…")) ellipsisCount++;

    const firstLetter = text.match(/\p{L}/u)?.[0];
    if (firstLetter) {
      letterStartCount++;
      if (firstLetter === firstLetter.toLowerCase() && firstLetter !== firstLetter.toUpperCase()) {
        lowercaseStartCount++;
      }
    }

    // Check trailing period only on messages that end with a letter/digit/period (not ?, !, or emoji)
    if (/[a-zA-Z0-9àèéìòùÀÈÉÌÒÙ.]$/.test(text) && !/\.\.\.$/.test(text)) {
      declarativeCount++;
      if (text.endsWith(".")) trailingPeriodCount++;
    }

    const emojis = extractEmojis(text);
    if (emojis.length > 0) {
      emojiMsgCount++;
      for (const e of emojis) {
        emojiFreq.set(e, (emojiFreq.get(e) ?? 0) + 1);
      }
    }

    // Common openers (first 1-2 lowercase words without punctuation)
    const firstLineWords = text
      .split("\n")[0]
      .toLowerCase()
      .replace(/^[^\p{L}\p{N}]+/u, "")
      .split(/\s+/)
      .map((w) => w.replace(/[^\p{L}\p{N}']+$/u, ""))
      .filter((w) => w.length >= 2 && !/^https?$/.test(w));

    if (firstLineWords.length >= 1) {
      const one = firstLineWords[0];
      openerFreq.set(one, (openerFreq.get(one) ?? 0) + 1);
      if (firstLineWords.length >= 2) {
        const two = `${firstLineWords[0]} ${firstLineWords[1]}`;
        openerFreq.set(two, (openerFreq.get(two) ?? 0) + 1);
      }
    }

    // Common closers (last short line or final 2 words)
    const lines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const lastLine = lines[lines.length - 1] ?? "";
    const lastWords = lastLine
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s']+/gu, " ")
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 2);
    if (lastWords.length >= 1 && lastWords.length <= 4 && lines.length > 1) {
      const phrase = lastWords.join(" ");
      closerFreq.set(phrase, (closerFreq.get(phrase) ?? 0) + 1);
    } else if (lastWords.length >= 2) {
      const tail = lastWords.slice(-2).join(" ");
      closerFreq.set(tail, (closerFreq.get(tail) ?? 0) + 1);
    }

    languageBreakdown[detectLanguage(text)]++;
  }

  charLens.sort((a, b) => a - b);
  wordLens.sort((a, b) => a - b);

  const topEmojis = [...emojiFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([e]) => e);

  const minFreq = clean.length >= 15 ? 3 : 2;
  const commonOpeners = [...openerFreq.entries()]
    .filter(([, count]) => count >= minFreq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([w]) => w);

  const commonClosers = [...closerFreq.entries()]
    .filter(([, count]) => count >= minFreq)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([w]) => w);

  return {
    sampleCount: clean.length,
    medianChars: percentile(charLens, 0.5),
    p75Chars: percentile(charLens, 0.75),
    medianWords: percentile(wordLens, 0.5),
    lowercaseStartRate: letterStartCount > 0 ? round2(lowercaseStartCount / letterStartCount) : 0,
    trailingPeriodRate: declarativeCount > 0 ? round2(trailingPeriodCount / declarativeCount) : 0,
    multiLineRate: round2(multiLineCount / clean.length),
    exclamationRate: round2(exclamationCount / clean.length),
    questionRate: round2(questionCount / clean.length),
    ellipsisRate: round2(ellipsisCount / clean.length),
    emojiMessageRate: round2(emojiMsgCount / clean.length),
    topEmojis,
    commonOpeners,
    commonClosers,
    languageBreakdown,
  };
}

export function formatMetricsForPrompt(metrics: LinguisticMetrics): string {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const lines = [
    `Measured from ${metrics.sampleCount} authentic messages by Edoardo:`,
    `- Typical length: median ${metrics.medianChars} chars (~${metrics.medianWords} words), p75 ${metrics.p75Chars} chars`,
    `- Starts lowercase: ${pct(metrics.lowercaseStartRate)} of messages`,
    `- Ends declarative messages with a period '.': ${pct(metrics.trailingPeriodRate)}`,
    `- Uses line breaks / multi-part messages: ${pct(metrics.multiLineRate)}`,
    `- Exclamation marks: ${pct(metrics.exclamationRate)} | Ellipsis (...): ${pct(metrics.ellipsisRate)}`,
    metrics.emojiMessageRate < 0.03
      ? `- Emojis: rarely/almost never used (${pct(metrics.emojiMessageRate)}) — do NOT add emojis unless already in the draft`
      : `- Emojis: used in ${pct(metrics.emojiMessageRate)} of messages; ONLY use emojis from his observed set: ${metrics.topEmojis.join(" ") || "(none)"}`,
  ];
  if (metrics.commonOpeners.length > 0) {
    lines.push(`- Frequent openers: ${metrics.commonOpeners.slice(0, 8).join(", ")}`);
  }
  if (metrics.commonClosers.length > 0) {
    lines.push(`- Frequent closers/sign-offs: ${metrics.commonClosers.slice(0, 6).join(", ")}`);
  }
  return lines.join("\n");
}

export interface ProtectedEntities {
  urls: string[];
  emails: string[];
  mentions: string[];
  codeSpans: string[];
  numbers: string[];
}

export function extractProtectedEntities(text: string): ProtectedEntities {
  const urls = [
    ...new Set(
      (text.match(/https?:\/\/[^\s)>\]"']+/gi) ?? [])
        .map((u) => u.replace(/[.,;:!?]+$/, ""))
        .filter((u) => u.length > 8)
    ),
  ];
  const emails = [...new Set(text.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g) ?? [])];
  // Remove URLs & emails before matching mentions/numbers to avoid false positives
  let stripped = text;
  for (const u of urls) stripped = stripped.replaceAll(u, " ");
  for (const e of emails) stripped = stripped.replaceAll(e, " ");

  const mentions = [...new Set(stripped.match(/(?:^|\s)(@[A-Za-z0-9_]{2,})/g)?.map((m) => m.trim()) ?? [])];
  const codeSpans = [...new Set(stripped.match(/`[^`\n]{1,120}`/g) ?? [])];
  // Capture explicit times (15:30), dates (2026-12-19, 19/12), prices (€20, 50€), IDs/numbers
  const numbers = [
    ...new Set(
      stripped.match(/\b\d+(?:[:/.,-]\d+)*\b/g)?.filter((n) => n.length >= 1) ?? []
    ),
  ];

  return { urls, emails, mentions, codeSpans, numbers };
}

/** The number on its own, not as a piece of a longer one. Zero minutes or cents may follow. */
function hasNumber(text: string, n: string): boolean {
  const literal = n.replace(/[.]/g, "\\.");
  return new RegExp(`(?<!\\d|\\d[:/.,-])${literal}(?:[:.,]00)?(?!\\d|[:/.,-]\\d)`).test(text);
}

/**
 * Checks that critical factual entities (URLs, emails, @mentions, code spans, key numbers)
 * from the original draft survived into the humanized text.
 */
export function checkEntityPreservation(
  original: string,
  rewritten: string
): { ok: boolean; missing: string[] } {
  const src = extractProtectedEntities(original);
  const dstLower = rewritten.toLowerCase();
  const missing: string[] = [];

  for (const u of src.urls) {
    if (!rewritten.includes(u)) missing.push(u);
  }
  for (const e of src.emails) {
    if (!dstLower.includes(e.toLowerCase())) missing.push(e);
  }
  for (const m of src.mentions) {
    if (!dstLower.includes(m.toLowerCase())) missing.push(m);
  }
  for (const c of src.codeSpans) {
    const inner = c.slice(1, -1);
    if (!rewritten.includes(c) && !rewritten.includes(inner)) {
      missing.push(c);
    }
  }
  // Check multi-digit or formatted numbers (times, dates, prices, counts >= 2 chars, or explicit times)
  for (const n of src.numbers) {
    if (n.length === 1 && !/[:/.,-]/.test(n)) continue; // allow "1" -> "un/una" natural phrasing
    // "15:00" and "15" are the same; "15:30", "150" and "1,15" are not
    if (!hasNumber(rewritten, n) && !hasNumber(rewritten, n.replace(/^(\d{1,2}):00$/, "$1"))) missing.push(n);
  }

  return { ok: missing.length === 0, missing };
}
