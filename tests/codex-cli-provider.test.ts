import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config/env.js";
import { CodexCliProvider } from "../src/providers/codex-cli-provider.js";
import { createLogger } from "../src/utils/logger.js";

describe("CodexCliProvider tool limits", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-codex-test-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs one completion against a fake `codex` and returns the arguments it got. */
  async function run(features: string[], untrusted?: boolean): Promise<string[]> {
    const bin = path.join(dir, "codex");
    const script = `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "features") {
  console.log(${JSON.stringify(features.map((f) => `${f}   stable   true`).join("\n"))});
} else {
  process.stdin.resume().on("end", () => console.log(JSON.stringify({ args })));
}
`;
    fs.writeFileSync(bin, script, { mode: 0o755 });
    const provider = new CodexCliProvider(
      loadConfig({ TORO_DB_PATH: ":memory:", CODEX_BIN: bin }),
      createLogger("silent")
    );
    const out = await provider.completeStructured<{ args: string[] }>({
      systemPrompt: "s", userPrompt: "u", jsonSchema: {}, schemaName: "t", untrusted,
    });
    return out.args;
  }

  const disabled = (args: string[]) => args.filter((_, i) => args[i - 1] === "--disable");

  it("never gives a completion the ChatGPT connectors, but keeps the shell and the user's config", async () => {
    const args = await run(["apps", "plugins", "shell_tool"]);
    expect(disabled(args)).toEqual(["apps", "plugins"]);
    expect(args).toContain("agents.enabled=false");
    expect(args).not.toContain("--ignore-user-config");
    expect(args.at(-1)).toBe("-");
  });

  it("also removes the shell for untrusted text", async () => {
    const args = await run(["apps", "shell_tool"], true);
    expect(disabled(args)).toEqual(["apps", "shell_tool"]);
    expect(args).toContain("--ignore-user-config");
  });

  it("refuses untrusted text when the shell cannot be turned off", async () => {
    await expect(run(["apps"], true)).rejects.toThrow(/cannot run without tools/);
  });

  it("reports why Codex stopped before it read the prompt", async () => {
    const bin = path.join(dir, "codex");
    fs.writeFileSync(bin, `#!/bin/sh
[ "$1" = features ] && exit 0
exec 0<&-
echo "not signed in" >&2
exit 2
`, { mode: 0o755 });
    const provider = new CodexCliProvider(loadConfig({ TORO_DB_PATH: ":memory:", CODEX_BIN: bin }), createLogger("silent"));
    // More than a pipe holds, so the write is still under way when Codex exits
    await expect(provider.completeStructured({
      systemPrompt: "s", userPrompt: "x".repeat(1_000_000), jsonSchema: {}, schemaName: "t",
    })).rejects.toThrow(/exit 2\): not signed in/);
  });

  it("kills the entire child process group (including grandchildren) on abort", async () => {
    const bin = path.join(dir, "codex");
    const pidFile = path.join(dir, "grandchild.pid");
    fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = features ]; then
  echo "apps stable true"
  exit 0
fi
sleep 30 &
echo $! > ${JSON.stringify(pidFile)}
wait
`, { mode: 0o755 });
    const provider = new CodexCliProvider(loadConfig({ TORO_DB_PATH: ":memory:", CODEX_BIN: bin }), createLogger("silent"));
    const ac = new AbortController();
    const promise = provider.completeStructured({
      systemPrompt: "s", userPrompt: "u", jsonSchema: {}, schemaName: "nested/schema", signal: ac.signal,
    });
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(grandchildPid).toBeGreaterThan(0);

    ac.abort();
    await expect(promise).rejects.toThrow("Request cancelled.");

    // Wait briefly for the kernel to reap the signalled grandchild process
    const reapDeadline = Date.now() + 2000;
    let alive = true;
    while (Date.now() < reapDeadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });

  it("fails fast on pre-aborted signals and aborts while listing features", async () => {
    const invoked = path.join(dir, "invoked");
    const bin = path.join(dir, "codex");
    fs.writeFileSync(bin, `#!/bin/sh
echo "$1" >> ${JSON.stringify(invoked)}
if [ "$1" = features ]; then
  sleep 1
  echo "apps stable true"
  exit 0
fi
exit 0
`, { mode: 0o755 });
    const provider = new CodexCliProvider(loadConfig({ TORO_DB_PATH: ":memory:", CODEX_BIN: bin }), createLogger("silent"));

    // Already aborted: never invokes codex at all
    await expect(provider.completeStructured({
      systemPrompt: "s", userPrompt: "u", jsonSchema: {}, schemaName: "t", signal: AbortSignal.abort(),
    })).rejects.toThrow("Request cancelled.");
    expect(fs.existsSync(invoked)).toBe(false);

    // Aborted while `codex features list` is still running: rejects right away
    const ac = new AbortController();
    const start = Date.now();
    const pending = provider.completeStructured({
      systemPrompt: "s", userPrompt: "u", jsonSchema: {}, schemaName: "t", signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 50);
    await expect(pending).rejects.toThrow("Request cancelled.");
    expect(Date.now() - start).toBeLessThan(700);
  });

  it("reports a descriptive parse error for invalid braced output and sanitizes schemaName", async () => {
    const bin = path.join(dir, "codex");
    fs.writeFileSync(bin, `#!${process.execPath}
if (process.argv[2] === "features") { console.log("apps stable true"); process.exit(0); }
console.log("Not json { broken } text");
`, { mode: 0o755 });
    const provider = new CodexCliProvider(loadConfig({ TORO_DB_PATH: ":memory:", CODEX_BIN: bin }), createLogger("silent"));
    await expect(provider.completeStructured({
      systemPrompt: "s", userPrompt: "u", jsonSchema: {}, schemaName: "../evil/schema",
    })).rejects.toThrow(/Failed to parse Codex JSON output:/);
  });
});
