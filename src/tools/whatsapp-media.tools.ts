import fs from "node:fs";
import { z } from "zod";
import type { WhatsAppDownloadResult, WhatsAppMediaService } from "../services/whatsapp-media.service.js";
import { defineTool, type McpExtraContent, type ToolDefinition } from "./define.js";

/** Images MCP clients can look at; larger ones are left to the path. */
const INLINE_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_INLINE_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_INLINE_TEXT_BYTES = 100 * 1024;

function isTextual(mimeType: string): boolean {
  return mimeType.startsWith("text/") || mimeType === "application/json";
}

/** The downloaded file itself, for MCP clients that cannot read Toro's disk. */
export function whatsAppAttachmentContent(result: WhatsAppDownloadResult): McpExtraContent[] {
  const { path: file, mimeType, sizeBytes } = result.attachment;
  if (INLINE_IMAGE_TYPES.has(mimeType) && sizeBytes <= MAX_INLINE_IMAGE_BYTES) {
    return [{ type: "image", data: fs.readFileSync(file).toString("base64"), mimeType }];
  }
  if (isTextual(mimeType) && sizeBytes <= MAX_INLINE_TEXT_BYTES) {
    return [{ type: "text", text: `Contents of ${result.attachment.fileName}:\n${fs.readFileSync(file, "utf8")}` }];
  }
  return [];
}

export function buildWhatsAppMediaTools(deps: { whatsappMedia: WhatsAppMediaService }): ToolDefinition[] {
  return [
    defineTool({
      name: "download_whatsapp_attachment",
      category: "conversations",
      kind: "safe_write",
      description:
        "Download the file of one WhatsApp message (photo, video, voice note, audio, document or sticker) when you need to look at it. Messages with a file show an `attachment` in read_whatsapp_chat and read_messages. The file is saved in Toro's attachments folder and the local path is returned, for email attachments or Codex attachments. MCP clients also receive photos and stickers (up to 3 MiB) and small text files inline. Calling again for the same message returns the saved file. Files from blacklisted chats and view-once media are never downloaded; Toro deletes a downloaded file together with its message (blacklist or retention).",
      shape: {
        message_id: z
          .string()
          .min(1)
          .describe("Toro message ID: `id` in read_whatsapp_chat, `messageId` in read_messages or search_conversations"),
        include_content: z
          .boolean()
          .optional()
          .describe("MCP only: also return the image or text inline (default true)"),
      },
      execute: (args) => deps.whatsappMedia.download(args.message_id),
      mcpContent: (data, args) =>
        args.include_content === false ? [] : whatsAppAttachmentContent(data as WhatsAppDownloadResult),
    }),
  ];
}
