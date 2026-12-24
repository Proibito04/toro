/**
 * Helpers for Telegram rich messages (Bot API 10.1+, `sendRichMessage`).
 *
 * Formatting is split by source:
 * - Free-form LLM replies are Markdown the model writes; they go out in the
 *   `markdown` field after `prepareRichMarkdown` makes stray HTML and `$` safe.
 * - Messages built by code (jobs report, turn status) are rich HTML templates;
 *   every dynamic value goes through `escapeRichHtml`.
 */

import type { RichBlock, RichText } from "grammy/types";
import { errorMessage } from "../utils/text.js";

/** Rich messages allow 32,768 characters; keep headroom for escapes. */
export const RICH_MAX_LEN = 30_000;
/** An ordinary message, which is also what replaces a refused rich one. */
export const PLAIN_MAX_LEN = 4096;

/** Shows the characters that could disguise a name, an address or a file extension. As in the web app. */
export function revealHidden(text: string): string {
  return text.replace(/[\p{Cf}\p{Cc}]/gu, (char) =>
    char === "\n" ? char : `⟦U+${char.codePointAt(0)!.toString(16).padStart(4, "0").toUpperCase()}⟧`);
}

/** Ordinary Telegram HTML text leaves quotes as written. */
export function escapeHtml(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Rich HTML templates and double-quoted attributes also escape the double quote. */
export function escapeRichHtml(input: string): string {
  return escapeHtml(input).replace(/"/g, "&quot;");
}

/** HTML tags an LLM reply may use inside Rich Markdown. Anything else is shown as literal text. */
const LLM_ALLOWED_TAGS = [
  "a", "aside", "b", "blockquote", "br", "caption", "cite", "code", "del", "details", "em",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "input", "ins", "li", "mark", "ol",
  "p", "pre", "s", "strike", "strong", "sub", "summary", "sup", "table", "td", "tg-spoiler",
  "th", "tr", "u", "ul",
];

// A `<` that does not open an allowed tag or an autolink gets a Markdown backslash escape, unless it
// already has one. After an even number of backslashes it does not: those only escape each other.
const STRAY_LT = new RegExp(
  `(?<!(?:^|[^\\\\])(?:\\\\{2})*\\\\)<(?!/?(?:${LLM_ALLOWED_TAGS.join("|")})(?=[\\s/>])[^<>]*>|(?:https?|mailto):[^\\s<>]+>)`,
  "gi"
);

/**
 * Makes LLM Markdown safe for the rich `markdown` field without touching code:
 * - escapes `<` unless it opens an allowed tag (so `Vec<String>` or `a < b` stay text,
 *   and media/button tags from injected content are never rendered);
 * - escapes `$` before a digit so prices like `$5 and $10` are not read as a formula.
 */
export function prepareRichMarkdown(markdown: string): string {
  const code: string[] = [];
  const stash = (m: string) => {
    code.push(m);
    return `\u0000C${code.length - 1}\u0000`;
  };

  let text = markdown.replace(/\u0000/g, "").replace(/\r\n/g, "\n");
  // Fenced blocks (an unclosed fence runs to the end), then inline code spans.
  text = text.replace(/```[\s\S]*?(?:```|$)/g, stash);
  text = text.replace(/(?<!\\)`[^`\n]+`/g, stash);

  text = text.replace(STRAY_LT, "\\<");
  text = text.replace(/(?<![\\$])\$(?=\d)/g, "\\$");

  return text.replace(/\u0000C(\d+)\u0000/g, (_m, i: string) => code[Number(i)]);
}

/**
 * A draft or a name inside a Markdown message, shown letter by letter. What Edoardo approves must be
 * what goes out, so its Markdown, HTML and line breaks stay visible instead of formatting the card.
 */
export function literalMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\\`*_~=|[\]<>$&]/g, "\\$&")
    // At the start of a line these open a heading, a list or a rule, and spaces open a code block
    .replace(/^([ \t]*)(?:([#+-])|(\d+)([.)]))?/gm, (_m, indent: string, mark = "", digits = "", point = "") =>
      indent.replace(/ /g, "\u00a0").replace(/\t/g, "\u00a0\u00a0") + (mark && `\\${mark}`) + (digits && `${digits}\\${point}`))
    // A single line break is otherwise read as a space
    .replace(/(?<=\S)[ \t]*\n(?=[^\n])/g, "  \n");
}

/** Plain-text rendering of a rich HTML template, used when a rich send is refused. */
export function richHtmlToPlainText(html: string): string {
  return html
    .replace(/<li>\s*<input\b[^>]*\bchecked\b[^>]*>/gi, "☑ ")
    .replace(/<li>\s*<input\b[^>]*>/gi, "☐ ")
    .replace(/<li\b[^>]*>/gi, "• ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n────────\n")
    .replace(/<\/t[dh]>/gi, "  ")
    .replace(/<\/(?:p|h[1-6]|li|tr|ul|ol|table|blockquote|summary|caption|footer|pre|details)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function plainRichText(text: RichText): string {
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return text.map(plainRichText).join("");
  if ("text" in text) return plainRichText(text.text);
  if ("alternative_text" in text) return text.alternative_text;
  return "expression" in text ? text.expression : "";
}

/** What a message says when Telegram gives it back as blocks: a rich message has no `text`. */
export function richBlocksToPlainText(blocks: RichBlock[]): string {
  return blocks.map((block) => {
    if (block.type === "list") {
      return block.items.map(({ label, blocks: content }) => `${label} ${richBlocksToPlainText(content)}`).join("\n");
    }
    if (block.type === "table") {
      return block.cells.map((row) => row.map(({ text = "" }) => plainRichText(text)).join("  ")).join("\n");
    }
    const summary = "summary" in block ? `${plainRichText(block.summary)}\n` : "";
    if ("blocks" in block) return summary + richBlocksToPlainText(block.blocks);
    if ("text" in block) return plainRichText(block.text);
    return "expression" in block ? block.expression : "";
  }).filter(Boolean).join("\n\n");
}

export function isMessageNotModifiedError(err: unknown): boolean {
  const msg = errorMessage(err);
  return msg.toLowerCase().includes("message is not modified");
}

/** A collapsed `<details>` block in Rich Markdown; the legacy fallback shows it as a bold title. */
export function collapsibleMarkdown(title: string, bodyMarkdown: string): string {
  return `<details><summary>${escapeRichHtml(title)}</summary>\n\n${bodyMarkdown.trim()}\n\n</details>`;
}

/** Git diff stat appended to Codex results, folded so the answer stays on top. */
export function gitSummaryMarkdown(gitDiffStat: string | null | undefined): string {
  return gitDiffStat ? `\n\n${collapsibleMarkdown("Git summary", `\`\`\`\n${gitDiffStat}\n\`\`\``)}` : "";
}
