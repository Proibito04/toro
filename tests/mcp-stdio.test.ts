import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";

it("handles verbose upstream servers and closes them on MCP client disconnect", async () => {
  const root = mkdtempSync(join(tmpdir(), "toro-stdio-"));
  const upstream = `
    const fs = require("node:fs");
    // A verbose worker may flush diagnostics before reading the first request.
    process.stderr.write("x".repeat(1024 * 1024), () => {
      const lines = require("node:readline").createInterface({ input: process.stdin });
      lines.on("line", line => {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) return;
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : { tools: [] };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
      lines.on("close", () => fs.writeFileSync("closed", ""));
    });
  `;
  writeFileSync(join(root, "mcp-servers.json"), JSON.stringify({
    mcpServers: { fixture: { command: process.execPath, args: ["-e", upstream] } },
  }));
  const server = spawn(process.execPath, [
    "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, fileURLToPath(new URL("../src/mcp-stdio.ts", import.meta.url)),
  ], {
    cwd: root,
    env: { HOME: root, TMPDIR: root, TORO_DB_PATH: ":memory:", CODEX_APP_SERVER_SOCKET: "off", T3_URL: "off" },
  });
  const closed = once(server, "close");
  let log = "";
  server.stderr.on("data", chunk => { log += chunk; });
  try {
    await vi.waitFor(() => expect(log).toContain("Toro MCP stdio server ready"), 10_000);
    server.stdin.end();
    await vi.waitFor(() => expect(server.exitCode).toBe(0), 3_000);
    expect(existsSync(join(root, "closed"))).toBe(true);
  } finally {
    if (server.exitCode === null) server.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
