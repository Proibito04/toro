import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { setup, tab } from "./automation-desktop-live.js";

describeLive("one dashboard session across tabs", () => {
  test("a single key opens supervision and the portal, and logout from another tab ends both", async () => {
    const { net, toro, pc } = await setup();
    const bill = await toro.bill();
    const first = await tab(pc, net.origin);
    const second = await tab(pc, net.origin);
    const runs = () => first.request("/attivita/api/runs");
    expect((await runs()).status).toBe(401);
    expect((await second.request("/accessi/api/requests")).status).toBe(401);

    await first.login(toro.config.TORO_API_KEY!);
    expect((await runs()).data.active).toMatchObject([{ id: bill.id, need: { kind: "login" } }]);
    expect(await second.signedIn()).toBe(true);
    expect(await second.choose()).toMatchObject({ runId: bill.id });
    await second.open();
    expect((await pc.cookies()).map(({ name }) => name)).toEqual(["__Host-toro"]);
    expect(await second.page.evaluate(() => document.cookie)).toBe("");

    await first.logout();
    await second.closed(4007);
    expect((await runs()).status).toBe(401);
    expect((await second.request("/accessi/api/requests")).status).toBe(401);
    expect(bill.run().status).toBe("waiting_for_login");
    expect(toro.downloads()).toBe(0);
  });
});
