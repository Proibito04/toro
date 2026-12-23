import { join } from "node:path";
import { createDatabase } from "../../src/db/client.js";
import { AutomationStore } from "../../src/automations/store.js";
import { BillApprovals } from "../../src/automations/approvals.js";
import { createBillHandler, fixturePdf } from "../../src/automations/billing/index.js";
import { actionVersion, ApprovalService } from "../../src/services/approval.service.js";

const root = process.argv[2]!;
const database = createDatabase(join(root, "toro.db"));
const store = new AutomationStore(database);
const service = new ApprovalService(database);
const approvals = new BillApprovals(database, store, service, () => true);
const handler = createBillHandler({
  database, approvals, archiveRoot: join(root, "archive"), attachment: async () => fixturePdf(),
});
const config = store.create({
  name: "Synthetic send", handler: "bill", version: 1, mode: "live", trigger: { kind: "manual" },
  parameters: { account: "DEMO-001", provider: "fixture", recipient: "390000000001@s.whatsapp.net", shareBps: 5000 },
}, null);
store.setState(config.id, 1, "resume");
const run = store.admit(config.id, 1, "mail:bill");
const claim = store.claim(store.due(1)[0]!, 60_000)!;
store.finish(claim, await handler.execute({
  ...claim, signal: new AbortController().signal,
  guard() { if (!store.owns(claim)) throw new Error("Lost claim"); },
  checkpoint: step => store.checkpoint(claim, step),
}));
database.sqlite.exec("CREATE TABLE deliveries(id TEXT)");
service.registerHandler("send_whatsapp_message", async () => {
  database.sqlite.prepare("INSERT INTO deliveries VALUES (?)").run(run.id);
  process.send!({ stage: "transport_accepted", id: run.id });
  await new Promise(() => setInterval(() => {}, 60_000));
});
const [action] = service.listPendingActions();
await service.approveBill(action!.id, actionVersion(action!));
