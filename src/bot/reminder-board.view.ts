import { createHash } from "node:crypto";
import { categoryKey } from "../services/categories.js";
import { InlineKeyboard } from "grammy";
import type { ReminderRow } from "../db/schema.js";
import type { ReminderList } from "../services/reminder-lists.js";
import type { ReminderRecurrence } from "../services/reminder.service.js";
import { clip } from "../utils/text.js";
import { escapeRichHtml as esc } from "./rich.js";

/**
 * Rendering of the ⏰ Reminders board (pinned, live), a reminder's own view, the cards
 * (due ping, added, proposal) and the pickers. Pure functions: data in, rich HTML + buttons out.
 *
 * Callback data (≤ 64 bytes):
 *   rb:<nav>[:<arg>]            board navigation (filter, done view, new, refresh)
 *   ri:<act>:<reminderId>[:arg] act on a reminder, then redraw the message it was tapped in
 *   rp:<act>:<actionId>[:arg]   act on a TODO proposal (pending create_reminder action)
 */

export interface BoardProposal {
  id: string;
  title: string;
  dueAt: string | null;
  recurrence?: ReminderRecurrence;
  sourceLabel: string | null;
  sourceMessageId?: string | null;
  categories?: string[];
  notes: string;
}

export interface BoardData {
  now: Date;
  /** Open reminders shown (already filtered) */
  reminders: ReminderRow[];
  proposals: BoardProposal[];
  lists: ReminderList[];
  /** undefined = all, null = uncategorized, otherwise a category key */
  filter: string | null | undefined;
  listName: (slug: string | null) => string;
  /** Heading, e.g. "⏰ Reminders" or "📂 toro · TODO" */
  heading?: string;
  /** The project topic is already filtered */
  fixedList?: boolean;
}

