const TELEGRAM_MAX_LEN = 3600;

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(input: string): string {
  return escapeHtml(input).replace(/"/g, "&quot;");
}

/**
 * Converts standard LLM Markdown into Telegram-compatible HTML (`parse_mode: "HTML"`).
 * Protects fenced code blocks and inline code first so code content is never mangled.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\u0000PH${idx}\u0000`;
  };

  let text = markdown.replace(/\u0000/g, "").replace(/\r\n/g, "\n");

  // 1. Protect fenced code blocks ```lang\n...\n```
  text = text.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n?([\s\S]*?)```/g, (_m, lang: string, code: string) => {
    const cleanCode = escapeHtml(code.replace(/\n$/, ""));
    const cls = lang ? ` class="language-${escapeHtmlAttr(lang)}"` : "";
    return stash(`<pre><code${cls}>${cleanCode}</code></pre>`);
  });

  // 2. Protect inline code `...`, then characters that a backslash keeps as they are
  text = text.replace(/(?<!\\)`([^`\n]+)`/g, (_m, code: string) => {
    return stash(`<code>${escapeHtml(code)}</code>`);
  });
  text = text.replace(/\\([!-/:-@[-`{-~])/g, (_m, char: string) => stash(escapeHtml(char)));

  // 2b. Degrade rich-only syntax (this converter is the fallback when a rich send is refused):
  // collapsible blocks lose their fold, tables become monospace, task items get boxes.
  text = text
    .replace(/<\/?details(?:\s[^>]*)?>/gi, "")
    .replace(/<summary>([\s\S]*?)<\/summary>/gi, (_m, title: string) => `**${title.trim()}**`)
    .replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/(?:^[ \t]*\|.*\|[ \t]*(?:\n|$))+/gm, (table: string) => {
    const rows = table
      .trimEnd()
      .split("\n")
      .filter((row) => !/^[\s|:-]+$/.test(row))
      .map((row) =>
        row
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((cell) => cell.trim())
          .join("  │  ")
      );
    return `${stash(`<pre>${escapeHtml(rows.join("\n"))}</pre>`)}\n`;
  });
  text = text.replace(/^(\s*)[-*+]\s+\[([ xX])\]\s+/gm, (_m, indent: string, mark: string) =>
    `${indent}${mark === " " ? "☐" : "☑"} `
  );

  // 3. Escape raw HTML in remaining text
  text = escapeHtml(text);

  // 4. Convert Markdown links [label](url) -> <a href="url">label</a>
  // (text is already HTML-escaped above, so only escape quotes in href)
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+|tg:\/\/[^\s)]+)\)/g,
    (_m, label: string, url: string) => {
      return stash(`<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`);
    }
  );

  // 5. Block-level transforms line by line (headings, blockquotes, bullets, rules)
  const lines = text.split("\n");
  const outLines: string[] = [];
  let quoteBuf: string[] = [];

  const flushQuote = () => {
    if (quoteBuf.length > 0) {
      outLines.push(`<blockquote>${quoteBuf.join("\n")}</blockquote>`);
      quoteBuf = [];
    }
  };

  for (const line of lines) {
    const quoteMatch = line.match(/^&gt;\s?(.*)$/);
    if (quoteMatch) {
      quoteBuf.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      outLines.push(`<b>${headingMatch[1]}</b>`);
      continue;
    }

    if (/^\s*[-*_]{3,}\s*$/.test(line)) {
      outLines.push("────────");
      continue;
    }

    const bulletMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
    if (bulletMatch) {
      outLines.push(`${bulletMatch[1]}• ${bulletMatch[2]}`);
      continue;
    }

    outLines.push(line);
  }
  flushQuote();

  text = outLines.join("\n");

  // 6. Inline formatting (bold+italic, bold, strikethrough, italic)
  text = text.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "<b><i>$1</i></b>");
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, "<b>$1</b>");
  text = text.replace(/__([^_\n]+?)__/g, "<b>$1</b>");
  text = text.replace(/~~([^~\n]+?)~~/g, "<s>$1</s>");
  text = text.replace(/(^|[\s(>])\*([^*\s][^*\n]*?[^*\s]|[^*\s])\*(?=[\s.,!?:;)<]|$)/g, "$1<i>$2</i>");

  // 7. Restore stashed HTML placeholders, which can be nested
  const restore = (html: string): string =>
    html.replace(/\u0000PH(\d+)\u0000/g, (_m, i: string) => restore(placeholders[Number(i)]));
  return restore(text);
}

/**
 * Splits long Markdown text into Telegram-safe chunks while keeping fenced code blocks balanced.
 */
export function chunkTelegramMessage(text: string, maxLen: number = TELEGRAM_MAX_LEN): string[] {
  const cleaned = text.trim();
  if (!cleaned) return ["(empty)"];
  if (cleaned.length <= maxLen) return [cleaned];

  const chunks: string[] = [];
  let remaining = cleaned;
  let openFenceLang: string | null = null;

  while (remaining.length > maxLen) {
    const prefix = openFenceLang !== null ? `\`\`\`${openFenceLang}\n` : "";
    const budget = maxLen - prefix.length - 6;

    let cut = remaining.lastIndexOf("\n\n", budget);
    if (cut < budget * 0.4) {
      cut = remaining.lastIndexOf("\n", budget);
    }
    if (cut < budget * 0.4) {
      cut = remaining.lastIndexOf(" ", budget);
    }
    if (cut < budget * 0.2) {
      cut = budget;
    }

    let piece = `${prefix}${remaining.slice(0, cut).trimEnd()}`;
    remaining = remaining.slice(cut).trimStart();

    // Track whether a fenced code block is left open at the end of this chunk
    const fenceRegex = /^```([a-zA-Z0-9_+-]*)/gm;
    let match: RegExpExecArray | null;
    let insideFence = false;
    let lastLang = "";
    while ((match = fenceRegex.exec(piece)) !== null) {
      if (!insideFence) {
        insideFence = true;
        lastLang = match[1] ?? "";
      } else {
        insideFence = false;
        lastLang = "";
      }
    }

    if (insideFence) {
      piece += "\n```";
      openFenceLang = lastLang;
    } else {
      openFenceLang = null;
    }

    chunks.push(piece);
  }

  if (remaining) {
    const prefix = openFenceLang !== null ? `\`\`\`${openFenceLang}\n` : "";
    chunks.push(`${prefix}${remaining}`);
  }
  return chunks;
}
