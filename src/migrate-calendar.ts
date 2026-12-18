import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { loadConfig } from "./config/env.js";
import { createDatabase } from "./db/client.js";
import { createPersonalDataServices } from "./services/personal-data.js";
import { applyCalendarMigration, planCalendarMigration } from "./services/dav/calendar-migration.js";

async function main() {
  const { values } = parseArgs({ options: {
    from: { type: "string" }, apply: { type: "boolean" }, cleanup: { type: "boolean" },
  } });
  const slugs = values.from?.split(",").map((s) => s.trim()).filter(Boolean);
  if (!slugs?.length || (values.cleanup && !values.apply)) {
    throw new Error("Usage: npm run calendar:migrate -- --from toro,notes,produce [--apply [--cleanup]]");
  }
  const config = loadConfig();
  const { calendarService } = createPersonalDataServices(config);
  if (!calendarService) throw new Error("CalDAV is not configured");
  const plan = await planCalendarMigration(calendarService, slugs);
  console.log("Destination", plan.primary.collection.displayName, plan.primary.objects.length, "existing objects");
  for (const { collection, objects } of plan.originals) console.log("Source", collection.displayName, objects.length, "objects");
  console.log("New copies", plan.transfers.filter((t) => !t.existing).length);
  if (!values.apply) return;

  const dir = path.join(path.dirname(config.resolvedDbPath), "calendar-backup-" + new Date().toISOString().replaceAll(":", "-"));
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, "calendars.json"), JSON.stringify([plan.primary, ...plan.originals]), { mode: 0o600 });
  const source = new Database(config.resolvedDbPath, { readonly: true });
  try {
    await source.backup(path.join(dir, "toro.db"));
  } finally {
    source.close();
  }
  console.log("Backup", dir);
  const database = createDatabase(config.resolvedDbPath);
  try {
    await applyCalendarMigration(database, calendarService.client, plan, !!values.cleanup);
    console.log("Verified", plan.transfers.length, "copies. Old collections", values.cleanup ? "removed" : "preserved");
  } finally {
    database.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
