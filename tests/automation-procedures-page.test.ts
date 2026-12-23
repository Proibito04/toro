import { expect, test, vi } from "vitest";
import { FIXTURE_LOGIN } from "../src/automations/browser/index.js";
import { PortalSession } from "../src/automations/browser/session.js";
import { describeLive, closers } from "./automation-browser-live.js";
import { dashboard } from "./dashboard-fixture.js";

describeLive("teaching through the dashboard", () => {
  test("signs in through the canvas and records clicks as reviewed semantic steps", async () => {
    const launches = vi.spyOn(PortalSession.prototype, "start");
    closers.push(() => launches.mockRestore());
    const { page, button, login, configRow, origin, runtime, database, problems } = await dashboard();
    runtime.start();
    await page.goto(origin + "/#/procedures/" + configRow.id);
    await login();
    await button("Start demonstration").click();
    await page.getByRole("dialog").getByRole("button",{ name:"Start demonstration" }).click();
    await button("Open browser").click();
    const canvas = page.locator("canvas");
    await canvas.waitFor();
    const remote = (launches.mock.instances[0] as unknown as PortalSession).portalPage;
    const point = async (selector: string, index = 0) => {
      const target = await remote.locator(selector).nth(index).evaluate(el => {
        const r = el.getBoundingClientRect();
        return [(r.left + r.width / 2) / window.innerWidth, (r.top + r.height / 2) / window.innerHeight];
      });
      const rect = await canvas.boundingBox();
      return { x: target[0] * rect!.width, y: target[1] * rect!.height };
    };
    await canvas.click({position:await point("input[name=user]")});
    await page.keyboard.type(FIXTURE_LOGIN.user);
    await page.keyboard.press("Tab");
    await page.keyboard.type(FIXTURE_LOGIN.password);
    await page.keyboard.press("Enter");
    await remote.waitForURL("**/mfa");
    await page.keyboard.type(FIXTURE_LOGIN.code);
    await page.keyboard.press("Enter");
    await button("Start recording").click();
    await canvas.waitFor();
    const link = await point("main a");
    await canvas.hover({position:link});
    await vi.waitFor(async () => expect(await remote.locator("main a:hover").count()).toBe(1));
    await canvas.click({position:link});
    await page.getByText("Bollette", { exact:true }).first().waitFor();
    await canvas.click({position:await point("main button",1)});
    await button("Review steps").click();
    await button("Confirm download").click();
    await vi.waitFor(() => {
      const saved = database.sqlite.prepare("SELECT definition_json FROM automation_workflow_versions").pluck().get() as string;
      expect(JSON.parse(saved).steps.map((s:{action:string}) => s.action)).toEqual(["navigate","click","download"]);
      expect(saved).not.toContain(FIXTURE_LOGIN.password);
    },8_000);
    expect(problems).toEqual([]);
  });
});
