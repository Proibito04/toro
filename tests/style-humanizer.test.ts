import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { AttentionService } from "../src/services/attention.service.js";
import { RetentionService } from "../src/services/retention.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import {
  checkEntityPreservation,
  computeLinguisticMetrics,
  detectLanguage,
  stripEmailQuotesAndSignature,
} from "../src/services/style/metrics.js";
import { StyleStoreService } from "../src/services/style/style-store.service.js";
import { StyleAnalyzerService } from "../src/services/style/style-analyzer.service.js";
import { MessageHumanizerService } from "../src/services/style/message-humanizer.service.js";
import {
  ensureStyleImportFolders,
  exportStyleJsonl,
  importStyleFromDirectory,
  parseTelegramJsonExport,
  parseWhatsAppExport,
} from "../src/services/style/style-importers.js";
import { withOperations } from "./operations-fixture.js";

describe("Personal Style Learning & Outgoing Message Humanizer", () => {
  let database: ToroDatabase;
  let tmpDir: string | null = null;

  afterEach(() => {
    database?.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it("computes deterministic linguistic metrics, strips email quotes, and checks protected entities", () => {
    const metrics = computeLinguisticMetrics([
      "si dai ci sono alle 20 😂",
      "guarda arrivo tra 10 min",
      "perfetto allora facciamo domani",
      "ok top, ci sentiamo dopo 😂",
    ]);

    expect(metrics.sampleCount).toBe(4);
    expect(metrics.lowercaseStartRate).toBe(1);
    expect(metrics.trailingPeriodRate).toBe(0);
    expect(metrics.emojiMessageRate).toBe(0.5);
    expect(metrics.topEmojis).toContain("😂");
    expect(detectLanguage("si dai ci sentiamo domani per pranzo")).toBe("it");
    expect(detectLanguage("sounds good, let's check the deployment tomorrow")).toBe("en");

    const cleanedEmail = stripEmailQuotesAndSignature(
      [
        "Ciao Marco,",
        "ti mando il file aggiornato stasera.",
        "",
        "A presto",
        "-- ",
        "Edoardo Rossi",
        "",
        "Il giorno 18 dic 2026 alle 10:00 Marco ha scritto:",
        "> Mi mandi il file?",
      ].join("\n")
    );
    expect(cleanedEmail).toBe("Ciao Marco,\nti mando il file aggiornato stasera.\n\nA presto");

    // Entity preservation guardrail (including URL followed by trailing sentence period)
    expect(
      checkEntityPreservation(
        "Ci vediamo alle 18:30, link https://example.com/demo. @marco €50",
        "dai ci vediamo alle 18:30, ecco il link https://example.com/demo @marco per €50"
      ).ok
    ).toBe(true);

    const dropped = checkEntityPreservation(
      "Controlla https://example.com/pr/42 entro le 18:30",
      "dai controlla la PR stasera"
    );
    expect(dropped.ok).toBe(false);
    expect(dropped.missing).toContain("https://example.com/pr/42");
    expect(dropped.missing).toContain("18:30");
  });

  it("sees a number that became another number", () => {
    const ok = (original: string, rewritten: string) => checkEntityPreservation(original, rewritten).ok;
    expect(ok("Ci vediamo alle 15", "dai alle 15:30")).toBe(false);
    expect(ok("Ti devo 15 euro", "ti devo 150 euro")).toBe(false);
    expect(ok("Ti devo 15 euro", "ti devo 1,15 euro")).toBe(false);
    expect(ok("Ci vediamo alle 15:00", "dai alle 15:30")).toBe(false);
    expect(ok("Ci vediamo il 19/12", "ci vediamo il 19/12/2027")).toBe(false);
    expect(ok("Ci vediamo alle 15", "dai alle 15:00!")).toBe(true);
    expect(ok("Ci vediamo alle 15:00", "dai alle 15.")).toBe(true);
    expect(ok("Sono 20 euro, alle 18:30", "20€ alle 18:30, ok")).toBe(true);
  });

  it("exports every example and correction, not only the latest", () => {
    database = createDatabase(":memory:");
    const store = new StyleStoreService(database);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-export-"));
    try {
      const at = "2026-12-01T10:00:00.000Z";
      const insert = database.sqlite.prepare(`
        INSERT INTO style_examples (id, content_hash, platform, register, my_reply, language, origin, sent_at, created_at)
        VALUES (?, ?, 'whatsapp', 'casual_dm', 'ok dai', 'it', 'test', ?, ?)`);
      database.sqlite.transaction(() => {
        for (let i = 0; i < 2100; i++) insert.run(`ex_${i}`, `hash_${i}`, at, at);
      })();
      for (let i = 0; i < 510; i++) {
        store.recordCorrection({ platform: "whatsapp", register: "casual_dm", rawDraft: "Ciao", humanizedDraft: `Ciao ${i}`, finalText: `we ${i}` });
      }
      const file = path.join(dir, "style.jsonl");
      expect(exportStyleJsonl(store, file)).toEqual({ examples: 2100, corrections: 510 });
      expect(fs.readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2610);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses Android/iOS WhatsApp exports, Telegram JSON, and .eml/.mbox directories idempotently", async () => {
    database = createDatabase(":memory:");
    const conversationService = new ConversationService(database);
    const store = new StyleStoreService(database);

    const samConv = conversationService.getOrCreateConversation({
      source: "whatsapp",
      externalId: "39333111222@s.whatsapp.net",
      chatType: "dm",
      title: "Sam",
    });

    // Android Italian WhatsApp export with multi-bubble reply & skipped media
    const waAndroid = [
      "18/12/25, 14:20 - I messaggi e le chiamate sono crittografati end-to-end.",
      "18/12/25, 14:21 - Sam: Bro stasera calcetto?",
      "18/12/25, 14:22 - Edoardo: si dai ci sono",
      "18/12/25, 14:22 - Edoardo: porto io il pallone",
      "18/12/25, 14:23 - Edoardo: <Media omessi>",
      "[18/12/25, 15:00:05] Sam: A che ora?",
      "[18/12/25, 15:01:12] Edoardo: facciamo 21 al campetto solito",
    ].join("\n");

    const parsedWa = parseWhatsAppExport(waAndroid, {
      register: "casual_dm",
      chatTitle: "Sam",
      selfNames: ["Edoardo"],
    });
    expect(parsedWa.examples).toHaveLength(2);
    expect(parsedWa.examples[0].myReply).toBe("si dai ci sono\nporto io il pallone");
    expect(parsedWa.examples[0].contextText).toContain("calcetto");

    // US MM/DD/YY WhatsApp export (inferred per file so 12/3/26 is Dec 3, not Mar 12) + maxExamples cap
    const waMdy = [
      "11/19/25, 21:10 - Friend: Hey how is it going?",
      "11/19/25, 21:11 - Edoardo: all good, busy week with work",
      "12/3/26, 09:01 - Friend: Are we still on for today?",
      "12/3/26, 09:02 - Edoardo: yep still on, see you later",
    ].join("\n");
    const parsedMdy = parseWhatsAppExport(waMdy, {
      register: "casual_dm",
      chatTitle: "Friend",
      selfNames: ["Edoardo"],
      maxExamples: 1,
    });
    expect(parsedMdy.examples).toHaveLength(1);
    expect(parsedMdy.examples[0].myReply).toBe("yep still on, see you later");
    expect(parsedMdy.examples[0].sentAt.startsWith("2026-12-03")).toBe(true);

    // Telegram Desktop JSON export
    const tgJson = JSON.stringify({
      name: "Demo Lab",
      type: "private_supergroup",
      messages: [
        { type: "message", from: "Marco", date: "2026-12-18T11:00:00", text: "Funziona la build?" },
        {
          type: "message",
          from: "Edoardo",
          date: "2026-12-18T11:01:00",
          text: ["si tutto verde, ", { type: "code", text: "npm test" }, " passa senza errori"],
        },
      ],
    });
    const parsedTg = parseTelegramJsonExport(tgJson, {
      register: "work_group",
      fallbackTitle: "Demo Lab",
      selfNames: ["Edoardo"],
    });
    expect(parsedTg.examples).toHaveLength(1);
    expect(parsedTg.examples[0].myReply).toBe("si tutto verde, npm test passa senza errori");

    // Full directory import + deduplication
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-style-imports-"));
    ensureStyleImportFolders(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "whatsapp/casual_dm/Chat WhatsApp con Sam.txt"), waAndroid, "utf8");
    fs.writeFileSync(path.join(tmpDir, "telegram/work_group/ai_lab.json"), tgJson, "utf8");
    fs.writeFileSync(
      path.join(tmpDir, "emails/informal/reply1.eml"),
      [
        "From: Edoardo <edoardo@example.com>",
        "To: Marco <marco@example.com>",
        "Subject: Re: API Toro",
        "Date: Fri, 18 Dec 2026 09:30:00 +0100",
        "",
        "Ciao Marco, tutto ok lato mio, deployo nel pomeriggio.",
        "",
        "Il giorno 18 dic 2026 Marco ha scritto:",
        "> Come siamo messi?",
      ].join("\r\n"),
      "utf8"
    );

    const first = await importStyleFromDirectory(store, conversationService, {
      importsDir: tmpDir,
      selfNames: ["Edoardo"],
    });
    expect(first.filesProcessed).toBe(3);
    expect(first.inserted).toBe(4);
    const waFileReport = first.byFile.find((f) => f.platform === "whatsapp")!;
    expect(waFileReport.matchedConversationId).toBe(samConv.id);

    // Re-running import is idempotent (0 new, 4 skipped duplicates)
    const second = await importStyleFromDirectory(store, conversationService, {
      importsDir: tmpDir,
      selfNames: ["Edoardo"],
    });
    expect(second.inserted).toBe(0);
    expect(second.skippedDuplicates).toBe(4);
  });

  it("survives 90-day RetentionService message cleanup", () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", RETENTION_DAYS: "90" });
    const logger = createLogger("silent");
    const conversationService = new ConversationService(database);
    const store = new StyleStoreService(database);

    const conv = conversationService.getOrCreateConversation({
      source: "whatsapp",
      externalId: "39333000@s.whatsapp.net",
      chatType: "dm",
      title: "Vecchia Chat",
    });
    conversationService.appendMessage({
      conversationId: conv.id,
      role: "member",
      senderName: "Amico",
      content: "Come va?",
      sentAt: "2025-01-01T10:00:00.000Z",
    });
    conversationService.appendMessage({
      conversationId: conv.id,
      role: "user",
      senderName: "Me",
      content: "tutto bene dai, un po incasinato col lavoro",
      sentAt: "2025-01-01T10:01:00.000Z",
    });

    const harvested = store.harvestFromDatabase(conversationService);
    expect(harvested.chatInserted).toBe(1);

    const retention = new RetentionService(config, database, logger, () => Date.parse("2026-12-19T00:00:00.000Z"));
    const purged = retention.run();
    expect(purged.messages).toBe(2);

    // Durable style_examples survives even after raw messages are purged
    expect(store.getStats().totalExamples).toBe(1);
  });

  it("keeps the example hash consistent when a conversation changes register twice", () => {
    database = createDatabase(":memory:");
    const store = new StyleStoreService(database);
    const chat = new ConversationService(database).getOrCreateConversation({
      source: "whatsapp", externalId: "1@s.whatsapp.net", chatType: "dm", title: "Luca",
    });
    const reply = {
      platform: "whatsapp", register: "casual_dm", conversationId: chat.id, chatTitle: "Luca",
      myReply: "Ciao, ci vediamo al bar", contextText: "A dopo", origin: "db_harvest",
      sentAt: "2026-10-10T12:00:00.000Z",
    } as const;
    const initial = store.addExample(reply).example;
    const work = store.addExample({ ...reply, register: "work_dm", contextText: "" }).example;
    expect(work.contentHash).not.toBe(initial.contentHash);
    expect(store.addExample(reply)).toEqual({ inserted: false, example: initial });
    expect(store.listExamples()).toEqual([initial]);
  });

  it("harvests long replies behind many short ones, and each reply once", () => {
    database = createDatabase(":memory:");
    const conversations = new ConversationService(database);
    const store = new StyleStoreService(database);
    const T = Date.parse("2026-12-01T08:00:00.000Z");
    const chat = conversations.getOrCreateConversation({ source: "whatsapp", externalId: "1@s.whatsapp.net", chatType: "dm", title: "Luca" });
    const say = (role: "user" | "member", content: string, minutes: number) => conversations.appendMessage({
      conversationId: chat.id, role, senderName: role === "user" ? "Me" : "Luca", content, sentAt: new Date(T + minutes * 60_000).toISOString(),
    }).message;
    const question = say("member", "allora com'è andata?", 0);
    say("user", "bene dai, ti racconto tutto stasera", 1);
    for (let i = 0; i < 900; i++) say("user", "ok", 10 + i * 2);

    expect(store.harvestFromDatabase(conversations)).toMatchObject({ chatInserted: 1 });
    // Retention deleted the question, and the chat now belongs to a project
    database.sqlite.prepare("DELETE FROM messages WHERE id = ?").run(question.id);
    vi.spyOn(store, "classifyChatRegister").mockReturnValue("work_dm");
    expect(store.harvestFromDatabase(conversations)).toMatchObject({ chatInserted: 0, chatSkipped: 1 });
    expect(store.listExamples()).toEqual([
      expect.objectContaining({ myReply: "bene dai, ti racconto tutto stasera", register: "work_dm", contextText: "Luca: allora com'è andata?" }),
    ]);
  });

  it("humanizes propose_send_*, AttentionService.draftReply, enforces entity guardrails, learns from edits, and exposes MCP style tools", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", STYLE_HUMANIZER_ENABLED: "true" });
    const logger = createLogger("silent");

    const promptsSeen: Array<{ schemaName: string; userPrompt: string }> = [];
    let forceBadEntityRewrite = false;

    const mockAi: AiProvider = {
      name: "mock-codex",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: async <T>(p: StructuredCompletionParams): Promise<T> => {
        promptsSeen.push({ schemaName: p.schemaName, userPrompt: p.userPrompt });
        if (p.schemaName === "style_profile_distill") {
          return { profile_text: "- Lowercase casual Italian, drop trailing periods, concise and direct." } as T;
        }
        if (p.schemaName === "style_edit_preference") {
          return { preference: "Keep WhatsApp replies under 10 words and drop exclamation marks." } as T;
        }
        if (p.schemaName === "attention_reply_draft") {
          return { reply: "Certamente! Ti confermo che alle 19:30 ci sono. Fammi sapere se hai bisogno di altro!" } as T;
        }
        if (p.schemaName === "humanize_outgoing_message") {
          if (forceBadEntityRewrite) {
            return { text: "dai ci vediamo dopo", changed: true } as T;
          }
          if (p.userPrompt.includes("19:30")) {
            return { text: "si dai ci sono alle 19:30", changed: true } as T;
          }
          return { text: "si perfetto ci sentiamo alle 15:00", changed: true } as T;
        }
        throw new Error(`Unexpected schemaName: ${p.schemaName}`);
      },
    };

    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    emailService.addAccount({
      slug: "personal",
      emailAddress: "edoardo@example.com",
      imapHost: "imap.example.com",
      smtpHost: "smtp.example.com",
      username: "edoardo@example.com",
      password: "secret",
    });
    const codexService = new CodexService(database, conversationService, config, logger);
    const store = new StyleStoreService(database);
    const analyzer = new StyleAnalyzerService(store, mockAi, logger);
    const humanizer = new MessageHumanizerService(
      config,
      store,
      analyzer,
      conversationService,
      mockAi,
      logger,
      emailService
    );

    const wa = conversationService.getOrCreateConversation({
      source: "whatsapp",
      externalId: "39333111222@s.whatsapp.net",
      chatType: "dm",
      title: "Sam",
    });
    // Seed authentic examples & analyze profile
    store.addExamples([
      {
        platform: "whatsapp",
        register: "casual_dm",
        conversationId: wa.id,
        chatTitle: "Sam",
        contextText: "Sam: Ci sei stasera?",
        myReply: "si dai arrivo verso le 20",
        origin: "whatsapp_export",
        sentAt: "2026-12-17T18:00:00.000Z",
      },
      {
        platform: "whatsapp",
        register: "casual_dm",
        conversationId: wa.id,
        chatTitle: "Sam",
        contextText: "Sam: Prenoto io?",
        myReply: "vai prenota pure, ci penso io al vino",
        origin: "whatsapp_export",
        sentAt: "2026-12-17T19:00:00.000Z",
      },
      {
        platform: "whatsapp",
        register: "casual_dm",
        conversationId: wa.id,
        chatTitle: "Sam",
        contextText: "Sam: Tutto ok?",
        myReply: "si tutto bene dai, tu?",
        origin: "whatsapp_export",
        sentAt: "2026-12-17T20:00:00.000Z",
      },
    ]);

    await analyzer.analyzeAll({ includeConversations: false });
    expect(store.getProfile("global", "default")?.profileText).toContain("Lowercase casual Italian");

    // Record an edit correction & run CIPHER preference extraction
    const corr = humanizer.recordEdit({
      platform: "whatsapp",
      register: "casual_dm",
      conversationId: wa.id,
      chatTitle: "Sam",
      rawDraft: "Certamente! A presto!",
      humanizedDraft: "si dai a presto!",
      finalText: "a dopo",
      inferAsync: false,
    });
    const pref = await analyzer.inferCorrectionPreference(corr.id);
    expect(pref).toContain("under 10 words");

    // Wire into ToolRegistry & MCP
    const toolRegistry = new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      messageHumanizer: humanizer,
    }));

    // 1. propose_send_whatsapp_message runs humanizer before creating PendingAction
    const propCtx = { source: "brain" as const, createdPendingActions: [] as never[], spawnedCodexTasks: [] };
    const propRes = await toolRegistry.invoke(
      "propose_send_whatsapp_message",
      {
        jid: wa.externalId,
        text: "Certamente! Ci sentiamo alle 15:00. Fammi sapere se hai bisogno di altro!",
      },
      propCtx
    );
    expect(propRes.ok).toBe(true);
    const pending = approvalService.listPendingActions(5)[0];
    const payload = JSON.parse(pending.payloadJson) as { text: string; originalText: string; humanized: boolean };
    expect(payload.text).toBe("si perfetto ci sentiamo alle 15:00");
    expect(payload.originalText).toContain("Certamente!");
    expect(payload.humanized).toBe(true);
    expect(pending.previewText).toContain("si perfetto ci sentiamo alle 15:00");

    // Verify humanizer prompt included Voice Spec, few-shot examples, and CIPHER edit rule
    const lastHumanizePrompt = [...promptsSeen].reverse().find((p) => p.schemaName === "humanize_outgoing_message")!;
    expect(lastHumanizePrompt.userPrompt).toContain("VOICE SPEC");
    expect(lastHumanizePrompt.userPrompt).toContain("vai prenota pure");
    expect(lastHumanizePrompt.userPrompt).toContain("under 10 words");

    // 2. Entity guardrail blocks dropping critical details and fails open to original draft
    forceBadEntityRewrite = true;
    const guarded = await humanizer.humanize({
      text: "Ci vediamo alle 18:45, guarda https://example.com/map",
      platform: "whatsapp",
      conversationId: wa.id,
    });
    expect(guarded.changed).toBe(false);
    expect(guarded.text).toBe("Ci vediamo alle 18:45, guarda https://example.com/map");
    expect(guarded.warning).toContain("18:45");
    forceBadEntityRewrite = false;

    // 3. humanize: false opt-out sends draft untouched
    const optOut = await toolRegistry.invoke(
      "propose_send_whatsapp_message",
      { jid: wa.externalId, text: "Testo esatto senza modifiche.", humanize: false },
      { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] }
    );
    expect(optOut.ok).toBe(true);
    const optOutData = (optOut as { ok: true; data: { preview: string } }).data;
    expect(optOutData.preview).toContain("Testo esatto senza modifiche.");

    // 4. AttentionService.draftReply uses the humanizer too
    const attention = new AttentionService(config, database, conversationService, mockAi, logger);
    attention.setMessageHumanizer(humanizer);
    const incoming = conversationService.appendMessage({
      conversationId: wa.id,
      role: "member",
      senderName: "Sam",
      content: "Ci sei alle 19:30?",
      sentAt: "2026-12-18T17:00:00.000Z",
    }).message;
    const itemId = attention.trackNotified({
      conversation: wa,
      message: incoming,
      summary: "Chiede se ci sei alle 19:30",
      reason: "vip",
      priority: "urgent",
    });
    const drafted = await attention.draftReply(itemId);
    expect(drafted?.reply).toBe("si dai ci sono alle 19:30");

    // 5. MCP style tools & toro://style/profile resource
    const mcpServer = createToroMcpServer({
      toolRegistry,
      conversationService,
      memoryService,
      emailService,
      codexService,
      messageHumanizer: humanizer,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const client = new Client({ name: "style-mcp-test", version: "1.0.0" });
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("humanize_message");
    expect(names).toContain("get_style_profile");
    expect(names).toContain("update_style_profile");
    expect(names).toContain("refresh_style_profile");

    // Manual style override is respected by update_style_profile
    await client.callTool({
      name: "update_style_profile",
      arguments: {
        scope_type: "register",
        scope_id: "casual_dm",
        profile_text: "Always ultra brief, never use exclamation marks.",
      },
    });
    const manualRes = await analyzer.analyzeScope({ scopeType: "register", scopeId: "casual_dm" });
    expect(manualRes.skippedManualOverride).toBe(true);
    expect(manualRes.profile?.profileText).toBe("Always ultra brief, never use exclamation marks.");

    const profileRes = await client.readResource({ uri: "toro://style/profile" });
    const profileText = (profileRes.contents[0] as { text: string }).text;
    expect(profileText).toContain("Edoardo's Personal Writing Style Profiles");
    expect(profileText).toContain("Always ultra brief");

    await client.close();
    await mcpServer.close();
  });

  it("prioritizes matching-language examples in bilingual registers and instructs clean English without copying grammar errors", async () => {
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", STYLE_HUMANIZER_ENABLED: "true" });
    const logger = createLogger("silent");
    const conversationService = new ConversationService(database);
    const store = new StyleStoreService(database);

    store.addExamples([
      {
        platform: "whatsapp",
        register: "work_dm",
        chatTitle: "Italian Colleague",
        myReply: "ciao, guardo subito il branch e ti aggiorno tra poco",
        origin: "whatsapp_export",
        sentAt: "2026-12-18T10:00:00.000Z",
      },
      {
        platform: "whatsapp",
        register: "work_dm",
        chatTitle: "English Client",
        myReply: "hey, looks good to me, I will check the deploy tomorrow morning",
        origin: "whatsapp_export",
        sentAt: "2026-12-17T10:00:00.000Z",
      },
    ]);

    const enPicked = store.selectFewShotExamples({
      platform: "whatsapp",
      register: "work_dm",
      language: "en",
      limit: 1,
    });
    expect(enPicked).toHaveLength(1);
    expect(enPicked[0].language).toBe("en");

    const itPicked = store.selectFewShotExamples({
      platform: "whatsapp",
      register: "work_dm",
      language: "it",
      limit: 1,
    });
    expect(itPicked).toHaveLength(1);
    expect(itPicked[0].language).toBe("it");

    let capturedSystem = "";
    let capturedUser = "";
    const mockAi: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: async <T>(p: StructuredCompletionParams): Promise<T> => {
        capturedSystem = p.systemPrompt;
        capturedUser = p.userPrompt;
        return { text: "hey, sounds good, I'll take a look tomorrow", changed: true } as T;
      },
    };
    const analyzer = new StyleAnalyzerService(store, mockAi, logger);
    const humanizer = new MessageHumanizerService(config, store, analyzer, conversationService, mockAi, logger);

    const out = await humanizer.humanize({
      text: "Certainly! I would be delighted to review this tomorrow. Please let me know if you need anything else!",
      platform: "whatsapp",
      register: "work_dm",
    });
    expect(out.text).toBe("hey, sounds good, I'll take a look tomorrow");
    expect(capturedSystem).toContain("NEVER imitate typos, spelling mistakes, broken grammar");
    expect(capturedUser).toContain("Draft language: en");
    expect(capturedUser).toContain("English note:");
    expect(capturedUser).toContain("check the deploy tomorrow morning");
  });

  function analyzerWith(completeStructured: AiProvider["completeStructured"], platform: "whatsapp" | "email" = "whatsapp") {
    database = createDatabase(":memory:");
    const store = new StyleStoreService(database);
    store.addExamples(["ci vediamo alle otto in piazza", "arrivo tra poco, sono in tram", "va bene, ti scrivo domani mattina"].map((myReply) => ({
      platform, register: platform === "email" ? "email_informal" as const : "casual_dm" as const, chatTitle: "Vale", myReply,
      origin: platform === "email" ? "email_export" as const : "whatsapp_export" as const, sentAt: "2026-12-18T10:00:00.000Z",
    })));
    const provider: AiProvider = { name: "mock", healthCheck: async () => ({ ok: true, details: "" }), completeStructured };
    return { store, analyzer: new StyleAnalyzerService(store, provider, createLogger("silent")) };
  }

  it.each([false, true])("keeps a profile Edoardo wrote while the analysis was running (force: %s)", async (force) => {
    const scope = { scopeType: "global" as const, scopeId: "default" };
    let edit = () => { store.upsertProfile({ ...scope, profileText: "Written by hand.", manualOverride: true }); };
    const { store, analyzer } = analyzerWith((async () => {
      edit();
      return { profile_text: "Generated." };
    }) as unknown as AiProvider["completeStructured"]);
    const res = await analyzer.analyzeScope({ ...scope, force });
    expect(res).toMatchObject({ skippedManualOverride: true, profile: { profileText: "Written by hand.", manualOverride: true, sampleCount: 3 } });
    // Asked to replace it afterwards, it still does
    edit = () => undefined;
    expect((await analyzer.analyzeScope({ ...scope, force: true })).profile).toMatchObject({ profileText: "Generated.", manualOverride: false });
  });

  it("learns from emails without giving the model any tool", async () => {
    const untrusted: Array<boolean | undefined> = [];
    const answer = (async (params: { untrusted?: boolean }) => {
      untrusted.push(params.untrusted);
      return { profile_text: "x", preference: "x", neutral_draft: "x" };
    }) as unknown as AiProvider["completeStructured"];
    for (const platform of ["whatsapp", "email"] as const) {
      const { store, analyzer } = analyzerWith(answer, platform);
      const register = platform === "email" ? "email_informal" as const : "casual_dm" as const;
      await analyzer.analyzeScope({ scopeType: "register", scopeId: register });
      const row = store.recordCorrection({ platform, register, rawDraft: "a", humanizedDraft: "a", finalText: "b" });
      await analyzer.inferCorrectionPreference(row.id);
      await analyzer.evaluateHoldout(async ({ text }) => ({ text }), { register, count: 1 });
      if (platform === "whatsapp") database.close();
    }
    expect(untrusted).toEqual([false, false, false, true, true, true]);
  });

  it("survives a failed background harvest, and does not start one after it was stopped", async () => {
    vi.useFakeTimers();
    try {
      const { store, analyzer } = analyzerWith(vi.fn() as unknown as AiProvider["completeStructured"]);
      const config = loadConfig({ TORO_DB_PATH: ":memory:", STYLE_AUTO_HARVEST_ENABLED: "true" });
      const logger = createLogger("silent");
      const warn = vi.spyOn(logger, "warn");
      const harvest = vi.spyOn(store, "harvestFromDatabase").mockImplementation(() => { throw new Error("database is locked"); });
      const humanizer = new MessageHumanizerService(
        config, store, analyzer, new ConversationService(database), {} as AiProvider, logger
      );
      humanizer.start();
      humanizer.stop();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(harvest).not.toHaveBeenCalled();

      humanizer.start();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(harvest).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      humanizer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("imports the good files next to an unreadable one, and tolerates a broken date", async () => {
    database = createDatabase(":memory:");
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-style-import-"));
    const chat = (date: string) => JSON.stringify({ name: "Vale", messages: [{ type: "message", from: "Edoardo", date, text: "ci sentiamo domani mattina" }] });
    fs.writeFileSync(path.join(tmpDir, "a-cut.json"), '{"messages": [');
    fs.writeFileSync(path.join(tmpDir, "b-date.json"), chat("not a date"));
    fs.writeFileSync(path.join(tmpDir, "c.txt"), "18/12/26, 10:00 - Edoardo: arrivo subito, dammi un minuto");
    const report = await importStyleFromDirectory(new StyleStoreService(database), new ConversationService(database), {
      importsDir: tmpDir, selfNames: ["Edoardo"],
    });
    expect(report).toMatchObject({ filesProcessed: 2, inserted: 2 });
    expect(report.filesSkipped).toEqual([expect.stringMatching(/^a-cut\.json \(could not be read: /)]);
  });
});
