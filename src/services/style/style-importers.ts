import fs from "node:fs";
import path from "node:path";
import { simpleParser } from "mailparser";
import type { ConversationService } from "../conversation.service.js";
import { scoreText } from "../link.service.js";
import { stripEmailQuotesAndSignature } from "./metrics.js";
import type { StyleStoreService } from "./style-store.service.js";
import type { StyleExampleInput, StylePlatform, StyleRegister } from "./types.js";

const IMPORT_SUBDIRS = [
  "whatsapp/casual_dm",
  "whatsapp/casual_group",
  "whatsapp/work_dm",
  "whatsapp/work_group",
  "telegram/casual_dm",
  "telegram/casual_group",
  "telegram/work_dm",
  "telegram/work_group",
  "emails/informal",
  "emails/formal",
] as const;

const WA_SKIP_CONTENT_RE =
  /^(<media omessi>|<media omitted>|media omitted|immagine omessa|video omesso|audio omesso|sticker omesso|gif omessa|documento omesso|scheda contatto omessa|image omitted|video omitted|audio omitted|sticker omitted|gif omitted|document omitted|contact card omitted|questo messaggio è stato eliminato|hai eliminato questo messaggio|this message was deleted|you deleted this message|messaggio eliminato|chiamata (vocale|video) (persa|senza risposta)|missed (voice|video) call|null|\u200e.*(omess[oa]|omitted|crittografat|encrypted).*)$/i;

const WA_ANDROID_LINE_RE =
  /^(\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}),?\s+(\d{1,2}[:.]\d{2}(?:[:.]\d{2})?(?:\s*[APap][Mm])?)\s*[-–]\s([^:]+?):\s(.*)$/;

const WA_IOS_LINE_RE =
  /^\[(\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}),?\s+(\d{1,2}[:.]\d{2}(?:[:.]\d{2})?(?:\s*[APap][Mm])?)\]\s([^:]+?):\s(.*)$/;

const WA_SYSTEM_ANDROID_RE =
  /^\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4},?\s+\d{1,2}[:.]\d{2}(?:[:.]\d{2})?(?:\s*[APap][Mm])?\s*[-–]\s/;

const WA_SYSTEM_IOS_RE =
  /^\[\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4},?\s+\d{1,2}[:.]\d{2}(?:[:.]\d{2})?(?:\s*[APap][Mm])?\]\s/;

export interface ParsedChatLine {
  sender: string;
  content: string;
  sentAt: string;
}

export interface DirectoryImportReport {
  importsDir: string;
  filesProcessed: number;
  filesSkipped: string[];
  inserted: number;
  skippedDuplicates: number;
  byFile: Array<{
    file: string;
    platform: StylePlatform;
    register: StyleRegister;
    chatTitle: string;
    matchedConversationId: string | null;
    inserted: number;
    skipped: number;
    warning?: string;
  }>;
}

/** Ensures the local `data/style-imports/` folder structure exists. */
export function ensureStyleImportFolders(importsDir: string): string[] {
  const created: string[] = [];
  for (const rel of IMPORT_SUBDIRS) {
    const full = path.join(importsDir, rel);
    fs.mkdirSync(full, { recursive: true });
    created.push(full);
  }
  const readmePath = path.join(importsDir, "README.txt");
  if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(
      readmePath,
      [
        "Toro Personal Style Imports (gitignored — stays local)",
        "Drop exports into the matching folder, then run:",
        '  npm run cli -- style import --me "Edoardo"',
        "  npm run cli -- style analyze",
        "",
        ...IMPORT_SUBDIRS.map((d) => `- ${d}/`),
      ].join("\n") + "\n",
      "utf8"
    );
  }
  return created;
}

function cleanDirectional(s: string): string {
  return s.replace(/[\u200e\u200f\u202a-\u202e\ufeff]/g, "").replace(/\u202f/g, " ");
}

