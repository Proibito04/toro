import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage, weekly } from "./automation-builder-fixture.js";

describeLive("building an automation on a phone", () => {
  test("keeps the draft and the conversation while switching views, without scrolling sideways", async () => {
    const t = await builderPage();
    const { page, button } = t;
    await t.open();
    await t.phone();
    await page.getByRole("button", { name: /Create with AI/ }).waitFor();
    await t.fits();
    await page.getByRole("button", { name: /Create with AI/ }).click();
    // The assistant is open because the owner asked for it. The button above it closes it again.
    const toggle = button("Assistant");
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    await t.ask("Every Friday, summarize the emails I have not answered", weekly);
    await page.getByText("Added five steps and a Friday schedule.").waitFor();
    await t.fits();
    await page.getByLabel("Message to the assistant").fill("And only");
    await toggle.click();
    await page.getByLabel("Message to the assistant").waitFor({ state: "hidden" });

    await button("Edit Summarize by priority").click();
    const step = t.step("report");
    await step.getByLabel("Instruction", { exact: true }).fill("Group by priority and keep it under ten lines.");
    await step.getByText("More options").click();
    await t.fits();
    await button("Move up Summarize by priority").click();
    await page.getByText("This step uses the result of step 04 “Find unanswered emails”, which runs later.").first().waitFor();
    await t.fits();
    await button("Move down Summarize by priority").click();
    for (const section of ["Permissions and approvals", "Error handling and notifications", "Advanced JSON"]) await page.getByText(section, { exact: true }).click();
    await t.fits();

    // The bar with the main actions never covers the field that has the focus.
    const field = page.getByLabel("Automatic retries");
    await field.focus();
    await field.scrollIntoViewIfNeeded();
    const [box, bar] = [(await field.boundingBox())!, (await page.getByRole("group", { name: "Draft actions" }).boundingBox())!];
    expect(box.y + box.height <= bar.y || box.y >= bar.y + bar.height).toBe(true);

    await button("Simulate").click();
    await page.getByRole("heading", { name: "What you are approving" }).waitFor();
    await t.fits();
    await page.getByRole("tab", { name: "Edit" }).click();
    expect(await step.getByLabel("Instruction", { exact: true }).inputValue()).toBe("Group by priority and keep it under ten lines.");
    await toggle.click();
    expect(await page.getByLabel("Message to the assistant").inputValue()).toBe("And only");
    await page.getByText("Added five steps and a Friday schedule.").waitFor();
    await toggle.click();

    await button("Approve and enable").click();
    await page.getByRole("dialog").getByRole("button", { name: "Approve and enable" }).click();
    await page.waitForURL(/#\/automations\/auto_/);
    await page.getByRole("heading", { name: "Weekly summary" }).waitFor();
    await t.fits();
    expect(t.problems).toEqual([]);
  });
});
