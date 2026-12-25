import type { Context, InlineKeyboard } from "grammy";
import { afterEach, describe, expect, it } from "vitest";
import { AlertsBoardController, type AlertsBoardPort } from "../src/bot/alerts-board.js";
import { proposeAlertReply } from "../src/services/alert-reply.js";
import { actionVersion } from "../src/services/approval.service.js";
import { ChatgptRequestService } from "../src/services/chatgpt-request.service.js";
import { EmailReaderService } from "../src/services/email-reader.service.js";
import type { CodexService } from "../src/services/codex.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.js";
import { emailFixture, ME } from "./email-fixture.js";
import { withOperations } from "./operations-fixture.js";

const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach((fn) => fn()));

type Fixture = ReturnType<typeof emailFixture>;
const textOf = (row: { payload_json: string }) => (JSON.parse(row.payload_json) as { text: string }).text;
const pendingTexts = (t: Fixture) => t.drafts().map(textOf);

async function setup(env: Record<string, string> = {}) {
  const t = emailFixture(env);
  await t.listen();
  let n = 0;
  t.answers.draft = () => `Draft ${++n}`;
  const deps = {
    database: t.database, attentionService: t.attention, approvalService: t.approvals, conversationService: t.conversations,
  };
  const reader = new EmailReaderService({ ...deps, emailService: t.emails });
  const idOf = (messageId: string) =>
    t.database.sqlite.prepare("SELECT id FROM email_cache WHERE message_id = ?").pluck().get(messageId) as string;
  const edit = (id: string, text: string) => {
    const row = t.approvals.getAction(id)!;
    return t.approvals.updatePendingAction(id, { ...JSON.parse(row.payloadJson), text }, row.previewText, actionVersion(row));
  };
  /** A generation that waits until the test lets it finish */
  const hold = () => {
    const { completeStructured } = t.ai;
    const waiting: Array<() => void> = [];
    t.ai.completeStructured = async (params) => {
      if (params.schemaName === "attention_reply_draft") await new Promise<void>((resolve) => waiting.push(resolve));
      return completeStructured(params);
    };
    return waiting;
  };
  return { ...t, deps, reader, idOf, edit, hold };
}

/** The 🔔 board with several messages on screen, as Telegram shows them. */
function telegram(t: Awaited<ReturnType<typeof setup>>) {
  const screens = new Map<number, { html: string; keyboard?: InlineKeyboard }>();
  const port = {
    ownerChatId: () => "42", getPinnedBoardId: () => 1, getDigestMessageId: () => null,
    setPinnedBoardId: () => undefined, pin: async () => true,
    editHtml: async (_chat: unknown, message: number, html: string, keyboard?: InlineKeyboard) => {
      screens.set(message, { html, keyboard });
      return true;
    },
    deleteMessage: async (_chat: unknown, message: number) => void screens.delete(message),
  } as unknown as AlertsBoardPort;
  const board = new AlertsBoardController({
    database: t.database, attentionService: t.attention, conversationService: t.conversations, approvalService: t.approvals,
    reminderService: new MemoryService(t.database).reminders, logger: t.logger, port,
    chatgptRequests: new ChatgptRequestService(t.database, t.approvals, t.conversations, t.emails, t.attention),
  });
  board.start();
  cleanup.push(() => board.stop());
  const toasts: string[] = [];
  const tap = (data: string, message = 1) => board.handleCallback({
    chat: { id: 42 }, from: { id: 42 }, callbackQuery: { data, message: { message_id: message } },
    answerCallbackQuery: async (arg?: { text?: string }) => void (arg?.text && toasts.push(arg.text)),
  } as unknown as Context, 77);
  const buttons = (message = 1) => screens.get(message)!.keyboard!.inline_keyboard.flat().map((b) => b.text);
  const html = (message = 1) => screens.get(message)!.html;
  return { board, tap, toasts, buttons, html };
}

