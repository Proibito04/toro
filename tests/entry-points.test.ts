import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** What each entry point starts and stops, in which order, and what a failure does. See docs/core-migration.md. */
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const fixture = fileURLToPath(new URL("./fixtures/entry-point.ts", import.meta.url));

/** tsx and Node keep compiled files here. Without a shared directory, every process would compile all of Toro again. */
const temporary = mkdtempSync(join(tmpdir(), "toro-entry-tmp-"));
afterAll(() => rmSync(temporary, { recursive: true, force: true }));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Port 0 lets the kernel choose. */
async function listenOn(wanted: number): Promise<{ server: Server; port: string }> {
  const server = createServer().listen(wanted, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  return { server, port: String(address.port) };
}

/**
 * From this port on, the kernel gives ports to outgoing connections and to listen(0). One of those could be taken again
 * between freePort and the moment the daemon listens, seconds later.
 */
function firstKernelPort(): number {
  const usual = 32_768;
  try {
    const first = Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").split(/\s+/)[0]);
    return first >= LOWEST_PORT + 1_000 ? first : usual;
  } catch {
    return usual; // Not Linux
  }
}

/** Above the default port of Toro (3456) and the usual ports of other services. */
const LOWEST_PORT = 20_000;
const givenOut = new Set<number>();

/** A port that nothing uses and that nobody gets by chance. */
async function freePort(): Promise<string> {
  const end = firstKernelPort();
  for (;;) {
    const candidate = randomInt(LOWEST_PORT, end);
    if (givenOut.has(candidate)) continue;
    givenOut.add(candidate);
    try {
      const { server, port } = await listenOn(candidate);
      await new Promise((done) => server.close(done));
      return port;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    }
  }
}

/** Every optional service is configured, so that all of them appear. The addresses answer nothing. */
function settings(root: string, port: string): Record<string, string> {
  const firebase = join(root, "firebase");
  mkdirSync(firebase);
  mkdirSync(join(root, "radicale"));
  writeFileSync(join(firebase, "account.json"), JSON.stringify({
    type: "service_account", project_id: "test", client_email: "test@example.test", private_key: "none",
  }));
  writeFileSync(join(firebase, "google-services.json"), JSON.stringify({
    project_info: { project_number: "1", project_id: "test" },
    client: [{
      client_info: { mobilesdk_app_id: "1", android_client_info: { package_name: "it.toro.app" } },
      api_key: [{ current_key: "none" }],
    }],
  }));
  return {
    CALDAV_URL: "http://127.0.0.1:9", CALDAV_USERNAME: "test", CALDAV_PASSWORD: "test",
    CALDAV_WATCH_DIR: join(root, "radicale"), T3_URL: "http://127.0.0.1:9", TORO_FIREBASE_DIR: firebase,
    TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_DIR: join(root, "automations"),
    TORO_HOST: "127.0.0.1", TORO_PORT: port,
  };
}

interface Options { args?: string[]; env?: Record<string, string>; fail?: string[]; hang?: string[]; port?: string }

async function launch(entry: "index" | "mcp-stdio" | "cli", options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), "toro-entry-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const eventsFile = join(root, "events");
  const port = options.port ?? (await freePort());
  const child = spawn(process.execPath, ["--import", loader, fixture, ...(options.args ?? [])], {
    cwd: root,
    env: {
      PATH: process.env.PATH, HOME: root, TMPDIR: temporary, NODE_COMPILE_CACHE: temporary, CODEX_HOME: root, CODEX_BIN: "/bin/false",
      CODEX_APP_SERVER_SOCKET: "off", TORO_DB_PATH: join(root, "toro.db"),
      ...settings(root, port), TORO_API_KEY: "test", TORO_OAUTH_ENABLED: "false",
      TEST_ENTRY: entry, TEST_EVENTS: eventsFile, TEST_FAIL: options.fail?.join() ?? "", TEST_HANG: options.hang?.join() ?? "",
      ...options.env,
    },
  });
  const exited = once(child, "exit") as Promise<[code: number | null, signal: string | null]>;
  // "close" also waits for the last output
  const closed = once(child, "close");
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const events = () => (existsSync(eventsFile) ? readFileSync(eventsFile, "utf8").trim().split("\n") : []);
  return {
    child, port, root, events,
    stdout: () => stdout,
    stderr: () => stderr,
    /** Both, to explain a failure or to say that a text is nowhere. */
    output: () => stdout + stderr,
    reaches: async (event: string) => {
      await Promise.race([
        vi.waitFor(() => expect(events()).toContain(event), { timeout: 30_000, interval: 25 }),
        exited.then(() => { if (!events().includes(event)) throw new Error(`Ended before "${event}":\n${stdout}${stderr}`); }),
      ]);
    },
    ends: async () => {
      const [code, signal] = await exited;
      await closed;
      return { code, signal };
    },
    stops: () => events().filter((event) => event.startsWith("stop ")),
  };
}

