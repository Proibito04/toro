import {
  and, asc, countDistinct, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, not, notInArray, or, sql, type SQL, type SQLWrapper,
} from "drizzle-orm";
import type { ListRemindersInput, Reminder } from "../contracts/reminder.js";
import type { ToroDatabase } from "../db/client.js";
import { foldCase, reminderCategories, type reminderRecords } from "../db/reminder-model.js";
import { reminders } from "../db/schema.js";
import { InvalidInputError } from "../utils/errors.js";
import { categoryKey } from "./categories.js";
import { normalizeDueAt, OPEN_STATUSES } from "./reminder.service.js";

type Records = typeof reminderRecords;
type Where = NonNullable<ListRemindersInput["where"]>;
type OrderBy = NonNullable<ListRemindersInput["orderBy"]>;

type Page = Pick<ListRemindersInput, "where" | "orderBy" | "offset" | "limit">;

/** Limits that the caller's `where` cannot lift, whatever it contains. */
interface Scope {
  projectId?: string;
  /** The contact saved on the reminder. Nobody looks up who else a chat belongs to. */
  contactId?: string;
}

const TEXTS = ["title", "notes"] as const;
const TIMES = ["dueAt", "notifiedAt", "completedAt", "createdAt", "updatedAt"] as const;
/** Dated first, soonest first. Then the undated ones, newest first. */
const DEFAULT_ORDER: OrderBy = [{ field: "dueAt", direction: "asc" }, { field: "createdAt", direction: "desc" }];

/** The contract checks the format only. An impossible offset such as +25:00 is refused here. */
const date = (value: string) => new Date(normalizeDueAt(value)!);
const contains = (column: SQLWrapper, text: string) => sql`instr(fold_case(${column}), ${foldCase(text)}) > 0`;
/** The label as every other part of Toro compares it: without its case or a leading #. */
const labelKey = sql<string>`category_key(${reminderCategories.category})`;

/**
 * SQLite checks every object of a `where` against every reminder, and Toro does nothing else in the meantime. The
 * lists of the contract would allow hundreds of them.
 */
const MAX_OBJECTS = 40;
const objectsIn = ({ AND = [], OR = [], NOT }: Where): number =>
  [...AND, ...OR, ...(NOT ? [NOT] : [])].reduce((total, item) => total + objectsIn(item), 1);

/** Reads pages of the reminder model. SQLite filters, sorts and cuts them in a single statement. */
export class ReminderReaderService {
  constructor(private readonly database: ToroDatabase) {}

  list({ where = { open: true }, orderBy = DEFAULT_ORDER, offset = 0, limit = 50 }: Page, scope: Scope = {}): Reminder[] {
    if (objectsIn(where) > MAX_OBJECTS) {
      throw new InvalidInputError(`where is too long: use at most ${MAX_OBJECTS} objects, counting every item of AND, OR and NOT.`);
    }
    const rows = this.database.db.query.reminderRecords.findMany({
      where: { RAW: (table) => and(this.matches(table, where), this.within(table, scope))! },
      orderBy: (table) => [
        ...orderBy.map(({ field, direction }) => {
          const value = this.sortValue(table, field);
          return direction === "desc" ? desc(value) : sql`${asc(value)} nulls last`;
        }),
        // Reminders that are otherwise equal keep their place from one page to the next
        asc(table.id),
      ],
      offset,
      limit,
      with: { categories: { columns: { category: true }, orderBy: { category: "asc" } } },
    }).sync();
    return rows.map((row) => ({
      ...row,
      categories: row.categories.map(({ category }) => category),
      dueAt: row.dueAt?.toISOString() ?? null,
      notifiedAt: row.notifiedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  /** NULL = empty, which the order puts last. */
  private sortValue(table: Records, field: OrderBy[number]["field"]): SQLWrapper {
    switch (field) {
      case "title":
      case "notes":
        return sql`nullif(fold_case(${table[field]}), '')`;
      case "categories":
        // The first label in alphabetical order. A join would repeat the reminder for each label
        return this.database.db.select({ first: sql`min(fold_case(${reminderCategories.category}))` }).from(reminderCategories)
          .where(eq(reminderCategories.reminderId, table.id));
      default:
        return table[field];
    }
  }

  /**
   * Drizzle's own object filters drop an empty branch: `OR: [{}, x]` would mean `x`. Here an empty object matches
   * everything, at any level.
   */
  private matches(table: Records, { AND, OR, NOT, id, open, status, text, categories, ...rest }: Where): SQL {
    const conditions: (SQL | undefined)[] = [sql`true`];
    if (id !== undefined) conditions.push(eq(table.id, id));
    if (open !== undefined) conditions.push(open ? inArray(table.status, OPEN_STATUSES) : notInArray(table.status, OPEN_STATUSES));
    if (status) conditions.push(inArray(table.status, status));
    if (text) {
      conditions.push(or(
        ...TEXTS.map((field) => contains(table[field], text)),
        this.labelled(table, contains(reminderCategories.category, text)),
      ));
    }
    for (const field of TEXTS) {
      const value = rest[field];
      if (value === null) conditions.push(sql`coalesce(${table[field]}, '') = ''`);
      else if (value !== undefined) conditions.push(contains(table[field], value));
    }

    if (categories?.hasSome) conditions.push(this.labelled(table, inArray(labelKey, categories.hasSome.map(categoryKey))));
    if (categories?.hasEvery) {
      // One lookup, however many labels there are
      const keys = [...new Set(categories.hasEvery.map(categoryKey))];
      const found = this.database.db.select({ count: countDistinct(labelKey) }).from(reminderCategories)
        .where(and(eq(reminderCategories.reminderId, table.id), inArray(labelKey, keys)));
      conditions.push(sql`${found} = ${keys.length}`);
    }
    if (categories?.isEmpty !== undefined) {
      conditions.push(categories.isEmpty ? not(this.labelled(table)) : this.labelled(table));
    }

    for (const field of TIMES) {
      const time: Where["dueAt"] = rest[field];
      if (time?.gte) conditions.push(gte(table[field], date(time.gte)));
      if (time?.lt) conditions.push(lt(table[field], date(time.lt)));
      if (time?.isNull !== undefined) conditions.push(time.isNull ? isNull(table[field]) : isNotNull(table[field]));
    }

    if (AND) conditions.push(...AND.map((item) => this.matches(table, item)));
    if (OR) conditions.push(or(...OR.map((item) => this.matches(table, item))));
    // A comparison with a missing time is NULL in SQL, and NOT NULL is NULL too: the reminder would match neither way
    if (NOT) conditions.push(sql`(${this.matches(table, NOT)}) is not true`);
    return and(...conditions)!;
  }

  /** EXISTS rather than a join: a reminder with two matching labels still takes one place in the page. */
  private labelled(table: Records, condition?: SQL): SQL {
    return exists(
      this.database.db.select({ found: sql`1` }).from(reminderCategories)
        .where(and(eq(reminderCategories.reminderId, table.id), condition))
    );
  }

  /** The model has no projects or contacts. Only the table of the writers knows those of a reminder. */
  private within(table: Records, { projectId, contactId }: Scope): SQL | undefined {
    if (projectId === undefined && contactId === undefined) return undefined;
    return inArray(table.id, this.database.db.select({ id: reminders.id }).from(reminders).where(and(
      projectId === undefined ? undefined : eq(reminders.projectId, projectId),
      contactId === undefined ? undefined : eq(reminders.contactId, contactId),
    )));
  }
}