const MAX_ITEMS = 40;
const BOARD_TEXT = { avoidSplitSurrogate: true };
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function clock(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** "today 15:00", "tomorrow 09:00", "yesterday 18:00", "Fri 10:30", "19 Dec 10:30", "12 Jan 2027" */
export function formatDue(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const days = Math.round((startOfDay(d) - startOfDay(now)) / 86_400_000);
  if (days === 0) return `today ${clock(d)}`;
  if (days === 1) return `tomorrow ${clock(d)}`;
  if (days === -1) return `yesterday ${clock(d)}`;
  if (days > 1 && days < 7) return `${WEEKDAY_SHORT[d.getDay()]} ${clock(d)}`;
  const date = `${d.getDate()} ${MONTH_SHORT[d.getMonth()]}`;
  if (d.getFullYear() !== now.getFullYear()) return `${date} ${d.getFullYear()}`;
  return `${date} ${clock(d)}`;
}

type SectionKey = "overdue" | "today" | "tomorrow" | "week" | "later" | "undated";

const SECTIONS: Array<{ key: SectionKey; title: string }> = [
  { key: "overdue", title: "⚠️ Overdue" },
  { key: "today", title: "📅 Today" },
  { key: "tomorrow", title: "🌅 Tomorrow" },
  { key: "week", title: "🗓 Next 7 days" },
  { key: "later", title: "🔭 Later" },
  { key: "undated", title: "📝 No date" },
];

function sectionOf(r: ReminderRow, now: Date): SectionKey {
  if (!r.dueAt) return "undated";
  const due = new Date(r.dueAt);
  if (due.getTime() < now.getTime()) return "overdue";
  const days = Math.round((startOfDay(due) - startOfDay(now)) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "tomorrow";
  if (days < 7) return "week";
  return "later";
}

const RECURRENCE_LABEL: Record<ReminderRecurrence, string> = {
  none: "",
  daily: "every day",
  weekly: "every week",
  monthly: "every month",
};

/** Rows from before the contract can hold another value, shown as it is. */
const repeatLabel = (recurrence = "none") =>
  recurrence === "none" ? null : `🔁 ${RECURRENCE_LABEL[recurrence as ReminderRecurrence] ?? recurrence}`;

/** Short stable callbacks even for long, non-ASCII names and labels containing colons. */
export function categoryToken(slug: string | null): string {
  return slug === null ? "-" : createHash("sha256").update(categoryKey(slug)).digest("base64url").slice(0, 16);
}

export function formatCategories(names: readonly string[] = [], limit = 1000): string {
  return clip(names.map((name) => /\s/u.test(name) ? `🏷 ${name}` : `#${name}`).join("  "), limit, BOARD_TEXT);
}

function itemMeta(r: ReminderRow, data: Pick<BoardData, "now">): string {
  const meta: string[] = [];
  if (r.dueAt) meta.push(formatDue(r.dueAt, data.now));
  if (r.recurrence !== "none") meta.push("🔁");
  if (r.categories?.length) meta.push(formatCategories(r.categories, 70));
  if (r.contactId && r.sourceLabel) meta.push(clip(r.sourceLabel, 55, BOARD_TEXT));
  if (r.notes) meta.push("📝");
  return meta.length ? ` · <i>${esc(meta.join(" · "))}</i>` : "";
}

function proposalLetter(i: number): string {
  return String.fromCharCode(65 + i);
}

/** Short label of a list for a filter button */
function listButtonLabel(l: ReminderList): string {
  return clip(l.name, 18, BOARD_TEXT) + (l.open ? ` ${l.open}` : "");
}

export function renderBoard(data: BoardData): { html: string; keyboard: InlineKeyboard } {
  const total = data.reminders.length;
  // Reserve space for headings, proposals and Telegram's plain-text fallback.
  const proposals = data.proposals.slice(0, 8);
  let remaining = 3600 - proposals.length * 190;
  const shown: ReminderRow[] = [];
  for (const r of data.reminders.slice(0, MAX_ITEMS)) {
    remaining -= clip(r.title, 90, BOARD_TEXT).length + itemMeta(r, data).length + 8;
    if (remaining < 0) break;
    shown.push(r);
  }
  const filterName = data.filter === undefined ? null : data.lists.find((l) => l.slug === data.filter)?.name ?? data.listName(data.filter);
  const heading = data.heading ?? "⏰ Reminders";
  const blocks: string[] = [`<h3>${esc(heading)} · ${total} open</h3>`];
  if (filterName && !data.fixedList) blocks.push(`<p><i>🏷 ${esc(clip(filterName, 100, BOARD_TEXT))}</i></p>`);

  const ordered: ReminderRow[] = [];
  if (total === 0) {
    blocks.push(
      "<p>Nothing to do 🎉</p><p><i>Write a TODO in this topic, e.g. <code>chiamare Rossi domani 15</code> or <code>latte #spesa</code>.</i></p>"
    );
  } else {
    for (const section of SECTIONS) {
      const items = shown.filter((r) => sectionOf(r, data.now) === section.key);
      if (items.length === 0) continue;
      const lines = items.map((r) => {
        ordered.push(r);
        const n = ordered.length;
        return `<b>${n}.</b> ${esc(clip(r.title, 90, BOARD_TEXT))}${itemMeta(r, data)}`;
      });
      blocks.push(`<h4>${section.title}</h4><p>${lines.join("<br>")}</p>`);
    }
    if (total > shown.length) blocks.push(`<p><i>…and ${total - shown.length} more (filter by category)</i></p>`);
  }

  if (proposals.length > 0) {
    const lines = proposals.map((p, i) => {
      const meta = [p.dueAt ? formatDue(p.dueAt, data.now) : null, repeatLabel(p.recurrence), formatCategories(p.categories, 45), p.sourceLabel && clip(p.sourceLabel, 28, BOARD_TEXT)].filter(Boolean).join(" · ");
      return `<b>${proposalLetter(i)}.</b> ${esc(clip(p.title, 80, BOARD_TEXT))}${meta ? ` · <i>${esc(meta)}</i>` : ""}`;
    });
    blocks.push(`<h4>💡 To approve · ${data.proposals.length}</h4><p>${lines.join("<br>")}</p>`);
  }

  const kb = new InlineKeyboard();
  ordered.forEach((r, i) => {
    if (i > 0 && i % 6 === 0) kb.row();
    kb.text(String(i + 1), `ri:o:${r.id}`);
  });
  if (ordered.length > 0) kb.row();
  proposals.forEach((p, i) => {
    if (i > 0 && i % 3 === 0) kb.row();
    kb.text(`✅ ${proposalLetter(i)}`, `rp:ok:${p.id}`).text(`❌ ${proposalLetter(i)}`, `rp:no:${p.id}`);
  });
  if (proposals.length > 0) kb.row();

  if (!data.fixedList) {
    const withItems = data.lists.filter((l) => l.open > 0);
    if (withItems.some((l) => l.slug !== null) || data.filter !== undefined) {
      kb.text(data.filter === undefined ? "• Tutte" : "Tutte", "rb:f:all");
      for (const l of withItems.filter((l) => l.slug).slice(0, 2)) {
        kb.text(`${data.filter === l.slug ? "• " : ""}${listButtonLabel(l)}`, `rb:f:${categoryToken(l.slug)}`);
      }
      kb.row().text("🏷 Categorie", "rb:lists").row();
    }
  }
  kb.text("➕ New", "rb:new").text("✔️ Done", "rb:done").text("🔄", "rb:r");
  return { html: blocks.join(""), keyboard: kb };
}

/** Keep category keyboards short, with stable callbacks across reordering and restarts. */
function categoryPage(lists: ReminderList[], requested: number, prefix: string) {
  const size = 16;
  const last = Math.max(0, Math.ceil(lists.length / size) - 1);
  const page = Math.max(0, Math.min(last, Math.trunc(requested)));
  return {
    items: lists.slice(page * size, (page + 1) * size),
    navigation(kb: InlineKeyboard) {
      if (!last) return;
      kb.row();
      if (page > 0) kb.text("‹", `${prefix}:${page - 1}`);
      kb.text(`${page + 1}/${last + 1}`, `${prefix}:${page}`);
      if (page < last) kb.text("›", `${prefix}:${page + 1}`);
    },
  };
}

export function renderListFilter(data: Pick<BoardData, "lists" | "filter">, index = 0): { html: string; keyboard: InlineKeyboard } {
  const kb = new InlineKeyboard().text(data.filter === undefined ? "• Tutte" : "Tutte", "rb:f:all").row();
  const page = categoryPage(data.lists, index, "rb:lists");
  page.items.forEach((l, i) => {
    if (i > 0 && i % 2 === 0) kb.row();
    const selected = data.filter !== undefined && data.filter === l.slug;
    kb.text(`${selected ? "• " : ""}${listButtonLabel(l)}`, `rb:f:${categoryToken(l.slug)}`);
  });
  page.navigation(kb);
  kb.row().text("⬅ Back", "rb:b");
  return { html: "<h3>🏷 Categorie</h3><p>Seleziona una categoria per filtrare i task.</p>", keyboard: kb };
}

export function renderDoneView(rows: ReminderRow[], now: Date): { html: string; keyboard: InlineKeyboard } {
  const shown = rows.slice(0, 15);
  const lines = shown.map(
    (r, i) => `<b>${i + 1}.</b> <s>${esc(clip(r.title, 80, BOARD_TEXT))}</s> ${esc(formatCategories(r.categories, 65))}${r.completedAt ? ` · <i>${esc(formatDue(r.completedAt, now))}</i>` : ""}`
  );
  const kb = new InlineKeyboard();
  shown.forEach((r, i) => {
    if (i > 0 && i % 5 === 0) kb.row();
    kb.text(`↩ ${i + 1}`, `ri:u:${r.id}`);
  });
  if (shown.length) kb.row();
  kb.text("⬅ Back", "rb:b");
  return {
    html: `<h3>✔️ Recently done</h3>${lines.length ? `<p>${lines.join("<br>")}</p><p><i>↩ reopens one.</i></p>` : "<p>Nothing completed yet.</p>"}`,
    keyboard: kb,
  };
}

function reminderDetails(r: ReminderRow, data: Pick<BoardData, "now">): string[] {
  const lines: string[] = [];
  lines.push(r.dueAt ? `📅 ${esc(formatDue(r.dueAt, data.now))}` : "📅 <i>no date</i>");
  const repeats = repeatLabel(r.recurrence);
  if (repeats) lines.push(esc(repeats));
  lines.push(r.categories?.length ? esc(formatCategories(r.categories)) : "🏷 <i>Senza categoria</i>");
  if (r.sourceLabel && (r.source !== "me" || r.contactId)) lines.push(`🔗 ${esc(r.sourceLabel)}`);
  return lines;
}

/** A reminder's own view (in the board message or in a card), with every action. */
export function renderItem(r: ReminderRow, data: Pick<BoardData, "now">): { html: string; keyboard: InlineKeyboard } {
  const open = r.status === "pending" || r.status === "notified";
  const status = r.status === "done" ? " · ✔️ done" : r.status === "cancelled" ? " · 🗑 deleted" : "";
  const blocks = [`<h3>${open ? "📌" : r.status === "done" ? "✔️" : "🗑"} ${esc(r.title)}</h3>`, `<p>${reminderDetails(r, data).join("<br>")}${esc(status)}</p>`];
  if (r.notes) blocks.push(`<blockquote>${esc(clip(r.notes, 800, BOARD_TEXT))}</blockquote>`);

  const kb = new InlineKeyboard();
  if (open) {
    kb.text("✅ Done", `ri:d:${r.id}`).text("⏰ +1h", `ri:z:${r.id}:60`).text("🌅 Tomorrow", `ri:T:${r.id}:m9`).row();
    kb.text("📅 Date", `ri:t:${r.id}`).text("🏷 Categorie", `ri:l:${r.id}`).text(`🔁 ${r.recurrence === "none" ? "Repeat" : r.recurrence}`, `ri:p:${r.id}`).row();
    kb.text("✏️ Rename", `ri:e:${r.id}`).text("📝 Notes", `ri:n:${r.id}`).text("🗑 Delete", `ri:x:${r.id}`).row();
  } else {
    kb.text(r.status === "done" ? "↩ Reopen" : "↩ Restore", `ri:u:${r.id}`).row();
  }
  if (r.sourceMessageId) kb.text("💬 Message preview", `ri:msg:${r.id}`).row();
  kb.text("⬅ Back", `ri:back:${r.id}`);
  return { html: blocks.join(""), keyboard: kb };
}

export type CardKind = "due" | "added" | "updated";

/** A reminder as its own message: due ping, just added, or just changed. Collapses once handled. */
export function renderCard(
  r: ReminderRow,
  kind: CardKind,
  data: Pick<BoardData, "now">
): { html: string; keyboard: InlineKeyboard } {
  const open = r.status === "pending" || r.status === "notified";
  if (!open) {
    const label = r.status === "done" ? "✔️ Done" : "🗑 Deleted";
    return {
      html: `<p>${label}: <s>${esc(r.title)}</s> ${esc(formatCategories(r.categories))}</p>`,
      keyboard: new InlineKeyboard().text(r.status === "done" ? "↩ Undo" : "↩ Restore", `ri:u:${r.id}`),
    };
  }
  const head = kind === "due" ? "⏰" : kind === "added" ? "➕ Added:" : "📌";
  const html = `<p>${head} <b>${esc(r.title)}</b><br>${reminderDetails(r, data).join(" · ")}</p>${r.notes ? `<blockquote>${esc(clip(r.notes, 500, BOARD_TEXT))}</blockquote>` : ""}`;
  const kb = new InlineKeyboard();
  if (kind === "due") {
    kb.text("✅ Done", `ri:d:${r.id}`).text("+15m", `ri:z:${r.id}:15`).text("+1h", `ri:z:${r.id}:60`).row();
    kb.text("🌙 Tonight", `ri:T:${r.id}:t21`).text("🌅 Tomorrow", `ri:T:${r.id}:m9`).text("📅 Other…", `ri:t:${r.id}`);
  } else {
    kb.text("📅 Date", `ri:t:${r.id}`).text("🏷 Categorie", `ri:l:${r.id}`).text("✏️ Rename", `ri:e:${r.id}`).row();
    kb.text("✅ Done", `ri:d:${r.id}`).text("⋯ More", `ri:o:${r.id}`).text("🗑 Undo", `ri:x:${r.id}`);
  }
  if (r.sourceMessageId) kb.row().text("💬 Message preview", `ri:msg:${r.id}`);
  return { html, keyboard: kb };
}

interface DatePreset {
  code: string;
  label: string;
  iso: string | null;
}

function at(base: Date, addDays: number, hour: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + addDays, hour, 0, 0, 0);
}

function nextWeekday(now: Date, weekday: number): number {
  const diff = (weekday - now.getDay() + 7) % 7;
  return diff === 0 ? 7 : diff;
}

/** Quick due times, computed from now (past ones left out). */
export function datePresets(now: Date, currentDue: string | null): DatePreset[] {
  const out: DatePreset[] = [];
  const add = (code: string, label: string, d: Date | null) => {
    if (d && d.getTime() <= now.getTime()) return;
    out.push({ code, label, iso: d ? d.toISOString() : null });
  };
  add("t18", "Today 18:00", at(now, 0, 18));
  add("t21", "Tonight 21:00", at(now, 0, 21));
  add("m9", "Tomorrow 9:00", at(now, 1, 9));
  add("m18", "Tomorrow 18:00", at(now, 1, 18));
  if (now.getDay() !== 6 && now.getDay() !== 0) add("sat", "Saturday 10:00", at(now, nextWeekday(now, 6), 10));
  add("mon", "Monday 9:00", at(now, nextWeekday(now, 1), 9));
  const base = currentDue ? new Date(currentDue) : now;
  const week = new Date(Math.max(base.getTime(), now.getTime()));
  week.setDate(week.getDate() + 7);
  if (!currentDue) week.setHours(9, 0, 0, 0);
  add("w1", "+1 week", week);
  if (currentDue) out.push({ code: "none", label: "No date", iso: null });
  return out;
}

export function presetIso(code: string, now: Date, currentDue: string | null): { found: boolean; iso: string | null } {
  const p = datePresets(now, currentDue).find((x) => x.code === code);
  if (p) return { found: true, iso: p.iso };
  // A preset that passed since the picker was drawn: next day, same time
  if (code === "t18" || code === "t21") {
    return { found: true, iso: at(now, 1, code === "t18" ? 18 : 21).toISOString() };
  }
  return { found: false, iso: null };
}

/** Date picker buttons; prefix "ri" (reminder) or "rp" (proposal). */
export function datePickerKeyboard(prefix: "ri" | "rp", id: string, now: Date, currentDue: string | null): InlineKeyboard {
  const kb = new InlineKeyboard();
  datePresets(now, currentDue).forEach((p, i) => {
    if (i > 0 && i % 2 === 0) kb.row();
    kb.text(p.label, `${prefix}:T:${id}:${p.code}`);
  });
  kb.row().text("⌨️ Type…", `${prefix}:k:${id}`).text("⬅ Back", `${prefix}:back:${id}`);
  return kb;
}

export function listPickerKeyboard(r: ReminderRow, lists: ReminderList[], index = 0): InlineKeyboard {
  const kb = new InlineKeyboard();
  const selected = new Set(r.categories.map(categoryKey));
  const page = categoryPage(lists.filter((l) => l.slug), index, `ri:l:${r.id}`);
  page.items.forEach((l, i) => {
    if (i > 0 && i % 2 === 0) kb.row();
    kb.text(`${selected.has(l.slug!) ? "✓ " : ""}${clip(l.name, 22, BOARD_TEXT)}`, `ri:L:${r.id}:${categoryToken(l.slug)}`);
  });
  page.navigation(kb);
  if (selected.size) kb.row().text("Rimuovi tutte", `ri:L:${r.id}:-`);
  kb.row().text("➕ Aggiungi", `ri:Ln:${r.id}`).text("✓ Fine", `ri:back:${r.id}`);
  return kb;
}

/** A TODO Toro proposes (from a chat, a project check, or on its own): approve before it is added. */
export function renderProposal(
  p: BoardProposal & { status: string; resultReminder?: ReminderRow | null },
  now: Date
): { html: string; keyboard?: InlineKeyboard } {
  const meta = [p.dueAt ? `📅 ${formatDue(p.dueAt, now)}` : "📅 no date", repeatLabel(p.recurrence), formatCategories(p.categories), p.sourceLabel ? `🔗 ${p.sourceLabel}` : null]
    .filter(Boolean)
    .join(" · ");
  if (p.status === "approved" || p.status === "executed") {
    return { html: `<p>✅ Added: <b>${esc(p.title)}</b><br><i>${esc(meta)}</i></p>` };
  }
  if (p.status === "failed") {
    return { html: `<p>⚠️ Could not add: <b>${esc(p.title)}</b></p>` };
  }
  if (p.status !== "pending") {
    return { html: `<p>❌ Dismissed: <s>${esc(p.title)}</s></p>` };
  }
  const html =
    `<p>💡 <b>TODO proposal</b></p><p><b>${esc(p.title)}</b><br><i>${esc(meta)}</i></p>` +
    (p.notes ? `<blockquote>${esc(clip(p.notes, 500, BOARD_TEXT))}</blockquote>` : "");
  const kb = new InlineKeyboard()
    .text("✅ Add", `rp:ok:${p.id}`)
    .text("📅 Date", `rp:t:${p.id}`)
    .text("✏️ Edit", `rp:e:${p.id}`)
    .text("❌ No", `rp:no:${p.id}`);
  if (p.sourceMessageId) kb.row().text("💬 Message preview", `rp:msg:${p.id}`);
  return { html, keyboard: kb };
}
