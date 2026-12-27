import os from "node:os";
import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { ReminderRow } from "../src/db/schema.js";
import { execute, type AnyOperation, type OperationContext } from "../src/operations/define.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import type { ContactItem } from "../src/services/contact.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ReminderListCatalog } from "../src/services/reminder-lists.js";
import { ReminderReaderService } from "../src/services/reminder-reader.service.js";
import { ReminderInputError, reminderInputFromPayload } from "../src/services/reminder.service.js";
import { SenderContactService } from "../src/services/sender-contact.service.js";
import type { ToolExecutionContext } from "../src/tools/define.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const ANNA = { id: "/book/anna.vcf", fullName: "Anna Bianchi", organization: "", phones: [{ value: "+39 347 1112233", types: [] }] };
const annaJid = "393471112233@s.whatsapp.net";

let database: ToroDatabase;
let t: Awaited<ReturnType<typeof setup>>;
let before: ReminderRow;

async function setup() {
  const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
  const lines: string[] = [];
  const logger = createLogger("info", { write: (line: string) => { lines.push(line); } });
  const cards = vi.fn(async () => [ANNA] as unknown as ContactItem[]);
  const senders = new SenderContactService(database, { allContacts: cards }, logger);
  await senders.refresh();
  const conversationService = new ConversationService(database, senders);
  const memoryService = new MemoryService(database, senders);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const reminderLists = new ReminderListCatalog(memoryService.reminders);
  const services = withOperations({
    conversationService, memoryService, emailService, codexService, approvalService, reminderLists,
    reminderReader: new ReminderReaderService(database),
  });
  const toolRegistry = new ToolRegistry(services);
  const app = createApiServer({
    ...services, config, logger, toolRegistry, aiProvider: {} as never, brainService: {} as never,
  });
  const reminders = memoryService.reminders;
  // The same as in approval-handlers.ts
  approvalService.registerHandler("create_reminder", async (payload) => reminders.create(reminderInputFromPayload(payload)));
  const operations = services.reminderOperations;
  const project = codexService.registerProject({ slug: "demo", rootPath: os.tmpdir() });
  const goal = memoryService.createGoal({ title: "Move house" });
  const chat = conversationService.getOrCreateConversation({ source: "whatsapp", externalId: annaJid, title: "Anna" });
  const message = conversationService.appendMessage({
    conversationId: chat.id, role: "member", senderId: annaJid, content: "Send me the report",
  }).message;

  const send = async (method: InjectOptions["method"], url: string, payload?: object) => {
    const res = await app.inject({ method, url, ...(payload && { payload }) });
    return { status: res.statusCode, body: res.json() };
  };
  const invoke = (name: string, args: Record<string, unknown>, ctx: Partial<ToolExecutionContext> = {}) =>
    toolRegistry.invoke(name, args, { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [], ...ctx });
  /** The data of a tool call that must succeed. */
  const tool = async (name: string, args: Record<string, unknown>, ctx?: Partial<ToolExecutionContext>) => {
    const result = await invoke(name, args, ctx);
    expect(result).toMatchObject({ ok: true });
    return (result as { data: any }).data;
  };
  const scope = { id: project.id, slug: project.slug, rootPath: project.rootPath };
  return {
    app, send, invoke, tool, toolRegistry, operations, reminders, approvalService, codexService, cards, project, scope, goal, chat, message,
    logged: () => lines.join(""),
  };
}

beforeEach(async () => {
  database = createDatabase(":memory:");
  t = await setup();
  before = t.reminders.create({
    title: "Call", notes: "n", dueAt: "2030-01-10T10:00:00Z", recurrence: "weekly", projectId: t.project.id, goalId: t.goal.id,
  });
});
afterEach(async () => {
  await t.app.close();
  database.close();
});

const payloadOf = (id: string) => JSON.parse(t.approvalService.getAction(id)!.payloadJson);

const direct = (operation: AnyOperation, input: object, ctx: Partial<OperationContext> = {}) =>
  execute(operation, input, { source: "telegram", createdPendingActions: [], ...ctx });

/** Refused by every tool caller and by `execute`, without touching a reminder or an approval. */
async function refusesEverywhere(name: string, operation: AnyOperation, input: Record<string, unknown>) {
  for (const source of ["mcp", "brain", "api"] as const) {
    const createdPendingActions: never[] = [];
    const result = await t.invoke(name, input, { source, createdPendingActions });
    expect(result).toMatchObject({ ok: false, error: expect.any(String) });
    expect((result as { error: string }).error).not.toContain("FOREIGN KEY");
    expect(createdPendingActions).toEqual([]);
  }
  await expect(direct(operation, input)).rejects.toMatchObject({ statusCode: 400 });
  expect(t.reminders.list()).toEqual([before]);
  expect(t.approvalService.listPendingActions()).toEqual([]);
}

