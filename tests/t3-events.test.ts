import { afterEach, expect, it, vi } from "vitest";
import { createDatabase } from "../src/db/client.js";
import { T3Client } from "../src/services/t3/client.js";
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
