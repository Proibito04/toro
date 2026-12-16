import { describe, expect, it } from "vitest";
import { chunkTelegramMessage, markdownToTelegramHtml } from "../src/bot/formatters.js";

describe("Telegram Markdown → HTML formatter & chunker", () => {
  it("converts headings, bold, italic, strikethrough, bullets, blockquotes, links, and code safely", () => {
    const md = [
      "### Summary",
      "This has **bold**, *italic*, ~~old~~, and `const x = a < b && c > d`.",
      "- First item with [Docs](https://example.com/a?x=1&y=2)",
      "> Quoted note with <b>raw html</b>",
      "```ts",
      "if (a < b && c > 0) console.log('**not bold**');",
      "```",
    ].join("\n");

    const html = markdownToTelegramHtml(md);

    expect(html).toContain("<b>Summary</b>");
    expect(html).toContain("<b>bold</b>");
    expect(html).toContain("<i>italic</i>");
    expect(html).toContain("<s>old</s>");
    expect(html).toContain("<code>const x = a &lt; b &amp;&amp; c &gt; d</code>");
    expect(html).toContain("• First item with <a href=\"https://example.com/a?x=1&amp;y=2\">Docs</a>");
    expect(html).toContain("<blockquote>Quoted note with &lt;b&gt;raw html&lt;/b&gt;</blockquote>");
    expect(html).toContain(
      '<pre><code class="language-ts">if (a &lt; b &amp;&amp; c &gt; 0) console.log(\'**not bold**\');</code></pre>'
    );
  });

  it("keeps fenced code blocks balanced when chunking long messages", () => {
    const longCode = "```js\n" + "const line = 1234567890;\n".repeat(40) + "```";
    const chunks = chunkTelegramMessage(longCode, 300);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      const fenceCount = (chunk.match(/^```/gm) ?? []).length;
      expect(fenceCount % 2).toBe(0);
      const html = markdownToTelegramHtml(chunk);
      expect(html).toContain('<pre><code class="language-js">');
    }
  });
});
