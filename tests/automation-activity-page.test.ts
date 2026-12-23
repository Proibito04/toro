import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { dashboard } from "./dashboard-fixture.js";

describeLive("the built Svelte dashboard", () => {
  test("keeps a month-long sign-in through reload and expires it when a sleeping tab returns", async () => {
    const { page, button, login, origin, problems } = await dashboard();
    await page.goto(origin + "/#/settings");
    const session = page.waitForResponse(r => r.url().endsWith("/api/dashboard/session") && r.request().method() === "POST");
    await login();
    const { expiresAt } = await (await session).json();
    expect(expiresAt - Date.now()).toBeGreaterThan(29 * 86_400_000);
    const expires = page.locator("main time");
    await expires.waitFor();
    expect(await expires.getAttribute("datetime")).toBe(new Date(expiresAt).toISOString());
    await page.clock.setFixedTime(expiresAt - 60_000);
    await page.reload();
    await button("Sign out").waitFor();
    expect(await expires.getAttribute("datetime")).toBe(new Date(expiresAt).toISOString());
    await page.clock.setFixedTime(expiresAt);
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await page.getByLabel("Secret key", { exact: true }).waitFor();
    expect(problems).toEqual([]);
  });

  test("preserves an unsaved decision during refresh and runs a tool through the shared session", async () => {
    const { page, button, login, approvalService, origin, problems } = await dashboard();
    const decision = approvalService.createPendingAction({
      actionType:"create_reminder", payload:{ title:"Call the plumber" }, previewText:"Call the plumber"
    });
    await page.goto(origin + "/#/approvals/" + decision.id);
    await login();
    const draft = page.getByLabel("Proposed text");
    await draft.fill("Call on Monday");
    const refreshed = page.waitForResponse(r => r.url().endsWith("/api/dashboard/decisions"));
    await button("Refresh").click();
    await refreshed;
    await button("Save changes").click();
    await expect.poll(() => JSON.parse(approvalService.getAction(decision.id)!.payloadJson).title).toBe("Call on Monday");
    await button("Toggle theme").click();
    expect(await page.locator("html").getAttribute("class")).toContain("dark");
    await page.getByRole("link",{name:"Tool library"}).click();
    await page.getByLabel("Tool category").selectOption("Development");
    await page.getByLabel("Search tools").fill("list_projects");
    await page.getByRole("link",{name:/list_projects/}).click();
    await button("Run tool").click();
    await page.getByRole("dialog").getByRole("button",{name:"Run tool"}).click();
    await page.getByRole("heading",{name:"Result"}).waitFor();
    expect(await page.locator("pre").last().innerText()).toContain('"ok": true');
    expect(problems).toEqual([]);
  });

  test("opens legacy activity links, controls a run, and revokes its session", async () => {
    const { page, button, login, controls, configRow, origin, problems } = await dashboard();
    const run = controls.submit(configRow.id, 1, false);
    await page.goto(origin + "/attivita#" + run.id);
    await page.getByLabel("Secret key", { exact:true }).waitFor();
    await login();
    await button("Pause").click();
    await button("Resume").click();
    await button("Pause").waitFor();
    await page.getByRole("link",{name:"Overview",exact:true}).click();
    await page.getByText("Electricity bill",{exact:true}).waitFor();
    await page.setViewportSize({width:375,height:812});
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    await button("Open navigation").click();
    await page.getByRole("dialog").getByRole("button",{name:"Sign out"}).click();
    await page.getByLabel("Secret key",{exact:true}).waitFor();
    await page.reload();
    await page.getByLabel("Secret key",{exact:true}).waitFor();
    expect(problems).toEqual([]);
  });
});
