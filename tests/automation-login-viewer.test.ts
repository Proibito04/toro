import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import type { BrowserSession, ViewerInput } from "../src/automations/contracts.js";
import { Viewer } from "../src/automations/login/viewer.js";
import {
  API_KEY, cleanUp, DEVICE, fixture, HEADERS, JPEG, later, OTHER_DEVICE, PRIVATE_URL, PROXY, serve,
} from "./automation-login-fixture.js";

// Sockets need real timeouts. The broker's own interval would make the order depend on speed
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  await cleanUp();
  vi.useRealTimers();
});

interface Phone {
  socket: WebSocket;
  frames: Buffer[];
  closed: Promise<[number, string]>;
  send(event: unknown): void;
}

async function dial(app: FastifyInstance, headers: Record<string, string>, path = "/api/automations/viewer") {
  if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  later(() => socket.terminate());
  const frames: Buffer[] = [];
  socket.on("message", (data) => frames.push(data as Buffer));
  const closed = new Promise<[number, string]>((resolve) => {
    socket.on("close", (code, reason) => resolve([code, reason.toString()]));
  });
  const phone: Phone = { socket, frames, closed, send: (event) => socket.send(JSON.stringify(event)) };
  return new Promise<Phone | number>((resolve, reject) => {
    socket.on("open", () => resolve(phone));
    socket.on("unexpected-response", (req, res) => {
      resolve(res.statusCode!);
      req.destroy();
    });
    socket.on("error", reject);
  });
}

const viewerHeaders = (grant: string, runId = "a", deviceId = DEVICE) =>
  ({ ...HEADERS, "x-toro-device": deviceId, "x-toro-grant": grant, "x-toro-run": runId });

/** A run waiting for its sign-in, with the phone connected. */
async function signingIn() {
  const f = fixture();
  const api = serve(f);
  f.store.add("a");
  await f.work("a");
  await f.tick();
  const connect = async () => {
    const { grant } = (await api.grant("a")).json() as { grant: string };
    const phone = await dial(api.app, viewerHeaders(grant)) as Phone;
    await vi.waitFor(() => expect(phone.frames.length).toBeGreaterThan(0));
    return phone;
  };
  return { ...f, api, connect, browser: f.browsers[0], phone: await connect(), tick: f.tick };
}

