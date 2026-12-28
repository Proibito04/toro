import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { desk, waiting, type Opened, type Peer } from "./automation-desktop-fixture.js";
import { cleanUp, DEVICE, JPEG, OTHER_DEVICE } from "./automation-login-fixture.js";

// Sockets need real timeouts. The broker's own interval would make the order depend on speed
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(async () => {
  await cleanUp();
  vi.useRealTimers();
});

const MINUTE = 60_000;
const PORTAL = "https://portal.fixture.test";
const TAB = { type: "key", key: "Tab" };
/** The portal moves to another address. The real adapter never does; the broker must not rely on it. */
const move = (browser: object, origin: string) => Object.assign(browser, { origin });

describe("the first message", () => {
  test("a grant shows the page once, to one of two sockets that race for it", async () => {
    const { pc, browser } = await waiting();
    const opened = await pc.open("a");
    expect(opened).toEqual({ grant: expect.stringMatching(/^[\w-]{43}$/), opening: expect.any(String), origin: PORTAL, expiresAt: expect.any(String) });
    expect(Date.parse(opened.expiresAt) - Date.now()).toBe(MINUTE);
    const peers = [await pc.socket(), await pc.socket(), await pc.socket()] as Peer[];
    for (const peer of peers) peer.send({ runId: "a", opening: opened.opening, grant: opened.grant });
    await vi.waitFor(() => expect(peers.filter((peer) => peer.frames.length > 0)).toHaveLength(1));
    const losers = peers.filter((peer) => peer.frames.length === 0);
    for (const loser of losers) expect(await loser.closed).toEqual([1008, "grant_refused"]);
    expect(browser.views).toBe(1);
    expect(await (await pc.redeem("a", opened)).closed).toEqual([1008, "grant_refused"]);
  });

  test("a wrong, foreign, expired or misplaced grant shows nothing", async () => {
    const d = await waiting();
    const other = await d.login();
    const opened = await d.pc.open("a");
    const refused = async (peer: Peer) => {
      expect(await peer.closed).toEqual([1008, "grant_refused"]);
      expect(peer.frames).toEqual([]);
    };
    await refused(await d.pc.redeem("a", { ...opened, grant: `${opened.grant.slice(0, -1)}_` }));
    await refused(await d.pc.redeem("b", opened));
    await refused(await d.pc.redeem("a", { ...opened, opening: "another" }));
    await refused(await other.redeem("a", opened));
    expect(await d.dialPhone("a", opened.grant, DEVICE)).toBe(410);
    for (const raw of ["{", "[]", JSON.stringify({ grant: opened.grant }), JSON.stringify(TAB)]) {
      const peer = await d.pc.socket() as Peer;
      peer.socket.send(raw);
      await refused(peer);
    }
    const binary = await d.pc.socket() as Peer;
    binary.socket.send(Buffer.from(JSON.stringify({ runId: "a", opening: opened.opening, grant: opened.grant })), { binary: true });
    await refused(binary);
    vi.setSystemTime(Date.now() + MINUTE);
    await refused(await d.pc.redeem("a", opened));
    expect(d.browser.views).toBe(0);
    // The phone's grant is no use here either
    const { grant } = (await d.phone.grant("a")).json() as { grant: string };
    await refused(await d.pc.redeem("a", { ...opened, grant }));
    expect(typeof await d.dialPhone("a", grant, DEVICE)).toBe("object");
  });

  test("a socket that says nothing is closed after five seconds without a picture", async () => {
    const { pc, browser } = await waiting();
    await pc.open("a");
    const peer = await pc.socket() as Peer;
    const started = performance.now();
    expect(await peer.closed).toEqual([1008, "grant_missing"]);
    expect(performance.now() - started).toBeGreaterThan(4_500);
    expect(performance.now() - started).toBeLessThan(6_500);
    expect([peer.frames.length, browser.views]).toEqual([0, 0]);
  });

  test("a silent socket ends with its session, and a grant does not outlive it", async () => {
    const d = await waiting();
    const opened = await d.pc.open("a");
    const silent = await d.pc.socket() as Peer;
    await d.pc.logout();
    expect((await silent.closed)[0]).toBe(1006);
    const next = await d.login();
    expect(await (await next.redeem("a", opened)).closed).toEqual([1008, "grant_refused"]);
  });

  test("nothing is granted to a PC disconnected while the page was opening", async () => {
    const d = await waiting();
    let answer: (state: "login") => void = () => undefined;
    d.browser.check.mockImplementationOnce(() => new Promise((resolve) => {
      answer = resolve;
    }));
    const opening = d.pc.post("/requests/a/open", { origin: PORTAL });
    const checks = d.browser.check.mock.calls.length;
    await vi.waitFor(() => expect(d.browser.check.mock.calls.length).toBeGreaterThan(checks));
    await d.pc.logout();
    answer("login");
    expect((await opening).json()).toEqual({ error: "access_ended" });
    expect(d.browser.closed).toBe(false);
  });
});

