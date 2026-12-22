import { startsQuotedThread } from "./style/metrics.js";

/** Zero-width characters and direction overrides: preheader padding, or a way to disguise text. The emoji joiner stays. */
const INVISIBLE = /[\u00ad\u034f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
const SPACES = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\t]/g;
/** How an HTML email shows its pictures once it is text: "[https://…/logo.png]", "[cid:…]", "[image: Logo]" */
const PICTURES = /\[(?:https?:\/\/[^\]\s]{1,2000}\.(?:png|jpe?g|gif|webp|svg|bmp)(?:[?#][^\]\s]{0,2000})?|cid:[^\]]{0,300}|image:[^\]]{0,300})\]/gi;
const RULE = /^[\s\-_=*~•·.—–]{4,}$/;
const FORWARDED = /^-{2,}\s*(forwarded message|messaggio inoltrato)\s*-{2,}\s*$/im;

/**
 * The text of an email as a person would read it: no pictures, padding or doubled links, and the
 * earlier messages of the thread apart. Links keep their full address, so the reader can show where they go.
 */
export function readableEmail(raw: string): { body: string; quoted: string } {
  // Strangers write this: every pattern is bounded, so no email can keep Toro busy
  const text = raw
    .replace(/\r\n?/g, "\n").replace(INVISIBLE, "").replace(SPACES, " ")
    .replace(PICTURES, " ").replace(/ {2,}/g, " ")
    // "a@x.test [a@x.test]", "https://x.test <https://x.test>": the address is already there
    .replace(/(?<!\S)(\S{3,300}) ?\n?[[<](?:mailto:)?\1\/?[\]>]/g, "$1")
    .replace(/ ?<mailto:[^>\s]{0,300}>/gi, "")
    // "Confirm [https://…]", often wrapped to the next line. Without a word before it, it was a picture
    .replace(/(?<=\S) ?\n? ?[[<](https?:\/\/[^\]>\s]{1,4000})[\]>]/g, " $1")
    .replace(/^ ?\[https?:\/\/[^\]\s]{1,4000}\] ?$/gm, "");
  const { body, quoted } = splitThread(text);
  return { body: tidy(body), quoted: tidy(quoted) };
}

function splitThread(text: string): { body: string; quoted: string } {
  const all = { body: text, quoted: "" };
  if (FORWARDED.test(text)) return all; // the forwarded message is what he has to read
  const lines = text.split("\n");
  let at = lines.findIndex((_, i) => startsQuotedThread(lines, i));
  if (at < 0) {
    // No header, only a block of "> …" at the end
    at = lines.length;
    while (at > 0 && /^\s*(>|$)/.test(lines[at - 1])) at--;
    if (!lines.slice(at).some((line) => line.trim())) return all;
  }
  const body = lines.slice(0, at).join("\n");
  return tidy(body) ? { body, quoted: lines.slice(at).join("\n") } : all;
}

function tidy(text: string): string {
  return text.split("\n")
    .map((line) => (RULE.test(line) ? "" : line.trim()))
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
