import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { ReminderBoardController, type ReminderBoardPort } from "../src/bot/reminder-board.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ReminderListCatalog } from "../src/services/reminder-lists.js";
import { toTools } from "../src/tools/operations.adapter.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const DUE = "2030-01-11T09:00:00.000Z";
let database: ToroDatabase;
let memory: MemoryService;
let codexService: CodexService;
let approvalService: ApprovalService;
let reminderLists: ReminderListCatalog;

beforeEach(() => {
  database = createDatabase(":memory:");
  const logger = createLogger("silent");
  codexService = new CodexService(database, new ConversationService(database), loadConfig({ TORO_DB_PATH: ":memory:" }), logger);
  memory = new MemoryService(database);
  approvalService = new ApprovalService(database);
  reminderLists = new ReminderListCatalog(memory.reminders);
});
afterEach(() => database.close());

/** A proposal with a date, on a board where it is Saturday: "Saturday 10:00" is no longer offered. */
function proposal() {
  const sent: string[] = [];
  const port = {
    ownerChatId: () => "42", getPinnedBoardId: () => null, projectOfThread: () => null,
    sendHtml: async (_chat: unknown, html: string) => sent.push(html),
    editHtml: async () => true, deleteMessage: async () => undefined, askText: async () => 9,
  } as unknown as ReminderBoardPort;
  const board = new ReminderBoardController(withOperations({
    reminderService: memory.reminders, reminderLists, approvalService, codexService, port,
    logger: createLogger("silent"), now: () => new Date(2030, 0, 5, 12),
  }));
  const action = approvalService.createPendingAction({
    actionType: "create_reminder", previewText: "TODO: Exam", payload: { title: "Exam", dueAt: DUE },
  });
  const tap = async (data: string) => {
    const answer = vi.fn(async () => true);
    await board.handleCallback({
      callbackQuery: { data, message: { message_id: 5 } }, chat: { id: 42 }, answerCallbackQuery: answer,
    } as unknown as Context, 7);
    return answer;
  };
  return { board, tap, sent, id: action.id, due: () => JSON.parse(approvalService.getAction(action.id)!.payloadJson).dueAt as string };
}

it("keeps the date of a proposal when the chosen option is no longer offered", async () => {
  const { tap, id, due } = proposal();
  expect(await tap(`rp:T:${id}:sat`)).toHaveBeenCalledWith({ text: "That option expired, pick again" });
  expect(due()).toBe(DUE);
  await tap(`rp:T:${id}:none`);
  expect(due()).toBeNull();
});

it("says so when it cannot read the date typed for a proposal", async () => {
  const { board, tap, sent, id, due } = proposal();
  await tap(`rp:k:${id}`);
  expect(await board.consumeInput(42, 7, "boh, il PIN è 4821")).toBe(true);
  // How to answer, without repeating what he typed (E5)
  expect(sent.at(-1)).toBe("<p>I could not read a date in your answer. Try e.g. <code>ven 15:30</code> or <code>20/12 9</code>.</p>");
  expect(sent.join()).not.toMatch(/boh|PIN|4821/);
  expect(due()).toBe(DUE);
});

it("keeps the project of a reminder when the new one does not exist", async () => {
  const project = codexService.registerProject({ slug: "shop", rootPath: process.cwd() });
  const reminder = memory.reminders.create({ title: "Exam", projectId: project.id });
  const update = toTools(withOperations({ memoryService: memory, reminderLists, approvalService, codexService }).reminderOperations)
    .find((tool) => tool.name === "update_reminder")!;
  const run = (args: object) => update.execute(
    update.schema.parse({ id: reminder.id, ...args }), { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] }
  );
  await expect(run({ projectSlug: "sh0p" })).rejects.toThrow("Unknown project: sh0p");
  expect(memory.reminders.require(reminder.id).projectId).toBe(project.id);
  await run({ title: "Exam 2" });
  expect(memory.reminders.require(reminder.id).projectId).toBe(project.id);
  await run({ projectSlug: null });
  expect(memory.reminders.require(reminder.id).projectId).toBeNull();
});
