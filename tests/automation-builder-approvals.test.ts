import { expect, test, vi } from "vitest";
import { describeLive } from "./automation-browser-live.js";
import { builderPage } from "./automation-builder-fixture.js";

describeLive("deciding on a step from the approvals page", () => {
  test("shows exactly what an automation asks for and never calls a permission a delivery", async () => {
    const t = await builderPage();
    const { page, studio, controls, runtime, approvalService } = t;
    const draft = studio.save({ definition: {
      name: "Send meeting notes", trigger: { kind: "manual" },
      checklist: [
        { id: "notes", action: "files.save", filename: "minutes.txt", content: "Meeting notes", output: "report" },
        { id: "send", action: "telegram.send_file", fileRef: "{{report.fileRef}}", caption: "Notes from today", requireApproval: true },
      ],
    } });
    const { reviewId } = await studio.simulate(draft.id, { revision: draft.revision });
    const live = await studio.publish(draft.id, { revision: draft.revision, reviewId });
    const notes = controls.submit(live.id, live.revision, false);
    runtime.start();
    await expect.poll(() => runtime.workflowMonitor.inspect(notes.id).run.status).toBe("waiting_for_approval");
    await t.open("approvals");
    await page.getByRole("link", { name: /Checklist step/ }).click();
    await page.getByRole("heading", { name: "Checklist step" }).waitFor();
    await page.getByText("Telegram · owner", { exact: true }).waitFor();
    await page.getByText("minutes.txt · 13 bytes").waitFor();
    await page.getByText(/^SHA-256 [0-9a-f]{64}$/).waitFor();
    await page.getByText("An automation prepared this. Review it exactly as shown, or reject it.").waitFor();
    expect(await page.getByRole("textbox").count()).toBe(0);
    expect(t.telegram.sendFile).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Authorize step" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Authorize step" }).click();
    await page.getByText("Authorized. Toro queued this step and will run it next.").waitFor();
    expect(await page.getByText(/^Sent|delivered/i).count()).toBe(0);
    await expect.poll(() => t.telegram.sendFile.mock.calls.length).toBe(1);

    // A message that leaves on approval is different: there the approval sends it.
    const deliver = vi.fn(async () => ({ sent: true, messageId: "test-receipt" }));
    approvalService.registerHandler("send_whatsapp_message", deliver);
    const text = "The full text.\n" + "Line to read. ".repeat(60) + "\u202eend";
    const jid = "390000000001@s.whatsapp.net";
    const message = studio.save({ definition: {
      name: "Share notes", trigger: { kind: "manual" },
      checklist: [{ id: "send", action: "whatsapp.send", jid, text }],
    } });
    const review = await studio.simulate(message.id, { revision: message.revision });
    const published = await studio.publish(message.id, { revision: message.revision, reviewId: review.reviewId });
    const run = controls.submit(published.id, published.revision, false);
    await expect.poll(() => runtime.workflowMonitor.inspect(run.id).run.status).toBe("waiting_for_approval");
    await t.button("Refresh").click();
    await t.phone();
    await page.getByRole("link", { name: /Send whatsapp message/ }).click();
    await page.getByText("WhatsApp · 390000000001@s.whatsapp.net").waitFor();
    // Hidden direction marks are spelled out, and long text is shown in full.
    await page.getByText("⟦U+202E⟧end").waitFor();
    await t.fits();
    await page.getByRole("button", { name: "Approve and send" }).click();
    expect(deliver).not.toHaveBeenCalled();
    await page.getByRole("dialog").getByRole("button", { name: "Approve and send" }).click();
    await page.getByText("Sent to 390000000001@s.whatsapp.net.").waitFor();
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ jid, text }), expect.anything());
    await expect.poll(() => runtime.workflowMonitor.inspect(run.id).run.status).toBe("succeeded");
    expect(t.problems).toEqual([]);
  });
});
