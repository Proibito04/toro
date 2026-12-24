import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { downloadMediaMessage, type WAMessage } from "@whiskeysockets/baileys";
import type { Logger } from "../utils/logger.js";
import { errorMessage } from "../utils/text.js";
import type { AttachmentService } from "./attachment.service.js";
import type { ConversationService } from "./conversation.service.js";
import {
  existingDownload,
  readWhatsAppMedia,
  WHATSAPP_MEDIA_SCOPE,
  type WhatsAppMediaKind,
  type WhatsAppMediaRef,
} from "./whatsapp-media.js";

/** Largest file Toro downloads from WhatsApp (held in memory until its checksum is verified). */
export const WHATSAPP_MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

export type ReuploadRequest = (msg: WAMessage) => Promise<WAMessage>;

/** Downloads and decrypts one media message. Replaceable in tests. */
export type WhatsAppMediaFetcher = (
  msg: WAMessage,
  ctx?: { logger: Logger; reuploadRequest: ReuploadRequest }
) => Promise<Readable>;

const fetchFromWhatsApp: WhatsAppMediaFetcher = (msg, ctx) => downloadMediaMessage(msg, "stream", {}, ctx);

export interface WhatsAppDownloadResult {
  status: "downloaded" | "already_downloaded";
  messageId: string;
  chat: { conversationId: string; externalId: string; title: string };
  senderName: string | null;
  sentAt: string;
  caption: string | null;
  attachment: {
    kind: WhatsAppMediaKind;
    path: string;
    fileName: string;
    originalFileName: string | null;
    mimeType: string;
    sizeBytes: number;
  };
}

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "video/mp4": ".mp4",
  "video/3gpp": ".3gp",
  "video/quicktime": ".mov",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/amr": ".amr",
  "audio/wav": ".wav",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "application/zip": ".zip",
};

const PLACEHOLDER = /^\[(photo|video|audio|voice note|sticker|file(: .*)?)\]$/;

function baseMime(mimeType: string | null): string {
  return (mimeType ?? "").split(";")[0].trim().toLowerCase();
}

function downloadFileName(media: WhatsAppMediaRef): string {
  if (media.fileName) return media.fileName;
  const mime = baseMime(media.mimeType);
  const subtype = /^[a-z]+\/([a-z0-9]{1,8})$/.exec(mime)?.[1];
  const ext = EXTENSION_BY_MIME[mime] ?? (subtype ? `.${subtype}` : ".bin");
  return `whatsapp-${media.kind.replace("_", "-")}${ext}`;
}

function httpStatus(err: unknown): number | undefined {
  const e = err as { output?: { statusCode?: number }; status?: number } | null;
  return e?.output?.statusCode ?? e?.status;
}

/**
 * Downloads the file of one stored WhatsApp message on request and keeps it in Toro's
 * attachments folder (whatsapp-media/). Works without a live connection while WhatsApp
 * still hosts the file; with the daemon's connection it can also ask the phone to upload
 * expired media again.
 */
export class WhatsAppMediaService {
  private readonly inFlight = new Map<string, Promise<WhatsAppDownloadResult>>();
  private readonly fetchMedia: WhatsAppMediaFetcher;
  private readonly maxBytes: number;

  constructor(
    private readonly deps: {
      conversationService: ConversationService;
      attachmentService: AttachmentService;
      logger: Logger;
      /** Daemon only: the live socket's re-upload request, or null while disconnected */
      reuploadRequest?: () => ReuploadRequest | null;
      fetchMedia?: WhatsAppMediaFetcher;
      maxBytes?: number;
    }
  ) {
    this.fetchMedia = deps.fetchMedia ?? fetchFromWhatsApp;
    this.maxBytes = deps.maxBytes ?? WHATSAPP_MAX_DOWNLOAD_BYTES;
  }

  mediaDirectory(): string {
    return this.deps.attachmentService.scopeDir(WHATSAPP_MEDIA_SCOPE);
  }

  download(messageId: string): Promise<WhatsAppDownloadResult> {
    const running = this.inFlight.get(messageId);
    if (running) return running;
    const job = this.downloadOnce(messageId).finally(() => this.inFlight.delete(messageId));
    this.inFlight.set(messageId, job);
    return job;
  }