/** One after the other: each stop ends before the next one starts. */
const oneByOne = (names: string[]) => [...names.flatMap((name) => [`stop ${name}`, `stop ${name}: done`]), "stop database"];

const TIMEOUT = 60_000;

describe("src/index.ts", () => {
  const starts = [
    "start senderContacts", "build mcp", "start mcp", "turn ends", "start mcp: done",
    "build automations",
    "start api", "start api: done",
    "start telegramBot", "start telegramBot: done",
    "start telegramUser", "start telegramUser: done",
    "start whatsapp", "start whatsapp: done",
    "start t3Watcher", "start push", "start scheduler", "start automations", "start reminderTasks", "start notes",
    "start triage", "start attention", "start chatContext", "start email", "start retention", "start humanizer", "turn ends",
  ];
  const stopOrder = [
    "senderContacts", "push", "scheduler", "reminderTasks", "notes", "davWatcher", "triage", "attention", "chatContext",
    "email", "retention", "humanizer", "automations", "t3Watcher", "mcp", "whatsapp", "telegramUser", "telegramBot", "api",
  ];

  it("starts the services in order and stops them one by one, the database last", async () => {
    const toro = await launch("index");
    await toro.reaches("start humanizer");
    await vi.waitFor(() => expect(toro.events()).toEqual(starts));
    toro.child.kill("SIGTERM");
    expect(await toro.ends(), toro.output()).toEqual({ code: 0, signal: null });
    expect(toro.events()).toEqual([...starts, ...oneByOne(stopOrder)]);
    expect(toro.stdout()).toContain("Shutting down Toro...");
  }, TIMEOUT);

  it("serves reminders and notes over REST and as tools", async () => {
    const toro = await launch("index");
    await toro.reaches("start humanizer");
    const call = async (path: string, body?: object) => (await fetch(`http://127.0.0.1:${toro.port}${path}`, {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { authorization: "Bearer test", ...(body && { "content-type": "application/json" }) },
    })).json();
    const note = await call("/api/notes", { title: "Bike", body: "Blue" });
    const reminder = await call("/api/reminders", { title: "Call Rossi" });
    expect(await call("/api/tools/get_note", { id: note.id })).toMatchObject({ ok: true, data: { title: "Bike" } });
    expect(await call("/api/tools/complete_reminder", { id: reminder.id })).toMatchObject({ ok: true });
    expect(await call("/api/reminders?status=done")).toMatchObject([{ id: reminder.id }]);
  }, TIMEOUT);

  it("goes on when a chat connection cannot start, and stops everything when some stops fail", async () => {
    const failed = ["senderContacts", "davWatcher", "automations", "mcp", "whatsapp", "telegramBot"];
    const toro = await launch("index", {
      fail: ["start telegramBot", "start telegramUser", "start whatsapp", ...failed.map((name) => `stop ${name}`)],
    });
    await toro.reaches("start humanizer");
    for (const message of [
      "Failed starting Telegram bot", "Failed starting Telegram personal account client", "Failed starting WhatsApp client",
    ]) expect(toro.stdout()).toContain(message);
    toro.child.kill("SIGINT");
    expect(await toro.ends(), toro.output()).toEqual({ code: 1, signal: null });
    expect(toro.stops()).toEqual(oneByOne(stopOrder).filter((event) => !failed.some((name) => event === `stop ${name}: done`)));
    const logged = toro.stdout().split("\n").filter((line) => line.includes("Shutdown failed")).map((line) => JSON.parse(line).service);
    expect(logged).toEqual(failed);
  }, TIMEOUT);

  it("starts the sender names before it builds anything of its own", async () => {
    const [broken, failed] = await Promise.all([
      // A folder below a file cannot be created
      launch("index", { env: { STYLE_IMPORTS_DIR: "firebase/account.json/styles" } }),
      launch("index", { fail: ["start senderContacts"] }),
    ]);
    expect(await broken.ends(), broken.output()).toEqual({ code: 1, signal: null });
    expect(broken.stderr()).toContain("ENOTDIR");
    expect(broken.events()).toEqual(["start senderContacts"]);
    expect(await failed.ends(), failed.output()).toEqual({ code: 1, signal: null });
    expect(failed.stderr()).toContain("start senderContacts: failed on purpose");
    expect(failed.events()).toEqual(["start senderContacts"]);
    expect(existsSync(join(failed.root, "data"))).toBe(false);
  }, TIMEOUT);

  it.each(["start mcp", "start triage"])("ends without stopping anything when this fails: %s", async (event) => {
    const toro = await launch("index", { fail: [event] });
    expect(await toro.ends(), toro.output()).toEqual({ code: 1, signal: null });
    expect(toro.stderr()).toContain("Fatal startup error:");
    expect(toro.events().filter((line) => line !== "turn ends").at(-1)).toBe(event);
    expect(toro.stops()).toEqual([]);
  }, TIMEOUT);

  it("ends without stopping anything when the port is taken", async () => {
    const { server, port } = await listenOn(0);
    cleanups.push(() => new Promise((done) => server.close(done)));
    const toro = await launch("index", { port });
    expect(await toro.ends(), toro.output()).toEqual({ code: 1, signal: null });
    expect(toro.stderr()).toContain("EADDRINUSE");
    expect(toro.events().at(-1)).toBe("start api");
  }, TIMEOUT);

  it("ends at once, without stopping anything, on a signal during startup", async () => {
    const toro = await launch("index", { hang: ["start whatsapp"] });
    await toro.reaches("start whatsapp");
    toro.child.kill("SIGTERM");
    expect(await toro.ends()).toEqual({ code: null, signal: "SIGTERM" });
    expect(toro.stops()).toEqual([]);
  }, TIMEOUT);

  it("waits without a limit for a stop that never ends, also after a second signal", async () => {
    const toro = await launch("index", { hang: ["stop mcp"] });
    await toro.reaches("start humanizer");
    toro.child.kill("SIGTERM");
    await toro.reaches("stop mcp");
    toro.child.kill("SIGTERM");
    await new Promise((done) => setTimeout(done, 500));
    expect(toro.child.exitCode ?? toro.child.signalCode).toBeNull();
    expect(toro.stops().at(-1)).toBe("stop mcp");
    expect(toro.stops().filter((event) => event === "stop senderContacts")).toHaveLength(1);
  }, TIMEOUT);
});

