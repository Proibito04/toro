import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { ExternalActionApprovals } from "../src/automations/shared/action-approvals.js";
import { AutomationStore } from "../src/automations/store.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";

const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

/** Real startup and shutdown with an empty HOME, no inherited service configuration or real transports. */
async function launch(root: string, enabled: boolean) {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("No port");
  const port = String(address.port);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const token = randomUUID();
  const child = spawn(process.execPath, ["--import", loader, resolve("src/index.ts")], {
    cwd: root, stdio: "ignore",
    env: {
      PATH: process.env.PATH, HOME: root, CODEX_HOME: root, CODEX_BIN: "/bin/false", T3_URL: "off",
      CODEX_APP_SERVER_SOCKET: "off", TORO_PORT: port, TORO_DB_PATH: join(root, "toro.db"),
      TORO_API_KEY: token, TORO_OAUTH_ENABLED: "false", WHATSAPP_ENABLED: "false", EMAIL_LISTENER_ENABLED: "false",
      STYLE_HUMANIZER_ENABLED: "false", CONTEXT_ENABLED: "false", TORO_AUTOMATION_DIR: join(root, "private"),
      ...(enabled ? { TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_BROWSER: "true", TORO_PRIVATE_URL: "https://toro.test" } : {}),
    },
  });
  const exit = once(child, "exit");
  const stop = async () => {
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 7000);
    try { expect((await exit)[0]).toBe(0); }
    finally { clearTimeout(force); }
  };
  const request = (path: string, body?: unknown, key?: string) =>
    fetch("http://127.0.0.1:" + port + "/api/" + path, {
      method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + token, ...(body ? { "content-type": "application/json" } : {}),
        ...(key ? { "Idempotency-Key": key } : {}) },
      signal: AbortSignal.timeout(3000),
    });
  const api = (path = "", body?: unknown, key?: string) => request("automations" + path, body, key);
  try {
    await Promise.race([
      vi.waitFor(async () => expect((await api()).status).toBe(enabled ? 200 : 404), { timeout: 15_000, interval: 150 }),
      exit.then(() => { throw new Error("Daemon stopped before startup"); }),
    ]);
    return { api, request, stop };
  } catch (error) {
    child.kill("SIGKILL");
    await exit;
    throw error;
  }
}

test("the daemon alone runs the queue, honors manual request IDs and preserves history while disabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "toro-daemon-"));
  try {
    const off = await launch(root, false);
    await off.stop();
    expect(existsSync(join(root, "automation-queue.db"))).toBe(false);
    const { api, stop } = await launch(root, true);
    let id: string;
    let runId: string;
    try {
      expect((await api("/logins")).status).toBe(403); // plain HTTP
      const def = { name: "Test", handler: "heartbeat", version: 1, parameters: {}, trigger: { kind: "manual" } };
      const saved = await (await api("", def)).json();
      expect(saved).toMatchObject({ enabled: false, mode: "preview" });
      id = saved.id;
      const key = randomUUID();
      const submit = async () => (await api("/" + id + "/preview", { revision: 1 }, key)).json();
      const [first, second] = await Promise.all([submit(), submit()]);
      runId = first.id;
      expect(second.id).toBe(runId);
      await vi.waitFor(async () => expect(await (await api("/runs/" + runId)).json()).toMatchObject({
        run: { id: runId, status: "succeeded", preview: true },
        attempts: [{ number: 1, result: "heartbeat_preview", outcome: "succeeded" }],
      }), 5000);
    } finally { await stop(); }
    const paused = await launch(root, false);
    await paused.stop();
    const restarted = await launch(root, true);
    try {
      expect(await (await restarted.api("/" + id + "/history")).json()).toMatchObject([{ id: runId, status: "succeeded" }]);
    } finally { await restarted.stop(); }
  } finally { rmSync(root, { force: true, recursive: true }); }
}, 90_000);

/** Leaves what a stopped daemon does when its worker had proposed something. No installed handler does that yet. */
function proposeOffline(root: string, automationId: string, revision: number) {
  const database = createDatabase(join(root, "toro.db"));
  try {
    const store = new AutomationStore(database);
    const bridge = new ExternalActionApprovals(database, store, new ApprovalService(database), () => true);
    const run = store.admit(automationId, revision, "manual:proposal");
    const claim = store.claim(store.due(1)[0], 60_000)!;
    store.finish(claim, bridge.propose({
      ...claim, signal: new AbortController().signal, guard: () => undefined, checkpoint: () => undefined,
    }, {
      namespace: "reminder", businessKey: "2026/0042", actionType: "send_whatsapp_message",
      payload: { jid: "390000000001@s.whatsapp.net", text: "The meeting moved to 10:00." }, previewText: "The meeting moved to 10:00.",
    }));
    return { runId: run.id, actionId: database.sqlite.prepare("SELECT action_id FROM automation_deliveries").pluck().get() as string };
  } finally { database.close(); }
}

test("a proposal outlives a restart with automations disabled, and leaves with its cancelled run", async () => {
  const root = mkdtempSync(join(tmpdir(), "toro-daemon-proposal-"));
  try {
    const first = await launch(root, true);
    let draft: { id: string; revision: number };
    try {
      const definition = { name: "Synthetic only", handler: "heartbeat", version: 1, mode: "live", trigger: { kind: "manual" }, parameters: {} };
      expect((await first.api("", { ...definition, handler: "bill" })).status).toBe(400);
      draft = await (await first.api("", definition)).json();
      expect(draft).toMatchObject({ enabled: false, mode: "live", revision: 1 });
      const { review } = await (await first.api("/" + draft.id)).json();
      expect((await first.api("/" + draft.id + "/resume", review)).ok).toBe(true);
      const { id } = await (await first.api("/" + draft.id + "/run", review)).json();
      await vi.waitFor(async () => expect(await (await first.api("/runs/" + id)).json()).toMatchObject({
        run: { status: "succeeded", result: "heartbeat_ok", preview: false, attempts: 1 },
      }), 10_000);
      expect(existsSync(join(root, "private", "profiles"))).toBe(false);
    } finally { await first.stop(); }
    const { runId, actionId } = proposeOffline(root, draft.id, 1);

    const off = await launch(root, false);
    try {
      expect((await off.api()).status).toBe(404);
      const attempted = await (await off.request("actions/" + actionId + "/approve", {})).json();
      expect(attempted).toMatchObject({ executed: false, action: { status: "pending" } });
    } finally { await off.stop(); }

    const next = await launch(root, true);
    try {
      expect(await (await next.api("/runs/" + runId)).json()).toMatchObject({ run: { status: "waiting_for_approval", attempts: 1 } });
      expect(await (await next.request("actions/pending")).json()).toMatchObject([{ id: actionId, requestedBy: "automation" }]);
      expect(await (await next.request("mobile/notifications")).json()).toEqual({ items: [] });
      // The ordinary route does not send it either while automations are on
      expect(await (await next.request("actions/" + actionId + "/approve", {})).json()).toMatchObject({ executed: false });
      expect((await next.api("/runs/" + runId + "/cancel", {})).ok).toBe(true);
      await vi.waitFor(async () => expect(await (await next.request("actions/pending")).json()).toEqual([]), 5000);
      expect(await (await next.api("/runs/" + runId)).json()).toMatchObject({ run: { status: "cancelled" } });
    } finally { await next.stop(); }
  } finally { rmSync(root, { force: true, recursive: true }); }
}, 90_000);
