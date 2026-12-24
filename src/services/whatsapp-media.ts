import fs from "node:fs";
import path from "node:path";
import type { WAMessage } from "@whiskeysockets/baileys";
import { attachmentDirectory } from "./attachment.service.js";

/**
 * WhatsApp files are not downloaded when they arrive. Toro keeps what it needs to fetch one
 * later (the media key and WhatsApp's CDN path) in the message's metadata, and downloads it
 * only when a tool asks. No runtime Baileys import here: the conversation store loads this.
 */

/** AttachmentService folder for downloaded WhatsApp files. */
export const WHATSAPP_MEDIA_SCOPE = "whatsapp-media";

const MEDIA_TYPES = [
  "imageMessage",
  "videoMessage",
  "audioMessage",
  "documentMessage",
  "stickerMessage",
] as const;

export type WhatsAppMediaMessageType = (typeof MEDIA_TYPES)[number];
export type WhatsAppMediaKind = "photo" | "video" | "audio" | "voice_note" | "document" | "sticker";

/** Stored under `media` in the message's metadata_json. Never returned by a tool as is. */
export interface WhatsAppMediaRef {
  type: WhatsAppMediaMessageType;
  kind: WhatsAppMediaKind;
  mimeType: string | null;
  fileName: string | null;
  sizeBytes: number | null;
  /** Decryption key (base64) */
  mediaKey: string;
  directPath: string | null;
  url: string | null;
  fileSha256: string | null;
  fileEncSha256: string | null;
  /** Message key, needed to ask the phone to upload expired media again */
  key: { remoteJid: string; id: string; fromMe: boolean; participant?: string };
  /** Set once downloaded: absolute path in Toro's attachments folder */
  savedPath?: string;
}

/** What tools show about a message's file. */
export interface WhatsAppAttachmentSummary {
  kind: WhatsAppMediaKind;
  fileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  downloaded: boolean;
}

type Bytes = Uint8Array | string | null | undefined;

function toBase64(value: Bytes): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  return value.length > 0 ? Buffer.from(value).toString("base64") : null;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (value && typeof value === "object" && "toNumber" in value) {
    return (value as { toNumber(): number }).toNumber();
  }
  return null;
}

/** The message's own media, or null. View-once media is left out on purpose. */
export function extractWhatsAppMedia(msg: WAMessage): WhatsAppMediaRef | null {
  let content = msg.message;
  if (content?.ephemeralMessage?.message) content = content.ephemeralMessage.message;
  if (!content) return null;
  if (content.viewOnceMessage || content.viewOnceMessageV2 || content.viewOnceMessageV2Extension) return null;
  if (content.documentWithCaptionMessage?.message) content = content.documentWithCaptionMessage.message;

  const type = MEDIA_TYPES.find((t) => content?.[t]);
  const jid = msg.key?.remoteJid;
  const id = msg.key?.id;
  if (!type || !jid || !id) return null;

  const media = content[type] as {
    mediaKey?: Bytes;
    directPath?: string | null;
    url?: string | null;
    mimetype?: string | null;
    fileLength?: unknown;
    fileSha256?: Bytes;
    fileEncSha256?: Bytes;
    fileName?: string | null;
    ptt?: boolean | null;
    viewOnce?: boolean | null;
  };
  const mediaKey = toBase64(media.mediaKey);
  if (!mediaKey || (!media.directPath && !media.url) || media.viewOnce) return null;

  const kind: WhatsAppMediaKind =
    type === "imageMessage"
      ? "photo"
      : type === "videoMessage"
        ? "video"
        : type === "audioMessage"
          ? media.ptt
            ? "voice_note"
            : "audio"
          : type === "documentMessage"
            ? "document"
            : "sticker";

  return {
    type,
    kind,
    mimeType: media.mimetype?.trim() || null,
    fileName: media.fileName?.trim().slice(0, 200) || null,
    sizeBytes: toNumber(media.fileLength),
    mediaKey,
    directPath: media.directPath || null,
    url: media.url || null,
    fileSha256: toBase64(media.fileSha256),
    fileEncSha256: toBase64(media.fileEncSha256),
    key: {
      remoteJid: jid,
      id,
      fromMe: Boolean(msg.key.fromMe),
      ...(msg.key.participant ? { participant: msg.key.participant } : {}),
    },
  };
}

export function readWhatsAppMedia(metadataJson: string | null | undefined): WhatsAppMediaRef | null {
  if (!metadataJson || !metadataJson.includes('"media"')) return null;
  try {
    const media = (JSON.parse(metadataJson) as { media?: WhatsAppMediaRef }).media;
    return media && typeof media === "object" && typeof media.mediaKey === "string" && MEDIA_TYPES.includes(media.type)
      ? media
      : null;
  } catch {
    return null;
  }
}

export function whatsAppAttachmentSummary(
  metadataJson: string | null | undefined
): WhatsAppAttachmentSummary | undefined {
  const media = readWhatsAppMedia(metadataJson);
  if (!media) return undefined;
  return {
    kind: media.kind,
    fileName: media.fileName,
    mimeType: media.mimeType,
    sizeBytes: media.sizeBytes,
    downloaded: Boolean(media.savedPath),
  };
}

/** A message row safe to show: the media keys are swapped for the attachment summary. */
export function withoutMediaKeys<T extends { metadataJson: string | null }>(
  row: T
): T & { attachment?: WhatsAppAttachmentSummary } {
  const attachment = whatsAppAttachmentSummary(row.metadataJson);
  if (!attachment) return row;
  const { media: _media, ...rest } = JSON.parse(row.metadataJson!) as Record<string, unknown>;
  return { ...row, metadataJson: Object.keys(rest).length > 0 ? JSON.stringify(rest) : null, attachment };
}

export function whatsAppMediaDirectory(dbPath: string): string {
  return path.join(attachmentDirectory(dbPath), WHATSAPP_MEDIA_SCOPE);
}

/** A recorded download path, if it still points at a regular file in Toro's WhatsApp folder. */
export function existingDownload(savedPath: string | undefined, mediaDir: string): string | null {
  if (typeof savedPath !== "string" || !path.isAbsolute(savedPath)) return null;
  const resolved = path.resolve(savedPath);
  if (path.dirname(resolved) !== path.resolve(mediaDir)) return null;
  try {
    if (!fs.lstatSync(path.dirname(mediaDir)).isDirectory() || !fs.lstatSync(mediaDir).isDirectory()) return null;
    const stat = fs.lstatSync(resolved);
    return stat.isFile() && stat.nlink === 1 ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Deletes the files downloaded from these messages, so a downloaded file goes when its
 * message goes (blacklist, retention). Returns how many files were deleted.
 */
export function deleteWhatsAppDownloads(dbPath: string, metadataJsons: Array<string | null>): number {
  const mediaDir = whatsAppMediaDirectory(dbPath);
  let deleted = 0;
  for (const json of metadataJsons) {
    const file = existingDownload(readWhatsAppMedia(json)?.savedPath, mediaDir);
    if (!file) continue;
    try {
      fs.unlinkSync(file);
      deleted++;
    } catch {
      // already gone
    }
  }
  return deleted;
}
