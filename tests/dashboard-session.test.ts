import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage, later } from "./automation-builder-fixture.js";

describeLive("dashboard session cleanup", () => {
  test("a delayed 401 from an expired session leaves the new sign-in intact", async () => {
    const t = await builderPage();
    const { page } = t;
    const release = later<void>();
    const oldRequest = page.waitForRequest("**/api/jobs");
    await page.route("**/api/jobs", async route => {
      await release.promise;
      await route.fulfill({ status: 401, json: { error: "expired" } });
    }, { times: 1 });
    try {
      await t.open();
      await oldRequest;
      await page.evaluate(() => window.dispatchEvent(new Event("toro:expired")));
      await t.login();
      const create = page.getByRole("button", { name: /Create manually/ });
      await create.waitFor();
      const delayed = page.waitForResponse(r => r.url().endsWith("/api/jobs") && r.status() === 401);
      release.resolve();
      await (await delayed).finished();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(await create.isVisible()).toBe(true);
      expect(t.problems).toEqual([]);
    } finally {
      release.resolve();
    }
  });

  test("a change to another proposal closes a pending group confirmation", async () => {
    const t = await builderPage();
    const { page, approvalService } = t;
    approvalService.registerHandler("create_reminder", async ({ title }) => {
      if (title === "Revised") throw new Error("Synthetic delivery failure");
      return t.memoryService.reminders.create({ title: String(title) });
    });
    const { actions } = approvalService.createActionBatch(["First", "Second"].map(title => ({
      actionType: "create_reminder", payload: { title }, previewText: title,
    })));
    await t.open("approvals/" + actions[0].id);
    await t.button("Approve group").click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    approvalService.updatePendingAction(actions[1].id, { title: "Revised" }, "Revised");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.getByText(/· Revised/).waitFor();
    await dialog.waitFor({ state: "hidden" });
    expect(approvalService.listPendingActions()).toHaveLength(2);
    await t.button("Approve group").click();
    await dialog.getByRole("button", { name: "Approve group" }).click();
    await page.getByText(/could not confirm every action/).waitFor();
    expect(t.memoryService.reminders.list().map(row => row.title)).toEqual(["First"]);
    expect(approvalService.getAction(actions[1].id)?.status).toBe("failed");
    expect(t.problems).toEqual([]);
  });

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
