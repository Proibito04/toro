import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { listRemindersInput, reminderSchema, type ListRemindersInput, type Reminder } from "../src/contracts/reminder.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { reminders } from "../src/db/schema.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import { defineOperation, execute, type OperationContext } from "../src/operations/define.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ReminderReaderService } from "../src/services/reminder-reader.service.js";
import { SenderContactService } from "../src/services/sender-contact.service.js";
import { outputFor, outputSchemas } from "../src/tooling/outputs.js";
import type { ToolExecutionContext } from "../src/tools/define.js";
import { toTools } from "../src/tools/operations.adapter.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

/** list_reminders: its filters, order, pages and result, through the generated tool and on the read model alone. */

const CREATED = "2030-01-01T08:00:00.000Z";
const FRIDAY = "2030-01-04T16:00:00.000Z";
const SATURDAY = "2030-01-05T09:00:00.000Z";

let database: ToroDatabase;
let reader: ReminderReaderService;

beforeEach(() => {
  database = createDatabase(":memory:");
  reader = new ReminderReaderService(database);
});
afterEach(() => database.close());

/** Seven reminders as the writers store them today: TEXT times and a JSON list of categories. */
function seed() {
  const row = (id: string, title: string, fields: Partial<typeof reminders.$inferInsert> = {}) =>
    ({ id, title, createdAt: CREATED, updatedAt: CREATED, ...fields });
  database.db.insert(reminders).values([
    row("books", "Return the library books", { dueAt: FRIDAY, categories: ["Books", "Errands"], notes: "Via Roma 5" }),
    row("bread", "buy bread", { dueAt: FRIDAY, status: "notified", notifiedAt: "2030-01-04T16:02:00.000Z", categories: ["Errands"] }),
    row("call", "Call the plumber", { dueAt: SATURDAY, source: "whatsapp", sourceLabel: "WhatsApp · Mario Rossi" }),
    row("draft", "Draft the talk", { categories: ["Work"], source: "email", sourceLabel: "Email · Studio", createdAt: "2030-01-02T08:00:00.000Z" }),
    row("gone", "Old idea", { status: "cancelled", categories: ["Books"], notes: "Archived in May" }),
    row("taxes", "Pay 100% of the taxes", { dueAt: SATURDAY, status: "done", completedAt: "2030-01-03T10:00:00.000Z", categories: ["CITTÀ"] }),
    row("tidy", "È ora di riordinare", { categories: [] }),
  ]).run();
}
const ALL = ["books", "bread", "call", "draft", "gone", "taxes", "tidy"];

const ids = (input: ListRemindersInput) => reader.list(input).map(({ id }) => id);
/** The ids that match, in alphabetical order. */
const matching = (where: ListRemindersInput["where"]) => ids({ where }).sort();

describe("the read model", () => {
  it("shows the agreed shape, computed from the table of the writers", () => {
    seed();
    expect(database.sqlite.prepare("SELECT id, due_at, typeof(due_at) AS type FROM reminder_records WHERE id IN ('books', 'draft') ORDER BY id").all())
      .toEqual([{ id: "books", due_at: Date.parse(FRIDAY), type: "integer" }, { id: "draft", due_at: null, type: "null" }]);
    expect(database.sqlite.prepare("SELECT * FROM reminder_categories WHERE reminder_id IN ('books', 'tidy') ORDER BY category").all())
      .toEqual([{ reminder_id: "books", category: "Books" }, { reminder_id: "books", category: "Errands" }]);
  });

  it("follows every change of the writers at once, and leaves the database file as it was", () => {
    const { reminders: writer } = new MemoryService(database);
    const { id } = writer.create({ title: "Return the books", dueAt: "2030-01-04T17:00:00.250+01:00", categories: ["Books"] });
    const read = () => reader.list({ where: { text: "books" } })[0];
    expect(read()).toMatchObject({ id, dueAt: "2030-01-04T16:00:00.250Z", status: "pending", categories: ["Books"] });
    writer.update(id, { dueAt: null, categories: ["Errands", "Books"] });
    expect(read()).toMatchObject({ dueAt: null, categories: ["Books", "Errands"] });
    writer.complete(id);
    expect(read()).toMatchObject({ status: "done", completedAt: expect.stringMatching(/Z$/) });
    writer.reopen(id);
    expect(read()).toMatchObject({ status: "pending", completedAt: null });
    writer.delete(id);
    expect(read().status).toBe("cancelled");

    expect(database.sqlite.prepare("SELECT name FROM main.sqlite_schema WHERE name IN ('reminder_records', 'reminder_categories')").all()).toEqual([]);
    expect(database.sqlite.prepare("SELECT type FROM pragma_table_info('reminders') WHERE name = 'due_at'").pluck().get()).toBe("TEXT");
  });
});

