import { InlineKeyboard } from "grammy";
import type { AlertMuteRow } from "../db/schema.js";
import type { AttentionBoardEntry, AttentionNotification } from "../services/attention.service.js";
import { sourceLabel } from "../services/link.service.js";
import { formatDuration } from "../utils/time.js";
import { formatDue } from "./reminder-board.view.js";
import { escapeRichHtml as esc } from "./rich.js";

/**
 * Pure rendering for the 🔔 Alerts live board (pinned), item detail, AI/manual reply
 * preview, snoozed/muted views, urgent VIP/mention ping cards, and calm digests.
 *
 * Callback data (≤ 64 bytes):
 *   ab:<nav>[:<arg>]           board navigation (home, ref, snz, mut, um:<muteId>, post)
 *   ai:<act>:<itemId>[:<arg>]  item actions (o, dr, rp, sd, ed, sz, us, td, dn, mt, bk)
 */

const MAX_BOARD_ITEMS = 25;
const URGENT_WAIT_MS = 3 * 3600_000;
/** Together with its heading, this still fits in an ordinary message. */
const MAX_REPLY_PREVIEW = 3500;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : clean;
}

function clipMultiline(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : clean;
}

function entryHeadline(entry: AttentionBoardEntry): string {
  const isDm = entry.conversation.chatType === "dm";
  if (isDm) return entry.senderName ?? entry.conversation.title;
  return entry.conversation.title;
}

function entrySnippet(entry: AttentionBoardEntry): string {
  if (entry.summary) return clip(entry.summary, 90);
  const last = entry.messages[entry.messages.length - 1];
  if (!last) return "";
  const isGroup = entry.conversation.chatType !== "dm";
  const prefix = isGroup && last.senderName ? `${last.senderName}: ` : "";
  return clip(`${prefix}${last.content}`, 90);
}

function ageLabel(waitingMs: number): string {
  return waitingMs < 60_000 ? "now" : formatDuration(waitingMs);
}

export interface AlertsBoardViewData {
  waiting: AttentionBoardEntry[];
  snoozedCount: number;
  mutedCount: number;
}

export function renderAlertsBoard(data: AlertsBoardViewData): { html: string; keyboard: InlineKeyboard } {
  const total = data.waiting.length;
  const blocks: string[] = [`<h3>🔔 Waiting on you · ${total}</h3>`];

  const ordered: AttentionBoardEntry[] = [];
  if (total === 0) {
    blocks.push("<p>All caught up ✨</p>");
    if (data.snoozedCount > 0) {
      blocks.push(`<p><i>💤 ${data.snoozedCount} snoozed</i></p>`);
    }
  } else {
    const shown = data.waiting.slice(0, MAX_BOARD_ITEMS);
    const sections: Array<{ title: string; items: AttentionBoardEntry[] }> = [
      { title: "🔥 Urgent", items: shown.filter((e) => e.priority === "urgent") },
      {
        title: "🔴 Waiting 3h+",
        items: shown.filter((e) => e.priority !== "urgent" && e.waitingMs >= URGENT_WAIT_MS),
      },
      {
        title: "🟡 Waiting",
        items: shown.filter((e) => e.priority !== "urgent" && e.waitingMs < URGENT_WAIT_MS),
      },
    ];

    for (const section of sections) {
      if (section.items.length === 0) continue;
      const lines = section.items.map((entry) => {
        ordered.push(entry);
        const n = ordered.length;
        const name = esc(clip(entryHeadline(entry), 38));
        const meta = `${esc(entry.platform)} · ${esc(ageLabel(entry.waitingMs))}`;
        const snippet = entrySnippet(entry);
        const tail = snippet ? ` — ${esc(snippet)}` : "";
        return `<b>${n}.</b> <b>${name}</b> · <i>${meta}</i>${tail}`;
      });
      blocks.push(`<h4>${section.title}</h4><p>${lines.join("<br>")}</p>`);
    }

    if (total > shown.length) {
      blocks.push(`<p><i>…and ${total - shown.length} more</i></p>`);
    }
    if (data.snoozedCount > 0) {
      blocks.push(`<p><i>💤 ${data.snoozedCount} snoozed</i></p>`);
    }
  }

  const kb = new InlineKeyboard();
  ordered.forEach((entry, i) => {
    if (i > 0 && i % 6 === 0) kb.row();
    kb.text(String(i + 1), `ai:o:${entry.item.id}`);
  });
  if (ordered.length > 0) kb.row();
  kb.text("🔄 Refresh", "ab:ref");
  if (data.snoozedCount > 0) kb.text(`💤 Snoozed (${data.snoozedCount})`, "ab:snz");
  if (data.mutedCount > 0) kb.text(`🔇 Muted (${data.mutedCount})`, "ab:mut");

  return { html: blocks.join("\n"), keyboard: kb };
}

