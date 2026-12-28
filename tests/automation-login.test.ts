import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserSession } from "../src/automations/contracts.js";
import { maskAccount } from "../src/automations/login/index.js";
import { cleanUp, DEVICE, FakeBrowser, fixture, PDF, PORTAL_ORIGIN, serve, SITE_ID } from "./automation-login-fixture.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanUp();
});

const MINUTE = 60_000;
const rows = (f: ReturnType<typeof fixture>) =>
  f.database.sqlite.prepare("SELECT run_id, state FROM automation_logins ORDER BY run_id").raw().all();

test("a profile that is still signed in downloads without the owner and closes the browser", async () => {
  const f = fixture();
  f.store.add("a");
  f.first.push("signed_in");
  expect(await f.work("a")).toEqual(PDF);
  expect(f.log).toEqual(["download", "browser closed"]);
  expect(f.broker.list()).toEqual([]);
  expect(rows(f)).toEqual([]);
});

test("the run waits without a worker and continues once in the same browser", async () => {
  const f = fixture();
  f.store.add("a");
  const changed = vi.fn();
  f.broker.onChange(changed);

  expect(await f.work("a")).toBe("waiting_for_login");
  await f.tick();
  expect(f.broker.list()).toEqual([{
    runId: "a", provider: SITE_ID, origin: PORTAL_ORIGIN, maskedAccount: "••••1902", job: "Sync a",
  }]);
  expect(changed).toHaveBeenCalledTimes(1);

  // MFA may finish in the provider's own app, with no phone connected
  f.browsers[0].state = "signed_in";
  await f.tick();
  await f.tick();
  expect(f.store.resolved).toEqual(["a:queued:login_verified"]);
  expect(f.broker.list()).toEqual([]);
  expect(changed).toHaveBeenCalledTimes(2);

  expect(await f.work("a")).toEqual(PDF);
  expect(f.factory).toHaveBeenCalledTimes(1);
  expect(f.browsers[0].downloads).toBe(1);
  expect(f.browsers[0].closed).toBe(true);
  expect(rows(f)).toEqual([]);
});

test("the browser does not follow the finished attempt's signal", async () => {
  const f = fixture();
  f.store.add("a");
  const attempt = new AbortController();
  await f.work("a", attempt.signal);
  attempt.abort();
  await f.tick();
  expect(f.factory.mock.calls[0][1].aborted).toBe(false);
  expect(f.browsers[0].closed).toBe(false);
});

test("nothing is listed or torn down until the worker has stored the wait", async () => {
  const f = fixture();
  f.store.add("a");
  const ctx = f.execution("a");
  await f.broker.open(ctx, f.site("a"), (s) => s.download!(ctx.signal));
  await f.tick();
  expect(f.broker.list()).toEqual([]);
  expect(f.browsers[0].closed).toBe(false);
  // A worker that died never stores it
  await f.tick(MINUTE);
  expect(f.browsers[0].closed).toBe(true);
});

test("a second run defers to the browser in use, without asking the owner, and continues after it", async () => {
  const f = fixture();
  f.store.add("a");
  f.store.add("b");
  await f.work("a");
  expect(await f.work("b")).toBe("waiting_for_login");
  await f.tick();
  expect(f.factory).toHaveBeenCalledTimes(1);
  expect(f.broker.list().map((item) => item.runId)).toEqual(["a"]);
  expect(f.store.run("b").status).toBe("waiting_for_login");

  f.browsers[0].state = "signed_in";
  await f.tick();
  expect(f.store.run("b").status).toBe("waiting_for_login");
  await f.work("a");
  await f.tick();
  expect(f.store.resolved).toContain("b:queued:browser_available");
  f.first.push("signed_in");
  expect(await f.work("b")).toEqual(PDF);
});

test("the wrong account never reaches a download", async () => {
  const f = fixture();
  f.store.add("a");
  f.first.push("mismatch");
  expect(await f.work("a")).toBe("waiting_for_login");
  await f.tick();
  expect(f.store.resolved).toEqual([]);
  expect(f.browsers[0].downloads).toBe(0);
  expect(f.broker.list()).toHaveLength(1);
});