/** Never valid, whether a reminder is new, proposed or changed. */
const BAD_FIELDS: Record<string, unknown>[] = [
  { recurrence: "yearly" }, { recurrence: null }, { projectSlug: "typo" }, { projectSlug: "" }, { title: " " }, { title: null },
  { dueAt: "tomorrow" }, { dueAt: "" }, { dueAt: "2030-01-01" }, { dueAt: "2030-01-01T10:00:00" }, { list: "" }, { categories: "Home" },
  { notes: null }, { contactId: ANNA.id }, { status: "done" },
  // The names before the migration (V3)
  { due_at: null }, { project_slug: "demo" }, { goal_id: null }, { source_message_id: "x" },
];

describe("bad input is refused by REST, tools and direct calls, and changes nothing (V1)", () => {
  it.each([...BAD_FIELDS, { goalId: "goal_missing" }, { sourceMessageId: "x" }, { reminder_id: "x" }])("update %j", async (bad) => {
    const rest = await t.send("PATCH", `/api/reminders/${before.id}`, { notes: "changed", ...bad });
    expect(rest).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    expect(rest.body.error).not.toContain("FOREIGN KEY");
    await refusesEverywhere("update_reminder", t.operations.update, { id: before.id, notes: "changed", ...bad });
  });

  it.each([...BAD_FIELDS, { goalId: "goal_missing" }, { sourceMessageId: "msg_missing" }, { id: "rem_x" }])("create %j", async (bad) => {
    const rest = await t.send("POST", "/api/reminders", { title: "New", ...bad });
    expect(rest).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    expect(rest.body.error).not.toContain("FOREIGN KEY");
    await refusesEverywhere("create_reminder", t.operations.create, { title: "New", ...bad });
  });

  it.each([...BAD_FIELDS, { goalId: "goal_missing" }, { sourceMessageId: "msg_missing" }])("propose %j", async (bad) => {
    await refusesEverywhere("propose_reminder", t.operations.propose, { title: "New", ...bad });
  });

  it.each([
    { status: "late" }, { projectSlug: "typo" }, { projectSlug: "" }, { contactId: "/book/typo.vcf" }, { dueBefore: "tomorrow" },
    { limit: 0 }, { limit: 1.5 }, { query: "x" }, { contact_id: ANNA.id }, { due_before: "2030-01-01T00:00:00Z" },
  ])("list %j", async (bad) => {
    const rest = await t.send("GET", `/api/reminders?${new URLSearchParams(Object.entries(bad).map(([k, v]) => [k, String(v)]))}`);
    expect(rest).toMatchObject({ status: 400, body: { error: expect.any(String) } });
    await refusesEverywhere("list_reminders", t.operations.list, bad);
  });

  it.each([{ minutes: -5 }, { minutes: 0 }, { minutes: "15" }, { minutes: 525_601 }, { until: "later" }, { until: "" }, { until: null }])(
    "snooze %j",
    async (bad) => {
      expect((await t.send("POST", `/api/reminders/${before.id}/snooze`, bad)).status).toBe(400);
      await refusesEverywhere("snooze_reminder", t.operations.snooze, { id: before.id, ...bad });
    }
  );

  it("an unknown or missing reminder id", async () => {
    for (const key of ["update", "complete", "reopen", "snooze", "delete"] as const) {
      const operation: AnyOperation = t.operations[key];
      expect(await t.invoke(operation.name, { id: "rem_missing" })).toEqual({ ok: false, error: "Reminder not found: rem_missing" });
      await expect(direct(operation, { id: "rem_missing" })).rejects.toMatchObject({ statusCode: 404 });
      await expect(direct(operation, {})).rejects.toMatchObject({ statusCode: 400 });
      expect(await t.invoke(operation.name, { reminder_id: before.id })).toMatchObject({ ok: false });
    }
    expect(t.reminders.list()).toEqual([before]);
  });

  it("repeats an unknown project only when it looks like a slug (E5)", async () => {
    const secret = "Anna's private message";
    for (const [projectSlug, error] of [
      ["sh0p", "Unknown project: sh0p"], ["My_app-2", "Unknown project: My_app-2"], [secret, "Unknown project."], ["x".repeat(33), "Unknown project."],
    ]) {
      const refused = { status: 400, body: { error } };
      expect(await t.send("GET", `/api/reminders?${new URLSearchParams({ projectSlug })}`)).toEqual(refused);
      expect(await t.send("POST", "/api/reminders", { title: "New", projectSlug })).toEqual(refused);
      expect(await t.send("PATCH", `/api/reminders/${before.id}`, { projectSlug })).toEqual(refused);
      for (const [operation, input] of [
        [t.operations.list, {}], [t.operations.create, { title: "New" }], [t.operations.propose, { title: "New" }],
        [t.operations.update, { id: before.id }],
      ] as [AnyOperation, object][]) {
        expect(await t.invoke(operation.name, { ...input, projectSlug })).toEqual({ ok: false, error });
        await expect(direct(operation, { ...input, projectSlug })).rejects.toMatchObject({ message: error, statusCode: 400 });
      }
    }
    expect(t.reminders.list()).toEqual([before]);
  });

  it("no log keeps what a refused request carried, and the answer still says what was wrong (E5)", async () => {
    const id = "Anna's private message";
    const unknown = `/api/reminders/${encodeURIComponent(id)}`;
    const project = { status: 400, body: { error: "Unknown project: hunter2" } };
    const missing = { status: 404, body: { error: `Reminder not found: ${id}` } };
    const requests = [
      ["GET", "/api/reminders?projectSlug=hunter2", undefined, "/api/reminders", project],
      ["POST", "/api/reminders", { title: "New", projectSlug: "hunter2" }, "/api/reminders", project],
      ["PATCH", `/api/reminders/${before.id}`, { projectSlug: "hunter2" }, "/api/reminders/:id", project],
      ["GET", unknown, undefined, "/api/reminders/:id", missing],
      ["PATCH", unknown, { title: "x" }, "/api/reminders/:id", missing],
      ["DELETE", unknown, undefined, "/api/reminders/:id", missing],
      ["POST", `${unknown}/complete`, undefined, "/api/reminders/:id/complete", missing],
      ["POST", `${unknown}/snooze`, undefined, "/api/reminders/:id/snooze", missing],
      ["PATCH", `/api/reminders/${before.id}`, { hunter2: id }, "/api/reminders/:id", { status: 400, body: {
        error: "input: Unrecognized key(s) in object. Allowed fields: title, dueAt, notes, recurrence, categories, list, projectSlug, goalId, id",
        issues: [{ code: "unrecognized_keys", keys: ["[redacted]"], path: [], message: "Unrecognized key(s) in object" }],
      } }],
    ] as const;
    for (const [method, url, body, , answer] of requests) expect(await t.send(method, url, body)).toEqual(answer);
    expect(t.logged()).not.toMatch(/hunter2|Anna|private/);
    expect(t.logged().trim().split("\n").map((line) => JSON.parse(line))).toEqual(requests.map(([, , , route, { status }]) =>
      expect.objectContaining({ msg: "HTTP API error", statusCode: status, route, err: { type: expect.any(String), stack: expect.stringContaining(" at ") } })));
    expect(t.reminders.list()).toEqual([before]);
  });

  it("names the accepted fields, and repeats neither the unknown name nor its value", async () => {
    const { body } = await t.send("PATCH", `/api/reminders/${before.id}`, { sk_secret: "hunter2" });
    expect(body.error).toContain("Allowed fields: title, dueAt, notes, recurrence, categories, list, projectSlug, goalId, id");
    expect(JSON.stringify(body)).not.toMatch(/sk_secret|hunter2/);
  });
});