it("reads the agreed storage unchanged, once its tables take the place of the views", () => {
  database.sqlite.exec(`
    DROP VIEW reminder_records;
    DROP VIEW reminder_categories;
    CREATE TEMP TABLE reminder_records (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
      source TEXT NOT NULL DEFAULT 'me', source_label TEXT, due_at INTEGER, notified_at INTEGER, completed_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TEMP TABLE reminder_categories (
      reminder_id TEXT NOT NULL REFERENCES reminder_records (id), category TEXT NOT NULL, PRIMARY KEY (reminder_id, category)
    );
    CREATE INDEX temp.reminder_categories_label ON reminder_categories (category, reminder_id);
    INSERT INTO reminder_records (id, title, due_at, created_at, updated_at) VALUES
      ('books', 'Return the library books', ${Date.parse(FRIDAY)}, 0, 0), ('call', 'Call the plumber', NULL, 0, 0);
    INSERT INTO reminder_categories VALUES ('books', 'Errands'), ('books', 'Books'), ('call', 'Home');
  `);
  expect(ids({})).toEqual(["books", "call"]);
  expect(reader.list({ where: { categories: { hasSome: ["books", "errands"] }, dueAt: { lt: SATURDAY } } }))
    .toMatchObject([{ id: "books", dueAt: FRIDAY, categories: ["Books", "Errands"] }]);
});

