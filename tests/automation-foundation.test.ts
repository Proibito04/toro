import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { McpHubService } from "../src/mcp/hub.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { childEnvironment } from "../src/utils/child-env.js";
import { createLogger } from "../src/utils/logger.js";

const SECRETS = [
  "TORO_API_KEY", "TORO_OAUTH_PASSWORD", "TELEGRAM_BOT_TOKEN", "TELEGRAM_API_ID", "TELEGRAM_API_HASH",
  "TELEGRAM_SESSION_STRING", "CALDAV_URL", "CALDAV_USERNAME", "CALDAV_PASSWORD", "GARMIN_PERSONAL_API_KEY",
  "STYLE_API_URL", "STYLE_API_KEY",
];
const KEPT = { CODEX_HOME: "/synthetic/codex", OPENAI_API_KEY: "synthetic-codex-login", TORO_PORT: "3456" };

let dir: string;
const cleanup: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-child-env-"));
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function stubSecrets() {
  for (const name of SECRETS) vi.stubEnv(name, `synthetic-${name}`);
  for (const [name, value] of Object.entries(KEPT)) vi.stubEnv(name, value);
}
function executable(name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return file;
}
/** A child records its whole environment here. */
const record = (file: string) => `require("fs").writeFileSync(${JSON.stringify(path.join(dir, file))}, JSON.stringify(process.env));\n`;
const recorded = (file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as Record<string, string>;
function expectClean(env: Record<string, string>) {
  expect(SECRETS.filter((name) => name in env)).toEqual([]);
  expect(env).toMatchObject(KEPT);
  expect(env.PATH).toContain(process.env.PATH); // Git puts its own folder first
}

it("strips every sign-in name of Toro and nothing else", () => {
  const secrets = Object.fromEntries(SECRETS.map((name) => [name, "synthetic"]));
  expect(childEnvironment({ ...secrets, ...KEPT, PATH: "/bin", UNSET: undefined })).toEqual({ ...KEPT, PATH: "/bin" });

  // A new credential in the configuration has to be added to the list
  const source = fs.readFileSync(new URL("../src/config/env.ts", import.meta.url), "utf8");
  const names = [...source.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm)].map((match) => match[1]);
  expect(names).toEqual(expect.arrayContaining(SECRETS));
  const sensitive = names.filter((name) => /(?:KEY|TOKEN|PASSWORD|SECRET|HASH|USERNAME|API_ID|SESSION_STRING|CREDENTIALS?)$/.test(name));
  expect(sensitive.length).toBeGreaterThan(8);
  expect(Object.keys(childEnvironment(Object.fromEntries(sensitive.map((name) => [name, "synthetic"]))))).toEqual([]);
});

it("runs Codex sessions, and Git in the folder they edited, without Toro's credentials", async () => {
  const codex = executable("codex.cjs", `${record("codex.json")}
require("fs").readFileSync(0);
for (const event of [
  { type: "thread.started", thread_id: "thread-1" },
  { type: "item.completed", item: { type: "agent_message", text: "Done" } },
]) console.log(JSON.stringify(event));
`);
  // Git runs this program for \`git status\`, as an edited repository could ask
  const monitor = executable("monitor.cjs", record("git.json"));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "core.fsmonitor", monitor], { cwd: repo });

  const database = createDatabase(":memory:");
  cleanup.push(() => database.close());
  const config = loadConfig({
    TORO_DB_PATH: ":memory:", CODEX_BIN: codex, CODEX_DEFAULT_CWD: repo, CODEX_APP_SERVER_SOCKET: "off",
  });
  const service = new CodexService(database, new ConversationService(database), config, createLogger("silent"));
  stubSecrets();
  const { exitCode, responseText } = await service.startSession({ projectSlug: "host", prompt: "Check" });
  expect([exitCode, responseText]).toEqual([0, "Done"]);
  expectClean(recorded("codex.json"));
  expectClean(recorded("git.json"));
});

it("gives an MCP server only the credentials in its own settings", async () => {
  const server = executable("server.cjs", `${record("mcp.json")}
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "synthetic", version: "1" } }
    : { tools: [] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
`);
  const settings = path.join(dir, "mcp-servers.json");
  const env = { TELEGRAM_BOT_TOKEN: "synthetic-explicit", CALDAV_URL: "https://dav.example.test" };
  fs.writeFileSync(settings, JSON.stringify({ mcpServers: { synthetic: { transport: "stdio", command: server, env } } }));
  const hub = new McpHubService(settings, createLogger("silent"));
  cleanup.push(() => hub.stop());
  stubSecrets();
  await hub.start();
  expect(hub.listServers()).toMatchObject([{ name: "synthetic", status: "connected" }]);

  const { TELEGRAM_BOT_TOKEN, CALDAV_URL, ...inherited } = recorded("mcp.json");
  expect({ TELEGRAM_BOT_TOKEN, CALDAV_URL }).toEqual(env);
  expectClean(inherited);
});
