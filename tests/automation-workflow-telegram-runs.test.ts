import { describe, expect, it } from "vitest";
import { sha256 } from "../src/automations/shared/files.js";
import { JID, OWNER, PDF, WEB, workflowBot } from "./automation-workflow-telegram-harness.js";

const share = { id: "share", action: "whatsapp.send", jid: JID, text: "Planning <tomorrow> & Friday" };

describe("workflow checklists in Telegram", () => {
  it("edits the same message during execution, after a pause and across a restart", async () => {
    const t = await workflowBot();
    const { id } = await t.publish([
      { id: "read", title: "Read calendar", action: "calendar.read", days: 1, output: "events" },
      { id: "compose", title: "Write briefing", action: "ai.compose", instruction: "Summarize", input: "{{events}}", output: "summary" },
      { id: "notify", title: "Send briefing", action: "telegram.send", text: "{{summary}}" },
    ]);
    await t.say(`/automations ${id}`);
    await t.tap("Run now");
    const { message } = await t.tap("Run live");
    const run = t.controls.history(id)[0]!;
    const card = t.message(message)!;
    expect(card.text).toMatch(/0 of 3 complete.*Queued/);
    expect(card.buttons).toContainEqual({ text: "🌐 Open in the web app", url: `${WEB}/#/runs/${run.id}` });

    const summary = Promise.withResolvers<unknown>();
    t.ai.mockReturnValueOnce(summary.promise);
    const work = t.work();
    try {
      await t.until(() => expect(t.ai).toHaveBeenCalledOnce());
      t.tick();
      await t.until(() => expect(card.text).toMatch(/1 of 3 complete.*Running/));
      expect(card.text).toMatch(/✓ Read calendar.*\n● Write briefing.*\n○ Send briefing/);
      await t.tap("Pause");
      expect(card.text).toContain("Pausing");
      expect(t.monitor.pauseRequested(run.id)).toBe(true);
    } finally {
      summary.resolve({ text: "Planning at nine" });
      await work;
    }
    await t.until(() => expect(card.text).toMatch(/2 of 3 complete.*Paused/));
    expect(card.text).toMatch(/✓ Write briefing.*AI.*Planning at nine/);
    expect(card.text).toContain("It resumes at step 3");
    expect(t.telegram.messages).toHaveLength(1);

    await t.tap("Resume");
    await t.restart();
    expect(await t.work()).toBe("succeeded");
    await t.until(() => expect(card.text).toMatch(/3 of 3 complete.*Done/));
    expect(card.text).toContain("✓ Send briefing");
    expect(t.labels(card)).not.toContain("⏸ Pause");
    expect(t.telegram.messages.map(({ text }) => text)).toEqual([card.text, "Planning at nine"]);
    expect(t.ai).toHaveBeenCalledOnce();
  });

  it("sends an outstanding question to the newly configured owner and leaves the old chat alone", async () => {
    const t = await workflowBot();
    const run = await t.run([{ id: "label", action: "control.ask_owner", question: "Which label?" }]);
    expect(await t.work()).toBe("review");
    const original = await t.sees("Which label?");
    const originalText = original.text;
    const next = String(OWNER + 1);
    await t.restart(next);
    await t.until(() => expect(t.last().chat).toBe(next));
    const current = t.last();
    expect(current.text).toContain("Which label?");
    t.monitor.answer(run, { id: t.monitor.inspect(run).input!.id, answer: "blue" });
    expect(await t.work()).toBe("succeeded");
    await t.until(() => expect(current.text).toContain("Done"));
    expect(original.text).toBe(originalText);
  });

  it("accepts a choice and a typed answer only for the question shown", async () => {
    const t = await workflowBot();
    const run = await t.run([
      { id: "colour", action: "control.ask_owner", question: "Which label?", options: ["blue", "red"], output: "label" },
      { id: "name", action: "control.ask_owner", question: "What name?", output: "name" },
      { id: "notify", action: "telegram.send", text: "{{name}} chose {{label}}" },
    ]);
    expect(await t.work()).toBe("review");
    const question = await t.sees("Which label?");
    expect(question.text).toContain("It resumes at step 1");
    const old = t.button("red");
    await t.tap("blue");
    expect(t.monitor.inspect(run).run.status).toBe("queued");
    expect(await t.work()).toBe("review");
    const next = await t.sees("What name?");
    expect(next.text).toContain("It resumes at step 2");
    await t.press(old);
    expect(t.toast()).toContain("already handled");
    expect(t.monitor.inspect(run).input?.stepId).toBe("name");
    await t.tap("✍️ Answer");
    await t.say("Anna");
    expect(t.brain).not.toHaveBeenCalled();
    expect(await t.work()).toBe("succeeded");
    expect(t.last().text).toBe("Anna chose blue");
  });
});

