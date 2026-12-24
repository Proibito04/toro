import { taggedTitle } from "./categories.js";
import type { ReminderRecurrence } from "./reminder.service.js";

/**
 * Deterministic (no AI) reading of a quick-add line, in Italian or English:
 *   "Chiamare Rossi domani alle 15 #lavoro"  -> title "Chiamare Rossi", tomorrow 15:00, category "Lavoro"
 *   "pay rent every month 1/1 9:00"          -> monthly from 1 Jan 09:00
 *   "comprare latte"                          -> no date
 * Times are local (the process TZ, Europe/Rome). A date without a time means 09:00;
 * a time without a date means the next time it happens.
 */

export interface QuickReminder {
  title: string;
  /** ISO-8601, or null when the text names no date/time */
  dueAt: string | null;
  recurrence: ReminderRecurrence;
  categories: string[];
}

const DEFAULT_HOUR = 9;
const B = "(?<![\\p{L}\\d])"; // word start that understands accents
const E = "(?![\\p{L}\\d])"; // word end

const WEEKDAYS: Array<[number, string[]]> = [
  [1, ["lunedì", "lunedi", "lun", "monday", "mon"]],
  [2, ["martedì", "martedi", "mar", "tuesday", "tue", "tues"]],
  [3, ["mercoledì", "mercoledi", "mer", "wednesday", "wed"]],
  [4, ["giovedì", "giovedi", "gio", "thursday", "thu", "thurs"]],
  [5, ["venerdì", "venerdi", "ven", "friday", "fri"]],
  [6, ["sabato", "sab", "saturday", "sat"]],
  [0, ["domenica", "dom", "sunday", "sun"]],
];

const MONTHS: Array<[number, string[]]> = [
  [0, ["gennaio", "gen", "january", "jan"]],
  [1, ["febbraio", "feb", "february"]],
  [2, ["marzo", "mar", "march"]],
  [3, ["aprile", "apr", "april"]],
  [4, ["maggio", "mag", "may"]],
  [5, ["giugno", "giu", "june", "jun"]],
  [6, ["luglio", "lug", "july", "jul"]],
  [7, ["agosto", "ago", "august", "aug"]],
  [8, ["settembre", "set", "sett", "september", "sep", "sept"]],
  [9, ["ottobre", "ott", "october", "oct"]],
  [10, ["novembre", "nov", "november"]],
  [11, ["dicembre", "dic", "december", "dec"]],
];

const weekdayAlt = WEEKDAYS.flatMap(([, names]) => names).sort((a, b) => b.length - a.length).join("|");
const monthAlt = MONTHS.flatMap(([, names]) => names).sort((a, b) => b.length - a.length).join("|");
/** Before the day number ("dec 20") only unambiguous names: "set 2 alarms" or "mar 5" are not dates */
const monthFirstAlt = MONTHS.flatMap(([, names]) => names)
  .filter((n) => !["set", "sett", "mar"].includes(n))
  .sort((a, b) => b.length - a.length)
  .join("|");

function weekdayOf(name: string): number {
  const n = name.toLowerCase();
  return WEEKDAYS.find(([, names]) => names.includes(n))![0];
}

function monthOf(name: string): number {
  const n = name.toLowerCase();
  return MONTHS.find(([, names]) => names.includes(n))![0];
}

interface Parts {
  /** Local calendar day chosen (y, m 0-based, d) */
  day: { y: number; m: number; d: number } | null;
  time: { h: number; min: number } | null;
  /** Minutes from now ("tra 2 ore") */
  relativeMinutes: number | null;
  /** Default hour when only a part of the day was named ("stasera") */
  dayPartHour: number | null;
  recurrence: ReminderRecurrence;
}

function ymd(d: Date) {
  return { y: d.getFullYear(), m: d.getMonth(), d: d.getDate() };
}

function addDays(base: Date, days: number): Date {
  const d = new Date(base);
  d.setDate(d.getDate() + days);
  return d;
}