function inferWhatsAppDateOrder(rawLines: string[]): "DMY" | "MDY" {
  let dmyVotes = 0;
  let mdyVotes = 0;
  for (const rawLine of rawLines) {
    const line = cleanDirectional(rawLine);
    const m = WA_IOS_LINE_RE.exec(line) ?? WA_ANDROID_LINE_RE.exec(line);
    if (!m) continue;
    const parts = m[1].split(/[\/.-]/).map((n) => Number(n));
    if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) continue;
    if (parts[0] > 12 && parts[1] <= 12) dmyVotes++;
    else if (parts[1] > 12 && parts[0] <= 12) mdyVotes++;
    if (dmyVotes >= 20 || mdyVotes >= 20) break;
  }
  return mdyVotes > dmyVotes ? "MDY" : "DMY";
}

function parseFlexibleDateTime(dateStr: string, timeStr: string, order: "DMY" | "MDY" = "DMY"): string {
  const dateParts = dateStr.split(/[\/.-]/).map((n) => Number(n));
  if (dateParts.length !== 3 || dateParts.some((n) => Number.isNaN(n))) {
    return new Date().toISOString();
  }
  let [p1, p2, year] = dateParts;
  if (year < 100) year += year >= 70 ? 1900 : 2000;
  let day = order === "MDY" ? p2 : p1;
  let month = order === "MDY" ? p1 : p2;
  if (month > 12 && day <= 12) {
    const tmp = day;
    day = month;
    month = tmp;
  }

  const timeMatch = /^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:\s*([APap][Mm]))?$/.exec(timeStr.trim());
  if (!timeMatch) return new Date(Date.UTC(year, month - 1, day)).toISOString();
  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = timeMatch[3] ? Number(timeMatch[3]) : 0;
  const ampm = timeMatch[4]?.toLowerCase();
  if (ampm === "pm" && hour < 12) hour += 12;
  if (ampm === "am" && hour === 12) hour = 0;

  const d = new Date(year, month - 1, day, hour, minute, second);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function normalizeSenderName(name: string): string {
  return cleanDirectional(name).replace(/^~\s*/, "").trim().toLowerCase();
}

function isSelfSender(sender: string, selfNames: string[]): boolean {
  const norm = normalizeSenderName(sender);
  if (!norm) return false;
  if (norm === "me" || norm === "io" || norm === "you") return true;
  return selfNames.some((s) => {
    const target = normalizeSenderName(s);
    return target.length > 0 && (norm === target || norm.startsWith(`${target} `) || target.startsWith(`${norm} `));
  });
}

function cleanWhatsAppFilenameToChatTitle(filePath: string): string {
  const base = path.basename(filePath, path.extname(filePath));
  return base
    .replace(/^chat whatsapp con\s+/i, "")
    .replace(/^whatsapp chat with\s+/i, "")
    .replace(/^_chat$/i, path.basename(path.dirname(filePath)))
    .replace(/[_-]+/g, " ")
    .trim();
}

/**
 * Turns a chronological chat transcript into coalesced (incoming context -> Edoardo's reply)
 * StyleExampleInput entries.
 */
