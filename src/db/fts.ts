import type Database from "better-sqlite3";

/**
 * FTS5 cannot index the source IDs stored in its UNINDEXED columns. Looking up
 * each deleted message by that column scans the entire text archive. Map IDs
 * to explicit FTS rowids instead. Source rowids can change during VACUUM and
 * old indexes can already have a different insertion order.
 *
 * Called inside the startup write transaction. Backfill from the actual index
 * once, preserving its contents and allowing multiple legacy rows per ID.
 */
export function migrateSearchLookups(sqlite: Database.Database): void {
  const exists = sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  for (const { table, id, fields, values, watched } of [
    { table: "messages", id: "message_id", fields: "conversation_id, sender_name, content",
      values: "new.conversation_id, COALESCE(new.sender_name, ''), new.content", watched: "content, sender_name" },
    { table: "email_cache", id: "email_id", fields: "account_id, from_addr, to_addrs, subject, text_body",
      values: "new.account_id, new.from_addr, new.to_addrs, new.subject, new.text_body",
      watched: "from_addr, to_addrs, subject, text_body" },
  ]) {
    const fts = table + "_fts";
    const lookup = fts + "_ids";
    if (exists.get(lookup)) continue;
    const insert = `
      INSERT INTO ${lookup} (source_id) VALUES (new.id);
      INSERT INTO ${fts} (rowid, ${id}, ${fields}) VALUES (last_insert_rowid(), new.id, ${values});`;
    const remove = `
      DELETE FROM ${fts} WHERE rowid IN (SELECT docid FROM ${lookup} WHERE source_id = old.id);
      DELETE FROM ${lookup} WHERE source_id = old.id;`;
    sqlite.exec(`
      CREATE TABLE ${lookup} (docid INTEGER PRIMARY KEY, source_id TEXT);
      INSERT INTO ${lookup} SELECT rowid, ${id} FROM ${fts};
      CREATE INDEX ${lookup}_source ON ${lookup} (source_id);
      DROP TRIGGER IF EXISTS ${table}_ai;
      DROP TRIGGER IF EXISTS ${table}_ad;
      DROP TRIGGER IF EXISTS ${table}_au;
      CREATE TRIGGER ${table}_ai AFTER INSERT ON ${table} BEGIN ${insert} END;
      CREATE TRIGGER ${table}_ad AFTER DELETE ON ${table} BEGIN ${remove} END;
      CREATE TRIGGER ${table}_au AFTER UPDATE OF ${watched} ON ${table} BEGIN ${remove} ${insert} END;
    `);
  }
}

/**
 * Converts arbitrary user input into a safe SQLite FTS5 MATCH expression.
 * Strips FTS5 syntax characters and wraps each token in quotes with prefix matching.
 */
export function toSafeFtsQuery(input: string, operator: "AND" | "OR" = "OR"): string | null {
  const tokens = input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 12);

  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(` ${operator} `);
}
