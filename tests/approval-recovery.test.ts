import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installedRegistry } from "../src/automations/handlers.js";
import { AutomationStore } from "../src/automations/store.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { ApprovalService, actionVersion, type CreatePendingActionInput } from "../src/services/approval.service.js";
import { messageStep } from "./automation-approvals-fixture.js";

const repoRoot = resolve(".");
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const cliEntry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const stdioEntry = fileURLToPath(new URL("../src/mcp-stdio.ts", import.meta.url));
const daemonEntry = resolve("src/index.ts");
const OWNER = "42";
const REMEMBERED_OWNER = "712345";
const PRIOR_TS = "2026-12-20T09:15:00.000Z";

interface TraceEvent {
  kind: string;
  rows?: Array<{ id: string; requested_by: string; status: string }>;
  deliveries?: Array<{ action_id: string; state: string }>;
  waAttachments?: number;
  method?: string;
  chatId?: string;
  text?: string;
  parseMode?: unknown;
  linkPreviewDisabled?: boolean;
  isRecovery?: boolean;
  ready?: boolean;
  activeIntervals?: number;
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const openMemoryDb = () => {
  const db = createDatabase(":memory:");
  cleanups.push(() => db.close());
  return db;
};

const makeTempDir = () => {
  const root = mkdtempSync(join(tmpdir(), "toro-c2b-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

function withFileDb<T>(dbPath: string, fn: (db: ToroDatabase, approvals: ApprovalService) => T): T {
  const db = createDatabase(dbPath);
  try { return fn(db, new ApprovalService(db)); }
  finally { db.close(); }
}

function forceApproved(db: ToroDatabase, id: string, resolvedAt: string | null = PRIOR_TS): void {
  db.sqlite.prepare("UPDATE pending_actions SET status = 'approved', resolved_at = ? WHERE id = ?").run(resolvedAt, id);
}

function seedApproved(db: ToroDatabase, approvals: ApprovalService, input: CreatePendingActionInput, resolvedAt: string | null = PRIOR_TS) {
  const row = approvals.createPendingAction(input);
  forceApproved(db, row.id, resolvedAt);
  return row;
}

function expectInterruptedResult(resultJson: string | null): void {
  const parsed = JSON.parse(resultJson ?? "{}") as { interrupted?: boolean; error?: string };
  expect(parsed.interrupted).toBe(true);
  expect(parsed.error).toMatch(/interrupted/i);
  expect(parsed.error).toMatch(/check.*before trying again/i);
}

const recoverySends = (events: TraceEvent[]) =>
  events.filter((e) => e.kind === "telegram_send" && e.isRecovery);

async function reservePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No ephemeral port");
  await new Promise<void>((done) => server.close(() => done()));
  return addr.port;
}

const baseEnv = (root: string, dbPath: string, extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH, HOME: root, TMPDIR: root, CODEX_HOME: root, CODEX_BIN: "/bin/false",
  T3_URL: "off", CODEX_APP_SERVER_SOCKET: "off", TORO_DB_PATH: dbPath, TORO_HOST: "127.0.0.1",
  TORO_OAUTH_ENABLED: "false", WHATSAPP_ENABLED: "false", EMAIL_LISTENER_ENABLED: "false",
  STYLE_HUMANIZER_ENABLED: "false", CONTEXT_ENABLED: "false", TORO_AUTOMATIONS_ENABLED: "false",
  TORO_AUTOMATION_DIR: join(root, "private"), LOG_LEVEL: "info", ...extra,
});

/** Runs real src/index.ts with bind/timer/Telegram/WhatsApp test hooks (zero network or external files). */
function writeDaemonHarness(root: string): string {
  const harnessPath = join(root, "daemon-harness.mjs");
  if (existsSync(harnessPath)) return harnessPath;
  writeFileSync(harnessPath, `
import { once } from "node:events";
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Server } from "node:net";
import { pathToFileURL } from "node:url";

const root = process.env.TEST_REPO_ROOT;
const req = createRequire(root + "/package.json");
const Database = req("better-sqlite3");
const { HttpError } = req("grammy");
const eventsFile = process.env.TEST_EVENTS_FILE;
const trace = (event) => { if (eventsFile) appendFileSync(eventsFile, JSON.stringify(event) + "\\n"); };
const isRecoveryText = (text) => /approved actions? (was|were) interrupted/i.test(text);

const activeIntervals = new Set();
const fastTimers = process.env.TEST_FAST_TIMERS === "1";
const origSetTimeout = globalThis.setTimeout;
const origSetInterval = globalThis.setInterval;
const origClearInterval = globalThis.clearInterval;
globalThis.setTimeout = function (fn, ms, ...args) {
  return origSetTimeout.call(this, fn, fastTimers && ms === 30_000 ? 40 : ms, ...args);
};
globalThis.setInterval = function (fn, ms, ...args) {
  const id = origSetInterval.call(this, fn, fastTimers && ms === 1_000 ? 15 : ms, ...args);
  activeIntervals.add(id);
  return id;
};
globalThis.clearInterval = function (id) {
  activeIntervals.delete(id);
  return origClearInterval.call(this, id);
};
const origExit = process.exit.bind(process);
process.exit = (code) => { trace({ kind: "exit_timers", activeIntervals: activeIntervals.size }); return origExit(code); };

const snapshotDb = (kind) => {
  const db = new Database(process.env.TORO_DB_PATH, { readonly: true, fileMustExist: true });
  try {
    trace({
      kind,
      rows: db.prepare("SELECT id, requested_by, status FROM pending_actions ORDER BY id").all(),
      deliveries: db.prepare("SELECT action_id, state FROM automation_deliveries ORDER BY action_id").all(),
      waAttachments: db.prepare("SELECT COUNT(*) FROM pending_whatsapp_attachments").pluck().get(),
    });
  } finally { db.close(); }
};
const origListen = Server.prototype.listen;
let primaryBound = false;
Server.prototype.listen = function (...args) {
  snapshotDb("pre_bind");
  this.once("listening", () => { primaryBound = true; snapshotDb("on_listening"); });
  return origListen.apply(this, args);
};

if (process.env.TEST_HOLD_LOCALHOST_LOOKUP === "1") {
  const origLookup = dns.lookup;
  dns.lookup = function (host, opts, cb) {
    if (host !== "localhost" || !opts?.all) return origLookup.apply(this, arguments);
    const answer = () => cb(null, [{ address: "127.0.0.1", family: 4 }]);
    if (!primaryBound) return process.nextTick(answer);
    process.send?.({ kind: "secondary_lookup" });
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(guard); answer(); } };
    const guard = setTimeout(finish, 3000);
    process.once("message", finish);
  };
}

if (process.env.TEST_MOCK_WHATSAPP_IPC === "1") {
  const { WhatsAppService } = await import(pathToFileURL(root + "/src/services/whatsapp.service.ts").href);
  WhatsAppService.prototype.sendDocument = async ({ fileName }) => {
    process.send?.({ kind: "wa_doc", fileName });
    if (fileName === "A.pdf") await once(process, "message");
    return { sent: true };
  };
  WhatsAppService.prototype.sendMessage = async ({ text }) => {
    process.send?.({ kind: "wa_text", text });
    return { sent: true };
  };
}

const { TelegramBotService } = await import(pathToFileURL(root + "/src/bot/telegram.bot.ts").href);
let botServiceRef = null;
let startupComplete = false;
let offlineLeft = Number(process.env.TEST_OFFLINE_GETME ?? "0");
const origStart = TelegramBotService.prototype.start;
TelegramBotService.prototype.start = function () {
  botServiceRef = this;
  let messageId = 1000;
  const info = { id: 999, is_bot: true, first_name: "Toro", username: "toro_test_bot" };
  const origCreateBot = this.deps.createBot;
  this.deps.createBot = (token) => {
    const bot = origCreateBot(token);
    bot.start = async () => undefined;
    bot.stop = async () => undefined;
    bot.api.config.use(async (_next, method, payload) => {
      if (method === "getMe") {
        if (process.env.TEST_FAIL_BOT_START === "1") return { ok: false, error_code: 401, description: "Unauthorized" };
        if (offlineLeft > 0) {
          if (startupComplete) offlineLeft--;
          throw new HttpError("Network request for 'getMe' failed!", new Error("ENOTFOUND"));
        }
        return { ok: true, result: info };
      }
      if (method === "sendMessage" || method === "sendRichMessage") {
        const text = payload.rich_message?.markdown ?? payload.rich_message?.html ?? payload.text ?? "";
        const isRecovery = isRecoveryText(text);
        trace({
          kind: "telegram_send", method, chatId: String(payload.chat_id), text, isRecovery,
          parseMode: payload.parse_mode ?? null,
          linkPreviewDisabled: payload.link_preview_options?.is_disabled === true,
          ready: this.isReady(),
        });
        if (isRecovery && process.env.TEST_AMBIGUOUS_SEND === "1") {
          throw new HttpError("Network request for 'sendMessage' failed!", new Error("ECONNRESET"));
        }
        if (isRecovery && process.env.TEST_HOLD_RECOVERY_SEND === "1") {
          await new Promise(() => undefined);
        }
        return { ok: true, result: { message_id: ++messageId } };
      }
      return { ok: true, result: true };
    });
    return bot;
  };
  return origStart.call(this);
};

const { RetentionService } = await import(pathToFileURL(root + "/src/services/retention.service.ts").href);
const origRetentionStart = RetentionService.prototype.start;
RetentionService.prototype.start = function (...args) {
  trace({ kind: "startup_complete", ready: botServiceRef?.isReady() ?? false });
  startupComplete = true;
  return origRetentionStart.apply(this, args);
};

await import(pathToFileURL(root + "/src/index.ts").href);
`);
  return harnessPath;
}

async function launchDaemon(
  root: string,
  dbPath: string,
  options: { useHarness?: boolean; port?: number; ipc?: boolean; env?: Record<string, string> } = {}
) {
  const port = options.port ?? (await reservePort());
  const token = randomUUID();
  const eventsFile = join(root, `events-${randomUUID()}.jsonl`);
  const entry = options.useHarness ? writeDaemonHarness(root) : daemonEntry;
  let output = "";
  const child = spawn(process.execPath, ["--import", loader, entry], {
    cwd: root,
    stdio: options.ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    env: baseEnv(root, dbPath, {
      TORO_PORT: String(port),
      TORO_API_KEY: token,
      ...(options.useHarness ? { TEST_REPO_ROOT: repoRoot, TEST_EVENTS_FILE: eventsFile } : {}),
      ...options.env,
    }),
  });
  child.stdout?.on("data", (chunk) => { output += String(chunk); });
  child.stderr?.on("data", (chunk) => { output += String(chunk); });

  const exit = once(child, "exit");
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 7000);
    try {
      const [code, signal] = await exit;
      expect({ code, signal }, output).toEqual({ code: 0, signal: null });
    } finally {
      clearTimeout(force);
    }
  };
  cleanups.push(stop);

