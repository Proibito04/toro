import { describe, expect, it, afterEach } from "vitest";
import os from "node:os";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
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
