import { InputFile, type Bot, type InlineKeyboard, type Keyboard } from "grammy";
import type { AppConfig } from "../config/env.js";
import type { ProjectRow, TelegramTopicRow } from "../db/schema.js";
import { plainFileName } from "../services/approval.service.js";
import {
  isStaleThreadError, isTopicsUnsupportedError,
  type EnsureTopicResult, type FixedTopicKind, type TelegramTopicsService,
} from "../services/telegram-topics.service.js";
import type { Logger } from "../utils/logger.js";
import { chunkTelegramMessage, markdownToTelegramHtml } from "./formatters.js";
import {
  PLAIN_MAX_LEN, RICH_MAX_LEN, isMessageNotModifiedError, prepareRichMarkdown, richHtmlToPlainText,
} from "./rich.js";
import {
  buildAlertsTopicKeyboard, buildGeneralTopicKeyboard, buildJobsTopicKeyboard, buildRemindersTopicKeyboard,
} from "./topic-keyboards.js";

/** Bot API limits for files a bot sends, and for their captions. */
export const MAX_BOT_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_CAPTION_LENGTH = 1024;

export interface SendOptions {
  throwOnStaleThread?: boolean;
  /** Collects the id of every message sent (one per chunk) */
  sentIds?: number[];
}

export interface OwnerDocument {
  data: Buffer;
  fileName: string;
  caption?: string;
  topicKind?: FixedTopicKind;
}

interface MessagePort {
  bot(): Bot | null;
  topicsEnabled(): boolean;
  disableTopics(): void;
  getOwnerChatId(): string | null;
  workflowOwner(): string | null;
  postProjectTopicBanner(chatId: number | string, project: ProjectRow, topic: TelegramTopicRow): Promise<void>;
}

/** Telegram delivery, including rich message fallbacks and recovery from stale topics. */
export class TelegramMessages {
  constructor(
    private readonly deps: { config: AppConfig; logger: Logger; topicsService?: TelegramTopicsService },
    private readonly port: MessagePort
  ) {}

  // The connection can be replaced while the service and its senders stay alive.
  private get bot(): Bot | null {
    return this.port.bot();
  }

  private get richEnabled(): boolean {
    return this.deps.config.TELEGRAM_RICH_MESSAGES !== false;
  }