export function parseQuickReminder(input: string, now: Date = new Date()): QuickReminder {
  const parsed = taggedTitle(input);
  let text = ` ${parsed.title.replace(/\s+/g, " ")} `;
  const parts: Parts = { day: null, time: null, relativeMinutes: null, dayPartHour: null, recurrence: "none" };

  /** Applies a rule once: on a match the matched text is cut out of the title. */
  const take = (pattern: string, handler: (m: RegExpExecArray) => boolean | void): boolean => {
    const re = new RegExp(pattern, "iu");
    const m = re.exec(text);
    if (!m) return false;
    if (handler(m) === false) return false;
    text = `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`;
    return true;
  };

  // Repetition
  take(`${B}(?:ogni|every)\\s+(${weekdayAlt})${E}`, (m) => {
    parts.recurrence = "weekly";
    parts.day = ymd(nextWeekday(now, weekdayOf(m[1]!)));
  });
  take(`${B}(?:ogni\\s+giorno|tutti\\s+i\\s+giorni|giornalmente|every\\s*day|daily)${E}`, () => {
    parts.recurrence = "daily";
  });
  take(`${B}(?:ogni\\s+settimana|settimanalmente|every\\s+week|weekly)${E}`, () => {
    parts.recurrence = "weekly";
  });
  take(`${B}(?:ogni\\s+mese|mensilmente|every\\s+month|monthly)${E}`, () => {
    parts.recurrence = "monthly";
  });

  // Relative: "tra 2 ore", "in 30 min", "tra mezz'ora", "in an hour"
  take(
    `${B}(?:tra|fra|in)\\s+(\\d+)\\s*(minuti|minuto|min|minutes|minute|m|ore|ora|h|hours|hour|hrs|hr|giorni|giorno|g|days|day|d|settimane|settimana|weeks|week)${E}`,
    (m) => {
      const n = Number(m[1]);
      const unit = m[2]!.toLowerCase();
      if (/^(minuti|minuto|min|minutes|minute|m)$/.test(unit)) parts.relativeMinutes = n;
      else if (/^(ore|ora|h|hours|hour|hrs|hr)$/.test(unit)) parts.relativeMinutes = n * 60;
      else if (/^(giorni|giorno|g|days|day|d)$/.test(unit)) parts.day = ymd(addDays(now, n));
      else parts.day = ymd(addDays(now, 7 * n));
    }
  );
  take(`${B}(?:tra|fra)\\s+(?:un'?\\s?ora|un\\s+ora)${E}|${B}in\\s+an\\s+hour${E}`, () => {
    parts.relativeMinutes = 60;
  });
  take(`${B}(?:tra|fra)\\s+mezz'?\\s?ora${E}|${B}in\\s+half\\s+an\\s+hour${E}`, () => {
    parts.relativeMinutes = 30;
  });

  // Day words (longest first)
  take(`${B}(?:dopodomani|day\\s+after\\s+tomorrow)${E}`, () => {
    parts.day = ymd(addDays(now, 2));
  });
  take(`${B}(domani|tomorrow)(?:\\s+(mattina|pomeriggio|sera|morning|afternoon|evening|night))?${E}`, (m) => {
    parts.day = ymd(addDays(now, 1));
    if (m[2]) parts.dayPartHour = dayPartHour(m[2]);
  });
  take(`${B}(?:stasera|tonight|this\\s+evening)${E}`, () => {
    parts.day = ymd(now);
    parts.dayPartHour = 20;
  });
  take(`${B}(?:stamattina|this\\s+morning)${E}`, () => {
    parts.day = ymd(now);
    parts.dayPartHour = 9;
  });
  take(`${B}(?:oggi\\s+pomeriggio|questo\\s+pomeriggio|this\\s+afternoon)${E}`, () => {
    parts.day = ymd(now);
    parts.dayPartHour = 15;
  });
  take(`${B}(?:oggi|today)${E}`, () => {
    parts.day = ymd(now);
  });
  take(`${B}(?:(?:la\\s+)?settimana\\s+prossima|(?:la\\s+)?prossima\\s+settimana|next\\s+week)${E}`, () => {
    parts.day = ymd(nextWeekday(now, 1));
  });
  take(`${B}(?:(?:nel\\s+|questo\\s+)?(?:fine\\s*settimana|weekend))${E}`, () => {
    parts.day = ymd(nextWeekday(now, 6, true));
    parts.dayPartHour ??= 10;
  });
  if (!parts.day) {
    take(
      `${B}(?:(?:il|lo|on|next|prossimo|prossima)\\s+)?(${weekdayAlt})(?:\\s+(prossimo|prossima|next))?(?:\\s+(mattina|pomeriggio|sera|morning|afternoon|evening))?${E}`,
      (m) => {
        // "mar"/"dom"/"sun" alone are too often plain words: need a time or a marker next to them
        const name = m[1]!.toLowerCase();
        const short = name.length <= 3;
        if (short && !/\d/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 8)) && !/^(il|lo|on|next|prossim)/i.test(m[0].trim())) {
          return false;
        }
        parts.day = ymd(nextWeekday(now, weekdayOf(name)));
        if (m[3]) parts.dayPartHour = dayPartHour(m[3]);
      }
    );
  }

  // Explicit dates: 20/12, 20/12/2026, 20-12, "20 dicembre", "dec 20", "il 20"
  if (!parts.day) {
    take(`${B}(\\d{1,2})[/-](\\d{1,2})(?:[/-](\\d{2,4}))?${E}`, (m) => {
      const d = Number(m[1]);
      const mo = Number(m[2]) - 1;
      if (d < 1 || d > 31 || mo < 0 || mo > 11) return false;
      parts.day = withYear(now, mo, d, m[3]);
    });
  }
  if (!parts.day) {
    take(`${B}(?:il\\s+|on\\s+)?(\\d{1,2})\\s+(${monthAlt})\\.?(?:\\s+(\\d{4}))?${E}`, (m) => {
      const d = Number(m[1]);
      if (d < 1 || d > 31) return false;
      parts.day = withYear(now, monthOf(m[2]!), d, m[3]);
    });
  }
  if (!parts.day) {
    take(`${B}(?:on\\s+)?(${monthFirstAlt})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?${E}`, (m) => {
      const d = Number(m[2]);
      if (d < 1 || d > 31) return false;
      parts.day = withYear(now, monthOf(m[1]!), d, m[3]);
    });
  }
  if (!parts.day) {
    take(`${B}(?:il|entro\\s+il)\\s+(\\d{1,2})${E}(?!\\s*[:.]\\d)`, (m) => {
      const d = Number(m[1]);
      if (d < 1 || d > 31) return false;
      // The next month that has this day: "il 31" said in November is 31 December
      let candidate = new Date(now.getFullYear(), now.getMonth(), d);
      for (let ahead = 1; candidate.getDate() !== d || candidate.getTime() < startOfDay(now).getTime(); ahead++) {
        candidate = new Date(now.getFullYear(), now.getMonth() + ahead, d);
      }
      parts.day = ymd(candidate);
    });
  }

  // Times: "alle 15", "alle 15:30", "ore 9", "at 3pm", "15:30", "9.30", "3pm", "15h", "mezzogiorno"
  take(`${B}(?:a\\s+)?(?:mezzogiorno|noon|midday)${E}`, () => {
    parts.time = { h: 12, min: 0 };
  });
  take(`${B}(?:a\\s+)?(?:mezzanotte|midnight)${E}`, () => {
    parts.time = { h: 23, min: 59 };
  });
  if (!parts.time) {
    take(`${B}(?:alle|all'|alle\\s+ore|ore|at|@)\\s*(\\d{1,2})(?:[:.](\\d{2}))?\\s*(am|pm)?${E}`, (m) => {
      const t = clockOf(m[1]!, m[2], m[3]);
      if (!t) return false;
      parts.time = t;
    });
  }
  if (!parts.time) {
    take(`${B}(\\d{1,2})[:.](\\d{2})\\s*(am|pm)?${E}`, (m) => {
      const t = clockOf(m[1]!, m[2], m[3]);
      if (!t) return false;
      parts.time = t;
    });
  }
  if (!parts.time) {
    take(`${B}(\\d{1,2})\\s*(am|pm|h)${E}`, (m) => {
      const t = clockOf(m[1]!, undefined, m[2] === "h" ? undefined : m[2]);
      if (!t) return false;
      parts.time = t;
    });
  }

  const dueAt = resolveDue(parts, now);
  let title = cleanTitle(text);
  if (!title) title = parsed.title;
  return { title, dueAt, recurrence: dueAt ? parts.recurrence : "none", categories: parsed.categories };
}

