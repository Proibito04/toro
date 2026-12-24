import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bot } from "grammy";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ApprovalService, actionVersion } from "../src/services/approval.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { TelegramBotService, type TelegramBotDeps } from "../src/bot/telegram.bot.js";

const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const cliEntry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const stdioEntry = fileURLToPath(new URL("../src/mcp-stdio.ts", import.meta.url));
const daemonEntry = resolve("src/index.ts");

const OWNER = 42;
interface TelegramApiCall {
  method: string;
  payload: Record<string, any>;
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.restoreAllMocks();
});

function openMemoryDb(): ToroDatabase {
  const db = createDatabase(":memory:");
  cleanups.push(() => db.close());
  return db;
}

function forceApproved(
  db: ToroDatabase,
  actionId: string,
  resolvedAt: string | null = "2026-12-20T09:00:00.000Z"
): void {
  db.sqlite
    .prepare("UPDATE pending_actions SET status = 'approved', resolved_at = ? WHERE id = ?")
    .run(resolvedAt, actionId);
}

function createMockTelegramBot(database: ToroDatabase, approvals: ApprovalService) {
  const calls: TelegramApiCall[] = [];
  let messageId = 1000;
  const info = { id: 999, is_bot: true, first_name: "Toro", username: "toro_test_bot" };
  const bot = new Bot("123456:TEST", { botInfo: info as never });
  vi.spyOn(bot, "start").mockResolvedValue(undefined);
  vi.spyOn(bot, "stop").mockResolvedValue(undefined);
  bot.api.config.use(async (_next, method, payload) => {
    calls.push({ method, payload: payload as Record<string, any> });
    const sends = method === "sendMessage" || method === "sendRichMessage";
    return {
      ok: true,
      result: method === "getMe" ? info : sends ? { message_id: ++messageId } : true,
    } as never;
  });

  const config = loadConfig({
    TORO_DB_PATH: ":memory:",
    TELEGRAM_BOT_TOKEN: "123456:TEST",
    TELEGRAM_OWNER_CHAT_ID: String(OWNER),
  });
  const logger = createLogger("silent");
  const conversations = new ConversationService(database);
  const memory = new MemoryService(database);
  const service = new TelegramBotService({
    config,
    database,
    logger,
    approvalService: approvals,
    conversationService: conversations,
    memoryService: memory,
    brainService: { handleMessage: vi.fn() },
    codexService: { getProjectBySlug: () => null },
    emailService: {},
    telegramUserService: { setIgnoredBotUserId: () => undefined },
    createBot: () => bot,
  } as unknown as TelegramBotDeps);
  cleanups.push(() => service.stop());

  const sentMessages = () =>
    calls.filter((call) => call.method === "sendMessage" || call.method === "sendRichMessage");
  const textOf = (call: TelegramApiCall): string =>
    call.payload.rich_message?.markdown ??
    call.payload.rich_message?.html ??
    call.payload.text?.markdown ??
    call.payload.text?.html ??
    call.payload.text ??
    "";

  return { service, calls, sentMessages, textOf };
}

