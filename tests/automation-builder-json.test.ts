import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage } from "./automation-builder-fixture.js";

describeLive("editing a draft as JSON and as a checklist", () => {
  test("imports a plain checklist and says which instruction it cannot carry out", async () => {
    const t = await builderPage();
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /Import JSON/ }).click();
    const source = page.getByLabel("Definition or checklist");
    await source.fill('{\n  "name": "Broken",\n  "checklist": [}\n}');
    await button("Import").click();
    await page.getByText("This is not valid JSON. Check line 3, column 17.").waitFor();
    await source.fill('{"checklist": "read"}');
    await button("Import").click();
    await page.getByText('"trigger" needs a "kind" of "manual", "cron" or "mail".').waitFor();

    // Without a scripted plan, Toro reads the lines itself.
    const lines = ["Read my calendar for today", "Write a short briefing", "Send it to me on Telegram"];
    await source.fill(JSON.stringify({ name: "Daily briefing", checklist: [...lines, "Teleport me to the office"] }));
    await button("Import").click();
    await page.getByText("“Teleport me to the office”").waitFor();
    expect(t.drafts()).toEqual([]);
    await button("Ask the assistant instead").waitFor();

    await source.fill(JSON.stringify({ name: "Daily briefing", checklist: lines }));
    await button("Import").click();
    await page.getByLabel("Automation name").waitFor();
    await t.saved();
    expect(t.draft().definition.checklist.map((step: { action: string }) => step.action)).toEqual(["calendar.read", "ai.compose", "message.send"]);
    expect(await t.names()).toHaveLength(3);
    expect(t.problems).toEqual([]);
  });

  test("keeps the last valid checklist while the JSON is being corrected", async () => {
    const t = await builderPage();
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /^Calendar briefing/ }).click();
    await t.save();
    await page.getByText("Advanced JSON", { exact: true }).click();
    const json = page.getByLabel("Automation JSON");
    const text = await json.inputValue();
    expect(JSON.parse(text)).toMatchObject(t.draft().definition);

    await json.fill(text.replace('"days": 1,', '"days": 3'));
    await page.getByText(/^This is not valid JSON\. Check line \d+, column \d+\.$/).waitFor();
    await page.getByText("The checklist keeps the last valid version.").waitFor();
    expect(await t.names()).toEqual(["Read today’s events", "Write the briefing", "Send it to me on Telegram"]);
    // The form still works, and correcting the text later keeps both edits.
    await page.getByLabel("Automation name").fill("Edited meanwhile");
    await t.save();
    expect(t.draft().definition.checklist[0].days).toBe(1);
    await json.fill(text.replace('"days": 1,', '"days": 3,'));
    await page.getByText("Valid JSON is applied as you type.").waitFor();
    await t.save();
    expect(t.draft().definition).toMatchObject({ name: "Edited meanwhile", checklist: [{ days: 3 }, {}, {}] });
    expect(JSON.parse(await json.inputValue())).toMatchObject({ name: "Edited meanwhile" });

    await json.fill('{"checklist": []}');
    await page.getByText('"trigger" needs a "kind" of "manual", "cron" or "mail".').waitFor();
    await button("Return to the last valid version").click();
    expect(JSON.parse(await json.inputValue()).checklist).toHaveLength(3);
    // A setting nobody knows is reported and never dropped in silence.
    await json.fill((await json.inputValue()).replace('"days": 3,', '"days": 3, "shell": "ls",'));
    await page.getByText("An automation cannot contain commands or scripts.").first().waitFor();
    expect(t.problems).toEqual([]);
  });

  test("marks both steps of a broken reference and repairs the order with the keyboard and the pointer", async () => {
    const t = await builderPage();
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /^Weekly email summary/ }).click();
    const [user, source] = [t.step("summary"), t.step("find_unanswered")];
    await button("Move up Summarize by priority").click();
    await user.getByText("This step uses the result of step 04 “Find unanswered emails”, which runs later.").first().waitFor();
    await user.getByText("Move that step above this one, or choose an earlier result.").first().waitFor();
    await source.getByText("Step 03 “Summarize by priority” needs this result, so this step must run first.").waitFor();
    expect(await user.evaluate((card) => card.classList.contains("broken"))).toBe(true);
    expect(await source.evaluate((card) => card.classList.contains("partner"))).toBe(true);

    // The list of open points leads to the step.
    await page.getByRole("button", { name: /things? to complete$/ }).click();
    await page.getByRole("dialog", { name: "To complete" }).getByRole("button", { name: "03 Summarize by priority" }).first().click();
    await button("Close Summarize by priority").waitFor();
    await expect.poll(() => button("Close Summarize by priority").evaluate((control) => control === document.activeElement)).toBe(true);
    await button("Close Summarize by priority").click();

    const handle = page.getByRole("button", { name: /^Reorder step \d, Summarize by priority/ });
    await handle.focus();
    await page.keyboard.press("ArrowDown");
    await page.getByText("Summarize by priority is now step 4 of 5.").waitFor();
    expect(await handle.evaluate((control) => control === document.activeElement)).toBe(true);
    await expect.poll(() => page.locator("li.broken, li.partner").count()).toBe(0);

    // Dragging the last step to the top moves it only when it is dropped.
    const before = await t.names();
    const grip = page.getByRole("button", { name: /^Reorder step 5/ });
    const first = page.getByRole("button", { name: /^Reorder step 1,/ });
    const drag = async (drop: () => Promise<void>) => {
      await grip.scrollIntoViewIfNeeded();
      const [from, to] = [(await grip.boundingBox())!, (await first.boundingBox())!];
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width / 2, to.y - 10, { steps: 8 });
      await drop();
      await page.mouse.up();
    };
    await drag(() => page.keyboard.press("Escape"));
    await page.waitForTimeout(250);
    expect(await t.names()).toEqual(before);
    await drag(async () => {});
    await expect.poll(() => t.names()).toEqual([before[4], ...before.slice(0, 4)]);

    // Deleting a step that others need says so and can be taken back.
    await button("Delete Read the last seven days").click();
    await page.getByText("Removed “Read the last seven days”. Its result is still used by step 03.").waitFor();
    await button("Undo").click();
    expect(await t.names()).toHaveLength(5);

    // Renaming a result updates the steps that read it.
    await button("Edit Exclude newsletters").click();
    await t.step("filter_emails").getByLabel("Result name").fill("letters");
    await t.step("filter_emails").getByLabel("Result name").press("Enter");
    await t.save();
    expect(t.draft().definition.checklist.find((step: { id: string }) => step.id === "find_unanswered").input).toBe("{{letters}}");
    expect(t.problems).toEqual([]);
  });
});