function dayPartHour(word: string): number {
  const w = word.toLowerCase();
  if (w === "mattina" || w === "morning") return 9;
  if (w === "pomeriggio" || w === "afternoon") return 15;
  return 20;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Next given weekday strictly after today (or today too when allowToday). */
function nextWeekday(now: Date, weekday: number, allowToday = false): Date {
  const diff = (weekday - now.getDay() + 7) % 7;
  return addDays(startOfDay(now), diff === 0 && !allowToday ? 7 : diff);
}

/** A day the month does not have ("31/04") is its last day. */
function withYear(now: Date, month: number, day: number, yearText: string | undefined) {
  const dateIn = (y: number) => new Date(y, month, Math.min(day, new Date(y, month + 1, 0).getDate()));
  if (yearText) {
    const y = Number(yearText);
    return ymd(dateIn(y < 100 ? 2000 + y : y));
  }
  const candidate = dateIn(now.getFullYear());
  return ymd(candidate.getTime() < startOfDay(now).getTime() ? dateIn(now.getFullYear() + 1) : candidate);
}

function clockOf(hText: string, minText: string | undefined, ampm: string | undefined): { h: number; min: number } | null {
  let h = Number(hText);
  const min = minText ? Number(minText) : 0;
  if (ampm) {
    const pm = ampm.toLowerCase() === "pm";
    if (h < 1 || h > 12) return null;
    if (pm && h < 12) h += 12;
    if (!pm && h === 12) h = 0;
  }
  if (h > 23 || min > 59) return null;
  return { h, min };
}

function resolveDue(parts: Parts, now: Date): string | null {
  if (parts.relativeMinutes !== null && !parts.day && !parts.time) {
    return new Date(now.getTime() + parts.relativeMinutes * 60_000).toISOString();
  }
  if (!parts.day && !parts.time) return null;

  if (!parts.day && parts.time) {
    // A time alone: today if still ahead, else tomorrow
    let d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), parts.time.h, parts.time.min);
    if (d.getTime() <= now.getTime()) d = addDays(d, 1);
    return d.toISOString();
  }

  const { y, m, d } = parts.day!;
  const hour = parts.time?.h ?? parts.dayPartHour ?? DEFAULT_HOUR;
  const minute = parts.time?.min ?? 0;
  let due = new Date(y, m, d, hour, minute);
  if (!parts.time && due.getTime() <= now.getTime() && startOfDay(due).getTime() === startOfDay(now).getTime()) {
    // "oggi" said after 09:00: this evening, or in an hour when it is already evening
    due = new Date(y, m, d, 18, 0);
    if (due.getTime() <= now.getTime()) due = roundUpToQuarter(new Date(now.getTime() + 60 * 60_000));
  }
  return due.toISOString();
}

function roundUpToQuarter(d: Date): Date {
  const out = new Date(d);
  out.setSeconds(0, 0);
  const rest = out.getMinutes() % 15;
  if (rest) out.setMinutes(out.getMinutes() + 15 - rest);
  return out;
}

/** Drops the words left dangling once the date is cut out ("chiamare Rossi alle" -> "chiamare Rossi"). */
function cleanTitle(text: string): string {
  // "ricordami di …", "remind me to …", "todo: …" say what it is, not what to do
  let t = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:ricordami|ricordarmi|ricorda(?:mi)? che devo|remind me|todo|da fare)\b\s*(?:di|to|che|:)?\s*/iu, "");
  const dangling = new RegExp(`(?:^|\\s)(?:entro|per|il|lo|la|di|a|da|alle|ore|on|at|by|for|the|e|and|,|-)\\s*$`, "iu");
  const leading = new RegExp(`^(?:entro|per|il|lo|di|a|alle|on|at|by|,|-)\\s+`, "iu");
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t.replace(dangling, "").replace(leading, "").replace(/\s+([,.;:!?])/g, "$1").trim();
    t = t.replace(/[,;:-]+$/g, "").trim();
    if (t === before) break;
  }
  return t;
}
