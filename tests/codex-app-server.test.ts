import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { codexSessions } from "../src/db/schema.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { createLogger } from "../src/utils/logger.js";
import type { CodexThread } from "../src/services/codex-app-server.js";

describe("shared Codex project threads", () => {
  let database: ToroDatabase;
  let service: CodexService;
  let root: string;
  let httpServer: http.Server;
  let server: WebSocketServer;
  let worker: CodexThread;
  let projectId: string;
  let behavior: "complete" | "disconnect" | "wait" | "fail" | "omit-items" | "turn-start-error";
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const calls = (method: string) => requests.filter((r) => r.method === method);
  const threads = new Map<string, CodexThread>();

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "toro-server-"));
    const socket = path.join(root, "codex.sock");
    const config = loadConfig({
      TORO_DB_PATH: ":memory:", CODEX_APP_SERVER_SOCKET: socket,
      CODEX_BIN: path.join(root, "must-never-run"), CODEX_WORK_MODEL: "",
      CODEX_BYPASS_SANDBOX: "false",
    });
    database = createDatabase(":memory:");
    service = new CodexService(database, new ConversationService(database), config, createLogger("silent"));
    projectId = service.registerProject({ slug: "shop", rootPath: root }).id;
    worker = {
      id: "worker", cwd: root, source: "vscode", status: { type: "idle" }, name: null,
      preview: "first", createdAt: 100, updatedAt: 200, forkedFromId: null,
    };
    behavior = "complete";
    requests.length = 0;
    threads.clear();

    httpServer = http.createServer();
    server = new WebSocketServer({ server: httpServer });
    server.on("connection", (ws) => {
      const notify = (method: string, params: object) => ws.send(JSON.stringify({ method, params }));
      ws.on("message", (data) => {
        const { method, params, id } = JSON.parse(data.toString());
        requests.push({ method, params });
        const reply = (result: object) => ws.send(JSON.stringify({ id, result }));
        const threadId = params.threadId;
        if (method === "initialized") return;
        if (method === "thread/list") {
          const visible = [...threads.values()].filter((t) =>
            (!params.includedThreadIds || params.includedThreadIds.includes(t.id)) &&
            (params.sourceKinds ?? ["cli", "vscode"]).includes(t.source));
          return reply({ data: visible });
        }
        if (method === "thread/fork") worker.forkedFromId = threadId;
        if (method === "thread/start" || method === "thread/fork") {
          threads.set(worker.id, worker);
          return reply({ thread: worker });
        }
        if (method === "thread/resume") return reply({ thread: threads.get(threadId) });
        if (method === "thread/name/set") threads.get(threadId)!.name = params.name;
        if (method === "thread/turns/list") {
          return reply({ data: [{
            id: "other-turn", status: threads.get(threadId)?.status.type === "active" ? "inProgress" : "completed",
            items: [
              { type: "userMessage", content: [{ type: "text", text: "Sent from Codex" }] },
              { type: "agentMessage", text: "Answered in Codex" },
            ],
          }] });
        }
        if (method === "turn/start") {
          if (behavior === "disconnect") return ws.terminate();
          if (behavior === "turn-start-error") {
            return ws.send(JSON.stringify({ id, error: { code: -32000 } }));
          }
          const turnId = "my-turn";
          const turn = { id: turnId, status: "inProgress", items: [] };
          // Unrelated notifications and server requests can share the socket.
          ws.send(JSON.stringify({ id, method: "item/commandExecution/requestApproval", params: {} }));
          notify("turn/completed", { threadId: "foreign", turn: { ...turn, status: "failed" } });
          notify("turn/completed", { threadId, turn: { ...turn, id: "other", status: "failed" } });
          notify("item/completed", { threadId, turnId, item: { type: "commandExecution", command: "git status" } });
          reply({ turn });
          if (behavior === "wait") return;
          notify("item/completed", { threadId, turnId, item: { type: "fileChange" } });
          notify("item/completed", { threadId, turnId, item: { type: "agentMessage", text: "OK" } });
          notify("item/completed", { threadId, turnId: "other", item: { type: "agentMessage", text: "wrong" } });
          notify("turn/completed", { threadId, turn: behavior === "fail"
            ? { ...turn, status: "failed", error: { message: "model unavailable" } }
            : behavior === "omit-items"
              ? { id: turnId, status: "completed", durationMs: 12 }
              : { ...turn, status: "completed" } });
          return;
        }
        reply({});
      });
    });
    httpServer.listen(socket);
    await once(server, "listening");
  });

  afterEach(async () => {
    for (const ws of server.clients) if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    server.close();
    if (httpServer.listening) {
      httpServer.close();
      await once(httpServer, "close");
    }
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("starts a named interactive worker with scoped permissions and attachments, then resumes it", async () => {
    const image = path.join(root, "image.png");
    fs.writeFileSync(image, "fixture");
    const progress: string[] = [];
    const result = await service.startSession({
      projectSlug: "shop", prompt: "Check", title: "Check UI", sandboxMode: "read-only",
      model: "test-model", attachments: [image], onProgress: (p) => progress.push(p),
    });
    expect(result.session).toMatchObject({ backend: "app-server", codexThreadId: "worker", status: "idle" });
    expect(result.responseText).toBe("OK");
    expect(progress).toEqual(["cmd: git status", "Editing files…"]);
    expect(calls("thread/start")[0].params).toMatchObject({
      sandbox: "read-only", approvalPolicy: "never", model: "test-model", cwd: root,
    });
    expect(worker.name).toBe("Toro · Check UI");
    expect(calls("turn/start")[0].params.input).toMatchObject([
      { type: "localImage", path: image }, { type: "text", text: expect.stringContaining("Check") },
    ]);
    const followup = await service.continueSession({ sessionId: result.session.id, prompt: "Next" });
    expect(followup.session.codexThreadId).toBe("worker");
    expect(calls("thread/start")).toHaveLength(1);
    expect(calls("thread/resume")[0].params.threadId).toBe("worker");
    expect(calls("turn/start")).toHaveLength(2);
    expect((await service.getSessionWithRuns(result.session.id))?.runs).toHaveLength(2);
    expect(await service.listSharedSessions()).toHaveLength(1);
  });

  it("discovers project chats once, reads new turns on demand and preserves Codex permissions", async () => {
    threads.set("desktop", { ...worker, id: "desktop", name: "Desktop" });
    threads.set("unrelated", { ...worker, id: "unrelated", cwd: root + "-other" });
    threads.set("private", { ...worker, id: "private", source: "exec" });
    const sessions = await service.listSharedSessions({ projectSlug: "shop" });
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    expect(session).toMatchObject({ projectId, title: "Desktop", backend: "external", lastPrompt: "" });
    expect((await service.listSharedSessions())[0].id).toBe(session.id);
    expect(calls("thread/list")[0].params).toMatchObject({ cwd: [root], currentAccountOnly: true });
    expect(calls("thread/turns/list")).toHaveLength(0);
    const history = await service.getSessionWithRuns(session.id);
    expect(history?.turns[0]).toMatchObject({ prompt: "Sent from Codex", responseText: "Answered in Codex" });
    expect((await service.continueSession({ sessionId: session.id, prompt: "Continue" })).responseText).toBe("OK");
    expect(calls("thread/resume")[0].params).not.toHaveProperty("sandbox");
    expect(calls("thread/resume")[0].params).not.toHaveProperty("approvalPolicy");
    expect(calls("thread/name/set")).toHaveLength(0);
    // Archived, moved or no longer visible to this account.
    threads.delete("desktop");
    expect(await service.listSharedSessions()).toEqual([]);
    expect(await service.getSessionWithRuns(session.id)).toBeNull();
    await expect(service.continueSession({ sessionId: session.id, prompt: "No" })).rejects.toThrow("unavailable");
    expect(calls("turn/start")).toHaveLength(1);
  });

  it("does not steer a busy thread and only interrupts the turn the owner selected", async () => {
    threads.set("desktop", { ...worker, id: "desktop", status: { type: "active" } });
    const [session] = await service.listSharedSessions();
    expect(session.status).toBe("running");
    await expect(service.continueSession({ sessionId: session.id, prompt: "Stop" })).rejects.toThrow("already running");
    expect(calls("thread/resume")).toHaveLength(0);
    expect(await service.cancelSession(session.id, "old-turn")).toBe(false);
    expect(await service.cancelSession(session.id, "other-turn")).toBe(true);
    expect(calls("turn/interrupt")).toEqual([{
      method: "turn/interrupt", params: { threadId: "desktop", turnId: "other-turn" },
    }]);
  });

  it("keeps a linked worktree in the owning project without importing unrelated worktree chats", async () => {
    const now = new Date().toISOString();
    const worktreePath = root + "-checkout";
    database.db.insert(codexSessions).values({
      id: "cdx_checkout", projectId, cwd: root, worktreePath, useWorktree: true,
      backend: "app-server", codexThreadId: worker.id, title: "Worktree", createdAt: now, updatedAt: now,
    }).run();
    threads.set(worker.id, { ...worker, cwd: worktreePath });
    threads.set("other", { ...worker, id: "other", cwd: worktreePath });
    expect(await service.listSharedSessions({ projectSlug: "shop" })).toMatchObject([
      { id: "cdx_checkout", projectId, projectSlug: "shop" },
    ]);
    expect(await service.listSharedSessions({ projectSlug: "unknown" })).toEqual([]);
  });

  it("records the thread immediately and cancels the submitted turn without killing the daemon", async () => {
    behavior = "wait";
    const promise = service.startSession({ projectSlug: "shop", prompt: "Start" });
    await vi.waitFor(() => expect(calls("turn/start")).toHaveLength(1));
    const [session] = service.listSessions();
    expect(session).toMatchObject({ codexThreadId: "worker", status: "running" });
    expect(await service.cancelSession(session.id)).toBe(true);
    expect((await promise).exitCode).not.toBe(0);
    expect(calls("turn/interrupt")[0].params).toEqual({ threadId: "worker", turnId: "my-turn" });
  });

  it.each(["disconnect", "fail"] as const)("records a %s without replaying the prompt", async (mode) => {
    behavior = mode;
    const result = await service.startSession({ projectSlug: "shop", prompt: "Run once" });
    expect(result.session.status).toBe("failed");
    expect(result.responseText).toContain(mode === "fail" ? "model unavailable" : "disconnected");
    expect(result.run.finishedAt).toBeTruthy();
    expect(calls("turn/start")).toHaveLength(1);
  });

  it("links saved exec history once, preserving the Toro ID and skipping active sessions", async () => {
    const now = new Date().toISOString();
    for (const status of ["idle", "running"]) {
      database.db.insert(codexSessions).values({
        id: "cdx_" + status, projectId, cwd: root, status, codexThreadId: status,
        title: "Old job", updatedAt: now, createdAt: now,
      }).run();
      threads.set(status, { ...worker, source: "exec", id: status });
    }
    expect(await service.shareSessions()).toEqual([{ sessionId: "cdx_idle", original: "idle", threadId: "worker" }]);
    expect(await service.shareSessions()).toEqual([]);
    expect(service.getSession("cdx_idle")?.codexThreadId).toBe("worker");
    expect(service.getSession("cdx_running")?.codexThreadId).toBe("running");
    expect(calls("turn/start")).toHaveLength(0);
    expect(calls("thread/fork")).toHaveLength(1);
  });

  it("handles turn/completed notifications without items and throwing progress listeners", async () => {
    behavior = "omit-items";
    const result = await service.startSession({
      projectSlug: "shop",
      prompt: "Check",
      onProgress: () => { throw new Error("UI listener exploded"); },
    });
    expect(result.exitCode).toBe(0);
    expect(result.responseText).toBe("OK");
  });

  it("records RPC errors without error.message and cleans up turn/start failures", async () => {
    behavior = "turn-start-error";
    const result = await service.startSession({ projectSlug: "shop", prompt: "Check" });
    expect(result.exitCode).toBe(1);
    expect(result.session.status).toBe("failed");
    expect(result.responseText).toContain("-32000");
  });
});
