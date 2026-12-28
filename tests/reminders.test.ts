import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { GrammyError, type Context, type InlineKeyboard } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReminderBoardController, splitTodoLines, type ReminderBoardPort } from "../src/bot/reminder-board.js";
import { datePresets, formatDue, renderBoard } from "../src/bot/reminder-board.view.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ReminderListCatalog } from "../src/services/reminder-lists.js";
import { ReminderReaderService } from "../src/services/reminder-reader.service.js";
import { fieldsOfReminder, hashFields } from "../src/services/reminder-task-sync.service.js";
import { SchedulerService } from "../src/services/scheduler.service.js";
import {
  ReminderInputError,
  reminderInputFromPayload,
  type ReminderChange,
} from "../src/services/reminder.service.js";
import { toTools } from "../src/tools/operations.adapter.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const logger = createLogger("silent");

describe("ReminderService (TODOs)", () => {
  let database: ToroDatabase | undefined;
  afterEach(() => database?.close());

  function setup() {
    database = createDatabase(":memory:");
    const conv = new ConversationService(database);
    const codex = new CodexService(database, conv, loadConfig({ TORO_DB_PATH: ":memory:" }), logger);
    const memory = new MemoryService(database);
    return { reminders: memory.reminders, codex, goals: (title: string) => memory.createGoal({ title }) };
  }

  it("keeps TODOs with and without a date, ordered dated first", () => {
    const { reminders } = setup();
    const later = reminders.create({ title: "Later", dueAt: "2030-01-02T09:00:00Z" });
    const undated = reminders.create({ title: "Someday" });
    const soon = reminders.create({ title: "Soon", dueAt: "2030-01-01T09:00:00Z" });
    expect(undated.dueAt).toBeNull();
    expect(reminders.list({ status: "open" }).map((r) => r.title)).toEqual(["Soon", "Later", "Someday"]);
    expect(reminders.list({ dated: false }).map((r) => r.id)).toEqual([undated.id]);
    expect(reminders.getDue("2030-01-01T10:00:00Z").map((r) => r.id)).toEqual([soon.id]);
    expect(later.status).toBe("pending");
    expect(() => reminders.create({ title: "  " })).toThrow(ReminderInputError);
    expect(() => reminders.create({ title: "x", dueAt: "not a date" })).toThrow(ReminderInputError);
    expect(() => reminders.list({ dueBefore: "not-a-date" })).toThrow(ReminderInputError);
  });

  it("saves, changes and clears the goal, and refuses an unknown one without changing anything", () => {
    const { reminders, goals } = setup();
    const goal = goals("Move house");
    const other = goals("Save money");
    expect(() => reminders.create({ title: "x", goalId: "goal_missing" })).toThrow(ReminderInputError);
    expect(reminders.list()).toEqual([]);

    const r = reminders.create({ title: "Pack boxes", goalId: goal.id });
    const phoneFields = hashFields(fieldsOfReminder(r));
    expect(() => reminders.update(r.id, { title: "Changed", goalId: "goal_missing" }))
      .toThrow("Unknown goal. Use an id from list_goals.");
    expect(reminders.require(r.id)).toEqual(r);
    expect(reminders.update(r.id, { title: "Pack all boxes" }).goalId).toBe(goal.id);
    expect(reminders.update(r.id, { title: "Pack boxes", goalId: other.id }).goalId).toBe(other.id);
    expect(reminders.update(r.id, { goalId: null }).goalId).toBeNull();
    // The phone has no goals: changing one must not look like a change to send
    expect(hashFields(fieldsOfReminder(reminders.require(r.id)))).toBe(phoneFields);
  });

  it("refuses to list the TODOs of a project that does not exist (D2)", () => {
    const { reminders, codex } = setup();
    const project = codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    expect(reminders.list({ projectId: project.id })).toEqual([]);
    const r = reminders.create({ title: "Fix checkout", projectId: project.id });
    expect(reminders.list({ projectId: project.id }).map((x) => x.id)).toEqual([r.id]);
    codex.removeProject("shop");
    for (const projectId of [project.id, "typo", ""]) {
      expect(() => reminders.list({ projectId })).toThrow(ReminderInputError);
      expect(() => reminders.list({ projectId, status: "done" })).toThrow("Unknown project. It may have been removed.");
    }
    // Without a project filter, the reminder that lost its project is still there
    expect(reminders.list().map((x) => [x.id, x.projectId])).toEqual([[r.id, null]]);
  });

  it("puts a project's TODOs in its list and announces every change", () => {
    const { reminders, codex } = setup();
    const project = codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const changes: ReminderChange[] = [];
    reminders.onChange((c) => changes.push(c));

    const r = reminders.create({ title: "Fix checkout", projectId: project.id });
    expect(r.listSlug).toBe("project-shop");
    const moved = reminders.create({ title: "By list", listSlug: "project-shop" });
    expect(moved.projectId).toBe(project.id);

    reminders.update(r.id, { title: "Fix checkout bug" });
    reminders.delete(r.id);
    expect(reminders.require(r.id).status).toBe("cancelled");
    reminders.reopen(r.id);
    expect(reminders.require(r.id).status).toBe("pending");
    expect(changes.map((c) => c.kind)).toEqual(["created", "created", "updated", "deleted", "restored"]);
    expect(changes.every((c) => c.origin === "local")).toBe(true);
  });

  it("completes a recurring TODO into its next occurrence, which takes over the phone task", () => {
    const { reminders } = setup();
    const past = new Date(Date.now() - 60_000).toISOString();
    const r = reminders.create({ title: "Standup", dueAt: past, recurrence: "daily" });
    reminders.markNotified(r.id);
    const res = reminders.complete(r.id);
    expect(res.completed.status).toBe("done");
    expect(res.completed.completedAt).not.toBeNull();
    expect(res.nextReminder?.status).toBe("pending");
    expect(new Date(res.nextReminder!.dueAt!).getTime()).toBeGreaterThan(Date.now());
    expect(reminders.list({ status: "done" }).map((x) => x.id)).toEqual([r.id]);

    // Moving the date of a pinged TODO makes it ping again
    const pinged = reminders.create({ title: "Call", dueAt: past });
    reminders.markNotified(pinged.id);
    const moved = reminders.update(pinged.id, { dueAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(moved.status).toBe("pending");
    expect(reminders.update(pinged.id, { dueAt: null }).dueAt).toBeNull();
  });

  it("rolls back completion when the next occurrence cannot be stored", () => {
    const { reminders } = setup();
    const task = reminders.create({ title: "Standup", dueAt: "2030-01-01T10:00Z", recurrence: "daily" });
    database!.sqlite.exec(`
      CREATE TRIGGER reject_insert BEFORE INSERT ON reminders
      BEGIN SELECT RAISE(ABORT, 'no room'); END;
    `);
    const changed = vi.fn();
    reminders.onChange(changed);
    expect(() => reminders.complete(task.id)).toThrow(expect.objectContaining({ cause: expect.objectContaining({ message: "no room" }) }));
    expect(reminders.require(task.id)).toEqual(task);
    expect(changed).not.toHaveBeenCalled();
  });

  it("claims a due occurrence only once, without undoing edits during another delivery", async () => {
    database = createDatabase(":memory:");
    const memory = new MemoryService(database);
    const tasks = memory.reminders;
    const [first, done, removed, later, last] = ["first", "done", "removed", "later", "last"].map(
      (title, i) => tasks.create({ title, dueAt: new Date(Date.now() - 60_000 + i * 1000).toISOString() })
    );
    const sent: string[] = [];
    const scheduler = new SchedulerService(loadConfig({ TORO_DB_PATH: ":memory:" }), memory,
      new ApprovalService(database), async (row) => {
        sent.push(row.title);
        if (row.id === first.id) {
          tasks.complete(done.id);
          tasks.delete(removed.id);
          tasks.snooze(later.id, 30);
          tasks.update(last.id, { title: "edited" });
          await scheduler.tick();
        }
      }, logger);
    await scheduler.tick();
    expect(sent).toEqual(["first", "edited"]);
    expect([done, removed, later, last].map(r => tasks.require(r.id).status))
      .toEqual(["done", "cancelled", "pending", "notified"]);
  });

  it("builds TODO proposals from chat payloads with their source", () => {
    const input = reminderInputFromPayload({
      title: "Esame",
      dueAt: null,
      source: "whatsapp",
      sourceLabel: "WhatsApp · Uni",
    });
    expect(input).toMatchObject({ title: "Esame", dueAt: null, source: "whatsapp", sourceLabel: "WhatsApp · Uni" });
  });
});

describe("reminders table migration", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("makes due_at optional and adds the list/source columns, keeping existing rows", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-rem-mig-"));
    const file = path.join(dir, "toro.db");
    const old = new Database(file);
    old.exec(`
      CREATE TABLE reminders (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', due_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', recurrence TEXT NOT NULL DEFAULT 'none',
        goal_id TEXT, project_id TEXT, source_conversation_id TEXT, notified_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO reminders (id, title, due_at, status, created_at, updated_at)
        VALUES ('rem_old', 'Old one', '2026-12-20T09:00:00.000Z', 'pending', '2026-12-01', '2026-12-01'),
               ('rem_done', 'Done one', '2026-12-02T09:00:00.000Z', 'done', '2026-12-01', '2026-12-02');
    `);
    old.close();

    const db = createDatabase(file);
    try {
      const memory = new MemoryService(db);
      expect(memory.reminders.require("rem_old")).toMatchObject({ title: "Old one", source: "me", listSlug: null });
      expect(memory.reminders.require("rem_done").completedAt).toBe("2026-12-02");
      expect(memory.reminders.create({ title: "No date" }).dueAt).toBeNull();
    } finally {
      db.close();
    }
  });
});

