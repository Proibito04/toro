import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Automation, Execution, Run, RunStatus, RunStore } from "../src/automations/contracts.js";
import { createDatabase } from "../src/db/client.js";

export const PDF = Buffer.from("%PDF-1.4\nsynthetic bill\n%%EOF\n");

/** In-memory stand-in for the parts of the run store that imports use. */
export function fakeStore() {
  const configs = new Map<string, Automation>();
  const runs = new Map<string, Run>();
  const find = <T>(map: Map<string, T>, id: string): T => {
    const row = map.get(id);
    if (!row) throw new Error(`Not found: ${id}`);
    return row;
  };
  const addConfig = (over: Partial<Automation> = {}): Automation => {
    const config: Automation = {
      id: "auto_bill", revision: 3, enabled: true, retired: false, nextAt: null, name: "Energy", handler: "bill",
      version: 1, parameters: {}, trigger: { kind: "email", account: "home", provider: "energy" }, mode: "live", ...over,
    };
    configs.set(config.id, config);
    return config;
  };
  const addRun = (status: RunStatus, over: Partial<Run> = {}): Run => {
    const run: Run = {
      id: `run_${runs.size + 1}`, automationId: "auto_bill", revision: 3, eventKey: `email:${runs.size + 1}`,
      preview: false, status, attempts: 1, step: "retrieve", result: null, createdAt: "", updatedAt: "", ...over,
    };
    runs.set(run.id, run);
    return run;
  };
  const store = {
    get: (id: string) => ({ ...find(configs, id) }),
    run: (id: string) => ({ ...find(runs, id) }),
    admit: (id: string, revision: number, eventKey: string) =>
      ({ ...addRun("queued", { automationId: id, revision, eventKey, attempts: 0, step: "" }) }),
    resolve: (id: string, expected: RunStatus, status: RunStatus, result: string) => {
      const run = find(runs, id);
      if (run.status !== expected) return false;
      Object.assign(run, { status, result });
      return true;
    },
  } as unknown as RunStore;
  return { store, configs, runs, addConfig, addRun };
}

export function workspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "toro-import-"));
  const root = path.join(base, "automations");
  const directory = path.join(root, "imports");
  const dbPath = path.join(base, "toro.db");
  const database = createDatabase(dbPath);
  return {
    base, root, directory, dbPath, database,
    files: () => (fs.existsSync(directory) ? fs.readdirSync(directory).sort() : []),
    markers: () => database.sqlite.prepare("SELECT key FROM app_settings WHERE key LIKE 'automation-import:%'")
      .pluck().all() as string[],
    dispose: () => {
      database.close();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

export const context = (run: Run) => ({ run }) as Execution;