test("a late tap reopens the expired browser and asks again, or continues when no sign-in is needed", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  const changed = vi.fn();
  f.broker.onChange(changed);
  await f.work("a");
  await f.tick();
  await f.tick(11 * MINUTE);
  await f.tick();
  expect(f.browsers[0].closed).toBe(true);
  // Still pending, and the phone is not notified again
  expect(f.broker.list()).toHaveLength(1);
  expect(changed).toHaveBeenCalledTimes(1);

  expect((await api.grant("a")).json()).toMatchObject({ grant: expect.any(String), expiresAt: expect.any(String) });
  expect(f.factory).toHaveBeenCalledTimes(2);

  await f.tick(11 * MINUTE);
  f.first.push("signed_in");
  expect((await api.grant("a")).json()).toEqual({ resumed: true });
  expect((await api.grant("a")).json()).toEqual({ resumed: true });
  expect(f.store.resolved).toEqual(["a:queued:login_verified"]);
});

test("a sign-in cannot keep the browser forever", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  for (let i = 0; i < 4; i++) {
    await f.tick(9 * MINUTE);
    if (!f.browsers[0].closed) await api.grant("a");
  }
  expect(f.browsers[0].closed).toBe(true);
});

test("a signed-in browser the worker never takes is closed", async () => {
  const f = fixture();
  f.store.add("a");
  await f.work("a");
  f.browsers[0].state = "signed_in";
  await f.tick();
  expect(f.store.run("a").status).toBe("queued");
  await f.tick(9 * MINUTE);
  expect(f.browsers[0].closed).toBe(false);
  await f.tick(2 * MINUTE);
  expect(f.browsers[0].closed).toBe(true);
  // The run then starts over with a new browser
  expect(await f.work("a")).toBe("waiting_for_login");
});

test("a restart keeps the request and nothing else", async () => {
  const f = fixture();
  f.store.add("a");
  await f.work("a");
  await f.broker.close();
  expect(f.browsers[0].closed).toBe(true);

  f.database.sqlite.prepare("UPDATE automation_logins SET origin = ?").run("http://127.0.0.1:4567");
  const origin = PORTAL_ORIGIN;
  const broker = f.restart(origin);
  const changed = vi.fn();
  broker.onChange(changed);
  await f.tick();
  await f.tick();
  expect(broker.list()).toMatchObject([{ runId: "a", origin }]);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(f.factory).toHaveBeenCalledTimes(1);
  expect((await serve(f).grant("a")).json()).toMatchObject({ grant: expect.any(String), origin });
  expect(f.factory).toHaveBeenCalledTimes(2);
});

test("the broker refuses to show a browser running at a different origin from the request", async () => {
  const f = fixture();
  f.store.add("a");
  await f.work("a");
  await f.broker.close();
  f.restart("https://different.fixture.test");
  expect((await serve(f).grant("a")).statusCode).toBe(503);
  await f.broker.close();
  expect(f.browsers[1]).toMatchObject({ closed: true, views: 0, downloads: 0 });
  expect(f.store.run("a").status).toBe("waiting_for_login");
});

test.each([
  ["paused", { enabled: false }], ["edited", { revision: 2 }], ["retired", { retired: true }],
])("a %s automation loses its browser and cannot be signed in", async (_name, change) => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  await f.tick();
  Object.assign(f.store.configs.get("auto-a")!, change);
  await f.tick(0);
  expect(f.browsers[0].closed).toBe(true);
  expect(f.broker.list()).toEqual([]);
  const refused = await api.grant("a");
  expect([refused.statusCode, refused.json()]).toEqual([409, { error: "automation_inactive" }]);
  expect(f.factory).toHaveBeenCalledTimes(1);
  // Resuming the same revision brings the request back
  Object.assign(f.store.configs.get("auto-a")!, { enabled: true, revision: 1, retired: false });
  expect(f.broker.list()).toHaveLength(1);
});

test("a run cancelled elsewhere ends its sign-in", async () => {
  const f = fixture();
  f.store.add("a");
  await f.work("a");
  await f.tick();
  f.store.set("a", "cancelled");
  f.browsers[0].state = "signed_in";
  await f.tick();
  expect(f.browsers[0].closed).toBe(true);
  expect(f.store.resolved).toEqual([]);
  expect(rows(f)).toEqual([]);
});

test("cancelling the sign-in closes the browser and leaves a run that can be retried", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  await f.tick();
  expect((await api.cancel("a")).json()).toEqual({ cancelled: true });
  expect((await api.cancel("a")).json()).toEqual({ cancelled: true });
  expect(f.store.resolved).toEqual(["a:review:login_cancelled"]);
  expect(f.browsers[0].closed).toBe(true);
  expect(f.broker.list()).toEqual([]);
  expect((await api.grant("a")).statusCode).toBe(404);
  expect((await api.cancel("missing")).statusCode).toBe(404);
});