describe("a generated reply replaces the previous one of that sender", () => {
  it("also when Edoardo asked for the first one", async () => {
    const t = await setup({ EMAIL_AUTO_DRAFT: "false" });
    t.inbox();
    await t.check();
    const { actionId } = await t.reader.propose(t.idOf("<inbox-1@mail.test>"));
    t.approvals.trackCard({ chatId: "42", messageId: 5, mode: "delete" }, [actionId]);
    t.inbox({ textBody: "Or Monday?" });
    await t.check();
    const second = await t.reader.propose(t.idOf("<inbox-2@mail.test>"));

    expect(t.drafts().map((d) => d.id)).toEqual([second.actionId]);
    expect(JSON.parse(t.approvals.getAction(actionId)!.resultJson!)).toEqual({ dismissed: "superseded" });
    expect(t.approvals.takeSettledCards()).toEqual([{ chatId: "42", messageId: 5, mode: "delete" }]);
    expect((await t.approvals.approveAction(actionId)).executed).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.alerts()).toHaveLength(1);
  });

  it("in the background too, whoever asked for the first one", async () => {
    const t = await setup();
    t.inbox();
    await t.check();
    t.approvals.rejectAction(t.drafts()[0].id);
    await t.reader.propose(t.idOf("<inbox-1@mail.test>"));
    expect(pendingTexts(t)).toEqual(["Draft 2"]);
    t.inbox({ textBody: "Or Monday?" });
    await t.check();
    expect(pendingTexts(t)).toEqual(["Draft 3"]);
  });

  it("only once the new one exists", async () => {
    const t = await setup();
    t.inbox();
    await t.check();
    const [first] = t.drafts();
    t.answers.draft = () => { throw new Error("offline"); };
    t.inbox({ textBody: "Or Monday?" });
    await t.check();
    expect(t.drafts().map((d) => d.id)).toEqual([first.id]);
    await expect(t.reader.propose(t.idOf("<inbox-2@mail.test>"))).rejects.toThrow("offline");
    expect(t.drafts().map((d) => d.id)).toEqual([first.id]);
    expect(t.alerts()).toHaveLength(1);
  });

  it("but never his own words, another sender's draft or another account's", async () => {
    const t = await setup({ EMAIL_AUTO_DRAFT: "false" });
    t.emails.addAccount({
      slug: "work", emailAddress: "work@example.test", imapHost: "imap.example.test", smtpHost: "smtp.example.test",
      username: "work", password: "x",
    });
    for (const mail of [{}, {}, {}, {}, { fromAddr: "Bo <bo@else.test>" }]) t.inbox(mail);
    await t.emails.syncAccount("home");
    const id = (n: number) => t.idOf(`<inbox-${n}@mail.test>`);
    await t.reader.propose(id(5));
    await t.reader.propose(id(1), "My own words");
    const edited = await t.reader.propose(id(2));
    t.edit(edited.actionId, "Changed by me");
    const work = await t.reader.propose(id(3));
    const row = t.approvals.getAction(work.actionId)!;
    t.database.sqlite.prepare("UPDATE pending_actions SET payload_json = json_set(payload_json, '$.accountSlug', 'work') WHERE id = ?").run(row.id);

    await t.reader.propose(id(4));
    expect(pendingTexts(t).sort()).toEqual(["Changed by me", "Draft 1", "Draft 3", "Draft 4", "My own words"]);
  });

  it("once per overlapping request, and an older request never replaces a later one", async () => {
    const t = await setup({ EMAIL_AUTO_DRAFT: "false" });
    t.inbox();
    t.inbox();
    await t.emails.syncAccount("home");
    const [one, two] = [t.idOf("<inbox-1@mail.test>"), t.idOf("<inbox-2@mail.test>")];
    const waiting = t.hold();
    const early = t.reader.propose(one).then(() => "saved", (err: { statusCode: number }) => err.statusCode);
    const late = [t.reader.propose(two), t.reader.propose(two)];
    waiting[1]();
    waiting[2]();
    const [a, b] = await Promise.all(late);
    expect(a).toEqual(b);
    waiting[0]();
    expect(await early).toBe(409);
    expect(t.drafts().map((d) => d.id)).toEqual([a.actionId]);
  });

  it("not when he edited the old one while the background was writing", async () => {
    const t = await setup();
    t.inbox();
    await t.check();
    const waiting = t.hold();
    t.inbox({ textBody: "Or Monday?" });
    const check = t.check();
    await expect.poll(() => waiting.length).toBe(1);
    t.edit(t.drafts()[0].id, "Changed by me");
    waiting[0]();
    await check;
    expect(pendingTexts(t)).toEqual(["Changed by me"]);
  });
});

describe("the Telegram alert", () => {
  it("drops the preview of a draft a newer email replaced, and keeps the alert", async () => {
    const t = await setup();
    t.inbox();
    await t.check();
    const s = telegram(t);
    const { id } = t.attention.listBoardEntries().waiting[0].item;
    await s.tap(`ai:dr:${id}`);
    expect(s.html()).toContain("Draft 1");
    t.inbox({ textBody: "Or Monday?" });
    await t.check();

    await expect.poll(() => s.html(), { timeout: 3000 }).not.toContain("Draft 1");
    expect(s.html()).toContain("Or Monday?");
    expect(s.buttons()).toContain("✍️ Draft ready");
    await s.tap(`ai:dr:${id}`);
    expect(s.html()).toContain("Draft 2");
  });

  it("saves a redraft as the one draft, so no other surface still offers the old one", async () => {
    const t = await setup();
    t.inbox();
    await t.check();
    const s = telegram(t);
    const { id } = t.attention.listBoardEntries().waiting[0].item;
    await s.tap(`ai:dr:${id}`, 1);
    await s.tap(`ai:o:${id}`, 2);
    await s.tap(`ai:dr:${id}`, 2);
    await s.tap(`ai:dr:${id}`, 1);
    expect(s.html(1)).toContain("Draft 2");
    expect(pendingTexts(t)).toEqual(["Draft 2"]);

    // The other message still shows the old text for a moment: its button must not send it
    await s.tap(`ai:sd:${id}`, 2);
    expect(t.sent).toEqual([]);
    expect(s.html(2)).not.toContain("Draft 1");
    await s.tap(`ai:sd:${id}`, 1);
    expect(t.sent).toMatchObject([{ text: "Draft 2" }]);
    expect(t.drafts()).toEqual([]);
  });

  it("keeps the old draft when the redraft fails, and his edits when it works", async () => {
    const t = await setup();
    t.inbox();
    await t.check();
    const s = telegram(t);
    const { id } = t.attention.listBoardEntries().waiting[0].item;
    await s.tap(`ai:dr:${id}`);
    const { draft } = t.answers;
    t.answers.draft = () => { throw new Error("offline"); };
    await s.tap(`ai:dr:${id}`);
    expect(pendingTexts(t)).toEqual(["Draft 1"]);
    expect(s.buttons()).toContain("✍️ Draft ready");

    t.answers.draft = draft;
    t.edit(t.drafts()[0].id, "Changed by me");
    await s.tap(`ai:dr:${id}`);
    expect(s.html()).toContain("Changed by me");
    await s.tap(`ai:dr:${id}`);
    expect(s.html()).toContain("Draft 2");
    expect(pendingTexts(t)).toEqual(["Changed by me"]);
  });
});