// The format allows any two digits, so only reading the date tells
describe.each(["2030-05-01T09:00:00+25:00", "2030-05-01T09:00:00+02:99"])("a date with the impossible offset of %s", (date) => {
  it("is refused before anything is saved or proposed", async () => {
    const error = `Invalid date-time: ${date}`;
    const { id } = before;
    for (const [name, args] of [
      ["propose_reminder", { title: "x", dueAt: date }], ["create_reminder", { title: "x", dueAt: date }],
      ["update_reminder", { id, dueAt: date }], ["snooze_reminder", { id, until: date }], ["list_reminders", { where: { dueAt: { lt: date } } }],
    ] as const) {
      expect([name, await t.invoke(name, args)]).toEqual([name, { ok: false, error }]);
    }
    await expect(direct(t.operations.propose, { title: "x", dueAt: date })).rejects.toMatchObject({ statusCode: 400 });
    const answer = { status: 400, body: { error } };
    expect(await t.send("POST", "/api/reminders", { title: "x", dueAt: date })).toMatchObject(answer);
    expect(await t.send("PATCH", `/api/reminders/${id}`, { dueAt: date })).toMatchObject(answer);
    expect(await t.send("POST", `/api/reminders/${id}/snooze`, { until: date })).toMatchObject(answer);
    expect(await t.send("GET", `/api/reminders?dueBefore=${encodeURIComponent(date)}`)).toMatchObject(answer);
    expect(t.reminders.list()).toEqual([before]);
    expect(t.approvalService.listPendingActions()).toEqual([]);
  });
});

