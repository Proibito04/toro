import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidGroup,
  isJidNewsletter,
  jidDecode,
  makeWASocket,
  useMultiFileAuthState,
  type BaileysEventMap,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import type { AppConfig } from "../config/env.js";
import type { Logger } from "../utils/logger.js";
import type { ChatType, ConversationService } from "./conversation.service.js";
import type { TriageService } from "./triage.service.js";
import type { AttentionService } from "./attention.service.js";
import type { SenderContact, SenderContactService } from "./sender-contact.service.js";
import type { ContactService } from "./contact.service.js";
import { checkWhatsAppDocument } from "./approval.service.js";
import { phoneDigits } from "./dav/icalendar.js";
import {
  extractWhatsAppMedia,
  whatsAppAttachmentSummary,
  type WhatsAppAttachmentSummary,
} from "./whatsapp-media.js";
import type { ReuploadRequest } from "./whatsapp-media.service.js";

export interface WhatsAppChatSummary {
  externalId: string; // JID, e.g. 120363...@g.us or 39333...@s.whatsapp.net
  conversationId: string;
  title: string;
  chatType: ChatType;
  linkedProjects: string[];
}

export interface ReadWhatsAppChatResult {
  found: boolean;
  chat: WhatsAppChatSummary | null;
  messages: Array<{
    id: string;
    externalMsgId: string | null;
    senderName: string | null;
    contact?: SenderContact;
    role: string;
    content: string;
    sentAt: string;
    /** File of this message (download_whatsapp_attachment fetches it) */
    attachment?: WhatsAppAttachmentSummary;
  }>;
  linkedProjects: Array<{
    slug: string;
    name: string;
    rootPath: string;
    description: string;
    triageInstructions: string | null;
  }>;
  otherMatches: Array<{ externalId: string; title: string; chatType: ChatType }>;
  /** Blacklisted by Edoardo: nothing is stored for it */
  excluded?: boolean;
  /** Toro's running context of the chat */
  context?: string | null;
}

function unwrapContent(msg: WAMessage): WAMessage["message"] {
  let content = msg.message;
  if (!content) return content;

  // Unwrap ephemeral / view-once containers
  if (content.ephemeralMessage?.message) {
    content = content.ephemeralMessage.message;
  }
  if (content.viewOnceMessage?.message) {
    content = content.viewOnceMessage.message;
  }
  if (content.viewOnceMessageV2?.message) {
    content = content.viewOnceMessageV2.message;
  }
  // Documents sent with a caption
  if (content.documentWithCaptionMessage?.message) {
    content = content.documentWithCaptionMessage.message;
  }
  return content;
}

export function extractWhatsAppMessageText(msg: WAMessage): string {
  const content = unwrapContent(msg);
  if (!content) return "";

  const text =
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    "";

  const trimmed = text.trim();
  if (trimmed) return trimmed;

  if (content.audioMessage) return content.audioMessage.ptt ? "[voice note]" : "[audio]";
  if (content.imageMessage) return "[photo]";
  if (content.videoMessage) return "[video]";
  if (content.documentMessage) {
    const fileName = content.documentMessage.fileName?.trim();
    return fileName ? `[file: ${fileName.slice(0, 80)}]` : "[file]";
  }
  if (content.stickerMessage) return "[sticker]";
  if (content.contactMessage || content.contactsArrayMessage) return "[contact]";
  if (content.locationMessage || content.liveLocationMessage) return "[location]";
  if (content.pollCreationMessage || content.pollCreationMessageV2 || content.pollCreationMessageV3) {
    return "[poll]";
  }
  return "";
}

