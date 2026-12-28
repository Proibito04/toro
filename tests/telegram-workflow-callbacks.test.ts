import { describe, expect, it, vi } from "vitest";
import { JID, OWNER, workflowBot } from "./automation-workflow-telegram-harness.js";

describe("Telegram workflow dispatch", () => {
  it("wr opens a live checklist, wf and au release it when they reuse the same card", async () => {
    const t = await workflowBot();
    const id = await t.run([{ id: "read", action: "calendar.read", days: 1, output: "events" }]);
    await t.say("/automations");
    const card = t.last();
    const press = (data: string) => t.press({ message: card.id, data });
    const live = () => JSON.parse(t.database.getSetting(`telegram_workflow_runs:${OWNER}`)!).live[id];
    for (const [prefix, title] of [["wf:l", "Workflow drafts"], ["au:l", "Automations"]]) {
      await press(`wr:o:${id}`);
      expect(card.text).toContain("Queued");
      expect(live().messageId).toBe(card.id);
      await press(prefix);
      expect(card.text).toContain(title);
      expect(live()).toBeUndefined();
    }
  });

  it.each(["au:l", "wf:n", "wr:o:run"])("%s requires the configured owner as sender in the private chat", async data => {
    const t = await workflowBot();
    await t.bot.handleUpdate({ update_id: 1, callback_query: {
      id: "cb", chat_instance: "x", data, from: { id: OWNER + 1, is_bot: false, first_name: "Guest" },
      message: { message_id: 10, date: 1, chat: { id: OWNER, type: "private", first_name: "Owner" }, text: "Old" },
    } });
    expect(t.telegram.toasts).toEqual(["Not available"]);
    expect(t.telegram.messages).toEqual([]);
  });

  it("redirects act_ok, act_no and jobs decisions to workflow review before untracking or deciding", async () => {
    const t = await workflowBot();
    const run = await t.run([{ id: "send", action: "whatsapp.send", jid: JID, text: "Test draft" }]);
    expect(await t.work()).toBe("waiting_for_approval");
    const card = await t.sees("Approve and send this?");
    const { id } = t.monitor.inspect(run).approval!;
    const untrack = vi.spyOn(t.approvals, "untrackCard");
    for (const prefix of ["act_ok", "act_no", "jobs:ok", "jobs:no"]) {
      const before = t.telegram.messages.length;
      await t.press({ message: card.id, data: `${prefix}:${id}` });
      expect(t.toast()).toBe("Review it on its own card");
      expect(t.telegram.messages).toHaveLength(before + 1);
      expect(t.last().text).toContain("Test draft");
      expect(t.approvals.getAction(id)?.status).toBe("pending");
    }
    expect(untrack).not.toHaveBeenCalled();
    expect(t.whatsapp).not.toHaveBeenCalled();
  });
});
