import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { FIXTURE_LOGIN } from "../src/automations/browser/index.js";
import { PortalSession } from "../src/automations/browser/session.js";
import { closers, describeLive, root } from "./automation-browser-live.js";
import { files, finished, pdfs, secureApp, setup, tab } from "./automation-desktop-live.js";

describeLive("what a PC may not do or keep, with a real browser over private HTTPS", () => {
  test("D05: the wrong account downloads nothing, and cancelling asks first and leads to review", async () => {
    const { net, watch, toro, pc } = await setup();
    const bill = await toro.bill();
    const page = await tab(pc, net.origin);
    await page.login(toro.config.TORO_API_KEY!);
    await page.choose();
    await page.open();
    await page.credentials(watch.page(), FIXTURE_LOGIN.otherUser);
    await page.secondFactor();
    await page.closed(4003);
    expect(bill.run().status).toBe("waiting_for_login");
    expect(toro.downloads()).toBe(0);

    await page.open();
    await page.close();
    await sleep(500);
    expect(bill.run().status).toBe("waiting_for_login");
    expect((await page.cancel(false)).status).toBe(409);
    expect(bill.run().status).toBe("waiting_for_login");
    expect((await page.cancel(true)).data.cancelled).toBe(true);
    expect((await page.progress()).signIn).toBe("cancelled");
    expect(bill.run()).toMatchObject({ status: "review", result: "login_cancelled" });
    expect([toro.downloads(), pdfs().length, toro.approvals.listPendingActions().length]).toEqual([0, 0, 0]);
  });

  test("D06: a page on another origin of the same machine gets no answer, no socket and no frame", async () => {
    const { net, tls, toro, pc } = await setup();
    await toro.bill();
    const page = await tab(pc, net.origin);
    await page.login(toro.config.TORO_API_KEY!);
    // Another port on the same address is the same site, so the strict cookie does travel
    const foreign = secureApp(tls);
    foreign.get("/", async (_req, reply) => reply.type("text/html").send("<!doctype html><title>x</title>"));
    const evil = await foreign.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => foreign.close());
    const other = await pc.newPage();
    await other.goto(evil);
    const result = await other.evaluate(async (origin) => {
      const read = (path: string, init?: RequestInit) => fetch(origin + path, { credentials: "include", ...init })
        .then((response) => response.text(), () => "blocked");
      const socket = await new Promise((resolve) => {
        const ws = new WebSocket(`${origin.replace("https:", "wss:")}/accessi/viewer`);
        ws.onopen = () => resolve("open");
        ws.onerror = () => resolve("blocked");
      });
      const frame = document.createElement("iframe");
      frame.src = `${origin}/accessi/api/requests`;
      document.body.append(frame);
      await new Promise((resolve) => { frame.onload = resolve; });
      return {
        socket, session: await read("/api/dashboard/session"), requests: await read("/accessi/api/requests"),
        disconnect: await read("/api/dashboard/session", { method: "DELETE" }),
        frame: frame.contentDocument?.title ?? "blocked",
      };
    }, net.origin);
    expect(result).toEqual({ socket: "blocked", session: "blocked", requests: "blocked", disconnect: "blocked", frame: "blocked" });
    await page.page.reload();
    expect(await page.signedIn()).toBe(true);
  });

  test("D07: nothing private stays in the page, the browser's profile, Toro's log or its database", async () => {
    const { net, watch, toro, pc } = await setup();
    const bill = await toro.bill();
    const grants: string[] = [];
    const openWeb = toro.runtime.logins!.openWeb.bind(toro.runtime.logins);
    vi.spyOn(toro.runtime.logins!, "openWeb").mockImplementation(async (...args) => {
      const result = await openWeb(...args);
      if ("grant" in result) grants.push(result.grant, result.opening!);
      return result;
    });
    const pictures: Buffer[] = [];
    const view = PortalSession.prototype.view;
    vi.spyOn(PortalSession.prototype, "view").mockImplementation(function (this: PortalSession, send) {
      return view.call(this, (jpeg) => {
        pictures.push(jpeg);
        send(jpeg);
      });
    });
    const urls: string[] = [];
    pc.on("request", (request) => urls.push(request.url()));
    pc.on("page", (page) => page.on("websocket", (socket) => urls.push(socket.url())));
    const spoken: string[] = [];
    pc.on("console", (message) => spoken.push(message.text()));

    const page = await tab(pc, net.origin);
    await page.login(toro.config.TORO_API_KEY!);
    await page.choose();
    await page.open();
    const remote = watch.page();
    const marker = "marker-utente-7f3a";
    await page.click(remote, "input[name=user]");
    await page.send({ type: "text", text: marker });
    await expect.poll(() => remote.inputValue("input[name=user]")).toBe(marker);
    await page.send({ type: "key", key: "Tab" }, { type: "text", text: "marker-password-c21d" }, { type: "key", key: "Enter" });
    await vi.waitFor(() => expect(toro.calls.filter((call) => call === "GET /login").length).toBeGreaterThan(1), 5_000);
    await remote.waitForLoadState();
    await page.credentials(remote);
    await page.secondFactor();
    await page.closed(1000);
    await finished(toro, bill.run);

    const cookie = (await pc.cookies()).find(({ name }) => name === "__Host-toro")!;
    const kept = await page.page.evaluate(async () => ({
      local: localStorage.length, session: sessionStorage.length, caches: await caches.keys(), databases: await indexedDB.databases(),
      workers: (await navigator.serviceWorker.getRegistrations()).length, cookie: document.cookie, state: history.state,
    }));
    expect(kept).toEqual({ local: 0, session: 0, caches: [], databases: [], workers: 0, cookie: "", state: null });
    expect((await page.logout()).data.signedIn).toBe(false);
    expect((await pc.cookies()).filter(({ name }) => name === cookie.name)).toEqual([]);
    // Not even with the old cookie put back by hand
    await pc.addCookies([cookie]);
    await page.page.reload();
    expect(await page.signedIn()).toBe(false);
    const dialled = await page.page.evaluate(() => new Promise((resolve) => {
      const socket = new WebSocket(`wss://${location.host}/accessi/viewer`);
      socket.onopen = () => resolve("open");
      socket.onerror = () => resolve("refused");
    }));
    expect(dialled).toBe("refused");
    await pc.clearCookies();
    await pc.close();
    await toro.stop();

    const secrets = [marker, "marker-password-c21d", cookie.value, "owner-key-marker", ...grants];
    expect(grants.length).toBeGreaterThanOrEqual(2);
    // From the middle of real pictures, where two different ones differ
    const samples = [pictures[0], pictures.at(-1)!].map((jpeg) => jpeg.subarray(jpeg.length >> 1, (jpeg.length >> 1) + 48));
    const leaks = (paths: string[]) => paths.filter((path) => statSync(path).size > 0).filter((path) => {
      const bytes = readFileSync(path);
      return [...secrets.flatMap((text) => [Buffer.from(text), Buffer.from(text, "utf16le")]), ...samples].some((secret) => bytes.includes(secret));
    });
    expect(files(pc.profile).length).toBeGreaterThan(20);
    expect(leaks(files(pc.profile))).toEqual([]);
    expect(leaks(files(root).filter((path) => /toro\.db|automation-queue/.test(path)))).toEqual([]);
    for (const text of [urls.join("\n"), spoken.join("\n"), toro.logs.join("")]) {
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
    expect(urls.every((url) => !url.includes("?"))).toBe(true);
  });

  test("D08: dashboard logout closes a live portal and the phone can still sign in", async () => {
    const { net, watch, toro, pc } = await setup();
    const bill = await toro.bill();
    const page = await tab(pc, net.origin);
    await page.login(toro.config.TORO_API_KEY!);
    await page.choose();
    await page.open();
    await page.send({ type: "text", text: "x" });
    await vi.waitFor(() => expect(watch.input).toHaveBeenCalled(), 5_000);

    await page.logout();
    await page.closed(4007);
    expect((await page.request("/accessi/api/requests")).status).toBe(401);
    expect(bill.run().status).toBe("waiting_for_login");

    const phone = await toro.phone(bill.id, randomUUID()).open();
    phone.send({ type: "key", key: "Backspace" }, { type: "text", text: FIXTURE_LOGIN.user }, { type: "key", key: "Tab" },
      { type: "text", text: FIXTURE_LOGIN.password }, { type: "key", key: "Enter" });
    await watch.page().waitForURL("**/mfa");
    phone.send({ type: "text", text: FIXTURE_LOGIN.code }, { type: "key", key: "Enter" });
    expect(await phone.closed).toBe(1000);
    await finished(toro, bill.run);
    expect([watch.start.mock.calls.length, toro.downloads()]).toEqual([1, 1]);
  });
});