describe("one device at a time", () => {
  test("phone, PC and phone again: each opening takes the page, late input of the previous one is dropped", async () => {
    const d = await waiting();
    const phone = await d.viewOnPhone("a", DEVICE);
    let finish: () => void = () => undefined;
    d.browser.input.mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    phone.send(TAB);
    phone.send({ type: "text", text: "late" });
    await vi.waitFor(() => expect(d.browser.input).toHaveBeenCalledTimes(1));
    const opening = d.pc.view("a");
    await vi.waitFor(() => expect(d.log).toContain("view stopped"));
    finish();
    const pc = await opening;
    expect(await phone.closed).toEqual([4000, "superseded"]);
    pc.send({ type: "text", text: "pc" });
    await vi.waitFor(() => expect(d.browser.inputs).toEqual([{ type: "text", text: "pc" }]));

    // The phone was told, so this is its owner's tap
    const again = await d.viewOnPhone("a", DEVICE);
    expect(await pc.closed).toEqual([4000, "superseded"]);
    again.send(TAB);
    await vi.waitFor(() => expect(d.browser.inputs).toHaveLength(2));
    // The old tab cannot come back by itself
    const back = await d.pc.post("/requests/a/open", { origin: PORTAL, opening: pc.opening });
    expect([back.statusCode, back.json()]).toEqual([409, { error: "opened_elsewhere" }]);
    again.send(TAB);
    await vi.waitFor(() => expect(d.browser.inputs).toHaveLength(3));
    expect(d.factory).toHaveBeenCalledTimes(1);
  });

  test("of two tabs the last click wins, and the other cannot reconnect", async () => {
    const { pc, browser } = await waiting();
    const first = await pc.view("a");
    const second = await pc.view("a");
    expect(second.opening).not.toBe(first.opening);
    expect(await first.closed).toEqual([4000, "superseded"]);
    expect((await pc.post("/requests/a/open", { origin: PORTAL, opening: first.opening })).statusCode).toBe(409);
    second.send(TAB);
    await vi.waitFor(() => expect(browser.inputs).toHaveLength(1));

    // Both click before either connects: only the later grant is good
    const [older, newer] = await Promise.all([pc.open("a"), pc.open("a")]);
    expect(await (await pc.redeem("a", older)).closed).toEqual([1008, "grant_refused"]);
    const live = await pc.redeem("a", newer);
    await vi.waitFor(() => expect(live.frames).toHaveLength(1));
  });

  test("the tab that lost its connection returns with a new grant, but not after closing its window", async () => {
    const { pc, browser, tick } = await waiting();
    const first = await pc.view("a");
    first.socket.terminate();
    await tick();
    const again = await pc.view("a", PORTAL, first.opening);
    expect(again.opening).toBe(first.opening);
    again.send(TAB);
    await vi.waitFor(() => expect(browser.inputs).toHaveLength(1));

    again.socket.close(1000);
    await again.closed;
    await tick();
    const refused = await pc.post("/requests/a/open", { origin: PORTAL, opening: first.opening });
    expect([refused.statusCode, refused.json()]).toEqual([409, { error: "reopen_required" }]);
    expect(browser.closed).toBe(false);
    await pc.view("a");
  });

  test("another PC cannot use a tab's name to take its page", async () => {
    const d = await waiting();
    const first = await d.pc.view("a");
    const other = await d.login();
    await other.get("/requests");
    expect((await other.post("/requests/a/open", { origin: PORTAL, opening: first.opening })).json()).toEqual({ error: "opened_elsewhere" });
    first.send(TAB);
    await vi.waitFor(() => expect(d.browser.inputs).toHaveLength(1));
  });

  test("a phone that returns by itself does not take the page from the PC; its owner's next tap does", async () => {
    const d = await waiting();
    // In the background the app closes its socket, and later asks again without a tap
    const phone = await d.viewOnPhone("a", DEVICE);
    phone.socket.close(1000);
    await phone.closed;
    const pc = await d.pc.view("a");
    const returned = await d.phone.grant("a");
    expect([returned.statusCode, returned.json()]).toEqual([409, { error: "browser_busy" }]);
    pc.send(TAB);
    await vi.waitFor(() => expect(d.browser.inputs).toHaveLength(1));
    await d.viewOnPhone("a", DEVICE);
    expect(await pc.closed).toEqual([4000, "superseded"]);
  });

  test("the same for a lost phone and for one that had not connected yet, but not for a phone that never had the page", async () => {
    const d = await waiting();
    (await d.viewOnPhone("a", DEVICE)).socket.terminate();
    await d.phone.grant("a", OTHER_DEVICE);
    await d.pc.view("a");
    expect((await d.phone.grant("a", DEVICE)).statusCode).toBe(409);
    expect((await d.phone.grant("a", OTHER_DEVICE)).statusCode).toBe(409);
    expect((await d.phone.grant("a", "11111111-1111-4111-8111-111111111111")).statusCode).toBe(200);
  });

  test("once the PC has closed its window the phone returns at once", async () => {
    const d = await waiting();
    (await d.viewOnPhone("a", DEVICE)).socket.terminate();
    const pc = await d.pc.view("a");
    pc.socket.close(1000);
    await pc.closed;
    await d.tick();
    await d.viewOnPhone("a", DEVICE);
  });

  test("a PC may change its mind between two requests, but does not end someone's open page", async () => {
    const d = await waiting();
    d.store.add("b");
    d.store.set("b", "waiting_for_login");
    d.database.sqlite.exec("INSERT INTO automation_logins VALUES ('b', 'waiting', 'https://portal.fixture.test', '2', '2')");
    await d.pc.get("/requests");
    await d.pc.open("a");
    expect(await d.pc.open("b")).toHaveProperty("grant");
    expect(d.browsers[0].closed).toBe(true);
    await d.pc.view("b");
    expect((await d.pc.post("/requests/a/open", { origin: PORTAL })).json()).toEqual({ error: "browser_busy" });
  });
});

