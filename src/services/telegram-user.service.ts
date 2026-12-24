import { Api, TelegramClient, utils } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";
import { plainFileName } from "./approval.service.js";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage, Raw, type NewMessageEvent } from "telegram/events/index.js";
import { Logger as GramJsLogger, LogLevel } from "telegram/extensions/Logger.js";
import type { AppConfig } from "../config/env.js";
import type { ToroDatabase } from "../db/client.js";
import type { Logger } from "../utils/logger.js";
import type { ChatType, ConversationService } from "./conversation.service.js";
import type { TriageService } from "./triage.service.js";
import type { AttentionService } from "./attention.service.js";
import type { SenderContact } from "./sender-contact.service.js";

interface TelegramSender {
  id?: unknown;
  firstName?: string;
  lastName?: string;
  username?: string;
  title?: string;
  phone?: string;
  bot?: boolean;
  className?: string;
}

function telegramSenderId(sender: TelegramSender | null, fallback: unknown): string | null {
  // Anonymous channel posts can share their unmarked numeric ID with a user.
  if (sender?.className === "Channel" || sender?.className === "Chat") return null;
  const id = sender?.id ?? fallback;
  return id ? String(id) : null;
}

/** Extracts message text or a concise placeholder for non-text media (voice notes, files, photos, stickers). */
export function extractTelegramMessageContent(msg: {
  message?: string | null;
  voice?: unknown;
  videoNote?: unknown;
  audio?: unknown;
  sticker?: unknown;
  gif?: unknown;
  photo?: unknown;
  video?: unknown;
  document?: unknown;
  file?: { name?: string | null } | null;
  poll?: unknown;
  contact?: unknown;
  geo?: unknown;
  venue?: unknown;
} | null | undefined): string {
  if (!msg) return "";
  const text = (msg.message ?? "").trim();
  if (text) return text;
  if (msg.voice) return "[voice note]";
  if (msg.videoNote) return "[video note]";
  if (msg.audio) return "[audio]";
  if (msg.sticker) return "[sticker]";
  if (msg.gif) return "[GIF]";
  if (msg.photo) return "[photo]";
  if (msg.video) return "[video]";
  if (msg.document) {
    const fileName = typeof msg.file?.name === "string" ? msg.file.name.trim() : "";
    return fileName ? `[file: ${fileName.slice(0, 80)}]` : "[file]";
  }
  if (msg.poll) return "[poll]";
  if (msg.contact) return "[contact]";
  if (msg.geo || msg.venue) return "[location]";
  return "";
}

export interface TelegramDialogSummary {
  externalId: string;
  conversationId: string;
  title: string;
  chatType: ChatType;
  username: string | null;
  linkedProjects: string[];
}

export interface ReadTelegramChatResult {
  found: boolean;
  chat: TelegramDialogSummary | null;
  syncedLive: boolean;
  messages: Array<{
    id: string;
    externalMsgId: string | null;
    senderName: string | null;
    contact?: SenderContact;
    role: string;
    content: string;
    sentAt: string;
  }>;
  linkedProjects: Array<{
    slug: string;
    name: string;
    rootPath: string;
    description: string;
    triageInstructions: string | null;
  }>;
  otherMatches: Array<{ externalId: string; title: string; chatType: ChatType }>;
  /** Blacklisted by Edoardo: nothing is stored or read for it */
  excluded?: boolean;
  /** Toro's running context of the chat */
  context?: string | null;
}

