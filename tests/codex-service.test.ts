import { describe, expect, it, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { CodexService } from "../src/services/codex.service.js";

describe("CodexService (start, resume, host mode & JSONL parsing)", () => {
  let database: ToroDatabase;
  let tmpDir: string;

  afterEach(() => {
    database?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("starts a session with danger-full-access, parses thread_id, and resumes via codex exec resume", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-codex-test-"));
    const argsLogFile = path.join(tmpDir, "args.log");
    const mockCodexPath = path.join(tmpDir, "mock-codex.mjs");

    fs.writeFileSync(
      mockCodexPath,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(argsLogFile)}, JSON.stringify({ args, stdin }) + "\\n");
if (args[1] === "resume") {
  const threadId = args[2];
  console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Resumed reply for: " + stdin } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
} else {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "uuid-thread-999" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ls -la" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Initial reply for: " + stdin } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}
`,
      { mode: 0o755 }
    );

    database = createDatabase(":memory:");
    const config = loadConfig({
      TORO_DB_PATH: ":memory:",
      CODEX_BIN: mockCodexPath,
      CODEX_DEFAULT_SANDBOX: "danger-full-access",
      CODEX_DEFAULT_CWD: tmpDir,
    });
    const convSvc = new ConversationService(database);
    const codexSvc = new CodexService(database, convSvc, config, createLogger("silent"));

    // Start host-level session outside git repo
    const started = await codexSvc.startSession({
      projectSlug: "host",
      prompt: "Check disk space",
    });

    expect(started.exitCode).toBe(0);
    expect(started.session.codexThreadId).toBe("uuid-thread-999");
    expect(started.responseText).toContain("Initial reply for: Check disk space");

    // Resume the exact same thread
    const resumed = await codexSvc.continueSession({
      sessionId: started.session.id,
      prompt: "Now list largest folders",
    });

    expect(resumed.exitCode).toBe(0);
    expect(resumed.responseText).toContain("Resumed reply for: Now list largest folders");

    const calls = fs
      .readFileSync(argsLogFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { args: string[]; stdin: string });

    expect(calls[0].args).toContain("-s");
    expect(calls[0].args).toContain("danger-full-access");
    expect(calls[0].args).toContain("--skip-git-repo-check");
    expect(calls[1].args.slice(0, 3)).toEqual(["exec", "resume", "uuid-thread-999"]);

    // Verify both turns were logged to second-brain conversation history
    const msgs = convSvc.getMessages(started.session.conversationId!);
    expect(msgs.length).toBeGreaterThanOrEqual(4);
  });

  it("keeps the reason Codex gave when it stops before reading the prompt", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-codex-test-"));
    const bin = path.join(tmpDir, "codex");
    fs.writeFileSync(bin, "#!/bin/sh\nexec 0<&-\necho 'not signed in' >&2\nexit 2\n", { mode: 0o755 });
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", CODEX_BIN: bin, CODEX_DEFAULT_CWD: tmpDir, CODEX_APP_SERVER_SOCKET: "off" });
    const codexSvc = new CodexService(database, new ConversationService(database), config, createLogger("silent"));

    const res = await codexSvc.startSession({ projectSlug: "host", prompt: "x".repeat(1_000_000) });
    expect(res).toMatchObject({ exitCode: 2, responseText: "Codex failed (exit 2): not signed in", session: { status: "failed" } });
  });

  it("kills spawned grandchild processes when a CLI session is cancelled", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-codex-test-"));
    const pidFile = path.join(tmpDir, "worker-child.pid");
    const bin = path.join(tmpDir, "codex");
    fs.writeFileSync(bin, `#!/bin/sh
sleep 30 &
echo $! > ${JSON.stringify(pidFile)}
wait
`, { mode: 0o755 });
    database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", CODEX_BIN: bin, CODEX_DEFAULT_CWD: tmpDir, CODEX_APP_SERVER_SOCKET: "off" });
    const codexSvc = new CodexService(database, new ConversationService(database), config, createLogger("silent"));

    let sessionId = "";
    const runPromise = codexSvc.startSession({
      projectSlug: "host",
      prompt: "Long work",
      onSessionCreated: (s) => { sessionId = s.id; },
    });

    const deadline = Date.now() + 3000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);

    expect(await codexSvc.cancelSession(sessionId)).toBe(true);
    const res = await runPromise;
    expect(res.exitCode).not.toBe(0);
    expect(res.session.status).toBe("failed");

    const reapDeadline = Date.now() + 2000;
    let alive = true;
    while (Date.now() < reapDeadline) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });

  it("rejects non-directory cwd, records spawn errors cleanly, and marks session failed if hooks throw", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-codex-test-"));
    const regularFile = path.join(tmpDir, "not-a-dir.txt");
    fs.writeFileSync(regularFile, "hi");
    database = createDatabase(":memory:");
    const config = loadConfig({
      TORO_DB_PATH: ":memory:",
      CODEX_BIN: path.join(tmpDir, "missing-codex-bin"),
      CODEX_APP_SERVER_SOCKET: "off",
      CODEX_DEFAULT_CWD: tmpDir,
    });
    const codexSvc = new CodexService(database, new ConversationService(database), config, createLogger("silent"));

    await expect(codexSvc.startSession({ cwd: regularFile, prompt: "hi" })).rejects.toThrow(/does not exist/);
    await expect(codexSvc.startSession({ cwd: tmpDir, prompt: "hi", useWorktree: true })).rejects.toThrow(/worktree/i);
    expect(codexSvc.listSessions()).toHaveLength(0);

    // Missing binary fails cleanly without leaking abort listener or leaving status=running
    const missingBinRes = await codexSvc.startSession({ projectSlug: "host", prompt: "hi" });
    expect(missingBinRes.exitCode).toBe(1);
    expect(missingBinRes.session.status).toBe("failed");
    expect(missingBinRes.run.finishedAt).toBeTruthy();

    // Throwing onSessionCreated marks the inserted session failed instead of stuck running
    let createdId = "";
    await expect(
      codexSvc.startSession({
        projectSlug: "host",
        prompt: "hi",
        onSessionCreated: (s) => {
          createdId = s.id;
          throw new Error("hook failed");
        },
      })
    ).rejects.toThrow("hook failed");
    expect(codexSvc.getSession(createdId)?.status).toBe("failed");
  });
});
