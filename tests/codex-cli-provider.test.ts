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
});