describe("access", () => {
  const refused: Array<[string, number, Record<string, string | undefined>]> = [
    ["no key", 401, { authorization: undefined }],
    ["a wrong key", 401, { authorization: "Bearer wrong" }],
    ["a key without Bearer", 401, { authorization: API_KEY }],
    ["the key in another header", 401, { authorization: undefined, "x-api-key": API_KEY }],
    ["plain HTTP", 403, { "x-forwarded-proto": undefined }],
    ["HTTP at the proxy", 403, { "x-forwarded-proto": "http" }],
    ["another host", 403, { host: "public.fixture.test" }],
    ["a claimed private host", 403, { host: "public.fixture.test", "x-forwarded-host": "toro.fixture.test" }],
    ["a public host at the proxy", 403, { "x-forwarded-host": "public.fixture.test" }],
    ["a public client", 403, { "x-forwarded-for": "203.0.113.9" }],
    ["a public client behind a claimed private one", 403, { "x-forwarded-for": "100.101.102.103, 203.0.113.9" }],
    ["a proxy that hides the client", 403, { "x-forwarded-for": undefined }],
    ["Tailscale Funnel", 403, { "tailscale-funnel-request": "?1" }],
    ["a Cloudflare tunnel", 403, { "cf-connecting-ip": "100.101.102.103" }],
    ["another origin", 403, { origin: "https://evil.fixture.test" }],
    ["an opaque origin", 403, { origin: "null" }],
  ];

  test.each(refused)("%s is refused on every route and on the socket", async (_name, status, change) => {
    const f = fixture();
    const api = serve(f);
    f.store.add("a");
    await f.work("a");
    const { grant } = (await api.grant("a")).json() as { grant: string };
    const apply = (base: Record<string, string>) =>
      Object.fromEntries(Object.entries({ ...base, ...change }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    expect((await api.call("GET", "", undefined, apply(HEADERS))).statusCode).toBe(status);
    expect((await api.call("POST", "/a/grant", { deviceId: DEVICE }, apply(HEADERS))).statusCode).toBe(status);
    expect((await api.call("POST", "/a/cancel", {}, apply(HEADERS))).statusCode).toBe(status);
    expect(await dial(api.app, apply(viewerHeaders(grant)))).toBe(status);
    expect(f.store.run("a").status).toBe("waiting_for_login");
    // A refused socket does not use the grant up
    expect(typeof await dial(api.app, viewerHeaders(grant))).toBe("object");
  });

  test("queries are refused, with or without a key in them", async () => {
    const f = fixture();
    const { app, call } = serve(f);
    expect((await call("GET", "?limit=1")).statusCode).toBe(400);
    expect((await call("GET", `?api_key=${API_KEY}`, undefined, PROXY)).statusCode).toBe(401);
    expect(await dial(app, viewerHeaders("x"), "/api/automations/viewer?grant=x")).toBe(400);
  });

  test("the list is private to the app, not to every web page", async () => {
    const f = fixture();
    const { call } = serve(f);
    f.store.add("a");
    await f.work("a");
    const response = await call("GET", "");
    expect(response.json()).toEqual({ items: f.broker.list() });
    expect(response.json().items).toHaveLength(1);
    expect(response.headers).not.toHaveProperty("access-control-allow-origin");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect((await call("GET", "", undefined, { ...HEADERS, origin: PRIVATE_URL })).statusCode).toBe(200);
  });

  test("bodies are exact JSON", async () => {
    const f = fixture();
    const { app, call } = serve(f);
    f.store.add("a");
    await f.work("a");
    for (const body of [{}, { deviceId: "phone" }, { deviceId: DEVICE, runId: "b" }]) {
      expect((await call("POST", "/a/grant", body)).statusCode).toBe(400);
    }
    expect((await call("POST", "/a/cancel", { force: true })).statusCode).toBe(400);
    const text = await app.inject({
      method: "POST", url: "/api/automations/logins/a/cancel", headers: { ...HEADERS, "content-type": "text/plain" }, payload: "{}",
    });
    expect(text.statusCode).toBe(415);
    const large = await call("POST", "/a/grant", { deviceId: "x".repeat(2_000) });
    expect([large.statusCode, large.json()]).toEqual([413, { error: "invalid_request" }]);
    expect(f.store.run("a").status).toBe("waiting_for_login");
  });

  test.each([["", PRIVATE_URL], [API_KEY, ""], [API_KEY, "http://toro.fixture.test"]])(
    "without a key and a private HTTPS address nobody gets in (%s, %s)", async (key, url) => {
      const { app, call } = serve(fixture(), Fastify(), key, url);
      expect((await call("GET", "")).statusCode).toBe(503);
      expect(await dial(app, viewerHeaders("x"))).toBe(503);
    });

  test("TLS may end in Toro itself", async () => {
    // A shared key instead of a certificate keeps key files out of the tests
    const psk = Buffer.from("fixture");
    const tls = { ciphers: "PSK", maxVersion: "TLSv1.2" as const };
    const f = fixture();
    const { app } = serve(f, Fastify({ https: { ...tls, pskCallback: () => psk } }) as unknown as FastifyInstance);
    await app.listen({ host: "127.0.0.1", port: 0 });
    f.store.add("a");
    await f.work("a");
    const { port } = app.server.address() as AddressInfo;
    const connect = (host: string) => new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`wss://127.0.0.1:${port}/api/automations/viewer`, {
        ...tls,
        headers: { host, authorization: `Bearer ${API_KEY}` },
        pskCallback: () => ({ psk, identity: "phone" }),
        checkServerIdentity: () => undefined,
      } as unknown as ConstructorParameters<typeof WebSocket>[1]);
      socket.on("unexpected-response", (req, res) => {
        resolve(res.statusCode!);
        req.destroy();
      });
      socket.on("error", reject);
    });
    // 410 = past every access check, without a grant
    expect(await connect("toro.fixture.test")).toBe(410);
    expect(await connect("public.fixture.test")).toBe(403);
  });

  test("other requests that offer an upgrade still get their answer", async () => {
    const { app } = serve(fixture());
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const status = await new Promise((resolve, reject) => {
      http.get({ port, path: "/health", headers: { connection: "Upgrade", upgrade: "h2c" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    expect(status).toBe(200);
  });
});

describe("grants", () => {
  test("a grant works once, soon, and only for its phone and run", async () => {
    const f = fixture();
    const { app, grant } = serve(f);
    f.store.add("a");
    await f.work("a");
    const next = async () => ((await grant("a")).json() as { grant: string }).grant;

    const used = await next();
    expect(await dial(app, viewerHeaders(used, "a", OTHER_DEVICE))).toBe(410);
    expect(await dial(app, viewerHeaders(used, "b"))).toBe(410);
    expect(await dial(app, viewerHeaders(`${used}x`))).toBe(410);
    expect(typeof await dial(app, viewerHeaders(used))).toBe("object");
    expect(await dial(app, viewerHeaders(used))).toBe(410);

    const [older, newer] = [await next(), await next()];
    expect(await dial(app, viewerHeaders(older))).toBe(410);
    vi.setSystemTime(Date.now() + 61_000);
    expect(await dial(app, viewerHeaders(newer))).toBe(410);
    expect(f.factory).toHaveBeenCalledTimes(1);
  });

  test("a grant does not survive its browser", async () => {
    const f = fixture();
    const { app, grant } = serve(f);
    f.store.add("a");
    await f.work("a");
    const { grant: token } = (await grant("a")).json() as { grant: string };
    await f.broker.close();
    f.restart();
    const next = serve(f);
    expect(await dial(next.app, viewerHeaders(token))).toBe(410);
    expect(await dial(app, viewerHeaders(token))).toBe(410);
  });

  test("a second connection takes over from the first", async () => {
    const { connect, phone, browser } = await signingIn();
    const again = await connect();
    expect(await phone.closed).toEqual([4000, "superseded"]);
    again.send({ type: "key", key: "Enter" });
    await vi.waitFor(() => expect(browser.inputs).toHaveLength(1));
    expect(browser.views).toBe(2);
  });

  test("the phone can come back after losing the connection", async () => {
    const { connect, phone, browser, tick, log } = await signingIn();
    phone.socket.terminate();
    await vi.waitFor(() => expect(log).toContain("view stopped"));
    await tick();
    expect(browser.closed).toBe(false);
    const again = await connect();
    again.send({ type: "tap", x: 0, y: 1 });
    await vi.waitFor(() => expect(browser.inputs).toEqual([{ type: "tap", x: 0, y: 1 }]));
  });
});

describe("the view", () => {
  test("carries the page out and valid input in", async () => {
    const { phone, browser } = await signingIn();
    expect(phone.frames[0]).toEqual(JPEG);
    const events: ViewerInput[] = [
      { type: "tap", x: 0.25, y: 1 }, { type: "scroll", dy: -800 }, { type: "text", text: "pàss wörd😀" },
      { type: "text", text: "\"".repeat(64) }, { type: "key", key: "Enter" },
    ];
    for (const event of events) phone.send(event);
    await vi.waitFor(() => expect(browser.inputs).toEqual(events));
  });

  test.each([
    ["a tap outside", { type: "tap", x: 1.01, y: 0 }], ["a missing coordinate", { type: "tap", x: 0.5 }],
    ["a long scroll", { type: "scroll", dy: 801 }], ["a fractional scroll", { type: "scroll", dy: 0.5 }],
    ["long text", { type: "text", text: "x".repeat(65) }], ["empty text", { type: "text", text: "" }],
    ["a key inside text", { type: "text", text: "a\n" }], ["another key", { type: "key", key: "F12" }],
    ["an extra field", { type: "key", key: "Tab", ctrl: true }], ["another type", { type: "navigate", url: "https://x.test" }],
    ["no object", null],
  ])("%s closes it and never reaches the page", async (_name, event) => {
    const { phone, browser } = await signingIn();
    phone.send(event);
    phone.send({ type: "key", key: "Enter" });
    expect(await phone.closed).toEqual([1008, "invalid_input"]);
    expect(browser.inputs).toEqual([]);
  });

  test("binary, malformed and oversized messages close it", async () => {
    const { connect, phone, browser } = await signingIn();
    phone.socket.send(Buffer.from(JSON.stringify({ type: "key", key: "Enter" })), { binary: true });
    expect((await phone.closed)[0]).toBe(1008);
    const second = await connect();
    second.socket.send("{");
    expect((await second.closed)[0]).toBe(1008);
    const third = await connect();
    third.socket.send(" ".repeat(1025));
    expect((await third.closed)[0]).toBe(1009);
    expect(browser.inputs).toEqual([]);
  });

  test("input the page cannot keep up with closes it", async () => {
    const { phone, browser } = await signingIn();
    let release: () => void = () => undefined;
    browser.input.mockImplementation(() => new Promise((resolve) => {
      release = resolve;
    }));
    for (let i = 0; i < 40; i++) phone.send({ type: "key", key: "Tab" });
    expect(await phone.closed).toEqual([1008, "too_much_input"]);
    release();
    expect(browser.input).toHaveBeenCalledTimes(1);
  });

  test("a slow phone gets the newest frame, not all of them", async () => {
    const sent: Buffer[] = [];
    const written: Array<() => void> = [];
    const socket = {
      readyState: WebSocket.OPEN, on: () => undefined, close: () => undefined,
      send: (jpeg: Buffer, _options: object, done: () => void) => {
        sent.push(jpeg);
        written.push(done);
      },
    };
    let show: (jpeg: Buffer) => void = () => undefined;
    const session = { view: async (send: typeof show) => {
      show = send;
      return async () => undefined;
    } };
    const viewer = new Viewer(socket as unknown as WebSocket, session as unknown as BrowserSession, () => true, () => undefined);
    await Promise.resolve();
    const frame = (n: number) => Buffer.from([0xff, 0xd8, n]);
    for (let n = 1; n <= 5; n++) show(frame(n));
    show(Buffer.from("<html>"));
    show(Buffer.concat([JPEG, Buffer.alloc(2 * 1024 * 1024)]));
    expect(sent).toEqual([frame(1)]);
    written[0]();
    expect(sent).toEqual([frame(1), frame(5)]);
    await viewer.halt();
    written[1]();
    show(frame(6));
    expect(sent).toHaveLength(2);
  });
});

describe("handing the page back", () => {
  test("the owner's input ends and the view stops before the run is queued", async () => {
    const { phone, browser, store, tick, log, broker, site } = await signingIn();
    let finishInput: () => void = () => undefined;
    browser.input.mockImplementationOnce(() => new Promise((resolve) => {
      finishInput = resolve;
    }));
    phone.send({ type: "key", key: "Enter" });
    phone.send({ type: "tap", x: 0.5, y: 0.5 });
    await vi.waitFor(() => expect(browser.input).toHaveBeenCalledTimes(1));

    browser.state = "signed_in";
    const queued = tick();
    await vi.waitFor(() => expect(log).toContain("view stopped"));
    phone.send({ type: "tap", x: 0.1, y: 0.1 });
    // The first input has not finished: the page is still the owner's
    expect(store.run("a").status).toBe("waiting_for_login");
    finishInput();
    await queued;
    expect(await phone.closed).toEqual([1000, "login_complete"]);
    expect(store.resolved).toEqual(["a:queued:login_verified"]);

    const signal = new AbortController().signal;
    await broker.open(
      (() => {
        store.set("a", "running");
        return { ...executionOf(store), signal };
      })(),
      site("a"),
      (session) => session.download!(signal),
    );
    expect(log).toEqual(["view stopped", "download", "browser closed"]);
    expect(browser.input).toHaveBeenCalledTimes(1);
  });

  test("a page that only looked signed in gives the view back to the owner", async () => {
    const { connect, phone, browser, store, tick } = await signingIn();
    browser.check.mockResolvedValueOnce("signed_in");
    await tick();
    expect(await phone.closed).toEqual([4005, "login_required"]);
    expect(store.resolved).toEqual([]);
    await connect();
  });

  test("the wrong account ends the view, and the owner can return to sign out", async () => {
    const { connect, phone, browser, store, tick } = await signingIn();
    browser.state = "mismatch";
    await tick();
    expect(await phone.closed).toEqual([4003, "account_mismatch"]);
    const again = await connect();
    await tick();
    again.send({ type: "tap", x: 0.5, y: 0.5 });
    await vi.waitFor(() => expect(browser.inputs).toHaveLength(1));
    expect(store.resolved).toEqual([]);
    expect(browser.downloads).toBe(0);
  });

  test("a tap after the run was cancelled or the time ran out does nothing", async () => {
    const { phone, browser, store, tick } = await signingIn();
    store.set("a", "cancelled");
    phone.send({ type: "tap", x: 0.5, y: 0.5 });
    await tick(0);
    expect(await phone.closed).toEqual([4001, "not_waiting"]);
    expect(browser.inputs).toEqual([]);

    const late = await signingIn();
    vi.setSystemTime(Date.now() + 31 * 60_000);
    late.phone.send({ type: "tap", x: 0.5, y: 0.5 });
    await late.tick(0);
    expect((await late.phone.closed)[0]).toBe(4002);
    expect(late.browser.inputs).toEqual([]);
  });

  test("cancelling closes the view before it answers", async () => {
    const { api, phone, browser } = await signingIn();
    expect((await api.cancel("a")).json()).toEqual({ cancelled: true });
    expect(browser.closed).toBe(true);
    expect(await phone.closed).toEqual([4001, "not_waiting"]);
  });

  test("a phone that vanished without closing is dropped", async () => {
    const { phone, tick, log, browser } = await signingIn();
    phone.socket.pause();
    await tick(10_000);
    await tick(10_000);
    await vi.waitFor(() => expect(log).toContain("view stopped"));
    expect(browser.closed).toBe(false);
  });

  test("the server stops with a phone connected", async () => {
    const { api, phone, browser } = await signingIn();
    await api.app.close();
    expect(await phone.closed).toEqual([1001, "server_stopping"]);
    expect(browser.closed).toBe(true);
  });
});

function executionOf(store: { run(id: string): unknown; get(id: string): unknown }) {
  return {
    run: store.run("a"), config: store.get("auto-a"), token: "token", guard: () => undefined, checkpoint: () => undefined,
  } as unknown as Parameters<ReturnType<typeof fixture>["broker"]["open"]>[0];
}