export function renderAlertDetail(
  entry: AttentionBoardEntry,
  options: { backToBoard: boolean; statusNote?: string; draftReady?: boolean; canAskChatgpt?: boolean }
): { html: string; keyboard: InlineKeyboard } {
  const isGroup = entry.conversation.chatType !== "dm";
  const icon = entry.priority === "urgent" ? "🔥" : "💬";
  const title = entryHeadline(entry);
  const metaParts = [entry.platform];
  if (isGroup && entry.senderName) metaParts.push(entry.senderName);
  metaParts.push(`waiting ${ageLabel(entry.waitingMs)}`);

  const blocks: string[] = [
    `<h3>${icon} ${esc(clip(title, 60))}</h3>`,
    `<p><i>${esc(metaParts.join(" · "))}</i></p>`,
  ];
  if (entry.summary) {
    blocks.push(`<p>${esc(clipMultiline(entry.summary, 300))}</p>`);
  }

  const msgs = entry.messages.slice(-4);
  if (msgs.length > 0) {
    const quoted = msgs
      .map((m) => {
        const body = esc(clipMultiline(m.content, 400));
        return isGroup ? `<b>${esc(m.senderName ?? "?")}:</b> ${body}` : body;
      })
      .join("<br>");
    blocks.push(`<blockquote>${quoted}</blockquote>`);
  }

  if (entry.conversation.summary) {
    blocks.push(`<p><i>📝 ${esc(clip(entry.conversation.summary, 220))}</i></p>`);
  }
  if (options.statusNote) {
    blocks.push(`<p><b>${esc(options.statusNote)}</b></p>`);
  }

  const id = entry.item.id;
  const kb = new InlineKeyboard();
  if (entry.deepLink) kb.url("↗️ Open", entry.deepLink);
  kb.text(options.draftReady ? "✍️ Draft ready" : "✍️ Draft", `ai:dr:${id}`).text("💬 Reply", `ai:rp:${id}`);
  if (options.canAskChatgpt) kb.row().text("🤖 Ask ChatGPT", `ai:gpt:${id}`);
  kb.row()
    .text("⏰ 2h", `ai:sz:${id}:120`)
    .text("🌅 Tomorrow", `ai:sz:${id}:tom`)
    .text("📌 TODO", `ai:td:${id}`);
  kb.row()
    .text("✅ Done", `ai:dn:${id}`)
    .text("🔕 Mute", `ai:mt:${id}`);
  if (options.backToBoard) {
    kb.text("← Back", "ab:home");
  } else {
    kb.text("← Compact", `ai:bk:${id}`);
  }

  return { html: blocks.join("\n"), keyboard: kb };
}

export function renderAlertDrafting(entry: AttentionBoardEntry): { html: string; keyboard: InlineKeyboard } {
  const title = entryHeadline(entry);
  const html = [
    `<h3>✍️ Drafting reply…</h3>`,
    `<p><i>Reading recent messages in ${esc(clip(title, 50))} (${esc(entry.platform)})…</i></p>`,
  ].join("\n");
  const kb = new InlineKeyboard().text("← Cancel", `ai:o:${entry.item.id}`);
  return { html, keyboard: kb };
}