function transcriptToExamples(
  lines: ParsedChatLine[],
  options: {
    platform: StylePlatform;
    register: StyleRegister;
    chatTitle: string;
    conversationId?: string | null;
    origin: "whatsapp_export" | "telegram_export";
    selfNames: string[];
    minChars?: number;
    coalesceWindowMs?: number;
  }
): StyleExampleInput[] {
  const minChars = options.minChars ?? 12;
  const coalesceMs = options.coalesceWindowMs ?? 90_000;
  const chatType = options.register.includes("group") ? "group" : "dm";

  // Group consecutive messages by Edoardo within coalesceMs
  const out: StyleExampleInput[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (!isSelfSender(cur.sender, options.selfNames)) {
      i++;
      continue;
    }

    const parts: string[] = [cur.content.trim()];
    let lastSentAt = cur.sentAt;
    let j = i + 1;
    while (j < lines.length && isSelfSender(lines[j].sender, options.selfNames)) {
      const prevMs = Date.parse(lastSentAt);
      const nextMs = Date.parse(lines[j].sentAt);
      if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs - prevMs >= 0 && nextMs - prevMs <= coalesceMs) {
        parts.push(lines[j].content.trim());
        lastSentAt = lines[j].sentAt;
        j++;
      } else {
        break;
      }
    }

    const myReply = parts.filter(Boolean).join("\n").trim();
    if (myReply.length >= minChars && myReply.length <= 3000) {
      // Gather up to 3 preceding non-self messages as context
      const ctxLines: string[] = [];
      for (let k = i - 1; k >= 0 && ctxLines.length < 3; k--) {
        const prev = lines[k];
        if (isSelfSender(prev.sender, options.selfNames)) {
          if (ctxLines.length > 0) break;
          continue;
        }
        ctxLines.unshift(`${prev.sender}: ${prev.content.trim().slice(0, 350)}`);
      }

      out.push({
        platform: options.platform,
        register: options.register,
        chatType,
        conversationId: options.conversationId ?? null,
        chatTitle: options.chatTitle,
        contextText: ctxLines.join("\n"),
        myReply,
        origin: options.origin,
        sentAt: lastSentAt,
      });
    }

    i = j;
  }

  return out;
}

/** Parses an exported WhatsApp .txt file (Android or iOS format) into style examples. */
export function parseWhatsAppExport(
  rawText: string,
  options: {
    register: StyleRegister;
    chatTitle: string;
    selfNames: string[];
    conversationId?: string | null;
    minChars?: number;
    maxExamples?: number;
  }
): { examples: StyleExampleInput[]; totalLinesParsed: number; detectedSenders: string[] } {
  const rawLines = rawText.replace(/\r\n/g, "\n").split("\n");
  const dateOrder = inferWhatsAppDateOrder(rawLines);
  const parsed: ParsedChatLine[] = [];
  const senderCounts = new Map<string, number>();

  for (const rawLine of rawLines) {
    const line = cleanDirectional(rawLine);
    const m = WA_IOS_LINE_RE.exec(line) ?? WA_ANDROID_LINE_RE.exec(line);
    if (m) {
      const [, dateStr, timeStr, senderRaw, bodyRaw] = m;
      const sender = cleanDirectional(senderRaw).replace(/^~\s*/, "").trim();
      const body = cleanDirectional(bodyRaw).trim();
      if (!body || WA_SKIP_CONTENT_RE.test(body)) continue;
      // Strip WhatsApp "<This message was edited>" / "<Questo messaggio è stato modificato>" suffix
      const cleanedBody = body
        .replace(/\s*<(This message was edited|Questo messaggio è stato modificato)>\s*$/i, "")
        .trim();
      if (!cleanedBody || WA_SKIP_CONTENT_RE.test(cleanedBody)) continue;

      senderCounts.set(sender, (senderCounts.get(sender) ?? 0) + 1);
      parsed.push({
        sender,
        content: cleanedBody,
        sentAt: parseFlexibleDateTime(dateStr, timeStr, dateOrder),
      });
      continue;
    }

    // Skip standalone system notices (no "Sender: " prefix)
    if (WA_SYSTEM_ANDROID_RE.test(line) || WA_SYSTEM_IOS_RE.test(line)) {
      continue;
    }

    // Continuation of multi-line message
    if (parsed.length > 0 && line.trim()) {
      parsed[parsed.length - 1].content += `\n${line.trim()}`;
    }
  }

  let examples = transcriptToExamples(parsed, {
    platform: "whatsapp",
    register: options.register,
    chatTitle: options.chatTitle,
    conversationId: options.conversationId,
    origin: "whatsapp_export",
    selfNames: options.selfNames,
    minChars: options.minChars,
  });

  // Keep the most recent examples per chat so huge multi-year chats stay fresh and balanced
  if (options.maxExamples && examples.length > options.maxExamples) {
    examples = examples.slice(-options.maxExamples);
  }

  const detectedSenders = [...senderCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);

  return { examples, totalLinesParsed: parsed.length, detectedSenders };
}