describe("an update changes only what was sent (V2)", () => {
  const other = {
    title: "Phone", notes: "", dueAt: "2031-02-03T04:05:06.000Z", recurrence: "none", categories: ["Demo", "Home"],
  };
  it.each(Object.entries(other))("%s", async (key, value) => {
    const same = { ...before, [key]: value, updatedAt: expect.any(String) };
    expect(await t.send("PATCH", `/api/reminders/${before.id}`, { [key]: value })).toEqual({ status: 200, body: same });
    expect(t.reminders.require(before.id)).toEqual(same);
  });

  it("null clears the date, the goal, the project and the category", async () => {
    const url = `/api/reminders/${before.id}`;
    const updatedAt = expect.any(String);
    expect((await t.send("PATCH", url, { dueAt: null })).body).toEqual({ ...before, dueAt: null, updatedAt });
    expect((await t.send("PATCH", url, { goalId: null })).body).toEqual({ ...before, dueAt: null, goalId: null, updatedAt });
    const cleared = { ...before, dueAt: null, goalId: null, projectId: null, listSlug: null, categories: [], updatedAt };
    expect((await t.send("PATCH", url, { projectSlug: null })).body).toEqual(cleared);
    expect((await t.send("PATCH", url, { list: "Home" })).body).toEqual({ ...cleared, listSlug: "home", categories: ["Home"] });
    expect((await t.send("PATCH", url, { list: null })).body).toEqual(cleared);
    expect((await t.send("PATCH", url, { goalId: t.goal.id, projectSlug: "demo" })).body)
      .toEqual({ ...before, dueAt: null, updatedAt });
  });

  it.each([
    ["REST", (id: string, change: object) => t.send("PATCH", `/api/reminders/${id}`, change)],
    ["a tool", (id: string, change: object) => t.tool("update_reminder", { id, ...change })],
    ["Telegram", (id: string, change: object) => direct(t.operations.update, { id, ...change })],
  ] as const)("a cleared project is not replaced by another category that names one (%s)", async (_, change) => {
    const shop = t.codexService.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const { id } = t.reminders.create({ title: "Domain", categories: ["Demo", "Shop"], projectId: t.project.id });
    await change(id, { projectSlug: null });
    const cleared = { projectId: null, listSlug: "shop", categories: ["Shop"] };
    expect(t.reminders.require(id)).toMatchObject(cleared);
    await change(id, { title: "Renew the domain" });
    expect(t.reminders.require(id)).toMatchObject({ ...cleared, title: "Renew the domain" });
    await change(id, { projectSlug: null, categories: ["Shop", "Home"] });
    expect(t.reminders.require(id)).toMatchObject({ ...cleared, categories: ["Shop", "Home"] });
    // Without the project field, the categories still choose it
    await change(id, { categories: ["Shop"] });
    expect(t.reminders.require(id)).toMatchObject({ projectId: shop.id, listSlug: "project-shop" });
  });

  it("a title with a hashtag from the brain does not bring back a cleared project unless the tag is new", async () => {
    const shop = t.codexService.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const { id } = t.reminders.create({ title: "Domain", categories: ["Demo", "Shop"], projectId: t.project.id });
    t.reminders.update(id, { projectId: null });
    const change = async (fields: object) => {
      await t.tool("update_reminder", { id, ...fields }, { source: "brain" });
      return t.reminders.require(id);
    };
    const cleared = { projectId: null, listSlug: "shop", categories: ["Shop"] };
    expect(await change({ title: "Renew #shop" })).toMatchObject({ ...cleared, title: "Renew" });
    expect(await change({ title: "See https://example.test/#dns" })).toMatchObject({ ...cleared, title: "See https://example.test/#dns" });
    expect(await change({ title: "Renew #home", projectSlug: null })).toMatchObject({ projectId: null, categories: ["Shop", "Home"] });
    // A list of categories in the call, or a new tag, is a choice and can still name the project
    expect(await change({ title: "Renew #shop", categories: ["Shop"] })).toMatchObject({ projectId: shop.id, categories: ["Shop"] });
    t.reminders.update(id, { projectId: null, categories: ["Shop"] });
    expect(await change({ title: "Renew #home" })).toMatchObject({ title: "Renew", projectId: shop.id, categories: ["Shop", "Home"] });
  });

  it("an older recurrence that Toro no longer offers stays until another one is chosen", async () => {
    database.sqlite.prepare("UPDATE reminders SET recurrence = 'yearly' WHERE id = ?").run(before.id);
    const patch = (change: object) => t.send("PATCH", `/api/reminders/${before.id}`, change);
    expect(await patch({ notes: "online" })).toMatchObject({ status: 200, body: { notes: "online", recurrence: "yearly" } });
    await t.tool("update_reminder", { id: before.id, title: "Car tax", dueAt: "2030-02-01T09:00:00Z" });
    expect(t.reminders.require(before.id)).toMatchObject({ title: "Car tax", recurrence: "yearly" });
    expect(await patch({ recurrence: "yearly" })).toMatchObject({ status: 400 });
    expect(await patch({ recurrence: "monthly" })).toMatchObject({ status: 200, body: { recurrence: "monthly" } });
  });

  it("a new reminder has no project to clear, so its category can still name one", async () => {
    const input = { title: "Domain", categories: ["Demo"], projectSlug: null };
    expect((await t.send("POST", "/api/reminders", input)).body).toMatchObject({ projectId: t.project.id, categories: ["Demo"] });
    expect(await t.tool("create_reminder", input)).toMatchObject({ project: "demo" });
  });

  it("the same through a tool, and an empty change changes nothing", async () => {
    await t.tool("update_reminder", { id: before.id });
    expect(t.reminders.require(before.id)).toEqual({ ...before, updatedAt: expect.any(String) });
    await t.tool("update_reminder", { id: before.id, dueAt: null, goalId: null, projectSlug: null });
    expect(t.reminders.require(before.id)).toMatchObject({ title: "Call", notes: "n", recurrence: "weekly", dueAt: null, goalId: null, projectId: null });
  });

  it("the id in the path wins over one in the body", async () => {
    const other = t.reminders.create({ title: "Other" });
    await t.send("PATCH", `/api/reminders/${before.id}`, { id: other.id, title: "Phone" });
    expect(t.reminders.require(before.id).title).toBe("Phone");
    expect(t.reminders.require(other.id).title).toBe("Other");
  });
});

