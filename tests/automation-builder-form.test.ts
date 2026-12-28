import { expect, test } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage } from "./automation-builder-fixture.js";

describeLive("building a checklist without writing JSON", () => {
  test("creates the weekly email summary from an empty form", async () => {
    const t = await builderPage({ assistant: true });
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /Create manually/ }).click();
    await page.getByLabel("Automation name").fill("Weekly email summary");
    await page.getByText("On a schedule", { exact: true }).click();
    await page.getByLabel("Time", { exact: true }).fill("18:00");
    await page.getByText("Fri", { exact: true }).click();
    await page.getByText("Mon", { exact: true }).click();
    await page.getByText("Every Friday at 18:00 (Europe/Rome)").waitFor();
    const add = async (search: string, id: string) => {
      await button("Add step").click();
      const search_ = page.getByLabel("Search actions");
      await search_.fill(search);
      await search_.press("Enter");
      const step = t.step(id);
      const field = (name: string) => step.getByLabel(name, { exact: true });
      await field("Step name").waitFor();
      return { step, field };
    };

    const read = await add("read emails", "email_read");
    await read.field("Account").selectOption({ label: "Personal (personal)" });
    await read.step.getByText("More options").click();
    // Typing one digit after the other: the field must stay where it is.
    await read.field("Days").pressSequentially("14");
    await read.field("Days").press("Backspace");
    await read.field("Days").press("Backspace");
    await read.field("Days").pressSequentially("7");
    expect(await read.field("Days").evaluate((field) => field === document.activeElement)).toBe(true);
    await read.field("Include replies").selectOption({ label: "Yes" });

    const filter = await add("ai filter", "ai_filter");
    await filter.field("What to work on").selectOption({ label: "01 Read emails" });
    await filter.field("Instruction").fill("Exclude newsletters and keep what I have not answered.");
    await filter.field("Result name").fill("unanswered");

    const compose = await add("ai compose", "ai_compose");
    await compose.field("What to work on").selectOption({ label: "02 Exclude newsletters and keep what I have not answered." });
    await compose.field("Instruction").fill("Summarize by priority.");
    await compose.field("Run this step").selectOption({ label: "Only if…" });
    await compose.step.getByLabel("Value to check").selectOption({ label: "02 Exclude newsletters and keep what I have not answered." });
    await compose.step.getByLabel("Comparison").selectOption({ label: "has content" });
    await compose.step.getByText("Only if unanswered has content").waitFor();

    const send = await add("send telegram message", "telegram_send");
    await send.field("Text").fill("Your week: ");
    await send.step.getByLabel("Insert a result into Text").selectOption({ label: "03 Summarize by priority." });
    expect(await send.field("Text").inputValue()).toBe("Your week: {{ai_compose}}");

    await page.getByText("Permissions and approvals", { exact: true }).click();
    await page.getByLabel("Add an approval rule for an action").selectOption({ label: "Send Telegram message" });
    await page.getByRole("button", { name: "Remove the approval rule for Send Telegram message" }).waitFor();
    await page.getByText("Error handling and notifications", { exact: true }).click();
    await page.getByLabel("If a step fails").selectOption({ label: "Stop the run" });
    await page.getByLabel("When a run succeeds").check();
    await page.getByText("Simulate the plan to review it.").waitFor();
    await t.save();
    expect(t.draft().definition).toMatchObject({
      name: "Weekly email summary", trigger: { kind: "cron", expression: "0 18 * * 5", timezone: "Europe/Rome", misfire: "once" },
      checklist: [
        { id: "email_read", action: "email.read", account: "personal", days: 7, includeReplies: true },
        { id: "ai_filter", action: "ai.filter", input: "{{email_read}}", output: "unanswered" },
        { id: "ai_compose", action: "ai.compose", input: "{{unanswered}}", when: { field: "unanswered", op: "not_empty" } },
        { id: "telegram_send", action: "telegram.send", text: "Your week: {{ai_compose}}" },
      ],
      policy: { requireApproval: ["send_to_others", "telegram.send"], onError: "fail" }, notifications: { onSuccess: true, onFailure: true },
    });
    await button("Simulate").click();
    await page.getByRole("heading", { name: "What you are approving" }).waitFor();
    await page.getByText("Telegram · Me (owner)").waitFor();
    expect(await page.getByText("Needs approval", { exact: true }).count()).toBeGreaterThan(0);

    // A different action keeps the name and drops inputs it does not know.
    await page.getByRole("tab", { name: "Edit" }).click();
    await send.field("Step name").fill("Tell me");
    await send.step.getByRole("button", { name: /^Action Send Telegram message/ }).click();
    const picker = page.getByRole("dialog", { name: "Change action" });
    await picker.getByLabel("Search actions").fill("check condition");
    await picker.getByLabel("Search actions").press("Enter");
    await send.step.getByRole("group", { name: "Condition to check" }).getByRole("button", { name: "Add condition" }).click();
    expect(await send.step.getByLabel("Condition", { exact: true }).count()).toBe(0);
    await t.save();
    expect(t.draft().definition.checklist[3]).toEqual({ id: "telegram_send", action: "control.condition", title: "Tell me", condition: { field: "email_read", op: "not_empty" } });
    expect(t.problems).toEqual([]);
  });

  test("starts from an incoming email and keeps earlier trigger settings while comparing", async () => {
    const t = await builderPage();
    const { page, button } = t;
    await t.open();
    await page.getByRole("button", { name: /^Automatic attachment archive/ }).click();
    await page.getByText("Choose the mailbox to watch.").waitFor();
    await page.getByLabel("Mailbox", { exact: true }).selectOption({ label: "Personal (not watching for new email)" });
    // Toro is not listening to this mailbox, so it says so before anything is approved.
    await page.getByText("Enable listening on the selected mailbox before activation.").first().waitFor();
    await button("Add condition").click();
    const second = page.getByRole("group", { name: "Email condition 2" });
    await second.getByLabel("Email field").selectOption({ label: "Sender" });
    await second.getByLabel("Comparison").selectOption({ label: "is" });
    await second.getByLabel("Text to match").fill("@example.com");
    await page.getByLabel("How to combine the conditions").selectOption({ label: "or" });
    await page.getByText("On a schedule", { exact: true }).click();
    await page.getByLabel("Repeat").selectOption({ label: "Custom (cron)" });
    await page.getByLabel("Cron expression").fill("0 9 31 2 *");
    await page.getByText("Use a recurring five-field cron expression and a valid time zone.").first().waitFor();
    await page.getByText("When an email arrives", { exact: true }).click();
    expect(await second.getByLabel("Text to match").inputValue()).toBe("@example.com");
    await t.save();
    expect(t.draft().definition.trigger).toEqual({
      kind: "mail", account: "personal",
      filter: { or: [{ field: "subject", op: "contains", value: "invoice" }, { field: "from", op: "is", value: "@example.com" }] },
    });
    expect(t.problems).toEqual([]);
  });
});
