import { describe, expect, it, afterEach } from "vitest";
import os from "node:os";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { bootstrapDatabase } from "../src/db/migrate.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";

describe("SQLite, FTS5, Conversations, Project Links & Second Brain", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("persists conversations, deduplicates Telegram messages, and searches via FTS5", () => {
    database = createDatabase(":memory:");
    const convSvc = new ConversationService(database);

    const conv = convSvc.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100123456789",
      chatType: "supergroup",
      title: "Backend Team",
    });

    const first = convSvc.appendMessage({
      conversationId: conv.id,
      externalMsgId: "42",
      role: "member",
      senderName: "Marco",
      content: "We need to fix the Stripe checkout webhook before Friday!",
    });
    const dup = convSvc.appendMessage({
      conversationId: conv.id,
      externalMsgId: "42",
      role: "member",
      senderName: "Marco",
      content: "Duplicate ignored",
    });

    expect(first.inserted).toBe(true);
    expect(dup.inserted).toBe(false);
    expect(convSvc.getMessages(conv.id)).toHaveLength(1);

    // Search with punctuation / special chars shouldn't crash FTS5
    const hits = convSvc.searchConversations("Stripe checkout-webhook!");
    expect(hits).toHaveLength(1);
    expect(hits[0].senderName).toBe("Marco");
    expect(hits[0].conversationTitle).toBe("Backend Team");
  });

  it("rolls back both the message and its search entry if advancing the sync cursor fails", () => {
    database = createDatabase(":memory:");
    const chats = new ConversationService(database);
    const chat = chats.getOrCreateConversation({ source: "telegram_user", externalId: "one" });
    database.sqlite.exec(`
      CREATE TRIGGER reject_cursor BEFORE UPDATE OF last_synced_msg_id ON conversations
      BEGIN SELECT RAISE(ABORT, 'cursor failed'); END;
    `);
    const input = { conversationId: chat.id, role: "member" as const, externalMsgId: "42", content: "rollback" };
    expect(() => chats.appendMessage(input)).toThrow(expect.objectContaining({ cause: expect.objectContaining({ message: "cursor failed" }) }));
    expect(chats.getMessages(chat.id)).toEqual([]);
    expect(database.sqlite.prepare("SELECT count(*) FROM messages_fts").pluck().get()).toBe(0);
    database.sqlite.exec("DROP TRIGGER reject_cursor");
    expect(chats.appendMessage(input).inserted).toBe(true);
    expect(chats.getConversationById(chat.id)?.lastSyncedMsgId).toBe("42");
  });

  it("keeps legacy search rowids through migration, edits, rollback, VACUUM and cascades", () => {
    database = createDatabase(":memory:");
    const sql = database.sqlite;
    const chats = new ConversationService(database);
    const chat = chats.getOrCreateConversation({ source: "telegram_user", externalId: "one" });
    const append = (content: string) => chats.appendMessage({ conversationId: chat.id, role: "member", content }).message;
    const old = append("previous");
    const keep = append("untouched");
    sql.exec(`
      INSERT INTO email_accounts (id, slug, email_address, imap_host, smtp_host, username, password, created_at)
        VALUES ('account', 'test', 'test@example.test', 'localhost', 'localhost', '', '', '2020');
      INSERT INTO email_cache (id, account_id, uid, subject, sent_at, fetched_at)
        VALUES ('mail', 'account', 1, 'previous', '2020', '2020');
      -- Simulate the old triggers, which allocated independent FTS rowids.
      DROP TABLE messages_fts_ids;
      DROP TABLE email_cache_fts_ids;
      UPDATE messages_fts SET rowid = rowid + 50;
      UPDATE email_cache_fts SET rowid = 42;
    `);
    bootstrapDatabase(sql);
    bootstrapDatabase(sql);
    const edit = sql.prepare("UPDATE messages SET content = ? WHERE id = ?");
    sql.exec("BEGIN");
    edit.run("rollback", old.id);
    sql.exec("ROLLBACK");
    expect(chats.searchConversations("previous").map(x => x.messageId)).toEqual([old.id]);
    edit.run("replacement", old.id);
    sql.exec("UPDATE email_cache SET subject = 'replacement' WHERE id = 'mail'");
    expect(chats.searchConversations("previous")).toEqual([]);
    expect(chats.searchConversations("replacement").map(x => x.messageId)).toEqual([old.id]);
    expect(sql.prepare("SELECT email_id FROM email_cache_fts WHERE email_cache_fts MATCH 'replacement'").pluck().all()).toEqual(["mail"]);
    sql.prepare("DELETE FROM messages WHERE id = ?").run(old.id);
    sql.exec("VACUUM");
    append("fresh");
    expect(chats.searchConversations("untouched")[0]?.messageId).toBe(keep.id);
    sql.exec("DELETE FROM conversations; DELETE FROM email_accounts");
    for (const table of ["messages_fts", "messages_fts_ids", "email_cache_fts", "email_cache_fts_ids"]) {
      expect(sql.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
    }
    expect(sql.pragma("foreign_key_check")).toEqual([]);
  });

  it("pages through reply pairs without cutting a reply in two or getting stuck", () => {
    database = createDatabase(":memory:");
    const svc = new ConversationService(database);
    const T = Date.parse("2026-12-10T10:00:00.000Z");
    const chats = ["Luca", "Marta"].map((title) =>
      svc.getOrCreateConversation({ source: "whatsapp", externalId: title, chatType: "dm", title }));
    const say = (chat: number, role: "user" | "member", content: string, seconds: number) =>
      svc.appendMessage({ conversationId: chats[chat].id, role, senderName: role === "user" ? "Me" : chats[chat].title,
        content, sentAt: new Date(T + seconds * 1000).toISOString() });
    const expected: string[] = [];
    for (let i = 0; i < 30; i++) {
      // Two chats answered at the same time, each reply in three bubbles
      for (const chat of [0, 1]) {
        say(chat, "member", `domanda ${i}`, i * 600 + chat);
        for (const part of ["prima", "seconda", "terza"]) say(chat, "user", `${part} parte ${i} per ${chat}`, i * 600 + 10 + chat + ["prima", "seconda", "terza"].indexOf(part) * 40);
        expected.push(["prima", "seconda", "terza"].map((part) => `${part} parte ${i} per ${chat}`).join("\n"));
      }
    }
    for (const limit of [1, 3, 7, 50]) {
      const found: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 100; page++) {
        const res = svc.getReplyPairs({ limit, cursor, minChars: 10 });
        expect(res.pairs.length).toBeLessThanOrEqual(limit);
        found.push(...res.pairs.map((p) => p.myReply));
        expect(Boolean(res.nextCursor)).toBe(res.hasMore);
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
      expect(found.length, `limit ${limit}`).toBe(expected.length);
      expect([...found].sort()).toEqual([...expected].sort());
    }

    // Many short answers in a row must not hide the longer ones before them
    for (let i = 0; i < 200; i++) say(0, "user", "ok", 100_000 + i * 200);
    const first = svc.getReplyPairs({ limit: 5, minChars: 10 });
    expect(first).toMatchObject({ pairs: [], hasMore: true });
    let cursor = first.nextCursor;
    let pairs = first.pairs;
    for (let page = 0; page < 20 && cursor && !pairs.length; page++) {
      ({ pairs, nextCursor: cursor } = svc.getReplyPairs({ limit: 5, minChars: 10, cursor }));
    }
    expect(pairs[0]?.myReply).toBe(expected.at(-1));
  });

  it("forgets the context of an ignored chat that has no stored messages left", () => {
    database = createDatabase(":memory:");
    const svc = new ConversationService(database);
    const chat = svc.getOrCreateConversation({ source: "whatsapp", externalId: "x@g.us", chatType: "group", title: "Gruppo" });
    svc.setConversationContext(chat.id, { context: "Parlano di un viaggio", coversUntil: "2026-12-10T10:00:00.000Z" });
    expect(svc.getConversationById(chat.id)?.summary).toBe("Parlano di un viaggio");
    svc.excludeChat(chat.id);
    expect(svc.getConversationById(chat.id)).toMatchObject({ summary: null, summaryUntil: null, summaryUpdatedAt: null });
  });

  it("manages memories, goals, recurring reminders, snooze, and context digest", () => {
    database = createDatabase(":memory:");
    const memSvc = new MemoryService(database);
    const convSvc = new ConversationService(database);
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const codexSvc = new CodexService(database, convSvc, config, createLogger("silent"));

    const project = codexSvc.registerProject({
      slug: "toro",
      rootPath: os.tmpdir(),
      description: "Personal assistant",
    });

    const pinned = memSvc.saveMemory({
      title: "Preferred Stack",
      content: "Edoardo uses Node.js 22 and TypeScript with bun install.",
      category: "preference",
      tags: ["tech", "typescript"],
      pinned: true,
    });
    memSvc.saveMemory({
      title: "Client Contact",
      content: "Marco Rossi handles billing invoices.",
      category: "person",
      projectId: project.id,
    });

    const search = memSvc.searchMemories("billing invoices");
    expect(search).toHaveLength(1);
    expect(search[0].title).toBe("Client Contact");

    const goal = memSvc.createGoal({
      title: "Launch Toro v1",
      priority: "high",
      projectId: project.id,
    });
    const updatedGoal = memSvc.updateGoal(goal.id, { progressNotes: "Core services done" });
    expect(updatedGoal?.progressNotes).toBe("Core services done");

    const pastDue = new Date(Date.now() - 60_000).toISOString();
    const rem = memSvc.reminders.create({
      title: "Daily standup check",
      dueAt: pastDue,
      recurrence: "daily",
      goalId: goal.id,
    });

    expect(memSvc.reminders.getDue()).toHaveLength(1);
    const completed = memSvc.reminders.complete(rem.id);
    expect(completed?.completed.status).toBe("done");
    expect(completed?.nextReminder).not.toBeNull();
    expect(completed?.nextReminder?.status).toBe("pending");

    const snoozed = memSvc.reminders.snooze(completed!.nextReminder!.id, 90);
    expect(snoozed?.status).toBe("pending");

    const digest = memSvc.buildContextDigest("invoices", project.id);
    expect(digest).toContain(pinned.title);
    expect(digest).toContain("Client Contact");
    expect(digest).toContain("Launch Toro v1");
  });

  it("links Telegram conversations to projects", () => {
    database = createDatabase(":memory:");
    const convSvc = new ConversationService(database);
    const config = loadConfig({ TORO_DB_PATH: ":memory:" });
    const codexSvc = new CodexService(database, convSvc, config, createLogger("silent"));

    const proj = codexSvc.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const conv = convSvc.getOrCreateConversation({
      source: "telegram_user",
      externalId: "-100999",
      chatType: "group",
      title: "Shop Devs",
    });

    const link = convSvc.linkConversationToProject({
      projectId: proj.id,
      conversationId: conv.id,
      autoTriage: true,
      triageInstructions: "Watch for bug reports and deadlines",
    });

    const linked = convSvc.getLinkedProjectsForConversation(conv.id);
    expect(linked).toHaveLength(1);
    expect(linked[0].project.slug).toBe("shop");
    expect(linked[0].link.triageInstructions).toBe("Watch for bug reports and deadlines");

    expect(convSvc.unlinkProjectLink(link.id)).toBe(true);
    expect(convSvc.getLinkedProjectsForConversation(conv.id)).toHaveLength(0);
  });
});