describe("src/mcp-stdio.ts", () => {
  const starts = [
    "start senderContacts", "build mcp", "start mcp", "turn ends", "start mcp: done", "start server", "start server: done",
  ];
  const stopOrder = ["senderContacts", "server", "mcp"];
  const ready = "Toro MCP stdio server ready";

  it.each(["SIGTERM", "SIGINT", "a closed input"])("starts three services and stops them one by one after %s", async (cause) => {
    const toro = await launch("mcp-stdio");
    await toro.reaches("start server: done");
    await vi.waitFor(() => expect(toro.stderr()).toContain(ready), 10_000);
    if (cause === "a closed input") toro.child.stdin.end();
    else toro.child.kill(cause as NodeJS.Signals);
    expect(await toro.ends(), toro.output()).toEqual({ code: 0, signal: null });
    expect(toro.events()).toEqual([...starts, ...oneByOne(stopOrder)]);
    expect(toro.stdout()).toBe("");
  }, TIMEOUT);

  it("offers the reminder and note tools", async () => {
    const toro = await launch("mcp-stdio");
    await toro.reaches("start server: done");
    const answers: Record<number, { result: any }> = {};
    createInterface({ input: toro.child.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      answers[message.id] = message;
    });
    const call = async (id: number, method: string, params: object) => {
      toro.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return vi.waitFor(() => { expect(answers[id]).toBeDefined(); return answers[id].result; }, 10_000);
    };
    await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const { tools } = await call(2, "tools/list", {});
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["create_note", "create_reminder"]));
    const created = await call(3, "tools/call", { name: "create_note", arguments: { title: "Bike" } });
    expect(created.content[0].text).toContain("Bike");
    const done = await call(4, "tools/call", { name: "create_reminder", arguments: { title: "Call Rossi" } });
    expect(done.content[0].text).toContain("Call Rossi");
    toro.child.stdin.end();
    expect(await toro.ends(), toro.output()).toEqual({ code: 0, signal: null });
    // A client reads every line of stdout as a message, so the log has to go to stderr
    const messages = toro.stdout().trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(messages).toEqual([1, 2, 3, 4].map((id) => ({ jsonrpc: "2.0", id, result: expect.any(Object) })));
    expect(toro.stderr()).toContain(ready);
  }, TIMEOUT);

  it("closes the database when the other stops fail", async () => {
    const toro = await launch("mcp-stdio", { fail: stopOrder.map((name) => `stop ${name}`) });
    await toro.reaches("start server: done");
    toro.child.stdin.end();
    expect(await toro.ends(), toro.output()).toEqual({ code: 1, signal: null });
    expect(toro.stops()).toEqual([...stopOrder.map((name) => `stop ${name}`), "stop database"]);
    const logged = toro.stderr().split("\n").filter((line) => line.includes("Shutdown failed")).map((line) => JSON.parse(line).service);
    expect(logged).toEqual(["senderContacts", "server", "hub"]);
    expect(toro.stdout()).toBe("");
  }, TIMEOUT);

  it("starts the sender names before it builds anything of its own", async () => {
    const failed = await launch("mcp-stdio", { fail: ["start senderContacts"] });
    expect(await failed.ends(), failed.output()).toEqual({ code: 1, signal: null });
    expect(failed.stderr()).toContain("Fatal MCP stdio error: Error: start senderContacts: failed on purpose");
    expect(failed.events()).toEqual(["start senderContacts"]);
  }, TIMEOUT);

  it("ends without stopping anything when the hub cannot start, or on a signal before the server is ready", async () => {
    const failed = await launch("mcp-stdio", { fail: ["start mcp"] });
    expect(await failed.ends(), failed.output()).toEqual({ code: 1, signal: null });
    expect(failed.stderr()).toContain("Fatal MCP stdio error:");
    expect(failed.stops()).toEqual([]);
    const early = await launch("mcp-stdio", { hang: ["start mcp"] });
    await early.reaches("start mcp");
    early.child.kill("SIGTERM");
    expect(await early.ends()).toEqual({ code: null, signal: "SIGTERM" });
    expect(early.stops()).toEqual([]);
  }, TIMEOUT);

  it("says that it is ready only once the server is connected", async () => {
    const failed = await launch("mcp-stdio", { fail: ["start server"] });
    expect(await failed.ends(), failed.output()).toEqual({ code: 1, signal: null });
    expect(failed.stderr()).toContain("Fatal MCP stdio error: Error: start server: failed on purpose");
    expect(failed.output()).not.toContain(ready);
    expect(failed.stops()).toEqual([]);
    const waiting = await launch("mcp-stdio", { hang: ["start server"] });
    await waiting.reaches("start server");
    waiting.child.kill("SIGTERM");
    // It already listens to signals
    expect(await waiting.ends(), waiting.output()).toEqual({ code: 0, signal: null });
    expect(waiting.stops()).toEqual(oneByOne(stopOrder));
    expect(waiting.output()).not.toContain(ready);
  }, TIMEOUT);
});