describe("workflow approvals in Telegram", () => {
  it("sends once when two Telegram cards and another device try to approve the same delivery", async () => {
    const t = await workflowBot();
    const run = await t.run([share]);
    expect(await t.work()).toBe("waiting_for_approval");
    const card = await t.sees("Approve and send this?");
    expect(card.text).toContain(JID);
    expect(card.text).toContain(share.text);
    const first = t.button("Approve and send");
    await t.say("/pending");
    const second = t.button("Approve and send");
    expect(second.message).not.toBe(first.message);
    const { id, version } = t.monitor.inspect(run).approval!;
    const delivery = Promise.withResolvers<unknown>();
    t.whatsapp.mockReturnValueOnce(delivery.promise);
    try {
      await t.press(first);
      await t.until(() => expect(t.whatsapp).toHaveBeenCalledOnce());
      expect(t.whatsapp.mock.calls[0]![0]).toMatchObject({ jid: JID, text: share.text });
      await t.press(second);
      await expect(t.monitor.approve(run, { id, version })).rejects.toThrow(/already handled/);
    } finally {
      delivery.resolve({ sent: true, messageId: "receipt" });
    }
    await t.until(() => expect(card.text).toContain("Delivered"));
    expect(t.monitor.inspect(run).run.status).toBe("succeeded");
    expect(t.whatsapp).toHaveBeenCalledOnce();
  });

  it("refuses an old button after approval elsewhere, even with a new proposal on the same run", async () => {
    const t = await workflowBot();
    const run = await t.run([share, { ...share, id: "followup", text: "Second message" }]);
    expect(await t.work()).toBe("waiting_for_approval");
    await t.sees("Approve and send this?");
    const old = t.button("Approve and send");
    const { id, version } = t.monitor.inspect(run).approval!;
    await t.monitor.approve(run, { id, version });
    expect(await t.work()).toBe("waiting_for_approval");
    const current = await t.sees("Second message");
    const pending = t.monitor.inspect(run).approval!;
    expect(pending.id).not.toBe(id);
    await t.press(old);
    expect(t.toast()).toContain("already handled");
    expect(t.monitor.inspect(run).approval).toEqual(pending);
    await t.tap("❌ Reject");
    await t.until(() => expect(current.text).toContain("Rejected"));
    expect(t.monitor.inspect(run).run.status).toBe("rejected");
    expect(t.whatsapp).toHaveBeenCalledOnce();
  });

  it("opens the frozen document from /pending only for the owner and only while pending", async () => {
    const t = await workflowBot();
    t.file("reports/update.pdf");
    const run = await t.run([
      { ...share, attachment: "reports/update.pdf", caption: "Final report" },
    ], { notifications: { onIntervention: false } });
    expect(await t.work()).toBe("waiting_for_approval");
    t.file("reports/update.pdf", Buffer.from("Different bytes"));
    await t.say("/pending");
    const card = t.last();
    expect(card.text).toContain("Final report");
    expect(card.text).not.toContain(share.text);
    expect(card.text).toContain("update.pdf");
    expect(card.text).toContain(`${PDF.length} bytes`);
    expect(card.text).toContain(sha256(PDF));
    const preview = t.button("Send me the file");
    const documents = () => t.telegram.messages.filter(({ file }) => file);
    await t.press(preview, OWNER + 1);
    expect(documents()).toHaveLength(0);
    await t.press(preview);
    await t.until(() => expect(documents()).toMatchObject([{
      chat: String(OWNER), file: { name: "update.pdf", content: PDF },
    }]));
    const { id, version } = t.monitor.inspect(run).approval!;
    t.monitor.reject(run, { id, version });
    await t.press(preview);
    expect(t.toast()).toContain("already handled");
    expect(documents()).toHaveLength(1);
    expect(t.whatsapp).not.toHaveBeenCalled();
  });
});