/** Who the message @-mentions, and whose message it quotes (replies to). */
export function extractWhatsAppMentions(msg: WAMessage): {
  mentionedJids: string[];
  quotedParticipant: string | null;
} {
  const content = unwrapContent(msg);
  const ctx =
    content?.extendedTextMessage?.contextInfo ||
    content?.imageMessage?.contextInfo ||
    content?.videoMessage?.contextInfo ||
    content?.documentMessage?.contextInfo ||
    content?.audioMessage?.contextInfo ||
    content?.stickerMessage?.contextInfo ||
    null;
  return {
    mentionedJids: ctx?.mentionedJid ?? [],
    quotedParticipant: ctx?.quotedMessage ? (ctx.participant ?? null) : null,
  };
}

function jidUser(jid: string | null | undefined): string | null {
  return jid ? (jidDecode(jid)?.user ?? null) : null;
}

function jidToFallbackTitle(jid: string): string {
  return jid.replace(/@s\.whatsapp\.net$|@g\.us$|@lid$/i, "");
}

export type WhatsAppContactCandidate = {
  jid: string;
  displayName: string;
  source: "jid" | "conversation" | "contact" | "sender_contact";
  phone?: string;
};

export type WhatsAppContactResolution =
  | { kind: "resolved"; candidate: WhatsAppContactCandidate }
  | { kind: "not_found" }
  | { kind: "ambiguous"; candidates: WhatsAppContactCandidate[] };

export interface WhatsAppContactSources {
  whatsappService?: Pick<WhatsAppService, "listChats">;
  contactService?: Pick<ContactService, "search">;
  /** Defaults to the one of `conversationService` */
  senderContacts?: Pick<SenderContactService, "resolve">;
  conversationService?: Pick<ConversationService, "listConversations" | "senderContacts">;
}

/** A shorter list could hide the second match and make the first look unique. */
const EVERY_MATCH = 100_000;

/** A chat Toro can write to: a phone number, a LID or a group, without the device. Null for anything else. */
function sendableJid(value: string): { jid: string; user: string; phone?: string } | null {
  const match = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid)$|^(\d+(?:-\d+)?)@g\.us$/i.exec(value.trim());
  if (!match) return null;
  const [, user, server, group] = match;
  if (group) return { jid: `${group}@g.us`, user: group };
  const jid = `${user}@${server.toLowerCase()}`;
  return jid.endsWith("@lid") ? { jid, user } : { jid, user, phone: `+${user}` };
}

/** The digits of a whole phone number; null for extensions, short codes and a "(0)" that may not be dialled. */
function wholeNumber(value: string): string | null {
  const text = value.trim().replace(/^tel:/i, "");
  if (!/^\+?[\d\s()./-]+$/.test(text) || /\(0\)/.test(text)) return null;
  const digits = phoneDigits(text);
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

const hasCountryCode = (value: string) => /^\s*(?:tel:)?\s*(?:\+|00)/i.test(value);

function plainName(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/\s+/gu, " ").trim();
}

