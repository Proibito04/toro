import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { BrowserError, type BrowserErrorCode } from "../src/automations/browser/errors.js";
import type { DeliveryQueue, Handler } from "../src/automations/contracts.js";
import { Dispatcher } from "../src/automations/dispatcher.js";
import { LoginBroker } from "../src/automations/login/index.js";
import { HandlerRegistry } from "../src/automations/registry.js";
import { AutomationStore, MAX_RETRIES } from "../src/automations/store.js";
import { storeSql } from "../src/db/automation-store.js";
import {
  cleanUp, FakeBrowser, fixture, later, PDF, PORTAL_ORIGIN, serve, SITE_ID, siteResolver, type Fixture,
} from "./automation-login-fixture.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await cleanUp();
});

const MINUTE = 60_000;
const outage = () => new BrowserError("portal_unavailable");
const loginState = (f: Fixture) =>
  f.database.sqlite.prepare("SELECT state FROM automation_logins WHERE run_id = 'a'").pluck().get();

/** Run "a" queued again right after its owner finished the MFA. */
async function signedIn() {
  const f = fixture();
  f.store.add("a");
  await f.work("a");
  await f.tick();
  const [browser] = f.browsers;
  browser.state = "signed_in";
  await f.tick();
  expect(f.store.run("a").status).toBe("queued");
  return { f, browser };
}

/** One attempt that meets the outage, stored as the dispatcher does: queued for later. */
async function failedAttempt(f: Fixture, browser: FakeBrowser) {
  browser.download.mockRejectedValueOnce(outage());
  await expect(f.work("a")).rejects.toThrow("portal_unavailable");
  f.store.set("a", "queued");
}

/** One attempt that finds the portal still down when it checks the sign-in: three looks, a second apart. */
async function failedCheck(f: Fixture, browser: FakeBrowser) {
  for (let i = 0; i < 3; i++) browser.check.mockRejectedValueOnce(outage());
  const failed = expect(f.work("a")).rejects.toThrow("portal_unavailable");
  await vi.advanceTimersByTimeAsync(2_500);
  await failed;
  f.store.set("a", "queued");
}

describe("a brief outage after the sign-in", () => {
  test("the automatic retry downloads in the same browser, without the owner, after checking the account again", async () => {
    const { f, browser } = await signedIn();
    const api = serve(f);
    const changed = vi.fn();
    f.broker.onChange(changed);
    await failedAttempt(f, browser);
    await f.tick(MINUTE);
    expect(browser.closed).toBe(false);
    expect(loginState(f)).toBe("verified");

    // Nothing to sign in to: no list entry, no notification, no grant and no view
    expect(f.broker.list()).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    expect((await api.grant("a")).json()).toEqual({ resumed: true });
    expect(browser.views).toBe(0);

    const checks = browser.check.mock.calls.length;
    expect(await f.work("a")).toEqual(PDF);
    expect(browser.check).toHaveBeenCalledTimes(checks + 1);
    expect(browser.check.mock.invocationCallOrder.at(-1)).toBeLessThan(browser.download.mock.invocationCallOrder.at(-1)!);
    expect(f.factory).toHaveBeenCalledTimes(1);
    expect(f.store.resolved).toEqual(["a:queued:login_verified"]);
    // Finished: nothing stays
    expect(browser.closed).toBe(true);
    expect(loginState(f)).toBeUndefined();
  });

  test("the portal may still be down when the retry checks the account", async () => {
    const { f, browser } = await signedIn();
    await failedAttempt(f, browser);
    await f.tick(MINUTE);
    await failedCheck(f, browser);
    expect(browser.closed).toBe(false);
    expect(browser.download).toHaveBeenCalledTimes(1);
    await f.tick(MINUTE);
    expect(await f.work("a")).toEqual(PDF);
    expect(f.factory).toHaveBeenCalledTimes(1);
  });

  test("the first check after the sign-in may meet the outage too", async () => {
    const { f, browser } = await signedIn();
    await failedCheck(f, browser);
    expect(browser.closed).toBe(false);
    expect(await f.work("a")).toEqual(PDF);
    expect(f.factory).toHaveBeenCalledTimes(1);
  });

  test("another run waits for the browser and gets its turn afterwards", async () => {
    const { f, browser } = await signedIn();
    const api = serve(f);
    await failedAttempt(f, browser);
    f.store.add("b");
    expect(await f.work("b")).toBe("waiting_for_login");
    await f.tick();
    expect((await api.grant("b")).json()).toEqual({ error: "browser_busy" });
    expect(await f.work("a")).toEqual(PDF);
    await f.tick();
    expect(f.store.resolved).toContain("b:queued:browser_available");
    expect(f.factory).toHaveBeenCalledTimes(1);
  });
});