export function renderAlertReplyPreview(input: {
  entry: AttentionBoardEntry;
  text: string;
  source: "ai" | "manual";
  /** Recipient and subject of an email */
  destination?: string;
  canAskChatgpt?: boolean;
  error?: string;
}): { html: string; keyboard: InlineKeyboard } {
  const { entry, text, source, destination, error } = input;
  const isGroup = entry.conversation.chatType !== "dm";
  const target = isGroup
    ? `${entry.conversation.title}`
    : (entry.senderName ?? entry.conversation.title);
  const heading = source === "ai" ? "✍️ Draft reply" : "💬 Reply ready";
  const shown = clipMultiline(text, MAX_REPLY_PREVIEW);

  const blocks = [
    `<h3>${heading} · ${esc(clip(target, 50))}</h3>`,
    `<p><i>${esc(entry.platform)}${isGroup && entry.senderName ? ` · replying to ${esc(entry.senderName)}` : ""}</i></p>`,
    ...(destination ? [`<p><i>${esc(clip(destination, 200))}</i></p>`] : []),
    `<blockquote>${esc(shown)}</blockquote>`,
  ];
  // Send delivers the whole text, also the part that does not fit here
  const hidden = text.trim().length - shown.replace(/…$/, "").length;
  if (shown !== text.trim()) blocks.push(`<p>⚠️ <b>${hidden} more characters are not shown.</b> Send delivers them too.</p>`);
  if (error) {
    blocks.push(`<p>⚠️ <b>Not sent:</b> ${esc(error)}</p>`);
  }

  const id = entry.item.id;
  const kb = new InlineKeyboard()
    .text("📤 Send", `ai:sd:${id}`)
    .text("✏️ Edit", `ai:ed:${id}`);
  if (source === "ai") kb.text("🔄 Redraft", `ai:dr:${id}`);
  if (input.canAskChatgpt) kb.row().text("🤖 Ask ChatGPT", `ai:gpt:${id}`);
  kb.row().text("← Back", `ai:o:${id}`);

  return { html: blocks.join("\n"), keyboard: kb };
}

/** Second tap of "Ask ChatGPT": Telegram buttons can open a link only when it is known beforehand. */
export function renderAskChatgpt(url: string, backTo: string): { html: string; keyboard: InlineKeyboard } {
  return {
    html: [
      "<h3>🤖 Ask ChatGPT</h3>",
      "<p>ChatGPT reads the message from Toro, looks in your documents, chats and photos, and saves the reply you confirm as a draft here. Nothing is sent until you approve it.</p>",
    ].join("\n"),
    keyboard: new InlineKeyboard().url("Open ChatGPT ↗️", url).row().text("← Back", backTo),
  };
}

export function renderUrgentPingCard(
  entry: AttentionBoardEntry,
  notification?: Pick<AttentionNotification, "kind" | "reason" | "waitingMs">
): { html: string; keyboard: InlineKeyboard } {
  const isGroup = entry.conversation.chatType !== "dm";
  const who = entry.senderName ?? entry.conversation.title;
  const where = isGroup ? `${entry.conversation.title} · ${entry.platform}` : entry.platform;
  const kind = notification?.kind ?? "new";
  const reason = notification?.reason ?? entry.reason;
  const waitingMs = notification?.waitingMs ?? entry.waitingMs;

  let header: string;
  if (kind === "followup") {
    header = `⏰ Still waiting (${ageLabel(waitingMs)}) · ${who} · ${where}`;
  } else if (reason === "vip") {
    header = `🔥 ${who} · ${where}`;
  } else if (reason === "mention") {
    header = `📣 ${who} tagged you · ${where}`;
  } else {
    header = `🔔 ${who} · ${where}`;
  }

  const blocks: string[] = [`<h4>${esc(clip(header, 110))}</h4>`];
  if (entry.summary) {
    blocks.push(`<p>${esc(clipMultiline(entry.summary, 280))}</p>`);
  }

  const shown = entry.messages.slice(-3);
  if (shown.length > 0) {
    const quoted = shown
      .map((m) => {
        const body = esc(clipMultiline(m.content, 450));
        return isGroup ? `<b>${esc(m.senderName ?? "?")}:</b> ${body}` : body;
      })
      .join("<br>");
    blocks.push(`<blockquote>${quoted}</blockquote>`);
  }

  const id = entry.item.id;
  const kb = new InlineKeyboard();
  if (entry.deepLink) kb.url("↗️ Open", entry.deepLink);
  kb.text("✍️ Draft", `ai:dr:${id}`).text("💬 Reply", `ai:rp:${id}`);
  kb.row()
    .text("⏰ 2h", `ai:sz:${id}:120`)
    .text("📌 TODO", `ai:td:${id}`)
    .text("✅ Done", `ai:dn:${id}`)
    .text("⋯", `ai:o:${id}`);

  return { html: blocks.join("\n"), keyboard: kb };
}

