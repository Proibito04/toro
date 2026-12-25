import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { WAMessage } from "@whiskeysockets/baileys";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import type { TriageService } from "../src/services/triage.service.js";
import { WhatsAppService, extractWhatsAppMessageText } from "../src/services/whatsapp.service.js";
import { AttachmentService, attachmentDirectory } from "../src/services/attachment.service.js";
import { existingDownload, extractWhatsAppMedia } from "../src/services/whatsapp-media.js";
import { WhatsAppMediaService, type WhatsAppMediaFetcher } from "../src/services/whatsapp-media.service.js";
import { RetentionService } from "../src/services/retention.service.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import { withOperations } from "./operations-fixture.js";

const GROUP = "120363000000000001@g.us";
const MEDIA_KEY = Buffer.alloc(32, 7);
const PNG = Buffer.from("89504e470d0a1a0a-fake-png", "utf8");

function photo(id: string, extra: Record<string, unknown> = {}): WAMessage {
  return {
    key: { remoteJid: GROUP, id, fromMe: false, participant: "393331112222@s.whatsapp.net" },
    pushName: "Marco",
    messageTimestamp: Math.floor(Date.parse("2026-12-20T10:00:00Z") / 1000),
    message: {
      imageMessage: {
        caption: "Il preventivo",
        mimetype: "image/png",
        mediaKey: MEDIA_KEY,
        directPath: "/v/t62.7118-24/photo.enc",
        url: "https://mmg.whatsapp.net/v/t62.7118-24/photo.enc",
        fileLength: PNG.length,
        fileSha256: Buffer.alloc(32, 1),
        fileEncSha256: Buffer.alloc(32, 2),
        jpegThumbnail: Buffer.alloc(2000, 9),
        ...extra,
      },
    },
  } as unknown as WAMessage;
}

function ctx(): ToolExecutionContext {
  return { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] };
}