  private async downloadOnce(messageId: string): Promise<WhatsAppDownloadResult> {
    const { conversationService } = this.deps;
    // getMessage hides blacklisted chats
    const message = conversationService.getMessage(messageId);
    const conversation = message ? conversationService.getConversationById(message.conversationId) : null;
    if (!message || !conversation) throw new Error(`Message not found: ${messageId}`);
    if (conversation.source !== "whatsapp") {
      throw new Error("This message is not from WhatsApp. Only WhatsApp attachments can be downloaded here.");
    }
    const media = readWhatsAppMedia(message.metadataJson);
    if (!media) {
      throw new Error(
        PLACEHOLDER.test(message.content)
          ?"Toro has no download details for this message: it arrived before Toro kept them, or it was view-once media. Ask Edoardo to forward the file."
          : "This WhatsApp message has no attachment."
      );
    }

    const describe = (filePath: string, status: WhatsAppDownloadResult["status"]): WhatsAppDownloadResult => ({
      status,
      messageId: message.id,
      chat: { conversationId: conversation.id, externalId: conversation.externalId, title: conversation.title },
      senderName: message.senderName,
      sentAt: message.sentAt,
      caption: PLACEHOLDER.test(message.content) ? null : message.content,
      attachment: {
        kind: media.kind,
        path: filePath,
        fileName: path.basename(filePath),
        originalFileName: media.fileName,
        mimeType: baseMime(media.mimeType) || "application/octet-stream",
        sizeBytes: fs.statSync(filePath).size,
      },
    });

    const previous = existingDownload(media.savedPath, this.mediaDirectory());
    if (previous) return describe(previous, "already_downloaded");

    if (media.sizeBytes !== null && media.sizeBytes > this.maxBytes) throw this.tooLarge();

    const waMessage: WAMessage = {
      key: media.key,
      message: {
        [media.type]: {
          mediaKey: Buffer.from(media.mediaKey, "base64"),
          directPath: media.directPath ?? undefined,
          // Baileys only treats content with a `url` field as downloadable media
          url: media.url ?? undefined,
          mimetype: media.mimeType ?? undefined,
          ...(media.fileSha256 ? { fileSha256: Buffer.from(media.fileSha256, "base64") } : {}),
          ...(media.fileEncSha256 ? { fileEncSha256: Buffer.from(media.fileEncSha256, "base64") } : {}),
        },
      },
    };
    const reupload = this.deps.reuploadRequest?.() ?? null;
    const data = await this.fetch(waMessage, reupload);

    // The chat may have been excluded or pruned while the file was downloading
    if (!conversationService.getMessage(messageId)) {
      throw new Error(`Message not found: ${messageId}`);
    }

    const saved = this.deps.attachmentService.save({
      scope: WHATSAPP_MEDIA_SCOPE,
      fileName: downloadFileName(media),
      data,
      mimeType: media.mimeType ?? undefined,
    });

    // A re-upload moves the file on WhatsApp's servers: keep the new location too
    const refreshed = waMessage.message?.[media.type] as { directPath?: string; url?: string } | undefined;
    conversationService.mergeMessageMetadata(message.id, {
      media: {
        ...media,
        directPath: refreshed?.directPath ?? media.directPath,
        url: refreshed?.url ?? media.url,
        savedPath: saved.path,
      },
    });
    this.deps.logger.info({ messageId, kind: media.kind, bytes: data.length }, "Downloaded WhatsApp attachment");
    return describe(saved.path, "downloaded");
  }

  private async fetch(waMessage: WAMessage, reupload: ReuploadRequest | null): Promise<Buffer> {
    let stream: Readable;
    try {
      stream = await this.fetchMedia(
        waMessage,
        reupload ? { logger: this.deps.logger, reuploadRequest: reupload } : undefined
      );
    } catch (err) {
      throw this.explain(err, reupload !== null);
    }

    // Bytes are untrusted until the stream ends without error (Baileys checks the MAC at the end)
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += buf.length;
        if (total > this.maxBytes) {
          stream.destroy();
          throw this.tooLarge();
        }
        chunks.push(buf);
      }
    } catch (err) {
      throw this.explain(err, reupload !== null);
    }
    return Buffer.concat(chunks);
  }

  private tooLarge(): Error {
    return new Error(
      `This WhatsApp file is larger than ${Math.round(this.maxBytes / (1024 * 1024))} MiB, Toro's download limit.`
    );
  }

  private explain(err: unknown, couldReupload: boolean): Error {
    const status = httpStatus(err);
    if (status === 404 || status === 410) {
      return new Error(
        couldReupload
          ? "WhatsApp no longer hosts this file and Edoardo's phone could not upload it again (it may have been deleted from the phone)."
          : "WhatsApp no longer hosts this file. The Toro daemon, while connected to WhatsApp, can ask Edoardo's phone to upload it again: retry through the daemon's MCP or API."
      );
    }
    const detail = errorMessage(err);
    if (err instanceof Error && detail.includes("larger than")) return err;
    return new Error(`Could not download the WhatsApp file: ${detail}`);
  }
}
