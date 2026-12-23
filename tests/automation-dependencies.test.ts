import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cron } from "croner";
import { expect, test } from "vitest";

test("the pinned Croner evaluates local wall time in Rome", () => {
  const calendar = new Cron("0 9 * * *", { timezone: "Europe/Rome", paused: true });
  expect(calendar.nextRun(new Date("2026-03-28T12:00Z"))?.toISOString()).toBe("2026-03-29T07:00:00.000Z");
});

test("native SQLite and Liteque persist a dispatch across Node processes", () => {
  const dir = mkdtempSync(join(tmpdir(), "toro-deps-"));
  const run = (body: string) => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import Database from "better-sqlite3";
    import {buildDBClient, SqliteQueue, Runner} from "liteque";
    const file = process.argv[1];
    const native = new Database(file);
    native.prepare("SELECT sqlite_version()").get();
    native.close();
    const db = buildDBClient(file, {runMigrations:true});
    const queue = new SqliteQueue("proof", db, {defaultJobArgs:{numRetries:0},keepFailedJobs:false});
    ${body}
  `, join(dir, "queue.db")], {encoding:"utf8", timeout: 5000});
  try {
    run('await queue.enqueue({runId:"r",dispatchId:"d"})');
    const result = run(`
      const runner = new Runner(queue, { run: async ({data}) => console.log(JSON.stringify(data)) },
        {concurrency:1, pollIntervalMs:10, timeoutSecs:1});
      await runner.runUntilEmpty();
      runner.stop();
    `);
    expect(JSON.parse(result)).toEqual({ runId: "r", dispatchId: "d" });
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});
