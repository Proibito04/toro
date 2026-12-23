/** A separate Node process sharing the test's database file. Run by automation-store.test.ts only. */
import { createDatabase } from "../src/db/client.js";
import { AutomationStore } from "../src/automations/store.js";

const [file, action, json] = process.argv.slice(2);
const input = JSON.parse(json);
const database = createDatabase(file);
const store = new AutomationStore(database, input.now === undefined ? undefined : () => input.now);
const die = () => process.kill(process.pid, "SIGKILL");

const actions: Record<string, () => unknown> = {
  admit: () => input.events.map((key: string) => store.admit(input.id, 1, key).id),
  claim: () => input.items.map((item: { runId: string; dispatchId: string }) => store.claim(item, 60_000) !== null),
  advance: () => store.advance(input.id, 1, input.due, input.next, false)?.id ?? null,
  crashAfterAdmit: () => {
    store.admit(input.id, 1, "event");
    die();
  },
  crashInTransaction: () => database.sqlite.transaction(() => {
    store.admit(input.id, 1, "event");
    die();
  })(),
  crashInJob: () => {
    const claim = store.claim(store.due(1)[0], 60_000)!;
    store.checkpoint(claim, "archived");
    die();
  },
};

// Start together: every process is loaded before the first one writes
process.stdout.write("ready\n");
process.stdin.once("data", () => {
  process.stdout.write(`${JSON.stringify(actions[action]())}\n`);
  database.close();
  process.exit(0);
});
