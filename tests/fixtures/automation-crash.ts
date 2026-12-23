import { join } from "node:path";
import { createDatabase } from "../../src/db/client.js";
import { AutomationStore } from "../../src/automations/store.js";
import { LitequeQueue } from "../../src/automations/queue.js";
import { AutomationControls } from "../../src/automations/controls.js";
import { HandlerRegistry, heartbeat } from "../../src/automations/registry.js";

const [root, point] = process.argv.slice(2);
const db = createDatabase(join(root, "toro.db"));
const store = new AutomationStore(db);
const queue = new LitequeQueue(join(root, "automation-queue.db"));
const controls = new AutomationControls(store, new HandlerRegistry([heartbeat]));
const draft = controls.create({ name: "Crash", handler: "heartbeat", mode: "live", trigger: { kind: "manual" } });
const config = controls.change(draft.id, draft.revision, "resume");
db.sqlite.exec("CREATE TABLE effects(run_id TEXT PRIMARY KEY)");
const run = store.admit(config.id, config.revision, "event-1");

async function barrier(stage: string) {
  if (point !== stage) return;
  process.send!({ stage, id: run.id });
  // Parent sends SIGKILL while there is no possibility of proceeding.
  await new Promise(() => setInterval(() => {}, 60_000));
}
await barrier("before_enqueue");
const [item] = store.due(1);
await queue.enqueue(item);
await barrier("before_ack");
store.dispatched(item);
queue.start(async (delivery) => {
  const claim = store.claim(delivery, 1000);
  if (!claim) throw new Error("Missing claim");
  await barrier("claimed");
  db.sqlite.prepare("INSERT INTO effects VALUES (?)").run(run.id);
  await barrier("effect_committed");
});
