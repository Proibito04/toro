import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import {
  LinkService,
  normalizeForMatch,
  parseQuery,
  scoreText,
} from "../src/services/link.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { TelegramUserService } from "../src/services/telegram-user.service.js";
import type { TriageService } from "../src/services/triage.service.js";
import { WhatsAppService } from "../src/services/whatsapp.service.js";
import { pickChat } from "../src/tools/chat-match.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import { withOperations } from "./operations-fixture.js";

const logger = createLogger("silent");
const config = loadConfig({ TORO_DB_PATH: ":memory:" });

function makeCtx(): ToolExecutionContext {
  return { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] };
}

function createFixture() {
  const db = createDatabase(":memory:");
  const conversationService = new ConversationService(db);
  const memoryService = new MemoryService(db);
  const approvalService = new ApprovalService(db);
  const emailService = new EmailService(db, approvalService, logger);
  const codexService = new CodexService(db, conversationService, config, logger);
  const linkService = new LinkService(db, conversationService, codexService);
  const telegram = new TelegramUserService(
    config,
    db,
    conversationService,
    {} as TriageService,
    logger
  );
  const whatsapp = new WhatsAppService(
    config,
    conversationService,
    {} as TriageService,
    logger
  );

  const insert = db.sqlite.prepare(
    `INSERT INTO conversations (id, source, external_id, chat_type, title, username, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let seq = 0;
  const seedChat = (
    source: "telegram_user" | "whatsapp" | "email",
    externalId: string,
    title: string,
    opts?: { username?: string | null; chatType?: string }
  ) => {
    const id = `conv_seed_${seq++}`;
    const ts = new Date(Date.UTC(2024, 0, 1, 0, 0, seq)).toISOString();
    insert.run(id, source, externalId, opts?.chatType ?? "group", title, opts?.username ?? null, ts, ts);
    return id;
  };

  const makeRegistry = (opts: { withLink?: boolean; withLiveServices?: boolean } = {}) =>
    new ToolRegistry(withOperations({
      conversationService,
      memoryService,
      emailService,
      codexService,
      approvalService,
      ...(opts.withLink ? { linkService } : {}),
      ...(opts.withLiveServices ? { telegramUserService: telegram, whatsappService: whatsapp } : {}),
    }));

  return {
    db,
    conversationService,
    memoryService,
    approvalService,
    emailService,
    codexService,
    linkService,
    telegram,
    whatsapp,
    seedChat,
    makeRegistry,
  };
}

describe("Chat matching primitives (current baseline)", () => {
  it("normalizes diacritics, casing, punctuation and keeps @ . + -", () => {
    expect(normalizeForMatch("  Zürich   Alpha!  ")).toBe("zurich alpha");
    expect(normalizeForMatch("Caffè e tè")).toBe("caffe e te");
    expect(normalizeForMatch("user_name@example.com +39-123")).toBe("user name@example.com +39-123");
    expect(normalizeForMatch("東京 開発")).toBe("東京 開発");
    expect(normalizeForMatch("   \t\n  ")).toBe("");
    expect(normalizeForMatch("___")).toBe("");
  });

  it("parses stopwords, platform hints (last wins), and prototype property names safely", () => {
    expect(parseQuery("il gruppo famiglia su whatsapp")).toEqual({ text: "famiglia", platform: "whatsapp" });
    expect(parseQuery("chat di Alpha su telegram poi wa")).toEqual({ text: "alpha poi", platform: "whatsapp" });
    expect(parseQuery("tg work")).toEqual({ text: "work", platform: "telegram" });
    expect(parseQuery("whats app")).toEqual({ text: "app", platform: "whatsapp" });
    expect(parseQuery("il gruppo chat")).toEqual({ text: "", platform: null });
    expect(parseQuery("constructor")).toEqual({ text: "constructor", platform: null });
    expect(parseQuery("__proto__")).toEqual({ text: "proto", platform: null });
    expect(parseQuery("toString valueOf")).toEqual({ text: "tostring valueof", platform: null });
  });

  it("scores exact, compact, prefix, whole-word, substring, and token overlap tiers", () => {
    // 100: exact normalized match (even for 1-char queries)
    expect(scoreText("a", "A")).toBe(100);
    expect(scoreText("caffè e tè", "Caffe e te")).toBe(100);
    // 95: compact exact match
    expect(scoreText("alfa123", "alfa_123")).toBe(95);
    expect(scoreText("alfa-123", "alfa_123")).toBe(95);
    expect(scoreText("cafe", "C A F E")).toBe(95);
    // 0: 1-char non-exact query never prefix/substring matches
    expect(scoreText("a", "Alpha")).toBe(0);
    expect(scoreText("c", "C A F E")).toBe(0);
    // 80: startsWith or compact startsWith (qc.length >= 2)
    expect(scoreText("work", "workshop")).toBe(80);
    expect(scoreText("al", "Alpha")).toBe(80);
    expect(scoreText("ca", "C A F E")).toBe(80);
    // 75: whole-word inside haystack
    expect(scoreText("alpha", "Zürich Alpha")).toBe(75);
    expect(scoreText("beta", "Alpha Beta Gamma")).toBe(75);
    // 60: substring or compact substring (qc.length >= 3)
    expect(scoreText("shop", "workshop")).toBe(60);
    expect(scoreText("afe", "C A F E")).toBe(60);
    // 2-char compact non-prefix skips 60 (needs qc.length >= 3) and falls through to token overlap on hc (45)
    expect(scoreText("fe", "C A F E")).toBe(45);
    // Token overlap: Math.round((hits / tokens) * 45), tokens >= 2 chars, duplicates preserved
    expect(scoreText("alpha missing", "Zürich Alpha")).toBe(23); // round(1/2 * 45)
    expect(scoreText("alfa xx alfa", "alfa_123")).toBe(30); // round(2/3 * 45)
    expect(scoreText("x x x alpha", "Zürich Alpha")).toBe(45); // single >=2 token 'alpha' hits 1/1 -> 45
    expect(scoreText("a c", "C A F E")).toBe(0); // all tokens < 2 chars
    // Empty inputs
    expect(scoreText("", "Alpha")).toBe(0);
    expect(scoreText("   ", "Alpha")).toBe(0);
    expect(scoreText("Alpha", "")).toBe(0);
  });

  it("pickChat applies exact (>=95) priority and sure (>=60) threshold", () => {
    expect(pickChat([])).toBeNull();
    // Single exact winner overrides lower runner-up even when sure=true
    expect(pickChat([{ id: "a", score: 95 }, { id: "b", score: 94 }], true)).toEqual({ id: "a", score: 95 });
    // Multiple exact candidates require choice
    expect(pickChat([{ id: "a", score: 100 }, { id: "b", score: 95 }], false)).toBeNull();
    // Single non-exact candidate: sure=false accepts <60, sure=true requires >=60
    expect(pickChat([{ id: "a", score: 59 }], false)).toEqual({ id: "a", score: 59 });
    expect(pickChat([{ id: "a", score: 59 }], true)).toBeNull();
    expect(pickChat([{ id: "a", score: 60 }], true)).toEqual({ id: "a", score: 60 });
    // Multiple non-exact candidates require choice regardless of score gap
    expect(pickChat([{ id: "a", score: 80 }, { id: "b", score: 20 }], false)).toBeNull();
  });
});

describe("TelegramUserService vs WhatsAppService vs offline read_*_chat fallbacks", () => {
  let db: ToroDatabase;
  afterEach(() => db?.close());

  it("preserves pool limits (80 for TelegramUserService, 100 for WhatsAppService and offline tools) and otherMatches caps (5 vs 4)", async () => {
    const f = createFixture();
    db = f.db;

    // Seed oldest -> newest (listConversations returns updatedAt DESC)
    for (const source of ["telegram_user", "whatsapp"] as const) {
      f.seedChat(source, `${source}_101`, "Past Limit Zeta");
      for (let i = 0; i < 19; i++) f.seedChat(source, `${source}_hi_${i}`, `Filler High ${i}`);
      f.seedChat(source, `${source}_81`, "Between Eighty And Hundred");
      for (let i = 0; i < 74; i++) f.seedChat(source, `${source}_lo_${i}`, `Filler Low ${i}`);
      for (let i = 0; i < 6; i++) f.seedChat(source, `${source}_dup_${i}`, `Shared Group ${i}`);
    }

    const tgListSpy = vi.spyOn(f.telegram, "listDialogs");
    const waListSpy = vi.spyOn(f.whatsapp, "listChats");

    // TelegramUserService pulls 80 -> misses chat #81 ("Between Eighty And Hundred")
    expect(await f.telegram.findChatsByQuery("Between Eighty And Hundred")).toEqual([]);
    expect(tgListSpy).toHaveBeenCalledWith(80);

    // Offline read_telegram_chat pulls 100 -> finds chat #81, misses chat #101
    const offlineReg = f.makeRegistry();
    const offline81 = await offlineReg.invoke("read_telegram_chat", { chat_query: "Between Eighty And Hundred" }, makeCtx());
    expect(offline81).toMatchObject({ ok: true, data: { found: true, chat: { externalId: "telegram_user_81" } } });
    const offline101 = await offlineReg.invoke("read_telegram_chat", { chat_query: "Past Limit Zeta" }, makeCtx());
    expect(offline101).toMatchObject({ ok: true, data: { found: false } });

    // WhatsAppService pulls 100 -> finds chat #81, misses chat #101
    expect(f.whatsapp.findChatsByQuery("Between Eighty And Hundred").map((c) => c.externalId)).toEqual(["whatsapp_81"]);
    expect(waListSpy).toHaveBeenCalledWith(100);
    expect(f.whatsapp.findChatsByQuery("Past Limit Zeta")).toEqual([]);

    // LinkService pulls 5000 per source -> finds chat #101 on both platforms
    const linked101 = f.linkService.findChatCandidates("Past Limit Zeta");
    expect(linked101.map((c) => c.externalId).sort()).toEqual(["telegram_user_101", "whatsapp_101"]);

    // Live readChatByQuery returns up to 5 otherMatches (6 total), offline fallback returns up to 4 (5 total)
    const tgLive = await f.telegram.readChatByQuery("Shared Group", { syncLatest: false });
    expect(tgLive.otherMatches).toHaveLength(5);
    const waLive = f.whatsapp.readChatByQuery("Shared Group");
    expect(waLive.otherMatches).toHaveLength(5);

    const tgOffline = await offlineReg.invoke("read_telegram_chat", { chat_query: "Shared Group" }, makeCtx());
    expect(tgOffline.ok && (tgOffline.data as { otherMatches: unknown[] }).otherMatches).toHaveLength(4);
    const waOffline = await offlineReg.invoke("read_whatsapp_chat", { chat_query: "Shared Group" }, makeCtx());
    expect(waOffline.ok && (waOffline.data as { otherMatches: unknown[] }).otherMatches).toHaveLength(4);
  });

  it("preserves exact externalId, username, and whitespace-query differences across literal callers", async () => {
    const f = createFixture();
    db = f.db;

    // Seed in deterministic updatedAt order (newer wins ties in literal callers)
    f.seedChat("telegram_user", "XYZ-404", "Zürich Alpha", { username: "zuerich" });
    f.seedChat("telegram_user", "999001", "Error 404 Room", { username: "err_room" });
    f.seedChat("telegram_user", "999002", "No Username Room", { username: null });
    f.seedChat("telegram_user", "999003", "Has Username Room", { username: "named_user" });

    f.seedChat("whatsapp", "XYZ-404@s.whatsapp.net", "Zürich Alpha");
    f.seedChat("whatsapp", "111222@s.whatsapp.net", "Error 404 Room");
    f.seedChat("whatsapp", "333444@s.whatsapp.net", "");

    const offlineReg = f.makeRegistry();

    // 1. Substring of externalId ("404"):
    // TelegramUserService checks externalId ONLY in exact (100) and token (40), NOT substring (60),
    // so "Error 404 Room" (title substring = 60) outranks "XYZ-404" (externalId token = 40).
    const tg404 = await f.telegram.findChatsByQuery("404");
    expect(tg404.map((c) => c.externalId)).toEqual(["999001", "XYZ-404"]);

    // Offline read_telegram_chat does NOT check externalId in substring or tokens at all -> only "Error 404 Room" matches!
    const offlineTg404 = await offlineReg.invoke("read_telegram_chat", { chat_query: "404" }, makeCtx());
    expect(offlineTg404).toMatchObject({
      ok: true,
      data: { found: true, chat: { externalId: "999001" }, otherMatches: [] },
    });

    // Offline read_telegram_chat checks `c.externalId === args.chat_query` (case-sensitive, untrimmed!)
    const offlineExactCase = await offlineReg.invoke("read_telegram_chat", { chat_query: "XYZ-404" }, makeCtx());
    expect(offlineExactCase).toMatchObject({ ok: true, data: { found: true, chat: { externalId: "XYZ-404" } } });
    const offlineLowerCase = await offlineReg.invoke("read_telegram_chat", { chat_query: "xyz-404" }, makeCtx());
    expect(offlineLowerCase).toMatchObject({ ok: true, data: { found: false } });
    const offlinePadded = await offlineReg.invoke("read_telegram_chat", { chat_query: " XYZ-404 " }, makeCtx());
    expect(offlinePadded).toMatchObject({ ok: true, data: { found: false } });

    // TelegramUserService lowercases and trims externalId -> finds XYZ-404 for both "xyz-404" and " XYZ-404 "
    expect((await f.telegram.findChatsByQuery("xyz-404")).map((c) => c.externalId)).toEqual(["XYZ-404"]);
    expect((await f.telegram.findChatsByQuery(" XYZ-404 ")).map((c) => c.externalId)).toEqual(["XYZ-404"]);

    // WhatsAppService checks externalId in substring (60) -> both "111222" (title) and "XYZ-404" (id) tie at 60,
    // preserving updatedAt DESC order ("111222" was seeded after "XYZ-404")
    expect(f.whatsapp.findChatsByQuery("404").map((c) => c.externalId)).toEqual([
      "111222@s.whatsapp.net",
      "XYZ-404@s.whatsapp.net",
    ]);

    // 2. Empty / whitespace query:
    // TelegramUserService & WhatsAppService return top `limit` chats in updatedAt DESC order
    expect((await f.telegram.findChatsByQuery("   ", 2)).map((c) => c.externalId)).toEqual(["999003", "999002"]);
    expect(await f.telegram.findChatsByQuery("   ", 0)).toEqual([]);
    expect(f.whatsapp.findChatsByQuery("   ", 2).map((c) => c.externalId)).toEqual([
      "333444@s.whatsapp.net",
      "111222@s.whatsapp.net",
    ]);
    expect(f.whatsapp.findChatsByQuery("   ", 0)).toEqual([]);

    // Offline read_telegram_chat has NO early return on empty trimmed q:
    // `user === ""` matches null username ("999002") with score 100 over newer "999003" (score 60)!
    const offlineTgBlank = await offlineReg.invoke("read_telegram_chat", { chat_query: "   " }, makeCtx());
    expect(offlineTgBlank).toMatchObject({
      ok: true,
      data: {
        found: true,
        chat: { externalId: "999002" },
        otherMatches: [
          { externalId: "999003" },
          { externalId: "999001" },
          { externalId: "XYZ-404" },
        ],
      },
    });

    // Offline read_whatsapp_chat scores empty title ("333444@s.whatsapp.net") as 100 over non-empty titles (60)
    const offlineWaBlank = await offlineReg.invoke("read_whatsapp_chat", { chat_query: "   " }, makeCtx());
    expect(offlineWaBlank).toMatchObject({
      ok: true,
      data: {
        found: true,
        chat: { externalId: "333444@s.whatsapp.net" },
        otherMatches: [
          { externalId: "111222@s.whatsapp.net" },
          { externalId: "XYZ-404@s.whatsapp.net" },
        ],
      },
    });

    // 3. Literal matchers do NOT strip accents or stopwords:
    expect(await f.telegram.findChatsByQuery("Zurich")).toEqual([]);
    expect(await f.telegram.findChatsByQuery("zürich")).toHaveLength(1);
    expect(f.whatsapp.findChatsByQuery("Zurich")).toEqual([]);
    expect(f.whatsapp.findChatsByQuery("zürich")).toHaveLength(1);
  });
});

describe("LinkService.findChatCandidates vs chats.tools resolveChat", () => {
  let db: ToroDatabase;
  afterEach(() => db?.close());

  it("preserves digit-matching (>=6 digits), platform hints, alphabetical + source tie-breaks, and email fallback", async () => {
    const f = createFixture();
    db = f.db;

    // Seed WA BEFORE TG with identical title to test tie-break order differences!
    const waDup = f.seedChat("whatsapp", "393331234567@s.whatsapp.net", "Same Title");
    const tgDup = f.seedChat("telegram_user", "123456789", "Same Title", { username: "same_user" });
    const emailSame = f.seedChat("email", "same@example.test", "Same Title");
    const emailOnly = f.seedChat("email", "postbox@example.test", "Postbox Sender");
    f.seedChat("telegram_user", "555000", "Partial Overlap Room");

    // 1. Digit matching in LinkService: 6+ digits matches externalId with score >= 70; 5 digits does not
    expect(f.linkService.findChatCandidates("12345")).toEqual([]);
    expect(f.linkService.findChatCandidates("123456").map((c) => c.externalId)).toEqual([
      "123456789",
      "393331234567@s.whatsapp.net",
    ]);
    expect(f.linkService.findChatCandidates("+39 333-123-4567")).toMatchObject([
      { conversationId: waDup, score: 70 },
    ]);

    // 2. Explicit platform argument overrides platform hint inside query
    expect(
      f.linkService.findChatCandidates("Same Title su whatsapp", "telegram").map((c) => c.platform)
    ).toEqual(["telegram"]);
    expect(
      f.linkService.findChatCandidates("Same Title su whatsapp", "any").map((c) => c.platform)
    ).toEqual(["whatsapp"]);

    // 3. Tie-break on identical score AND title:
    // LinkService loops telegram_user then whatsapp -> telegram comes first even if whatsapp was newer
    f.db.sqlite.prepare("UPDATE conversations SET updated_at = '2030-01-01T00:00:00.000Z' WHERE id = ?").run(waDup);
    expect(f.linkService.findChatCandidates("Same Title").map((c) => c.conversationId)).toEqual([tgDup, waDup]);

    // Offline resolveChat queries listConversations({ limit: 5000 }) (updatedAt DESC across all sources) -> waDup comes first!
    const offlineReg = f.makeRegistry({ withLink: false });
    const linkedReg = f.makeRegistry({ withLink: true });

    const offlineAmb = await offlineReg.invoke(
      "get_chat_context",
      { chat_query: "Same Title", refresh: false },
      makeCtx()
    );
    expect(offlineAmb).toMatchObject({
      ok: true,
      data: {
        status: "needs_choice",
        options: [
          { conversation_id: waDup, platform: "WhatsApp" },
          { conversation_id: tgDup, platform: "Telegram" },
        ],
      },
    });

    const linkedAmb = await linkedReg.invoke(
      "get_chat_context",
      { chat_query: "Same Title", refresh: false },
      makeCtx()
    );
    expect(linkedAmb).toMatchObject({
      ok: true,
      data: {
        status: "needs_choice",
        options: [
          { conversation_id: tgDup, platform: "Telegram" },
          { conversation_id: waDup, platform: "WhatsApp" },
        ],
      },
    });

    // 4. Email fallback in resolveChat:
    // - platform="any": chats win over email if any chat matches (verified above: emailSame was excluded)
    // - platform="email": skips chats, finds emailSame
    const explicitEmail = await linkedReg.invoke(
      "get_chat_context",
      { chat_query: "Same Title", platform: "email", refresh: false },
      makeCtx()
    );
    expect(explicitEmail).toMatchObject({ ok: true, data: { status: "found", conversationId: emailSame } });

    // - platform="any" when no chat matches: falls back to email
    const fallbackEmail = await linkedReg.invoke(
      "get_chat_context",
      { chat_query: "postbox@example.test", platform: "any", refresh: false },
      makeCtx()
    );
    expect(fallbackEmail).toMatchObject({ ok: true, data: { status: "found", conversationId: emailOnly } });

    // - platform="telegram" never falls back to email
    const tgNoEmail = await linkedReg.invoke(
      "get_chat_context",
      { chat_query: "Postbox Sender", platform: "telegram", refresh: false },
      makeCtx()
    );
    expect(tgNoEmail).toMatchObject({ ok: true, data: { status: "not_found" } });

    // 5. Offline resolveChat does NOT do phone-digit matching or stopword/platform stripping
    const offlineDigits = await offlineReg.invoke(
      "get_chat_context",
      { chat_query: "+39 333-123-4567", refresh: false },
      makeCtx()
    );
    expect(offlineDigits).toMatchObject({ ok: true, data: { status: "not_found" } });
    const linkedDigits = await linkedReg.invoke(
      "get_chat_context",
      { chat_query: "+39 333-123-4567", refresh: false },
      makeCtx()
    );
    expect(linkedDigits).toMatchObject({ ok: true, data: { status: "found", conversationId: waDup } });

    // 6. `sure` flag difference between get_chat_context (sure=false) and set_chat_tracking / update_chat_context (sure=true)
    // "Partial Unrelated" -> 1 of 2 tokens hits "Partial Overlap Room" => score 23 (< 60)
    const weakRead = await linkedReg.invoke(
      "get_chat_context",
      { chat_query: "Partial Unrelated", refresh: false },
      makeCtx()
    );
    expect(weakRead).toMatchObject({ ok: true, data: { status: "found", title: "Partial Overlap Room" } });

    const weakBlacklist = await linkedReg.invoke(
      "set_chat_tracking",
      { tracked: false, chat_query: "Partial Unrelated" },
      makeCtx()
    );
    expect(weakBlacklist).toMatchObject({
      ok: true,
      data: { status: "needs_choice", options: [{ title: "Partial Overlap Room" }] },
    });

    const weakContextWrite = await linkedReg.invoke(
      "update_chat_context",
      { chat_query: "Partial Unrelated", context: "Note" },
      makeCtx()
    );
    expect(weakContextWrite).toMatchObject({
      ok: true,
      data: { status: "needs_choice", options: [{ title: "Partial Overlap Room" }] },
    });

    // Empty / whitespace query -> LinkService returns [], resolveChat returns not_found
    expect(f.linkService.findChatCandidates("   ")).toEqual([]);
    const blankCtx = await offlineReg.invoke(
      "get_chat_context",
      { chat_query: "   ", refresh: false },
      makeCtx()
    );
    expect(blankCtx).toMatchObject({ ok: true, data: { status: "not_found" } });
  });
});

describe("set_chat_tracking (tracked=true) and set_chat_monitoring (enabled=false) thresholds", () => {
  let db: ToroDatabase;
  afterEach(() => db?.close());

  it("re-tracks blacklisted chats with score >= 45, 10-point ambiguity margin, 8-option cap, and title-only matching", async () => {
    const f = createFixture();
    db = f.db;

    const c1 = f.seedChat("telegram_user", "ex_1", "Alpha Team", { username: "alpha_handle" });
    const c2 = f.seedChat("whatsapp", "ex_2@g.us", "My Alpha");
    const c3 = f.seedChat("telegram_user", "ex_3", "Only Partial Hit");
    for (let i = 0; i < 10; i++) {
      const id = f.seedChat("telegram_user", `many_${i}`, `Many Box ${i}`);
      f.conversationService.excludeChat(id);
    }
    f.conversationService.excludeChat(c1);
    f.conversationService.excludeChat(c2);
    f.conversationService.excludeChat(c3);

    const reg = f.makeRegistry({ withLink: true });

    // Username / externalId are NOT matched on exclusions
    const byHandle = await reg.invoke("set_chat_tracking", { tracked: true, chat_query: "alpha_handle" }, makeCtx());
    expect(byHandle).toMatchObject({ ok: true, data: { status: "not_found" } });

    // Score < 45 (1 of 2 tokens = 23) -> not_found
    const below45 = await reg.invoke("set_chat_tracking", { tracked: true, chat_query: "Partial Missing" }, makeCtx());
    expect(below45).toMatchObject({ ok: true, data: { status: "not_found" } });

    // Score 80 ("Alpha Team") vs 75 ("My Alpha"): diff = 5 (< 10) -> needs_choice
    const closeMatch = await reg.invoke("set_chat_tracking", { tracked: true, chat_query: "Alpha" }, makeCtx());
    expect(closeMatch).toMatchObject({
      ok: true,
      data: {
        status: "needs_choice",
        options: [{ title: "Alpha Team" }, { title: "My Alpha" }],
      },
    });

    // >8 ambiguous exclusions are capped at 8 options
    const manyMatch = await reg.invoke("set_chat_tracking", { tracked: true, chat_query: "Many Box" }, makeCtx());
    expect(manyMatch.ok).toBe(true);
    if (manyMatch.ok) {
      const data = manyMatch.data as { status: string; options: unknown[] };
      expect(data.status).toBe("needs_choice");
      expect(data.options).toHaveLength(8);
    }

    // Score 100 ("Alpha Team") vs 23 -> single match >= 45 -> tracked_again
    const clearMatch = await reg.invoke("set_chat_tracking", { tracked: true, chat_query: "Alpha Team" }, makeCtx());
    expect(clearMatch).toMatchObject({ ok: true, data: { status: "tracked_again", chat: "Alpha Team" } });
  });

  it("stops monitoring with score >= 45, exact (>=95) override, and uncapped needs_choice list", async () => {
    const f = createFixture();
    db = f.db;

    const proj = f.codexService.registerProject({ slug: "demo", name: "Demo App", rootPath: os.tmpdir() });
    const exactId = f.seedChat("telegram_user", "mon_1", "Dev");
    const prefixId = f.seedChat("whatsapp", "mon_2@g.us", "Dev Ops");
    const subId = f.seedChat("telegram_user", "mon_3", "My Dev Room");
    f.conversationService.linkConversationToProject({ projectId: proj.id, conversationId: exactId, autoTriage: true });
    f.conversationService.linkConversationToProject({ projectId: proj.id, conversationId: prefixId, autoTriage: true });
    f.conversationService.linkConversationToProject({ projectId: proj.id, conversationId: subId, autoTriage: true });

    for (let i = 0; i < 10; i++) {
      const cid = f.seedChat("whatsapp", `bulk_${i}@g.us`, `Bulk Chat ${i}`);
      f.conversationService.linkConversationToProject({ projectId: proj.id, conversationId: cid, autoTriage: true });
    }

    const reg = f.makeRegistry({ withLink: true });

    // Score < 45 -> not_found
    const miss = await reg.invoke("set_chat_monitoring", { enabled: false, chat_query: "Ops Unrelated" }, makeCtx());
    expect(miss).toMatchObject({ ok: true, data: { status: "not_found" } });

    // Exact match ("Dev" = 100) overrides prefix (80) and whole-word (75) and disables monitoring immediately
    const exactRes = await reg.invoke("set_chat_monitoring", { enabled: false, chat_query: "Dev" }, makeCtx());
    expect(exactRes).toMatchObject({ ok: true, data: { status: "updated", chat: "Dev", monitoring: false } });

    // Now remaining "Dev Ops" (80) and "My Dev Room" (75) -> both non-exact -> needs_choice (no margin pick!)
    const partialRes = await reg.invoke("set_chat_monitoring", { enabled: false, chat_query: "Dev" }, makeCtx());
    expect(partialRes).toMatchObject({
      ok: true,
      data: {
        status: "needs_choice",
        options: [{ chat: "Dev Ops" }, { chat: "My Dev Room" }],
      },
    });

    // >8 matching monitored chats are NOT truncated to 8
    const bulkRes = await reg.invoke("set_chat_monitoring", { enabled: false, chat_query: "Bulk Chat" }, makeCtx());
    expect(bulkRes.ok).toBe(true);
    if (bulkRes.ok) {
      const data = bulkRes.data as { status: string; options: unknown[] };
      expect(data.status).toBe("needs_choice");
      expect(data.options).toHaveLength(10);
    }
  });
});

describe("messages.tools resolveChatQueryToIds (read_messages & read_reply_pairs)", () => {
  let db: ToroDatabase;
  afterEach(() => db?.close());

  it("preserves exact single winner, 25-point dominance margin, ambiguity slice (3 ids / 6 options), and tracked-only offline pool", async () => {
    const f = createFixture();
    db = f.db;

    const addMsg = (convId: string, content: string, role: "member" | "user" = "member", sec = 0) =>
      f.conversationService.appendMessage({
        conversationId: convId,
        role,
        senderName: role === "user" ? "Me" : "Other",
        content,
        sentAt: new Date(Date.UTC(2026, 0, 1, 10, 0, sec)).toISOString(),
      });

    // Pair for 25-point dominance: "Workshop" (100 exact) vs "Workshop Alpha" (80 prefix) -> single exact winner!
    const exactConv = f.seedChat("telegram_user", "m_1", "Workshop");
    const prefixConv = f.seedChat("telegram_user", "m_2", "Workshop Alpha");
    addMsg(exactConv, "exact msg", "member", 1);
    addMsg(prefixConv, "prefix msg", "member", 2);

    // Dominance without exact: "Alpha" matches "Alpha Core" (80) vs "Alpha" inside "x"? Wait:
    // Use "team" -> "Team One" (80) vs "Xteamy" (60, diff 20 -> ambiguous!)
    // And for diff >= 25 without exact: query "Gamma One" -> "Gamma One Plus" (80) vs "Gamma Two" (23, diff 57 >= 25 -> dominant!)
    const domWinner = f.seedChat("whatsapp", "m_3@g.us", "Gamma One Plus");
    const domWeak = f.seedChat("whatsapp", "m_4@g.us", "Gamma Two");
    addMsg(domWinner, "dominant msg", "member", 3);
    addMsg(domWeak, "weak msg", "member", 4);

    // 7 tied partial matches -> top 3 matchedIds, top 6 ambiguous options
    for (let i = 0; i < 7; i++) {
      const cid = f.seedChat("telegram_user", `tie_${i}`, `Project Tie ${i}`);
      addMsg(cid, `tie message ${i}`, "member", 10 + i);
    }

    // Two exact cross-platform matches -> both returned in matchedIds AND ambiguousQueries
    const famTg = f.seedChat("telegram_user", "fam_tg", "Famiglia");
    const famWa = f.seedChat("whatsapp", "fam_wa@g.us", "Famiglia ❤️");
    addMsg(famTg, "tg fam", "member", 30);
    addMsg(famWa, "wa fam", "member", 31);

    // Blacklisted chat: offline resolveChatQueryToIds uses listTrackedConversations (skips it!)
    const ignored = f.seedChat("whatsapp", "ign_1@g.us", "Secret Excluded");
    f.conversationService.excludeChat(ignored);

    // Conversation with a reply pair for read_reply_pairs
    const pairConv = f.seedChat("whatsapp", "pair_1@s.whatsapp.net", "Giulia Pair");
    addMsg(pairConv, "Ci vediamo stasera?", "member", 40);
    addMsg(pairConv, "Certamente, ci vediamo alle venti!", "user", 41);

    for (const withLink of [false, true]) {
      const reg = f.makeRegistry({ withLink });

      // 1. Single exact (>=95) picks only exactConv even though prefixConv is 80 (diff 20 < 25)
      const exactRes = await reg.invoke("read_messages", { chat_queries: ["Workshop"] }, makeCtx());
      expect(exactRes).toMatchObject({
        ok: true,
        data: { messages: [{ content: "exact msg" }] },
      });
      expect((exactRes as { data: { ambiguousQueries?: unknown } }).data.ambiguousQueries).toBeUndefined();

      // 2. Non-exact top match dominating by >= 25 picks only domWinner
      const domRes = await reg.invoke("read_messages", { chat_queries: ["Gamma One"] }, makeCtx());
      expect(domRes).toMatchObject({
        ok: true,
        data: { messages: [{ content: "dominant msg" }] },
      });
      expect((domRes as { data: { ambiguousQueries?: unknown } }).data.ambiguousQueries).toBeUndefined();

      // 3. 7 tied non-exact matches -> messages from top 3 (alphabetical: 0, 1, 2), ambiguous lists top 6
      const tieRes = await reg.invoke("read_messages", { chat_queries: ["Project Tie"] }, makeCtx());
      expect(tieRes.ok).toBe(true);
      if (tieRes.ok) {
        const data = tieRes.data as {
          messages: Array<{ content: string }>;
          ambiguousQueries: Record<string, Array<{ title: string }>>;
        };
        expect(data.messages.map((m) => m.content).sort()).toEqual([
          "tie message 0",
          "tie message 1",
          "tie message 2",
        ]);
        expect(data.ambiguousQueries["Project Tie"].map((o) => o.title)).toEqual([
          "Project Tie 0",
          "Project Tie 1",
          "Project Tie 2",
          "Project Tie 3",
          "Project Tie 4",
          "Project Tie 5",
        ]);
      }

      // 4. Two exact matches across platforms -> both fetched + ambiguousQueries reported; single-source filter narrows to 1
      const famBoth = await reg.invoke("read_messages", { chat_queries: ["Famiglia"] }, makeCtx());
      expect(famBoth.ok).toBe(true);
      if (famBoth.ok) {
        const data = famBoth.data as {
          messages: Array<{ content: string }>;
          ambiguousQueries: Record<string, unknown[]>;
        };
        expect(data.messages.map((m) => m.content).sort()).toEqual(["tg fam", "wa fam"]);
        expect(data.ambiguousQueries["Famiglia"]).toHaveLength(2);
      }

      const famTgOnly = await reg.invoke(
        "read_messages",
        { chat_queries: ["Famiglia"], sources: ["telegram_user"] },
        makeCtx()
      );
      expect(famTgOnly).toMatchObject({ ok: true, data: { messages: [{ content: "tg fam" }] } });
      expect((famTgOnly as { data: { ambiguousQueries?: unknown } }).data.ambiguousQueries).toBeUndefined();

      // 5. read_reply_pairs resolves chat_query + source filter and reports notFound
      const pairsHit = await reg.invoke(
        "read_reply_pairs",
        { chat_query: "Giulia Pair", source: "whatsapp", min_chars: 10 },
        makeCtx()
      );
      expect(pairsHit).toMatchObject({
        ok: true,
        data: { pairs: [{ chatTitle: "Giulia Pair", myReply: "Certamente, ci vediamo alle venti!" }] },
      });

      const pairsWrongSource = await reg.invoke(
        "read_reply_pairs",
        { chat_query: "Giulia Pair", source: "telegram_user" },
        makeCtx()
      );
      expect(pairsWrongSource).toMatchObject({
        ok: true,
        data: { pairs: [], notFound: "Giulia Pair" },
      });
    }

    // 6. Blacklisted chat behavior difference between offline (listTrackedConversations -> unresolvedQueries)
    //    and linked (LinkService finds candidate -> queryMessages returns 0 messages, no unresolvedQueries)
    const offlineIgnored = await f
      .makeRegistry({ withLink: false })
      .invoke("read_messages", { chat_queries: ["Secret Excluded"] }, makeCtx());
    expect(offlineIgnored).toMatchObject({
      ok: true,
      data: { messages: [], unresolvedQueries: ["Secret Excluded"] },
    });

    const linkedIgnored = await f
      .makeRegistry({ withLink: true })
      .invoke("read_messages", { chat_queries: ["Secret Excluded"] }, makeCtx());
    expect(linkedIgnored).toMatchObject({
      ok: true,
      data: { messages: [], totalReturned: 0 },
    });
    expect((linkedIgnored as { data: { unresolvedQueries?: unknown } }).data.unresolvedQueries).toBeUndefined();
  });
});
