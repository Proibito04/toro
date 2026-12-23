import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BrowserError } from "../src/automations/browser/errors.js";
import type { BrowserSession, RunStore } from "../src/automations/contracts.js";
import { LoginBroker, type LoginCallbacks } from "../src/automations/login/index.js";
import { cleanUp, FakeBrowser, fixture, later, PDF, serve } from "./automation-login-fixture.js";

// What the learning and supervision layers use of the broker, with fake browsers

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanUp();
});

const MINUTE = 60_000;
const signedOut = () => new BrowserError("login_required");

function watched(callbacks: LoginCallbacks = {}) {
  const f = fixture();
  const phases: string[] = [];
  const sessions = new Set<BrowserSession>();
  const lifecycle = vi.fn<NonNullable<LoginCallbacks["lifecycle"]>>((runId, session, phase) => {
    phases.push(`${runId}:${phase}`);
    sessions.add(session);
  });
  f.broker = new LoginBroker(f.database, f.store as unknown as RunStore, f.factory, undefined, { lifecycle, ...callbacks });
  later(() => f.broker.close());
  f.store.add("a");
  return { ...f, f, phases, sessions, lifecycle, work: f.work, tick: f.tick };
}

/** Run "a" signed in by its owner and taken by the worker, in a browser whose download signs out halfway. */
async function interrupted(callbacks?: LoginCallbacks) {
  const w = watched(callbacks);
  await w.work("a");
  await w.tick();
  const [browser] = w.browsers;
  browser.state = "signed_in";
  await w.tick();
  browser.download.mockImplementationOnce(async () => {
    browser.state = "login";
    throw signedOut();
  });
  expect(await w.work("a")).toBe("waiting_for_login");
  return { ...w, browser };
}

describe("a sign-in asked for in the middle of a download", () => {
  test("waits for the owner in the same browser, lists the request again and continues once", async () => {
    const w = await interrupted();
    expect(w.browser.closed).toBe(false);
    await w.tick();
    expect(w.f.broker.list()).toMatchObject([{ runId: "a" }]);
    expect(w.f.broker.progress("a")).toMatchObject({ signIn: "waiting", automation: "waiting_for_login" });
    expect((await serve(w.f).grant("a")).json()).toHaveProperty("grant");
    w.browser.state = "signed_in";
    await w.tick();
    await w.tick();
    expect(w.store.resolved).toEqual(["a:queued:login_verified", "a:queued:login_verified"]);
    expect(await w.work("a")).toEqual(PDF);
    expect([w.factory.mock.calls.length, w.browser.downloads]).toEqual([1, 1]);
    expect(w.phases).toEqual(["a:open", "a:login", "a:verified", "a:working", "a:login", "a:verified", "a:working", "a:closed"]);
  });

  test("has the limits of a first sign-in, counted from the interruption", async () => {
    const w = await interrupted();
    expect(w.f.broker.progress("a").browserLeftMs).toBe(10 * MINUTE);
    await w.tick();
    await w.tick(10 * MINUTE);
    expect(w.browser.closed).toBe(true);
    expect(w.f.broker.list()).toHaveLength(1);
  });

  test("the wrong account keeps the download blocked", async () => {
    const w = await interrupted();
    w.browser.state = "mismatch";
    await w.tick();
    expect(w.store.resolved).toHaveLength(1);
    expect(w.browser.downloads).toBe(0);
  });

  test("a portal that says signed in and signed out at once stops for review instead of looping", async () => {
    const w = watched();
    w.first.push("signed_in");
    const browser = new FakeBrowser("signed_in", w.log);
    w.factory.mockResolvedValueOnce(browser);
    browser.download.mockRejectedValueOnce(signedOut());
    await expect(w.work("a")).rejects.toThrow("login_required");
    expect(browser.closed).toBe(true);
    expect(w.f.broker.list()).toEqual([]);
  });

  test("a portal that asks again and again is stopped after three times", async () => {
    const w = await interrupted();
    for (let i = 0; i < 2; i++) {
      await w.tick();
      w.browser.state = "signed_in";
      await w.tick();
      w.browser.download.mockImplementationOnce(async () => {
        w.browser.state = "login";
        throw signedOut();
      });
      expect(await w.work("a")).toBe("waiting_for_login");
    }
    await w.tick();
    w.browser.state = "signed_in";
    await w.tick();
    w.browser.download.mockRejectedValueOnce(signedOut());
    await expect(w.work("a")).rejects.toThrow("login_required");
    expect(w.browser.closed).toBe(true);
  });

  test("an outage while looking again keeps the browser for the automatic retry", async () => {
    const w = watched();
    const browser = new FakeBrowser("signed_in", w.log);
    w.factory.mockResolvedValueOnce(browser);
    browser.download.mockImplementationOnce(async () => {
      for (let i = 0; i < 3; i++) browser.check.mockRejectedValueOnce(new BrowserError("portal_unavailable"));
      throw signedOut();
    });
    const failed = expect(w.work("a")).rejects.toThrow("portal_unavailable");
    await vi.advanceTimersByTimeAsync(2_500);
    await failed;
    w.store.set("a", "queued");
    expect(browser.closed).toBe(false);
    expect(await w.work("a")).toEqual(PDF);
  });

  test("a run cancelled at that moment closes the browser", async () => {
    const w = watched();
    const browser = new FakeBrowser("signed_in", w.log);
    w.factory.mockResolvedValueOnce(browser);
    browser.download.mockImplementationOnce(async () => {
      browser.state = "login";
      w.store.set("a", "cancelled");
      throw signedOut();
    });
    await expect(w.work("a")).rejects.toThrow("claim lost");
    expect(browser.closed).toBe(true);
  });
});

