import { describe, expect, it, afterEach, vi } from "vitest";
import os from "node:os";
import type { WAMessage } from "@whiskeysockets/baileys";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { TriageService, type TriageNotification } from "../src/services/triage.service.js";
import { TriageQueueStore } from "../src/services/triage-queue.js";
import {
  WhatsAppService,
  extractWhatsAppMessageText,
} from "../src/services/whatsapp.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { EmailService } from "../src/services/email.service.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { withOperations } from "./operations-fixture.js";

describe("WhatsAppService (ingestion, fuzzy search, triage & permission-gated replies)", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("extracts text from standard, extended, ephemeral, and media caption messages", () => {
    expect(
      extractWhatsAppMessageText({
        key: { remoteJid: "1@s.whatsapp.net" },
        message: { conversation: "Ciao!" },
      } as WAMessage)
    ).toBe("Ciao!");

    expect(
      extractWhatsAppMessageText({
        key: { remoteJid: "1@s.whatsapp.net" },
        message: {
          ephemeralMessage: {
            message: { extendedTextMessage: { text: "Ephemeral text" } },
          },
        },
      } as WAMessage)
    ).toBe("Ephemeral text");

    expect(
      extractWhatsAppMessageText({
        key: { remoteJid: "1@s.whatsapp.net" },
        message: { imageMessage: { caption: "Screenshot of bug" } },
      } as WAMessage)
    ).toBe("Screenshot of bug");
  });

  it("ingests group messages, triggers triage on linked projects, searches fuzzily, and gates replies", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TRIAGE_WINDOW_MS: "500" });
    const logger = createLogger("silent");

    const convSvc = new ConversationService(database);
    const memSvc = new MemoryService(database);
    const approvalSvc = new ApprovalService(database);
    const emailSvc = new EmailService(database, approvalSvc, logger);
    const codexSvc = new CodexService(database, convSvc, config, logger);

    const aiMock: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async () => ({
        verdict: "propose_actions",
        reason: "Client requested urgent fix",
        summary: "Client reported broken PDF export in WhatsApp group.",
        needs_reply: true,
        reply_message_number: 1,
        proposals: [
          {
            type: "save_memory",
            title: "PDF export broken",
            details: "Reported on WhatsApp Work group.",
            category: "project",
            due_at: "",
            priority: "high",
            session_id: "",
            use_worktree: false,
          },
        ],
      })) as unknown as AiProvider["completeStructured"],
    };

    const triageSvc = new TriageService(
      config,
      aiMock,
      convSvc,
      memSvc,
      codexSvc,
      approvalSvc,
      logger,
      new TriageQueueStore(database, config.TRIAGE_WINDOW_MS)
    );
    const notifications: TriageNotification[] = [];
    triageSvc.setNotifier(async (n) => {
      notifications.push(n);
    });

    const waSvc = new WhatsAppService(config, convSvc, triageSvc, logger);

    // Pre-create WhatsApp group & link to project
    const proj = codexSvc.registerProject({ slug: "billing-app", rootPath: os.tmpdir() });
    const waConv = convSvc.getOrCreateConversation({
      source: "whatsapp",
      externalId: "120363000111@g.us",
      chatType: "group",
      title: "Client Billing WhatsApp",
    });
    convSvc.linkConversationToProject({
      projectId: proj.id,
      conversationId: waConv.id,
      autoTriage: true,
    });

    // Status broadcasts are ignored
    expect(
      waSvc.ingestMessage(
        {
          key: { remoteJid: "status@broadcast", id: "st1" },
          message: { conversation: "status update" },
        } as WAMessage,
        true
      )
    ).toBe(false);

    // Real group message is ingested + triggers triage
    const inserted = waSvc.ingestMessage(
      {
        key: {
          remoteJid: "120363000111@g.us",
          participant: "393331234567@s.whatsapp.net",
          id: "wa_msg_1",
          fromMe: false,
        },
        pushName: "Giulia",
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: "The PDF export is returning a blank page today!" },
      } as WAMessage,
      true
    );
    expect(inserted).toBe(true);

    // Duplicate message ID is ignored
    expect(
      waSvc.ingestMessage(
        {
          key: { remoteJid: "120363000111@g.us", id: "wa_msg_1", fromMe: false },
          message: { conversation: "Duplicate" },
        } as WAMessage,
        true
      )
    ).toBe(false);

    await triageSvc.flushAll();
    expect(notifications).toHaveLength(1);
    expect(notifications[0].project.slug).toBe("billing-app");

    // Fuzzy search via read_whatsapp_chat tool
    const registry = new ToolRegistry(withOperations({
      conversationService: convSvc,
      memoryService: memSvc,
      emailService: emailSvc,
      codexService: codexSvc,
      approvalService: approvalSvc,
      whatsappService: waSvc,
    }));

    const ctx = {
      source: "brain" as const,
      createdPendingActions: [],
      spawnedCodexTasks: [],
    };
    const readRes = await registry.invoke(
      "read_whatsapp_chat",
      { chat_query: "billing" },
      ctx
    );
    expect(readRes.ok).toBe(true);
    if (readRes.ok) {
      const data = readRes.data as { found: boolean; messages: Array<{ content: string }> };
      expect(data.found).toBe(true);
      expect(data.messages[0].content).toContain("PDF export");
    }

    // Propose sending a WhatsApp reply -> queued, NOT sent until approved
    const sentReplies: Array<{ jid: string; text: string }> = [];
    approvalSvc.registerHandler("send_whatsapp_message", async (payload) => {
      sentReplies.push({ jid: String(payload.jid), text: String(payload.text) });
      return { sent: true };
    });

    const propRes = await registry.invoke(
      "propose_send_whatsapp_message",
      { jid: "120363000111@g.us", text: "On it Giulia, checking the PDF export now!" },
      ctx
    );
    expect(propRes.ok).toBe(true);
    expect(ctx.createdPendingActions).toHaveLength(1);
    expect(sentReplies).toHaveLength(0);

    await approvalSvc.approveAction(ctx.createdPendingActions[0].id);
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0].jid).toBe("120363000111@g.us");
  });

  it("handles malformed or string message timestamps and reschedules failed reconnects cleanly", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");
    const convSvc = new ConversationService(database);
    const waSvc = new WhatsAppService(config, convSvc, {} as TriageService, logger);

    expect(
      waSvc.ingestMessage(
        {
          key: { remoteJid: "393331234567@s.whatsapp.net", id: "wa_bad_ts", fromMe: false },
          messageTimestamp: Number.NaN,
          message: { conversation: "Fallback timestamp" },
        } as unknown as WAMessage,
        false
      )
    ).toBe(true);

    expect(
      waSvc.ingestMessage(
        {
          key: { remoteJid: "393331234567@s.whatsapp.net", id: "wa_str_ts", fromMe: false },
          messageTimestamp: "1766000000" as unknown as number,
          message: { conversation: "String timestamp" },
        } as unknown as WAMessage,
        false
      )
    ).toBe(true);

    const chat = convSvc.getConversationByExternalId("whatsapp", "393331234567@s.whatsapp.net")!;
    const msgs = convSvc.getMessages(chat.id);
    expect(msgs.map((m) => m.content)).toContain("Fallback timestamp");
    expect(msgs.find((m) => m.externalMsgId === "wa_str_ts")?.sentAt).toBe(new Date(1766000000 * 1000).toISOString());

    // Failed reconnect reschedules with backoff, and stop() cancels pending reconnect timers
    vi.useFakeTimers();
    try {
      const connectSpy = vi
        .spyOn(waSvc as unknown as { connectSocket(): Promise<void> }, "connectSocket")
        .mockRejectedValue(new Error("offline"));
      (waSvc as unknown as { scheduleReconnect(code?: number): void }).scheduleReconnect(408);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(connectSpy).toHaveBeenCalledTimes(1);
      // Backoff doubled to 10s
      await vi.advanceTimersByTimeAsync(9_999);
      expect(connectSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(connectSpy).toHaveBeenCalledTimes(2);
      await waSvc.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(connectSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs the rest of the history after a message it cannot store, and keeps the names it knows", () => {
    database = createDatabase(":memory:");
    const conversations = new ConversationService(database);
    const wa = new WhatsAppService(loadConfig({ TORO_DB_PATH: ":memory:" }), conversations, {} as TriageService, createLogger("silent"));
    const known = conversations.getOrCreateConversation({ source: "whatsapp", externalId: "393331234567@s.whatsapp.net", chatType: "dm", title: "Luca Rossi" });
    const message = (id: string, text: string) => ({ key: { remoteJid: known.externalId, id, fromMe: false },
      messageTimestamp: 1766000000, message: { conversation: text } }) as WAMessage;
    const broken = { ...message("bad", "x"), get message(): never { throw new Error("cannot decode"); } } as unknown as WAMessage;
    (wa as unknown as { ingestHistory(h: unknown): void }).ingestHistory({
      chats: [{ id: known.externalId }, { id: "393339999999@s.whatsapp.net" }, { id: "120363000111@g.us", name: "Calcetto" }],
      contacts: [],
      messages: [message("a", "prima"), broken, message("b", "dopo")],
    });
    expect(conversations.getMessages(known.id).map((m) => m.content).sort()).toEqual(["dopo", "prima"]);
    expect(conversations.getConversationById(known.id)?.title).toBe("Luca Rossi");
    expect(conversations.getConversationByExternalId("whatsapp", "393339999999@s.whatsapp.net")?.title).toContain("393339999999");
    expect(conversations.getConversationByExternalId("whatsapp", "120363000111@g.us")).toMatchObject({ title: "Calcetto", chatType: "group" });
  });

  it("marks a message of Toro that WhatsApp echoed before the send returned", async () => {
    database = createDatabase(":memory:");
    const conversations = new ConversationService(database);
    const wa = new WhatsAppService(loadConfig({ TORO_DB_PATH: ":memory:" }), conversations, {} as TriageService, createLogger("silent"));
    const jid = "393331234567@s.whatsapp.net";
    Object.assign(wa, { connected: true, sock: { sendMessage: async () => {
      wa.ingestMessage({ key: { remoteJid: jid, id: "sent1", fromMe: true }, messageTimestamp: 1766000000, message: { conversation: "arrivo" } } as WAMessage, true);
      return { key: { id: "sent1" } };
    } } });
    await wa.sendMessage({ jid, text: "arrivo" });
    const chat = conversations.getConversationByExternalId("whatsapp", jid)!;
    expect(conversations.getMessages(chat.id).map((m) => JSON.parse(m.metadataJson ?? "{}"))).toEqual([{ sentByToroApproved: true }]);
  });
});