describe("WhatsApp attachments", () => {
  let database: ToroDatabase | undefined;
  let tmp: string | undefined;

  afterEach(() => {
    database?.close();
    database = undefined;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  function setup(opts: { fetchMedia?: WhatsAppMediaFetcher; maxBytes?: number } = {}) {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toro-wa-media-"));
    const dbPath = path.join(tmp, "toro.db");
    database = createDatabase(dbPath);
    const config = loadConfig({ TORO_DB_PATH: dbPath });
    const logger = createLogger("silent");
    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);
    const whatsapp = new WhatsAppService(config, conversationService, {} as TriageService, logger);
    const attachmentService = new AttachmentService(attachmentDirectory(dbPath));
    const fetchMedia = vi.fn(opts.fetchMedia ?? (async () => Readable.from([PNG])));
    const whatsappMedia = new WhatsAppMediaService({
      conversationService,
      attachmentService,
      logger,
      fetchMedia,
      maxBytes: opts.maxBytes,
    });
    const registry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      whatsappService: whatsapp,
      whatsappMedia,
    }));
    return {
      dbPath,
      config,
      database,
      conversationService,
      memoryService,
      emailService,
      codexService,
      whatsapp,
      whatsappMedia,
      registry,
      fetchMedia,
      mediaDir: path.join(attachmentDirectory(dbPath), "whatsapp-media"),
    };
  }

  it("keeps what a later download needs, but not view-once media or thumbnails", () => {
    const ref = extractWhatsAppMedia(photo("A1"));
    expect(ref).toMatchObject({
      type: "imageMessage",
      kind: "photo",
      mimeType: "image/png",
      sizeBytes: PNG.length,
      mediaKey: MEDIA_KEY.toString("base64"),
      directPath: "/v/t62.7118-24/photo.enc",
      key: { remoteJid: GROUP, id: "A1", fromMe: false, participant: "393331112222@s.whatsapp.net" },
    });
    expect(JSON.stringify(ref)).not.toContain("jpegThumbnail");

    const voice = {
      key: { remoteJid: "393331112222@s.whatsapp.net", id: "V1", fromMe: false },
      message: { audioMessage: { ptt: true, mimetype: "audio/ogg; codecs=opus", mediaKey: MEDIA_KEY, directPath: "/v/voice.enc" } },
    } as unknown as WAMessage;
    expect(extractWhatsAppMedia(voice)?.kind).toBe("voice_note");

    const viewOnce = {
      key: { remoteJid: GROUP, id: "VO1" },
      message: { viewOnceMessageV2: { message: { imageMessage: { mediaKey: MEDIA_KEY, directPath: "/v/x.enc" } } } },
    } as unknown as WAMessage;
    expect(extractWhatsAppMedia(viewOnce)).toBeNull();
    expect(extractWhatsAppMedia(photo("VO2", { viewOnce: true }))).toBeNull();

    // Documents with a caption arrive wrapped; both the caption and the file are kept
    const captionedDoc = {
      key: { remoteJid: GROUP, id: "D1" },
      message: {
        documentWithCaptionMessage: {
          message: {
            documentMessage: {
              caption: "Contratto firmato",
              fileName: "contratto.pdf",
              mimetype: "application/pdf",
              mediaKey: MEDIA_KEY,
              directPath: "/v/doc.enc",
            },
          },
        },
      },
    } as unknown as WAMessage;
    expect(extractWhatsAppMessageText(captionedDoc)).toBe("Contratto firmato");
    expect(extractWhatsAppMedia(captionedDoc)).toMatchObject({ kind: "document", fileName: "contratto.pdf" });

    const text = { key: { remoteJid: GROUP, id: "T1" }, message: { conversation: "ciao" } } as WAMessage;
    expect(extractWhatsAppMedia(text)).toBeNull();
  });

  it("lists attachments without keys, downloads one on request, and reuses the saved file", async () => {
    const t = setup();
    expect(t.whatsapp.ingestMessage(photo("A1"), false)).toBe(true);

    const chat = t.whatsapp.readChatByQuery("120363000000000001");
    const [msg] = chat.messages;
    expect(msg.content).toBe("Il preventivo");
    expect(msg.attachment).toEqual({
      kind: "photo",
      fileName: null,
      mimeType: "image/png",
      sizeBytes: PNG.length,
      downloaded: false,
    });
    expect(JSON.stringify(chat)).not.toContain(MEDIA_KEY.toString("base64"));

    const listed = await t.registry.invoke("read_messages", { sources: ["whatsapp"] }, ctx());
    expect(listed.ok).toBe(true);
    const records = (listed.data as { messages: Array<{ messageId: string; attachment?: unknown }> }).messages;
    expect(records.find((r) => r.messageId === msg.id)?.attachment).toMatchObject({ kind: "photo" });
    expect(JSON.stringify(listed.data)).not.toContain(MEDIA_KEY.toString("base64"));

    // Tools that return whole rows show the summary instead of the keys
    const conv = t.conversationService.getConversationByExternalId("whatsapp", GROUP)!;
    for (const args of [{ conversation_id: conv.id }, { conversation_id: conv.id, message_id: msg.id }]) {
      const raw = await t.registry.invoke("get_conversation_messages", args, ctx());
      expect(JSON.stringify(raw.data)).not.toContain(MEDIA_KEY.toString("base64"));
      expect(JSON.stringify(raw.data)).not.toContain("photo.enc");
      expect((raw.data as Array<{ attachment?: unknown }>)[0].attachment).toMatchObject({ kind: "photo" });
    }
    const around = await t.registry.invoke("get_message_context", { message_ids: [msg.id] }, ctx());
    expect(JSON.stringify(around.data)).not.toContain(MEDIA_KEY.toString("base64"));
    expect(JSON.stringify(around.data)).toContain('"kind":"photo"');

    const first = await t.registry.invoke("download_whatsapp_attachment", { message_id: msg.id }, ctx());
    expect(first.ok).toBe(true);
    const result = first.data as {
      status: string;
      caption: string | null;
      attachment: { path: string; mimeType: string; sizeBytes: number; kind: string };
    };
    expect(result).toMatchObject({
      status: "downloaded",
      caption: "Il preventivo",
      attachment: { kind: "photo", mimeType: "image/png", sizeBytes: PNG.length },
    });
    expect(path.dirname(result.attachment.path)).toBe(t.mediaDir);
    expect(result.attachment.path).toMatch(/whatsapp-photo\.png$/);
    expect(fs.readFileSync(result.attachment.path)).toEqual(PNG);

    // Baileys gets the stored key back as bytes, with the message key for re-uploads
    const [waMessage, reuploadCtx] = t.fetchMedia.mock.calls[0];
    const image = waMessage.message?.imageMessage;
    expect(Buffer.from(image?.mediaKey as Uint8Array)).toEqual(MEDIA_KEY);
    expect(image?.directPath).toBe("/v/t62.7118-24/photo.enc");
    expect(waMessage.key).toMatchObject({ remoteJid: GROUP, id: "A1" });
    expect(reuploadCtx).toBeUndefined();

    const again = await t.registry.invoke("download_whatsapp_attachment", { message_id: msg.id }, ctx());
    expect(again.data).toMatchObject({ status: "already_downloaded", attachment: { path: result.attachment.path } });
    expect(t.fetchMedia).toHaveBeenCalledTimes(1);
    expect(t.whatsapp.readChatByQuery("120363000000000001").messages[0].attachment?.downloaded).toBe(true);
  });

  it("gives MCP clients the image itself, and the brain only the JSON", async () => {
    const t = setup();
    t.whatsapp.ingestMessage(photo("A1"), false);
    const [msg] = t.whatsapp.readChatByQuery("120363000000000001").messages;

    const server = createToroMcpServer({
      toolRegistry: t.registry,
      conversationService: t.conversationService,
      memoryService: t.memoryService,
      emailService: t.emailService,
      codexService: t.codexService,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "wa-media-test", version: "1.0.0" });
    await client.connect(clientTransport);

    const res = await client.callTool({ name: "download_whatsapp_attachment", arguments: { message_id: msg.id } });
    const content = res.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    expect(JSON.parse(content[0].text!)).toMatchObject({ status: "downloaded" });
    expect(content[1]).toEqual({ type: "image", data: PNG.toString("base64"), mimeType: "image/png" });

    const pathOnly = await client.callTool({
      name: "download_whatsapp_attachment",
      arguments: { message_id: msg.id, include_content: false },
    });
    expect(pathOnly.content as unknown[]).toHaveLength(1);
    await client.close();

    // The registry result itself never carries file bytes
    const direct = await t.registry.invoke("download_whatsapp_attachment", { message_id: msg.id }, ctx());
    expect(JSON.stringify(direct.data)).not.toContain(PNG.toString("base64"));
  });

  it("explains messages it cannot download", async () => {
    const t = setup({
      fetchMedia: async () => {
        throw Object.assign(new Error("Failed to fetch stream"), { output: { statusCode: 410 } });
      },
    });
    t.whatsapp.ingestMessage(photo("A1"), false);
    t.whatsapp.ingestMessage(
      { key: { remoteJid: GROUP, id: "T1", participant: "1@s.whatsapp.net" }, message: { conversation: "ciao" } } as WAMessage,
      false
    );
    const [withPhoto, text] = t.whatsapp.readChatByQuery("120363000000000001").messages;

    const expired = await t.registry.invoke("download_whatsapp_attachment", { message_id: withPhoto.id }, ctx());
    expect(expired.ok).toBe(false);
    expect(expired.error).toMatch(/no longer hosts this file.*daemon/);
    expect(fs.existsSync(t.mediaDir) ? fs.readdirSync(t.mediaDir) : []).toEqual([]);

    const noFile = await t.registry.invoke("download_whatsapp_attachment", { message_id: text.id }, ctx());
    expect(noFile.error).toMatch(/no attachment/);

    const missing = await t.registry.invoke("download_whatsapp_attachment", { message_id: "msg_nope" }, ctx());
    expect(missing.error).toMatch(/Message not found/);
  });

  it("refuses files over the size limit, by declared size and while streaming", async () => {
    const t = setup({ maxBytes: 10, fetchMedia: async () => Readable.from([Buffer.alloc(8), Buffer.alloc(8)]) });
    t.whatsapp.ingestMessage(photo("BIG", { fileLength: 5000 }), false);
    t.whatsapp.ingestMessage(photo("LIAR", { fileLength: 4 }), false);
    const [big, liar] = t.whatsapp.readChatByQuery("120363000000000001").messages;

    const declared = await t.registry.invoke("download_whatsapp_attachment", { message_id: big.id }, ctx());
    expect(declared.error).toMatch(/larger than/);
    expect(t.fetchMedia).not.toHaveBeenCalled();

    const streamed = await t.registry.invoke("download_whatsapp_attachment", { message_id: liar.id }, ctx());
    expect(streamed.error).toMatch(/larger than/);
  });

  it("deletes downloaded files with their messages: blacklist and retention", async () => {
    const t = setup();
    t.whatsapp.ingestMessage(photo("A1"), false);
    const conv = t.conversationService.getConversationByExternalId("whatsapp", GROUP)!;
    const [msg] = t.conversationService.getMessages(conv.id);
    const saved = (await t.whatsappMedia.download(msg.id)).attachment.path;
    expect(fs.existsSync(saved)).toBe(true);

    t.conversationService.excludeChat(conv.id);
    expect(fs.existsSync(saved)).toBe(false);

    // Retention: a 120-day-old message goes, and so does its file
    const other = "393334445555@s.whatsapp.net";
    t.whatsapp.ingestMessage(
      { ...photo("OLD"), key: { remoteJid: other, id: "OLD", fromMe: false }, messageTimestamp: Math.floor(Date.parse("2026-08-01T00:00:00Z") / 1000) } as WAMessage,
      false
    );
    const oldConv = t.conversationService.getConversationByExternalId("whatsapp", other)!;
    const [oldMsg] = t.conversationService.getMessages(oldConv.id);
    const oldFile = (await t.whatsappMedia.download(oldMsg.id)).attachment.path;

    const result = new RetentionService(t.config, t.database, createLogger("silent"), () =>
      Date.parse("2026-12-21T00:00:00Z")
    ).run();
    expect(result.messages).toBe(1);
    expect(result.downloads).toBe(1);
    expect(fs.existsSync(oldFile)).toBe(false);
  });

  it("rejects relative saved paths and aborts saving if the chat is excluded mid-download", async () => {
    let releaseStream!: () => void;
    const t = setup({
      fetchMedia: async () => {
        await new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        return Readable.from([PNG]);
      },
    });
    expect(existingDownload("relative.png", t.mediaDir)).toBeNull();

    t.whatsapp.ingestMessage(photo("MID"), false);
    const conv = t.conversationService.getConversationByExternalId("whatsapp", GROUP)!;
    const [msg] = t.conversationService.getMessages(conv.id);

    const downloadPromise = t.whatsappMedia.download(msg.id);
    t.conversationService.excludeChat(conv.id);
    releaseStream();

    await expect(downloadPromise).rejects.toThrow(/Message not found/);
    expect(fs.existsSync(t.mediaDir) ? fs.readdirSync(t.mediaDir) : []).toEqual([]);
  });
});