const wordsOf = (text: string) => plainName(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Whole words only: "Ann" is not "Giovanni", and "Mario Rossi" is not "Mario Bianchi". */
function compareName(query: string, name: string, otherNames = ""): "exact" | "partial" | null {
  if (plainName(name) === plainName(query)) return "exact";
  const wanted = wordsOf(query);
  const words = new Set(wordsOf(`${name} ${otherNames}`));
  return wanted.length > 0 && wanted.every((word) => words.has(word)) ? "partial" : null;
}

/**
 * Finds the WhatsApp chat of a person or a group by JID, name or whole phone number. It never picks between
 * chats: `resolved` means one chat matched, or only one matched the full name or number exactly.
 * A contact's number without a country code counts only if that chat exists already, because its digits
 * could belong to a stranger abroad. If the address book cannot be read this throws: a second person with the
 * same name could be in there.
 */
export async function resolveWhatsAppContact(
  query: string,
  deps: WhatsAppContactSources
): Promise<WhatsAppContactResolution> {
  const directory = deps.senderContacts ?? deps.conversationService?.senderContacts;
  const rows = deps.conversationService?.listConversations({ source: "whatsapp", limit: EVERY_MATCH })
    ?? deps.whatsappService?.listChats(EVERY_MATCH) ?? [];
  const chats = rows.flatMap(({ externalId, title }) => {
    const chat = sendableJid(externalId);
    return chat ? [{ ...chat, title: title.trim() || chat.user }] : [];
  });

  const direct = sendableJid(query);
  if (direct) {
    const { jid, user, phone } = direct;
    const displayName = chats.find((chat) => chat.jid === jid)?.title ?? user;
    return { kind: "resolved", candidate: { jid, displayName, source: "jid", ...(phone ? { phone } : {}) } };
  }
  if (!query.trim()) return { kind: "not_found" };

  const matches = new Map<string, { candidate: WhatsAppContactCandidate; exact: boolean }>();
  const add = (
    chat: { jid: string; phone?: string }, displayName: string, source: WhatsAppContactCandidate["source"], exact: boolean
  ) => {
    const known = matches.get(chat.jid);
    if (known && (known.exact || !exact)) return;
    const { jid, phone } = chat;
    matches.set(jid, { candidate: { jid, displayName, source, ...(phone ? { phone } : {}) }, exact });
  };

  const number = wholeNumber(query);
  /** Chats of each address book card, including those that only show a LID */
  const chatsOf = new Map<string, typeof chats>();
  for (const chat of chats) {
    const contact = directory?.resolve("whatsapp", { role: "member", senderId: chat.jid });
    if (contact) chatsOf.set(contact.id, [...(chatsOf.get(contact.id) ?? []), chat]);
    if (number) {
      if (chat.phone === `+${number}`) add(chat, chat.title, "conversation", true);
      continue;
    }
    const title = compareName(query, chat.title);
    if (title) add(chat, chat.title, "conversation", title === "exact");
    const name = contact && compareName(query, contact.name);
    if (name) add(chat, contact.name, "sender_contact", name === "exact");
  }

  for (const card of await deps.contactService?.search(query, { limit: EVERY_MATCH }) ?? []) {
    const name = number ? null : compareName(query, card.fullName, `${card.givenName} ${card.familyName}`);
    if (!number && !name) continue; // the search also looks at emails and organizations
    const numbers = card.phones.flatMap(({ value }) => {
      const digits = wholeNumber(value);
      return digits && (!number || digits === number) ? [{ digits, international: hasCountryCode(value) }] : [];
    });
    const known = new Set([
      ...chats.filter((chat) => numbers.some(({ digits }) => chat.phone === `+${digits}`)),
      ...(number ? [] : chatsOf.get(card.id) ?? []),
    ]);
    // Of someone's numbers, the ones they already write from are on WhatsApp
    const targets = known.size > 0 ? [...known] : numbers.filter(({ international }) => international)
      .map(({ digits }) => ({ jid: `${digits}@s.whatsapp.net`, phone: `+${digits}` }));
    for (const target of targets) add(target, card.fullName, "contact", number !== null || name === "exact");
  }

  const found = [...matches.values()].sort((a, b) => Number(b.exact) - Number(a.exact));
  if (found.length === 0) return { kind: "not_found" };
  if (found.length === 1 || (found[0].exact && !found[1].exact)) return { kind: "resolved", candidate: found[0].candidate };
  return { kind: "ambiguous", candidates: found.map(({ candidate }) => candidate) };
}

export class WhatsAppService {
  private sock: WASocket | null = null;
  private connected = false;
  private stopping = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private connectGeneration = 0;
  private readonly groupNameCache = new Map<string, string>();
  private readonly contactNameCache = new Map<string, string>();
  /** My own phone-number and LID user parts, to spot @mentions and replies to me */
  private readonly selfUsers = new Set<string>();

  constructor(
    private readonly config: AppConfig,
    private readonly conversationService: ConversationService,
    private readonly triageService: TriageService,
    private readonly logger: Logger,
    private readonly attentionService?: AttentionService
  ) {}

  /** Set from the socket on connect (phone JID and LID); public for tests. */
  setSelfJids(jids: Array<string | null | undefined>): void {
    for (const jid of jids) {
      const user = jidUser(jid);
      if (user) this.selfUsers.add(user);
    }
  }

  isConnected(): boolean {
    return this.connected && this.sock !== null;
  }

  /** Asks the phone to upload expired media again; null while disconnected. */
  mediaReuploadRequest(): ReuploadRequest | null {
    return this.sock && this.connected ? this.sock.updateMediaMessage : null;
  }

  hasSavedAuth(): boolean {
    return fs.existsSync(path.join(this.config.resolvedWhatsAppAuthDir, "creds.json"));
  }

  async start(): Promise<boolean> {
    if (!this.config.WHATSAPP_ENABLED) {
      this.logger.info("WhatsApp integration disabled via WHATSAPP_ENABLED=false.");
      return false;
    }
    if (!this.hasSavedAuth()) {
      this.logger.warn(
        "WhatsApp not linked yet. Run `npm run cli -- whatsapp login` to scan the QR code."
      );
      return false;
    }

    this.stopping = false;
    this.reconnectAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    await this.connectSocket();
    return true;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.connectGeneration++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      const old = this.sock;
      this.sock = null;
      this.connected = false;
      try {
        old.end(undefined);
      } catch {
        // ignore close errors
      }
    }
  }

  /**
   * Interactive QR login flow used by `npm run cli -- whatsapp login`.
   */
  async loginInteractive(onQr: (qr: string) => void): Promise<void> {
    fs.mkdirSync(this.config.resolvedWhatsAppAuthDir, { recursive: true, mode: 0o700 });
    this.stopping = false;

    await new Promise<void>((resolve, reject) => {
      const attempt = async () => {
        try {
          const { state, saveCreds } = await useMultiFileAuthState(
            this.config.resolvedWhatsAppAuthDir
          );
          const { version } = await fetchLatestBaileysVersion();
          const sock = makeWASocket({
            version,
            auth: state,
            browser: Browsers.ubuntu("Toro"),
            logger: pino({ level: "silent" }),
            syncFullHistory: false,
            markOnlineOnConnect: false,
          });
          this.sock = sock;

          sock.ev.on("creds.update", saveCreds);

          sock.ev.on("connection.update", (update) => {
            if (update.qr) {
              onQr(update.qr);
            }
            if (update.connection === "open") {
              this.connected = true;
              // Give Baileys a brief moment to finish writing creds & initial groups
              setTimeout(async () => {
                await this.refreshGroupMetadata(sock).catch(() => undefined);
                try {
                  sock.end(undefined);
                } catch {
                  // ignore
                }
                this.sock = null;
                this.connected = false;
                resolve();
              }, 2500);
            } else if (update.connection === "close") {
              const statusCode = (
                update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
              )?.output?.statusCode;

              if (statusCode === DisconnectReason.restartRequired) {
                // Standard WhatsApp flow immediately after scanning QR
                void attempt();
              } else if (statusCode === DisconnectReason.loggedOut) {
                reject(new Error("WhatsApp logged out during login. Delete data/whatsapp-auth and retry."));
              } else if (!this.connected) {
                void attempt();
              }
            }
          });
        } catch (err) {
          reject(err);
        }
      };

      void attempt();
    });
  }

  listChats(limit: number = 40): WhatsAppChatSummary[] {
    const convs = this.conversationService.listConversations({ source: "whatsapp", limit });
    return this.conversationService.withLinkedProjects(convs.map((c) => ({
      externalId: c.externalId,
      conversationId: c.id,
      title: c.title,
      chatType: c.chatType as ChatType,
    })));
  }

  findChatsByQuery(query: string, limit: number = 10): WhatsAppChatSummary[] {
    const q = query.trim().toLowerCase();
    const chats = this.listChats(100);
    if (!q) return chats.slice(0, limit);

    const tokens = q.split(/\s+/).filter(Boolean);
    const scored = chats
      .map((c) => {
        const hayTitle = c.title.toLowerCase();
        const hayId = c.externalId.toLowerCase();
        let score = 0;
        if (hayId === q || hayTitle === q) score += 100;
        else if (hayTitle.includes(q) || hayId.includes(q)) score += 60;
        else {
          const hits = tokens.filter((t) => hayTitle.includes(t) || hayId.includes(t));
          if (hits.length > 0) score += (hits.length / tokens.length) * 40;
        }
        return { chat: c, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    return scored.slice(0, limit).map((x) => x.chat);
  }

  readChatByQuery(query: string, options?: { limit?: number }): ReadWhatsAppChatResult {
    const matches = this.findChatsByQuery(query, 6);
    if (matches.length === 0) {
      return {
        found: false,
        chat: null,
        messages: [],
        linkedProjects: [],
        otherMatches: [],
      };
    }

    const best = matches[0];
    const msgs = this.conversationService.getMessages(best.conversationId, options?.limit ?? 25);
    const linked = this.conversationService.getLinkedProjectsForConversation(best.conversationId);

    return {
      found: true,
      excluded: this.conversationService.isExcluded("whatsapp", best.externalId),
      context: this.conversationService.getConversationById(best.conversationId)?.summary ?? null,
      chat: best,
      messages: msgs.map((m) => {
        const attachment = whatsAppAttachmentSummary(m.metadataJson);
        return {
          id: m.id,
          externalMsgId: m.externalMsgId,
          senderName: m.senderName,
          ...(m.contact ? { contact: m.contact } : {}),
          role: m.role,
          content: m.content,
          sentAt: m.sentAt,
          ...(attachment ? { attachment } : {}),
        };
      }),
      linkedProjects: linked.map((l) => ({
        slug: l.project.slug,
        name: l.project.name,
        rootPath: l.project.rootPath,
        description: l.project.description,
        triageInstructions: l.link.triageInstructions,
      })),
      otherMatches: matches.slice(1).map((m) => ({
        externalId: m.externalId,
        title: m.title,
        chatType: m.chatType,
      })),
    };
  }

  async sendMessage(input: {
    jid: string;
    text: string;
  }): Promise<{ jid: string; messageId: string; sent: true }> {
    const result = await this.connectedSocket().sendMessage(input.jid, { text: input.text });
    const msgId = result?.key?.id;
    if (!msgId) throw new Error("No WhatsApp message receipt.");
    this.recordSent(input.jid, msgId, input.text);
    this.logger.info({ jid: input.jid, msgId }, "Sent approved message via WhatsApp");
    return { jid: input.jid, messageId: msgId, sent: true };
  }

  /** Sends one document from memory. Baileys would also read a path or a URL, so only bytes get through. */
  async sendDocument(input: {
    jid: string;
    document: Buffer;
    mimetype: string;
    fileName: string;
    caption?: string;
  }): Promise<{ jid: string; messageId: string; fileName: string; sent: true }> {
    const jid = sendableJid(input.jid)?.jid;
    if (!jid) throw new Error("Expected the JID of a WhatsApp person or group");
    const { filename: fileName, contentType: mimetype, content: document } = checkWhatsAppDocument({
      filename: input.fileName, contentType: input.mimetype, content: input.document,
    });
    const caption = input.caption?.trim();
    const result = await this.connectedSocket().sendMessage(jid, {
      document, mimetype, fileName, ...(caption ? { caption } : {}),
    });
    const msgId = result?.key?.id;
    if (!msgId) throw new Error("No WhatsApp document receipt.");
    this.recordSent(jid, msgId, caption ? `${caption}\n[file: ${fileName}]` : `[file: ${fileName}]`, {
      attachmentName: fileName, attachmentMimeType: mimetype,
    });
    this.logger.info({ jid, msgId, sizeBytes: document.length }, "Sent approved document via WhatsApp");
    return { jid, messageId: msgId, fileName, sent: true };
  }

  private connectedSocket(): WASocket {
    if (!this.sock || !this.connected) {
      throw new Error(
        "WhatsApp is not connected. Run `npm run cli -- whatsapp login` and ensure Toro daemon is running."
      );
    }
    return this.sock;
  }

  /** Stores what Toro just sent, and tells the alerts that the chat has its answer. */
  private recordSent(jid: string, msgId: string, content: string, metadata: Record<string, unknown> = {}): void {
    const resolvedTitle = this.resolveChatTitle(jid);
    const conv = this.conversationService.getOrCreateConversation({
      source: "whatsapp",
      externalId: jid,
      chatType: isJidGroup(jid) ? "group" : "dm",
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
    });

    const sentRecord = this.conversationService.appendSentByToro({
      conversationId: conv.id,
      externalMsgId: msgId || null,
      senderName: "Me",
      content,
      metadata,
    });
    this.attentionService?.onIncoming({
      platform: "whatsapp",
      conversation: conv,
      message: sentRecord,
      fromMe: true,
      mentionsMe: false,
      monitored: false,
    });
  }

  /**
   * Public ingestion helper (also makes unit testing clean without a live WhatsApp socket).
   */
  ingestMessage(msg: WAMessage, triggerTriage: boolean): boolean {
    const jid = msg.key?.remoteJid;
    if (!jid || jid === "status@broadcast" || jid.endsWith("@broadcast")) {
      return false;
    }

    // Blacklisted by Edoardo: not stored, not summarized, never notified
    if (this.conversationService.isExcluded("whatsapp", jid)) return false;

    const rawTs: unknown = msg.messageTimestamp;
    const parsedTs =
      typeof rawTs === "number"
        ? rawTs
        : typeof rawTs === "bigint"
          ? Number(rawTs)
          : typeof rawTs === "string" && rawTs.trim() !== ""
            ? Number(rawTs)
            : rawTs && typeof rawTs === "object" && "toNumber" in rawTs && typeof rawTs.toNumber === "function"
              ? rawTs.toNumber()
              : NaN;
    const tsSeconds = Number.isFinite(parsedTs) && parsedTs > 0 && parsedTs <= 8.64e12
      ? parsedTs : Math.floor(Date.now() / 1000);
    const sentAt = new Date(tsSeconds * 1000).toISOString();

    // Outgoing emoji reaction (e.g. 👍) acknowledges the chat and clears waiting alerts
    const reactionText = unwrapContent(msg)?.reactionMessage?.text?.trim();
    if (msg.key.fromMe && reactionText) {
      this.attentionService?.markAnsweredByExternalId("whatsapp", jid, sentAt);
      return false;
    }

    const text = extractWhatsAppMessageText(msg);
    if (!text) return false;

    const isGroup = Boolean(isJidGroup(jid));
    const fromMe = Boolean(msg.key.fromMe);
    const senderJid = isGroup ? msg.key.participant || msg.key.participantAlt || jid : jid;
    const senderName = fromMe
      ? "Me"
      : msg.pushName || this.contactNameCache.get(senderJid) || jidToFallbackTitle(senderJid);

    if (!isGroup && !fromMe && msg.pushName) {
      this.contactNameCache.set(jid, msg.pushName);
    }

    const title = this.resolveChatTitle(
      jid,
      !isGroup && !fromMe ? (msg.pushName ?? undefined) : undefined
    );

    const conv = this.conversationService.getOrCreateConversation({
      source: "whatsapp",
      externalId: jid,
      chatType: isGroup ? "group" : "dm",
      ...(title ? { title } : {}),
    });

    const isSelf = (j: string | null | undefined) => {
      const user = jidUser(j);
      return user !== null && this.selfUsers.has(user);
    };
    const mentions = extractWhatsAppMentions(msg);
    const mentionsMe =
      !fromMe && isGroup && (mentions.mentionedJids.some(isSelf) || isSelf(mentions.quotedParticipant));

    // Only what a later download needs; the file itself is fetched on request
    const media = extractWhatsAppMedia(msg);
    const metadata = {
      ...(mentionsMe ? { mentionsMe: true } : {}),
      ...(media ? { media } : {}),
    };

    const { message, inserted } = this.conversationService.appendMessage({
      conversationId: conv.id,
      externalMsgId: msg.key.id ?? null,
      role: fromMe ? "user" : "member",
      senderId: senderJid,
      senderName,
      content: text,
      sentAt,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });

    if (!fromMe && this.conversationService.senderContacts && senderJid.endsWith("@lid")) {
      const alternate = isGroup ? msg.key.participantAlt : msg.key.remoteJidAlt;
      if (alternate?.endsWith("@s.whatsapp.net")) this.observeLid(senderJid, alternate);
      else if (inserted && this.sock) void this.resolveLids(this.sock, [senderJid]);
    }
    if (!inserted) return false;

    const monitored = this.conversationService
      .getLinkedProjectsForConversation(conv.id)
      .filter((item) => item.link.autoTriage);
    if (triggerTriage && !fromMe) {
      for (const item of monitored) {
        this.triageService.enqueueMessage({
          conversation: conv,
          project: item.project,
          link: item.link,
          message,
          mentionsMe,
        });
      }
    }

    // Live messages may need me; my own messages (also from history/other devices) count as answers
    if ((triggerTriage || fromMe) && !isJidNewsletter(jid)) {
      this.attentionService?.onIncoming({
        platform: "whatsapp",
        conversation: conv,
        message,
        fromMe,
        mentionsMe,
        monitored: monitored.length > 0,
      });
    }

    return true;
  }

  private observeLid(lid: string, phoneJid: string): void {
    const number = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(phoneJid)?.[1];
    if (number) {
      this.conversationService.senderContacts?.observePhone("whatsapp", { role: "member", senderId: lid }, number);
    }
  }

  private async resolveLids(sock: WASocket, lids: string[]): Promise<void> {
    try {
      // Local reverse lookups only. Do not query WhatsApp for anyone's number.
      for (let i = 0; i < lids.length; i += 100) {
        const pairs = await sock.signalRepository.lidMapping.getPNsForLIDs(lids.slice(i, i + 100));
        if (this.sock !== sock || this.stopping) return;
        for (const pair of pairs ?? []) this.observeLid(pair.lid, pair.pn);
      }
    } catch {
      this.logger.debug("WhatsApp sender numbers unavailable. Keeping existing names.");
    }
  }

  private scheduleReconnect(statusCode?: number): void {
    if (this.stopping) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const delayMs = Math.min(60_000, 5_000 * 2 ** Math.min(this.reconnectAttempts, 4));
    this.reconnectAttempts++;
    this.logger.warn({ statusCode, delayMs }, `WhatsApp disconnected; reconnecting in ${Math.round(delayMs / 1000)}s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      void this.connectSocket().catch((err) => {
        this.logger.error({ err }, "WhatsApp reconnect failed");
        this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async connectSocket(): Promise<void> {
    const generation = ++this.connectGeneration;
    fs.mkdirSync(this.config.resolvedWhatsAppAuthDir, { recursive: true, mode: 0o700 });
    const { state, saveCreds } = await useMultiFileAuthState(this.config.resolvedWhatsAppAuthDir);
    const { version } = await fetchLatestBaileysVersion();
    if (this.stopping || generation !== this.connectGeneration) return;

    const prev = this.sock;
    const sock = makeWASocket({
      version,
      auth: state,
      browser: Browsers.ubuntu("Toro"),
      logger: pino({ level: "silent" }),
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });
    this.sock = sock;
    this.connected = false;
    if (prev) {
      try {
        prev.end(undefined);
      } catch {
        // ignore close errors on replaced socket
      }
    }

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (update) => {
      if (this.sock !== sock) return;
      if (update.connection === "open") {
        this.connected = true;
        this.reconnectAttempts = 0;
        this.setSelfJids([sock.user?.id, sock.user?.lid, sock.user?.phoneNumber]);
        const contacts = this.conversationService.senderContacts;
        if (contacts) void this.resolveLids(sock, contacts.whatsappLids());
        this.logger.info("Connected to personal WhatsApp account (Baileys Linked Device)");
        void this.refreshGroupMetadata(sock).catch((err) => {
          this.logger.debug({ err }, "Could not refresh WhatsApp group metadata");
        });
      } else if (update.connection === "close") {
        this.connected = false;
        const statusCode = (
          update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;

        if (this.stopping) return;
        if (statusCode === DisconnectReason.loggedOut) {
          this.logger.warn(
            "WhatsApp session logged out. Run `npm run cli -- whatsapp login` to re-link."
          );
          return;
        }

        this.scheduleReconnect(statusCode);
      }
    });

    sock.ev.on("contacts.upsert", (contacts) => {
      for (const c of contacts) {
        const name = c.name || c.notify || c.verifiedName;
        if (c.id && name) {
          this.contactNameCache.set(c.id, name);
        }
      }
    });

    sock.ev.on("groups.update", (updates) => {
      for (const g of updates) {
        if (g.id && g.subject) {
          this.groupNameCache.set(g.id, g.subject);
          this.conversationService.getOrCreateConversation({
            source: "whatsapp",
            externalId: g.id,
            chatType: "group",
            title: g.subject,
          });
        }
      }
    });

    sock.ev.on("messaging-history.set", (history) => this.ingestHistory(history));

    sock.ev.on("messages.upsert", ({ messages: upserted, type }) => {
      const isLive = type === "notify";
      for (const m of upserted) {
        try {
          this.ingestMessage(m, isLive);
        } catch (err) {
          this.logger.error({ err }, "Failed ingesting WhatsApp message");
        }
      }
    });
  }

  private ingestHistory({ chats, contacts, messages }: Pick<BaileysEventMap["messaging-history.set"], "chats" | "contacts" | "messages">): void {
    for (const c of contacts ?? []) {
      const name = c.name || c.notify || c.verifiedName;
      if (c.id && name) this.contactNameCache.set(c.id, name);
    }
    for (const chat of chats ?? []) {
      if (!chat.id || chat.id.endsWith("@broadcast")) continue;
      const isGrp = Boolean(isJidGroup(chat.id));
      if (isGrp && chat.name) this.groupNameCache.set(chat.id, chat.name);
      // The bare number is only for a new chat: it must not replace a name stored earlier
      const title = chat.name || this.resolveChatTitle(chat.id) ||
        (this.conversationService.getConversationByExternalId("whatsapp", chat.id) ? undefined : jidToFallbackTitle(chat.id));
      this.conversationService.getOrCreateConversation({
        source: "whatsapp",
        externalId: chat.id,
        chatType: isGrp ? "group" : "dm",
        ...(title ? { title } : {}),
      });
    }
    let synced = 0;
    for (const m of messages ?? []) {
      try {
        if (this.ingestMessage(m, false)) synced++;
      } catch (err) {
        this.logger.error({ err }, "Failed ingesting WhatsApp message");
      }
    }
    if (synced > 0) {
      this.logger.info({ synced }, "Synced WhatsApp message history into SQLite");
    }
  }

  private async refreshGroupMetadata(sock: WASocket): Promise<void> {
    const groups = await sock.groupFetchAllParticipating();
    for (const [jid, meta] of Object.entries(groups)) {
      if (meta.subject) {
        this.groupNameCache.set(jid, meta.subject);
        this.conversationService.getOrCreateConversation({
          source: "whatsapp",
          externalId: jid,
          chatType: "group",
          title: meta.subject,
        });
      }
    }
  }

  private resolveChatTitle(jid: string, pushName?: string): string | undefined {
    if (isJidGroup(jid)) {
      return this.groupNameCache.get(jid);
    }
    return this.contactNameCache.get(jid) || pushName;
  }
}
