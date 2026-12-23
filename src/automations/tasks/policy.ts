import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { BrowserError } from "../browser/errors.js";
import { normalize } from "./text.js";

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) PRIVATE.addSubnet(net, bits, "ipv4");
/** Global unicast is 2000::/3. These parts of it carry an IPv4 address, documentation or a tunnel. */
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  PRIVATE.addSubnet(net, bits, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !PRIVATE.check(address, "ipv4");
  return family === 6 && /^[23]/i.test(address) && !PRIVATE.check(address, "ipv6");
}

const LOCAL_NAME = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|private|test|example|invalid|onion|arpa)$/i;

/** An https origin with a public name and the default port. Throws for anything a home network could answer. */
export function publicOrigin(value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || url.origin !== value ||
      isIP(url.hostname.replace(/^\[|\]$/g, "")) || !url.hostname.includes(".") || url.hostname.endsWith(".") ||
      LOCAL_NAME.test(url.hostname)) {
    throw new BrowserError("navigation_blocked");
  }
  return url;
}

/** Where one origin really is. `host` is the pattern that Chromium's resolver rules expect. */
export interface Target { host: string; address: string; port: number }
/**
 * The name is resolved and checked once and then pinned, so a later DNS answer cannot lead to this network. `local`
 * maps reviewed test names to loopback ports and stays empty in production.
 */
export async function pin(
  origin: string, local: ReadonlyMap<string, string> = new Map(),
  resolve: (host: string) => Promise<{ address: string }[]> = (host) => lookup(host, { all: true }),
): Promise<Target> {
  const target = local.get(origin);
  if (target !== undefined) {
    const [, port] = /^127\.0\.0\.1:(\d{1,5})$/.exec(target) ?? [];
    if (!port) throw new BrowserError("navigation_blocked");
    return { host: new URL(origin).host, address: "127.0.0.1", port: Number(port) };
  }
  const { hostname } = publicOrigin(origin);
  const addresses = await resolve(hostname).catch(() => { throw new BrowserError("portal_unavailable"); });
  if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
    throw new BrowserError("navigation_blocked");
  }
  const { address } = addresses.find((entry) => isIP(entry.address) === 4) ?? addresses[0];
  return { host: `${hostname}:443`, address, port: 443 };
}

const CONSEQUENCES = new RegExp(String.raw`\b(?:${[
  // Italian
  "acquist\\w+", "compra\\w*", "pag(?:a|are|amento)", "prenota(?:re)?", "conferm\\w+", "invia\\w*", "trasmett\\w+", "emett\\w+",
  "elimin\\w+", "cancell\\w+", "annull\\w+", "salva\\w*", "caric(?:a|are)", "pubblic\\w+", "iscriv\\w+", "accett\\w+", "firm\\w+", "riserva",
  // English
  "buy", "purchase", "pay", "payment", "checkout", "book", "reserve", "confirm\\w*", "submit", "send", "transmit", "issue",
  "delete", "remove", "cancel", "save", "upload", "publish", "subscribe", "accept", "agree", "sign", "order now", "place order",
].join("|")})\b`);
/** A label that may change something outside. The network gate still applies to every other control. */
export const isConsequential = (label: string) => CONSEQUENCES.test(normalize(label));

/** What a model may read: a short label without numbers that could identify someone, or anything like a secret. */
export function safeLabel(label: string): string {
  const text = label.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 60);
  if (/password|passcode|\botp\b|\bpin\b|token|cookie|segret|secret|credenzial/i.test(text)) return "";
  return text.replace(/\S*@\S*/g, "…").replace(/\d[\d\s./-]{3,}\d|\d{4,}/g, "…");
}

/** Text for a reviewer: the meaning stays, names and anything that identifies somebody go. Dates and prices stay. */
export function withoutIdentifiers(text: string, names: string[]): string {
  const words = names.flatMap((name) => normalize(name).split(/[^\p{L}\p{N}]+/u)).filter((word) => word.length > 2);
  const whole = names.filter((name) => name.trim()).map((name) => name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const plain = text.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 300);
  return (whole.length ? plain.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${whole.join("|")})(?![\\p{L}\\p{N}])`, "giu"), "…") : plain)
    .replace(/https?:\/\/[^\s,;]+|[^\s,;]*@[^\s,;]*/gi, "…")
    .replace(/(?<![a-z0-9])\+?\d(?:[ .-]?\d){7,}/gi, (found) => (/^\d{1,4}[.-]\d{1,2}[.-]\d{1,4}$/.test(found) ? found : "…"))
    .replace(/\b[a-z]{1,6}(?:[-/]?\d{2,})*[-/]?\d{3,}\b/gi, "…")
    .replace(/\b(?=[a-z]*\d)[a-z0-9]{7,}\b/gi, "…")
    .replace(/[\p{L}\p{N}]+/gu, (word) => (words.includes(normalize(word)) ? "…" : word));
}
