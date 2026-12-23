import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { FIXTURE_LOGIN } from "../src/automations/browser/index.js";
import { closers, describeLive } from "./automation-browser-live.js";
import { daemon, finished, setup, tab } from "./automation-desktop-live.js";

describeLive("signing in from a PC, with a real browser over private HTTPS", () => {
  test("D01: password and second factor lead to one browser, one download, one PDF, one proposal and no message", async () => {
    const { net, watch, toro, pc } = await setup();
    const bill = await toro.bill();
    const page = await tab(pc, net.origin);
    await page.login(toro.config.TORO_API_KEY!);
    expect(await page.choose()).toEqual({
      runId: bill.id, job: "Test bolletta", provider: "fixture",
      origin: toro.runtime.logins!.list()[0].origin, maskedAccount: "••••-001",
    });
    expect(watch.typed()).toEqual([]);
    await page.open();
    await page.credentials(watch.page());
    await page.secondFactor();
    await page.closed(1000);
    await finished(toro, bill.run);
    expect(await page.progress()).toMatchObject({ signIn: "successful", automation: "waiting_for_approval", reference: bill.id });
    expect([watch.start.mock.calls.length, watch.download.mock.calls.length, toro.downloads()]).toEqual([1, 1, 1]);
    expect(await page.page.content()).not.toContain("DEMO-001");
  });

  test("D02: the PC may go away as soon as the server has checked the sign-in", async () => {
    let asked: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      asked = resolve;
    });
    let answer: () => void = () => undefined;
    const { net, watch, toro, pc } = await setup(() => {
      asked();
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    const bill = await toro.bill();
    const page = await tab(pc, net.origin);
    await page.login(toro.config.TORO_API_KEY!);
    await page.choose();
    await page.open();
    await page.credentials(watch.page());
    // The portal's cookie lasts only as long as its browser
    await page.secondFactor();
    await reached;
    const cookies = await watch.page().context().cookies();
    expect(cookies).toMatchObject([{ name: "fixture_session", expires: -1 }]);
    await pc.close();
    net.cut();
    answer();
    await finished(toro, bill.run);
    expect([watch.start.mock.calls.length, toro.downloads()]).toEqual([1, 1]);
  });

  test("D03: phone, PC, two tabs and phone again: only the last opening has the page", async () => {
    const { net, watch, toro, pc } = await setup();
    const bill = await toro.bill();
    const phone = toro.phone(bill.id);
    const first = await phone.open();
    const one = await tab(pc, net.origin);
    await one.login(toro.config.TORO_API_KEY!);
    await one.choose();
    // Looking and reloading leave the phone alone
    await one.page.reload();
    await one.choose();
    await watch.page().locator("input[name=user]:focus").waitFor({ timeout: 5_000 });
    first.send({ type: "text", text: "a" });
    await vi.waitFor(() => expect(watch.typed()).toEqual([{ type: "text", text: "a" }]), 5_000);

    await one.open();
    expect(await first.closed).toBe(4000);
    const two = await tab(pc, net.origin);
    await two.choose();
    await two.open();
    await one.closed(4000);
    // The displaced tab waits for its owner: no reconnection and no input
    await one.send({ type: "text", text: "zzz" });
    await sleep(2_500);
    await two.send({ type: "text", text: "b" });
    await vi.waitFor(() => expect(watch.typed()).toContainEqual({ type: "text", text: "b" }), 5_000);
    // The viewer receives the event before Chromium has applied it. Wait for the synthetic
    // portal to show exactly the two expected keystrokes before switching the controller.
    await vi.waitFor(async () => expect(await watch.page().locator("input[name=user]").inputValue()).toBe("ab"), 5_000);

    const last = await phone.open();
    await two.closed(4000);
    await two.send({ type: "text", text: "zzz" });
    last.send({ type: "key", key: "Backspace" }, { type: "key", key: "Backspace" }, { type: "text", text: FIXTURE_LOGIN.user },
      { type: "key", key: "Tab" }, { type: "text", text: FIXTURE_LOGIN.password }, { type: "key", key: "Enter" });
    await watch.page().waitForURL("**/mfa", { timeout: 8_000 });
    await watch.page().locator("input[name=code]:focus").waitFor({ timeout: 5_000 });
    last.send({ type: "text", text: FIXTURE_LOGIN.code }, { type: "key", key: "Enter" });
    await watch.page().waitForURL("**/account", { timeout: 8_000 });
    expect(await last.closed).toBe(1000);
    expect(JSON.stringify(watch.typed())).not.toContain("z");
    // The PC learns it from the server's list
    await expect.poll(async () => (await two.progress()).signIn).toBe("successful");
    await finished(toro, bill.run);
    expect([watch.start.mock.calls.length, toro.downloads()]).toEqual([1, 1]);
  });

  test("D04: the dashboard outlives a dropped network and expired portal login, then ends on restart", async () => {
    const { net, tls, watch, toro, pc } = await setup();
    const bill = await toro.bill();
    const page = await tab(pc, net.origin);
    await page.login(toro.config.TORO_API_KEY!);
    await page.choose();
    await page.open();
    await page.credentials(watch.page());

    net.cut();
    await page.closed(1006);
    net.mend();
    await page.open(true);
    expect(bill.run().status).toBe("waiting_for_login");

    // The portal's 30-minute cap does not sign the owner out of the dashboard.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * 60_000, shouldAdvanceTime: true });
    closers.push(() => vi.useRealTimers());
    expect(await page.signedIn()).toBe(true);
    await vi.waitFor(() => expect(toro.runtime.logins!.progress(bill.id)).toMatchObject({ signIn: "waiting", browserLeftMs: null }), 10_000);
    const old = (await pc.cookies()).find(({ name }) => name === "__Host-toro")!;
    expect(old).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict", path: "/" });

    await toro.stop();
    const next = await daemon(net, tls);
    expect(await page.signedIn()).toBe(false);
    expect((await pc.cookies()).find(({ name }) => name === old.name)?.value).toBe(old.value);
    await page.login(next.config.TORO_API_KEY!);
    await page.choose();
    await page.open();
    await page.credentials(watch.page());
    await page.secondFactor();
    await page.closed(1000);
    const run = () => next.runtime.controls.inspectRun!(bill.id).run;
    await finished(next, run);
    expect([toro.downloads(), next.downloads()]).toEqual([0, 1]);
    expect(watch.start).toHaveBeenCalledTimes(2);
  });
});
