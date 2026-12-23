/** Typed values from Italian and English text. Nothing is guessed: what is ambiguous stays unread. */

export const normalize = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[\p{C}\p{Z}\s]+/gu, " ").trim();

/** One visible line, so a value cannot imitate another field. */
export const line = (text: string, max = 200) =>
  text.normalize("NFKC").replace(/[\p{C}\p{Z}\s]+/gu, " ").trim().slice(0, max);

/** Integer cents. "1.250,50", "1,250.50", "560" and "560,00" are clear; "1.250" is a thousand and more. */
export function cents(text: string): number | null {
  const value = text.replace(/[\s€]|eur(?:o)?/gi, "");
  const match = /^(\d{1,3}(?:[.,' ]\d{3})+|\d+)(?:[.,](\d{1,2}))?$/.exec(value);
  if (!match) return null;
  const total = Number(match[1].replace(/\D/g, "")) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(total) ? total : null;
}
const AMOUNT = String.raw`\d+(?:[.,']\d{3})*(?:[.,]\d{1,2})?`;
const MONEY = new RegExp(String.raw`(?:€|\bEUR)\s?(${AMOUNT})(?![\d])|(?<![\d.,])(${AMOUNT})\s?(?:€|EUR\b|euro\b)`, "giu");
export function amounts(text: string): number[] {
  return [...text.matchAll(MONEY)].map((match) => cents(match[1] ?? match[2])).filter((value) => value !== null);
}
export const euros = (value: number) =>
  `${Math.floor(value / 100).toString().replace(/\B(?=(\d{3})+$)/g, ".")},${String(value % 100).padStart(2, "0")} €`;

const MONTHS = [
  "gennaio|january|gen|jan", "febbraio|february|feb", "marzo|march|mar", "aprile|april|apr", "maggio|may|mag",
  "giugno|june|giu|jun", "luglio|july|lug|jul", "agosto|august|ago|aug", "settembre|september|set|sept|sep",
  "ottobre|october|ott|oct", "novembre|november|nov", "dicembre|december|dic|dec",
];
const MONTH = `(${MONTHS.join("|")})`;
const month = (name: string) => MONTHS.findIndex((names) => names.split("|").includes(name.toLowerCase())) + 1;

export function isoDate(year: number, monthNumber: number, day: number): string | null {
  const date = new Date(Date.UTC(year, monthNumber - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === monthNumber - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Complete dates only, in order. A date without a year is not a date. */
export function dates(text: string): string[] {
  const found: { at: number; date: string | null }[] = [];
  const add = (pattern: RegExp, read: (match: RegExpExecArray) => (string | null)[]) => {
    for (const match of text.matchAll(pattern)) {
      read(match as RegExpExecArray).forEach((date, index) => found.push({ at: match.index + index, date }));
    }
  };
  add(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => [isoDate(+m[1], +m[2], +m[3])]);
  add(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{4})\b/g, (m) => [isoDate(+m[3], +m[2], +m[1])]);
  // 19-22 febbraio 2027, 19 febbraio 2027
  add(new RegExp(String.raw`\b(?:(\d{1,2})\s?(?:[-–]|al|to|e)\s?)?(\d{1,2})\s+${MONTH}\.?,?\s+(\d{4})\b`, "gi"),
    (m) => [m[1] && isoDate(+m[4], month(m[3]), +m[1]), isoDate(+m[4], month(m[3]), +m[2])].filter((d) => d !== undefined) as string[]);
  // February 19-22, 2027
  add(new RegExp(String.raw`\b${MONTH}\.?\s+(\d{1,2})(?:\s?[-–]\s?(\d{1,2}))?,?\s+(\d{4})\b`, "gi"),
    (m) => [isoDate(+m[4], month(m[1]), +m[2]), m[3] && isoDate(+m[4], month(m[1]), +m[3])].filter((d) => d !== undefined) as string[]);
  return found.sort((a, b) => a.at - b.at).flatMap(({ date }) => (date ? [date] : []));
}

export function showDate(date: string): string {
  return new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
}
/** "19–22 febbraio 2027" */
export function showRange(from: string, to: string): string {
  const year = to.slice(0, 4);
  return from.slice(0, 7) === to.slice(0, 7)
    ? `${Number(from.slice(8))}–${showDate(to)} ${year}` : `${showDate(from)} – ${showDate(to)} ${year}`;
}

export const toPlace = (city: string) => `${/^a/i.test(city) ? "ad" : "a"} ${city}`;

const STOP_WORDS = new Set(("alla alle allo agli dalla dalle dello della delle degli nella nelle sulla sulle questo questa " +
  "sono stata stato come anche with that this from have about your there been request richiesta").split(" "));
/** Word stems that carry meaning, to compare an issue with cases and categories. */
export function stems(text: string): Set<string> {
  return new Set(normalize(text).split(/[^a-z0-9]+/).filter((word) => word.length >= 4 && !STOP_WORDS.has(word))
    .map((word) => word.slice(0, 5)));
}
export function overlap(a: string, b: string): number {
  const other = stems(b);
  return [...stems(a)].filter((stem) => other.has(stem)).length;
}

/** Enough to recognize an account, never all of it. */
export const mask = (value: string) => `••••${value.length >= 7 ? value.slice(-3) : ""}`;