describe("src/cli.ts", () => {
  const stopOrder = ["telegramUser", "whatsapp"];

  it.each([
    ["a finished command", ["project", "list"], 0, "(index)", ""],
    ["the help", ["unknown"], 0, "Toro Admin CLI", ""],
    ["wrong arguments", ["email", "test"], 1, "", "Usage:"],
    ["wrong arguments for Telegram", ["telegram", "sync"], 1, "", "Usage: npm run cli -- telegram sync <external_chat_id> [limit]\n"],
    ["a command that throws", ["email", "test", "nobody"], 1, "", "nobody"],
  ])("starts nothing and closes everything after %s", async (_what, args, code, stdout, stderr) => {
    const toro = await launch("cli", { args });
    expect(await toro.ends(), toro.output()).toEqual({ code, signal: null });
    expect(toro.events()).toEqual(oneByOne(stopOrder));
    expect(toro.stdout()).toEqual(stdout && expect.stringContaining(stdout));
    expect(toro.stderr()).toEqual(stderr && expect.stringContaining(stderr));
  }, TIMEOUT);

  it.each(["telegram", "whatsapp"])("fails after a finished command when this cannot stop: %s", async (name) => {
    const event = name === "telegram" ? "stop telegramUser" : "stop whatsapp";
    const toro = await launch("cli", { args: ["project", "list"], fail: [event] });
    expect(await toro.ends(), toro.output()).toEqual({ code: 1, signal: null });
    expect(toro.events()).toEqual(oneByOne(stopOrder).filter((line) => line !== `${event}: done`));
    const logged = toro.stdout().split("\n").filter((line) => line.includes("Shutdown failed")).map((line) => JSON.parse(line).service);
    expect(logged).toEqual([name]);
  }, TIMEOUT);

  it.each([
    ["false", 1, "", "Not logged in. Run `npm run cli -- telegram login` first.\n"],
    ["true", 0, "7                  | private    | Anna\n", ""],
  ])("lists the Telegram chats only when the account is logged in: %s", async (loggedIn, code, stdout, stderr) => {
    const toro = await launch("cli", { args: ["telegram", "chats"], env: { TEST_LOGGED_IN: loggedIn } });
    expect(await toro.ends(), toro.output()).toEqual({ code, signal: null });
    expect([toro.stdout(), toro.stderr()]).toEqual([stdout, stderr]);
    expect(toro.events()).toEqual(["start telegramUser", "start telegramUser: done", ...oneByOne(stopOrder)]);
  }, TIMEOUT);

  it.each([
    ["false", ["7"], 1, "", []],
    ["true", ["7"], 0, "Synced 3 new message(s) from \"Anna\" (c7).\n", ['sync ["7",50]']],
    ["true", ["7", "20"], 0, "Synced 3 new message(s) from \"Anna\" (c7).\n", ['sync ["7",20]']],
  ])("syncs a Telegram chat only when the account is logged in: %s, %j", async (loggedIn, rest, code, stdout, synced) => {
    const toro = await launch("cli", { args: ["telegram", "sync", ...rest], env: { TEST_LOGGED_IN: loggedIn } });
    expect(await toro.ends(), toro.output()).toEqual({ code, signal: null });
    expect([toro.stdout(), toro.stderr()]).toEqual([stdout, ""]);
    expect(toro.events()).toEqual(["start telegramUser", "start telegramUser: done", ...synced, ...oneByOne(stopOrder)]);
  }, TIMEOUT);

  it("ends with the error when the Telegram account cannot start", async () => {
    const toro = await launch("cli", { args: ["telegram", "chats"], fail: ["start telegramUser"] });
    expect(await toro.ends(), toro.output()).toEqual({ code: 1, signal: null });
    expect(toro.stderr()).toContain("start telegramUser: failed on purpose");
    expect(toro.events()).toEqual(["start telegramUser", ...oneByOne(stopOrder)]);
  }, TIMEOUT);

  it("starts the Telegram account only for its own commands, and closes the database when the stops fail", async () => {
    const toro = await launch("cli", { args: ["telegram", "chats"], fail: stopOrder.map((name) => `stop ${name}`) });
    expect(await toro.ends(), toro.output()).toEqual({ code: 1, signal: null });
    expect(toro.events()).toEqual([
      "start telegramUser", "start telegramUser: done", ...stopOrder.map((name) => `stop ${name}`), "stop database",
    ]);
    const logged = toro.stdout().split("\n").filter((line) => line.includes("Shutdown failed")).map((line) => JSON.parse(line).service);
    expect(logged).toEqual(["telegram", "whatsapp"]);
  }, TIMEOUT);

  it("ends at once, without stopping anything, on a signal", async () => {
    const toro = await launch("cli", { args: ["telegram", "chats"], hang: ["start telegramUser"] });
    await toro.reaches("start telegramUser");
    toro.child.kill("SIGINT");
    expect(await toro.ends()).toEqual({ code: null, signal: "SIGINT" });
    expect(toro.events()).toEqual(["start telegramUser"]);
  }, TIMEOUT);
});
