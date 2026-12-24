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
    const config = loadConfig({ TORO_DB_PATH: ":memory:", CODEX_BIN: bin, CODEX_DEFAULT_CWD: tmpDir });
    const codexSvc = new CodexService(database, new ConversationService(database), config, createLogger("silent"));

    const res = await codexSvc.startSession({ projectSlug: "host", prompt: "x".repeat(1_000_000) });
    expect(res).toMatchObject({ exitCode: 2, responseText: "Codex failed (exit 2): not signed in", session: { status: "failed" } });
  });
});
