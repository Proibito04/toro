import { readFile } from "node:fs/promises";
import type { Context } from "grammy";
import { expect, test, vi } from "vitest";
import type { WorkflowPort, WorkflowView } from "../src/bot/workflow-port.js";
import { WorkflowRunsController } from "../src/bot/workflow-runs.js";
import { createLogger } from "../src/utils/logger.js";
import { describeLive } from "./automation-browser-live.js";
import { dashboard } from "./dashboard-fixture.js";

describeLive("reviewing a workflow in the dashboard", () => {
  test("opens a phone link, pauses, resumes and answers a question with the browser service off", async () => {
    const { runtime, origin, page, login, problems } = await dashboard(undefined, { browserEnabled: false });
    const { workflowStudio, controls } = runtime;
    const draft = workflowStudio.save({ definition: {
      name: "Label the report", trigger: { kind: "manual" },
      checklist: [
        { id: "label", action: "control.ask_owner", question: "What label should I use?", output: "label" },
        { id: "save", action: "files.save", filename: "label.txt", content: "{{label}}" },
      ],
    } });
    const { reviewId, simulation } = await workflowStudio.simulate(draft.id, {
      revision: draft.revision, sampleData: { label: "Example" },
    });
    expect(simulation.valid, JSON.stringify(simulation)).toBe(true);
    const live = await workflowStudio.publish(draft.id, { revision: draft.revision, reviewId });
    const run = controls.submit(live.id, live.revision, false);
    await page.goto(origin + "/#/runs/" + run.id);
    await login();
    await page.setViewportSize({ width: 375, height: 812 });
    const checklist = page.getByRole("region", { name: "Run checklist" });
    await checklist.getByRole("button", { name: "Pause run" }).click();
    await checklist.getByRole("button", { name: "Resume run" }).waitFor();
    expect(runtime.workflowMonitor.inspect(run.id).paused).toBe(true);
    await checklist.getByRole("button", { name: "Resume run" }).click();
    await checklist.getByRole("button", { name: "Pause run" }).waitFor();
    runtime.start();
    const field = checklist.getByLabel("Your answer");
    await field.fill("December");
    await checklist.getByRole("button", { name: "Refresh checklist" }).click();
    expect(await field.inputValue()).toBe("December");
    await checklist.getByRole("button", { name: "Submit answer" }).click();
    await checklist.getByText(/2 of 2 complete.*Succeeded/).waitFor();
    expect(runtime.workflowMonitor.inspect(run.id).input).toBeNull();
    expect(problems).toEqual([]);
  });

  test("reviewing the same file on Telegram closes the dashboard dialog and authorizes one delivery", async () => {
    const sendFile = vi.fn(async () => ({ sent: true as const, messageId: 55 }));
    const { runtime, origin, page, login, problems, button } = await dashboard({
      telegram: { isConfigured: () => true, sendOwnerMessage: vi.fn(), sendFile },
    });
    const { workflowStudio, workflowMonitor, controls } = runtime;
    const draft = workflowStudio.save({ definition: {
      name: "Send meeting notes", trigger: { kind: "manual" },
      checklist: [
        { id: "label", action: "control.ask_owner", question: "Which label?", options: ["Published", "Internal"], output: "choice" },
        { id: "notes", action: "files.save", filename: "minutes.txt", content: "Meeting notes", output: "report" },
        { id: "send", action: "telegram.send_file", fileRef: "{{report.fileRef}}", caption: "{{choice}}", requireApproval: true },
      ],
    } });
    const { reviewId, simulation } = await workflowStudio.simulate(draft.id, {
      revision: draft.revision, sampleData: { label: "Internal" },
    });
    expect(simulation.valid, JSON.stringify(simulation)).toBe(true);
    const live = await workflowStudio.publish(draft.id, { revision: draft.revision, reviewId });
    const run = controls.submit(live.id, live.revision, false);
    runtime.start();
    await page.goto(origin + "/#/automations/" + live.id);
    await login();
    const checklist = page.getByRole("region", { name: "Run checklist" });
    await button("Details").first().click();
    await checklist.getByText("Which label?", { exact: true }).waitFor();
    await checklist.getByRole("button", { name: "Internal", exact: true }).click();
    await checklist.getByRole("button", { name: "Download for review" }).waitFor();
    await page.setViewportSize({ width: 375, height: 812 });
    await checklist.getByText("Internal", { exact: true }).waitFor();
    expect(await checklist.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const [download] = await Promise.all([
      page.waitForEvent("download"), checklist.getByRole("button", { name: "Download for review" }).click(),
    ]);
    expect(download.suggestedFilename()).toBe("minutes.txt");
    expect(await readFile(await download.path(), "utf8")).toBe("Meeting notes");
    await download.delete();
    expect(sendFile).not.toHaveBeenCalled();
    await checklist.getByRole("button", { name: "Authorize step" }).click();
    const dialog = page.getByRole("dialog", { name: "Authorize step" });
    await dialog.waitFor();
    const { id, version } = workflowMonitor.inspect(run.id).approval!;
    // Use real Telegram callbacks against the same daemon. Only the network port is simulated.
    const owner = { chatId: 71 };
    const cards: WorkflowView[] = [];
    const reviewFile = vi.fn(async () => {});
    const port: WorkflowPort = {
      send: async (_, card) => cards.push(card), edit: async () => true,
      sendFile: reviewFile, sendText: vi.fn(), removeButtons: vi.fn(), claimText: vi.fn(), askText: vi.fn(),
      trackCard: vi.fn(), untrackCard: vi.fn(), toOwner: deliver => deliver(owner),
    };
    const telegram = new WorkflowRunsController({
      controls, monitor: workflowMonitor, port, settings: { get: () => null, set: vi.fn() },
      actions: () => undefined, webOrigin: origin, logger: createLogger("silent"),
    });
    expect(await telegram.openProposal(owner, id)).toBe(true);
    const [card] = cards;
    expect(card.link?.url).toBe(origin + "/#/runs/" + run.id);
    expect(card.html).toContain("Internal");
    const tap = async (label: RegExp) => {
      const key = card.keyboard!.inline_keyboard.flat().find(key => label.test(key.text));
      if (!key || !("callback_data" in key)) throw new Error("Missing Telegram button: " + label);
      await telegram.handleCallback({
        chat: { id: owner.chatId }, callbackQuery: { data: key.callback_data, message: { message_id: 1 } },
        answerCallbackQuery: vi.fn(async () => true),
      } as unknown as Context);
    };
    await tap(/file to check/i);
    expect(reviewFile).toHaveBeenCalledWith(owner, { filename: "minutes.txt", content: Buffer.from("Meeting notes") }, expect.any(String));
    expect(sendFile).not.toHaveBeenCalled();
    await tap(/Authorize/i);
    await dialog.waitFor({ state: "detached" });
    await checklist.getByText(/3 of 3 complete.*Succeeded/).waitFor();
    await tap(/Authorize/i);
    await expect(workflowMonitor.approve(run.id, { id, version })).rejects.toMatchObject({ statusCode: 409 });
    expect(sendFile).toHaveBeenCalledOnce();
    expect(sendFile).toHaveBeenCalledWith(expect.objectContaining({ filename: "minutes.txt", caption: "Internal" }));
    expect(problems).toEqual([]);
  });
});
