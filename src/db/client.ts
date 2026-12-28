import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { defineRelations, eq } from "drizzle-orm";
import * as schema from "./schema.js";
import { bootstrapDatabase } from "./migrate.js";
import { defineReminderModel, reminderCategories, reminderRecords } from "./reminder-model.js";
import { nowIso } from "../utils/ids.js";

const relations = defineRelations({ ...schema, reminderRecords, reminderCategories }, (r) => ({
  reminderRecords: {
    categories: r.many.reminderCategories({ from: r.reminderRecords.id, to: r.reminderCategories.reminderId }),
  },
}));

type ToroDrizzle = BetterSQLite3Database<typeof relations>;

export interface ToroDatabase {
  sqlite: Database.Database;
  db: ToroDrizzle;
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  close(): void;
}

export function createDatabase(dbPath: string): ToroDatabase {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }

  const sqlite = new Database(dbPath);
  try {
    if (dbPath !== ":memory:") {
      sqlite.pragma("journal_mode = WAL");
    }
    sqlite.pragma("busy_timeout = 5000");
    sqlite.pragma("foreign_keys = ON");
    bootstrapDatabase(sqlite);
    defineReminderModel(sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
  }

  const db = drizzle({ client: sqlite, relations });

  return {
    sqlite,
    db,
    getSetting(key: string): string | null {
      const row = db
        .select()
        .from(schema.appSettings)
        .where(eq(schema.appSettings.key, key))
        .get();
      return row ? row.value : null;
    },
    setSetting(key: string, value: string): void {
      const ts = nowIso();
      db.insert(schema.appSettings)
        .values({ key, value, updatedAt: ts })
        .onConflictDoUpdate({
          target: schema.appSettings.key,
          set: { value, updatedAt: ts },
        })
        .run();
    },
    close(): void {
      sqlite.close();
    },
  };
}
