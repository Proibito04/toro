import type Database from "better-sqlite3";
import { integer, sqliteView, text } from "drizzle-orm/sqlite-core";
import type { Reminder } from "../contracts/reminder.js";

/*
 * The reminder model of docs/architecture/data-models/reminders.md, for reading only.
 *
 * Every writer still saves TEXT timestamps and a JSON list of categories in `reminders`. These views compute the model
 * from that table at each query, so a change is visible at once and there is no second copy to keep in step. They are
 * temporary, one pair for each connection: the database file stays as it is. Once the writers use the new storage, its
 * tables replace the views here.
 */

const time = (name: string) => integer(name, { mode: "timestamp_ms" });

export const reminderRecords = sqliteView("reminder_records", {
  id: text("id").notNull(),
  title: text("title").notNull(),
  notes: text("notes").notNull(),
  dueAt: time("due_at"),
  status: text("status").$type<Reminder["status"]>().notNull(),
  notifiedAt: time("notified_at"),
  completedAt: time("completed_at"),
  createdAt: time("created_at").notNull(),
  updatedAt: time("updated_at").notNull(),
}).existing();

/** One row for each label of a reminder. */
export const reminderCategories = sqliteView("reminder_categories", {
  reminderId: text("reminder_id").notNull(),
  category: text("category").notNull(),
}).existing();

/** SQLite's own lower() and LIKE only know ASCII, so "CITTÀ" would not find "città". */
export const foldCase = (value: string) => value.normalize("NFC").toLowerCase();

const milliseconds = (column: string) => `CAST(round(unixepoch(${column}, 'subsec') * 1000) AS INTEGER) AS ${column}`;

/** Called for each connection, after the migrations. */
export function defineReminderModel(sqlite: Database.Database): void {
  sqlite.function("fold_case", { deterministic: true }, (value) => (typeof value === "string" ? foldCase(value) : null));
  sqlite.exec(`
    CREATE TEMP VIEW reminder_records AS
      SELECT id, title, notes, status,
        ${["due_at", "notified_at", "completed_at", "created_at", "updated_at"].map(milliseconds).join(", ")}
      FROM main.reminders;
    CREATE TEMP VIEW reminder_categories AS
      SELECT r.id AS reminder_id, label.value AS category
      FROM main.reminders r, json_each(r.categories_json) label;
  `);
}
