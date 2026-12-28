import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

it("isolates Vitest from local configuration while keeping normal CLI dotenv support", () => {
  const root = mkdtempSync(join(tmpdir(), "toro-cli-"));
  const invoke = (args: string[], env = {}) => spawnSync(process.execPath, ["--import", loader, entry, ...args], {
    cwd: root, encoding: "utf8", timeout: 10_000,
    env: { HOME: root, TMPDIR: root, TORO_DB_PATH: ":memory:", CODEX_APP_SERVER_SOCKET: "off", T3_URL: "off", ...env },
  });
  try {
    writeFileSync(join(root, ".env"), "TORO_MCP_SERVERS_PATH=personal.json\n");
    const normal = invoke(["mcp", "list"]);
    expect(normal.status, normal.stderr).toBe(0);
    expect(normal.stdout).toContain("personal.json");
    const test = invoke(["mcp", "list"], { VITEST: "true" });
    expect(test.status, test.stderr).toBe(0);
    expect(test.stdout).toContain("mcp-servers.json");
    const missing = invoke(["mcp", "remove", "constructor"]);
    expect(missing.status, missing.stderr).toBe(0);
    expect(missing.stdout).toContain("not found");
    expect(existsSync(join(root, "personal.json"))).toBe(false);
    const invalid = invoke(["mcp", "add"]);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("Usage:");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