describe("lists", () => {
  it("are cut for models only: the Android list grows by 100 rows at a time", async () => {
    for (let i = 0; i < 210; i++) t.reminders.create({ title: `r${i}` });
    const rest = async (query: string) => (await t.send("GET", `/api/reminders${query}`)).body.length;
    expect([await rest("?limit=501"), await rest("?limit=201"), await rest("")]).toEqual([211, 201, 100]);
    for (const source of ["mcp", "brain", "api"] as const) {
      expect(await t.tool("list_reminders", { limit: 200 }, { source })).toHaveLength(200);
      expect(await t.invoke("list_reminders", { limit: 201 }, { source })).toMatchObject({ ok: false });
      expect(await t.tool("list_reminders", {}, { source })).toHaveLength(50);
    }
    // A Custom GPT: the same source as REST, but a model reads it
    expect((await t.send("POST", "/api/tools/list_reminders", {})).body.data).toHaveLength(50);
    expect((await t.send("POST", "/api/tools/list_reminders", { limit: 200 })).body.data).toHaveLength(200);
    expect(await direct(t.operations.listRows, { limit: 501 })).toHaveLength(211);
  });

  it("filter by every status, date and text over REST and tools", async () => {
    const plain = t.reminders.create({ title: "Milk", categories: ["Spesa"] });
    const done = t.reminders.create({ title: "Done" });
    const gone = t.reminders.create({ title: "Gone" });
    t.reminders.complete(done.id);
    t.reminders.delete(gone.id);
    const spesa = { where: { open: true, categories: { hasSome: ["spesa"] } } };
    for (const [filter, input, ids] of [
      [{}, {}, [before.id, plain.id]],
      [{ status: "done" }, { where: { status: ["done"] } }, [done.id]],
      [{ status: "deleted" }, { where: { status: ["cancelled"] } }, [gone.id]],
      [{ status: "cancelled" }, { where: { status: ["cancelled"] } }, [gone.id]],
      [{ status: "pending" }, { where: { status: ["pending"] } }, [before.id, plain.id]],
      [{ status: "notified" }, { where: { status: ["notified"] } }, []],
      [{ dated: true }, { where: { open: true, dueAt: { isNull: false } } }, [before.id]],
      [{ dated: false }, { where: { open: true, dueAt: { isNull: true } } }, [plain.id]],
      [{ dueBefore: "2030-01-11T00:00:00Z" }, { where: { open: true, dueAt: { lt: "2030-01-11T00:00:00Z" } } }, [before.id]],
      [{ q: "MIL" }, { where: { open: true, text: "MIL" } }, [plain.id]],
      [{ category: "spesa" }, spesa, [plain.id]], [{ list: "Spesa" }, spesa, [plain.id]],
      [{ projectSlug: "demo" }, { projectSlug: "demo" }, [before.id]],
    ] as [Record<string, string | boolean>, Record<string, unknown>, string[]][]) {
      const query = new URLSearchParams(Object.entries(filter).map(([k, v]) => [k, String(v)]));
      const idsOf = (rows: { id: string }[]) => ({ filter, ids: rows.map((r) => r.id) });
      expect(idsOf((await t.send("GET", `/api/reminders?${query}`)).body)).toEqual({ filter, ids });
      expect(idsOf(await t.tool("list_reminders", input))).toEqual({ filter, ids });
    }
    expect((await t.send("GET", "/api/reminders?status=all")).body).toHaveLength(4);
    expect(await t.tool("list_reminders", { where: {} })).toHaveLength(4);
  });

  it("find a contact added a moment ago, and refuse one that nobody knows", async () => {
    const reminder = await t.tool("create_reminder", { title: "Report", sourceMessageId: t.message.id });
    expect(reminder).toMatchObject({ contactId: ANNA.id });
    expect(await t.tool("list_reminders", { contactId: ANNA.id })).toMatchObject([{ id: reminder.id }]);
    const bob = { ...ANNA, id: "/book/bob.vcf", fullName: "Bob", phones: [] };
    t.cards.mockResolvedValue([ANNA, bob] as never);
    expect(await t.send("GET", `/api/reminders?contactId=${encodeURIComponent(bob.id)}`)).toEqual({ status: 200, body: [] });
    expect(await t.send("GET", "/api/reminders?contactId=typo"))
      .toEqual({ status: 400, body: { error: "Unknown contact. Use an id from search_contacts." } });
  });

  it("say that a contact cannot be checked instead of answering with an empty list", async () => {
    t.reminders.create({ title: "Old", contactId: "/book/deleted.vcf" });
    t.cards.mockRejectedValue(new Error("connect ECONNREFUSED https://dav.example/private"));
    const error = "The address book cannot be reached, so this contact cannot be checked.";
    expect(await t.send("GET", "/api/reminders?contactId=typo")).toEqual({ status: 503, body: { error } });
    for (const source of ["mcp", "brain", "api"] as const) {
      expect(await t.invoke("list_reminders", { contactId: "typo" }, { source })).toEqual({ ok: false, error });
    }
    await expect(direct(t.operations.list, { contactId: "typo" })).rejects.toMatchObject({ statusCode: 503 });
    // Saved on a reminder: no address book needed
    expect(await t.tool("list_reminders", { contactId: "/book/deleted.vcf" })).toMatchObject([{ title: "Old" }]);
  });
});