describe("the live page", () => {
  test("input before the first picture is dropped, not kept", async () => {
    const { pc, browser } = await waiting();
    let show: (jpeg: Buffer) => void = () => undefined;
    vi.spyOn(browser, "view").mockImplementation(async (send) => {
      show = send;
      return async () => undefined;
    });
    const peer = await pc.redeem("a", await pc.open("a"));
    await vi.waitFor(() => expect(browser.view).toHaveBeenCalled());
    peer.send({ type: "text", text: "blind" });
    // A round trip, so the server has read it
    peer.socket.ping();
    await new Promise((resolve) => peer.socket.once("pong", resolve));
    show(JPEG);
    await vi.waitFor(() => expect(peer.frames).toHaveLength(1));
    peer.send({ type: "text", text: "seen" });
    await vi.waitFor(() => expect(browser.inputs).toEqual([{ type: "text", text: "seen" }]));
  });

  test("accepts exactly what the phone may send", async () => {
    const { pc, browser } = await waiting();
    for (const wrong of [{ type: "navigate", url: "https://x.test" }, { type: "key", key: "F12" }, { type: "tap", x: 2, y: 0 }, { type: "move", x: 0.1, y: -1 }, { type: "scroll", dy: 801 }]) {
      const peer = await pc.view("a");
      peer.send(wrong);
      peer.send(TAB);
      expect(await peer.closed).toEqual([1008, "invalid_input"]);
    }
    expect(browser.inputs).toEqual([]);
  });

  test("coalesces a burst of pointer movements without crossing a click", async () => {
    const { pc, browser } = await waiting();
    const peer = await pc.view("a");
    let release!: () => void;
    browser.input.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    peer.send(TAB);
    await vi.waitFor(() => expect(browser.input).toHaveBeenCalledOnce());
    const click = { type: "tap", x: 0.33, y: 0.9 };
    for (let i = 0; i <= 100; i++) {
      peer.send({ type: "move", x: i / 100, y: 0.9 });
      if (i === 33) peer.send(click);
    }
    peer.socket.ping();
    await new Promise((resolve) => peer.socket.once("pong", resolve));
    release();
    await vi.waitFor(() => expect(browser.inputs).toEqual([
      { ...click, type: "move" }, click, { type: "move", x: 1, y: 0.9 },
    ]));
  });

  test("ends at dashboard expiry even when the portal login just started", async () => {
    const d = desk();
    const pc = await d.login();
    const { expiresAt } = (await pc.status()).json();
    vi.setSystemTime(expiresAt - 6 * MINUTE);
    d.store.add("a");
    await d.f.work("a");
    await d.tick();
    expect((await pc.get("/requests")).json().items).toHaveLength(1);
    const peer = await pc.view("a");
    vi.setSystemTime(expiresAt);
    // Nothing leaves once the time is over, even before the upkeep looks
    const seen = peer.frames.length;
    peer.send({ type: "text", text: "too late" });
    d.browsers.at(-1)!.show!(Buffer.concat([JPEG, JPEG]));
    expect(await peer.closed).toEqual([4007, "access_ended"]);
    expect(peer.frames).toHaveLength(seen);
    await d.tick(0);
    expect(d.browsers.at(-1)!.inputs).toEqual([]);
    expect(d.store.run("a").status).toBe("waiting_for_login");
    await d.viewOnPhone("a", DEVICE);
  });

  test("ends with a disconnection, but the page stays open on the server", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    await d.pc.logout();
    expect(await peer.closed).toEqual([4007, "access_ended"]);
    expect(d.browser.closed).toBe(false);
    expect(d.broker.list()).toHaveLength(1);
    await d.viewOnPhone("a", DEVICE);
  });

  test("switching desktop access off closes it on the next look, and the phone goes on", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    d.state.on = false;
    await d.tick(0);
    expect(await peer.closed).toEqual([4007, "access_ended"]);
    expect(d.browser.closed).toBe(false);
    await d.viewOnPhone("a", DEVICE);
    d.browser.state = "signed_in";
    await d.tick();
    expect(d.store.resolved).toEqual(["a:queued:login_verified"]);
  });

  test("the switch can also be thrown at once, for everybody", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    d.access.revokeAll();
    expect(await peer.closed).toEqual([4007, "access_ended"]);
    // Revoking desktop grants leaves the shared dashboard session intact.
    expect((await d.pc.get("/requests/a")).statusCode).toBe(404);
    expect((await d.pc.get("/requests")).statusCode).toBe(200);
  });

  test("a server shutdown ends dashboard access and terminates unclaimed sockets", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    const silent = await d.pc.socket() as Peer;
    await d.app.close();
    expect(await peer.closed).toEqual([4007, "access_ended"]);
    expect((await silent.closed)[0]).toBe(1006);
  });
});