function mentionsUsername(text: string, username: string | null): boolean {
  if (!username) return false;
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9_])@${escaped}(?![a-z0-9_])`, "i").test(text);
}

export class TelegramUserService {
  private client: TelegramClient | null = null;
  private connected = false;
  private selfUserId: string | null = null;
  private selfUsername: string | null = null;
  private ignoredBotUserId: string | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly database: ToroDatabase,
    private readonly conversationService: ConversationService,
    private readonly triageService: Pick<TriageService, "enqueueMessage">,
    private readonly logger: Logger,
    private readonly attentionService?: AttentionService
  ) {}

  setIgnoredBotUserId(botUserId: string | null): void {
    this.ignoredBotUserId = botUserId;
  }

  isConnected(): boolean {
    return this.connected && this.client !== null;
  }

  /** Asks Telegram itself: `isConnected` stays true after the session is revoked. */
  async checkConnection(): Promise<boolean> {
    return this.client !== null && this.connected && (await this.client.isUserAuthorized());
  }

  getSessionString(): string | null {
    return (
      this.config.TELEGRAM_SESSION_STRING ||
      this.database.getSetting("telegram_session_string") ||
      null
    );
  }

  async start(): Promise<boolean> {
    if (this.client && this.connected) return true;

    const apiId = this.config.TELEGRAM_API_ID;
    const apiHash = this.config.TELEGRAM_API_HASH;
    const sessionStr = this.getSessionString();

    if (!apiId || !apiHash) {
      this.logger.warn(
        "TELEGRAM_API_ID / TELEGRAM_API_HASH not set; Telegram personal account listener disabled."
      );
      return false;
    }
    if (!sessionStr) {
      this.logger.warn(
        "Telegram personal account not logged in yet. Run `npm run cli -- telegram login` to connect your personal account."
      );
      return false;
    }

    const client = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
      connectionRetries: 5,
      baseLogger: new GramJsLogger(LogLevel.ERROR),
    });

    let me: Awaited<ReturnType<TelegramClient["getMe"]>>;
    try {
      await client.connect();
      const isAuthorized = await client.isUserAuthorized();
      if (!isAuthorized) {
        this.logger.warn(
          "Saved Telegram session is no longer authorized. Run `npm run cli -- telegram login` again."
        );
        await client.disconnect().catch(() => undefined);
        return false;
      }

      me = await client.getMe();
    } catch (err) {
      await client.disconnect().catch(() => undefined);
      throw err;
    }
    this.selfUserId = me?.id ? String(me.id) : null;
    this.selfUsername = (me as { username?: string })?.username ?? null;
    this.client = client;
    this.connected = true;

    client.addEventHandler(
      (event: NewMessageEvent) => {
        void this.handleIncomingMessage(event).catch((err) => {
          this.logger.error({ err }, "Error handling incoming personal Telegram message");
        });
      },
      new NewMessage({})
    );

    // Count Edoardo's own emoji reactions (e.g. 👍) as answering/acknowledging the chat
    client.addEventHandler(
      (update: unknown) => this.handleReactions(update),
      new Raw({})
    );

    this.logger.info(
      { userId: this.selfUserId, username: (me as { username?: string })?.username },
      "Connected to personal Telegram account (MTProto read-only listener)"
    );
    return true;
  }

  async stop(): Promise<void> {
    if (this.client) {
      await this.client.disconnect().catch(() => undefined);
      this.client = null;
      this.connected = false;
    }
  }

  async listDialogs(limit: number = 40): Promise<TelegramDialogSummary[]> {
    if (!this.client || !this.connected) {
      // Return locally cached telegram_user conversations if offline
      const cached = this.conversationService.listConversations({
        source: "telegram_user",
        limit,
      });
      return this.conversationService.withLinkedProjects(cached.map((c) => ({
        externalId: c.externalId,
        conversationId: c.id,
        title: c.title,
        chatType: c.chatType as ChatType,
        username: c.username,
      })));
    }

    const dialogs = await this.client.getDialogs({ limit });
    const results: Omit<TelegramDialogSummary, "linkedProjects">[] = [];

    for (const d of dialogs) {
      const externalId = d.id ? String(d.id) : "";
      if (!externalId) continue;
      if (this.ignoredBotUserId && externalId === this.ignoredBotUserId) continue;

      const chatType: ChatType = d.isChannel
        ? d.isGroup
          ? "supergroup"
          : "channel"
        : d.isGroup
          ? "group"
          : "dm";
      const entity = d.entity as TelegramSender | undefined;
      const title = d.title || d.name || entity?.username || externalId;

      const conv = this.conversationService.getOrCreateConversation({
        source: "telegram_user",
        externalId,
        chatType,
        title,
        username: entity?.username ?? null,
      });
      if (chatType === "dm" && conv.lastSyncedMsgId && entity?.phone && !entity.bot && !this.conversationService.isExcluded("telegram_user", externalId)) {
        this.conversationService.senderContacts?.observePhone("telegram_user", { role: "member", senderId: externalId }, entity.phone);
      }

      results.push({
        externalId,
        conversationId: conv.id,
        title: conv.title,
        chatType,
        username: conv.username,
      });
    }

    return this.conversationService.withLinkedProjects(results);
  }

  async syncChatHistory(
    externalChatId: string,
    limit: number = 50
  ): Promise<{ conversationId: string; title: string; syncedCount: number }> {
    if (!this.client || !this.connected) {
      throw new Error("Personal Telegram client is not connected. Run `npm run cli -- telegram login`.");
    }

    const entity = await this.client.getEntity(externalChatId);
    const e = entity as {
      title?: string;
      firstName?: string;
      lastName?: string;
      username?: string;
      megagroup?: boolean;
      broadcast?: boolean;
      className?: string;
    };

    const title =
      e.title ||
      [e.firstName, e.lastName].filter(Boolean).join(" ").trim() ||
      e.username ||
      externalChatId;

    let chatType: ChatType = "dm";
    if (e.className === "Chat") chatType = "group";
    else if (e.className === "Channel") chatType = e.megagroup ? "supergroup" : "channel";

    const conv = this.conversationService.getOrCreateConversation({
      source: "telegram_user",
      externalId: externalChatId,
      chatType,
      title,
      username: e.username ?? null,
    });
    if (this.conversationService.isExcluded("telegram_user", externalChatId)) {
      return { conversationId: conv.id, title: conv.title, syncedCount: 0 };
    }

    const msgs = await this.client.getMessages(entity, { limit });
    let insertedCount = 0;

    for (const msg of [...msgs].reverse()) {
      const text = extractTelegramMessageContent(msg);
      if (!text) continue;

      const sender = (await msg.getSender().catch(() => null)) as TelegramSender | null;
      const senderId = telegramSenderId(sender, msg.senderId);
      const senderName =
        [sender?.firstName, sender?.lastName].filter(Boolean).join(" ").trim() ||
        sender?.title ||
        sender?.username ||
        (msg.out ? "Me" : "Unknown");

      if (this.conversationService.isExcluded("telegram_user", externalChatId)) break; // ignored during the sync
      const sentAt = msg.date ? new Date(msg.date * 1000).toISOString() : undefined;
      const { message, inserted } = this.conversationService.appendMessage({
        conversationId: conv.id,
        externalMsgId: String(msg.id),
        role: msg.out ? "user" : "member",
        senderId,
        senderName,
        content: text,
        sentAt,
      });
      if (sender?.phone && !sender.bot) this.conversationService.senderContacts?.observePhone("telegram_user", message, sender.phone);
      if (!inserted) continue;
      insertedCount++;
      // An answer written while Toro was offline: nothing before it waits for him
      if (msg.out) {
        this.attentionService?.onIncoming({ platform: "telegram", conversation: conv, message, fromMe: true, mentionsMe: false, monitored: false });
      }
    }

    return { conversationId: conv.id, title: conv.title, syncedCount: insertedCount };
  }

  async findChatsByQuery(query: string, limit: number = 10): Promise<TelegramDialogSummary[]> {
    const q = query.trim().toLowerCase();
    const dialogs = await this.listDialogs(80);
    if (!q) return dialogs.slice(0, limit);

    const tokens = q.split(/\s+/).filter(Boolean);
    const scored = dialogs
      .map((d) => {
        const hayTitle = d.title.toLowerCase();
        const hayUser = (d.username ?? "").toLowerCase();
        const hayId = d.externalId.toLowerCase();
        let score = 0;
        if (hayId === q || hayTitle === q || hayUser === q) score += 100;
        else if (hayTitle.includes(q) || hayUser.includes(q)) score += 60;
        else {
          const matchedTokens = tokens.filter(
            (t) => hayTitle.includes(t) || hayUser.includes(t) || hayId.includes(t)
          );
          if (matchedTokens.length > 0) {
            score += (matchedTokens.length / tokens.length) * 40;
          }
        }
        return { dialog: d, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);

    return scored.slice(0, limit).map((x) => x.dialog);
  }

  async readChatByQuery(
    query: string,
    options?: { syncLatest?: boolean; limit?: number }
  ): Promise<ReadTelegramChatResult> {
    const matches = await this.findChatsByQuery(query, 6);
    if (matches.length === 0) {
      return {
        found: false,
        chat: null,
        syncedLive: false,
        messages: [],
        linkedProjects: [],
        otherMatches: [],
      };
    }

    const best = matches[0];
    const limit = options?.limit ?? 25;
    let syncedLive = false;
    const excluded = this.conversationService.isExcluded("telegram_user", best.externalId);

    if (!excluded && options?.syncLatest !== false && this.isConnected()) {
      try {
        await this.syncChatHistory(best.externalId, Math.max(limit, 30));
        syncedLive = true;
      } catch (err) {
        this.logger.warn({ err, externalId: best.externalId }, "Live chat sync failed; using cached messages");
      }
    }

    const msgs = this.conversationService.getMessages(best.conversationId, limit);
    const linked = this.conversationService.getLinkedProjectsForConversation(best.conversationId);

    return {
      found: true,
      excluded,
      context: this.conversationService.getConversationById(best.conversationId)?.summary ?? null,
      chat: best,
      syncedLive,
      messages: msgs.map((m) => ({
        id: m.id,
        externalMsgId: m.externalMsgId,
        senderName: m.senderName,
        ...(m.contact ? { contact: m.contact } : {}),
        role: m.role,
        content: m.content,
        sentAt: m.sentAt,
      })),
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

  /** Only the reviewed workflow adapter supplies these bytes and destination. */
  async sendDocument(externalChatId: string, bytes: Buffer, name: string, caption?: string) {
    if (!this.client || !this.connected) throw new Error("Personal Telegram client is not connected.");
    if (!Buffer.isBuffer(bytes) || !bytes.length || plainFileName(name) !== name) throw new Error("Invalid Telegram document.");
    const sent = await this.client.sendFile(externalChatId, {
      file: new CustomFile(name, bytes.length, "", bytes),
      forceDocument: true, caption, formattingEntities: [],
    });
    if (!sent?.id) throw new Error("No Telegram receipt.");
    return { messageId: sent.id, sent: true as const };
  }

  async sendMessage(input: {
    externalChatId: string;
    text: string;
    replyToMsgId?: string;
    /** Preserve reviewed text and avoid requesting previews of untrusted links. */
    literal?: boolean;
  }): Promise<{ externalChatId: string; messageId: string; sent: true }> {
    if (!this.client || !this.connected) {
      throw new Error("Personal Telegram client is not connected. Run `npm run cli -- telegram login`.");
    }

    const entity = await this.client.getEntity(input.externalChatId);
    const replyTo = input.replyToMsgId ? Number(input.replyToMsgId) : undefined;
    const sentMsg = await this.client.sendMessage(entity, {
      message: input.text,
      ...(input.literal ? { formattingEntities: [], linkPreview: false } : {}),
      replyTo: replyTo !== undefined && Number.isSafeInteger(replyTo) && replyTo > 0 ? replyTo : undefined,
    });
    if (!sentMsg?.id) throw new Error("No Telegram receipt.");

    const conv = this.conversationService.getOrCreateConversation({
      source: "telegram_user",
      externalId: input.externalChatId,
    });
    const sentRecord = this.conversationService.appendSentByToro({
      conversationId: conv.id,
      externalMsgId: sentMsg?.id ? String(sentMsg.id) : null,
      senderId: this.selfUserId,
      senderName: "Me",
      content: input.text,
    });
    this.attentionService?.onIncoming({
      platform: "telegram",
      conversation: conv,
      message: sentRecord,
      fromMe: true,
      mentionsMe: false,
      monitored: false,
    });

    this.logger.info(
      { externalChatId: input.externalChatId, msgId: sentMsg?.id },
      "Sent approved message via personal Telegram account"
    );

    return {
      externalChatId: input.externalChatId,
      messageId: sentMsg?.id ? String(sentMsg.id) : "",
      sent: true,
    };
  }

  /** The update lists every reaction on the message, also when somebody else just added one. */
  private handleReactions(update: unknown): void {
    if (!(update instanceof Api.UpdateMessageReactions)) return;
    const choseReaction = update.reactions?.results?.some((r) => r.chosenOrder !== undefined);
    if (!choseReaction) return;
    try {
      const peerId = String(utils.getPeerId(update.peer));
      if (!peerId || (this.ignoredBotUserId && peerId === this.ignoredBotUserId)) return;
      // The latest reactions with their dates, where the chat shows who reacted. Dates have no milliseconds
      const recent = update.reactions.recentReactions ?? [];
      const mine = recent.filter((r) => r.my || String(utils.getPeerId(r.peerId)) === this.selfUserId);
      if (recent.length > 0 && mine.length === 0) return;
      const reactedAt = mine.length > 0 ? new Date(Math.max(...mine.map((r) => r.date)) * 1000 + 999).toISOString() : undefined;
      this.attentionService?.markAnsweredByExternalId("telegram_user", peerId, ...(reactedAt ? [reactedAt] as const : []));
    } catch {
      // Ignore unresolvable peer types
    }
  }

  private async handleIncomingMessage(event: NewMessageEvent): Promise<void> {
    const msg = event.message;
    const text = extractTelegramMessageContent(msg);
    if (!text) return;

    const chatId = msg.chatId ? String(msg.chatId) : event.chatId ? String(event.chatId) : null;
    if (!chatId) return;

    // Never process messages in the private chat with our own Toro Bot (handled by grammY)
    if (this.ignoredBotUserId && chatId === this.ignoredBotUserId) {
      return;
    }
    // Blacklisted by Edoardo: not stored, not summarized, never notified
    if (this.conversationService.isExcluded("telegram_user", chatId)) {
      return;
    }

    const chat = (await msg.getChat().catch(() => null)) as {
      title?: string;
      firstName?: string;
      lastName?: string;
      username?: string;
      megagroup?: boolean;
      className?: string;
    } | null;

    const title =
      chat?.title ||
      [chat?.firstName, chat?.lastName].filter(Boolean).join(" ").trim() ||
      chat?.username ||
      chatId;

    let chatType: ChatType = "dm";
    if (chat?.className === "Chat") chatType = "group";
    else if (chat?.className === "Channel") chatType = chat.megagroup ? "supergroup" : "channel";
    // Telegram did not say: marked ids still tell a private chat (positive) from a group
    else if (!chat && chatId.startsWith("-")) chatType = chatId.startsWith("-100") && chatId.length > 10 ? "supergroup" : "group";

    const sender = (await msg.getSender().catch(() => null)) as TelegramSender | null;
    const senderId = telegramSenderId(sender, msg.senderId);
    const senderName =
      [sender?.firstName, sender?.lastName].filter(Boolean).join(" ").trim() ||
      sender?.title ||
      sender?.username ||
      (msg.out ? "Me" : "Unknown");

    // Telegram sets `mentioned` for @tags and for replies to one of my messages
    const mentionsMe =
      !msg.out && (Boolean(msg.mentioned) || mentionsUsername(text, this.selfUsername));

    // He may have ignored the chat while Telegram was answering
    if (this.conversationService.isExcluded("telegram_user", chatId)) return;
    const conv = (chat ? null : this.conversationService.getConversationByExternalId("telegram_user", chatId)) ??
      this.conversationService.getOrCreateConversation({
        source: "telegram_user",
        externalId: chatId,
        chatType,
        title,
        username: chat?.username ?? null,
      });

    const sentAt = msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString();
    const { message, inserted } = this.conversationService.appendMessage({
      conversationId: conv.id,
      externalMsgId: String(msg.id),
      role: msg.out ? "user" : "member",
      senderId,
      senderName,
      content: text,
      sentAt,
      ...(mentionsMe ? { metadata: { mentionsMe: true } } : {}),
    });

    if (sender?.phone && !sender.bot) this.conversationService.senderContacts?.observePhone("telegram_user", message, sender.phone);
    if (!inserted) return;

    // Monitored chats (linked to a project with monitoring on) go through Smart Triage
    const monitored = this.conversationService
      .getLinkedProjectsForConversation(conv.id)
      .filter((item) => item.link.autoTriage);
    for (const item of monitored) {
      this.triageService.enqueueMessage({
        conversation: conv,
        project: item.project,
        link: item.link,
        message,
        mentionsMe,
      });
    }

    // Important-only notifications: tags, direct questions, 1h/6h reminders
    this.attentionService?.onIncoming({
      platform: "telegram",
      conversation: conv,
      message,
      fromMe: Boolean(msg.out),
      mentionsMe,
      senderIsBot: Boolean(sender?.bot),
      monitored: monitored.length > 0,
    });
  }
}
