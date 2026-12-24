import { clip } from "../utils/text.js";
import { stripEmailQuotesAndSignature } from "./style/metrics.js";

/** The few headers that say what kind of email this is, before any AI reads it. */
export interface EmailHeaders {
  replyTo?: string;
  inReplyTo?: string;
  references?: string;
  listId?: string;
  listUnsubscribe?: string;
  precedence?: string;
  autoSubmitted?: string;
  /** Only the topmost one: the receiving server writes it, anything below can be forged */
  authenticationResults?: string;
}

const KEPT: Record<string, keyof EmailHeaders> = {
  "reply-to": "replyTo",
  "in-reply-to": "inReplyTo",
  references: "references",
  "list-id": "listId",
  "list-unsubscribe": "listUnsubscribe",
  precedence: "precedence",
  "auto-submitted": "autoSubmitted",
  "authentication-results": "authenticationResults",
};

const NO_REPLY = /^(no-?_?reply|do-?_?not-?_?reply|non-?rispondere|noreply|mailer-daemon|postmaster|bounces?|notifications?|notifiche)([+._-]|@)/i;
const MAX_CONTENT = 4000;

/** `headerLines` as mailparser returns them: raw lines, topmost first. */
export function readEmailHeaders(lines: ReadonlyArray<{ key: string; line: string }>): EmailHeaders {
  const headers: EmailHeaders = {};
  for (const { key, line } of lines) {
    const name = KEPT[key.toLowerCase()];
    if (!name || headers[name] !== undefined) continue;
    headers[name] = line.slice(line.indexOf(":") + 1).replace(/\s+/g, " ").trim().slice(0, 4000);
  }
  return headers;
}

/** Every address in a From/To/Reply-To value, lowercase. */
export function emailAddresses(value: string | null | undefined): string[] {
  if (!value) return [];
  // A display name may contain an address of its own ("boss@x.com" <evil@y.com>): it is not one
  const withoutNames = value.replace(/"(?:[^"\\]|\\.)*"/g, " ");
  const bracketed = [...withoutNames.matchAll(/<\s*([^<>\s]+@[^<>\s]+)\s*>/g)].map((m) => m[1]);
  const found = bracketed.length > 0 ? bracketed : withoutNames.match(/[^\s<>,;"()]+@[^\s<>,;"()]+/g) ?? [];
  return [...new Set(found.map((a) => a.toLowerCase()))];
}

export function displayName(from: string): string {
  const name = from.replace(/<[^<>]*>\s*$/, "").replace(/^\s*"|"\s*$/g, "").replace(/\s+/g, " ").trim();
  return (name || emailAddresses(from)[0] || from).slice(0, 120);
}

/**
 * The receiving server could not confirm who sent it: DMARC failed, or (with no DMARC verdict)
 * SPF failed and no DKIM signature vouches for it. No verdict at all is not a failure.
 */
export function senderCheckFailed(headers: EmailHeaders): boolean {
  const results = headers.authenticationResults?.toLowerCase();
  if (!results) return false;
  const verdict = (method: string) => [...results.matchAll(new RegExp(`(?:^|[;\\s])${method}\\s*=\\s*([a-z]+)`, "g"))].map((m) => m[1]);
  const dmarc = verdict("dmarc")[0];
  if (dmarc) return dmarc === "fail";
  return verdict("spf").some((v) => v === "fail" || v === "softfail") && !verdict("dkim").includes("pass");
}

export type EmailSkip = "own" | "unverified" | "newsletter" | "automatic";

/** Emails nobody wrote to Edoardo personally: no AI call, no context, no alert. */
export function skipReason(
  mail: { fromAddr: string; headers: EmailHeaders },
  options: { ownAddresses: ReadonlySet<string>; vip: boolean }
): EmailSkip | null {
  const [from, ...others] = emailAddresses(mail.fromAddr);
  // Nobody, or several authors at once: there is no single sender to trust or to answer
  if (!from || others.length > 0) return "unverified";
  if (options.ownAddresses.has(from)) return "own";
  const { headers } = mail;
  // Before the VIP check: a forged sender must not borrow a VIP's place
  if (senderCheckFailed(headers)) return "unverified";
  if (/^auto-replied\b/i.test(headers.autoSubmitted ?? "") || /^auto_?reply\b/i.test(headers.precedence ?? "")) return "automatic";
  if (/^(mailer-daemon|postmaster)@/.test(from)) return "automatic";
  if (options.vip) return null;
  if (headers.listId || headers.listUnsubscribe || /^(bulk|list|junk)\b/i.test(headers.precedence ?? "")) return "newsletter";
  return null;
}

/** False for no-reply senders and machine-written notices: worth reading, pointless to answer. */
export function acceptsReplies(mail: { fromAddr: string; headers: EmailHeaders }): boolean {
  const auto = mail.headers.autoSubmitted?.toLowerCase();
  if (auto && !auto.startsWith("no")) return false;
  const [target] = emailAddresses(mail.headers.replyTo);
  return !NO_REPLY.test(target ?? emailAddresses(mail.fromAddr)[0] ?? "noreply@");
}

/** Entries are full addresses or "@domain". Display names never count: anyone can write any name. */
export function isVipAddress(address: string, entries: readonly string[]): boolean {
  const from = address.toLowerCase();
  return entries.some((raw) => {
    const entry = raw.trim().toLowerCase();
    return entry.startsWith("@") ? from.endsWith(entry) : entry.includes("@") && from === entry;
  });
}

/** What the sender wrote this time, without the quoted thread and signature. */
export function newEmailText(body: string): string {
  const full = body.trim();
  const forwarded = /^-{2,}\s*(forwarded message|messaggio inoltrato)\s*-{2,}\s*$/im.test(full);
  const own = forwarded ? full : stripEmailQuotesAndSignature(full) || full;
  return clip(own, MAX_CONTENT, { append: "ellipsis" });
}

/** Message-IDs of a thread, oldest first, with this email's own ID last (RFC 5322 References). */
export function threadReferences(headers: Pick<EmailHeaders, "references" | "inReplyTo">, messageId?: string | null): string | null {
  const ids = [headers.references, headers.references ? null : headers.inReplyTo, messageId]
    .flatMap((value) => value?.match(/<[^<>\s]+>/g) ?? []);
  const unique = [...new Set(ids)];
  if (unique.length === 0) return null;
  // Long threads: keep where it started and the latest answers
  return (unique.length > 20 ? [unique[0], ...unique.slice(-19)] : unique).join(" ");
}

export function replySubject(subject: string): string {
  const clean = subject.replace(/[\r\n]+/g, " ").trim();
  return /^(re|r|rif)\s*:/i.test(clean) ? clean : `Re: ${clean}`;
}