describe("where", () => {
  beforeEach(seed);

  it.each<[NonNullable<ListRemindersInput["where"]>, string[]]>([
    [{}, ALL],
    [{ open: true }, ["books", "bread", "call", "draft", "tidy"]],
    [{ open: false }, ["gone", "taxes"]],
    [{ status: ["notified", "done"] }, ["bread", "taxes"]],
    [{ source: ["whatsapp", "email"] }, ["call", "draft"]],
    [{ id: "books" }, ["books"]],
    [{ id: "BOOKS" }, []],
    [{ id: "" }, []],
    [{ OR: [{ id: "tidy" }, { id: "gone" }] }, ["gone", "tidy"]],
    // Times: from (included), before (excluded), any offset, missing or not
    [{ dueAt: { gte: "2030-01-04T17:00:00+01:00", lt: SATURDAY } }, ["books", "bread"]],
    [{ dueAt: { lt: FRIDAY } }, []],
    [{ dueAt: { isNull: true } }, ["draft", "gone", "tidy"]],
    [{ dueAt: { isNull: false }, open: true }, ["books", "bread", "call"]],
    [{ notifiedAt: { isNull: false } }, ["bread"]],
    [{ completedAt: { gte: "2030-01-03T00:00:00Z" } }, ["taxes"]],
    [{ createdAt: { gte: "2030-01-02T00:00:00Z" } }, ["draft"]],
    [{ updatedAt: { lt: "2030-01-02T00:00:00Z" } }, ALL],
    // Categories, whatever their case
    [{ categories: { hasSome: ["books", "#ERRANDS"] } }, ["books", "bread", "gone"]],
    [{ categories: { hasEvery: ["Errands", "Books"] } }, ["books"]],
    [{ categories: { hasEvery: ["errands", "#Errands", "BOOKS"] } }, ["books"]],
    [{ categories: { hasEvery: ["Books", "Nowhere"] } }, []],
    [{ categories: { hasEvery: [""] } }, []],
    [{ categories: { hasSome: ["città"] } }, ["taxes"]],
    [{ categories: { hasSome: ["Book"] } }, []],
    [{ categories: { isEmpty: true } }, ["call", "tidy"]],
    [{ categories: { isEmpty: false } }, ["books", "bread", "draft", "gone", "taxes"]],
    // Text in the title, the notes, the source label and the categories, also beyond ASCII
    [{ text: "THE" }, ["books", "call", "draft", "taxes"]],
    [{ text: "via roma" }, ["books"]],
    [{ text: "mario" }, ["call"]],
    [{ text: "errand" }, ["books", "bread"]],
    [{ text: "è ORA" }, ["tidy"]],
    // Text in one field, or an empty one
    [{ title: "THE" }, ["books", "call", "draft", "taxes"]],
    [{ title: "errand" }, []],
    [{ title: "è ora" }, ["tidy"]],
    [{ notes: "via" }, ["books"]],
    [{ notes: null }, ["bread", "call", "draft", "taxes", "tidy"]],
    [{ sourceLabel: "mario ROSSI" }, ["call"]],
    [{ sourceLabel: null }, ["books", "bread", "gone", "taxes", "tidy"]],
    [{ title: "the", notes: null, NOT: { sourceLabel: null } }, ["call", "draft"]],
    // SQL and LIKE have no meaning in a text
    [{ text: "100%" }, ["taxes"]],
    [{ text: "%" }, ["taxes"]],
    [{ text: "_" }, []],
    [{ text: "' OR 1=1 --" }, []],
    [{ categories: { hasSome: ["') OR 1=1 --"] } }, []],
    // AND, OR and NOT
    [{ OR: [{ dueAt: { isNull: true } }, { dueAt: { lt: SATURDAY } }], open: true }, ["books", "bread", "draft", "tidy"]],
    [{ AND: [{ categories: { hasSome: ["Books"] } }, { categories: { hasSome: ["Errands"] } }] }, ["books"]],
    [{ NOT: { categories: { hasSome: ["Errands"] } }, open: true }, ["call", "draft", "tidy"]],
    [{ AND: [{ OR: [{ text: "bread" }, { text: "talk" }] }, { OR: [{ dueAt: { isNull: true } }, { source: ["app"] }] }, { NOT: { open: false } }] }, ["draft"]],
    [{ OR: [{ status: ["done"] }, { categories: { isEmpty: false }, NOT: { categories: { hasSome: ["Errands", "Books"] } } }] }, ["draft", "taxes"]],
    // A missing time is not before anything, so NOT keeps the reminder
    [{ NOT: { dueAt: { lt: SATURDAY } } }, ["call", "draft", "gone", "taxes", "tidy"]],
    [{ NOT: { dueAt: { gte: FRIDAY }, open: true } }, ["draft", "gone", "taxes", "tidy"]],
    // An empty object matches everything, and is not skipped
    [{ OR: [{}, { status: ["done"] }] }, ALL],
    [{ NOT: {} }, []],
    [{ OR: [{ NOT: {} }, { status: ["done"] }] }, ["taxes"]],
  ])("%j", (where, expected) => {
    expect(matching(where)).toEqual(expected);
  });

  it("NOT is the exact complement of each condition", () => {
    for (const condition of [
      { open: true }, { text: "rossi" }, { source: ["email" as const] }, { categories: { hasSome: ["Books"] } }, { categories: { isEmpty: true } },
      { dueAt: { lt: SATURDAY } }, { dueAt: { isNull: true } }, { notifiedAt: { gte: CREATED } }, { completedAt: { lt: SATURDAY } }, {},
      { id: "books" }, { title: "the" }, { notes: "via" }, { notes: null }, { sourceLabel: "mario" }, { sourceLabel: null },
      { categories: { hasEvery: ["Books", "Errands"] } },
    ]) {
      const [yes, no] = [matching(condition), matching({ NOT: condition })];
      expect([...yes, ...no].sort()).toEqual(ALL);
    }
  });

  it("without where, lists the open ones: dated first, then the newest undated", () => {
    expect(ids({})).toEqual(["books", "bread", "call", "draft", "tidy"]);
  });
});

