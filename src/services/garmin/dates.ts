/**
 * Calendar dates and timestamps for the Garmin integration.
 *
 * Garmin files every daily metric under the user's local calendar date (sleep and HRV under the
 * morning the user woke up). Dates here are plain "YYYY-MM-DD" strings and all arithmetic is done
 * on calendar days, so daylight-saving changes can never shift a date. Instants are converted to
 * wall-clock time with Intl in the user's IANA time zone, which applies DST correctly.
 */

const DAY_MS = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const PERIOD_PRESETS = [
  "today",
  "yesterday",
  "last_7_days",
  "last_14_days",
  "last_28_days",
  "last_30_days",
  "last_90_days",
  "last_180_days",
  "last_365_days",
  "this_week",
  "last_week",
  "this_month",
  "last_month",
  "this_year",
  "last_year",
] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

export interface DateRange {
  from: string;
  to: string;
  days: number;
}

function toEpochDay(date: string): number {
  const m = DATE_RE.exec(date);
  if (!m) throw new Error(`Invalid date "${date}"`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS;
}

function fromEpochDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export function isValidDate(date: string): boolean {
  const m = DATE_RE.exec(date);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

export function addDays(date: string, days: number): string {
  return fromEpochDay(toEpochDay(date) + days);
}

/** Inclusive day count from `from` to `to`. */
export function daysBetween(from: string, to: string): number {
  return toEpochDay(to) - toEpochDay(from) + 1;
}

export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return fromEpochDay(Date.UTC(year, month, Math.min(d, lastDay)) / DAY_MS);
}

/** Monday of the ISO week containing `date`. */
export function startOfWeek(date: string): string {
  const day = toEpochDay(date);
  const weekday = (new Date(day * DAY_MS).getUTCDay() + 6) % 7; // Monday = 0
  return fromEpochDay(day - weekday);
}

export function startOfMonth(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

export function endOfMonth(date: string): string {
  return addDays(addMonths(startOfMonth(date), 1), -1);
}

export function isoWeekKey(date: string): string {
  // ISO week-numbering year is the year of the week's Thursday
  const thursday = addDays(startOfWeek(date), 3);
  const year = Number(thursday.slice(0, 4));
  const week = Math.floor((toEpochDay(thursday) - toEpochDay(`${year}-01-01`)) / 7) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export type Granularity = "day" | "week" | "month" | "year";

export function periodKey(date: string, granularity: Granularity): string {
  if (granularity === "week") return isoWeekKey(date);
  if (granularity === "month") return date.slice(0, 7);
  if (granularity === "year") return date.slice(0, 4);
  return date;
}

/** Consecutive inclusive windows of at most `maxDays` covering from..to (Garmin's per-request limits). */
export function splitRange(from: string, to: string, maxDays: number): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let cursor = from;
  while (cursor <= to) {
    const end = addDays(cursor, maxDays - 1);
    const windowEnd = end < to ? end : to;
    out.push([cursor, windowEnd]);
    cursor = addDays(windowEnd, 1);
  }
  return out;
}

export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------------------------------------------------------------- time zones

const formatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    partsFormatter(tz);
    return true;
  } catch {
    return false;
  }
}

interface WallClock {
  date: string;
  time: string; // HH:MM:SS
  offsetMinutes: number;
}