test("cancelling while the browser is still opening leaves no browser behind", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  await f.tick(11 * MINUTE);
  let arrive: (browser: BrowserSession) => void = () => undefined;
  f.factory.mockImplementationOnce(() => new Promise((resolve) => {
    arrive = resolve;
  }));
  const grant = api.grant("a");
  await vi.waitFor(() => expect(f.factory).toHaveBeenCalledTimes(2));
  await api.cancel("a");
  expect((await grant).statusCode).toBe(409);
  const late = new FakeBrowser("signed_in", f.log);
  arrive(late);
  await vi.waitFor(() => expect(late.closed).toBe(true));
  expect(f.store.run("a").status).toBe("review");
});

test("an aborted attempt stops waiting at once and closes a browser that appears later", async () => {
  const f = fixture();
  f.store.add("a");
  let arrive: (browser: BrowserSession) => void = () => undefined;
  f.factory.mockImplementationOnce(() => new Promise((resolve) => {
    arrive = resolve;
  }));
  const attempt = new AbortController();
  const work = f.work("a", attempt.signal);
  const failed = expect(work).rejects.toThrow("timeout");
  await vi.waitFor(() => expect(f.factory).toHaveBeenCalled());
  attempt.abort(new Error("timeout"));
  await failed;
  expect(f.factory.mock.calls[0][1].aborted).toBe(true);
  const late = new FakeBrowser("signed_in", f.log);
  arrive(late);
  await vi.waitFor(() => expect(late.closed).toBe(true));
});

test("an aborted download closes the browser even when the download ignores the signal", async () => {
  const f = fixture();
  f.store.add("a");
  const stuck = new FakeBrowser("signed_in", f.log);
  stuck.download.mockImplementation(() => new Promise(() => undefined));
  f.factory.mockResolvedValueOnce(stuck);
  const attempt = new AbortController();
  const failed = expect(f.work("a", attempt.signal)).rejects.toThrow("shutdown");
  await vi.waitFor(() => expect(stuck.download).toHaveBeenCalled());
  attempt.abort(new Error("shutdown"));
  await failed;
  expect(stuck.closed).toBe(true);
});

test("a lost claim stops before the download", async () => {
  const f = fixture();
  f.store.add("a");
  f.factory.mockImplementationOnce(async () => {
    const browser = new FakeBrowser("signed_in", f.log);
    f.browsers.push(browser);
    f.store.set("a", "cancelled");
    return browser;
  });
  await expect(f.work("a")).rejects.toThrow("claim lost");
  expect(f.log).toEqual(["browser closed"]);
});

test("a page that never answers is given up, and the next browser waits until the old one is gone", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  await f.tick();
  const [stuck] = f.browsers;
  let gone: () => void = () => undefined;
  stuck.check.mockImplementation(() => new Promise(() => undefined));
  stuck.close.mockImplementation(() => new Promise((resolve) => {
    gone = resolve;
  }));

  const first = api.grant("a");
  await vi.waitFor(() => expect(stuck.check).toHaveBeenCalledTimes(3));
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await first).statusCode).toBe(503);
  expect(f.factory).toHaveBeenCalledTimes(1);

  gone();
  expect((await api.grant("a")).json()).toHaveProperty("grant");
  expect(f.factory).toHaveBeenCalledTimes(2);
});

test("a page that is only loading gets another look", async () => {
  const f = fixture();
  f.store.add("a");
  await f.work("a");
  await f.tick();
  f.browsers[0].check.mockRejectedValueOnce(new Error("Execution context was destroyed"));
  f.browsers[0].state = "signed_in";
  const tick = f.tick();
  await vi.advanceTimersByTimeAsync(1_500);
  await tick;
  expect(f.store.resolved).toEqual(["a:queued:login_verified"]);
});

test("the owner's tap takes an idle browser from another sign-in, not one in use", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  await f.tick();
  await f.tick(11 * MINUTE);
  f.store.add("b");
  await f.work("b");
  await f.tick();
  expect((await api.grant("a")).json()).toHaveProperty("grant");
  expect(f.browsers[1].closed).toBe(true);
  // The grant for "a" is still good
  expect((await api.grant("b")).json()).toEqual({ error: "browser_busy" });
  expect(f.broker.list().map((item) => item.runId)).toEqual(["a", "b"]);
});

