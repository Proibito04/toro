import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage } from "./automation-builder-fixture.js";

describeLive("dashboard session cleanup", () => {
  test("session expiry cancels draft autosave and clears unsaved edits before another sign-in", async () => {
    const t = await builderPage();
    const { page } = t;
    await t.open();
    await page.getByRole("button", { name: /Create manually/ }).click();
    const saves: string[] = [];
    page.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith("/workflows/drafts")) saves.push(req.url());
    });
    await page.getByLabel("Automation name").fill("Unsaved private draft");
    await page.evaluate(() => window.dispatchEvent(new Event("toro:expired")));
    await t.login();
    await page.getByRole("button", { name: /Create manually/ }).waitFor();
    expect(await page.getByText(/Unsaved private draft/).count()).toBe(0);
    expect(saves).toEqual([]);
    expect(t.drafts()).toEqual([]);
    expect(t.problems).toEqual([]);
  });
});
