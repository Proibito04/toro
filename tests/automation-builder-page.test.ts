import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage } from "./automation-builder-fixture.js";

describeLive("editing a draft on several devices", () => {
  test("builds a checklist by hand, saves it on its own and continues on another device", async () => {
    const t = await builderPage();
    const { page, button, origin } = t;
    await t.open();
    await page.getByRole("button", { name: /Create manually/ }).click();
    expect(t.drafts()).toEqual([]);
    await button("Add step").click();
    const picker = page.getByRole("dialog", { name: "Add step" });
    await picker.getByLabel("Search actions").fill("telegram message");
    await picker.getByRole("button", { name: /^Send Telegram message/ }).click();
    await t.step("telegram_send").getByLabel("Text", { exact: true }).fill("Water the plants");
    await page.getByLabel("Automation name").fill("Plants");
    await t.saved();
    const draft = t.draft();
    expect(draft.definition).toMatchObject({ name: "Plants", trigger: { kind: "manual" }, checklist: [{ action: "telegram.send", text: "Water the plants" }] });
    // The address now belongs to the draft, so another device can continue it.
    await page.waitForURL(origin + "/#/automations/" + draft.id);
    const tablet = await t.device("automations/" + draft.id);
    await tablet.getByRole("button", { name: "Edit Send Telegram message" }).click();
    expect(await tablet.getByLabel("Text", { exact: true }).inputValue()).toBe("Water the plants");
    await tablet.getByLabel("Automation name").fill("Plants on the balcony");
    await tablet.getByRole("button", { name: "Save draft" }).click();
    await expect.poll(() => t.draft().definition.name).toBe("Plants on the balcony");
    // The first device picks the change up when it is looked at again.
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect.poll(() => page.getByLabel("Automation name").inputValue()).toBe("Plants on the balcony");

    // Leaving keeps the draft in the list. Discarding asks first.
    await button("Back").click();
    const drafts = page.getByRole("region", { name: "Drafts" });
    await drafts.getByRole("link", { name: "Plants on the balcony", exact: true }).waitFor();
    await drafts.getByRole("link", { name: "Continue Plants on the balcony" }).click();
    await button("Discard").click();
    await button("Keep editing").click();
    expect(t.drafts()).toHaveLength(1);
    await button("Discard").click();
    await button("Discard draft").click();
    await page.getByRole("link", { name: "New automation" }).waitFor();
    expect(t.drafts()).toEqual([]);
    expect(t.problems).toEqual([]);
  });

  test("combines edits from two devices and asks only when both changed the same field", async () => {
    const t = await builderPage();
    const { page, button, studio } = t;
    await t.open();
    await page.getByRole("button", { name: /^Calendar briefing/ }).click();
    await page.getByLabel("Automation name").fill("Morning briefing");
    await t.save();
    let draft = t.draft();
    // Another device changes a step while this one changes the schedule.
    studio.save({ id: draft.id, revision: draft.revision, definition: { ...draft.definition, checklist: draft.definition.checklist.with(0, { ...draft.definition.checklist[0], days: 2 }) } });
    await page.getByLabel("Time", { exact: true }).fill("06:45");
    await button("Save draft").click();
    await page.getByText("Combined with changes saved on another device.").waitFor();
    await t.save();
    expect(t.draft().definition).toMatchObject({ trigger: { expression: "45 6 * * 1-5" }, checklist: [{ days: 2 }, {}, {}] });

    draft = t.draft();
    studio.save({ id: draft.id, revision: draft.revision, definition: { ...draft.definition, name: "Phone name", description: "Phone text" } });
    await page.getByLabel("Automation name").fill("Desk name");
    await button("Save draft").click();
    await page.getByText("Another device changed the same fields").waitFor();
    await page.getByText("Yours: Desk name").waitFor();
    await page.getByText("Other device: Phone name").waitFor();
    await button("Keep my values").click();
    await t.save();
    expect(t.draft().definition).toMatchObject({ name: "Desk name", description: "Phone text" });

    // Approving or discarding it elsewhere does not lose what is on this screen.
    draft = t.draft();
    studio.discard(draft.id, { revision: draft.revision });
    await page.getByLabel("Automation name").fill("Still here");
    await button("Save draft").click();
    await page.getByText("This draft was approved or discarded on another device.").waitFor();
    await button("Keep as a new draft").click();
    await t.saved();
    expect(t.draft().definition.name).toBe("Still here");
    expect(t.draft().id).not.toBe(draft.id);
    expect(t.problems).toEqual([]);
  });

  test("keeps edits on the page while the server cannot be reached", async () => {
    const t = await builderPage();
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /^Calendar briefing/ }).click();
    await t.save();
    await page.context().setOffline(true);
    await page.getByLabel("Automation name").fill("Written on the train");
    await page.getByText("Toro is unreachable. Your changes stay on this page and will be saved when it responds.").waitFor();
    expect(t.draft().definition.name).toBe("Calendar briefing");
    await page.context().setOffline(false);
    await t.saved();
    expect(t.draft().definition.name).toBe("Written on the train");
    expect(await button("Save draft").isDisabled()).toBe(true);
    expect(t.problems.filter((problem) => !problem.includes("ERR_INTERNET_DISCONNECTED"))).toEqual([]);
  });
});
