import { realpathSync } from "node:fs";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "../config/env.js";
import { createDatabase, type ToroDatabase } from "../db/client.js";
import type { RunStore } from "./contracts.js";
import { LocalImports, readBounded } from "./imports.js";

const USAGE = "Usage: npm run automations:import -- <automation-id> <revision> [waiting-run-id] < bill.pdf";

type StoreFactory = (database: ToroDatabase) => RunStore | Promise<RunStore>;
type ImportConfig = Pick<AppConfig, "TORO_AUTOMATIONS_ENABLED" | "TORO_AUTOMATION_DIR" | "resolvedDbPath">;

async function openStore(database: ToroDatabase): Promise<RunStore> {
  // The specifier is a variable so that this file compiles before the store is merged.
  const specifier: string = "./store.js";
  const { AutomationStore } = await import(specifier) as { AutomationStore: new (database: ToroDatabase) => RunStore };
  return new AutomationStore(database);
}

/** Returns the message for the owner. The document comes only from `input`: there is no path to pass. */
export async function importDocument(
  args: string[],
  input: Readable & { isTTY?: boolean },
  config: ImportConfig,
  createStore: StoreFactory = openStore
): Promise<string> {
  const [automationId, revision, waitingRunId, ...rest] = args;
  if (!automationId || !/^[1-9]\d{0,8}$/.test(revision ?? "") || waitingRunId === "" || rest.length > 0 || input.isTTY) {
    throw new Error(USAGE);
  }
  if (!config.TORO_AUTOMATIONS_ENABLED) throw new Error("Automations are off (TORO_AUTOMATIONS_ENABLED)");

  const bytes = await readBounded(input);
  const database = createDatabase(config.resolvedDbPath);
  try {
    const imports = new LocalImports(database, await createStore(database), config.TORO_AUTOMATION_DIR);
    const run = imports.stage(automationId, Number(revision), bytes, waitingRunId);
    return `Document staged. Run ${run.id} is ${run.status}.`;
  } finally {
    database.close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(await importDocument(process.argv.slice(2), process.stdin, loadConfig()));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