interface Sent {
  messageId: number;
  html: string;
  keyboard?: InlineKeyboard;
  threadId?: number;
  where: "reminders" | "here";
}

function buttons(kb?: InlineKeyboard): Array<{ text: string; data: string }> {
  return (kb?.inline_keyboard ?? []).flat().map((b) => ({ text: b.text, data: "callback_data" in b ? String(b.callback_data) : "" }));
}

describe("Reminders board (Telegram, no AI)", () => {
  let database: ToroDatabase | undefined;
  afterEach(() => database?.close());

  function setup(log = logger) {
    database = createDatabase(":memory:");
    const conv = new ConversationService(database);
    const codex = new CodexService(database, conv, loadConfig({ TORO_DB_PATH: ":memory:" }), logger);
    const memory = new MemoryService(database);
    const approvals = new ApprovalService(database);
    approvals.registerHandler("create_reminder", async (p) => memory.reminders.create(reminderInputFromPayload(p)));
    const lists = new ReminderListCatalog(memory.reminders);

    let nextId = 100;
    const sent: Sent[] = [];
    const edits = new Map<number, { html: string; keyboard?: InlineKeyboard }>();
    let pinned: number | null = null;
    const port: ReminderBoardPort = {
      ownerChatId: () => "42",
      sendToReminders: async (html, keyboard) => {
        const messageId = ++nextId;
        sent.push({ messageId, html, keyboard, threadId: 7, where: "reminders" });
        return { messageId, threadId: 7 };
      },
      sendHtml: async (_chat, html, keyboard, threadId) => {
        const messageId = ++nextId;
        sent.push({ messageId, html, keyboard, threadId, where: "here" });
        return messageId;
      },
      editHtml: async (_chat, messageId, html, keyboard) => {
        edits.set(messageId, { html, keyboard });
        return true;
      },
      deleteMessage: vi.fn(async () => undefined),
      pin: vi.fn(async () => true),
      getPinnedBoardId: () => pinned,
      setPinnedBoardId: (_chat, id) => {
        pinned = id;
      },
      askText: vi.fn(async () => ++nextId),
      projectOfThread: () => null,
    };
    const board = new ReminderBoardController(withOperations({
      reminderService: memory.reminders,
      conversationService: conv,
      reminderLists: lists,
      approvalService: approvals,
      codexService: codex,
      logger: log,
      port,
    }));

    const tap = async (messageId: number, data: string) => {
      const answer = vi.fn(async () => true);
      const ctx = {
        callbackQuery: { data, message: { message_id: messageId } },
        chat: { id: 42 },
        from: { id: 42 },
        answerCallbackQuery: answer,
      } as unknown as Context;
      expect(await board.handleCallback(ctx, 7)).toBe(true);
      return answer;
    };
    return { conv, codex, memory, approvals, board, sent, edits, port, tap, pinned: () => pinned };
  }

  it("previews only the stored source message on proposals and due cards and handles expired originals", async () => {
    const t = setup();
    const chat = t.conv.getOrCreateConversation({ source: "telegram_user", externalId: "123" });
    const { message } = t.conv.appendMessage({ conversationId: chat.id, role: "member", senderName: "Vale", content: "Call me at noon" });
    const action = t.approvals.createPendingAction({
      actionType: "create_reminder", previewText: "Call",
      payload: {
        title: "Call", source: "telegram", sourceLabel: "Telegram · Valentina & Co", contactId: "/v.vcf",
        sourceConversationId: chat.id, sourceMessageId: message.id,
      },
    });
    await t.board.sendProposalCard(action);
    const proposal = t.sent.at(-1)!;
    expect(proposal.html).toContain("Valentina &amp; Co");
    const preview = await t.tap(proposal.messageId, `rp:msg:${action.id}`);
    expect(preview).toHaveBeenCalledWith({ show_alert: true, text: expect.stringContaining(message.content) });
    expect(t.memory.reminders.list()).toHaveLength(0);
    await t.tap(proposal.messageId, `rp:ok:${action.id}`);
    const r = t.memory.reminders.list()[0];
    await t.board.sendDueCard(r);
    const card = t.sent.at(-1)!;
    expect(card.html).not.toContain(message.content);
    expect(card.html).toContain("Valentina &amp; Co");
    expect(JSON.stringify(card.keyboard)).toContain(`ri:msg:${r.id}`);
    expect(await t.tap(card.messageId, `ri:msg:${r.id}`)).toHaveBeenCalledWith({ show_alert: true, text: expect.stringContaining(message.content) });
    t.conv.clearConversationMessages(chat.id);
    expect(await t.tap(card.messageId, `ri:msg:${r.id}`)).toHaveBeenCalledWith({ text: expect.stringContaining("no longer available") });
  });

  it("adds a written TODO, posts and pins the board, and acts on buttons in place", async () => {
    const t = setup();
    const [added] = await t.board.quickAdd(42, 7, "ricordami di chiamare Rossi domani alle 15 #lavoro");
    expect(added).toMatchObject({ title: "chiamare Rossi", listSlug: "lavoro", source: "me" });
    expect(added.dueAt).not.toBeNull();
    const card = t.sent.at(-1)!;
    expect(card.html).toContain("Added");
    expect(card.html).toContain("chiamare Rossi");

    // The pinned board: posted once, then edited in place
    await t.board.syncBoards();
    const boardMsg = t.sent.at(-1)!;
    expect(boardMsg.where).toBe("reminders");
    expect(boardMsg.html).toContain("1 open");
    expect(t.pinned()).toBe(boardMsg.messageId);
    expect(t.port.pin).toHaveBeenCalledWith("42", boardMsg.messageId, undefined);
    const sentBefore = t.sent.length;
    await t.board.syncBoards();
    expect(t.sent.length).toBe(sentBefore);
    expect(t.edits.has(boardMsg.messageId)).toBe(true);

    // Open item 1 from the board, set a date preset, mark it done
    expect(buttons(boardMsg.keyboard).some((b) => b.data === `ri:o:${added.id}`)).toBe(true);
    await t.tap(boardMsg.messageId, `ri:o:${added.id}`);
    const itemView = t.edits.get(boardMsg.messageId)!;
    expect(itemView.html).toContain("chiamare Rossi");
    expect(buttons(itemView.keyboard).map((b) => b.text)).toContain("✅ Done");

    await t.tap(boardMsg.messageId, `ri:T:${added.id}:mon`);
    expect(new Date(t.memory.reminders.require(added.id).dueAt!).getDay()).toBe(1);

    await t.tap(boardMsg.messageId, `ri:d:${added.id}`);
    expect(t.memory.reminders.require(added.id).status).toBe("done");
    expect(t.edits.get(boardMsg.messageId)!.html).toContain("0 open");

    // From the done view it comes back
    await t.tap(boardMsg.messageId, "rb:done");
    expect(t.edits.get(boardMsg.messageId)!.html).toContain("chiamare Rossi");
    await t.tap(boardMsg.messageId, `ri:u:${added.id}`);
    expect(t.memory.reminders.require(added.id).status).toBe("pending");
  });

  it("shows multiple categories on cards, filters by any tag and toggles only the selected tag", async () => {
    const t = setup();
    const [task] = await t.board.quickAdd(42, 7, "Comprare dominio domani #produce #urgente #PRODUCE");
    expect(task).toMatchObject({ title: "Comprare dominio", categories: ["Produce", "Urgente"] });
    const card = t.sent.at(-1)!;
    expect(card.html).toContain("#Produce");
    expect(card.html).toContain("#Urgente");
    expect(card.html).not.toContain("📋");
    t.memory.reminders.create({ title: "Altro", categories: ["Produce"] });
    await t.board.syncBoards();
    const pinned = t.sent.at(-1)!;
    expect(pinned.html).toContain("#Urgente");
    const filters = buttons(pinned.keyboard);
    expect(filters.map((b) => b.text)).toContain("Produce 2");
    await t.tap(pinned.messageId, filters.find((b) => b.text === "Urgente 1")!.data);
    expect(t.edits.get(pinned.messageId)!.html).not.toContain("Altro");
    expect(t.edits.get(pinned.messageId)!.html).toContain("#Produce");
    const long = "Città: <test> " + "🌄".repeat(30);
    t.memory.reminders.create({ title: "Altro 2", categories: [long] });
    await t.tap(card.messageId, `ri:l:${task.id}`);
    const choices = buttons(t.edits.get(card.messageId)!.keyboard);
    expect(choices.every((b) => Buffer.byteLength(b.data) <= 64)).toBe(true);
    await t.tap(card.messageId, choices.find((b) => b.text === "✓ Produce")!.data);
    expect(t.memory.reminders.require(task.id).categories).toEqual(["Urgente"]);
    await t.tap(card.messageId, choices.find((b) => b.text.includes("Città"))!.data);
    expect(t.edits.get(card.messageId)!.html).toContain("&lt;test&gt;");
    await t.tap(card.messageId, `ri:Ln:${task.id}`);
    await t.board.consumeInput(42, 7, "#casa #urgente, tempo libero");
    expect(t.memory.reminders.require(task.id).categories).toEqual(["Urgente", long, "Casa", "Tempo libero"]);
    await t.tap(card.messageId, `ri:L:${task.id}:-`);
    expect(t.memory.reminders.require(task.id).categories).toEqual([]);
    expect(t.memory.reminders.list({ category: null })).toHaveLength(1);
    await t.tap(pinned.messageId, "rb:f:all");
    expect(t.edits.get(pinned.messageId)!.html).toContain("Altro");
  });

  it("keeps the project category and topic even with extra hashtags", async () => {
    const t = setup();
    const project = t.codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    await t.board.sendProjectView(42, project, 7);
    await t.tap(t.sent.at(-1)!.messageId, "rb:new");
    await t.board.consumeInput(42, 7, "Test checkout #urgente");
    const [r] = t.memory.reminders.list({ projectId: project.id });
    expect(r.categories).toEqual(["Shop", "Urgente"]);
    expect(t.memory.reminders.list({ category: "#URGENTE" })).toHaveLength(1);
    t.memory.reminders.update(r.id, { categories: ["Urgente"] }, "sync");
    expect(t.memory.reminders.require(r.id).projectId).toBeNull();
    expect(t.memory.reminders.update(r.id, { categories: ["Urgente", "Shop"] }, "sync").projectId).toBe(project.id);
  });

  it("says that the project of an open board was removed, and adds nothing outside it", async () => {
    const t = setup();
    const project = t.codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    await t.board.sendProjectView(42, project, 7);
    await t.tap(t.sent.at(-1)!.messageId, "rb:new");
    t.codex.removeProject("shop");
    await t.board.consumeInput(42, 7, "Test checkout");
    expect(t.sent.at(-1)!.html).toBe("<p>⚠️ Unknown project. It may have been removed.</p>");
    expect(t.memory.reminders.list()).toEqual([]);
  });

  it("an open board says that its project was removed, and the other boards stay up to date", async () => {
    const t = setup();
    const shop = t.codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const demo = t.codex.registerProject({ slug: "demo", rootPath: os.tmpdir() });
    const todo = t.memory.reminders.create({ title: "Fix checkout", projectId: shop.id });
    const open = async (project: typeof shop) => {
      await t.board.sendProjectView(42, project, 7);
      return t.sent.at(-1)!.messageId;
    };
    const [stale, onItem, live] = [await open(shop), await open(shop), await open(demo)];
    await t.tap(onItem, `ri:o:${todo.id}`);
    t.codex.removeProject("shop");
    t.memory.reminders.create({ title: "Write docs", projectId: demo.id });

    await t.board.syncBoards();
    const notice = "<p>This project was removed.</p>";
    expect(t.edits.get(stale)!.html).toBe(notice);
    expect(buttons(t.edits.get(stale)!.keyboard)).toEqual([]);
    expect(t.edits.get(live)!.html).toContain("Write docs");
    for (const button of ["rb:r", "rb:done", "rb:b"]) {
      t.edits.delete(stale);
      // The button itself is answered as usual, without an error
      expect(await t.tap(stale, button)).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(t.edits.get(stale)!.html).toBe(notice);
    }
    // The TODO exists without its project: its own buttons still work
    await t.tap(onItem, `ri:d:${todo.id}`);
    expect(t.memory.reminders.require(todo.id).status).toBe("done");
    expect(t.edits.get(onItem)!.html).toBe(notice);
  });

  it("a new title or a category that it already has does not bring back a cleared project", async () => {
    const t = setup();
    const demo = t.codex.registerProject({ slug: "demo", rootPath: os.tmpdir() });
    const shop = t.codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const { id } = t.memory.reminders.create({ title: "Domain", projectId: demo.id, categories: ["Demo", "Shop"] });
    t.memory.reminders.update(id, { projectId: null });
    const cleared = { projectId: null, listSlug: "shop", categories: ["Shop"] };
    const type = async (button: string, text: string) => {
      await t.tap(5, `ri:${button}:${id}`);
      expect(await t.board.consumeInput(42, 7, text)).toBe(true);
      return t.memory.reminders.require(id);
    };
    expect(await type("e", "Renew the domain")).toMatchObject({ ...cleared, title: "Renew the domain" });
    expect(await type("e", "Renew domain #shop")).toMatchObject({ ...cleared, title: "Renew domain" });
    expect(await type("Ln", "#shop, SHOP")).toMatchObject({ ...cleared, title: "Renew domain" });
    // A new category is a choice of its own, and can still name the project
    expect(await type("e", "Renew #home")).toMatchObject({ title: "Renew", projectId: shop.id, categories: ["Shop", "Home"] });
    t.memory.reminders.update(id, { projectId: null, categories: [] });
    expect(await type("Ln", "#shop")).toMatchObject({ title: "Renew", projectId: shop.id, categories: ["Shop"] });
  });

  it("shows and keeps an older recurrence when another field changes", async () => {
    const t = setup();
    const [r] = await t.board.quickAdd(42, 7, "bollo auto domani alle 9");
    database.sqlite.prepare("UPDATE reminders SET recurrence = 'yearly' WHERE id = ?").run(r.id);
    const cardId = t.sent.at(-1)!.messageId;
    await t.tap(cardId, `ri:e:${r.id}`);
    await t.board.consumeInput(42, 7, "bollo moto");
    expect(t.memory.reminders.require(r.id)).toMatchObject({ title: "bollo moto", recurrence: "yearly" });
    expect(t.edits.get(cardId)!.html).toContain("🔁 yearly");
  });

  it("renames, notes and re-dates through typed answers, and undoes a delete", async () => {
    const t = setup();
    const [r] = await t.board.quickAdd(42, 7, "comprare latte");
    const cardId = t.sent.at(-1)!.messageId;

    await t.tap(cardId, `ri:e:${r.id}`);
    expect(t.port.askText).toHaveBeenCalled();
    expect(await t.board.consumeInput(42, 8, "wrong topic")).toBe(false);
    expect(await t.board.consumeInput(42, 7, "comprare latte e pane #spesa #urgente")).toBe(true);
    expect(await t.board.consumeInput(42, 7, "already answered")).toBe(false);
    expect(t.memory.reminders.require(r.id).categories).toEqual(["Spesa", "Urgente"]);
    expect(t.memory.reminders.require(r.id).title).toBe("comprare latte e pane");
    expect(t.edits.get(cardId)!.html).toContain("comprare latte e pane");

    await t.tap(cardId, `ri:k:${r.id}`);
    await t.board.consumeInput(42, 7, "domani alle 9");
    expect(new Date(t.memory.reminders.require(r.id).dueAt!).getHours()).toBe(9);

    await t.tap(cardId, `ri:x:${r.id}`);
    expect(t.memory.reminders.require(r.id).status).toBe("cancelled");
    expect(buttons(t.edits.get(cardId)!.keyboard).map((b) => b.data)).toContain(`ri:u:${r.id}`);
    await t.tap(cardId, `ri:u:${r.id}`);
    expect(t.memory.reminders.require(r.id).status).toBe("pending");

    // Not a typed answer for the board: left to the bot
    expect(await t.board.consumeInput(42, 7, "ciao")).toBe(false);
  });

  it("changes only what a button or a typed answer is about, with the limits of the shared contract", async () => {
    const t = setup();
    const project = t.codex.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const before = t.memory.reminders.create({
      title: "Stock", notes: "old", dueAt: "2030-01-10T10:00:00Z", projectId: project.id, sourceLabel: "Me",
    });
    const now = () => t.memory.reminders.require(before.id);
    const updatedAt = expect.any(String);
    await t.tap(5, `ri:p:${before.id}`);
    expect(now()).toEqual({ ...before, recurrence: "daily", updatedAt });
    await t.tap(5, `ri:z:${before.id}:30`);
    expect(now()).toEqual({ ...before, recurrence: "daily", dueAt: "2030-01-10T10:30:00.000Z", updatedAt });
    await t.tap(5, `ri:T:${before.id}:none`);
    expect(now()).toEqual({ ...before, recurrence: "daily", dueAt: null, updatedAt });
    await t.tap(5, `ri:n:${before.id}`);
    await t.board.consumeInput(42, 7, "two boxes");
    expect(now()).toEqual({ ...before, recurrence: "daily", dueAt: null, notes: "two boxes", updatedAt });
    await t.tap(5, `ri:n:${before.id}`);
    await t.board.consumeInput(42, 7, "-");
    expect(now()).toEqual({ ...before, recurrence: "daily", dueAt: null, notes: "", updatedAt });

    const same = now();
    const refused = await t.tap(5, `ri:z:${before.id}:999999`);
    expect(refused).toHaveBeenCalledExactlyOnceWith({ text: expect.stringMatching(/^⚠️ minutes: .*525600/) });
    expect(now()).toEqual(same);
  });

  it("keeps the original message out of the log when Telegram refuses its preview (E5)", async () => {
    const lines: string[] = [];
    const t = setup(createLogger("debug", { write: (line) => void lines.push(line) }));
    const chat = t.conv.getOrCreateConversation({ source: "telegram_user", externalId: "123" });
    const { message } = t.conv.appendMessage({ conversationId: chat.id, role: "member", senderName: "Vale", content: "The PIN is 4821" });
    const reminder = t.memory.reminders.create({ title: "Call", sourceConversationId: chat.id, sourceMessageId: message.id });
    const answer = vi.fn(async (other: { text: string; show_alert?: boolean }) => {
      if (!other.show_alert) return true;
      const refused = { ok: false as const, error_code: 400, description: `Bad Request: cannot show "${message.content}"` };
      throw new GrammyError("Call to 'answerCallbackQuery' failed!", refused, "answerCallbackQuery", other);
    });
    await t.board.handleCallback({
      callbackQuery: { data: `ri:msg:${reminder.id}`, message: { message_id: 5 } }, chat: { id: 42 }, answerCallbackQuery: answer,
    } as unknown as Context, 7);
    expect(answer.mock.calls[0][0].text).toContain("4821");
    expect(answer).toHaveBeenLastCalledWith({ text: "⚠️ Something went wrong. Please try again." });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).err).toMatchObject({ type: "GrammyError", method: "answerCallbackQuery", error_code: 400 });
    expect(lines[0]).not.toMatch(/4821|PIN|Vale/);
  });

  it("shows an expected problem, but logs an unexpected one and keeps it private (B3)", async () => {
    const t = setup();
    const log = vi.spyOn(logger, "error");
    const { id } = t.memory.reminders.create({ title: "Pay rent", dueAt: "2030-01-10T10:00:00Z" });
    const type = async (button: string, text: string) => {
      await t.tap(5, `ri:${button}:${id}`);
      await t.board.consumeInput(42, 7, text);
      return t.sent.at(-1)!.html;
    };
    try {
      const failure = new Error("SQLITE_BUSY in /home/me/toro.db");
      const update = vi.spyOn(t.memory.reminders, "update").mockImplementation(() => { throw failure; });
      const general = "⚠️ Something went wrong. Please try again.";
      expect(await type("e", "Pay the rent")).toBe(`<p>${general}</p>`);
      expect(await t.tap(5, `ri:p:${id}`)).toHaveBeenCalledExactlyOnceWith({ text: general });
      const logged = { err: { type: "Error", stack: expect.stringMatching(/^ +at .*reminders\.test/) } };
      expect(log.mock.calls.map(([fields]) => fields)).toEqual([logged, logged]);
      expect(JSON.stringify(log.mock.calls)).not.toContain("toro.db");
      update.mockRestore();
      log.mockClear();

      const unreadable = await type("k", "boh, il PIN è 4821");
      expect(unreadable).toBe("<p>I could not read a date in your answer. Try e.g. <code>ven 15:30</code> or <code>20/12 9</code>.</p>");
      expect(unreadable).not.toMatch(/boh|PIN|4821/);
      await t.tap(5, `ri:e:${id}`);
      database!.sqlite.prepare("DELETE FROM reminders").run();
      await t.board.consumeInput(42, 7, "Pay the rent");
      expect(t.sent.at(-1)!.html).toBe(`<p>⚠️ Reminder not found: ${id}</p>`);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("adds one TODO per line of a pasted list", async () => {
    const t = setup();
    expect(splitTodoLines("- latte\n* pane\n1. uova\n[ ] caffè\n\n")).toEqual(["latte", "pane", "uova", "caffè"]);
    const created = await t.board.quickAdd(42, 7, "latte #spesa\npane #spesa\nchiamare mamma stasera");
    expect(created.map((r) => r.title)).toEqual(["latte", "pane", "chiamare mamma"]);
    expect(created.filter((r) => r.listSlug === "spesa")).toHaveLength(2);
    expect(t.sent.at(-1)!.html).toContain("Added 3 TODOs");
  });

  it("shows that a proposal repeats on its card, on the board and after every edit", async () => {
    const t = setup();
    const propose = (title: string, recurrence?: string) => t.approvals.createPendingAction({
      actionType: "create_reminder", payload: { title, dueAt: null, recurrence, source: "toro" }, previewText: `TODO: ${title}`,
    });
    const action = propose("Pagare affitto", "monthly");
    propose("Comprare latte");
    await t.board.sendProposalCard(action);
    const card = t.sent.at(-1)!;
    expect(card.html).toContain("🔁 every month");
    await t.board.syncBoards();
    const board = t.sent.at(-1)!.html;
    expect(board).toMatch(/Pagare affitto · <i>🔁 every month/);
    expect(board.match(/🔁/g)).toHaveLength(1);

    const preview = () => t.approvals.getAction(action.id)!.previewText;
    await t.tap(card.messageId, `rp:T:${action.id}:mon`);
    expect(preview()).toMatch(/^TODO \(.+Z, repeats monthly\): Pagare affitto$/);
    await t.tap(card.messageId, `rp:e:${action.id}`);
    await t.board.consumeInput(42, 7, "Pagare affitto casa");
    expect(preview()).toMatch(/^TODO \(.+Z, repeats monthly\): Pagare affitto casa$/);
    expect(t.edits.get(card.messageId)!.html).toContain("🔁 every month");
    await t.tap(card.messageId, `rp:T:${action.id}:none`);
    expect(preview()).toBe("TODO (repeats monthly): Pagare affitto casa");
  });

  it("shows TODO proposals to approve, with their date adjustable before adding", async () => {
    const t = setup();
    const action = t.approvals.createPendingAction({
      actionType: "create_reminder",
      payload: { title: "Consegna progetto", dueAt: null, source: "whatsapp", sourceLabel: "WhatsApp · Team" },
      previewText: "TODO: Consegna progetto",
      requestedBy: "triage",
    });
    await t.board.sendProposalCard(action);
    const card = t.sent.at(-1)!;
    expect(card.where).toBe("reminders");
    expect(card.html).toContain("WhatsApp · Team");

    await t.board.syncBoards();
    const boardMsg = t.sent.at(-1)!;
    expect(boardMsg.html).toContain("To approve");

    await t.tap(card.messageId, `rp:T:${action.id}:mon`);
    expect(JSON.parse(t.approvals.getAction(action.id)!.payloadJson).dueAt).not.toBeNull();
    await t.tap(card.messageId, `rp:ok:${action.id}`);
    const added = t.memory.reminders.list({ status: "open" });
    expect(added.map((r) => r.title)).toEqual(["Consegna progetto"]);
    expect(added[0]).toMatchObject({ source: "whatsapp", sourceLabel: "WhatsApp · Team" });
    expect(t.edits.get(card.messageId)!.html).toContain("Added");
  });
});

describe("board view", () => {
  const now = new Date(2026, 11, 17, 14, 20);
  const row = (id: string, title: string, dueAt: string | null) =>
    ({
      id,
      title,
      dueAt,
      notes: "",
      status: "pending",
      recurrence: "none",
      listSlug: null,
      categories: [] as string[],
      source: "me",
      sourceLabel: null,
      contactId: null,
      sourceMessageId: null,
      projectId: null,
      goalId: null,
      sourceConversationId: null,
      notifiedAt: null,
      completedAt: null,
      taskHref: null,
      taskEtag: null,
      taskSyncedHash: null,
      createdAt: "",
      updatedAt: "",
    }) as const;

  it("groups by when, numbers items, and offers only future date presets", () => {
    const { html, keyboard } = renderBoard({
      now,
      reminders: [
        row("rem_a", "Late", new Date(2026, 11, 17, 9).toISOString()),
        row("rem_b", "Tonight", new Date(2026, 11, 17, 21).toISOString()),
        row("rem_c", "Tomorrow", new Date(2026, 11, 18, 9).toISOString()),
        row("rem_d", "Someday <b>", null),
      ],
      proposals: [],
      lists: [{ slug: null, name: "Senza categoria", open: 4 }],
      filter: undefined,
      listName: () => "Toro",
    });
    expect(html.indexOf("Overdue")).toBeLessThan(html.indexOf("Today"));
    expect(html).toContain("No date");
    expect(html).toContain("Someday &lt;b&gt;");
    expect(buttons(keyboard).filter((b) => b.data.startsWith("ri:o:")).map((b) => b.text)).toEqual(["1", "2", "3", "4"]);

    expect(formatDue(new Date(2026, 11, 18, 9).toISOString(), now)).toBe("tomorrow 09:00");
    const late = new Date(2026, 11, 17, 22, 0);
    expect(datePresets(late, null).map((p) => p.code)).not.toContain("t21");
  });
});

describe("reminder tools (MCP and brain)", () => {
  let database: ToroDatabase | undefined;
  afterEach(() => database?.close());

  it("create, list, update, complete, delete and propose TODOs on the same service", async () => {
    database = createDatabase(":memory:");
    const conv = new ConversationService(database);
    const codexService = new CodexService(database, conv, loadConfig({ TORO_DB_PATH: ":memory:" }), logger);
    const memory = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const reminderLists = new ReminderListCatalog(memory.reminders);
    const reminderReader = new ReminderReaderService(database);
    const tools = new Map(
      toTools(withOperations({ memoryService: memory, reminderReader, reminderLists, approvalService, codexService }).reminderOperations)
        .map((t) => [t.name, t])
    );
    expect(tools.has("create_task")).toBe(false);
    const ctx = { source: "mcp" as const, createdPendingActions: [], spawnedCodexTasks: [] };
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(tools.get(name)!.schema.parse(args), ctx);

    const latte = (await call("create_reminder", { title: "Latte", list: "Spesa" })) as { id: string; list: string; due: null; source: string };
    expect(latte).toMatchObject({ list: "Spesa", due: null, source: "mcp" });
    await call("create_reminder", { title: "Dentista", dueAt: "2030-01-10T10:00:00+01:00" });

    expect(((await call("list_reminders", {})) as Array<{ title: string }>).map((r) => r.title)).toEqual(["Dentista", "Latte"]);
    expect(((await call("list_reminders", { where: { categories: { hasSome: ["spesa"] } } })) as Array<{ title: string }>).map((r) => r.title)).toEqual(["Latte"]);
    expect(await call("list_reminder_lists", {})).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: "spesa", open: 1 })])
    );

    await call("update_reminder", { id: latte.id, dueAt: "2030-01-01T09:00:00Z", title: "Latte e pane" });
    expect(memory.reminders.require(latte.id)).toMatchObject({ title: "Latte e pane", dueAt: "2030-01-01T09:00:00.000Z" });
    await call("update_reminder", { id: latte.id, dueAt: null });
    expect(memory.reminders.require(latte.id).dueAt).toBeNull();

    await call("complete_reminder", { id: latte.id });
    expect(((await call("list_reminders", { where: { status: ["done"] } })) as unknown[])).toHaveLength(1);
    await call("reopen_reminder", { id: latte.id });
    await call("delete_reminder", { id: latte.id });
    expect(((await call("list_reminders", { where: { status: ["cancelled"] } })) as unknown[])).toHaveLength(1);

    const project = codexService.registerProject({ slug: "demo", rootPath: os.tmpdir() });
    const chat = { ...ctx, source: "brain" as const, projectScope: { id: project.id, slug: project.slug, rootPath: project.rootPath } };
    const tool = tools.get("create_reminder")!;
    const created = await tool.execute(tool.schema.parse({ title: "Test #città #urgente", categories: ["Casa"] }), chat);
    expect(created).toMatchObject({ title: "Test", categories: ["Demo", "Casa", "Città", "Urgente"], project: "demo" });

    const proposal = (await call("propose_reminder", { title: "Rinnovare dominio", notes: "Scade a gennaio", categories: ["Casa", "Urgente"] })) as { status: string; actionId: string };
    expect(proposal.status).toBe("pending_confirmation");
    expect(JSON.parse(approvalService.getAction(proposal.actionId)!.payloadJson)).toMatchObject({ source: "toro", title: "Rinnovare dominio", categories: ["Casa", "Urgente"] });
  });
});
