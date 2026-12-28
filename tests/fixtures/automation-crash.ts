import { join } from "node:path";
import { createDatabase } from "../../src/db/client.js";
import { AutomationStore } from "../../src/automations/store.js";
import { LitequeQueue } from "../../src/automations/queue.js";
import { AutomationControls } from "../../src/automations/controls.js";
import { installedRegistry } from "../../src/automations/handlers.js";
import type { Claim } from "../../src/automations/contracts.js";
import { WorkflowEngine, WorkflowRecoveryStore, WorkflowStepApprovals } from "../../src/automations/workflow/index.js";
import { actionVersion, ApprovalService } from "../../src/services/approval.service.js";

const [root, point] = process.argv.slice(2);
const proposal = point === "transport_accepted";
const db = createDatabase(join(root, "toro.db"));
const store = new AutomationStore(db);
const queue = new LitequeQueue(join(root, "automation-queue.db"));
const registry = installedRegistry();
const controls = new AutomationControls(store, registry);
const base = { name: "Crash", mode: "live", trigger: { kind: "manual" } };
const draft = proposal
  ? store.create(registry.validate({
      ...base, handler: "workflow",
      checklist: [{
        id: "send", action: "whatsapp.send", recipient: "390000000001@s.whatsapp.net",
        dedupKey: "2026/0042", text: "The meeting moved to 10:00.",
      }],
    }), null)
  : controls.create({ ...base, handler: "heartbeat" });
const config = controls.change(draft.id, draft.revision, "resume");
db.sqlite.exec("CREATE TABLE effects(run_id TEXT PRIMARY KEY)");
const run = store.admit(config.id, config.revision, "event-1");

async function barrier(stage: string) {
  if (point !== stage) return;
  process.send!({ stage, id: run.id });
  // Parent sends SIGKILL while there is no possibility of proceeding.
  await new Promise(() => setInterval(() => {}, 60_000));
}

/** The worker proposes, the owner approves at once, and the transport has already sent when the process dies. */
async function proposeAndSend(claim: Claim) {
  const service = new ApprovalService(db);
  const recovery = new WorkflowRecoveryStore(db.sqlite);
  const approvals = new WorkflowStepApprovals(db, store, service, recovery);
  const engine = new WorkflowEngine({ store, recovery, approvals, services: {} });
  store.finish(claim, await engine.execute({
    ...claim, signal: new AbortController().signal, checkpoint: step => store.checkpoint(claim, step),
    guard() { if (!store.owns(claim)) throw new Error("Lost claim"); },
  }));
  service.registerHandler("send_whatsapp_message", async () => {
    db.sqlite.prepare("INSERT INTO effects VALUES (?)").run(run.id);
    await barrier("transport_accepted");
  });
  const [action] = service.listPendingActions();
  await approvals.approve(action.id, actionVersion(action));
}

await barrier("before_enqueue");
const [item] = store.due(1);
await queue.enqueue(item);
await barrier("before_ack");
store.dispatched(item);
queue.start(async (delivery) => {
  const claim = store.claim(delivery, proposal ? 60_000 : 1000);
  if (!claim) throw new Error("Missing claim");
  await barrier("claimed");
  if (proposal) return proposeAndSend(claim);
  db.sqlite.prepare("INSERT INTO effects VALUES (?)").run(run.id);
  await barrier("effect_committed");
});
