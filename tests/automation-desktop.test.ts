import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { desk, dial, SAME, SESSION, waiting } from "./automation-desktop-fixture.js";
import { API_KEY, cleanUp, DEVICE, fixture, HEADERS, PROXY } from "./automation-login-fixture.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  await cleanUp();
  vi.useRealTimers();
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe("one dashboard secret", () => {
  test("accepts only the secret in a header from the same origin and has no pairing endpoint", async () => {
    const { app, ask } = desk();
    const login = (headers: Record<string, string>, url = SESSION) => app.inject({ method: "POST", url, headers });
    expect((await login(SAME)).statusCode).toBe(401);
    expect((await login(HEADERS)).statusCode).toBe(403);
    expect((await login({ ...SAME, ...HEADERS }, SESSION + "?key=wrong")).statusCode).toBe(400);
    expect((await login({ ...SAME, authorization: "Bearer other" })).statusCode).toBe(401);
    expect((await ask("POST", "/api/pair", { code: "unused" })).statusCode).toBe(404);
    expect((await ask("GET", "/api/requests", undefined, HEADERS)).statusCode).toBe(401);
    const answer = await login({ ...SAME, ...HEADERS });
    expect(answer.statusCode).toBe(200);
    expect(answer.headers["cache-control"]).toBe("no-store");
    const cookie = String(answer.headers["set-cookie"]);
    expect(cookie).toMatch(/^__Host-toro=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
    expect(answer.json()).toEqual({ signedIn: true, expiresAt: Date.now() + 30 * DAY });
    expect(answer.body).not.toContain(cookie.split(/[=;]/)[1]);
    expect(answer.body + cookie).not.toContain(API_KEY);
  });

  test("temporarily limits failed attempts without locking out a different private peer", async () => {
    const { app } = desk();
    const login = (headers: Record<string, string>) => app.inject({ method: "POST", url: SESSION, headers });
    for (let i = 0; i < 8; i++) expect((await login(SAME)).statusCode).toBe(401);
    expect((await login({ ...SAME, ...HEADERS })).statusCode).toBe(429);
    expect((await login({ ...SAME, ...HEADERS, "x-forwarded-for": "10.0.0.8, " + PROXY["x-forwarded-for"] })).statusCode).toBe(429);
    expect((await login({ ...SAME, ...HEADERS, "x-forwarded-for": "10.0.0.3" })).statusCode).toBe(200);
    vi.setSystemTime(Date.now() + MINUTE);
    expect((await login({ ...SAME, ...HEADERS })).statusCode).toBe(200);
  });

  test("keeps viewer data private and leaves the phone's own authentication intact", async () => {
    const d = await waiting();
    const answer = await d.pc.get("/requests");
    expect(answer.headers).toMatchObject({
      "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
    });
    expect(answer.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(answer.headers).not.toHaveProperty("access-control-allow-origin");
    const { cookie } = d.pc;
    expect((await d.phone.call("GET", "", undefined, { ...PROXY, cookie })).statusCode).toBe(401);
    expect((await d.phone.call("POST", "/a/grant", { deviceId: DEVICE }, { ...SAME, cookie })).statusCode).toBe(401);
    expect(await dial(d.app, "/api/automations/viewer", { ...SAME, cookie })).toBe(401);
  });

  const outsiders: Array<[string, Record<string, string | undefined>]> = [
    ["plain HTTP", { "x-forwarded-proto": "http" }], ["another host", { host: "public.fixture.test" }],
    ["a public client", { "x-forwarded-for": "203.0.113.9" }], ["Tailscale Funnel", { "tailscale-funnel-request": "?1" }],
    ["a foreign origin", { origin: "https://evil.fixture.test" }], ["an opaque origin", { origin: "null" }],
  ];
  test.each(outsiders)("%s gets nothing", async (_name, change) => {
    const d = await waiting();
    const headers = Object.fromEntries(Object.entries({ ...d.pc.headers, ...change })
      .filter((entry): entry is [string, string] => entry[1] !== undefined));
    expect((await d.app.inject({ method: "POST", url: SESSION, headers: { ...headers, authorization: HEADERS.authorization } })).statusCode).toBe(403);
    expect((await d.ask("GET", "/api/requests", undefined, headers)).statusCode).toBe(403);
    expect((await d.ask("POST", "/api/requests/a/open", { origin: "https://portal.fixture.test" }, headers)).statusCode).toBe(403);
    expect((await d.ask("POST", "/api/requests/a/cancel", { confirmed: true }, headers)).statusCode).toBe(403);
    expect(await dial(d.app, "/accessi/viewer", headers)).toBe(403);
    expect(d.store.run("a").status).toBe("waiting_for_login");
  });

  test("requires a private HTTPS address and an enabled broker", async () => {
    const off = desk();
    off.state.on = false;
    for (const d of [off, desk(fixture(), "http://toro.fixture.test"), desk(fixture(), "")]) {
      expect((await d.ask("GET", "/api/requests")).statusCode).toBe(404);
      expect(await dial(d.app, "/accessi/viewer", SAME)).toBe(404);
    }
    expect((await off.phone.call("GET", "")).statusCode).toBe(200);
    expect(await dial(off.app, "/api/automations/viewer", HEADERS)).toBe(410);
  });

  test("stays signed in for 30 days without extending the deadline on use", async () => {
    const d = await waiting();
    const expiresAt = Date.now() + 30 * DAY;
    for (const time of [Date.now() + 31 * MINUTE, expiresAt - 1]) {
      vi.setSystemTime(time);
      expect((await d.pc.get("/requests")).statusCode).toBe(200);
      expect((await d.pc.status()).json()).toEqual({ signedIn: true, expiresAt });
    }
    vi.setSystemTime(expiresAt);
    expect((await d.pc.get("/requests")).json()).toEqual({ error: "session_required" });
    expect((await d.pc.status()).json()).toEqual({ signedIn: false });
    expect(await d.pc.socket()).toBe(401);
    expect(d.store.run("a").status).toBe("waiting_for_login");
  });

  test("logout, reauthentication and restart invalidate the previous cookie and keep waiting jobs", async () => {
    const d = await waiting();
    const gone = await d.pc.logout();
    expect(gone.statusCode).toBe(200);
    expect(String(gone.headers["set-cookie"])).toContain("Max-Age=0");
    expect((await d.pc.get("/requests")).statusCode).toBe(401);
    expect(await d.pc.socket()).toBe(401);
    const second = await d.login();
    const third = await d.login(second.cookie);
    expect((await second.get("/requests")).statusCode).toBe(401);
    expect(third.cookie).not.toBe(second.cookie);
    await d.broker.close();
    d.f.restart();
    const next = desk(d.f);
    expect((await next.ask("GET", "/api/requests", undefined, { ...PROXY, cookie: third.cookie })).statusCode).toBe(401);
    const again = await next.login();
    expect((await again.get("/requests")).json().items).toMatchObject([{ runId: "a" }]);
  });

  test("writes require same-origin JSON, the dashboard header and no query", async () => {
    const d = await waiting();
    const open = "/api/requests/a/open";
    const body = { origin: "https://portal.fixture.test" };
    const { "x-toro-dashboard": _flag, ...bare } = d.pc.headers;
    expect((await d.ask("POST", open, body, bare)).json()).toEqual({ error: "csrf_refused" });
    expect((await d.ask("POST", open, body, { ...bare, "x-toro-dashboard": "0" })).statusCode).toBe(403);
    const { origin: _origin, ...unnamed } = d.pc.headers;
    expect((await d.ask("POST", open, body, unnamed)).json()).toEqual({ error: "origin_refused" });
    expect((await d.ask("POST", open + "?x=1", body, d.pc.headers)).statusCode).toBe(400);
    expect((await d.app.inject({
      method: "POST", url: "/accessi" + open, headers: { ...d.pc.headers, "content-type": "text/plain" }, payload: JSON.stringify(body),
    })).statusCode).toBe(415);
    for (const wrong of [{}, { origin: "x" }, { ...body, force: true }]) expect((await d.pc.post("/requests/a/open", wrong)).statusCode).toBe(400);
    expect(d.browsers[0].check).toHaveBeenCalledTimes(2);
  });

  test("another site cannot read its answers", async () => {
    const d = await waiting();
    for (const site of ["same-site", "cross-site"]) {
      const headers = { ...PROXY, cookie: d.pc.cookie, "sec-fetch-site": site };
      expect((await d.ask("GET", "/api/requests", undefined, headers)).statusCode).toBe(403);
      expect((await d.app.inject({ method: "GET", url: SESSION, headers })).statusCode).toBe(403);
    }
  });
});

describe("requests", () => {
  test("are listed with a masked account, and only the ones that were shown can be asked about", async () => {
    const d = await waiting();
    expect((await d.pc.get("/requests")).json()).toEqual({ items: [{
      runId: "a", provider: "test-site", origin: "https://portal.fixture.test", maskedAccount: "••••1902", job: "Sync a",
    }] });
    expect((await d.pc.get("/requests/a")).json()).toEqual({
      reference: "a", signIn: "waiting", automation: "waiting_for_login", browserLeftMs: expect.any(Number),
    });
    d.store.add("b");
    const other = await d.login();
    for (const { path, body } of [{ path: "/requests/b/open", body: { origin: "https://portal.fixture.test" } }, { path: "/requests/b/cancel", body: { confirmed: true } }]) {
      expect((await d.pc.post(path, body)).statusCode).toBe(404);
    }
    expect((await d.pc.get("/requests/b")).statusCode).toBe(404);
    // Another PC has not been shown "a" yet
    expect((await other.get("/requests/a")).statusCode).toBe(404);
  });

  test("looking never opens a browser, takes the page from the phone or extends its time", async () => {
    const d = await waiting();
    const phone = await d.viewOnPhone("a", DEVICE);
    const left = async () => (await d.pc.get("/requests/a")).json().browserLeftMs as number;
    const before = await left();
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(Date.now() + MINUTE);
      await d.pc.get("/requests");
      await d.pc.status();
    }
    expect(await left()).toBe(before - 5 * MINUTE);
    phone.send({ type: "key", key: "Tab" });
    await vi.waitFor(() => expect(d.browser.inputs).toHaveLength(1));
    expect(d.factory).toHaveBeenCalledTimes(1);
    expect(d.browser.views).toBe(1);
  });

  test("a sign-in finished on the phone leaves the list, with two separate results", async () => {
    const d = await waiting();
    await d.viewOnPhone("a", DEVICE);
    d.browser.state = "signed_in";
    await d.tick();
    expect((await d.pc.get("/requests")).json()).toEqual({ items: [] });
    expect((await d.pc.get("/requests/a")).json()).toMatchObject({ signIn: "successful", automation: "queued" });
    await d.f.work("a");
    d.store.set("a", "review");
    expect((await d.pc.get("/requests/a")).json()).toMatchObject({ signIn: "successful", automation: "review", browserLeftMs: null });
  });

  test("cancelling needs a confirmation and moves the run to review", async () => {
    const d = await waiting();
    const unsure = await d.pc.post("/requests/a/cancel");
    expect([unsure.statusCode, unsure.json()]).toEqual([409, { error: "confirmation_required" }]);
    expect(d.store.run("a").status).toBe("waiting_for_login");
    expect((await d.pc.post("/requests/a/cancel", { confirmed: true })).json()).toEqual({ cancelled: true });
    expect(d.store.run("a")).toMatchObject({ status: "review", result: "login_cancelled" });
    expect(d.browser.closed).toBe(true);
    expect((await d.pc.get("/requests/a")).json()).toMatchObject({ signIn: "cancelled", automation: "review" });
  });
});
