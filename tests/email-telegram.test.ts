import type { Context, InlineKeyboard } from "grammy";
import { describe, expect, it } from "vitest";
import { AlertsBoardController, type AlertsBoardPort } from "../src/bot/alerts-board.js";
import { ChatgptRequestService } from "../src/services/chatgpt-request.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { emailFixture } from "./email-fixture.js";

async function setup() {
  const t = emailFixture();
  await t.listen();
  t.inbox({ headers: { replyTo: "office@friends.test" } });
  await t.check();
  const screen = { html: "", keyboard: undefined as InlineKeyboard | undefined };
  const port = {
    ownerChatId: () => "42", getPinnedBoardId: () => null,
    editHtml: async (_chat: unknown, _message: unknown, html: string, keyboard?: InlineKeyboard) => {
      Object.assign(screen, { html, keyboard });
      return true;
    },
    deleteMessage: async () => undefined,
  } as unknown as AlertsBoardPort;
  const board = new AlertsBoardController({
    database: t.database,
    attentionService: t.attention, conversationService: t.conversations, approvalService: t.approvals,
    reminderService: new MemoryService(t.database).reminders, logger: t.logger, port,
    chatgptRequests: new ChatgptRequestService(t.database, t.approvals, t.conversations, t.emails, t.attention),
  });
  const toasts: string[] = [];
  const tap = (data: string) => board.handleCallback({
    chat: { id: 42 }, from: { id: 42 }, callbackQuery: { data, message: { message_id: 7 } },
    answerCallbackQuery: async (arg?: { text?: string }) => void (arg?.text && toasts.push(arg.text)),
  } as unknown as Context, 77);
  const buttons = () => screen.keyboard!.inline_keyboard.flat();
  const id = t.attention.listBoardEntries().waiting[0].item.id;
  return { ...t, screen, tap, buttons, toasts, id };
}

describe("email alerts in Telegram", () => {
  it("show the prepared draft and where it goes, and send only on his tap", async () => {
    const t = await setup();
    const drafted = () => t.calls.filter((c) => c.schemaName === "attention_reply_draft").length;
    await t.tap(`ai:o:${t.id}`);
    expect(t.screen.html).toContain("Email");
    expect(t.buttons().map((b) => b.text)).toEqual(expect.arrayContaining(["✍️ Draft ready", "🤖 Ask ChatGPT"]));
    expect(drafted()).toBe(1);

    await t.tap(`ai:dr:${t.id}`);
    expect(drafted()).toBe(1); // the one the listener prepared
    expect(t.screen.html).toContain("martedì va bene");
    expect(t.screen.html).toContain("To office@friends.test · Garden plan");
    expect(t.sent).toEqual([]);

    await t.tap(`ai:sd:${t.id}`);
    expect(t.sent).toMatchObject([{ to: "office@friends.test", subject: "Re: Garden plan", inReplyTo: "<inbox-1@mail.test>" }]);
    expect(t.attention.listBoardEntries().waiting).toEqual([]);
    expect(t.drafts()).toEqual([]);
  });

  it("open ChatGPT in two taps and show its text afterwards", async () => {
    const t = await setup();
    await t.tap(`ai:o:${t.id}`);
    await t.tap(`ai:gpt:${t.id}`);
    const open = t.buttons().find((b) => "url" in b) as { url: string };
    const requestId = /req_[0-9a-f]+/.exec(decodeURIComponent(open.url))![0];
    new ChatgptRequestService(t.database, t.approvals, t.conversations, t.emails).submit(requestId, "Friday at nine.");
    await t.tap(`ai:o:${t.id}`);
    await t.tap(`ai:dr:${t.id}`);
    expect(t.screen.html).toContain("Friday at nine.");

    t.attention.dismiss(t.id);
    await t.tap(`ai:gpt:${t.id}`);
    expect(t.toasts).toEqual(["Already handled"]);
  });
});
