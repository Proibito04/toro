import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDatabase } from "../src/db/client.js";
import { T3Auth } from "../src/services/t3/auth.js";
import { T3Client, T3Error } from "../src/services/t3/client.js";
import { T3EventWatcher, type T3Report } from "../src/services/t3/events.js";

afterEach(() => { vi.useRealTimers(); });

function setup() {
  vi.useFakeTimers();
  const database = createDatabase(":memory:");
  const thread = { latestRunId: "r1", status: "completed", pendingRequestCount: 0, pendingBackgroundTasks: [] as string[] };
  const page = { cursor: "1", truncated: false, hasMore: false, nextPollMs: 30000, events: [] as { data: Record<string, unknown> }[] };
  const wait = { timedOut: false };
  const requests: Array<{ name: string; cursor?: string; arguments: Record<string, unknown> }> = [];
  const client = new T3Client({
    url: "http://fake", accessToken: () => "fake",
    fetchImpl: async (_, init) => {
      const { id, method, params } = JSON.parse(String(init?.body));
      requests.push(params);
      expect(new Headers(init?.headers).get("mcp-name")).toBe(params.name);
      const data = params.name === "t3_thread_read" ? { thread } : {
        ...wait, runId: thread.latestRunId, status: thread.status,
      };
      const result = method === "events/poll" ? page : { structuredContent: data };
      return Response.json({ id, result });
    },
  });
  const reports: T3Report[] = [];
  const watcher = () => new T3EventWatcher(database, client, (event) => { reports.push(event); }, (err) => { throw err; });
  return { database, thread, page, wait, requests, reports, watcher, client };
}

it("seeds all three feeds, reconciles directly and suppresses replay after restarting", async () => {
  const { database, watcher, reports, requests, page } = setup();
  const first = watcher();
  first.track("a", "api");
  first.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.slice(0, 3)).toMatchObject(
    ["thread.run_settled", "thread.needs_input", "thread.input_resolved"].map((name) => ({ name, cursor: null, arguments: {} }))
  );
  expect(requests.at(-1)).toMatchObject({ name: "t3_thread_wait", arguments: { untilDelegatedWorkSettled: true } });
  await first.stop();
  const second = watcher();
  second.start();
  await vi.advanceTimersByTimeAsync(0);
  page.events = [{ data: { threadId: "a", runId: "old" } }];
  await vi.advanceTimersByTimeAsync(30000);
  expect(requests.some((r) => r.cursor === "1")).toBe(true);
  expect(reports).toEqual([{ type: "run_settled", threadId: "a", origin: "api", runId: "r1", status: "completed" }]);
  await second.stop();
  database.close();
});

it("ignores child and unrelated events, recovers a gap and waits for background and delegated tasks", async () => {
  const { database, watcher, reports, page, thread, wait } = setup();
  const events = watcher();
  events.track("a", "api");
  thread.status = "running";
  events.start();
  await vi.advanceTimersByTimeAsync(0);
  thread.status = "completed";
  page.events = [{ data: { threadId: "a", isSubagentChild: true } }, { data: { threadId: "other" } }];
  await vi.advanceTimersByTimeAsync(30000);
  page.events = [];
  page.truncated = true;
  thread.pendingBackgroundTasks = ["task"];
  await vi.advanceTimersByTimeAsync(30000);
  page.truncated = false;
  thread.pendingBackgroundTasks = [];
  wait.timedOut = true;
  await vi.advanceTimersByTimeAsync(30000);
  expect(reports).toEqual([]);
  wait.timedOut = false;
  await vi.advanceTimersByTimeAsync(30000);
  expect(reports).toHaveLength(1);
  await events.stop();
  database.close();
});