describe("the browser stays at most ten minutes after the sign-in", () => {
  test("retries do not extend it", async () => {
    const { f, browser } = await signedIn();
    for (let i = 0; i < 3; i++) {
      await f.tick(3 * MINUTE);
      await failedAttempt(f, browser);
      expect(browser.closed).toBe(false);
    }
    await f.tick(MINUTE - 1);
    expect(browser.closed).toBe(false);
    await f.tick(1);
    expect(browser.closed).toBe(true);
    // The next attempt starts over
    expect(await f.work("a")).toBe("waiting_for_login");
    expect(f.factory).toHaveBeenCalledTimes(2);
  });

  test("an attempt that arrives before the upkeep does not use it any more", async () => {
    const { f, browser } = await signedIn();
    await failedAttempt(f, browser);
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    const checks = browser.check.mock.calls.length;
    expect(await f.work("a")).toBe("waiting_for_login");
    expect(browser.closed).toBe(true);
    expect(browser.check).toHaveBeenCalledTimes(checks);
    expect(browser.download).toHaveBeenCalledTimes(1);
    expect(f.factory).toHaveBeenCalledTimes(2);
  });

  test("a download that fails after that time closes it at once", async () => {
    const { f, browser } = await signedIn();
    browser.download.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 10 * MINUTE);
      throw outage();
    });
    await expect(f.work("a")).rejects.toThrow("portal_unavailable");
    expect(browser.closed).toBe(true);
  });

  test("a profile that was still signed in has the same limit, counted from its check", async () => {
    const f = fixture();
    f.store.add("a");
    const browser = new FakeBrowser("signed_in", f.log);
    f.factory.mockResolvedValueOnce(browser);
    await failedAttempt(f, browser);
    await f.tick(9 * MINUTE);
    expect(browser.closed).toBe(false);
    await f.tick(MINUTE);
    expect(browser.closed).toBe(true);
  });
});