async function launchDaemon(root: string, dbPath: string) {
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve port");
  const port = String(address.port);
  await new Promise<void>((resolveClose) => reservation.close(() => resolveClose()));

  const token = randomUUID();
  let output = "";
  const child = spawn(process.execPath, ["--import", loader, daemonEntry], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      CODEX_HOME: root,
      CODEX_BIN: "/bin/false",
      T3_URL: "off",
      CODEX_APP_SERVER_SOCKET: "off",
      TORO_PORT: port,
      TORO_DB_PATH: dbPath,
      TORO_API_KEY: token,
      TORO_OAUTH_ENABLED: "false",
      WHATSAPP_ENABLED: "false",
      EMAIL_LISTENER_ENABLED: "false",
      STYLE_HUMANIZER_ENABLED: "false",
      CONTEXT_ENABLED: "false",
      TORO_AUTOMATIONS_ENABLED: "false",
      LOG_LEVEL: "info",
    },
  });
  child.stdout?.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    output += String(chunk);
  });

  const exit = once(child, "exit");
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 7000);
    try {
      const [code] = await exit;
      expect(code, output).toBe(0);
    } finally {
      clearTimeout(force);
    }
  };
  cleanups.push(stop);

  const request = (apiPath: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/${apiPath}`, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      signal: AbortSignal.timeout(3000),
    });

  try {
    await Promise.race([
      vi.waitFor(async () => expect((await request("actions/pending")).status).toBe(200), {
        timeout: 15_000,
        interval: 150,
      }),
      exit.then(([code, signal]) => {
        throw new Error(`Daemon exited early (code=${code}, signal=${signal}):\n${output}`);
      }),
    ]);
    return { request, stop, getOutput: () => output };
  } catch (err) {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await exit;
    }
    throw err;
  }
}

describe("Approval startup recovery (C2b)", () => {
  it("settles leftover approved non-automation rows once without replaying handlers or touching automation rows", async () => {
    const db = openMemoryDb();
    const approvals = new ApprovalService(db);

    const waHandler = vi.fn(async () => ({ sent: true }));
    const emailHandler = vi.fn(async () => ({ sent: true }));
    const memoryHandler = vi.fn(async () => ({ saved: true }));
    const reminderHandler = vi.fn(async () => ({ created: true }));
    approvals.registerHandler("send_whatsapp_message", waHandler);
    approvals.registerHandler("send_email", emailHandler);
    approvals.registerHandler("save_memory", memoryHandler);
    approvals.registerHandler("create_reminder", reminderHandler);

    const waAction = approvals.createPendingAction({
      actionType: "send_whatsapp_message",
      payload: { jid: "393331112222@s.whatsapp.net", text: "See attached" },
      previewText: 'Reply on WhatsApp "Ada": "See attached"',
      requestedBy: "brain",
      whatsappAttachment: {
        filename: "note.pdf",
        contentType: "application/pdf",
        content: Buffer.from("%PDF-1.4 fixture"),
      },
    });
    const emailAction = approvals.createPendingAction({
      actionType: "send_email",
      payload: { to: "ada@example.test", subject: "Update", text: "Sent" },
      previewText: "Send email to ada@example.test",
      requestedBy: "triage",
    });
    const memoryAction = approvals.createPendingAction({
      actionType: "save_memory",
      payload: { title: "Remember", content: "Details" },
      previewText: "Save memory: Remember",
      requestedBy: "api",
    });
    const reminderAction = approvals.createPendingAction({
      actionType: "create_reminder",
      payload: { title: "Call studio" },
      previewText: "Create reminder: Call studio",
      requestedBy: "mcp",
    });
    const automationAction = approvals.createPendingAction({
      actionType: "send_whatsapp_message",
      payload: { jid: "393339999999@s.whatsapp.net", text: "Automated message" },
      previewText: "Automation WhatsApp send",
      requestedBy: "automation",
    });
    const stillPending = approvals.createPendingAction({
      actionType: "save_memory",
      payload: { title: "Still waiting", content: "Wait" },
      previewText: "Still waiting",
      requestedBy: "brain",
    });
    const alreadyFailed = approvals.createPendingAction({
      actionType: "save_memory",
      payload: { title: "Old failure", content: "Old" },
      previewText: "Old failure",
      requestedBy: "brain",
    });
    db.sqlite
      .prepare("UPDATE pending_actions SET status = 'failed', resolved_at = ?, result_json = ? WHERE id = ?")
      .run("2026-12-19T12:00:00.000Z", JSON.stringify({ error: "prior failure" }), alreadyFailed.id);

    const priorClaimTs = "2026-12-20T09:15:00.000Z";
    forceApproved(db, waAction.id, priorClaimTs);
    forceApproved(db, emailAction.id, null);
    forceApproved(db, memoryAction.id, priorClaimTs);
    forceApproved(db, reminderAction.id, priorClaimTs);
    forceApproved(db, automationAction.id, priorClaimTs);

    const onChange = vi.fn();
    approvals.onChange(onChange);

    const recovered = approvals.recoverInterruptedActions();

    expect(recovered.map((r) => r.id).sort()).toEqual(
      [waAction.id, emailAction.id, memoryAction.id, reminderAction.id].sort()
    );
    expect(onChange).toHaveBeenCalledTimes(1);

    for (const id of [waAction.id, emailAction.id, memoryAction.id, reminderAction.id]) {
      const row = approvals.getAction(id)!;
      expect(row.status).toBe("failed");
      expect(row.resolvedAt).toBeTruthy();
      const result = JSON.parse(row.resultJson ?? "{}") as { interrupted?: boolean; error?: string };
      expect(result.interrupted).toBe(true);
      expect(result.error).toMatch(/interrupted/i);
      expect(result.error).toMatch(/check.*before trying again/i);
    }
    expect(approvals.getAction(waAction.id)?.resolvedAt).toBe(priorClaimTs);
    // Settling to failed also clears pending WhatsApp attachment BLOB via trigger
    expect(
      db.sqlite
        .prepare("SELECT COUNT(*) FROM pending_whatsapp_attachments WHERE action_id = ?")
        .pluck()
        .get(waAction.id)
    ).toBe(0);

    // Handlers must NEVER be called during recovery or subsequent approval attempts
    expect(waHandler).not.toHaveBeenCalled();
    expect(emailHandler).not.toHaveBeenCalled();
    expect(memoryHandler).not.toHaveBeenCalled();
    expect(reminderHandler).not.toHaveBeenCalled();

    const retryApprove = await approvals.approveAction(waAction.id);
    expect(retryApprove.executed).toBe(false);
    expect(retryApprove.action.status).toBe("failed");
    await expect(
      approvals.resolveReviewedActions([{ id: emailAction.id, version: actionVersion(emailAction) }], "approve")
    ).rejects.toThrow();
    expect(waHandler).not.toHaveBeenCalled();
    expect(emailHandler).not.toHaveBeenCalled();

    // Automation row and non-approved rows remain completely untouched
    const autoRow = approvals.getAction(automationAction.id)!;
    expect(autoRow.status).toBe("approved");
    expect(autoRow.resolvedAt).toBe(priorClaimTs);
    expect(autoRow.resultJson).toBeNull();
    expect(approvals.getAction(stillPending.id)?.status).toBe("pending");
    expect(approvals.getAction(alreadyFailed.id)?.resultJson).toBe(JSON.stringify({ error: "prior failure" }));

    // Second start is a complete no-op (idempotent)
    const restarted = new ApprovalService(db);
    const restartedWaHandler = vi.fn(async () => ({ sent: true }));
    restarted.registerHandler("send_whatsapp_message", restartedWaHandler);
    const secondChange = vi.fn();
    restarted.onChange(secondChange);
    const secondRecovered = restarted.recoverInterruptedActions();
    expect(secondRecovered).toEqual([]);
    expect(secondChange).not.toHaveBeenCalled();
    expect(restartedWaHandler).not.toHaveBeenCalled();
    expect(restarted.getAction(automationAction.id)?.status).toBe("approved");
    expect(restarted.getAction(waAction.id)?.resolvedAt).toBe(priorClaimTs);
  });

  it("does not interfere with an approved action actively sending in the current process", async () => {
    const db = openMemoryDb();
    const approvals = new ApprovalService(db);

    let finishSend!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      approvals.registerHandler("send_whatsapp_message", async () => {
        resolveStarted();
        await new Promise<void>((resolveDone) => {
          finishSend = resolveDone;
        });
        return { sent: true };
      });
    });

    const action = approvals.createPendingAction({
      actionType: "send_whatsapp_message",
      payload: { jid: "393331112222@s.whatsapp.net", text: "In flight" },
      previewText: "In flight",
      requestedBy: "brain",
    });

    const pendingExecution = approvals.approveAction(action.id);
    await started;
    expect(approvals.isSending(action.id)).toBe(true);
    expect(approvals.getAction(action.id)?.status).toBe("approved");

    expect(approvals.recoverInterruptedActions()).toEqual([]);
    expect(approvals.getAction(action.id)?.status).toBe("approved");

    finishSend();
    const outcome = await pendingExecution;
    expect(outcome.executed).toBe(true);
    expect(outcome.action.status).toBe("executed");
  });

  it("settles leftover rows before accepting decisions and delivers one owner notification via a running TelegramBotService", async () => {
    const db = openMemoryDb();
    const approvals = new ApprovalService(db);
    const sendHandler = vi.fn(async () => ({ sent: true }));
    approvals.registerHandler("send_whatsapp_message", sendHandler);
    approvals.registerHandler("send_email", sendHandler);

    const first = approvals.createPendingAction({
      actionType: "send_whatsapp_message",
      payload: { jid: "393331112222@s.whatsapp.net", text: "Hi *Ada*" },
      previewText: 'Reply on WhatsApp "Ada": "Hi *Ada*"',
      requestedBy: "brain",
    });
    const second = approvals.createPendingAction({
      actionType: "send_email",
      payload: { to: "team@example.test", subject: "Status_update", text: "Body" },
      previewText: "Send email Status_update to team@example.test",
      requestedBy: "triage",
    });
    const automation = approvals.createPendingAction({
      actionType: "send_whatsapp_message",
      payload: { jid: "393339999999@s.whatsapp.net", text: "Auto" },
      previewText: "Auto send",
      requestedBy: "automation",
    });
    forceApproved(db, first.id);
    forceApproved(db, second.id);
    forceApproved(db, automation.id);

    const bot1 = createMockTelegramBot(db, approvals);
    // Proof of the pre-start hazard: sendOwnerMessage silently returns before TelegramBotService.start()
    await bot1.service.sendOwnerMessage("should silently drop before start");
    expect(bot1.sentMessages()).toHaveLength(0);

    const events: string[] = [];
    const settled = await approvals.recoverOnDaemonStart({
      onRecovery: (rows) => {
        events.push(`recovered:${rows.length}`);
      },
      startDecisionServers: async () => {
        events.push("api");
        // Leftover non-automation rows MUST already be settled before servers accept decisions
        expect(approvals.getAction(first.id)?.status).toBe("failed");
        expect(approvals.getAction(second.id)?.status).toBe("failed");
        expect(approvals.getAction(automation.id)?.status).toBe("approved");
        expect(bot1.sentMessages()).toHaveLength(0);
      },
      startNotifier: async () => {
        events.push("bot");
        const started = await bot1.service.start();
        expect(bot1.service.isReady()).toBe(true);
        return started;
      },
      notifyOwner: async (text) => {
        events.push("notify");
        await bot1.service.sendOwnerMessage(text);
      },
    });

    expect(events).toEqual(["recovered:2", "api", "bot", "notify"]);
    expect(settled.map((r) => r.id).sort()).toEqual([first.id, second.id].sort());
    expect(sendHandler).not.toHaveBeenCalled();

    // Actual delivery through the running Telegram bot API happened ONCE
    const delivered = bot1.sentMessages();
    expect(delivered).toHaveLength(1);
    expect(String(delivered[0].payload.chat_id)).toBe(String(OWNER));
    const body = bot1.textOf(delivered[0]);
    expect(body).toMatch(/interrupted/i);
    expect(body).toMatch(/check.*before trying again/i);
    expect(body).toContain(first.id);
    expect(body).toContain(second.id);
    expect(body).not.toContain(automation.id);

    // Second startup changes nothing and sends NO second notification
    await bot1.service.stop();
    const approvals2 = new ApprovalService(db);
    approvals2.registerHandler("send_whatsapp_message", sendHandler);
    const bot2 = createMockTelegramBot(db, approvals2);
    const secondEvents: string[] = [];
    const secondSettled = await approvals2.recoverOnDaemonStart({
      onRecovery: () => {
        secondEvents.push("recovered");
      },
      startDecisionServers: async () => {
        secondEvents.push("api");
      },
      startNotifier: async () => {
        secondEvents.push("bot");
        return bot2.service.start();
      },
      notifyOwner: async (text) => {
        secondEvents.push("notify");
        await bot2.service.sendOwnerMessage(text);
      },
    });
    expect(secondEvents).toEqual(["api", "bot"]);
    expect(secondSettled).toEqual([]);
    expect(bot2.sentMessages()).toHaveLength(0);
    expect(sendHandler).not.toHaveBeenCalled();
    expect(approvals2.getAction(automation.id)?.status).toBe("approved");
  });

  it("handles notifier startup or send failures without aborting daemon startup", async () => {
    const db = openMemoryDb();
    const approvals = new ApprovalService(db);
    const action = approvals.createPendingAction({
      actionType: "save_memory",
      payload: { title: "Check", content: "Content" },
      previewText: "Save memory: Check",
      requestedBy: "brain",
    });
    forceApproved(db, action.id);

    const onNotifyError = vi.fn();
    const settled = await approvals.recoverOnDaemonStart({
      startDecisionServers: async () => undefined,
      startNotifier: async () => true,
      notifyOwner: async () => {
        throw new Error("telegram unreachable");
      },
      onNotifyError,
    });
    expect(settled.map((r) => r.id)).toEqual([action.id]);
    expect(approvals.getAction(action.id)?.status).toBe("failed");
    expect(onNotifyError).toHaveBeenCalledTimes(1);

    // When notifier itself fails to start, skip notifyOwner and invoke onNotifierStartError
    const second = approvals.createPendingAction({
      actionType: "save_memory",
      payload: { title: "Second", content: "Content" },
      previewText: "Save memory: Second",
      requestedBy: "brain",
    });
    forceApproved(db, second.id);
    const onNotifierStartError = vi.fn();
    const notifyOwner = vi.fn(async () => undefined);
    await approvals.recoverOnDaemonStart({
      startDecisionServers: async () => undefined,
      startNotifier: async () => {
        throw new Error("bad token");
      },
      notifyOwner,
      onNotifierStartError,
    });
    expect(approvals.getAction(second.id)?.status).toBe("failed");
    expect(onNotifierStartError).toHaveBeenCalledTimes(1);
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it("recovers on real daemon startup only (never CLI or stdio MCP) and is idempotent across restarts", async () => {
    const root = mkdtempSync(join(tmpdir(), "toro-c2b-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dbPath = join(root, "toro.db");

    const priorClaimTs = "2026-12-20T08:30:00.000Z";
    let userActionId: string;
    let autoActionId: string;
    {
      const seedDb = createDatabase(dbPath);
      try {
        const seedApprovals = new ApprovalService(seedDb);
        userActionId = seedApprovals.createPendingAction({
          actionType: "send_whatsapp_message",
          payload: { jid: "393331112222@s.whatsapp.net", text: "Hello" },
          previewText: 'Reply on WhatsApp "Ada": "Hello"',
          requestedBy: "brain",
        }).id;
        autoActionId = seedApprovals.createPendingAction({
          actionType: "send_whatsapp_message",
          payload: { jid: "393339999999@s.whatsapp.net", text: "Auto" },
          previewText: "Automation send",
          requestedBy: "automation",
        }).id;
        forceApproved(seedDb, userActionId, priorClaimTs);
        forceApproved(seedDb, autoActionId, priorClaimTs);
      } finally {
        seedDb.close();
      }
    }

    const readRows = () => {
      const checkDb = createDatabase(dbPath);
      try {
        const svc = new ApprovalService(checkDb);
        return { user: svc.getAction(userActionId)!, auto: svc.getAction(autoActionId)! };
      } finally {
        checkDb.close();
      }
    };

    // 1. CLI must NOT run recovery
    const cli = spawnSync(process.execPath, ["--import", loader, cliEntry, "mcp", "list"], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        TORO_DB_PATH: dbPath,
        CODEX_APP_SERVER_SOCKET: "off",
        T3_URL: "off",
      },
    });
    expect(cli.status, cli.stderr).toBe(0);
    expect(readRows().user.status).toBe("approved");
    expect(readRows().auto.status).toBe("approved");

    // 2. Stdio MCP server must NOT run recovery
    const stdio = spawn(process.execPath, ["--import", loader, stdioEntry], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        TORO_DB_PATH: dbPath,
        CODEX_APP_SERVER_SOCKET: "off",
        T3_URL: "off",
      },
    });
    const stdioClosed = once(stdio, "close");
    let stdioStderr = "";
    stdio.stderr.on("data", (chunk) => {
      stdioStderr += String(chunk);
    });
    try {
      await vi.waitFor(() => expect(stdioStderr).toContain("Toro MCP stdio server ready"), 10_000);
      stdio.stdin.end();
      await vi.waitFor(() => expect(stdio.exitCode).toBe(0), 5_000);
    } finally {
      if (stdio.exitCode === null) stdio.kill();
      await stdioClosed;
    }
    expect(readRows().user.status).toBe("approved");
    expect(readRows().auto.status).toBe("approved");

    // 3. First daemon startup marks the non-automation row failed before serving API, leaves automation untouched
    const firstDaemon = await launchDaemon(root, dbPath);
    try {
      const afterFirst = readRows();
      expect(afterFirst.user.status).toBe("failed");
      expect(afterFirst.user.resolvedAt).toBe(priorClaimTs);
      const result = JSON.parse(afterFirst.user.resultJson ?? "{}") as { interrupted?: boolean; error?: string };
      expect(result.interrupted).toBe(true);
      expect(result.error).toMatch(/interrupted/i);
      expect(result.error).toMatch(/check.*before trying again/i);
      expect(afterFirst.auto.status).toBe("approved");
      expect(afterFirst.auto.resultJson).toBeNull();

      const approveResp = await (await firstDaemon.request(`actions/${userActionId}/approve`, {})).json();
      expect(approveResp).toMatchObject({ executed: false, action: { id: userActionId, status: "failed" } });

      const firstLog = firstDaemon.getOutput();
      const recoveryIdx = firstLog.indexOf("Marked interrupted approved actions as failed after restart");
      const listeningIdx = firstLog.indexOf("Toro local API + MCP server listening");
      expect(recoveryIdx).toBeGreaterThanOrEqual(0);
      expect(listeningIdx).toBeGreaterThan(recoveryIdx);
    } finally {
      await firstDaemon.stop();
    }

    const snapshotAfterFirst = readRows();

    // 4. Second daemon startup changes nothing and does not log another recovery
    const secondDaemon = await launchDaemon(root, dbPath);
    try {
      const afterSecond = readRows();
      expect(afterSecond.user).toEqual(snapshotAfterFirst.user);
      expect(afterSecond.auto).toEqual(snapshotAfterFirst.auto);
      expect(secondDaemon.getOutput()).not.toContain(
        "Marked interrupted approved actions as failed after restart"
      );
    } finally {
      await secondDaemon.stop();
    }
  }, 60_000);
});