function wallClock(epochMs: number, tz: string): WallClock {
  const parts: Record<string, string> = {};
  for (const p of partsFormatter(tz).formatToParts(new Date(epochMs))) parts[p.type] = p.value;
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}:${parts.second}`;
  const asUtc = Date.parse(`${date}T${time}Z`);
  const offsetMinutes = Math.round((asUtc - Math.floor(epochMs / 1000) * 1000) / 60_000);
  return { date, time, offsetMinutes };
}

/** The user's calendar date for an instant (default now). */
export function localDate(tz: string, epochMs: number = Date.now()): string {
  return wallClock(epochMs, tz).date;
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** ISO-8601 with the zone's offset at that instant, e.g. 2026-12-18T07:30:00+01:00 (DST aware). */
export function isoInZone(epochMs: number, tz: string): string {
  const w = wallClock(epochMs, tz);
  return `${w.date}T${w.time}${formatOffset(w.offsetMinutes)}`;
}

/** "YYYY-MM-DDTHH:MM" wall-clock time of an instant in the zone. */
export function wallMinute(epochMs: number, tz: string): string {
  const w = wallClock(epochMs, tz);
  return `${w.date}T${w.time.slice(0, 5)}`;
}

/** "HH:MM" wall-clock time of an instant in the zone (for intraday series). */
export function wallTime(epochMs: number, tz: string): string {
  return wallClock(epochMs, tz).time.slice(0, 5);
}

/**
 * Garmin GMT timestamps come as ISO strings without "Z" (or epoch ms). Returns a UTC instant in ms.
 */
export function parseGmt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  let s = value.trim().replace(" ", "T");
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) s += "Z";
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : undefined;
}

/** UTC timestamp string "YYYY-MM-DDTHH:MM:SSZ" from a Garmin GMT value. */
export function gmtIso(value: unknown): string | undefined {
  const ms = parseGmt(value);
  return ms === undefined ? undefined : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Garmin "Local" timestamps are wall-clock times without offset: ISO strings, "YYYY-MM-DD HH:MM:SS",
 * or epoch ms of the wall clock read as if it were UTC. Returns "YYYY-MM-DDTHH:MM".
 */
export function localWall(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString().slice(0, 16);
  }
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value.trim())) {
    return value.trim().replace(" ", "T").slice(0, 16);
  }
  return undefined;
}

/** Minutes since local midnight (signed: Garmin uses negatives for "before midnight") as HH:MM. */
export function minutesToClock(minutes: unknown): string | undefined {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return undefined;
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

// ---------------------------------------------------------------- parsing user input

const DATE_HELP = 'Use YYYY-MM-DD, "today", "yesterday", or relative like -7d, -2w, -3m, -1y, "10 days ago".';
const UNIT_WORDS: Record<string, "d" | "w" | "m" | "y"> = {
  d: "d", day: "d", days: "d", giorno: "d", giorni: "d",
  w: "w", week: "w", weeks: "w", settimana: "w", settimane: "w",
  m: "m", month: "m", months: "m", mese: "m", mesi: "m",
  y: "y", year: "y", years: "y", anno: "y", anni: "y",
};

function shift(today: string, n: number, unit: "d" | "w" | "m" | "y"): string {
  if (unit === "d") return addDays(today, -n);
  if (unit === "w") return addDays(today, -7 * n);
  if (unit === "m") return addMonths(today, -n);
  return addMonths(today, -12 * n);
}

/** One calendar date from user input, relative to `today` (the user's local date). */
export function parseDay(input: string | undefined, today: string, tz: string, label = "date"): string {
  const raw = (input ?? "").trim().toLowerCase();
  if (!raw || raw === "today" || raw === "oggi") return today;
  if (raw === "yesterday" || raw === "ieri") return addDays(today, -1);
  if (DATE_RE.test(raw)) {
    if (!isValidDate(raw)) throw new Error(`Invalid ${label} "${input}": no such calendar day.`);
    return raw;
  }
  const compact = /^-\s*(\d+)\s*([a-z]+)$/.exec(raw);
  const ago = /^(\d+)\s*([a-z]+)\s+(ago|fa)$/.exec(raw);
  const rel = compact ?? ago;
  if (rel && UNIT_WORDS[rel[2]]) return shift(today, Number(rel[1]), UNIT_WORDS[rel[2]]);
  if (/^\d{4}-\d{2}-\d{2}t/.test(raw)) {
    const ms = Date.parse(input!.trim());
    if (Number.isFinite(ms)) return localDate(tz, ms);
  }
  throw new Error(`Invalid ${label} "${input}". ${DATE_HELP}`);
}

export function presetRange(preset: PeriodPreset, today: string): { from: string; to: string } {
  switch (preset) {
    case "today":
      return { from: today, to: today };
    case "yesterday":
      return { from: addDays(today, -1), to: addDays(today, -1) };
    case "this_week":
      return { from: startOfWeek(today), to: today };
    case "last_week": {
      const from = addDays(startOfWeek(today), -7);
      return { from, to: addDays(from, 6) };
    }
    case "this_month":
      return { from: startOfMonth(today), to: today };
    case "last_month": {
      const from = addMonths(startOfMonth(today), -1);
      return { from, to: endOfMonth(from) };
    }
    case "this_year":
      return { from: `${today.slice(0, 4)}-01-01`, to: today };
    case "last_year": {
      const y = Number(today.slice(0, 4)) - 1;
      return { from: `${y}-01-01`, to: `${y}-12-31` };
    }
    default: {
      const n = Number(/^last_(\d+)_days$/.exec(preset)![1]);
      return { from: addDays(today, -(n - 1)), to: today };
    }
  }
}

export interface RangeInput {
  start?: string;
  end?: string;
  period?: PeriodPreset;
}

/**
 * Resolves start/end/period into an inclusive local-date range. Future end dates are clamped to
 * today (Garmin has no future data); the range must fit `maxDays`.
 */
export function resolveRange(
  input: RangeInput,
  today: string,
  tz: string,
  opts: { defaultDays: number; maxDays: number }
): DateRange & { clamped: boolean } {
  let from: string;
  let to: string;
  if (input.period) {
    ({ from, to } = presetRange(input.period, today));
  } else {
    to = parseDay(input.end, today, tz, "end");
    from = input.start ? parseDay(input.start, today, tz, "start") : addDays(to, -(opts.defaultDays - 1));
  }
  let clamped = false;
  if (to > today) {
    to = today;
    clamped = true;
  }
  if (from > to) throw new Error(`The range starts (${from}) after it ends (${to}).`);
  const days = daysBetween(from, to);
  if (days > opts.maxDays) {
    throw new Error(`The range ${from}..${to} is ${days} days; this tool accepts at most ${opts.maxDays}. Narrow it or use a coarser tool.`);
  }
  return { from, to, days, clamped };
}

/** The equally long range that ends the day before `range` starts. */
export function previousRange(range: DateRange): DateRange {
  const to = addDays(range.from, -1);
  return { from: addDays(to, -(range.days - 1)), to, days: range.days };
}