export function renderDigestPing(input: {
  reason: "scheduled" | "morning";
  entries: AttentionBoardEntry[];
}): { html: string; keyboard: InlineKeyboard } {
  const { reason, entries } = input;
  const title =
    reason === "morning"
      ? `🌅 Overnight waiting · ${entries.length}`
      : `🔔 Waiting on you · ${entries.length}`;
  const lines = entries.slice(0, 8).map((e) => {
    const name = esc(clip(entryHeadline(e), 35));
    const meta = `${esc(e.platform)} · ${esc(ageLabel(e.waitingMs))}`;
    const snippet = entrySnippet(e);
    return `• <b>${name}</b> · <i>${meta}</i>${snippet ? ` — ${esc(snippet)}` : ""}`;
  });
  if (entries.length > 8) {
    lines.push(`<i>…and ${entries.length - 8} more</i>`);
  }
  const html = [`<h4>${title}</h4>`, `<p>${lines.join("<br>")}</p>`].join("\n");
  const kb = new InlineKeyboard().text("📋 Open board", "ab:post");
  return { html, keyboard: kb };
}

export function renderSnoozedView(
  snoozed: AttentionBoardEntry[],
  now: Date
): { html: string; keyboard: InlineKeyboard } {
  const blocks: string[] = [`<h3>💤 Snoozed · ${snoozed.length}</h3>`];
  const kb = new InlineKeyboard();
  if (snoozed.length === 0) {
    blocks.push("<p>No snoozed alerts.</p>");
  } else {
    const shown = snoozed.slice(0, 15);
    const lines = shown.map((entry, i) => {
      const name = esc(clip(entryHeadline(entry), 38));
      const until = entry.snoozedUntil ? formatDue(entry.snoozedUntil, now) : "soon";
      const snippet = entrySnippet(entry);
      return `<b>${i + 1}.</b> <b>${name}</b> · <i>${esc(entry.platform)} · until ${esc(until)}</i>${snippet ? ` — ${esc(snippet)}` : ""}`;
    });
    blocks.push(`<p>${lines.join("<br>")}</p>`);
    blocks.push("<p><i>Tap a number to wake it back onto the board now:</i></p>");
    shown.forEach((entry, i) => {
      if (i > 0 && i % 6 === 0) kb.row();
      kb.text(`🔔 ${i + 1}`, `ai:us:${entry.item.id}`);
    });
    kb.row();
  }
  kb.text("← Back", "ab:home");
  return { html: blocks.join("\n"), keyboard: kb };
}

export function renderMutedView(muted: AlertMuteRow[]): { html: string; keyboard: InlineKeyboard } {
  const blocks: string[] = [`<h3>🔇 Muted chats · ${muted.length}</h3>`];
  const kb = new InlineKeyboard();
  if (muted.length === 0) {
    blocks.push("<p>No muted chats.</p>");
  } else {
    const shown = muted.slice(0, 15);
    const lines = shown.map((m, i) => {
      const plat = sourceLabel(m.source);
      return `<b>${i + 1}.</b> <b>${esc(clip(m.title || m.externalId, 45))}</b> · <i>${esc(plat)}</i>`;
    });
    blocks.push(`<p>${lines.join("<br>")}</p>`);
    blocks.push("<p><i>Messages and context stay tracked. Tap a number to unmute alerts:</i></p>");
    shown.forEach((m, i) => {
      if (i > 0 && i % 5 === 0) kb.row();
      kb.text(`🔊 ${i + 1}`, `ab:um:${m.id}`);
    });
    kb.row();
  }
  kb.text("← Back", "ab:home");
  return { html: blocks.join("\n"), keyboard: kb };
}