it("reports pending input once and still reports the same run finishing", async () => {
  const { database, watcher, reports, page, thread } = setup();
  const events = watcher();
  events.track("a", "api");
  thread.pendingRequestCount = 1;
  thread.status = "waiting";
  events.start();
  await vi.advanceTimersByTimeAsync(0);
  page.events = [{ data: { threadId: "a", requestId: "q" } }];
  await vi.advanceTimersByTimeAsync(30000);
  thread.pendingRequestCount = 0;
  thread.status = "completed";
  await vi.advanceTimersByTimeAsync(30000);
  expect(reports.map((r) => r.type)).toEqual(["needs_input", "run_settled"]);
  await events.stop();
  database.close();
});

it("reseeds a rejected cursor and retries delivery before recording the run", async () => {
  const { database, client, thread } = setup();
  const report = vi.fn().mockRejectedValueOnce(new Error("delivery failed")).mockResolvedValue(undefined);
  const onError = vi.fn();
  const events = new T3EventWatcher(database, client, report, onError);
  events.track("a", "api");
  thread.status = "running";
  events.start();
  await vi.advanceTimersByTimeAsync(0);
  const poll = vi.spyOn(client, "pollEvents").mockRejectedValueOnce(new Error("old cursor"));
  thread.status = "failed";
  await vi.advanceTimersByTimeAsync(30000);
  expect(report).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30000);
  expect(poll).toHaveBeenCalledWith("thread.run_settled", null);
  expect(report).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledTimes(2);
  await events.stop();
  database.close();
});


it("asks about a thread T3 no longer has only when it goes through all of them again", async () => {
  const { database, client } = setup();
  const onError = vi.fn();
  const events = new T3EventWatcher(database, client, vi.fn(), onError);
  events.track("gone", "api");
  const read = vi.spyOn(client, "callTool").mockRejectedValue(new T3Error("T3 does not have this thread", "refused", "thread_not_found"));
  events.start();
  await vi.advanceTimersByTimeAsync(4 * 30_000);
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(7 * 30_000);
  expect(read).toHaveBeenCalledTimes(2);
  await events.stop();
  database.close();
});

it("keeps its own pace when T3 does not say when to ask again", async () => {
  const { database, watcher, requests, page } = setup();
  const events = watcher();
  delete (page as Partial<typeof page>).nextPollMs;
  events.start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(requests).toHaveLength(3);
  await events.stop();
  database.close();
});

it("reports a timeout in the middle of an answer like any other", async () => {
  const cut = () => new Response(new ReadableStream({
    pull(controller) { controller.error(new DOMException("The operation was aborted due to timeout", "TimeoutError")); },
  }), { headers: { "content-type": "application/json" } });
  const client = new T3Client({ url: "http://fake", accessToken: () => "fake", fetchImpl: async () => cut() });
  const late = { name: "T3Error", kind: "unreachable", message: "T3 did not answer in time" };
  await expect(client.callTool("t3_thread_read")).rejects.toMatchObject(late);
  await expect(client.environment()).rejects.toMatchObject(late);
});

