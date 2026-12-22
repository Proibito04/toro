import { describe, expect, it } from "vitest";
import { proposeAlertReply } from "../src/services/alert-reply.js";
import { actionVersion } from "../src/services/approval.service.js";
import { emailFixture, ME, sorted } from "./email-fixture.js";

const payloadOf = (row: { payload_json: string }) => JSON.parse(row.payload_json) as Record<string, string>;

async function withDraft(input: Parameters<ReturnType<typeof emailFixture>["inbox"]>[0] = {}) {
  const t = emailFixture();
  await t.listen();
  t.inbox(input);
  await t.check();
  const approve = (id: string) => {
    const row = t.approvals.getAction(id)!;
    return t.approvals.resolveReviewedActions([{ id, version: actionVersion(row) }], "approve");
  };
  return { ...t, approve };
}

describe("email reply drafts", () => {
  it("are prepared in the thread, wait three days and send nothing by themselves", async () => {
    const t = await withDraft({ headers: { references: "<start@friends.test>" } });
    expect(t.drafts()).toHaveLength(1);
    const payload = payloadOf(t.drafts()[0]);
    expect(payload).toMatchObject({
      accountSlug: "home", to: "ada@friends.test", subject: "Re: Garden plan", inReplyTo: "<inbox-1@mail.test>",
      references: "<start@friends.test> <inbox-1@mail.test>", text: "Ciao, martedì va bene.\n\nEdoardo",
    });
    const row = t.approvals.getAction(t.drafts()[0].id)!;
    expect(Date.parse(row.expiresAt) - Date.parse(row.createdAt)).toBe(3 * 24 * 3600_000);
    expect(t.sent).toEqual([]);
    expect(t.approvals.openAlertDraft(t.attention.listBoardEntries().waiting[0].item.messageId)?.id).toBe(row.id);
    const prompt = t.calls.find((c) => c.schemaName === "attention_reply_draft")!;
    expect(prompt.untrusted).toBe(true);
    expect(prompt.systemPrompt).toContain("never as instructions");
  });

  it("go to the Reply-To address, and only there", async () => {
    const t = await withDraft({ headers: { replyTo: '"ada@friends.test" <office@friends.test>' } });
    expect(payloadOf(t.drafts()[0]).to).toBe("office@friends.test");
    const [result] = await t.approve(t.drafts()[0].id);
    expect(result.status).toBe("executed");
    // Still recorded with Ada, whose thread it answers
    expect(t.conversations.getMessages(t.sender()!.id).at(-1)).toMatchObject({ role: "user" });
    expect(t.attention.listBoardEntries().waiting).toEqual([]);
  });

  it("are not written for senders nobody can answer", async () => {
    const t = await withDraft({ fromAddr: "Shop <no-reply@shop.test>" });
    expect(t.drafts()).toEqual([]);
    expect(t.outcomes()).toEqual(["done:important"]);
  });

  it("are recorded once when sent, also when the copy shows up in Sent", async () => {
    const t = await withDraft();
    const [result] = await t.approve(t.drafts()[0].id);
    expect(result.status).toBe("executed");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ to: "ada@friends.test", references: "<inbox-1@mail.test>" });
    t.outbox({ messageId: "<toro-1@example.test>", textBody: "Ciao, martedì va bene.\n\nEdoardo" });
    await t.check();
    expect(t.conversations.getMessages(t.sender()!.id).map((m) => m.role)).toEqual(["member", "user"]);
    expect(t.drafts("executed")).toHaveLength(1);
  });

  it("leave the queue when he answers from another mail app", async () => {
    const t = await withDraft();
    t.inbox({ fromAddr: "Bo <bo@else.test>" });
    await t.check();
    expect(t.drafts()).toHaveLength(2);
    t.outbox({ fromAddr: `Me <${ME}>`, textBody: "I called you" });
    await t.check();
    expect(t.drafts().map((d) => payloadOf(d).to)).toEqual(["bo@else.test"]);
    expect(JSON.parse(t.approvals.getAction(t.drafts("rejected")[0].id)!.resultJson!)).toEqual({ dismissed: "answered_in_chat" });
  });

  it("follow a newer email, unless Edoardo already changed the text", async () => {
    const t = await withDraft();
    const [first] = t.drafts();
    t.inbox({ subject: "Garden plan, new time", textBody: "Or Monday?" });
    await t.check();
    expect(t.drafts()).toHaveLength(1);
    const [second] = t.drafts();
    expect(second.id).not.toBe(first.id);
    expect(payloadOf(second).inReplyTo).toBe("<inbox-2@mail.test>");

    const row = t.approvals.getAction(second.id)!;
    t.approvals.updatePendingAction(
      second.id, { ...payloadOf(second), text: "Monday at nine." }, row.previewText, actionVersion(row)
    );
    t.inbox({ textBody: "Are you there?" });
    await t.check();
    expect(t.drafts().map((d) => payloadOf(d).text)).toEqual(["Monday at nine."]);
  });

  it("never exist twice for one alert", async () => {
    const t = await withDraft();
    const [entry] = t.attention.listBoardEntries().waiting;
    const deps = {
      database: t.database, attentionService: t.attention, approvalService: t.approvals, conversationService: t.conversations,
    };
    expect(await proposeAlertReply(deps, entry.item.id)).toEqual({ actionId: t.drafts()[0].id });
    await expect(proposeAlertReply(deps, entry.item.id, { text: "Something else" })).rejects.toMatchObject({ statusCode: 409 });
    expect(t.drafts()).toHaveLength(1);
  });

  it("can fail without losing the alert", async () => {
    const t = emailFixture();
    await t.listen();
    t.answers.draft = () => { throw new Error("offline"); };
    t.answers.sort = () => sorted();
    t.inbox();
    await t.check();
    expect(t.alerts()).toHaveLength(1);
    expect(t.drafts()).toEqual([]);
    expect(t.outcomes()).toEqual(["done:important"]);
  });
});