function extractTelegramJsonText(field: unknown): string {
  if (typeof field === "string") return field.trim();
  if (!Array.isArray(field)) return "";
  return field
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    })
    .join("")
    .trim();
}

/** Parses a Telegram Desktop JSON export (single chat or multi-chat result.json). */
export function parseTelegramJsonExport(
  rawJson: string,
  options: {
    register: StyleRegister;
    fallbackTitle: string;
    selfNames: string[];
    conversationId?: string | null;
    minChars?: number;
  }
): { examples: StyleExampleInput[]; chatsParsed: number } {
  const data = JSON.parse(rawJson) as {
    name?: string;
    type?: string;
    messages?: Array<{ type?: string; from?: string; date?: string; text?: unknown }>;
    chats?: { list?: Array<{ name?: string; type?: string; messages?: Array<{ type?: string; from?: string; date?: string; text?: unknown }> }> };
  };

  const chatEntries = data.chats?.list
    ? data.chats.list
    : Array.isArray(data.messages)
      ? [{ name: data.name ?? options.fallbackTitle, type: data.type, messages: data.messages }]
      : [];

  const all: StyleExampleInput[] = [];
  for (const chat of chatEntries) {
    const lines: ParsedChatLine[] = [];
    for (const msg of chat.messages ?? []) {
      if (msg.type && msg.type !== "message") continue;
      const content = extractTelegramJsonText(msg.text);
      if (!content || !msg.from) continue;
      const sentAt = msg.date ? new Date(msg.date).toISOString() : new Date().toISOString();
      lines.push({
        sender: msg.from.trim(),
        content,
        sentAt: Number.isNaN(Date.parse(sentAt)) ? new Date().toISOString() : sentAt,
      });
    }
    const register: StyleRegister =
      chat.type && /group/i.test(chat.type) && !options.register.includes("group")
        ? options.register === "work_dm"
          ? "work_group"
          : "casual_group"
        : options.register;

    all.push(
      ...transcriptToExamples(lines, {
        platform: "telegram",
        register,
        chatTitle: chat.name || options.fallbackTitle,
        conversationId: chatEntries.length === 1 ? options.conversationId : null,
        origin: "telegram_export",
        selfNames: options.selfNames,
        minChars: options.minChars,
      })
    );
  }

  return { examples: all, chatsParsed: chatEntries.length };
}

