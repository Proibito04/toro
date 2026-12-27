import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errorCode } from "../src/automations/dispatcher.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { reminders } from "../src/db/schema.js";
import { automationError } from "../src/tools/automations.js";
import { errorMessage } from "../src/utils/text.js";

const AT = "2030-01-01T08:00:00.000Z";
const LATER = "2030-01-02T08:00:00.000Z";

let database: ToroDatabase;

beforeEach(() => {
  database = createDatabase(":memory:");
  database.db.insert(reminders).values([
    { id: "books", title: "Return the library books", dueAt: AT, categories: ["Books", "Errands"] },
    { id: "bread", title: "Buy bread", dueAt: AT, status: "notified" },
    { id: "call", title: "Call the plumber", dueAt: LATER },
    { id: "draft", title: "Draft the talk" },
    { id: "taxes", title: "Pay the taxes", dueAt: LATER, status: "done" },
  ].map((row) => ({ ...row, createdAt: AT, updatedAt: AT }))).run();
});

afterEach(() => database.close());

describe("relational queries", () => {
  const ids = (config: Parameters<ToroDatabase["db"]["query"]["reminders"]["findMany"]>[0]) =>
    database.db.query.reminders.findMany(config).sync().map(({ id }) => id);

  it("combines object filters", () => {
    const orderBy = { id: "asc" } as const;
    expect(ids({ where: { status: "done" }, orderBy })).toEqual(["taxes"]);
    expect(ids({ where: { status: { in: ["pending", "notified"] }, dueAt: { lte: AT } }, orderBy })).toEqual(["books", "bread"]);
    expect(ids({ where: { OR: [{ dueAt: { isNull: true } }, { title: { like: "%bread%" } }] }, orderBy })).toEqual(["bread", "draft"]);
    expect(ids({ where: { AND: [{ dueAt: { isNotNull: true } }, { NOT: { status: "done" } }] }, orderBy })).toEqual(["books", "bread", "call"]);
  });

  it("sorts by several fields before it takes a page", () => {
    const page = { where: { dueAt: { isNotNull: true } }, orderBy: { dueAt: "desc", id: "asc" }, limit: 2 } as const;
    expect(ids(page)).toEqual(["call", "taxes"]);
    expect(ids({ ...page, offset: 2 })).toEqual(["books", "bread"]);
    expect(ids({ ...page, offset: 4 })).toEqual([]);
  });

  it("reads the same rows as the query builder", () => {
    const found = database.db.query.reminders.findMany({ orderBy: { id: "asc" } }).sync();
    expect(found).toEqual(database.db.select().from(reminders).orderBy(reminders.id).all());
    expect(found[0].categories).toEqual(["Books", "Errands"]);
    expect(database.db.query.reminders.findFirst({ where: { id: "missing" } }).sync()).toBeUndefined();
  });

  it("refuses an undefined filter instead of returning every row", () => {
    const status: string | undefined = undefined;
    expect(() => ids({ where: { status: status! } })).toThrow();
  });
});

it("reports SQLite's error without the SQL that Drizzle adds to it", () => {
  const failure = (() => {
    try {
      database.db.insert(reminders).values({ id: "books", title: "Private title", createdAt: AT, updatedAt: AT }).run();
    } catch (error) {
      return error;
    }
  })();

  expect(String(failure)).not.toContain("Private title");
  expect(errorMessage(failure)).toBe("UNIQUE constraint failed: reminders.id");
  expect(errorCode(failure)).toBe("SQLITE_CONSTRAINT_PRIMARYKEY");
  // An unexpected SQLite failure is never the caller's fault, and its text stays inside
  expect(automationError(failure)).toEqual({ statusCode: 500, message: "Automation service failed." });
});
