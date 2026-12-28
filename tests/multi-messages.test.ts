import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService, type EmailTransportAdapter } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import { withOperations } from "./operations-fixture.js";

describe("Multi-message reading MCP tools & batch email sync", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("supports read_messages (filters, cursor pagination, grouping, exclusions), get_message_context, and read_reply_pairs over MCP", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");

    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);

    const wa = conversationService.getOrCreateConversation({
      source: "whatsapp",
      externalId: "39333111222@s.whatsapp.net",
      chatType: "dm",
      title: "Sam",
    });
    const tg = conversationService.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100999",
      chatType: "group",
      title: "Demo Lab",
    });
    const ignored = conversationService.getOrCreateConversation({
      source: "whatsapp",
      externalId: "1203630000@g.us",
      chatType: "group",
      title: "Spam Group",
    });

    // Seed chronological messages in WhatsApp DM with multi-bubble reply
    conversationService.appendMessage({
      conversationId: wa.id,
      role: "member",
      senderName: "Sam",
      content: "Ci vediamo stasera alle 20 per la pizza?",
      sentAt: "2026-12-18T10:00:00.000Z",
    });
    const waReply1 = conversationService.appendMessage({
      conversationId: wa.id,
      role: "user",
      senderName: "Me",
      content: "si dai perfetto",
      sentAt: "2026-12-18T10:01:00.000Z",
    }).message;
    conversationService.appendMessage({
      conversationId: wa.id,
      role: "user",
      senderName: "Me",
      content: "arrivo alle 20:10 circa",
      sentAt: "2026-12-18T10:01:30.000Z",
    });
    // Toro-sent message (should be excluded when exclude_toro_sent=true and in read_reply_pairs)
    conversationService.appendMessage({
      conversationId: wa.id,
      role: "user",
      senderName: "Me",
      content: "Certamente! Sarò lieto di confermare la mia presenza.",
      metadata: { sentByToroApproved: true },
      sentAt: "2026-12-18T10:05:00.000Z",
    });
    // Media placeholder (skipped in reply pairs)
    conversationService.appendMessage({
      conversationId: wa.id,
      role: "user",
      senderName: "Me",
      content: "[photo]",
      sentAt: "2026-12-18T10:06:00.000Z",
    });

    // Seed Telegram group messages
    const tgAsk = conversationService.appendMessage({
      conversationId: tg.id,
      role: "member",
      senderName: "Marco",
      content: "Hai provato il deploy del backend nuovo?",
      sentAt: "2026-12-18T11:00:00.000Z",
    }).message;
    conversationService.appendMessage({
      conversationId: tg.id,
      role: "user",
      senderName: "Me",
      content: "si l'ho appena pushato su staging, dagli un occhio",
      sentAt: "2026-12-18T11:02:00.000Z",
    });
    conversationService.appendMessage({
      conversationId: tg.id,
      role: "member",
      senderName: "Marco",
      content: "Top, controllo subito!",
      sentAt: "2026-12-18T11:03:00.000Z",
    });

    // Blacklisted chat should never leak
    conversationService.appendMessage({
      conversationId: ignored.id,
      role: "member",
      senderName: "Bot",
      content: "Blacklisted message",
      sentAt: "2026-12-18T12:00:00.000Z",
    });
    conversationService.excludeChat(ignored.id);

    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
    }));
    const mcpServer = createToroMcpServer({
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: "multi-msg-test", version: "1.0.0" });
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("read_messages");
    expect(names).toContain("get_message_context");
    expect(names).toContain("read_reply_pairs");
    expect(names).toContain("read_emails_batch");

    const callJson = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      const res = await client.callTool({ name, arguments: args });
      expect(res.isError).not.toBe(true);
      return JSON.parse((res.content as Array<{ text: string }>)[0].text) as T;
    };

    // 1. read_messages with role=user & exclude_toro_sent=true
    const userOnly = await callJson<{ messages: Array<{ content: string }>; totalReturned: number }>(
      "read_messages",
      { role: "user", exclude_toro_sent: true }
    );
    expect(userOnly.messages.map((m) => m.content)).not.toContain(
      "Certamente! Sarò lieto di confermare la mia presenza."
    );
    expect(userOnly.messages.some((m) => m.content.includes("pushato su staging"))).toBe(true);
    expect(userOnly.messages.some((m) => m.content.includes("Blacklisted"))).toBe(false);

    // 2. read_messages grouped by chat across fuzzy chat_queries
    const grouped = await callJson<{
      chats: Array<{ title: string; messages: Array<{ content: string }> }>;
      totalReturned: number;
    }>("read_messages", {
      chat_queries: ["Sam", "Demo Lab"],
      group_by_chat: true,
    });
    expect(grouped.chats.map((c) => c.title).sort()).toEqual(["Demo Lab", "Sam"]);

    // 3. Cursor pagination
    const page1 = await callJson<{
      messages: Array<{ messageId: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    }>("read_messages", { limit: 3 });
    expect(page1.messages).toHaveLength(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await callJson<{ messages: Array<{ messageId: string }> }>("read_messages", {
      limit: 3,
      cursor: page1.nextCursor!,
    });
    expect(page2.messages.length).toBeGreaterThan(0);
    const ids1 = new Set(page1.messages.map((m) => m.messageId));
    expect(page2.messages.every((m) => !ids1.has(m.messageId))).toBe(true);

    // 4. get_message_context returns surrounding before/after windows for multiple IDs
    const ctxRes = await callJson<{
      count: number;
      windows: Array<{ messageId: string; before: Array<{ content: string }>; after: Array<{ content: string }> }>;
    }>("get_message_context", {
      message_ids: [tgAsk.id, waReply1.id],
      before: 2,
      after: 2,
    });
    expect(ctxRes.count).toBe(2);
    const tgWindow = ctxRes.windows.find((w) => w.messageId === tgAsk.id)!;
    expect(tgWindow.after).toHaveLength(2);
    expect(tgWindow.after[0].content).toContain("staging");

    // 5. read_reply_pairs coalesces consecutive bubbles and filters Toro-sent & media placeholders
    const pairsRes = await callJson<{
      pairs: Array<{ chatTitle: string; contextText: string; myReply: string }>;
    }>("read_reply_pairs", { min_chars: 10 });
    expect(pairsRes.pairs).toHaveLength(2);
    const samPair = pairsRes.pairs.find((p) => p.chatTitle === "Sam")!;
    expect(samPair.myReply).toBe("si dai perfetto\narrivo alle 20:10 circa");
    expect(samPair.contextText).toContain("pizza");
    const labPair = pairsRes.pairs.find((p) => p.chatTitle === "Demo Lab")!;
    expect(labPair.myReply).toContain("pushato su staging");

    await client.close();
    await mcpServer.close();
  });

  it("supports read_emails_batch, mailbox filter on list_emails, and auto-detects \\Sent mailbox", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const logger = createLogger("silent");

    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);

    const fakeTransport: EmailTransportAdapter = {
      listMailboxes: async () => [
        { path: "INBOX" },
        { path: "[Gmail]/Posta inviata", specialUse: "\\Sent" },
      ],
      fetchMessages: async (_acct, opts) => {
        if (opts.mailbox === "[Gmail]/Posta inviata") {
          return [
            {
              uid: 10,
              fromAddr: "edoardo@example.com",
              toAddrs: "marco@example.com",
              subject: "Re: Preventivo",
              textBody: "Ciao Marco, ti mando tutto entro domani mattina.\n\nA presto,\nEdoardo",
              sentAt: "2026-12-18T09:00:00.000Z",
              isRead: true,
              isFlagged: false,
            },
            {
              uid: 11,
              fromAddr: "edoardo@example.com",
              toAddrs: "info@studio.it",
              subject: "Documenti",
              textBody: "Gentile Studio, allego i documenti richiesti.\n\nCordiali saluti,\nEdoardo",
              sentAt: "2026-12-18T10:00:00.000Z",
              isRead: true,
              isFlagged: false,
            },
          ];
        }
        return [];
      },
      sendMessage: async () => ({ messageId: "m1", accepted: [] }),
      testConnection: async () => ({ imapOk: true, smtpOk: true, details: "ok" }),
    };

    const emailService = new EmailService(database, approvalService, logger, fakeTransport);
    emailService.addAccount({
      slug: "personal",
      emailAddress: "edoardo@example.com",
      imapHost: "imap.example.com",
      smtpHost: "smtp.example.com",
      username: "edoardo@example.com",
      password: "secret",
    });

    const synced = await emailService.syncSentEmails({ limit: 20 });
    expect(synced).toHaveLength(1);
    expect(synced[0].mailbox).toBe("[Gmail]/Posta inviata");
    expect(synced[0].syncedCount).toBe(2);

    const listed = emailService.listEmails({ mailbox: "[Gmail]/Posta inviata" });
    expect(listed).toHaveLength(2);

    const codexService = new CodexService(database, conversationService, config, logger);
    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
    }));

    const batchOutcome = await toolRegistry.invoke(
      "read_emails_batch",
      { email_ids: listed.map((e) => e.id), max_body_chars: 120 },
      { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] }
    );
    expect(batchOutcome.ok).toBe(true);
    const batch = (batchOutcome as { ok: true; data: { count: number; emails: Array<{ textBody: string }> } }).data;
    expect(batch.count).toBe(2);
    expect(batch.emails[0].textBody.length).toBeGreaterThan(10);
  });
});