describe("a finished sign-in", () => {
  test("ends the view before the run continues, once, in the same browser", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    d.browser.state = "signed_in";
    await d.tick();
    expect(await peer.closed).toEqual([1000, "login_complete"]);
    expect(d.log).toEqual(["view stopped"]);
    expect(d.store.resolved).toEqual(["a:queued:login_verified"]);
    expect((await d.pc.get("/requests/a")).json()).toMatchObject({ signIn: "successful", automation: "queued" });
    // Late clicks of the owner change nothing
    expect((await d.pc.post("/requests/a/open", { origin: PORTAL })).json()).toEqual({ resumed: true });
    expect((await d.pc.post("/requests/a/open", { origin: PORTAL, opening: peer.opening })).statusCode).toBe(409);
    await d.f.work("a");
    expect([d.factory.mock.calls.length, d.browser.downloads]).toEqual([1, 1]);
  });

  test("does not need the PC any more", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    peer.socket.terminate();
    d.browser.state = "signed_in";
    await d.tick();
    await d.f.work("a");
    expect(d.browser.downloads).toBe(1);
  });

  test("a closed window, a lost connection or the wrong account prove nothing", async () => {
    const d = await waiting();
    (await d.pc.view("a")).socket.close(1000);
    await d.tick();
    (await d.pc.view("a")).socket.terminate();
    await d.tick();
    const peer = await d.pc.view("a");
    d.browser.state = "mismatch";
    await d.tick();
    expect(await peer.closed).toEqual([4003, "account_mismatch"]);
    expect((await d.pc.get("/requests/a")).json()).toMatchObject({ signIn: "waiting", automation: "waiting_for_login" });
    expect(d.store.resolved).toEqual([]);
    expect(d.browser.downloads).toBe(0);
    await d.pc.view("a");
  });

  test("a page that only looked signed in goes back to the same tab", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    d.browser.check.mockResolvedValueOnce("signed_in");
    await d.tick();
    expect(await peer.closed).toEqual([4005, "login_required"]);
    await d.pc.view("a", PORTAL, peer.opening);
  });
});