  const request = (apiPath: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/${apiPath}`, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      signal: AbortSignal.timeout(10_000),
    });

  const readEvents = (): TraceEvent[] =>
    existsSync(eventsFile)
      ? readFileSync(eventsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as TraceEvent)
      : [];

  try {
    await Promise.race([
      vi.waitFor(async () => {
        expect((await request("actions/pending")).status).toBe(200);
        if (options.useHarness) expect(readEvents().some((e) => e.kind === "startup_complete")).toBe(true);
      }, { timeout: 15_000, interval: 100 }),
      exit.then(([code, signal]) => { throw new Error(`Daemon exited early (${code}/${signal}):\n${output}`); }),
    ]);
    return { child, port, token, request, stop, readEvents, getOutput: () => output };
  } catch (err) {
    if (child.exitCode === null) { child.kill("SIGKILL"); await exit; }
    throw err;
  }
}

describe("Approval startup recovery (C2b)", () => {
  it("settles leftover approved non-automation rows once without replaying handlers or touching automation rows", async () => {
    const db = openMemoryDb();
    const approvals = new ApprovalService(db);
    const handlers = {
      send_whatsapp_message: vi.fn(async () => ({ sent: true })),
      send_email: vi.fn(async () => ({ sent: true })),
      save_memory: vi.fn(async () => ({ saved: true })),
      create_reminder: vi.fn(async () => ({ created: true })),
    };
    approvals.registerHandler("send_whatsapp_message", handlers.send_whatsapp_message);
    approvals.registerHandler("send_email", handlers.send_email);
    approvals.registerHandler("save_memory", handlers.save_memory);
    approvals.registerHandler("create_reminder", handlers.create_reminder);

    const wa = seedApproved(db, approvals, {
      actionType: "send_whatsapp_message", requestedBy: "brain",
      payload: { jid: "393331112222@s.whatsapp.net", text: "See attached" }, previewText: "WhatsApp",
      whatsappAttachment: { filename: "note.pdf", contentType: "application/pdf", content: Buffer.from("%PDF-1.4") },
    });
    const email = seedApproved(db, approvals, {
      actionType: "send_email", requestedBy: "triage",
      payload: { to: "ada@example.test", subject: "Update", text: "Sent" }, previewText: "Email",
    }, null);
    const memory = seedApproved(db, approvals, {
      actionType: "save_memory", requestedBy: "api",
      payload: { title: "Remember", content: "Details" }, previewText: "Memory",
    });
    const reminder = seedApproved(db, approvals, {
      actionType: "create_reminder", requestedBy: "mcp",
      payload: { title: "Call studio" }, previewText: "Reminder",
    });
    const auto = seedApproved(db, approvals, {
      actionType: "send_whatsapp_message", requestedBy: "automation",
      payload: { jid: "393339999999@s.whatsapp.net", text: "Auto" }, previewText: "Automation",
    });
    const pending = approvals.createPendingAction({
      actionType: "save_memory", payload: { title: "Pending", content: "Wait" }, previewText: "Pending",
    });
    const oldFailed = approvals.createPendingAction({
      actionType: "save_memory", payload: { title: "Old", content: "Old" }, previewText: "Old",
    });
    db.sqlite
      .prepare("UPDATE pending_actions SET status = 'failed', resolved_at = ?, result_json = ? WHERE id = ?")
      .run("2026-12-19T12:00:00.000Z", JSON.stringify({ error: "prior failure" }), oldFailed.id);

    const onChange = vi.fn();
    approvals.onChange(onChange);

    const expected = [
      { id: wa.id, actionType: "send_whatsapp_message" },
      { id: email.id, actionType: "send_email" },
      { id: memory.id, actionType: "save_memory" },
      { id: reminder.id, actionType: "create_reminder" },
    ].sort((a, b) => a.id.localeCompare(b.id));
    expect(approvals.recoverInterruptedActions().sort((a, b) => a.id.localeCompare(b.id))).toEqual(expected);
    expect(onChange).toHaveBeenCalledTimes(1);

    for (const id of [wa.id, email.id, memory.id, reminder.id]) {
      const row = approvals.getAction(id)!;
      expect(row.status).toBe("failed");
      expect(row.resolvedAt).toBeTruthy();
      expectInterruptedResult(row.resultJson);
    }
    expect(approvals.getAction(wa.id)?.resolvedAt).toBe(PRIOR_TS);
    expect(
      db.sqlite.prepare("SELECT COUNT(*) FROM pending_whatsapp_attachments WHERE action_id = ?").pluck().get(wa.id)
    ).toBe(0);

    for (const fn of Object.values(handlers)) expect(fn).not.toHaveBeenCalled();
    expect(await approvals.approveAction(wa.id)).toMatchObject({ executed: false, action: { status: "failed" } });
    await expect(
      approvals.resolveReviewedActions([{ id: email.id, version: actionVersion(email) }], "approve")
    ).rejects.toThrow();
    for (const fn of Object.values(handlers)) expect(fn).not.toHaveBeenCalled();

    expect(approvals.getAction(auto.id)).toMatchObject({ status: "approved", resolvedAt: PRIOR_TS, resultJson: null });
    expect(approvals.getAction(pending.id)?.status).toBe("pending");
    expect(approvals.getAction(oldFailed.id)?.resultJson).toBe(JSON.stringify({ error: "prior failure" }));

    // Second start is a no-op
    const restarted = new ApprovalService(db);
    const restartedHandler = vi.fn(async () => ({ sent: true }));
    restarted.registerHandler("send_whatsapp_message", restartedHandler);
    const secondChange = vi.fn();
    restarted.onChange(secondChange);
    expect(restarted.recoverInterruptedActions()).toEqual([]);
    expect(secondChange).not.toHaveBeenCalled();
    expect(restartedHandler).not.toHaveBeenCalled();
    expect(restarted.getAction(auto.id)?.status).toBe("approved");
    expect(restarted.getAction(wa.id)?.resolvedAt).toBe(PRIOR_TS);

    // Silent startup mode settles without notifying subscribers
    const silentRow = seedApproved(db, approvals, {
      actionType: "save_memory", requestedBy: "brain", payload: { title: "Silent", content: "No emit" }, previewText: "Silent",
    });
    expect(restarted.recoverInterruptedActions({ emit: false })).toEqual([{ id: silentRow.id, actionType: "save_memory" }]);
    expect(restarted.getAction(silentRow.id)?.status).toBe("failed");
    expect(secondChange).not.toHaveBeenCalled();
  });

  it("does not interfere with an approved action actively sending in the current process", async () => {
    const db = openMemoryDb();
    const approvals = new ApprovalService(db);
    let finishSend!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      approvals.registerHandler("send_whatsapp_message", async () => {
        resolveStarted();
        await new Promise<void>((done) => { finishSend = done; });
        return { sent: true };
      });
    });

    const active = approvals.createPendingAction({
      actionType: "send_whatsapp_message", payload: { jid: "393331112222@s.whatsapp.net", text: "In flight" }, previewText: "In flight",
    });
    const stale = seedApproved(db, approvals, {
      actionType: "save_memory", requestedBy: "triage", payload: { title: "Stale", content: "Leftover" }, previewText: "Stale",
    });

    const execution = approvals.approveAction(active.id);
    await started;
    expect(approvals.isSending(active.id)).toBe(true);
    expect(approvals.recoverInterruptedActions()).toEqual([{ id: stale.id, actionType: "save_memory" }]);
    expect(approvals.getAction(active.id)?.status).toBe("approved");
    expect(approvals.getAction(stale.id)?.status).toBe("failed");

    finishSend();
    expect(await execution).toMatchObject({ executed: true, action: { status: "executed" } });
  });

  it("settles only on successful bind without triggering early automation reconciliation, and delivers one plain-text notice", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "toro.db");
    const { nonAutoIds, overdueAutoId, approvedAutoId } = withFileDb(dbPath, (db, svc) => {
      db.setSetting("telegram_owner_chat_id", REMEMBERED_OWNER);
      const nonAutoIds = Array.from({ length: 12 }, (_, i) => seedApproved(db, svc, {
        actionType: i % 2 === 0 ? "send_whatsapp_message" : "send_email",
        requestedBy: i % 2 === 0 ? "brain" : "triage",
        payload: i % 2 === 0 ? { jid: "393331112222@s.whatsapp.net", text: `m${i}` } : { to: "a@example.test", subject: `s${i}`, text: "b" },
        previewText: `PRIVATE_PREVIEW_SECRET_${i}`,
      }).id);

      const store = new AutomationStore(db);
      const { request } = messageStep(db, store, svc);
      const proposeRun = (key: string) => {
        const jid = "393339999999@s.whatsapp.net";
        const automation = store.create(installedRegistry().validate({
          name: "Synthetic", handler: "workflow", mode: "live", trigger: { kind: "manual" },
          checklist: [{ id: "send", action: "whatsapp.send", recipient: jid, text: key, dedupKey: key }],
        }), null);
        store.setState(automation.id, 1, "resume");
        const run = store.admit(automation.id, 1, key);
        const claim = store.claim(store.due(1).find((d) => d.runId === run.id)!, 60_000)!;
        const proposal = request({
          ...claim, signal: new AbortController().signal, guard: () => undefined, checkpoint: () => undefined,
        }, { jid, text: key, dedupKey: key });
        if (proposal.kind !== "waiting") throw new Error("Missing workflow approval");
        store.finish(claim, proposal.outcome);
        return proposal.actionId;
      };

      const overdueAutoId = proposeRun("overdue-proposal");
      const approvedAutoId = proposeRun("approved-midflight");
      db.sqlite.prepare("UPDATE pending_actions SET expires_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", overdueAutoId);
      db.sqlite.prepare(`
        INSERT INTO pending_whatsapp_attachments(action_id, filename, content_type, size_bytes, sha256, content, created_at)
        VALUES(?, 'doc.pdf', 'application/pdf', 4, 'deadbeef', X'25504446', ?)
      `).run(overdueAutoId, PRIOR_TS);
      forceApproved(db, approvedAutoId);
      db.sqlite.prepare("UPDATE automation_deliveries SET state = 'sending' WHERE action_id = ?").run(approvedAutoId);
      return { nonAutoIds, overdueAutoId, approvedAutoId };
    });

    const env = { TORO_AUTOMATIONS_ENABLED: "true", TORO_PRIVATE_URL: "https://toro.test", TELEGRAM_BOT_TOKEN: "123456:TEST" };
    const first = await launchDaemon(root, dbPath, { useHarness: true, env });
    try {
      await vi.waitFor(() => expect(recoverySends(first.readEvents())).toHaveLength(1), { timeout: 5_000, interval: 25 });
      const events = first.readEvents();
      const preBindIdx = events.findIndex((e) => e.kind === "pre_bind");
      const onListenIdx = events.findIndex((e) => e.kind === "on_listening");
      const sendIdx = events.findIndex((e) => e.kind === "telegram_send" && e.isRecovery);
      expect(preBindIdx).toBeGreaterThanOrEqual(0);
      expect(onListenIdx).toBeGreaterThan(preBindIdx);
      expect(sendIdx).toBeGreaterThan(onListenIdx);

      // Before bind: recovery has NOT mutated rows yet
      const beforeBind = new Map(events[preBindIdx].rows!.map((r) => [r.id, r.status]));
      for (const id of nonAutoIds) expect(beforeBind.get(id)).toBe("approved");

      // Synchronously on winning 'listening' (before any HTTP request & before automations.start()):
      // non-automation rows are settled, while automation proposals/BLOBs/deliveries are untouched
      const atListen = new Map(events[onListenIdx].rows!.map((r) => [r.id, r.status]));
      for (const id of nonAutoIds) expect(atListen.get(id)).toBe("failed");
      expect(atListen.get(overdueAutoId)).toBe("pending");
      expect(atListen.get(approvedAutoId)).toBe("approved");
      expect(events[onListenIdx].waAttachments).toBe(1);
      const deliveriesAtListen = new Map(events[onListenIdx].deliveries!.map((d) => [d.action_id, d.state]));
      expect(deliveriesAtListen.get(overdueAutoId)).toBe("proposed");
      expect(deliveriesAtListen.get(approvedAutoId)).toBe("sending");

      // The workflow coordinator reconciles only after automations.start().
      const after = withFileDb(dbPath, (db, svc) => ({
        overdue: svc.getAction(overdueAutoId)!,
        approved: svc.getAction(approvedAutoId)!,
        waCount: db.sqlite.prepare("SELECT COUNT(*) FROM pending_whatsapp_attachments WHERE action_id = ?").pluck().get(overdueAutoId),
        approvedDelivery: db.sqlite.prepare("SELECT state FROM automation_deliveries WHERE action_id = ?").pluck().get(approvedAutoId),
      }));
      expect(after.overdue.status).toBe("expired");
      expect(after.waCount).toBe(0);
      expect(after.approved.status).toBe("approved");
      expect(after.approvedDelivery).toBe("uncertain");

      const [sent] = recoverySends(events);
      expect(sent).toMatchObject({ method: "sendMessage", chatId: REMEMBERED_OWNER, parseMode: null, linkPreviewDisabled: true, ready: true });
      expect(sent.text).toMatch(/12 approved actions/i);
      expect(sent.text).toMatch(/interrupted/i);
      expect(sent.text).toMatch(/check.*before trying again/i);
      expect(sent.text).toContain("and 2 more");
      expect(sent.text).not.toContain(overdueAutoId);
      expect(sent.text).not.toContain(approvedAutoId);
      expect(sent.text).not.toContain("PRIVATE_PREVIEW_SECRET");
    } finally {
      await first.stop();
    }

    const second = await launchDaemon(root, dbPath, { useHarness: true, env });
    try {
      expect(recoverySends(second.readEvents())).toHaveLength(0);
    } finally {
      await second.stop();
    }
  }, 60_000);

  it("leaves live batches and stale rows untouched when a second daemon fails to bind the occupied port", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "toro.db");

    // 1. Live in-flight WhatsApp document batch + duplicate daemon hitting EADDRINUSE
    const { actions, groupId } = withFileDb(dbPath, (_db, svc) =>
      svc.createActionBatch(["A", "B"].map((name) => ({
        actionType: "send_whatsapp_message" as const,
        previewText: name,
        payload: { jid: "393331112222@s.whatsapp.net", text: `caption-${name}` },
        whatsappAttachment: { filename: `${name}.pdf`, contentType: "application/pdf", content: Buffer.from(`%PDF-${name}`) },
      })))
    );
    const items = actions.map((row) => ({ id: row.id, version: actionVersion(row) }));

    const primary = await launchDaemon(root, dbPath, {
      useHarness: true,
      ipc: true,
      env: { TEST_MOCK_WHATSAPP_IPC: "1" },
    });
    try {
      const transportCalls: Array<{ kind: string; fileName?: string; text?: string }> = [];
      primary.child.on("message", (msg: { kind: string; fileName?: string; text?: string }) => transportCalls.push(msg));
      const firstDoc = once(primary.child, "message");
      const approvePromise = primary.request(`mobile/decisions/groups/${groupId}/approve`, { items });
      let released = false;
      try {
        await firstDoc;

        // Spawn duplicate daemon on the exact same DB & port while A.pdf is held open
        const dup = spawnSync(process.execPath, ["--import", loader, daemonEntry], {
          cwd: root,
          encoding: "utf8",
          timeout: 20_000,
          env: baseEnv(root, dbPath, { TORO_PORT: String(primary.port), TORO_API_KEY: randomUUID() }),
        });
        expect(dup.status).not.toBe(0);
        expect(dup.stderr + dup.stdout).toMatch(/EADDRINUSE/);

        // Both rows must remain approved with both attachment BLOBs intact while A.pdf is held
        const midState = withFileDb(dbPath, (_db, svc) =>
          actions.map(({ id }) => ({ status: svc.getAction(id)!.status, hasFile: svc.getWhatsAppAttachment(id) !== null }))
        );
        expect(midState).toEqual([{ status: "approved", hasFile: true }, { status: "approved", hasFile: true }]);

        released = true;
        primary.child.send("resume");
        const results = (await (await approvePromise).json()) as Array<{ status: string }>;
        expect(results.map((r) => r.status)).toEqual(["executed", "executed"]);
        expect(transportCalls).toEqual([
          { kind: "wa_doc", fileName: "A.pdf" },
          { kind: "wa_doc", fileName: "B.pdf" },
        ]);
      } finally {
        if (!released && primary.child.connected) primary.child.send("resume");
        await approvePromise.catch(() => undefined);
      }
    } finally {
      await primary.stop();
    }

    // 2. Occupied port with genuinely stale row: failed boot consumes nothing; next winning daemon settles & notifies once
    const staleId = withFileDb(dbPath, (db, svc) =>
      seedApproved(db, svc, { actionType: "save_memory", payload: { title: "Stale", content: "Body" }, previewText: "Stale" }).id
    );
    const blocker = createServer().listen(0, "127.0.0.1");
    await once(blocker, "listening");
    const blockedPort = (blocker.address() as { port: number }).port;
    try {
      const failedBoot = spawnSync(process.execPath, ["--import", loader, daemonEntry], {
        cwd: root,
        encoding: "utf8",
        timeout: 20_000,
        env: baseEnv(root, dbPath, { TORO_PORT: String(blockedPort), TORO_API_KEY: randomUUID() }),
      });
      expect(failedBoot.status).not.toBe(0);
      expect(withFileDb(dbPath, (_db, svc) => svc.getAction(staleId)!.status)).toBe("approved");
    } finally {
      await new Promise<void>((done) => blocker.close(() => done()));
    }

    const winner = await launchDaemon(root, dbPath, {
      useHarness: true,
      port: blockedPort,
      env: { TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: OWNER },
    });
    try {
      await vi.waitFor(() => expect(recoverySends(winner.readEvents())).toHaveLength(1), { timeout: 5_000, interval: 25 });
      expect(withFileDb(dbPath, (_db, svc) => svc.getAction(staleId)!.status)).toBe("failed");
      expect(recoverySends(winner.readEvents())[0].text).toContain(staleId);
    } finally {
      await winner.stop();
    }
  }, 90_000);

  it("defers offline notice cleanly, does not block startup/SIGTERM on held send, and handles ambiguous or failed bot", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "toro.db");
    const seedOne = (label: string) => withFileDb(dbPath, (db, svc) =>
      seedApproved(db, svc, { actionType: "save_memory", payload: { title: label, content: "Body" }, previewText: label }).id
    );
    const botEnv = { TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: OWNER, TEST_FAST_TIMERS: "1" };

    // A. Held ready-bot sendMessage does not block startup services or SIGTERM graceful shutdown
    const heldId = seedOne("held-send");
    const held = await launchDaemon(root, dbPath, { useHarness: true, env: { ...botEnv, TEST_HOLD_RECOVERY_SEND: "1" } });
    try {
      expect(withFileDb(dbPath, (_db, svc) => svc.getAction(heldId)!.status)).toBe("failed");
      await vi.waitFor(() => expect(recoverySends(held.readEvents())).toHaveLength(1), { timeout: 5_000, interval: 25 });
      expect(held.readEvents().some((e) => e.kind === "startup_complete")).toBe(true);
    } finally {
      await held.stop();
    }
    expect(held.getOutput()).toContain("Shutting down Toro...");

    // B. Offline -> ready -> single send -> second start sends 0
    const offlineId = seedOne("offline-to-ready");
    const offline = await launchDaemon(root, dbPath, { useHarness: true, env: { ...botEnv, TEST_OFFLINE_GETME: "2" } });
    try {
      expect(withFileDb(dbPath, (_db, svc) => svc.getAction(offlineId)!.status)).toBe("failed");
      expect(offline.readEvents().find((e) => e.kind === "startup_complete")?.ready).toBe(false);
      await vi.waitFor(() => expect(recoverySends(offline.readEvents())).toHaveLength(1), { timeout: 5_000, interval: 25 });
      const [sent] = recoverySends(offline.readEvents());
      expect(sent).toMatchObject({ method: "sendMessage", chatId: OWNER, parseMode: null, linkPreviewDisabled: true, ready: true });
      expect(sent.text).toContain(offlineId);
      await new Promise((done) => setTimeout(done, 80));
      expect(recoverySends(offline.readEvents())).toHaveLength(1);
    } finally {
      await offline.stop();
    }
    expect(offline.readEvents().find((e) => e.kind === "exit_timers")?.activeIntervals).toBe(0);

    const secondOffline = await launchDaemon(root, dbPath, { useHarness: true, env: botEnv });
    try {
      expect(recoverySends(secondOffline.readEvents())).toHaveLength(0);
    } finally {
      await secondOffline.stop();
    }

    // C. Shutdown while still offline leaves 0 active intervals
    const stillOfflineId = seedOne("shutdown-offline");
    const stuckOffline = await launchDaemon(root, dbPath, { useHarness: true, env: { ...botEnv, TEST_OFFLINE_GETME: "99" } });
    try {
      expect(withFileDb(dbPath, (_db, svc) => svc.getAction(stillOfflineId)!.status)).toBe("failed");
      expect(recoverySends(stuckOffline.readEvents())).toHaveLength(0);
    } finally {
      await stuckOffline.stop();
    }
    expect(stuckOffline.readEvents().find((e) => e.kind === "exit_timers")?.activeIntervals).toBe(0);

    // D. Ambiguous send error (response lost after accepted) -> 1 send, NO fallback, warning logged
    const ambigId = seedOne("ambiguous-send");
    const ambig = await launchDaemon(root, dbPath, { useHarness: true, env: { ...botEnv, TEST_AMBIGUOUS_SEND: "1" } });
    try {
      expect(withFileDb(dbPath, (_db, svc) => svc.getAction(ambigId)!.status)).toBe("failed");
      await vi.waitFor(() => expect(ambig.getOutput()).toContain("Could not notify owner about interrupted approvals"), { timeout: 5_000, interval: 25 });
      expect(recoverySends(ambig.readEvents())).toHaveLength(1);
    } finally {
      await ambig.stop();
    }

    // E. Permanent bot startup failure (401) -> existing error logged, 0 recovery sends
    const failStartId = seedOne("bot-start-failure");
    const startFail = await launchDaemon(root, dbPath, { useHarness: true, env: { ...botEnv, TEST_FAIL_BOT_START: "1" } });
    try {
      expect(withFileDb(dbPath, (_db, svc) => svc.getAction(failStartId)!.status)).toBe("failed");
      expect(recoverySends(startFail.readEvents())).toHaveLength(0);
      expect(startFail.getOutput()).toContain("Failed starting Telegram bot");
    } finally {
      await startFail.stop();
    }
  }, 90_000);

  it("recovers on real daemon startup only (never CLI or stdio MCP) and is idempotent across restarts", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "toro.db");
    const { userId, autoId } = withFileDb(dbPath, (db, svc) => ({
      userId: seedApproved(db, svc, {
        actionType: "send_whatsapp_message", requestedBy: "brain",
        payload: { jid: "393331112222@s.whatsapp.net", text: "Hello" }, previewText: "WhatsApp",
      }).id,
      autoId: seedApproved(db, svc, {
        actionType: "send_whatsapp_message", requestedBy: "automation",
        payload: { jid: "393339999999@s.whatsapp.net", text: "Auto" }, previewText: "Automation",
      }).id,
    }));
    const readPair = () => withFileDb(dbPath, (_db, svc) => ({ user: svc.getAction(userId)!, auto: svc.getAction(autoId)! }));

    const cli = spawnSync(process.execPath, ["--import", loader, cliEntry, "mcp", "list"], {
      cwd: root, encoding: "utf8", timeout: 15_000, env: baseEnv(root, dbPath),
    });
    expect(cli.status, cli.stderr).toBe(0);
    expect(readPair()).toMatchObject({ user: { status: "approved" }, auto: { status: "approved" } });

    const stdio = spawn(process.execPath, ["--import", loader, stdioEntry], { cwd: root, env: baseEnv(root, dbPath) });
    const stdioClosed = once(stdio, "close");
    let stdioErr = "";
    stdio.stderr.on("data", (chunk) => { stdioErr += String(chunk); });
    try {
      await vi.waitFor(() => expect(stdioErr).toContain("Toro MCP stdio server ready"), 10_000);
      stdio.stdin.end();
      await vi.waitFor(() => expect(stdio.exitCode).toBe(0), 5_000);
    } finally {
      if (stdio.exitCode === null) stdio.kill();
      await stdioClosed;
    }
    expect(readPair()).toMatchObject({ user: { status: "approved" }, auto: { status: "approved" } });

    const first = await launchDaemon(root, dbPath);
    try {
      const { user, auto } = readPair();
      expect(user).toMatchObject({ status: "failed", resolvedAt: PRIOR_TS });
      expectInterruptedResult(user.resultJson);
      expect(auto).toMatchObject({ status: "approved", resolvedAt: PRIOR_TS, resultJson: null });
      expect(await (await first.request(`actions/${userId}/approve`, {})).json()).toMatchObject({
        executed: false, action: { id: userId, status: "failed" },
      });
    } finally {
      await first.stop();
    }

    const snapshot = readPair();
    const second = await launchDaemon(root, dbPath);
    try {
      expect(readPair()).toEqual(snapshot);
      expect(second.getOutput()).not.toContain("Marked interrupted approved actions as failed after restart");
    } finally {
      await second.stop();
    }
  }, 60_000);

  it("blocks decisions when startup recovery fails on localhost and recovers cleanly on the next healthy boot", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "toro.db");
    const { staleId, freshId } = withFileDb(dbPath, (db, svc) => {
      const stale = seedApproved(db, svc, {
        actionType: "send_whatsapp_message", requestedBy: "brain",
        payload: { jid: "393331112222@s.whatsapp.net", text: "Attach" }, previewText: "Stale WhatsApp",
        whatsappAttachment: { filename: "keep.pdf", contentType: "application/pdf", content: Buffer.from("%PDF-keep") },
      });
      const fresh = svc.createPendingAction({
        actionType: "save_memory", requestedBy: "brain",
        payload: { title: "Review", content: "Synthetic" }, previewText: "Fresh memory",
      });
      db.sqlite.exec(`
        CREATE TRIGGER force_recovery_error BEFORE UPDATE OF status ON pending_actions
        WHEN OLD.status = 'approved' AND NEW.status = 'failed'
        BEGIN SELECT RAISE(ABORT, 'simulated recovery failure'); END
      `);
      return { staleId: stale.id, freshId: fresh.id };
    });

    const port = await reservePort();
    const token = randomUUID();
    const harness = writeDaemonHarness(root);
    let output = "";
    const child = spawn(process.execPath, ["--import", loader, harness], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: baseEnv(root, dbPath, {
        TORO_PORT: String(port),
        TORO_HOST: "localhost",
        TORO_API_KEY: token,
        TEST_REPO_ROOT: repoRoot,
        TEST_HOLD_LOCALHOST_LOOKUP: "1",
      }),
    });
    child.stdout?.on("data", (chunk) => { output += String(chunk); });
    child.stderr?.on("data", (chunk) => { output += String(chunk); });
    const exit = once(child, "exit");
    let httpStatus: number | undefined;
    try {
      const firstEvent = await Promise.race([
        once(child, "message", { signal: AbortSignal.timeout(15_000) }),
        exit.then(([code, signal]) => { throw new Error(`Exited before secondary lookup (${code}/${signal}):\n${output}`); }),
      ]);
      expect(firstEvent[0]).toEqual({ kind: "secondary_lookup" });
      const res = await fetch(`http://127.0.0.1:${port}/api/actions/${freshId}/approve`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, connection: "close" },
        signal: AbortSignal.timeout(5_000),
      });
      httpStatus = res.status;
      if (child.connected) child.send("finish_lookup");
      const [code] = await exit;
      expect(code, output).toBe(1);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await exit;
      }
    }

    expect(httpStatus).toBe(503);
    const afterFailure = withFileDb(dbPath, (db, svc) => ({
      stale: svc.getAction(staleId)!,
      hasFile: svc.getWhatsAppAttachment(staleId) !== null,
      fresh: svc.getAction(freshId)!,
      memories: db.sqlite.prepare("SELECT COUNT(*) FROM memories").pluck().get() as number,
    }));
    expect(afterFailure.stale.status).toBe("approved");
    expect(afterFailure.hasFile).toBe(true);
    expect(afterFailure.fresh.status).toBe("pending");
    expect(afterFailure.memories).toBe(0);

    // Remove simulated failure trigger; next healthy localhost boot recovers and notifies once, then allows normal approvals
    withFileDb(dbPath, (db) => { db.sqlite.exec("DROP TRIGGER force_recovery_error"); });
    const botEnv = { TORO_HOST: "localhost", TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: OWNER };
    const healthy = await launchDaemon(root, dbPath, { useHarness: true, port, env: botEnv });
    try {
      await vi.waitFor(() => expect(recoverySends(healthy.readEvents())).toHaveLength(1), { timeout: 5_000, interval: 25 });
      const [sent] = recoverySends(healthy.readEvents());
      expect(sent.text).toContain(staleId);
      const afterHealthy = withFileDb(dbPath, (db, svc) => ({
        stale: svc.getAction(staleId)!,
        waBlobs: db.sqlite.prepare("SELECT COUNT(*) FROM pending_whatsapp_attachments WHERE action_id = ?").pluck().get(staleId),
      }));
      expect(afterHealthy.stale.status).toBe("failed");
      expectInterruptedResult(afterHealthy.stale.resultJson);
      expect(afterHealthy.waBlobs).toBe(0);

      // Fresh decision executes normally now that startup recovery succeeded
      const approved = await healthy.request(`actions/${freshId}/approve`, {});
      expect(approved.status).toBe(200);
      expect(await approved.json()).toMatchObject({ executed: true, action: { id: freshId, status: "executed" } });
      expect(withFileDb(dbPath, (db) => db.sqlite.prepare("SELECT COUNT(*) FROM memories").pluck().get())).toBe(1);
    } finally {
      await healthy.stop();
    }

    // Subsequent healthy boot with 0 interrupted rows still opens API and sends 0 notices
    const secondHealthy = await launchDaemon(root, dbPath, { useHarness: true, env: botEnv });
    try {
      expect((await secondHealthy.request("actions/pending")).status).toBe(200);
      expect(recoverySends(secondHealthy.readEvents())).toHaveLength(0);
    } finally {
      await secondHealthy.stop();
    }
  }, 60_000);
});