describe("a reply asked for in the bot chat", () => {
  async function chat(env: Record<string, string> = { EMAIL_AUTO_DRAFT: "false" }) {
    const t = await setup(env);
    const registry = new ToolRegistry(withOperations({
      conversationService: t.conversations, memoryService: new MemoryService(t.database), emailService: t.emails,
      codexService: {} as CodexService, approvalService: t.approvals,
    }));
    const turn = (source: ToolExecutionContext["source"] = "brain"): ToolExecutionContext =>
      ({ source, createdPendingActions: [], spawnedCodexTasks: [] });
    const write = async (text: string, over: Record<string, unknown> = {}, ctx = turn()) => {
      const outcome = await registry.invoke("propose_send_email", {
        account_slug: "home", to: "ada@friends.test", subject: "Re: Garden plan", text, in_reply_to: "<inbox-1@mail.test>", ...over,
      }, ctx);
      expect(outcome).toMatchObject({ ok: true });
      return ctx;
    };
    return { ...t, turn, write };
  }

  it("replaces the earlier version and the draft of the alert", async () => {
    const t = await chat({});
    t.inbox();
    await t.check();
    expect(pendingTexts(t)).toEqual(["Draft 1"]);
    const [first] = (await t.write("Tuesday")).createdPendingActions;
    t.approvals.trackCard({ chatId: "42", messageId: 5, mode: "delete" }, [first.id]);
    expect(pendingTexts(t)).toEqual(["Tuesday"]);
    await t.write("Dear Ada, Tuesday");
    expect(pendingTexts(t)).toEqual(["Dear Ada, Tuesday"]);
    expect(t.approvals.takeSettledCards()).toEqual([{ chatId: "42", messageId: 5, mode: "delete" }]);
    // The alert opens the same draft instead of writing another
    const [{ item }] = t.attention.listBoardEntries().waiting;
    expect(await proposeAlertReply(t.deps, item.id)).toEqual({ actionId: t.drafts()[0].id });
    // ... and it leaves when he answers himself
    t.outbox({ fromAddr: `Me <${ME}>`, textBody: "I called you" });
    await t.check();
    expect(t.drafts()).toEqual([]);
  });

  it("works for a sender Toro does not know, and leaves other emails alone", async () => {
    const t = await chat();
    t.inbox();
    t.inbox({ fromAddr: "Bo <bo@else.test>" });
    await t.emails.syncAccount("home");
    await t.write("Hi Bo", { to: "bo@else.test", in_reply_to: "<inbox-2@mail.test>" });
    await t.write("A new subject", { in_reply_to: undefined });
    await t.write("Tuesday");
    await t.write("Tuesday at nine", { in_reply_to: "inbox-1@mail.test" });
    expect(pendingTexts(t).sort()).toEqual(["A new subject", "Hi Bo", "Tuesday at nine"]);
  });

  it("keeps what was asked together, his dictated words and proposals of other clients", async () => {
    const t = await chat();
    t.inbox();
    t.inbox({ textBody: "And the fence?" });
    await t.check();
    await t.write("Dictated", { humanize: false });
    await t.write("From ChatGPT", {}, t.turn("mcp"));
    const ctx = t.turn();
    await t.write("Tuesday", {}, ctx);
    await t.write("Tuesday, better", {}, ctx);
    await t.write("The fence is fine", { in_reply_to: "<inbox-2@mail.test>" }, ctx);
    expect(pendingTexts(t).sort()).toEqual(["Dictated", "From ChatGPT", "The fence is fine", "Tuesday, better"]);
    expect(ctx.createdPendingActions.map((a) => a.status)).toEqual(["pending", "pending"]);
  });
});