describe("who creates it", () => {
  it("sets the source, and turns hashtags into categories only for the brain (O6)", async () => {
    const input = { title: "Fix #bug", categories: ["Work"] };
    const rows = async (id: string) => t.reminders.require(id);
    expect(await rows((await t.tool("create_reminder", input, { source: "mcp" })).id))
      .toMatchObject({ title: "Fix #bug", categories: ["Work"], source: "mcp" });
    expect(await rows((await t.tool("create_reminder", input, { source: "api" })).id))
      .toMatchObject({ title: "Fix #bug", categories: ["Work"], source: "api" });
    expect((await t.send("POST", "/api/reminders", input)).body).toMatchObject({ title: "Fix #bug", categories: ["Work"], source: "api" });
    expect(await direct(t.operations.create, input)).toMatchObject({ title: "Fix #bug", categories: ["Work"], source: "me" });
    const brain = await t.tool("create_reminder", input, { source: "brain", conversationId: t.chat.id });
    expect(await rows(brain.id))
      .toMatchObject({ title: "Fix", categories: ["Work", "Bug"], source: "me", sourceConversationId: t.chat.id });
    await t.tool("update_reminder", { id: brain.id, title: "Fix #today" }, { source: "brain" });
    expect(await rows(brain.id)).toMatchObject({ title: "Fix", categories: ["Work", "Bug", "Today"] });
    await t.tool("update_reminder", { id: brain.id, title: "Fix #later" }, { source: "mcp" });
    expect(await rows(brain.id)).toMatchObject({ title: "Fix #later", categories: ["Work", "Bug", "Today"] });
  });

  it("uses the active project only when none is given", async () => {
    const ctx = { source: "brain" as const, projectScope: t.scope };
    const other = t.codexService.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    expect(await t.tool("create_reminder", { title: "In" }, ctx)).toMatchObject({ project: "demo" });
    expect(await t.tool("create_reminder", { title: "Named", projectSlug: "shop" }, ctx)).toMatchObject({ project: "shop" });
    expect(payloadOf((await t.tool("propose_reminder", { title: "Named", projectSlug: "shop" }, ctx)).actionId).projectId).toBe(other.id);
    // Without a project mode, null and an absent project mean the same
    expect(await t.tool("create_reminder", { title: "Out", projectSlug: null })).not.toHaveProperty("project");
    expect(payloadOf((await t.tool("propose_reminder", { title: "Out", projectSlug: null })).actionId).projectId).toBeNull();
    const titles = async (args: object) => (await t.tool("list_reminders", { ...args }, ctx)).map((r: { title: string }) => r.title).sort();
    expect(await titles({})).toEqual(["Call", "In"]);
    // An update never moves a reminder into the active project
    const out = t.reminders.list({ query: "Out" })[0];
    await t.tool("update_reminder", { id: out.id, notes: "x" }, ctx);
    expect(t.reminders.require(out.id).projectId).toBeNull();
  });

  it("cannot leave the active project with an explicit null (P4)", async () => {
    const ctx = { source: "brain" as const, projectScope: t.scope };
    const message = "This chat works on the project demo. Leave projectSlug out, or name another project.";
    for (const key of ["create", "propose"] as const) {
      const operation: AnyOperation = t.operations[key];
      const createdPendingActions: never[] = [];
      expect(await t.invoke(operation.name, { title: "Out", projectSlug: null }, { ...ctx, createdPendingActions }))
        .toEqual({ ok: false, error: message });
      expect(createdPendingActions).toEqual([]);
      await expect(direct(operation, { title: "Out", projectSlug: null }, ctx)).rejects.toMatchObject({ statusCode: 400, message });
    }
    expect(t.reminders.list()).toEqual([before]);
    expect(t.approvalService.listPendingActions()).toEqual([]);
    // Taking an existing reminder out of its project was always possible
    await t.tool("update_reminder", { id: before.id, projectSlug: null }, ctx);
    expect(t.reminders.require(before.id).projectId).toBeNull();
  });

  it("is told when the active project was removed during the turn (O7)", async () => {
    const ctx = { source: "brain" as const, projectScope: t.scope };
    t.codexService.removeProject("demo");
    const unlinked = t.reminders.list();
    const error = "Unknown project. It may have been removed.";
    for (const [name, args] of [
      ["list_reminders", {}], ["create_reminder", { title: "x", categories: ["Demo"] }], ["propose_reminder", { title: "x" }],
    ] as const) {
      expect(await t.invoke(name, args, ctx)).toEqual({ ok: false, error });
    }
    expect(t.reminders.list()).toEqual(unlinked);
    expect(t.approvalService.listPendingActions()).toEqual([]);
    // A direct caller gets the error class of the service (E2)
    for (const [operation, input] of [
      [t.operations.list, {}], [t.operations.create, { title: "x" }], [t.operations.propose, { title: "x" }],
    ] as [AnyOperation, object][]) {
      const failure = await direct(operation, input, { projectScope: t.scope }).catch((err) => err);
      expect(failure).toBeInstanceOf(ReminderInputError);
      expect(failure).toMatchObject({ name: "ReminderInputError", statusCode: 400 });
    }
    // The service gives every caller the same answer (D2)
    expect(() => t.reminders.create({ title: "x", projectId: t.project.id })).toThrow(error);
    expect(() => t.reminders.update(before.id, { title: "x", projectId: t.project.id })).toThrow(error);
    expect(t.reminders.list()).toEqual(unlinked);
  });
});