describe("order and pages", () => {
  beforeEach(seed);

  it("sorts by several fields, with missing times last and id at the end", () => {
    const where = {};
    expect(ids({ where, orderBy: [{ field: "dueAt", direction: "asc" }] })).toEqual(["books", "bread", "call", "taxes", "draft", "gone", "tidy"]);
    expect(ids({ where, orderBy: [{ field: "dueAt", direction: "desc" }] })).toEqual(["call", "taxes", "books", "bread", "draft", "gone", "tidy"]);
    expect(ids({ where, orderBy: [{ field: "dueAt", direction: "desc" }, { field: "title", direction: "desc" }] }))
      .toEqual(["taxes", "call", "books", "bread", "tidy", "gone", "draft"]);
    // "buy bread" is not after every capital letter
    expect(ids({ where: { open: true }, orderBy: [{ field: "title", direction: "asc" }] })).toEqual(["bread", "call", "draft", "books", "tidy"]);
  });

  it.each<[keyof Reminder, "asc" | "desc", string[]]>([
    ["id", "desc", ["tidy", "taxes", "gone", "draft", "call", "bread", "books"]],
    // Empty ones last, by id, in both directions
    ["notes", "asc", ["gone", "books", "bread", "call", "draft", "taxes", "tidy"]],
    ["notes", "desc", ["books", "gone", "bread", "call", "draft", "taxes", "tidy"]],
    ["sourceLabel", "asc", ["draft", "call", "books", "bread", "gone", "taxes", "tidy"]],
    ["sourceLabel", "desc", ["call", "draft", "books", "bread", "gone", "taxes", "tidy"]],
    // The first label counts. "books" has two, and still one place
    ["categories", "asc", ["books", "gone", "taxes", "bread", "draft", "call", "tidy"]],
    ["categories", "desc", ["draft", "bread", "taxes", "books", "gone", "call", "tidy"]],
  ])("sorts by %s %s", (field, direction, expected) => {
    expect(ids({ where: {}, orderBy: [{ field, direction }] })).toEqual(expected);
    expect([0, 3, 6].flatMap((offset) => ids({ where: {}, orderBy: [{ field, direction }], offset, limit: 3 }))).toEqual(expected);
  });

  it("sorts by every field of the model", () => {
    for (const field of reminderSchema.keyof().options) {
      expect(ids({ where: {}, orderBy: [{ field, direction: "asc" }] }).sort()).toEqual(ALL);
    }
  });

  it("gives each reminder one place, also when several of its categories match", () => {
    const where = { categories: { hasSome: ["Books", "Errands"] }, open: true };
    expect(ids({ where, limit: 2 })).toEqual(["books", "bread"]);
    expect(ids({ where, limit: 2, offset: 1 })).toEqual(["bread"]);
  });

  it("pages neither repeat nor skip a reminder when all sort values are equal", () => {
    database.db.insert(reminders).values(Array.from({ length: 23 }, (_, i) =>
      ({ id: `same-${(i * 7) % 23}`, title: "Same", dueAt: FRIDAY, categories: ["A", "B"], createdAt: CREATED, updatedAt: CREATED }))).run();
    const query = { where: { text: "same" }, orderBy: [{ field: "dueAt" as const, direction: "desc" as const }] };
    const pages = [0, 5, 10, 15, 20, 25].map((offset) => ids({ ...query, offset, limit: 5 }));
    expect(pages.map((page) => page.length)).toEqual([5, 5, 5, 5, 3, 0]);
    expect(pages.flat()).toEqual(ids({ ...query, limit: 100 }));
    expect(new Set(pages.flat()).size).toBe(23);
  });

  it("filters, sorts, cuts and reads the categories in one statement", () => {
    const prepare = vi.spyOn(database.sqlite, "prepare");
    expect(reader.list({ where: {}, limit: 3 })).toHaveLength(3);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0][0]).toMatch(/order by .* limit \? offset \?$|order by .* limit \?$/);
  });

  it("looks the labels up once, however many hasEvery has", () => {
    const prepare = vi.spyOn(database.sqlite, "prepare");
    const lookups = (hasEvery: string[]) => {
      prepare.mockClear();
      reader.list({ where: { categories: { hasEvery } } });
      return prepare.mock.calls[0][0].match(/select/g)!.length;
    };
    expect(lookups(Array.from({ length: 20 }, (_, i) => `Label ${i}`))).toBe(lookups(["Books"]));
  });

  it("refuses a where with too many objects before it reaches SQLite", () => {
    const where = (length: number) => ({ OR: Array.from({ length }, () => ({ NOT: { open: false } })) });
    expect(ids({ where: where(19) })).toHaveLength(5);
    const prepare = vi.spyOn(database.sqlite, "prepare");
    expect(() => ids({ where: where(20) })).toThrow("where is too long: use at most 40 objects");
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("the generated tool", () => {
  function setup(senders?: SenderContactService) {
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
    const logger = createLogger("silent");
    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database, senders);
    const approvalService = new ApprovalService(database);
    const codexService = new CodexService(database, conversationService, config, logger);
    const services = withOperations({
      conversationService, memoryService, approvalService, codexService, reminderReader: reader,
      emailService: new EmailService(database, approvalService, logger),
    });
    const toolRegistry = new ToolRegistry(services);
    const invoke = (args: unknown, ctx: Partial<ToolExecutionContext> = {}) =>
      toolRegistry.invoke("list_reminders", args, { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [], ...ctx });
    return { ...services, toolRegistry, invoke };
  }
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });

  const run = (input: ListRemindersInput, ctx: Partial<OperationContext> = {}) =>
    execute(t.reminderOperations.list, input, { source: "telegram", createdPendingActions: [], ...ctx });

  it("answers with a reminder_list, also when the page is empty", async () => {
    expect(await t.invoke({})).toEqual({ ok: true, status: "success", type: "reminder_list", data: [] });
    seed();
    const input = { where: { open: true, categories: { hasSome: ["Books", "Errands"] }, NOT: { status: ["notified" as const] } }, limit: 2 };
    // Every field of the model, also the empty ones
    const books = {
      id: "books", title: "Return the library books", notes: "Via Roma 5", dueAt: FRIDAY, status: "pending", categories: ["Books", "Errands"],
      source: "me", sourceLabel: null, notifiedAt: null, completedAt: null, createdAt: CREATED, updatedAt: CREATED,
    };
    expect(await t.invoke(input)).toEqual({ ok: true, status: "success", type: "reminder_list", data: [books] });
    expect(await run(input)).toEqual([books]);
    expect(await t.invoke({ where: {}, offset: 100 })).toEqual({ ok: true, status: "success", type: "reminder_list", data: [] });
  });

  it("returns data that its own schema accepts, from the tool and under the name of the result", async () => {
    seed();
    const tool = toTools({ list: t.reminderOperations.list })[0];
    const ctx = { source: "mcp" as const, createdPendingActions: [], spawnedCodexTasks: [] };
    const page = await tool.execute({ where: {} }, ctx);
    expect(page).toHaveLength(ALL.length);
    expect(tool.output!.schema.safeParse(page)).toEqual({ success: true, data: page });

    const outcome = await t.invoke({ where: {} });
    if (!outcome.ok || outcome.type !== "reminder_list") throw new Error("Expected a reminder_list");
    expect(outputSchemas[outcome.type].safeParse(outcome.data)).toEqual({ success: true, data: page });
    // `type` also tells the compiler what the data is
    const first: Reminder = outcome.data[0];
    expect(first).toMatchObject({ id: "books", sourceLabel: null });
    expect(outcome.data.find(({ id }) => id === "tidy")).toMatchObject({ categories: [], notes: "", dueAt: null });
  });

  it("does not compile with rows of another shape, or with a smaller result", () => {
    const wrong = { name: "wrong", kind: "read" as const, description: "Wrong.", input: listRemindersInput };
    const tool = { category: "second_brain" as const, output: outputFor("reminder_list") };
    // @ts-expect-error A row needs every field
    defineOperation({ ...wrong, tool, run: () => [{ id: "books" }] });
    // @ts-expect-error A named result is never cut
    defineOperation({ ...wrong, tool: { ...tool, present: (rows: Reminder[]) => rows.length }, run: (): Reminder[] => [] });
    defineOperation({ ...wrong, tool, run: (): Reminder[] => [] });
  });

  it("refuses a row outside the contract without quoting it", async () => {
    seed();
    database.sqlite.prepare("UPDATE reminders SET source = 'private words' WHERE id = 'books'").run();
    expect(await t.invoke({})).toEqual({ ok: false, error: "list_reminders did not return a valid reminder_list." });
  });

  it.each([
    { status: "open" }, { where: { unknown: 1 } }, { where: { status: "done" } }, { where: { status: ["late"] } }, { where: { status: [] } },
    { where: { open: "true" } }, { where: { open: null } }, { where: { text: " " } }, { where: { dueAt: "2030-01-01T00:00:00Z" } },
    { where: { dueAt: null } }, { where: { dueAt: { lt: "tomorrow" } } }, { where: { dueAt: { lt: "2030-01-01" } } },
    { where: { dueAt: { lt: "2030-01-01T00:00:00+25:00" } } }, { where: { dueAt: { lte: "2030-01-01T00:00:00Z" } } },
    { where: { createdAt: { isNull: true } } }, { where: { categories: ["Books"] } }, { where: { categories: { hasSome: [] } } },
    { where: { OR: [] } }, { where: { OR: {} } }, { where: { AND: [] } }, { where: { NOT: [] } }, { where: { OR: [{ typo: true }] } },
    // Deeper than the schema that a model sees
    { where: { NOT: { NOT: { open: true } } } }, { where: { OR: [{ OR: [{ open: true }] }] } },
    { where: { id: null } }, { where: { title: null } }, { where: { title: "" } }, { where: { notes: " " } }, { where: { sourceLabel: [] } },
    // Endless lists
    { where: { status: Array(5).fill("done") } }, { where: { source: Array(9).fill("me") } },
    { where: { categories: { hasSome: Array(21).fill("a") } } }, { where: { categories: { hasEvery: Array(21).fill("a") } } },
    { where: { OR: Array(21).fill({}) } }, { where: { OR: Array(20).fill({ NOT: {} }) } },
    { where: "1=1" }, { where: { RAW: "1=1" } }, { where: ["open"] },
    { orderBy: [] }, { orderBy: { dueAt: "asc" } }, { orderBy: [{ field: "dueAt" }] }, { orderBy: [{ field: "dueAt", direction: "up" }] },
    { orderBy: [{ field: "dueAt; DROP TABLE reminders", direction: "asc" }] }, { orderBy: [{ field: "project_id", direction: "asc" }] },
    { orderBy: [{ field: "recurrence", direction: "asc" }] },
    { limit: 0 }, { limit: 201 }, { limit: "5" }, { offset: -1 }, { offset: 0.5 }, { offset: 1e300 },
  ])("refuses %j", async (input) => {
    seed();
    expect(await t.invoke(input)).toMatchObject({ ok: false, error: expect.any(String) });
    expect(database.sqlite.prepare("SELECT count(*) FROM reminders").pluck().get()).toBe(ALL.length);
  });

  it("names the accepted fields where a nested one is wrong", async () => {
    expect(await t.invoke({ where: { OR: [{ secret: true }] } })).toEqual({
      ok: false,
      error: 'Invalid arguments for "list_reminders": where.OR.0: Unrecognized key(s) in object. Allowed fields: ' +
        "id, open, status, text, title, notes, sourceLabel, categories, source, dueAt, notifiedAt, completedAt, createdAt, updatedAt, NOT",
    });
  });

  it("no where reaches beyond the active project", async () => {
    const demo = t.codexService.registerProject({ slug: "demo", rootPath: os.tmpdir() });
    const shop = t.codexService.registerProject({ slug: "shop", rootPath: os.tmpdir() });
    const writer = t.memoryService.reminders;
    const inside = writer.create({ title: "Inside", projectId: demo.id });
    const other = writer.create({ title: "Other project", projectId: shop.id });
    writer.create({ title: "No project", categories: ["Home"] });
    const ctx = { source: "brain" as const, projectScope: { id: demo.id, slug: "demo", rootPath: demo.rootPath } };
    const found = async (args: object, context: object = ctx) =>
      ((await t.invoke(args, context)) as unknown as { data: { id: string }[] }).data.map(({ id }) => id);
    for (const where of [undefined, {}, { OR: [{}, { text: "project" }] }, { NOT: { text: "nothing" } }, { AND: [{ OR: [{}] }] }]) {
      expect(await found({ where })).toEqual([inside.id]);
    }
    expect(await found({ where: { text: "project" } })).toEqual([]);
    // Naming another project was always possible
    expect(await found({ projectSlug: "shop" })).toEqual([other.id]);
    expect(await found({}, {})).toHaveLength(3);
  });

  it("filters by the contact saved on the reminder, in SQL and within the page", async () => {
    const card = (id: string, fullName: string, phone: string) => ({
      id, fullName, phones: [{ value: phone, types: [] }], emails: [], uid: id, addressBook: "Book", givenName: fullName, familyName: "",
      organization: "", note: "", birthday: "", addresses: [],
    });
    const senders = new SenderContactService(database, {
      allContacts: async () => [card("alice", "Alice", "+39 347 1112233"), card("bob", "Bob", "+39 333 1234567")],
    }, createLogger("silent"));
    expect(await senders.refresh()).toBe(true);
    t = setup(senders);
    const demo = t.codexService.registerProject({ slug: "demo", rootPath: os.tmpdir() });
    // A page of the 257 cut before the filter would miss the reminders of Bob
    database.db.insert(reminders).values(Array.from({ length: 257 }, (_, i) => ({
      id: `r${String(i).padStart(3, "0")}`, title: i % 2 ? "Call" : "Write", dueAt: FRIDAY, createdAt: CREATED, updatedAt: CREATED,
      source: "whatsapp" as const, sourceLabel: "WhatsApp · Someone",
      contactId: i < 250 ? "alice" : i < 256 ? "bob" : null, projectId: i < 5 || i > 251 ? demo.id : null,
    }))).run();

    const oldList = vi.spyOn(t.memoryService.reminders, "list");
    const prepare = vi.spyOn(database.sqlite, "prepare");
    const found = async (args: object) => {
      prepare.mockClear();
      const outcome = await t.invoke(args);
      if (!outcome.ok || outcome.type !== "reminder_list") throw new Error("Expected a reminder_list");
      return outcome.data.map(({ id }) => id);
    };
    expect(await found({ contactId: "bob", limit: 1 })).toEqual(["r250"]);
    // Nothing is read besides that page
    expect(prepare.mock.calls.map(([statement]) => statement)).toEqual([expect.stringMatching(/ limit \? offset \?$/)]);
    expect(oldList).not.toHaveBeenCalled();

    expect(await found({ contactId: "bob", projectSlug: "demo" })).toEqual(["r252", "r253", "r254", "r255"]);
    const args = { contactId: "bob", projectSlug: "demo", where: { OR: [{}, { title: "write" }], NOT: { title: "call" } } };
    expect(await found(args)).toEqual(["r252", "r254"]);
    expect(await found({ ...args, offset: 1, limit: 1 })).toEqual(["r254"]);
    expect(await found({ projectSlug: "demo", where: { sourceLabel: "someone" } })).toHaveLength(10);
    // Neither a wider where nor an unknown contact shows the others
    expect(await found({ contactId: "bob", where: {} })).toHaveLength(6);
    expect(await t.invoke({ contactId: "carol" })).toEqual({ ok: false, error: "Unknown contact. Use an id from search_contacts." });
  });

  it("shows models a finite schema with every level written out", async () => {
    const spec = t.toolRegistry.buildOpenApiSpec("http://127.0.0.1") as any;
    const schema = spec.paths["/api/tools/list_reminders"].post.requestBody.content["application/json"].schema;
    const conditions = [
      "id", "open", "status", "text", "title", "notes", "sourceLabel", "categories", "source",
      "dueAt", "notifiedAt", "completedAt", "createdAt", "updatedAt",
    ];
    const { where, orderBy, limit } = schema.properties;
    const levels = [where, where.properties.AND.items, where.properties.AND.items.properties.OR.items, where.properties.AND.items.properties.OR.items.properties.NOT];
    expect(levels.map(({ properties }) => Object.keys(properties)))
      .toEqual([[...conditions, "NOT", "OR", "AND"], [...conditions, "NOT", "OR"], [...conditions, "NOT"], conditions]);
    expect(orderBy.items).toMatchObject({ required: ["field", "direction"], additionalProperties: false });
    expect(limit).toMatchObject({ minimum: 1, maximum: 200 });
    // Every node says what it accepts: no "anything", no reference
    const check = (node: any): void => {
      if (node.anyOf) return node.anyOf.forEach(check);
      expect(node).toHaveProperty("type");
      if (node.type === "object") {
        expect(node.additionalProperties).toBe(false);
        Object.values(node.properties).forEach(check);
      }
      if (node.type === "array") check(node.items);
    };
    check(schema);
    expect(JSON.stringify(schema).length).toBeLessThan(16_000);

    const line = t.toolRegistry.renderToolCatalogForPrompt().split("\n").find((l) => l.startsWith("- list_reminders("))!;
    expect(line.replace(/\/\*.*?\*\//g, "")).not.toMatch(/\bunknown\b|\bany\b/);
    expect(line).toContain("AND?: ({ id?: string, open?: boolean");
  });

  it("works for an MCP client, whose schema has only references to fields above", async () => {
    seed();
    const server = createToroMcpServer({ ...t });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tool = (await client.listTools()).tools.find(({ name }) => name === "list_reminders")!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    const open: string[] = [];
    const resolve = (node: any): void => {
      if (node === null || typeof node !== "object") return;
      if (typeof node.$ref === "string") {
        // A reference that leads back to itself would never end
        expect(open).not.toContain(node.$ref);
        const target = node.$ref.slice(2).split("/").reduce((found: any, key: string) => found?.[key], tool.inputSchema);
        expect(target).toBeDefined();
        open.push(node.$ref);
        resolve(target);
        open.pop();
      }
      Object.values(node).forEach(resolve);
    };
    resolve(tool.inputSchema);

    const answer = await client.callTool({
      name: "list_reminders", arguments: { where: { open: true, OR: [{ text: "bread" }, { dueAt: { isNull: true } }] }, limit: 2 },
    });
    expect(JSON.parse((answer.content as { text: string }[])[0].text).map(({ id }: { id: string }) => id)).toEqual(["bread", "draft"]);
    expect(await client.callTool({ name: "list_reminders", arguments: { status: "done" } })).toMatchObject({ isError: true });
    await client.close();
  });
});

it("returns exactly the fields of the model", () => {
  seed();
  const rows = reader.list({ where: {} });
  expect(rows).toHaveLength(ALL.length);
  for (const row of rows) expect(reminderSchema.parse(row)).toEqual(row);
});
