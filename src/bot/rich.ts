/**
 * Helpers for Telegram rich messages (Bot API 10.1+, `sendRichMessage`).
 *
 * Formatting is split by source:
 * - Free-form LLM replies are Markdown the model writes; they go out in the
 *   `markdown` field after `prepareRichMarkdown` makes stray HTML and `$` safe.
 * - Messages built by code (jobs report, turn status) are rich HTML templates;
 *   every dynamic value goes through `escapeRichHtml`.
 */

/** Rich messages allow 32,768 characters; keep headroom for escapes. */
export const RICH_MAX_LEN = 30_000;
/** An ordinary message, which is also what replaces a refused rich one. */
export const PLAIN_MAX_LEN = 4096;

/** Shows the characters that could disguise a name, an address or a file extension. As in the web app. */
export function revealHidden(text: string): string {
  return text.replace(/[\p{Cf}\p{Cc}]/gu, (char) =>
    char === "\n" ? char : `⟦U+${char.codePointAt(0)!.toString(16).padStart(4, "0").toUpperCase()}⟧`);
}

export function escapeRichHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** HTML tags an LLM reply may use inside Rich Markdown. Anything else is shown as literal text. */
const LLM_ALLOWED_TAGS = [
  "a", "aside", "b", "blockquote", "br", "caption", "cite", "code", "del", "details", "em",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "input", "ins", "li", "mark", "ol",
  "p", "pre", "s", "strike", "strong", "sub", "summary", "sup", "table", "td", "tg-spoiler",
  "th", "tr", "u", "ul",
];

// A `<` that does not open an allowed tag or an autolink gets a Markdown backslash escape.
const STRAY_LT = new RegExp(
  `<(?!/?(?:${LLM_ALLOWED_TAGS.join("|")})(?=[\\s/>])[^<>]*>|(?:https?|mailto):[^\\s<>]+>)`,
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

  let text = markdown.replace(/\r\n/g, "\n");
  // Fenced blocks (an unclosed fence runs to the end), then inline code spans.
  text = text.replace(/```[\s\S]*?(?:```|$)/g, stash);
  text = text.replace(/`[^`\n]+`/g, stash);

  text = text.replace(STRAY_LT, "\\<");
  text = text.replace(/(?<![\\$])\$(?=\d)/g, "\\$");

  return text.replace(/\u0000C(\d+)\u0000/g, (_m, i: string) => code[Number(i)]);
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

export function isMessageNotModifiedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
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