describe("proposals", () => {
  it("wait for an approval and keep every field until then", async () => {
    const createdPendingActions: OperationContext["createdPendingActions"] = [];
    const input = {
      title: "Send the report", dueAt: "2030-05-01T09:00:00+02:00", notes: "Anna asked", recurrence: "monthly",
      categories: ["Work"], projectSlug: "demo", sourceMessageId: t.message.id,
    };
    const answer = await t.tool("propose_reminder", input, { createdPendingActions });
    expect(answer).toEqual({
      status: "pending_confirmation", actionId: createdPendingActions[0].id,
      preview: "TODO (2030-05-01T09:00:00+02:00, repeats monthly): Send the report · WhatsApp · Anna Bianchi",
    });
    const action = t.approvalService.getAction(answer.actionId)!;
    expect(action).toMatchObject({
      actionType: "create_reminder", status: "pending", requestedBy: "mcp", projectId: t.project.id, sourceConversationId: t.chat.id,
    });
    const days = (Date.parse(action.expiresAt!) - Date.parse(action.createdAt)) / 86_400_000;
    expect(days).toBeCloseTo(7, 2);
    // Stored: approvals that already wait must stay readable (D8)
    expect(payloadOf(action.id)).toEqual({
      title: "Send the report", dueAt: "2030-05-01T09:00:00+02:00", notes: "Anna asked", recurrence: "monthly", categories: ["Work"],
      listSlug: null, projectId: t.project.id, source: "whatsapp", sourceLabel: "WhatsApp · Anna Bianchi",
      sourceConversationId: t.chat.id, sourceMessageId: t.message.id, contactId: ANNA.id,
    });
    expect(t.reminders.list()).toEqual([before]);

    expect(await t.approvalService.approveAction(action.id)).toMatchObject({ executed: true });
    expect(t.reminders.list({ query: "report" })).toMatchObject([{
      title: "Send the report", dueAt: "2030-05-01T07:00:00.000Z", notes: "Anna asked", recurrence: "monthly", categories: ["Demo", "Work"],
      projectId: t.project.id, source: "whatsapp", contactId: ANNA.id, sourceMessageId: t.message.id, sourceConversationId: t.chat.id,
    }]);
  });

  it("say how often they repeat, and nothing more when they do not", async () => {
    const dueAt = "2030-05-01T09:00:00Z";
    const previews = [];
    for (const input of [{}, { dueAt }, { recurrence: "none", dueAt }, { recurrence: "daily", dueAt }, { recurrence: "weekly" }]) {
      previews.push((await t.tool("propose_reminder", { title: "Water", ...input })).preview);
    }
    expect(previews).toEqual([
      "TODO: Water", `TODO (${dueAt}): Water`, `TODO (${dueAt}): Water`, `TODO (${dueAt}, repeats daily): Water`, "TODO (repeats weekly): Water",
    ]);
  });

  it("record who asked, and take the active project and hashtags like a new reminder", async () => {
    for (const [source, requestedBy] of [["mcp", "mcp"], ["api", "api"], ["brain", "brain"]] as const) {
      const { actionId } = await t.tool("propose_reminder", { title: "Buy #milk" }, { source });
      expect(t.approvalService.getAction(actionId)).toMatchObject({ requestedBy, projectId: null });
      expect(payloadOf(actionId)).toEqual({
        ...(source === "brain" ? { title: "Buy", categories: ["Milk"] } : { title: "Buy #milk" }),
        dueAt: null, notes: "", listSlug: null, projectId: null, source: "toro", sourceLabel: "Toro", sourceConversationId: null,
      });
    }
    const ctx = { source: "brain" as const, projectScope: t.scope };
    const scoped = await t.tool("propose_reminder", { title: "In" }, ctx);
    expect(payloadOf(scoped.actionId).projectId).toBe(t.project.id);
  });

  it("fail with a reason when their project was removed, instead of losing it", async () => {
    const { actionId } = await t.tool("propose_reminder", { title: "Report", projectSlug: "demo", sourceMessageId: t.message.id });
    t.codexService.removeProject("demo");
    expect(await t.approvalService.approveAction(actionId))
      .toMatchObject({ executed: false, error: "Unknown project. It may have been removed.", action: { status: "failed" } });
    expect(t.reminders.list({ query: "Report" })).toEqual([]);
  });

  it("outlive the message they come from, which is kept on purpose", async () => {
    const { actionId } = await t.tool("propose_reminder", { title: "Report", projectSlug: "demo", sourceMessageId: t.message.id });
    database.sqlite.prepare("DELETE FROM messages").run();
    expect(await t.approvalService.approveAction(actionId)).toMatchObject({ executed: true });
    expect(t.reminders.list({ query: "Report" })).toMatchObject([{
      projectId: t.project.id, contactId: ANNA.id, sourceMessageId: null, sourceConversationId: t.chat.id,
    }]);
  });

  it("saved before the migration can still be approved", async () => {
    const { id } = t.approvalService.createPendingAction({
      actionType: "create_reminder", previewText: "TODO: Old",
      payload: { title: "Old", categories: ["Work"], dueAt: "2030-01-01", notes: "", listSlug: null, projectId: null, source: "toro", sourceLabel: "Toro", sourceConversationId: null },
    });
    expect(await t.approvalService.approveAction(id)).toMatchObject({ executed: true });
    expect(t.reminders.list({ query: "Old" })).toMatchObject([{ dueAt: "2030-01-01T00:00:00.000Z", recurrence: "none", source: "toro" }]);
  });
});