describe("the portal's address", () => {
  const MOVED = "https://moved.fixture.test";

  test("one that differs from what the owner reviewed opens nothing and disturbs nobody", async () => {
    const d = await waiting();
    const phone = await d.viewOnPhone("a", DEVICE);
    const refused = await d.pc.post("/requests/a/open", { origin: "https://old.fixture.test" });
    expect([refused.statusCode, refused.json()]).toEqual([409, { error: "origin_changed", origin: PORTAL }]);
    phone.send(TAB);
    await vi.waitFor(() => expect(d.browser.inputs).toHaveLength(1));
  });

  test("an unapproved drift ends the live view and closes the browser before the next picture or input", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    const seen = peer.frames.length;
    move(d.browser, MOVED);
    peer.send({ type: "text", text: "secret" });
    d.browser.show!(Buffer.concat([JPEG, JPEG]));
    expect(await peer.closed).toEqual([4004, "browser_unavailable"]);
    expect(peer.frames).toHaveLength(seen);
    expect(d.browser.inputs).toEqual([]);
    await vi.waitFor(() => expect(d.browser.closed).toBe(true));
    expect((await d.pc.get("/requests")).json().items).toMatchObject([{ origin: PORTAL }]);
    expect(d.store.resolved).toEqual([]);
  });

  test("an approved origin change blocks the run until the owner reviews the new address", async () => {
    const d = await waiting();
    await d.broker.close();
    d.f.restart(MOVED);
    d.factory.mockImplementationOnce(async () => {
      const browser = new (d.browser.constructor as new (state: "signed_in" | "login" | "mismatch", log: string[], origin: string) => typeof d.browser)("signed_in", d.log, MOVED);
      d.browsers.push(browser);
      return browser;
    });
    const next = desk(d.f);
    const pc = await next.login();
    await pc.get("/requests");
    // The PC passes the stale address it remembered before the approved origin moved
    expect((await pc.post("/requests/a/open", { origin: PORTAL })).json()).toEqual({ error: "origin_changed", origin: MOVED });
    // Even though the reopened browser is signed in, it waits until the owner reviews MOVED
    await next.tick();
    await next.tick();
    expect(d.store.resolved).toEqual([]);
    expect((await pc.post("/requests/a/open", { origin: MOVED })).json()).toEqual({ resumed: true });
  });

  test("a change between the grant and the socket makes the grant worthless", async () => {
    const d = await waiting();
    const opened: Opened = await d.pc.open("a");
    move(d.browser, MOVED);
    expect(await (await d.pc.redeem("a", opened)).closed).toEqual([1008, "grant_refused"]);
    expect(d.browser.views).toBe(0);
    await vi.waitFor(() => expect(d.browser.closed).toBe(true));
  });

  test("the phone reviews a newly approved address before resuming", async () => {
    const d = await waiting();
    await d.broker.close();
    d.f.restart(MOVED);
    d.factory.mockImplementationOnce(async () => {
      const browser = new (d.browser.constructor as new (state: "signed_in" | "login" | "mismatch", log: string[], origin: string) => typeof d.browser)("signed_in", d.log, MOVED);
      d.browsers.push(browser);
      return browser;
    });
    const next = desk(d.f);
    const pc = await next.login();
    await pc.get("/requests");
    // Marks the reopened browser as unreviewed when checked against the stale origin
    expect((await pc.post("/requests/a/open", { origin: PORTAL })).json()).toEqual({ error: "origin_changed", origin: MOVED });
    // The app drops a grant whose address is not the one on its screen and shows the new one
    expect((await next.phone.grant("a")).json()).toMatchObject({ grant: expect.any(String), origin: MOVED });
    await next.tick();
    expect(d.store.resolved).toEqual([]);
    await next.viewOnPhone("a", DEVICE);
    await next.tick();
    expect(d.store.resolved).toEqual(["a:queued:login_verified"]);
  });

  test("one that nobody approved for the provider closes the browser", async () => {
    const d = await waiting();
    await d.broker.close();
    d.f.restart(PORTAL);
    d.f.first.push("login");
    const next = desk(d.f);
    const pc = await next.login();
    await pc.get("/requests");
    const peer = await pc.view("a");
    move(d.browsers[1], MOVED);
    d.browsers[1].show!(Buffer.concat([JPEG, JPEG]));
    expect((await peer.closed)[0]).toBe(4004);
    await vi.waitFor(() => expect(d.browsers[1].closed).toBe(true));
    expect((await pc.get("/requests")).json().items).toMatchObject([{ origin: PORTAL }]);
    expect(d.store.resolved).toEqual([]);
  });
});

