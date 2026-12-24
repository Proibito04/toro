import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test, vi } from "vitest";
import { createDatabase } from "../src/db/client.js";
import { AutomationStore } from "../src/automations/store.js";
import { LitequeQueue } from "../src/automations/queue.js";
import { Dispatcher } from "../src/automations/dispatcher.js";
import { HandlerRegistry, heartbeat } from "../src/automations/registry.js";
import { ExternalActionApprovals, type ExternalActionProposal } from "../src/automations/shared/action-approvals.js";
import { ApprovalService, actionVersion } from "../src/services/approval.service.js";

const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const isolatedEnv = (root: string) => ({
  PATH: process.env.PATH!, HOME: root, CODEX_HOME: root, CODEX_APP_SERVER_SOCKET: "off",
  T3_URL: "off", TORO_DB_PATH: join(root, "toro.db"), TORO_AUTOMATIONS_ENABLED: "true",
  TORO_AUTOMATION_DIR: join(root, "private"), WHATSAPP_ENABLED: "false",
});

async function killAt(root: string, point: string, proposal?: ExternalActionProposal) {
  const child = fork(resolve("tests/fixtures/automation-crash.ts"), [root, point, ...(proposal ? [JSON.stringify(proposal)] : [])], {
    execArgv: ["--import", loader], env: isolatedEnv(root), cwd: root,
  });
  const exit = once(child, "exit");
  try {
    const [message] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(10_000) }),
      exit.then(() => { throw new Error("Child exited before crash barrier"); }),
    ]);
    expect(message.stage).toBe(point);
    return message.id as string;
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
}

test.each(["before_enqueue", "before_ack", "claimed", "effect_committed"])(
  "survives SIGKILL at %s without losing work or repeating an effect", async point => {
    const root = mkdtempSync(join(tmpdir(), "toro-crash-"));
    try {
      const id = await killAt(root, point);
      const db = createDatabase(join(root, "toro.db"));
      // Advance the persisted lease/backoff clock without sleeping through a production timeout.
      let now = Date.now() + 300_000;
      const store = new AutomationStore(db, () => now);
      const queue = new LitequeQueue(join(root, "automation-queue.db"));
      const registry = new HandlerRegistry([{
        ...heartbeat, async execute(ctx) {
          ctx.guard();
          db.sqlite.prepare("INSERT OR IGNORE INTO effects VALUES (?)").run(ctx.run.id);
          return { status: "succeeded", result: "effect_recorded" };
        },
      }]);
      const dispatcher = new Dispatcher(store, registry, queue);
      try {
        dispatcher.start();
        await vi.waitFor(async () => {
          now += 60_000;
          await dispatcher.tick();
          expect(store.run(id).status).toBe("succeeded");
        }, { interval: 100, timeout: 5000 });
        const [config] = store.list();
        expect(store.admit(config.id, config.revision, "event-1").id).toBe(id);
        expect(store.history(config.id)).toHaveLength(1);
        expect(store.due(10)).toEqual([]);
        expect(db.sqlite.prepare("SELECT run_id FROM effects").pluck().all()).toEqual([id]);
      } finally {
        await dispatcher.stop();
        db.close();
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 20_000
);

test("two actual stdio MCP clients open persisted state without starting the queue", async () => {
  const root = mkdtempSync(join(tmpdir(), "toro-stdio-"));
  const clients = [1, 2].map(n => new Client({ name: "smoke-" + n, version: "1" }));
  try {
    await Promise.all(clients.map(client => client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--import", loader, resolve("src/mcp-stdio.ts")],
      cwd: root, env: isolatedEnv(root), stderr: "pipe",
    }))));
    for (const client of clients) {
      const tools = await client.listTools();
      expect(tools.tools.some(tool => tool.name.includes("automation"))).toBe(true);
    }
    expect(existsSync(join(root, "toro.db"))).toBe(true);
    expect(existsSync(join(root, "automation-queue.db"))).toBe(false);
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("SIGKILL after mocked acceptance requires manual reconciliation even on another copy", async () => {
  const root = mkdtempSync(join(tmpdir(), "toro-uncertain-"));
  const proposal: ExternalActionProposal = {
    namespace: "reminder", businessKey: "2026/0042", actionType: "send_whatsapp_message",
    payload: { jid: "390000000001@s.whatsapp.net", text: "The meeting moved to 10:00." }, previewText: "The meeting moved to 10:00.",
  };
  try {
    const id = await killAt(root, "transport_accepted", proposal);
    const db = createDatabase(join(root, "toro.db"));
    let now = Date.now();
    const store = new AutomationStore(db, () => now);
    const service = new ApprovalService(db);
    const send = vi.fn();
    service.registerHandler("send_whatsapp_message", send);
    const approvals = new ExternalActionApprovals(db, store, service, () => true);
    const executed: string[] = [];
    const registry = new HandlerRegistry([{
      ...heartbeat, async execute(ctx) {
        executed.push(ctx.run.id);
        return approvals.propose(ctx, proposal);
      },
    }]);
    const dispatcher = new Dispatcher(store, registry, new LitequeQueue(join(root, "automation-queue.db")));
    try {
      // A stale cancel during the interruption must not hide an unknown outcome.
      expect(store.cancel(id).status).toBe("waiting_for_approval");
      approvals.reconcile();
      expect(store.run(id)).toMatchObject({ status: "uncertain", result: "delivery_uncertain" });
      expect(() => store.retry(id)).toThrow();
      const actionId = db.sqlite.prepare("SELECT action_id FROM automation_deliveries").pluck().get() as string;
      expect((await approvals.approve(actionId, actionVersion(service.getAction(actionId)!))).executed).toBe(false);

      // The killed worker never acknowledged its delivery. The queue hands it out again, together with a new copy.
      const next = store.admit(store.run(id).automationId, 1, "event-2");
      dispatcher.start();
      await vi.waitFor(async () => {
        now += 60_000;
        await dispatcher.tick();
        expect(store.run(next.id)).toMatchObject({ status: "review", result: "earlier_delivery_uncertain" });
      }, { interval: 100, timeout: 5000 });
      expect(executed).toEqual([next.id]);
      expect(store.run(id)).toMatchObject({ status: "uncertain", attempts: 1 });
      expect(service.listPendingActions()).toEqual([]);
      expect(send).not.toHaveBeenCalled();
      expect(db.sqlite.prepare("SELECT run_id FROM effects").pluck().all()).toEqual([id]);
    } finally {
      await dispatcher.stop();
      db.close();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);