describe("permissions and exposure stay as they were (V5)", () => {
  it("kinds, tools and routes", async () => {
    const kinds = Object.fromEntries(t.toolRegistry.listTools().filter((x) => /remind/.test(x.name)).map((x) => [x.name, x.kind]));
    expect(kinds).toEqual({
      list_reminders: "read", list_reminder_lists: "read", create_reminder: "safe_write", propose_reminder: "permission_required",
      update_reminder: "safe_write", complete_reminder: "safe_write", reopen_reminder: "safe_write", snooze_reminder: "safe_write",
      delete_reminder: "safe_write",
    });
    for (const name of Object.keys(kinds)) {
      const tool = t.toolRegistry.getTool(name)!;
      expect([tool.category, tool.hideFromBrain, tool.brainOnly]).toEqual(["second_brain", undefined, undefined]);
    }
    expect(Object.values(t.operations).filter((o) => !("http" in o)).map((o) => o.name)).toEqual(["list_reminders", "propose_reminder"]);
    expect(await t.invoke("get_reminder", { id: before.id })).toMatchObject({ ok: false });
    expect(await t.invoke("list_reminder_categories", {})).toMatchObject({ ok: false });
  });

  it("an MCP client cannot approve what it proposed", async () => {
    const { actionId } = await t.tool("propose_reminder", { title: "Pay" });
    expect(await t.invoke("approve_pending_action", { action_id: actionId })).toMatchObject({ ok: false });
    expect(t.approvalService.getAction(actionId)!.status).toBe("pending");
    expect(t.reminders.list()).toEqual([before]);
  });

  it("a model still gets the short result with the old field names", async () => {
    expect(await t.tool("complete_reminder", { id: before.id })).toEqual({
      completed: {
        id: before.id, title: "Call", due: before.dueAt, status: "done", categories: ["Demo"], list: "Demo", notes: "n",
        recurrence: "weekly", project: "demo", completedAt: expect.any(String),
      },
      next: expect.objectContaining({ status: "open", due: "2030-01-17T10:00:00.000Z" }),
    });
  });
});

it("shows models the constraints of every field", () => {
  const spec = t.toolRegistry.buildOpenApiSpec("http://127.0.0.1") as any;
  const schema = (name: string) => spec.paths[`/api/tools/${name}`].post.requestBody.content["application/json"].schema;
  expect(schema("update_reminder")).toMatchObject({
    additionalProperties: false, required: ["id"],
    properties: {
      dueAt: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }], description: expect.stringContaining("Europe/Rome") },
      recurrence: { enum: ["none", "daily", "weekly", "monthly"] },
    },
  });
  expect(schema("create_reminder")).toMatchObject({ required: ["title"], additionalProperties: false });
  expect(Object.keys(schema("propose_reminder").properties)).not.toContain("goalId");
});