test("two taps at once open one browser and leave one valid grant", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  await f.tick(11 * MINUTE);
  const [first, second] = await Promise.all([api.grant("a"), api.grant("a")]);
  expect(first.json().grant).not.toBe(second.json().grant);
  expect(f.factory).toHaveBeenCalledTimes(2);
  expect(f.browsers[1].closed).toBe(false);
});

test("a worker aborted while a sign-in opens the browser leaves at once and opens nothing", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  f.store.add("b");
  await f.work("a");
  await f.tick(11 * MINUTE);
  let arrive: (browser: BrowserSession) => void = () => undefined;
  f.factory.mockImplementationOnce(() => new Promise((resolve) => {
    arrive = resolve;
  }));
  const grant = api.grant("a");
  await vi.waitFor(() => expect(f.factory).toHaveBeenCalledTimes(2));
  const attempt = new AbortController();
  const failed = expect(f.work("b", attempt.signal)).rejects.toThrow("shutdown");
  attempt.abort(new Error("shutdown"));
  await failed;
  // Leaving the queue must not let the next caller in early
  const again = f.work("b");
  await vi.advanceTimersByTimeAsync(100);
  expect(f.factory).toHaveBeenCalledTimes(2);
  arrive(new FakeBrowser("login", f.log));
  expect((await grant).json()).toHaveProperty("grant");
  expect(await again).toBe("waiting_for_login");
  expect(f.factory).toHaveBeenCalledTimes(2);
});

test("closing the broker is final and leaves no browser", async () => {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  await f.tick();
  await f.broker.close();
  expect(f.browsers[0].closed).toBe(true);
  expect((await api.grant("a", DEVICE)).statusCode).toBe(503);
  expect(f.factory).toHaveBeenCalledTimes(1);
});

test.each([
  ["IT-004471902", "••••1902"], ["mario.rossi@example.com", "m•••@example.com"], ["1234567", "••••"], ["", "••••"],
  ["a@example.com", "•••@example.com"],
])("masks %s", (account, masked) => {
  expect(maskAccount(account)).toBe(masked);
});

test("cleans up site overrides when open() fails without parking and avoids unhandled rejections on aborted work", async () => {
  const f = fixture();
  f.store.add("fail");
  f.factory.mockRejectedValueOnce(new Error("launch_failed"));
  const ctx = f.execution("fail");
  await expect(f.broker.open(ctx, f.site("fail"), async () => PDF)).rejects.toThrow("launch_failed");
  expect((f.broker as unknown as { siteOverrides: Map<string, unknown> }).siteOverrides.has("fail")).toBe(false);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    f.store.add("late");
    f.first.push("signed_in");
    const abort = new AbortController();
    const runCtx = f.execution("late", abort.signal);
    let rejectLate!: (err: Error) => void;
    const pending = f.broker.open(runCtx, f.site("late"), () => new Promise<Buffer>((_, reject) => {
      rejectLate = reject;
    }));
    await vi.waitFor(() => expect(rejectLate).toBeTypeOf("function"));
    abort.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    rejectLate(new Error("late failure after abort"));
    await Promise.resolve();
    expect(unhandled).toEqual([]);
    expect((f.broker as unknown as { siteOverrides: Map<string, unknown> }).siteOverrides.has("late")).toBe(false);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a failed cleanup lookup cannot keep a failed browser session alive", async () => {
  const f = fixture();
  f.store.add("a");
  f.first.push("signed_in");
  const ctx = f.execution("a");
  const lookup = vi.spyOn(f.database.db, "select");
  try {
    await expect(f.broker.open(ctx, f.site("a"), async () => {
      lookup.mockImplementationOnce(() => { throw new Error("busy"); });
      throw new Error("download failed");
    })).rejects.toThrow("download failed");
    expect(f.browsers[0].closed).toBe(true);
  } finally {
    lookup.mockRestore();
  }
});

test("a transient store failure leaves deferred sign-ins resumable", async () => {
  const f = fixture();
  f.store.add("a");
  f.store.add("b");
  await f.work("a");
  await f.work("b");
  const before = rows(f);
  const original = f.store.run.bind(f.store);
  const lookup = vi.spyOn(f.store, "run").mockImplementation((id) => {
    if (id === "b") throw new Error("busy");
    return original(id);
  });
  try {
    await f.tick();
    expect(rows(f)).toEqual(before);
  } finally {
    lookup.mockRestore();
  }
});
