import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { createDatabase } from "../src/db/client.js";

test("simultaneous daemon and client migrations preserve an existing Toro database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "toro-migrate-"));
  const file = join(dir, "test.db");
  try {
    const original = new Database(file);
    original.exec(`
      CREATE TABLE reminders (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', due_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', recurrence TEXT NOT NULL DEFAULT 'none', goal_id TEXT,
        project_id TEXT, source_conversation_id TEXT, notified_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO reminders(id,title,due_at,created_at,updated_at)
      VALUES('old','Preserve','2027-01-01T10:00:00Z','2026-01-01','2026-01-01');
    `);
    original.close();
    await Promise.all(Array.from({ length: 3 }, () => promisify(execFile)(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e",
      'import {createDatabase} from "./src/db/client.ts"; createDatabase(process.argv[1]).close();', file,
    ], { timeout: 10000, env: { PATH: process.env.PATH } })));
    const db = createDatabase(file);
    try {
      expect(db.sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(db.sqlite.prepare("SELECT title FROM reminders WHERE id = 'old'").pluck().get()).toBe("Preserve");
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
