import { expect, test, vi } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage } from "./automation-builder-fixture.js";
import { SITE_ID } from "./automation-site-fixture.js";

const reminder = (name: string, text = "Water the plants") => ({
  name, trigger: { kind: "manual" as const }, checklist: [{ id: "tell", action: "telegram.send", title: "Remind me", recipient: "owner", text }],
});

describeLive("reviewing, enabling and restoring an automation", () => {
  test("approves only the plan that was reviewed and names every recipient", async () => {
    const t = await builderPage();
    const { page, button, studio } = t;
    await t.open();
    await page.getByRole("button", { name: /^Document delivery to a contact/ }).click();
    // The example says what is missing. The draft can be saved in the meantime.
    await page.getByText("Contact is required.").waitFor();
    await page.getByText("WhatsApp ID cannot be empty. Its value comes from step 01 “Find the contact”. Check that step too.").waitFor();
    await t.save();
    expect(await button("Approve and enable").isDisabled()).toBe(true);
    await button("Edit Find the contact").click();
    // On WhatsApp this is the name of a contact, never the owner of this Toro.
    await t.step("find_contact").getByLabel("Contact", { exact: true }).fill("owner");
    await button("Edit Send the document on WhatsApp").click();
    await t.step("deliver").getByLabel("Attachment", { exact: true }).fill("reports/contract.pdf");
    await page.getByText("Simulate the plan to review it.").waitFor();
    await button("Simulate").click();
    await page.getByRole("heading", { name: "What you are approving" }).waitFor();
    await page.getByText("4 of 4 simulated").waitFor();

    // A change on another device makes this review worthless.
    const { id, revision, definition } = t.draft();
    studio.save({ id, revision, definition: { ...definition, description: "Changed elsewhere" } });
    await button("Approve and enable").click();
    const dialog = page.getByRole("dialog", { name: /^Enable/ });
    const lines = (await dialog.getByRole("listitem").allTextContents()).map((line) => line.replace(/\s+/g, " ").trim());
    expect(lines).toContain("Asks before sending to owner on WhatsApp");
    expect(lines).toContain("Sends to me on Telegram without asking");
    await dialog.getByRole("button", { name: "Approve and enable" }).click();
    await page.getByText("Something changed after this review, so nothing was enabled. Simulate again to review the current plan.").waitFor();
    expect(t.controls.list().filter((item) => item.handler === "workflow")).toEqual([]);

    await button("Simulate").first().click();
    await page.getByRole("heading", { name: "What you are approving" }).waitFor();
    await button("Approve and enable").click();
    await dialog.getByRole("button", { name: "Approve and enable" }).click();
    await page.waitForURL(/#\/automations\/auto_/);
    await page.getByRole("heading", { name: "Document delivery to a contact" }).waitFor();
    expect(t.drafts()).toEqual([]);
    const [live] = t.controls.list().filter((item) => item.handler === "workflow");
    expect(live).toMatchObject({ enabled: true, mode: "live", revision: 1 });
    expect(t.outside).not.toHaveBeenCalled();
    expect(t.telegram.sendOwnerMessage).not.toHaveBeenCalled();
    expect(t.problems).toEqual([]);
  });

  test("edits the active version as a draft, follows a newer version and restores the first one", async () => {
    const t = await builderPage();
    const { page, button, studio } = t;
    const publish = async (draft: ReturnType<typeof studio.save>) => {
      const { reviewId } = await studio.simulate(draft.id, { revision: draft.revision });
      return studio.publish(draft.id, { revision: draft.revision, reviewId });
    };
    const live = await publish(studio.save({ definition: reminder("Plants") }));
    await t.open("automations/" + live.id);
    await button("Edit").click();
    await page.getByLabel("Automation name").fill("Plants and cat");
    await t.save();
    const draft = t.draft();
    expect(draft).toMatchObject({ automationId: live.id, baseRevision: 1 });

    // Version 2 is enabled from another device while this draft is open.
    await publish(studio.save({ automationId: live.id, definition: reminder("Plants", "Water the plants twice") }));
    await button("Simulate").click();
    await page.getByText("Version 2 was enabled after you started this draft.").waitFor();
    await button("Update the draft").click();
    await page.getByText("This draft now starts from version 2.").waitFor();
    await button("Simulate").first().click();
    const changes = page.getByRole("region", { name: "Changes from version 2" });
    await changes.waitFor();
    expect(await changes.getByRole("listitem").count()).toBe(1);
    await changes.getByText("Plants and cat").waitFor();
    await button("Approve and enable").click();
    await page.getByRole("dialog").getByRole("button", { name: "Approve and enable" }).click();
    await page.getByRole("heading", { name: "Plants and cat" }).waitFor();
    expect(t.controls.inspect(live.id).config).toMatchObject({ revision: 3, name: "Plants and cat" });

    await page.getByText("Earlier versions (2)").click();
    await button("Compare version 1").click();
    await page.getByText("Restoring this version would make these changes:").waitFor();
    await button("Restore version 1").click();
    expect(await page.getByLabel("Automation name").inputValue()).toBe("Plants");
    await button("Simulate").click();
    await page.getByRole("heading", { name: "Changes from version 3" }).waitFor();
    await button("Approve and enable").click();
    await page.getByRole("dialog").getByRole("button", { name: "Approve and enable" }).click();
    await page.getByRole("heading", { name: "Plants", exact: true }).waitFor();
    expect(t.controls.inspect(live.id).config).toMatchObject({ revision: 4, name: "Plants", enabled: true });
    expect(studio.versions(live.id)[0].definition.checklist[0]).toMatchObject({ text: "Water the plants" });
    expect(t.problems).toEqual([]);
  });

  test("opens a draft link after signing in without telling the server beforehand", async () => {
    const t = await builderPage();
    const { page, origin, studio } = t;
    const draft = studio.save({ definition: reminder("From Telegram") });
    const urls: string[] = [];
    page.on("request", (request) => urls.push(request.url() + " " + (request.headers().referer ?? "") + " " + (request.postData() ?? "")));
    await page.goto(origin + "/#/automations/" + draft.id);
    await page.getByLabel("Secret key", { exact: true }).waitFor();
    expect(urls.filter((url) => url.includes(draft.id))).toEqual([]);
    await t.login();
    await expect.poll(() => page.getByLabel("Automation name").inputValue()).toBe("From Telegram");
    expect(page.url()).toBe(origin + "/#/automations/" + draft.id);

    // A second link opens in the page that is already there.
    const other = studio.save({ definition: reminder("Second link") });
    await page.evaluate((id) => { location.hash = "#/automations/" + id; }, other.id);
    await expect.poll(() => page.getByLabel("Automation name").inputValue()).toBe("Second link");
    studio.discard(draft.id, { revision: draft.revision });
    await page.reload();
    await page.evaluate((id) => { location.hash = "#/automations/" + id; }, draft.id);
    await page.getByText("This draft may have been approved or discarded on another device.").waitFor();
    expect(t.problems).toEqual([]);
  });

  test("offers the browser only for a run whose version opens a site", async () => {
    const t = await builderPage();
    const { page, studio, controls } = t;
    vi.spyOn(studio["engine"].services.sites!, "checkAvailability").mockResolvedValue({
      available: true, origin: "https://test-site.example",
    });
    const publish = async (definition: object, automationId?: string) => {
      const draft = studio.save({ definition: definition as Record<string, unknown>, ...(automationId && { automationId }) });
      const { reviewId, simulation } = await studio.simulate(draft.id, { revision: draft.revision, sampleData: { page: "Hello" } });
      expect(simulation.validation.issues.filter((issue) => issue.severity === "error")).toEqual([]);
      return studio.publish(draft.id, { revision: draft.revision, reviewId });
    };
    const live = await publish(reminder("Plants"));
    controls.submit(live.id, live.revision, false);
    await t.open("automations/" + live.id);
    const history = page.getByRole("heading", { name: "Run history" }).locator("xpath=ancestor::section");
    await history.getByRole("button", { name: "Details" }).waitFor();
    await page.getByText("Remind me").first().waitFor();
    expect(await history.getByRole("link", { name: "Browser" }).count()).toBe(0);

    const watching = await publish({
      name: "Watch a page", trigger: { kind: "manual" }, checklist: [
        { id: "open_site", action: "browser.open", siteId: SITE_ID, account: "DEMO-001" },
        { id: "page", action: "browser.extract", format: "text" },
      ],
    });
    controls.submit(watching.id, watching.revision, false);
    await page.evaluate((id) => { location.hash = "#/automations/" + id; }, watching.id);
    await history.getByRole("link", { name: "Browser" }).waitFor();
    expect(t.problems).toEqual([]);
  });
});