/** Parses one .eml file into a style example (stripping quoted replies & signatures). */
export async function parseEmlContent(
  raw: Buffer | string,
  options: { register: StyleRegister; minChars?: number }
): Promise<StyleExampleInput | null> {
  const minChars = options.minChars ?? 20;
  const parsed = await simpleParser(raw);
  let body = (parsed.text ?? "").trim();
  if (!body && typeof parsed.html === "string") {
    body = parsed.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
  const cleaned = stripEmailQuotesAndSignature(body);
  if (cleaned.length < minChars || cleaned.length > 4000) return null;

  const toText = parsed.to
    ? Array.isArray(parsed.to)
      ? parsed.to.map((t) => t.text).join(", ")
      : parsed.to.text
    : "";
  const subject = (parsed.subject ?? "").trim();
  const contextText = [
    toText ? `To: ${toText.slice(0, 120)}` : "",
    subject ? `Subject: ${subject.slice(0, 160)}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return {
    platform: "email",
    register: options.register,
    chatType: "email",
    chatTitle: toText.slice(0, 120) || subject.slice(0, 120),
    contextText,
    myReply: cleaned,
    origin: "email_export",
    sentAt: parsed.date ? parsed.date.toISOString() : new Date().toISOString(),
  };
}

/** Parses a standard .mbox file containing multiple emails into style examples. */
export async function parseMboxContent(
  rawText: string,
  options: { register: StyleRegister; minChars?: number; maxEmails?: number }
): Promise<StyleExampleInput[]> {
  const maxEmails = options.maxEmails ?? 500;
  const normalized = rawText.replace(/\r\n/g, "\n");
  const chunks = normalized.split(/(?:^|\n)From [^\n]+\n/).filter((c) => c.trim().length > 0);
  const out: StyleExampleInput[] = [];

  for (const chunk of chunks.slice(0, maxEmails)) {
    try {
      const ex = await parseEmlContent(chunk, options);
      if (ex) out.push(ex);
    } catch {
      // Skip malformed individual email chunk
    }
  }
  return out;
}

function inferPlatformAndRegisterFromPath(
  rootDir: string,
  filePath: string
): { platform: StylePlatform; register: StyleRegister } | null {
  const rel = path.relative(rootDir, filePath).toLowerCase().split(path.sep);
  const ext = path.extname(filePath).toLowerCase();

  const has = (name: string) => rel.includes(name);

  if (has("emails") || has("email") || ext === ".eml" || ext === ".mbox") {
    const register: StyleRegister = has("formal") || has("email_formal") ? "email_formal" : "email_informal";
    return { platform: "email", register };
  }

  if (has("telegram") || ext === ".json") {
    const register: StyleRegister = has("work_group")
      ? "work_group"
      : has("work_dm")
        ? "work_dm"
        : has("casual_group")
          ? "casual_group"
          : "casual_dm";
    return { platform: "telegram", register };
  }

  if (has("whatsapp") || ext === ".txt") {
    const register: StyleRegister = has("work_group")
      ? "work_group"
      : has("work_dm")
        ? "work_dm"
        : has("casual_group")
          ? "casual_group"
          : "casual_dm";
    return { platform: "whatsapp", register };
  }

  return null;
}

function matchConversationByTitle(
  conversationService: ConversationService,
  platform: StylePlatform,
  chatTitle: string
): string | null {
  if (platform === "email" || !chatTitle.trim()) return null;
  const source = platform === "whatsapp" ? "whatsapp" : "telegram_user";
  const convs = conversationService.listConversations({ source, limit: 1000 });
  let best: { id: string; score: number } | null = null;
  for (const c of convs) {
    const s = scoreText(chatTitle, c.title);
    if (s >= 80 && (!best || s > best.score)) {
      best = { id: c.id, score: s };
    }
  }
  return best?.id ?? null;
}

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

/**
 * Recursively imports all chat & email exports dropped into `data/style-imports/`
 * (WhatsApp .txt, Telegram .json, Email .eml/.mbox).
 */
export async function importStyleFromDirectory(
  store: StyleStoreService,
  conversationService: ConversationService,
  options: {
    importsDir: string;
    selfNames: string[];
    minChars?: number;
    maxPerFile?: number;
  }
): Promise<DirectoryImportReport> {
  const maxPerFile = options.maxPerFile ?? 400;
  const files = walkFiles(options.importsDir);
  const report: DirectoryImportReport = {
    importsDir: options.importsDir,
    filesProcessed: 0,
    filesSkipped: [],
    inserted: 0,
    skippedDuplicates: 0,
    byFile: [],
  };

  for (const filePath of files) {
    const base = path.basename(filePath);
    if (base.startsWith(".") || base.toLowerCase() === "readme.txt" || base.toLowerCase() === "readme.md") {
      continue;
    }

    const ext = path.extname(filePath).toLowerCase();
    const rel = path.relative(options.importsDir, filePath);
    if (![".txt", ".json", ".eml", ".mbox"].includes(ext)) {
      report.filesSkipped.push(
        ext === ".zip" ? `${rel} (unzip first and drop the .txt file)` : `${rel} (unsupported extension)`
      );
      continue;
    }

    const inferred = inferPlatformAndRegisterFromPath(options.importsDir, filePath);
    if (!inferred) {
      report.filesSkipped.push(`${rel} (could not infer platform)`);
      continue;
    }

    let examples: StyleExampleInput[] = [];
    let chatTitle = cleanWhatsAppFilenameToChatTitle(filePath);
    let warning: string | undefined;

    if (inferred.platform === "whatsapp" && ext === ".txt") {
      const raw = fs.readFileSync(filePath, "utf8");
      const matchedConvId = matchConversationByTitle(conversationService, "whatsapp", chatTitle);
      const parsed = parseWhatsAppExport(raw, {
        register: inferred.register,
        chatTitle,
        selfNames: options.selfNames,
        conversationId: matchedConvId,
        minChars: options.minChars,
        maxExamples: maxPerFile,
      });
      examples = parsed.examples;
      if (parsed.totalLinesParsed > 0 && examples.length === 0) {
        warning = `Parsed ${parsed.totalLinesParsed} lines but 0 matched your name (${options.selfNames.join(", ")}). Top senders in file: ${parsed.detectedSenders.slice(0, 4).join(", ")}. Pass --me "<your name>".`;
      }
      const res = store.addExamples(examples);
      report.filesProcessed++;
      report.inserted += res.inserted;
      report.skippedDuplicates += res.skipped;
      report.byFile.push({
        file: rel,
        platform: inferred.platform,
        register: inferred.register,
        chatTitle,
        matchedConversationId: matchedConvId,
        inserted: res.inserted,
        skipped: res.skipped,
        ...(warning ? { warning } : {}),
      });
      continue;
    }

    if (inferred.platform === "telegram" && ext === ".json") {
      const raw = fs.readFileSync(filePath, "utf8");
      const matchedConvId = matchConversationByTitle(conversationService, "telegram", chatTitle);
      const parsed = parseTelegramJsonExport(raw, {
        register: inferred.register,
        fallbackTitle: chatTitle,
        selfNames: options.selfNames,
        conversationId: matchedConvId,
        minChars: options.minChars,
      });
      examples = parsed.examples;
      const res = store.addExamples(examples);
      report.filesProcessed++;
      report.inserted += res.inserted;
      report.skippedDuplicates += res.skipped;
      report.byFile.push({
        file: rel,
        platform: inferred.platform,
        register: inferred.register,
        chatTitle,
        matchedConversationId: matchedConvId,
        inserted: res.inserted,
        skipped: res.skipped,
      });
      continue;
    }

    if (inferred.platform === "email") {
      chatTitle = base;
      if (ext === ".eml") {
        const ex = await parseEmlContent(fs.readFileSync(filePath), {
          register: inferred.register,
          minChars: options.minChars,
        });
        if (ex) examples = [ex];
      } else if (ext === ".mbox") {
        examples = await parseMboxContent(fs.readFileSync(filePath, "utf8"), {
          register: inferred.register,
          minChars: options.minChars,
        });
      }
      const res = store.addExamples(examples);
      report.filesProcessed++;
      report.inserted += res.inserted;
      report.skippedDuplicates += res.skipped;
      report.byFile.push({
        file: rel,
        platform: inferred.platform,
        register: inferred.register,
        chatTitle,
        matchedConversationId: null,
        inserted: res.inserted,
        skipped: res.skipped,
      });
    }
  }

  return report;
}

/** Exports collected style examples and edit corrections as JSONL (portable backup / future training). */
export function exportStyleJsonl(store: StyleStoreService, outputPath: string): { examples: number; corrections: number } {
  const examples = store.listExamples({ limit: 2000 });
  const corrections = store.listCorrections(500);
  const lines: string[] = [];

  for (const ex of examples) {
    lines.push(
      JSON.stringify({
        type: "example",
        platform: ex.platform,
        register: ex.register,
        chatTitle: ex.chatTitle,
        language: ex.language,
        context: ex.contextText,
        reply: ex.myReply,
        sentAt: ex.sentAt,
      })
    );
  }
  for (const c of corrections) {
    lines.push(
      JSON.stringify({
        type: "correction",
        platform: c.platform,
        register: c.register,
        chatTitle: c.chatTitle,
        context: c.contextSummary,
        rawDraft: c.rawDraft,
        humanizedDraft: c.humanizedDraft,
        finalText: c.finalText,
        inferredPreference: c.inferredPreference,
        createdAt: c.createdAt,
      })
    );
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
  return { examples: examples.length, corrections: corrections.length };
}