describe("callbacks", () => {
  test("a replacement download gets the run and the checked session, and the standard one stays unused", async () => {
    const document = Buffer.from("%PDF-learned");
    const download = vi.fn<NonNullable<LoginCallbacks["download"]>>(async () => document);
    const w = watched({ download });
    w.first.push("signed_in");
    expect(await w.work("a")).toBe(document);
    expect(download.mock.calls[0][0].run.id).toBe("a");
    expect(download.mock.calls[0][1]).toBe(w.browsers[0]);
    expect(w.browsers[0]).toMatchObject({ downloads: 0, closed: true });
    expect(w.phases).toEqual(["a:open", "a:working", "a:closed"]);
  });

  test("it can stop for the owner halfway and find its session again", async () => {
    let step = 0;
    const seen: BrowserSession[] = [];
    const w = watched({ download: async (_ctx, session) => {
      seen.push(session);
      if (++step === 1) {
        w.browsers[0].state = "login";
        throw signedOut();
      }
      return PDF;
    } });
    w.first.push("signed_in");
    expect(await w.work("a")).toBe("waiting_for_login");
    await w.tick();
    w.browsers[0].state = "signed_in";
    await w.tick();
    expect(await w.work("a")).toEqual(PDF);
    expect(seen).toEqual([w.browsers[0], w.browsers[0]]);
  });

  test("the replacement has its own time limit; the standard download keeps five minutes", async () => {
    const slow = async (callbacks: LoginCallbacks, limit: number) => {
      const w = watched(callbacks);
      const browser = new FakeBrowser("signed_in", w.log);
      browser.download.mockImplementation(() => new Promise(() => undefined));
      w.factory.mockResolvedValueOnce(browser);
      let failed = false;
      const work = w.work("a").catch((error: Error) => {
        failed = true;
        return error.message;
      });
      await vi.advanceTimersByTimeAsync(limit - 1_000);
      expect(failed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await work).toBe("timeout");
      expect(browser.closed).toBe(true);
    };
    const download = () => new Promise<Buffer>(() => undefined);
    await slow({ download, downloadTimeoutMs: 25 * MINUTE }, 25 * MINUTE);
    await slow({ download }, 5 * MINUTE);
    await slow({ downloadTimeoutMs: 25 * MINUTE }, 5 * MINUTE);
  });

  test("a watcher that throws changes nothing", async () => {
    const w = watched({ lifecycle: () => {
      throw new Error("watcher");
    } });
    w.first.push("signed_in");
    expect(await w.work("a")).toEqual(PDF);
    expect(w.browsers[0].closed).toBe(true);
  });

  test("closed is told after the browser is gone, also when its page is replaced", async () => {
    const w = watched();
    await w.work("a");
    await w.tick();
    let gone: () => void = () => undefined;
    w.browsers[0].close.mockImplementationOnce(() => new Promise((resolve) => {
      gone = resolve;
    }));
    const cancelled = serve(w.f).cancel("a");
    await vi.waitFor(() => expect(w.browsers[0].close).toHaveBeenCalled());
    expect(w.phases).toEqual(["a:open", "a:login"]);
    gone();
    await cancelled;
    expect(w.phases).toEqual(["a:open", "a:login", "a:closed"]);
    expect(w.sessions.size).toBe(1);
  });
});

describe("stopping one account", () => {
  test("closes its waiting browser and leaves the request to be opened again", async () => {
    const w = watched();
    await w.work("a");
    await w.tick();
    await w.f.broker.stopAccount("fixture", "another");
    await w.f.broker.stopAccount("another", "IT-004471902");
    expect(w.browsers[0].closed).toBe(false);
    await w.f.broker.stopAccount("fixture", "IT-004471902");
    expect(w.browsers[0].closed).toBe(true);
    expect(w.f.broker.list()).toHaveLength(1);
    expect((await serve(w.f).grant("a")).json()).toHaveProperty("grant");
    expect(w.factory).toHaveBeenCalledTimes(2);
  });

  test("ends a download that would not notice", async () => {
    const w = watched({ download: () => new Promise(() => undefined), downloadTimeoutMs: 25 * MINUTE });
    w.first.push("signed_in");
    const failed = expect(w.work("a")).rejects.toMatchObject({ code: "browser_closed" });
    await vi.waitFor(() => expect(w.phases).toContain("a:working"));
    await w.f.broker.stopAccount("fixture", "IT-004471902");
    await failed;
    expect(w.phases.at(-1)).toBe("a:closed");
  });

  test("stops a browser that is still opening, and waits until it is gone", async () => {
    const w = watched();
    let arrive: (browser: BrowserSession) => void = () => undefined;
    w.factory.mockImplementationOnce(() => new Promise((resolve) => {
      arrive = resolve;
    }));
    const failed = expect(w.work("a")).rejects.toThrow();
    await vi.waitFor(() => expect(w.factory).toHaveBeenCalled());
    let stopped = false;
    const stop = w.f.broker.stopAccount("fixture", "IT-004471902").then(() => {
      stopped = true;
    });
    await failed;
    expect(w.factory.mock.calls[0][1].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(stopped).toBe(false);
    const late = new FakeBrowser("signed_in", w.log);
    arrive(late);
    await stop;
    expect(late.closed).toBe(true);
  });

  test("says so when the browser does not close: its profile may still be in use", async () => {
    const w = watched();
    await w.work("a");
    w.browsers[0].close.mockImplementationOnce(() => new Promise(() => undefined));
    const failed = expect(w.f.broker.stopAccount("fixture", "IT-004471902")).rejects.toThrow("timeout");
    await vi.advanceTimersByTimeAsync(9_000);
    await failed;
  });
});