it("classifies 5xx responses and OAuth mid-body timeouts as unreachable, and rejects invalid expiresAt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-t3-auth-"));
  const sessionFile = path.join(dir, "session.json");
  try {
    const server503 = new T3Client({
      url: "http://fake",
      accessToken: () => "fake",
      fetchImpl: async () => new Response("gateway restarting", { status: 503 }),
    });
    await expect(server503.callTool("t3_thread_read")).rejects.toMatchObject({
      name: "T3Error", kind: "unreachable", statusCode: 503,
    });

    const timeoutAuth = new T3Auth({
      url: "http://fake",
      sessionFile,
      fetchImpl: async () => new Response(new ReadableStream({
        pull(controller) { controller.error(new DOMException("Timed out", "TimeoutError")); },
      }), { headers: { "content-type": "application/json" } }),
    });
    await expect(timeoutAuth.signIn("CODE")).rejects.toMatchObject({
      name: "T3Error", kind: "unreachable", message: "T3 did not answer in time",
    });

    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(sessionFile, JSON.stringify({ url: "http://fake", accessToken: "tok", expiresAt: "not-a-date" }), { mode: 0o600 });
    expect(() => timeoutAuth.accessToken()).toThrow();
    const revoke = vi.fn(async () => new Response(null, { status: 204 }));
    const auth = new T3Auth({ url: "http://fake", sessionFile, fetchImpl: revoke });
    expect(await auth.signOut()).toBe(true);
    expect(revoke).toHaveBeenCalledWith("http://fake/oauth/mcp/revoke", expect.objectContaining({ method: "POST" }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("skips per-thread reads during a full T3 outage or sign-out and sweeps on recovery", async () => {
  const { database, client, reports } = setup();
  const onError = vi.fn();
  const events = new T3EventWatcher(database, client, (e) => { reports.push(e); }, onError);
  events.track("t1", "api");
  events.track("t2", "api");
  events.track("t3", "api");

  const pollSpy = vi.spyOn(client, "pollEvents").mockRejectedValue(new T3Error("T3 is not running at http://fake", "unreachable"));
  const callSpy = vi.spyOn(client, "callTool");

  events.start();
  await vi.advanceTimersByTimeAsync(0);
  // Outage across all feeds: must not hammer T3 with 3 sequential thread reads
  expect(callSpy).not.toHaveBeenCalled();

  // When T3 recovers, the very next tick sweeps and reconciles all tracked threads
  pollSpy.mockRestore();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reports.map((r) => r.threadId).sort()).toEqual(["t1", "t2", "t3"]);
  await events.stop();
  database.close();
});

it("stops reconciling remaining threads when T3 becomes unreachable mid-sweep", async () => {
  const { database, client, reports } = setup();
  const onError = vi.fn();
  const events = new T3EventWatcher(database, client, (e) => { reports.push(e); }, onError);
  events.track("t1", "api");
  events.track("t2", "api");
  events.track("t3", "api");

  const callSpy = vi.spyOn(client, "callTool").mockRejectedValueOnce(new T3Error("T3 did not answer in time", "unreachable"));
  events.start();
  await vi.advanceTimersByTimeAsync(0);
  // Broke out on first unreachable instead of hammering t2 and t3 too
  expect(callSpy).toHaveBeenCalledTimes(1);

  callSpy.mockRestore();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reports.map((r) => r.threadId).sort()).toEqual(["t1", "t2", "t3"]);
  await events.stop();
  database.close();
});

it("does not overlap a previous poll when restarted with an outstanding response", async () => {
  const { database, client, page, watcher } = setup();
  const events = watcher();
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const poll = vi.spyOn(client, "pollEvents").mockImplementationOnce(async () => {
    await slow;
    return page;
  });
  try {
    events.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = events.stop();
    events.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(3);
    release();
    await stopping;
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(6);
  } finally {
    release();
    await events.stop();
    database.close();
  }
});

it("guards against invalid nextPollMs, duplicate stop/start loops, and reordered question IDs", async () => {
  const { database, client, thread, page, reports } = setup();
  const pollSpy = vi.spyOn(client, "pollEvents");
  const events = new T3EventWatcher(database, client, (e) => { reports.push(e); }, (err) => { throw err; });
  events.track("a", "api");
  (thread as Record<string, unknown>).pendingRequestCount = 2;
  (thread as Record<string, unknown>).pendingQuestionRequestIds = ["q2", "q1"];
  thread.status = "waiting";
  page.nextPollMs = Number.NaN;

  // Rapid start -> stop -> start must leave only one polling loop active
  events.start();
  void events.stop();
  events.start();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(10_000);
  // Only 1 poll cycle (3 feeds), not spinning at 0ms or doubled
  expect(pollSpy).toHaveBeenCalledTimes(3);
  expect(reports).toHaveLength(1);

  // Reordered question IDs on next poll must not duplicate needs_input notification
  (thread as Record<string, unknown>).pendingQuestionRequestIds = ["q1", "q2"];
  page.events = [{ data: { threadId: "a" } }];
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reports).toHaveLength(1);
  await events.stop();
  database.close();
});
