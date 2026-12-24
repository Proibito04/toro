import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage, later, weekly, type Answer } from "./automation-builder-fixture.js";

describeLive("editing a draft with the assistant", () => {
  test("undoes one assistant change and keeps the schedule the owner set afterwards", async () => {
    const t = await builderPage();
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /Create with AI/ }).click();
    expect(await page.getByLabel("Message to the assistant").evaluate((field) => field === document.activeElement)).toBe(true);
    await t.ask("Every Friday, summarize the emails I have not answered", weekly);
    await page.getByText("Added five steps and a Friday schedule.").waitFor();
    expect(await t.names()).toEqual(["Read last week", "Exclude newsletters", "Find unanswered emails", "Summarize by priority", "Send it to me"]);

    await page.getByLabel("Time", { exact: true }).fill("08:30");
    await page.getByText("Fri", { exact: true }).click();
    await page.getByText("Mon", { exact: true }).click();
    // One day always stays selected, so Friday goes only once Monday is there.
    await page.getByText("Fri", { exact: true }).click();
    await page.getByText("Every Monday at 08:30 (Europe/Rome)").waitFor();

    await t.ask("Read two weeks and call it Mail digest", {
      reply: "Done.", summary: "Reads 14 days. Renamed the automation.",
      settings: { name: "Mail digest" }, steps: [["read", { days: 14 }]],
    });
    await page.getByText("Reads 14 days. Renamed the automation.").waitFor();
    expect(await page.getByLabel("Automation name").inputValue()).toBe("Mail digest");
    expect(t.asked[1].definition.trigger.expression).toBe("30 8 * * 1");
    await button("Undo").last().click();
    await page.getByText("Undone.").waitFor();
    expect(await page.getByLabel("Automation name").inputValue()).toBe("Weekly summary");
    await t.save();
    const { definition, conversation } = t.draft();
    expect(definition).toMatchObject({ name: "Weekly summary", trigger: { expression: "30 8 * * 1" } });
    expect(definition.checklist[0].days).toBe(7);
    expect(conversation.map((turn) => turn.role)).toEqual(["user", "assistant", "user", "assistant"]);

    // The conversation survives a reload, and so does what each reply changed.
    await page.reload();
    await page.getByText("Reads 14 days. Renamed the automation. (undone)").waitFor();
    await page.getByText("Read two weeks and call it Mail digest").waitFor();
    expect(t.problems).toEqual([]);
  });

  test("shows a late reply for review instead of replacing newer edits", async () => {
    const t = await builderPage();
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /Create with AI/ }).click();
    await t.ask("Summarize my email", weekly);
    await page.getByText("Added five steps and a Friday schedule.").waitFor();
    const answer = later<Answer>();
    await t.ask("Rename it and read a month", answer.promise);
    await page.getByText("Working on the draft…").waitFor();
    await page.getByLabel("Automation name").fill("My own name");
    answer.resolve({ reply: "Renamed.", summary: "Renamed it and reads 30 days.", settings: { name: "Monthly" }, steps: [["read", { days: 30 }]] });
    await page.getByText("Review before applying").waitFor();
    expect(await page.getByLabel("Automation name").inputValue()).toBe("My own name");
    await page.getByText("Some of them replace what you just edited.").waitFor();
    await button("Apply, but keep my edits").click();
    await page.getByText("Renamed it and reads 30 days.").waitFor();
    await t.save();
    expect(t.draft().definition).toMatchObject({ name: "My own name", checklist: [{ days: 30 }, {}, {}, {}, {}] });
    await button("Undo").last().click();
    await t.save();
    expect(t.draft().definition).toMatchObject({ name: "My own name", checklist: [{ days: 7 }, {}, {}, {}, {}] });

    // Stopping returns the question to the composer, and the answer that still arrives changes nothing.
    const ignored = later<Answer>();
    await t.ask("Delete everything", ignored.promise);
    await button("Stop").click();
    expect(await page.getByLabel("Message to the assistant").inputValue()).toBe("Delete everything");
    ignored.resolve({ reply: "Deleted.", summary: "Removed the first step.", steps: [["read", null]] });
    await expect.poll(() => t.asked.length).toBe(3);
    // A question without edits gets a plain reply, with nothing to undo.
    await t.ask("Which mailbox does it read?", { reply: "Your personal mailbox." });
    await page.getByText("Your personal mailbox.").waitFor();
    expect(await page.getByText("Deleted.").count()).toBe(0);
    expect(await t.names()).toHaveLength(5);
    // An answer that breaks the rules leaves the draft and the question alone.
    await t.ask("Try again", { reply: "Oops", steps: [["missing", null]] });
    await page.getByText("The assistant could not produce a safe edit. Try a more specific change.").waitFor();
    expect(await page.getByLabel("Message to the assistant").inputValue()).toBe("Try again");
    expect(t.problems).toEqual([]);
  });

  test("still edits by hand without an AI provider", async () => {
    const t = await builderPage({ assistant: false });
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /Create with AI/ }).click();
    await page.getByText("The assistant needs an AI provider.").waitFor();
    expect(await page.getByLabel("Message to the assistant").count()).toBe(0);
    await button("Add step").click();
    const picker = page.getByRole("dialog", { name: "Add step" });
    await picker.getByLabel("Search actions").fill("compose");
    await picker.getByText("Not connected: AI").waitFor();
    await picker.getByLabel("Search actions").fill("wait");
    await picker.getByLabel("Search actions").press("Enter");
    await t.step("control_wait").waitFor();
    expect(t.problems).toEqual([]);
  });
});