describe("the login's own limits", () => {
  test("ten quiet minutes close the browser; the request stays and opens again", async () => {
    const d = await waiting();
    const peer = await d.pc.view("a");
    await d.tick(9 * MINUTE);
    expect(d.browser.closed).toBe(false);
    // Time to answer the heartbeat
    peer.socket.ping();
    await new Promise((resolve) => peer.socket.once("pong", resolve));
    await d.tick(MINUTE);
    expect(await peer.closed).toEqual([4002, "expired"]);
    expect(d.browser.closed).toBe(true);
    expect(d.broker.list()).toHaveLength(1);
    await d.pc.view("a");
    expect(d.factory).toHaveBeenCalledTimes(2);
  });

  test("switching devices, reconnecting, signing in again and a failed browser do not restart the 30 minutes", async () => {
    const d = await waiting();
    const start = Date.now() - 2_000;
    let peer = await d.pc.view("a");
    await d.tick(8 * MINUTE);
    await d.viewOnPhone("a", DEVICE);
    await d.tick(8 * MINUTE);
    // Its page stops answering: the browser is replaced, the sign-in is still the same one
    d.browser.check.mockRejectedValue(new Error("gone"));
    await d.tick();
    expect(d.browser.closed).toBe(true);
    const next = await d.login();
    await next.get("/requests");
    peer = await next.view("a");
    await d.tick(8 * MINUTE);
    peer.socket.terminate();
    peer = await next.view("a", PORTAL, peer.opening);
    expect((await next.get("/requests/a")).json().browserLeftMs).toBe(start + 30 * MINUTE - Date.now());
    await d.tick(start + 30 * MINUTE - Date.now() - 1);
    expect(d.browsers[1].closed).toBe(false);
    await d.tick(1);
    expect(await peer.closed).toEqual([4002, "expired"]);
    // Expired is over: the next opening is a new sign-in
    await next.view("a");
    expect((await next.get("/requests/a")).json().browserLeftMs).toBeGreaterThan(9 * MINUTE);
  });
});