  /**
   * Sends Markdown (LLM replies and Markdown-built prompts) as Telegram rich messages.
   * A refused rich send falls back to the legacy HTML path for that chunk.
   */
  async sendMarkdown(
    chatId: number | string,
    markdownText: string,
    replyMarkup?: InlineKeyboard | Keyboard | { remove_keyboard: true },
    threadId?: number,
    options?: SendOptions
  ): Promise<number | null> {
    if (!this.bot) return null;
    if (!this.richEnabled) {
      return this.sendLegacyMarkdown(chatId, markdownText, replyMarkup, threadId, options);
    }
    const chunks = chunkTelegramMessage(markdownText, RICH_MAX_LEN);
    const threadOpt = threadId !== undefined ? { message_thread_id: threadId } : {};
    let firstMessageId: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const markup = i === chunks.length - 1 ? replyMarkup : undefined;
      let messageId: number | null;
      try {
        const sent = await this.bot.api.sendRichMessage(
          chatId,
          { markdown: prepareRichMarkdown(chunks[i]) },
          { ...threadOpt, reply_markup: markup }
        );
        messageId = sent.message_id;
        options?.sentIds?.push(messageId);
      } catch (err) {
        if (options?.throwOnStaleThread && (isStaleThreadError(err) || isTopicsUnsupportedError(err))) {
          throw err;
        }
        this.deps.logger.warn({ err }, "Telegram rich message refused; falling back to legacy HTML");
        messageId = await this.sendLegacyMarkdown(chatId, chunks[i], markup, threadId, options);
      }
      if (firstMessageId === null) firstMessageId = messageId;
    }
    return firstMessageId;
  }

  /** Rich HTML built by code templates (jobs report, turn status). Falls back to plain text. */
  async sendRichHtml(
    chatId: number | string,
    html: string,
    replyMarkup?: InlineKeyboard,
    threadId?: number
  ): Promise<number | null> {
    if (!this.bot) return null;
    const threadOpt = threadId !== undefined ? { message_thread_id: threadId } : {};
    if (this.richEnabled) {
      try {
        const sent = await this.bot.api.sendRichMessage(
          chatId,
          { html },
          { ...threadOpt, reply_markup: replyMarkup }
        );
        return sent.message_id;
      } catch (err) {
        this.deps.logger.warn({ err }, "Telegram rich HTML refused; falling back to plain text");
      }
    }
    const sent = await this.bot.api.sendMessage(chatId, richHtmlToPlainText(html), {
      ...threadOpt,
      reply_markup: replyMarkup,
    });
    return sent.message_id;
  }

  /** Edits a message with rich HTML; returns false only when every attempt failed. */
  async editRichHtml(
    chatId: number | string,
    messageId: number,
    html: string,
    keyboard?: InlineKeyboard
  ): Promise<boolean> {
    if (!this.bot) return false;
    if (this.richEnabled) {
      try {
        await this.bot.api.editMessageText(chatId, messageId, { html }, { reply_markup: keyboard });
        return true;
      } catch (err) {
        if (isMessageNotModifiedError(err)) return true;
      }
    }
    try {
      await this.bot.api.editMessageText(chatId, messageId, richHtmlToPlainText(html), {
        reply_markup: keyboard,
      });
      return true;
    } catch (err) {
      return isMessageNotModifiedError(err);
    }
  }

  /** Edits a message with Markdown as a rich message; returns false when the rich edit failed. */
  async editRichMarkdown(
    chatId: number | string,
    messageId: number,
    markdownText: string,
    keyboard?: InlineKeyboard
  ): Promise<boolean> {
    if (!this.bot || !this.richEnabled) return false;
    try {
      await this.bot.api.editMessageText(
        chatId,
        messageId,
        { markdown: prepareRichMarkdown(markdownText.slice(0, RICH_MAX_LEN)) },
        { reply_markup: keyboard }
      );
      return true;
    } catch (err) {
      return isMessageNotModifiedError(err);
    }
  }

  /** Pre-rich-messages path: Telegram HTML in 3,600-character chunks, plain text if HTML is refused. */
  private async sendLegacyMarkdown(
    chatId: number | string,
    markdownText: string,
    replyMarkup?: InlineKeyboard | Keyboard | { remove_keyboard: true },
    threadId?: number,
    options?: SendOptions
  ): Promise<number | null> {
    if (!this.bot) return null;
    const chunks = chunkTelegramMessage(markdownText);
    const threadOpt = threadId !== undefined ? { message_thread_id: threadId } : {};
    let firstMessageId: number | null = null;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const html = markdownToTelegramHtml(chunks[i]);
      try {
        const sent = await this.bot.api.sendMessage(chatId, html, {
          parse_mode: "HTML",
          ...threadOpt,
          reply_markup: isLast ? replyMarkup : undefined,
        });
        options?.sentIds?.push(sent.message_id);
        if (firstMessageId === null) firstMessageId = sent.message_id;
      } catch (err) {
        if (options?.throwOnStaleThread && (isStaleThreadError(err) || isTopicsUnsupportedError(err))) {
          throw err;
        }
        this.deps.logger.warn(
          { err },
          "Telegram HTML parse failed; falling back to plain text for chunk"
        );
        const sent = await this.bot.api.sendMessage(chatId, chunks[i], {
          ...threadOpt,
          reply_markup: isLast ? replyMarkup : undefined,
        });
        options?.sentIds?.push(sent.message_id);
        if (firstMessageId === null) firstMessageId = sent.message_id;
      }
    }
    return firstMessageId;
  }

  async editMarkdown(
    chatId: number | string,
    messageId: number,
    markdownText: string,
    keyboard?: InlineKeyboard,
    threadId?: number,
    /** For the message sent when this one can no longer be edited */
    options?: SendOptions
  ): Promise<void> {
    if (!this.bot) return;
    const replace = async () => {
      await this.sendMarkdown(chatId, markdownText, keyboard, threadId, options);
      await this.bot?.api.editMessageReplyMarkup(chatId, messageId, { reply_markup: { inline_keyboard: [] } })
        .catch(() => undefined);
    };
    // An approval button must follow the entire draft, even when it needs several messages.
    if (markdownText.length > (this.richEnabled ? RICH_MAX_LEN : PLAIN_MAX_LEN)) return replace();
    if (await this.editRichMarkdown(chatId, messageId, markdownText, keyboard)) return;
    try {
      await this.bot.api.editMessageText(chatId, messageId, markdownToTelegramHtml(markdownText), {
        parse_mode: "HTML",
        reply_markup: keyboard,
      });
    } catch (err) {
      if (isMessageNotModifiedError(err)) return;
      await this.bot.api
        .editMessageText(chatId, messageId, markdownText, { reply_markup: keyboard })
        .catch(replace);
    }
  }

  async postGeneralTopicIntro(chatId: number | string, threadId: number): Promise<void> {
    await this.sendMarkdown(
      chatId,
      [
        "**Chat Generale**",
        "Usa questo topic come chat principale con Toro (qui non compaiono i messaggi dei progetti né dei reminders).",
        "Quando vuoi lavorare su un progetto scrivi es. *\"apri il progetto toro\"* o usa i pulsanti qui sotto.",
      ].join("\n"),
      buildGeneralTopicKeyboard(),
      threadId
    );
  }

  async postRemindersTopicIntro(chatId: number | string, threadId: number): Promise<void> {
    await this.sendMarkdown(
      chatId,
      [
        "**⏰ Reminders** — your TODOs, the same as on your phone.",
        "Write a TODO here and it is added right away: *chiamare Rossi domani 15* · *latte #spesa* · *palestra ogni lunedì 19*. Several lines add several TODOs.",
        "The pinned list updates by itself. A question ending with **?** goes to Toro.",
      ].join("\n"),
      buildRemindersTopicKeyboard(),
      threadId
    );
  }

  async postAlertsTopicIntro(chatId: number | string, threadId: number): Promise<void> {
    await this.sendMarkdown(
      chatId,
      [
        "**🔔 Alerts** — live waiting-on-you board pinned here.",
        "Instant pings only for **VIPs** and **@mentions**; everything else updates the board quietly (with calm daytime check-ins). Tap any number to open, draft/send a reply, snooze, move to **⏰ Reminders**, or mute a chat.",
      ].join("\n"),
      buildAlertsTopicKeyboard(),
      threadId
    );
  }

  private async postFixedTopicIntro(chatId: number | string, kind: FixedTopicKind, threadId: number): Promise<void> {
    if (kind === "general") await this.postGeneralTopicIntro(chatId, threadId);
    else if (kind === "reminders") await this.postRemindersTopicIntro(chatId, threadId);
    else if (kind === "alerts") await this.postAlertsTopicIntro(chatId, threadId);
    else await this.postJobsTopicIntro(chatId, threadId);
  }

  /** Opens (or reopens after a deletion in Telegram) a fixed topic, posting its intro when new. */
  private async ensureFixedTopicFor(
    chatId: number | string,
    kind: FixedTopicKind,
    recreate: boolean
  ): Promise<EnsureTopicResult> {
    const topics = this.deps.topicsService!;
    const res = recreate
      ? await topics.recreateFixedTopic(this.bot!.api, chatId, kind)
      : await topics.ensureFixedTopic(this.bot!.api, chatId, kind);
    if (res.created) await this.postFixedTopicIntro(chatId, kind, res.topic.threadId);
    return res;
  }

  /** The thread of a fixed topic, or nothing where topics cannot be used. */
  async fixedTopicThread(chatId: number | string, kind: FixedTopicKind, recreate: boolean): Promise<number | undefined> {
    if (!this.port.topicsEnabled() || !this.deps.topicsService) return undefined;
    try {
      return (await this.ensureFixedTopicFor(chatId, kind, recreate)).topic.threadId;
    } catch (err) {
      if (isTopicsUnsupportedError(err)) this.port.disableTopics();
      this.deps.logger.warn({ err, target: kind }, "Cannot open the subtopic; falling back to General chat");
      return undefined;
    }
  }

  /** Rich HTML into a fixed topic (falls back to the main chat without topics). */
  async sendHtmlToFixedTopic(
    chatId: number | string,
    kind: FixedTopicKind,
    html: string,
    keyboard?: InlineKeyboard
  ): Promise<{ messageId: number | null; threadId?: number }> {
    if (!this.bot || !this.port.topicsEnabled() || !this.deps.topicsService) {
      return { messageId: await this.sendRichHtml(chatId, html, keyboard) };
    }
    try {
      const { topic } = await this.ensureFixedTopicFor(chatId, kind, false);
      try {
        return { messageId: await this.sendRichHtml(chatId, html, keyboard, topic.threadId), threadId: topic.threadId };
      } catch (err) {
        if (!isStaleThreadError(err)) throw err;
        const fresh = await this.ensureFixedTopicFor(chatId, kind, true);
        return {
          messageId: await this.sendRichHtml(chatId, html, keyboard, fresh.topic.threadId),
          threadId: fresh.topic.threadId,
        };
      }
    } catch (err) {
      this.deps.logger.warn({ err, target: kind }, "Failed routing message to subtopic; falling back to General chat");
      return { messageId: await this.sendRichHtml(chatId, html, keyboard) };
    }
  }

  async postJobsTopicIntro(chatId: number | string, threadId: number): Promise<void> {
    await this.sendMarkdown(
      chatId,
      "**⚙️ Jobs** — dashboard live qui sotto (usa i pulsanti in basso per aprire Jobs o vedere i pending).",
      buildJobsTopicKeyboard(),
      threadId
    );
  }

  /**
   * Sends a message into a managed subtopic (fixed Generale, fixed Reminders, or a specific Project).
   * Automatically creates the topic if missing, recreates it if deleted in Telegram,
   * and falls back cleanly to root chat if Threaded Mode is not enabled.
   */
  async sendToTopic(
    chatId: number | string,
    target: { kind: "general" } | { kind: "reminders" } | { kind: "alerts" } | { kind: "project"; project: ProjectRow },
    markdownText: string,
    replyMarkup?: InlineKeyboard | Keyboard | { remove_keyboard: true },
    sentIds?: number[]
  ): Promise<{ messageId: number | null; threadId?: number }> {
    if (!this.bot) return { messageId: null };
    if (!this.port.topicsEnabled() || !this.deps.topicsService) {
      const messageId = await this.sendMarkdown(chatId, markdownText, replyMarkup, undefined, { sentIds });
      return { messageId };
    }

    const ensure = async (recreate: boolean): Promise<EnsureTopicResult> => {
      if (target.kind !== "project") return this.ensureFixedTopicFor(chatId, target.kind, recreate);
      const res = recreate
        ? await this.deps.topicsService!.recreateProjectTopic(this.bot!.api, chatId, target.project)
        : await this.deps.topicsService!.ensureProjectTopic(this.bot!.api, chatId, target.project);
      if (res.created) {
        await this.port.postProjectTopicBanner(chatId, target.project, res.topic);
      }
      return res;
    };

    const targetLabel = target.kind === "project" ? target.project.slug : target.kind;

    try {
      const { topic } = await ensure(false);
      try {
        const messageId = await this.sendMarkdown(
          chatId,
          markdownText,
          replyMarkup,
          topic.threadId,
          { throwOnStaleThread: true, sentIds }
        );
        return { messageId, threadId: topic.threadId };
      } catch (err) {
        if (isStaleThreadError(err)) {
          this.deps.logger.warn(
            { err, target: targetLabel },
            "Saved Telegram topic no longer exists; recreating it"
          );
          const fresh = await ensure(true);
          const messageId = await this.sendMarkdown(
            chatId,
            markdownText,
            replyMarkup,
            fresh.topic.threadId,
            { sentIds }
          );
          return { messageId, threadId: fresh.topic.threadId };
        }
        throw err;
      }
    } catch (err) {
      if (isTopicsUnsupportedError(err)) {
        this.port.disableTopics();
        this.deps.logger.warn(
          { err },
          "Private-chat topics unavailable; falling back to General chat"
        );
      } else {
        this.deps.logger.warn(
          { err, target: targetLabel },
          "Failed routing message to subtopic; falling back to General chat"
        );
      }
      const messageId = await this.sendMarkdown(chatId, markdownText, replyMarkup, undefined, { sentIds });
      return { messageId };
    }
  }

  async sendOwnerMessage(text: string, keyboard?: InlineKeyboard, threadId?: number): Promise<void> {
    if (!this.bot) return;
    const ownerChatId = this.port.getOwnerChatId();
    if (!ownerChatId) {
      this.deps.logger.warn(
        "Cannot push Telegram notification yet: send /start to your bot once so Toro knows your chat ID."
      );
      return;
    }

    if (threadId === undefined && this.port.topicsEnabled() && this.deps.topicsService) {
      await this.sendToTopic(ownerChatId, { kind: "general" }, text, keyboard);
      return;
    }
    await this.sendMarkdown(ownerChatId, text, keyboard, threadId);
  }

  /**
   * Sends the owner a file in a fixed topic (Generale unless told otherwise), or in the main chat without
   * topics. `sent` is false when there is no bot or no owner chat yet.
   */
  async sendOwnerDocument(input: OwnerDocument): Promise<{ messageId: number | null; sent: boolean }> {
    const { data, topicKind = "general" } = input;
    // InputFile would also read a path or a URL
    if (!Buffer.isBuffer(data) || data.length === 0) throw new Error("Expected the bytes of a non-empty document");
    if (data.length > MAX_BOT_DOCUMENT_BYTES) {
      throw new Error(`Telegram bots can send files up to ${MAX_BOT_DOCUMENT_BYTES / (1024 * 1024)} MiB`);
    }
    const fileName = plainFileName(input.fileName);
    const text = input.caption?.trim() ?? "";
    const caption = text.length > MAX_CAPTION_LENGTH ? `${text.slice(0, MAX_CAPTION_LENGTH - 1)}…` : text;

    const { bot } = this;
    if (!bot) return { messageId: null, sent: false };
    const ownerChatId = this.port.getOwnerChatId();
    if (!ownerChatId) {
      this.deps.logger.warn(
        "Cannot send a Telegram document yet: send /start to your bot once so Toro knows your chat ID."
      );
      return { messageId: null, sent: false };
    }

    const send = async (threadId?: number) => {
      const message = await bot.api.sendDocument(ownerChatId, new InputFile(data, fileName), {
        ...(caption ? { caption } : {}),
        ...(threadId ? { message_thread_id: threadId } : {}),
      });
      return { messageId: message.message_id, sent: true };
    };

    try {
      return await send(await this.fixedTopicThread(ownerChatId, topicKind, false));
    } catch (err) {
      // Telegram refused the topic, so nothing arrived. After any other error the file may be there: no second copy.
      if (isStaleThreadError(err)) return send(await this.fixedTopicThread(ownerChatId, topicKind, true));
      if (!isTopicsUnsupportedError(err)) throw err;
      this.port.disableTopics();
      return send();
    }
  }

  /**
   * Delivers a workflow's message to the owner named in the configuration, as plain text and only once.
   * It throws when Telegram may not have it: the workflow, not this method, decides what happens next.
   */
  async sendWorkflowText(text: string): Promise<{ messageId: number; sent: true }> {
    const owner = this.port.workflowOwner();
    if (!this.bot || !owner) throw new Error("Telegram needs a running bot, and a private chat in TELEGRAM_OWNER_CHAT_ID.");
    if (!text.trim() || text.length > PLAIN_MAX_LEN) {
      throw new Error(`A Telegram message has between 1 and ${PLAIN_MAX_LEN} characters.`);
    }
    const { message_id: messageId } = await this.bot.api.sendMessage(owner, text, {
      // Telegram would open the links in someone else's text to preview them
      link_preview_options: { is_disabled: true },
    });
    return { messageId, sent: true };
  }

  async sendOwnerTopicMessage(
    target: { kind: "general" } | { kind: "reminders" } | { kind: "alerts" } | { kind: "project"; project: ProjectRow },
    text: string,
    keyboard?: InlineKeyboard,
    sentIds?: number[]
  ): Promise<{ messageId: number | null; threadId?: number }> {
    if (!this.bot) return { messageId: null };
    const ownerChatId = this.port.getOwnerChatId();
    if (!ownerChatId) {
      this.deps.logger.warn(
        "Cannot push Telegram notification yet: send /start to your bot once so Toro knows your chat ID."
      );
      return { messageId: null };
    }
    return this.sendToTopic(ownerChatId, target, text, keyboard, sentIds);
  }
}