describe("every other end closes the browser at once", () => {
  const others: BrowserErrorCode[] = [
    "browser_closed", "browser_unavailable", "browser_busy", "aborted", "navigation_blocked", "layout_changed",
    "login_required", "account_mismatch", "download_rejected",
  ];
  test.each<[string, unknown]>([
    ...others.map((code): [string, unknown] => [code, new BrowserError(code)]),
    ["an untyped error with the same message", new Error("portal_unavailable")],
    ["an untyped error with the same code", Object.assign(new Error("x"), { code: "portal_unavailable" })],
  ])("%s", async (_name, error) => {
    const { f, browser } = await signedIn();
    browser.download.mockRejectedValueOnce(error);
    await expect(f.work("a")).rejects.toBe(error);
    expect(browser.closed).toBe(true);
  });

  test("a download that never ends", async () => {
    const { f, browser } = await signedIn();
    browser.download.mockImplementationOnce(() => new Promise(() => undefined));
    const failed = expect(f.work("a")).rejects.toThrow("timeout");
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await failed;
    expect(browser.closed).toBe(true);
  });

  /** The outage arrives in the same moment as the event: the event wins. */
  const events: Array<[string, (f: Fixture, attempt: AbortController) => unknown]> = [
    ["an aborted attempt", (_f, attempt) => attempt.abort(new Error("timeout"))],
    ["a cancelled run", (f) => f.store.set("a", "cancelled")],
    ["a paused automation", (f) => Object.assign(f.store.configs.get("auto-a")!, { enabled: false })],
    ["an edited automation", (f) => Object.assign(f.store.configs.get("auto-a")!, { revision: 2 })],
    ["a retired automation", (f) => Object.assign(f.store.configs.get("auto-a")!, { retired: true })],
    ["a shutdown", (f) => void f.broker.close()],
  ];
  test.each(events)("%s during the download", async (_name, happen) => {
    const { f, browser } = await signedIn();
    const attempt = new AbortController();
    browser.download.mockImplementationOnce(async () => {
      happen(f, attempt);
      throw outage();
    });
    await expect(f.work("a", attempt.signal)).rejects.toThrow();
    expect(browser.closed).toBe(true);
  });

  test.each(events)("%s during the check of a retry", async (_name, happen) => {
    const { f, browser } = await signedIn();
    await failedAttempt(f, browser);
    const attempt = new AbortController();
    browser.check.mockRejectedValueOnce(outage()).mockRejectedValueOnce(outage()).mockImplementationOnce(async () => {
      happen(f, attempt);
      throw outage();
    });
    const failed = expect(f.work("a", attempt.signal)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(2_500);
    await failed;
    expect(browser.closed).toBe(true);
    expect(browser.download).toHaveBeenCalledTimes(1);
  });

  test("a shutdown at any moment while the browser appears", async () => {
    // Nothing looks after a kept browser any more once the broker is closed
    for (let moment = 0; moment < 20; moment++) {
      const f = fixture();
      f.store.add("a");
      const browser = new FakeBrowser("signed_in", f.log);
      browser.download.mockRejectedValue(outage());
      f.factory.mockImplementationOnce(async () => {
        void (async () => {
          for (let i = 0; i < moment; i++) await Promise.resolve();
          await f.broker.close();
        })();
        return browser;
      });
      await expect(f.work("a")).rejects.toThrow();
      await vi.waitFor(() => expect(browser.closed).toBe(true));
    }
  });

  test("an outage before any sign-in was seen", async () => {
    const f = fixture();
    f.store.add("a");
    const browser = new FakeBrowser("signed_in", f.log);
    browser.check.mockRejectedValue(outage());
    f.factory.mockResolvedValueOnce(browser);
    const failed = expect(f.work("a")).rejects.toThrow("portal_unavailable");
    await vi.advanceTimersByTimeAsync(2_500);
    await failed;
    expect(browser.closed).toBe(true);
  });
});

describe("while the retry is pending", () => {
  test.each<[string, (f: Fixture) => unknown]>([
    ["the last retry failed", (f) => f.store.set("a", "failed")],
    ["the run moved to review", (f) => f.store.set("a", "review")],
    ["the run was cancelled", (f) => f.store.set("a", "cancelled")],
    ["the automation was paused", (f) => Object.assign(f.store.configs.get("auto-a")!, { enabled: false })],
    ["the automation was edited", (f) => Object.assign(f.store.configs.get("auto-a")!, { revision: 2 })],
    ["the automation was retired", (f) => Object.assign(f.store.configs.get("auto-a")!, { retired: true })],
  ])("%s: the next look closes the browser", async (_name, happen) => {
    const { f, browser } = await signedIn();
    await failedAttempt(f, browser);
    happen(f);
    await f.tick(0);
    expect(browser.closed).toBe(true);
    expect(browser.download).toHaveBeenCalledTimes(1);
  });

  test("a shutdown closes the browser", async () => {
    const { f, browser } = await signedIn();
    await failedAttempt(f, browser);
    await f.broker.close();
    expect(browser.closed).toBe(true);
  });

  test.each(["login", "mismatch"] as const)("a retry that finds %s starts over in a new browser", async (state) => {
    const { f, browser } = await signedIn();
    const changed = vi.fn();
    f.broker.onChange(changed);
    await failedAttempt(f, browser);
    browser.state = state;
    f.log.length = 0;
    expect(await f.work("a")).toBe("waiting_for_login");
    expect(f.log).toEqual(["browser closed"]);
    expect(f.factory).toHaveBeenCalledTimes(2);
    expect(f.browsers[1].closed).toBe(false);
    await f.tick();
    expect(f.broker.list()).toHaveLength(1);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  test("a new browser whose profile is signed in needs no owner", async () => {
    const { f, browser } = await signedIn();
    await failedAttempt(f, browser);
    // What Chromium's own error page looks like to the check
    browser.state = "mismatch";
    f.first.push("signed_in");
    expect(await f.work("a")).toEqual(PDF);
    expect(browser.downloads).toBe(0);
    expect(f.browsers.map((item) => item.closed)).toEqual([true, true]);
  });
});

/** The real store, dispatcher and a neutral browser handler; only the browser and delivery queue are fakes. */
async function realRun(random: number) {
  vi.spyOn(Math, "random").mockReturnValue(random);
  const f = fixture();
  f.database.sqlite.exec(storeSql);
  const store = new AutomationStore(f.database);
  const broker = new LoginBroker(f.database, store, f.factory, siteResolver(PORTAL_ORIGIN));
  later(() => broker.close());
  let consume: Parameters<DeliveryQueue["start"]>[0];
  const queue: DeliveryQueue = {
    enqueue: async (item) => void consume(item, new AbortController().signal),
    start: (consumer) => {
      consume = consumer;
    },
    stop: async () => undefined,
  };
  const handler: Handler = {
    name: "site_doc",
    version: 1,
    usesBrowser: true,
    triggers: ["manual"],
    schema: z.object({ siteId: z.string(), account: z.string() }).strict(),
    async execute(ctx) {
      const site = {
        siteId: String(ctx.config.parameters.siteId),
        account: String(ctx.config.parameters.account),
        origin: PORTAL_ORIGIN,
      };
      try {
        const result = await broker.open(ctx, site, (session) => session.download!(ctx.signal));
        if (result.status === "waiting_for_login") return { status: "waiting_for_login", result: "login_required" };
        return { status: "succeeded", result: "downloaded" };
      } catch (error) {
        if (error instanceof BrowserError && error.code === "portal_unavailable") {
          return { status: "transient", result: error.code };
        }
        throw error;
      }
    },
  };
  const dispatcher = new Dispatcher(store, new HandlerRegistry([handler]), queue);
  later(() => dispatcher.stop());
  const { id } = store.create({
    name: "Sync", handler: "site_doc", version: 1, mode: "live", trigger: { kind: "manual" },
    parameters: { siteId: SITE_ID, account: "DEMO-001" },
  }, null);
  store.setState(id, 1, "resume");
  const run = store.admit(id, 1, "manual:1");
  dispatcher.start();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(store.run(run.id).status).toBe("waiting_for_login");
  const [browser] = f.browsers;
  browser.download.mockImplementation(async () => {
    throw outage();
  });
  browser.state = "signed_in";
  return { f, store, browser, run: () => store.run(run.id) };
}

describe("with the real retry budget", () => {
  test("one sign-in serves every retry and the browser closes after the last one", async () => {
    // The shortest delays: 30 s, 1, 2 and 4 minutes
    const { f, browser, run } = await realRun(0.999999);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(run().status).toBe("queued");
    expect(browser.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(run()).toMatchObject({ status: "failed", result: "portal_unavailable" });
    expect(browser.download).toHaveBeenCalledTimes(1 + MAX_RETRIES);
    expect(f.factory).toHaveBeenCalledTimes(1);
    expect(browser.closed).toBe(true);
  });

  test("with the longest delays the ten minutes end first", async () => {
    // 1, 2, 4 and 8 minutes: the last retry comes after 15
    const { f, browser, run } = await realRun(0);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(browser.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(MINUTE + 5_000);
    expect(browser.closed).toBe(true);
    expect(run().status).toBe("queued");
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(browser.download).toHaveBeenCalledTimes(MAX_RETRIES);
    expect(f.factory).toHaveBeenCalledTimes(2);
    expect(run().status).toBe("waiting_for_login");
  });
});
