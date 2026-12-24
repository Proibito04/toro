import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bot } from "grammy";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { PendingActionRow } from "../src/db/schema.js";
import { loadConfig } from "../src/config/env.js";
import { createLogger } from "../src/utils/logger.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { AttentionService } from "../src/services/attention.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { TelegramBotService, type TelegramBotDeps } from "../src/bot/telegram.bot.js";
import { TOPIC_BUTTONS } from "../src/bot/topic-keyboards.js";

/** What Telegram's buttons and questions may do with a draft that goes out to someone. */

const OWNER = 42;
const ADA = "393331112222@s.whatsapp.net";
type Button = { text: string; callback_data: string };
interface Call { method: string; payload: Record<string, any> }

let database: ToroDatabase;
let service: TelegramBotService | undefined;
beforeEach(() => { database = createDatabase(":memory:"); });
afterEach(async () => {
  await service?.stop();
  service = undefined;
  database.close();
});

async function setup(deps: Partial<TelegramBotDeps> = {}, env: Record<string, string> = {}) {
  const calls: Call[] = [];
  let messageId = 1000;
  const info = { id: 999, is_bot: true, first_name: "Toro", username: "toro_test_bot" };
  const bot = new Bot("123456:TEST", { botInfo: info as never });
  vi.spyOn(bot, "start").mockResolvedValue(undefined);
  vi.spyOn(bot, "stop").mockResolvedValue(undefined);
  /** Set by a test to refuse some requests. No request leaves the process. */
  const refuse = { when: (_call: Call): string | null => null };
  bot.api.config.use(async (_next, method, payload) => {
    const call = { method, payload: payload as Call["payload"] };
    calls.push(call);
    const description = refuse.when(call);
    if (description) return { ok: false, error_code: 400, description } as never;
    const sends = method === "sendMessage" || method === "sendRichMessage";
    return { ok: true, result: method === "getMe" ? info : sends ? { message_id: ++messageId } : true } as never;
  });

  const config = loadConfig({
    TORO_DB_PATH: ":memory:", TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: String(OWNER), ...env,
  });
  const logger = createLogger("silent");
  const approvals = new ApprovalService(database);
  const conversations = new ConversationService(database);
  const memory = new MemoryService(database);
  const send = vi.fn(async (_payload: Record<string, unknown>): Promise<unknown> => ({ ok: true }));
  approvals.registerHandler("send_whatsapp_message", send);
  const remember = vi.fn(async (): Promise<unknown> => ({ ok: true }));
  approvals.registerHandler("save_memory", remember);
  const ai = { completeStructured: async () => ({ needs_reply: true, kind: "question", summary: "Asks something" }) } as unknown as AiProvider;
  const clock = { now: Date.parse("2026-12-16T10:00:00.000Z") };
  const attention = new AttentionService(config, database, conversations, ai, logger, () => clock.now);
  const brain = vi.fn(async (_input: { text: string }) => ({
    conversationId: "c", reply: "ok", toolCallsExecuted: [], pendingActions: [], pendingGroupId: null,
    spawnedCodexTasks: [], linkRequests: [],
  }));
  service = new TelegramBotService({
    config, database, logger,
    approvalService: approvals, conversationService: conversations, memoryService: memory, attentionService: attention,
    brainService: { handleMessage: brain },
    codexService: { getProjectBySlug: () => null },
    emailService: {},
    telegramUserService: { setIgnoredBotUserId: () => undefined },
    createBot: () => bot,
    ...deps,
  } as unknown as TelegramBotDeps);
  await service.start();

  let update = 0;
  const from = { id: OWNER, is_bot: false, first_name: "Test" };
  const chat = { id: OWNER, type: "private" as const, first_name: "Test" };
  const say = async (text: string, threadId?: number) => {
    calls.length = 0;
    await bot.handleUpdate({ update_id: ++update, message: {
      message_id: ++messageId, date: 1, chat, from, text,
      entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0].length }] : [],
      ...(threadId !== undefined ? { is_topic_message: true, message_thread_id: threadId } : {}),
    } } as never);
  };
  /** `message` is the rest of the message the button sits on, as Telegram sends it back. */
  const tap = async (data: string, id = 500, message: Record<string, unknown> = { text: "x" }) => {
    calls.length = 0;
    await bot.handleUpdate({ update_id: ++update, callback_query: {
      id: "cb", from, chat_instance: "x", data, message: { message_id: id, date: 1, chat, ...message },
    } } as never);
  };
  const textOf = (c: Call): string => c.payload.rich_message?.html ?? c.payload.rich_message?.markdown
    ?? c.payload.text?.html ?? c.payload.text?.markdown ?? c.payload.text ?? "";
  const shown = () => calls.filter((c) => /^(send(Rich)?Message|editMessageText)$/.test(c.method));
  const screen = () => shown().map(textOf).join("\n");
  const buttons = (): Button[] => shown().flatMap((c) => c.payload.reply_markup?.inline_keyboard?.flat() ?? []);
  const draft = (text = "Ciao Ada") => approvals.createPendingAction({
    actionType: "send_whatsapp_message", payload: { jid: ADA, text }, previewText: `Reply on WhatsApp "Ada":\n"${text}"`,
  });
  const note = (title: string) => approvals.createPendingAction({
    actionType: "save_memory", payload: { title }, previewText: title,
  });
  const cards = () => database.sqlite.prepare("SELECT message_id, action_id FROM action_cards ORDER BY rowid").raw().all();
  const inner = service as unknown as {
    sendPendingActionPrompt(chatId: number, action: PendingActionRow): Promise<void>;
    sendGroupedPendingActionsPrompt(chatId: number, groupId: string, actions: PendingActionRow[]): Promise<void>;
  };
  return {
    service, bot, approvals, conversations, memory, attention, clock, send, remember, brain, calls, refuse,
    say, tap, shown, screen, buttons, textOf, draft, note, cards, inner,
  };
}

describe("questions waiting for a text", () => {
  /** Two questions are open one after the other: the text answers the second one only. */
  async function withAlert() {
    const t = await setup();
    const luca = t.conversations.getOrCreateConversation({
      source: "whatsapp", externalId: "393334445555@s.whatsapp.net", chatType: "dm", title: "Luca",
    });
    const { message } = t.conversations.appendMessage({
      conversationId: luca.id, role: "member", senderName: "Luca", content: "Ci sei domani?", sentAt: new Date(t.clock.now).toISOString(),
    });
    t.attention.onIncoming({ platform: "whatsapp", conversation: luca, message, fromMe: false, mentionsMe: false, monitored: false });
    t.clock.now += 10 * 60_000;
    await t.attention.tick();
    return { ...t, alertId: t.attention.listBoardEntries().waiting[0].item.id };
  }

  it("/cancel clears an immediate-send edit only in the current topic, even with no running job", async () => {
    const t = await setup();
    const reply = t.draft();
    const other = t.draft("Another reply");
    await t.tap(`rp_edit:${other.id}`);
    await t.tap(`rp_edit:${reply.id}`, 501, { is_topic_message: true, message_thread_id: 7 });
    await t.say("/cancel", 7);
    await t.say("What's on today?", 7);
    await vi.waitFor(() => expect(t.brain).toHaveBeenCalledOnce());
    expect(t.send).not.toHaveBeenCalled();
    expect(t.approvals.getAction(reply.id)?.status).toBe("pending");
    await t.say("See you soon");
    expect(t.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "See you soon" }), expect.anything());
  });

  it.each(["intro", "force_reply"])("disarms an edit if Telegram refuses the %s", async (part) => {
    const t = await setup();
    const reply = t.draft();
    t.refuse.when = ({ payload }) => payload.reply_markup?.[part === "intro" ? "inline_keyboard" : "force_reply"]
      ? "Prompt refused" : null;
    await t.tap(`rp_edit:${reply.id}`);
    expect(t.screen()).toContain("Prompt refused");
    t.refuse.when = () => null;
    await t.say("What's on today?");
    await vi.waitFor(() => expect(t.brain).toHaveBeenCalledOnce());
    expect(t.send).not.toHaveBeenCalled();
    expect(t.approvals.getAction(reply.id)?.status).toBe("pending");
  });

  it("never sends the new name of a TODO as the reply that was being edited before", async () => {
    const t = await setup();
    const reply = t.draft();
    const todo = t.memory.reminders.create({ title: "Comprare latte" });
    await t.tap(`rp_edit:${reply.id}`);
    await t.tap(`ri:e:${todo.id}`);
    await t.say("Comprare pane");
    expect(t.send).not.toHaveBeenCalled();
    expect(t.approvals.getAction(reply.id)?.status).toBe("pending");
    expect(t.memory.reminders.get(todo.id)?.title).toBe("Comprare pane");
  });

  it("never sends the reply to one person as the reply to another", async () => {
    const t = await withAlert();
    const reply = t.draft();
    await t.tap(`rp_edit:${reply.id}`);
    await t.tap(`ai:rp:${t.alertId}`);
    await t.say("Sì, ci sono");
    expect(t.send).not.toHaveBeenCalled();
    expect(t.approvals.getAction(reply.id)?.status).toBe("pending");
    expect(t.screen()).toContain("Sì, ci sono"); // the preview for Luca, still to confirm
  });

  it("forgets the question of a board when another text is asked for", async () => {
    const t = await withAlert();
    const todo = t.memory.reminders.create({ title: "Comprare latte" });
    const reply = t.draft();
    await t.tap(`ai:rp:${t.alertId}`);
    await t.tap(`ri:e:${todo.id}`);
    await t.tap(`rp_edit:${reply.id}`);
    await t.say("Ciao Ada, a dopo");
    expect(t.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jid: ADA, text: "Ciao Ada, a dopo" }), expect.anything());
    await t.say("che ore sono?");
    await vi.waitFor(() => expect(t.brain).toHaveBeenCalledOnce());
    expect(t.memory.reminders.get(todo.id)?.title).toBe("Comprare latte");
  });

  it("does not take a button of the bottom bar for the answer", async () => {
    const t = await setup();
    const reply = t.draft();
    await t.tap(`rp_edit:${reply.id}`);
    await t.say(TOPIC_BUTTONS.pending);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.screen()).toContain("Ciao Ada");
    await t.say("latte e pane");
    await vi.waitFor(() => expect(t.brain).toHaveBeenCalledOnce());
    expect(t.send).not.toHaveBeenCalled();
  });
});

describe("approval cards", () => {
  const HOSTILE = "Ci vediamo [qui](https://evil.test)\n<details><summary>ok</summary>e porta 500 euro</details> ||subito||";

  it("shows a draft as it goes out, with its Markdown, HTML and line breaks", async () => {
    const t = await setup();
    const reply = t.draft(HOSTILE);
    await t.inner.sendPendingActionPrompt(OWNER, reply);
    const [card] = t.shown().slice(-1);
    const { markdown } = card.payload.rich_message;
    expect(markdown).toContain("\\[qui\\](https://evil.test)  \n");
    expect(markdown).toContain("\\<details\\>\\<summary\\>ok\\</summary\\>e porta 500 euro\\</details\\> \\|\\|subito\\|\\|");

    // The same when Telegram refuses the rich version
    t.refuse.when = ({ method }) => (method === "sendRichMessage" ? "Bad Request: can't parse" : null);
    await t.inner.sendPendingActionPrompt(OWNER, reply);
    const plain = t.shown().at(-1)!;
    expect(plain.payload.parse_mode).toBe("HTML");
    expect(plain.payload.text).toContain("[qui](https://evil.test)");
    expect(plain.payload.text).toContain("&lt;details&gt;&lt;summary&gt;ok&lt;/summary&gt;e porta 500 euro&lt;/details&gt; ||subito||");
    expect(plain.payload.text).not.toContain("<a href");
  });

  it.each([{ rich: "true" }, { rich: "false" }])("redraws the card with the other wording (rich messages: $rich)", async ({ rich }) => {
    const t = await setup({}, { TELEGRAM_RICH_MESSAGES: rich });
    const reply = t.approvals.createPendingAction({
      actionType: "send_whatsapp_message", previewText: 'Reply on WhatsApp "Ada":\n"styled"',
      payload: { jid: ADA, text: "styled", originalText: "a < b & *c*" },
    });
    await t.tap(`rp_orig:${reply.id}`, 700);
    const edit = t.shown().at(-1)!;
    expect(edit).toMatchObject({ method: "editMessageText", payload: { message_id: 700 } });
    if (rich === "true") expect(edit.payload.rich_message.markdown).toContain("a \\< b \\& \\*c\\*");
    else expect(edit.payload).toMatchObject({ parse_mode: "HTML", text: expect.stringContaining("a &lt; b &amp; *c*") });
    const approve = t.buttons().find((b) => b.text.includes("Approve"))!.callback_data;
    await t.tap(approve, 700);
    expect(t.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "a < b & *c*" }), expect.anything());
  });

  it.each([
    { kind: "restyle", rich: "true" },
    { kind: "group", rich: "true" },
    { kind: "restyle", rich: "false" },
  ])("replaces an oversized $kind card with the full draft and one keyboard (rich: $rich)", async ({ kind, rich }) => {
    const text = "a".repeat(rich === "true" ? 31_000 : 5_000) + "END";
    const t = await setup({
      messageHumanizer: { humanize: async () => ({ text, changed: true }) } as unknown as TelegramBotDeps["messageHumanizer"],
    }, { TELEGRAM_RICH_MESSAGES: rich });
    const reply = t.draft();
    let callback = `rp_restyle:${reply.id}`;
    if (kind === "group") {
      const note = t.note("Fence is blue");
      const groupId = t.approvals.assignGroupToActions([note.id, reply.id]);
      await t.inner.sendGroupedPendingActionsPrompt(OWNER, groupId, t.approvals.listGroupActions(groupId));
      t.approvals.updatePendingAction(reply.id, { jid: ADA, text }, text);
      callback = `act_no:${note.id}`;
    } else {
      await t.inner.sendPendingActionPrompt(OWNER, reply);
    }
    const [[card]] = t.cards() as Array<[number, string]>;
    await t.tap(callback, card, {
      is_topic_message: true, message_thread_id: 7, reply_markup: t.shown().at(-1)!.payload.reply_markup,
    });
    const chunks = t.shown();
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map(t.textOf).join("")).toContain(text);
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({ method: rich === "true" ? "sendRichMessage" : "sendMessage", payload: { message_thread_id: 7 } });
      if (chunk !== chunks.at(-1)) expect(chunk.payload.reply_markup).toBeUndefined();
    }
    expect(t.buttons().some((b) => b.callback_data.startsWith(`act_ok:${reply.id}:`))).toBe(true);
    expect(t.calls).toContainEqual(expect.objectContaining({
      method: "editMessageReplyMarkup",
      payload: expect.objectContaining({ message_id: card, reply_markup: { inline_keyboard: [] } }),
    }));
    expect(t.cards()).toHaveLength(chunks.length);
    expect(t.cards()).not.toContainEqual([card, reply.id]);
  });

  it("keeps the other proposals of a shared card within reach after one is decided", async () => {
    const t = await setup();
    const [first, second, third] = [t.note("Fence is blue"), t.note("Gate is red"), t.note("Roof is grey")];
    const groupId = t.approvals.assignGroupToActions([first.id, second.id, third.id]);
    await t.inner.sendGroupedPendingActionsPrompt(OWNER, groupId, t.approvals.listGroupActions(groupId));
    const { reply_markup } = t.shown().at(-1)!.payload;
    const [[card]] = t.cards() as Array<[number, string]>;
    const buttonOf = (id: string) => t.buttons().find((b) => b.callback_data.startsWith(`act_ok:${id}`))!.callback_data;

    await t.tap(buttonOf(first.id), card, { text: "Card", reply_markup });
    expect(t.approvals.getAction(first.id)?.status).toBe("executed");
    const edit = t.shown().at(-1)!;
    expect(edit).toMatchObject({ method: "editMessageText", payload: { message_id: card } });
    expect(t.screen()).toContain("Approved & executed");
    expect(t.screen()).not.toContain("Fence is blue");
    expect(t.cards()).toEqual([[card, second.id], [card, third.id]]);

    await t.tap(`act_no:${second.id}`, card, { text: "Card", reply_markup: edit.payload.reply_markup });
    const last = t.shown().at(-1)!;
    expect(t.cards()).toEqual([[card, third.id]]);
    await t.tap(buttonOf(third.id), card, { text: "Card", reply_markup: last.payload.reply_markup });
    expect(t.shown().at(-1)!.payload.reply_markup.inline_keyboard).toEqual([]);
    expect(t.cards()).toEqual([]);
    expect([first, second, third].map(({ id }) => t.approvals.getAction(id)?.status)).toEqual(["executed", "rejected", "executed"]);
  });

  it("shows the new draft when Approve All was tapped for an older one", async () => {
    const t = await setup();
    const reply = t.draft("Old words");
    const groupId = t.approvals.assignGroupToActions([reply.id, t.note("Fence is blue").id]);
    await t.inner.sendGroupedPendingActionsPrompt(OWNER, groupId, t.approvals.listGroupActions(groupId));
    const { reply_markup } = t.shown().at(-1)!.payload;
    const [[card]] = t.cards() as Array<[number, string]>;
    const all = () => t.buttons().find((b) => b.callback_data.startsWith("grp_all:"))!.callback_data;
    const old = all();
    t.approvals.updatePendingAction(reply.id, { jid: ADA, text: "New words" }, "New words");

    await t.tap(old, card, { text: "Card", reply_markup });
    expect(t.send).not.toHaveBeenCalled();
    expect(t.remember).not.toHaveBeenCalled();
    expect(t.screen()).toContain("New words");
    expect(t.cards()).toHaveLength(2); // taken down later if someone else decides it
    await t.tap(all(), card, { text: "Card", reply_markup });
    expect(t.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "New words" }), expect.anything());
    expect(t.remember).toHaveBeenCalledOnce();
  });

  it("sends one neutral triage error without stale content, provider details or controls", async () => {
    const t = await setup();
    const chat = t.conversations.getOrCreateConversation({ source: "whatsapp", externalId: ADA, chatType: "group", title: "*Casa*" });
    const { message } = t.conversations.appendMessage({ conversationId: chat.id, role: "member", content: "stale question" });
    const { groupId, actions } = t.approvals.createActionBatch([
      { actionType: "save_memory", payload: {}, previewText: "stale proposal" },
    ]);
    t.calls.length = 0;
    await t.service.sendTriageNotification({
      verdict: "error", project: { slug: "home" }, conversation: chat, summary: "stale summary", reason: "raw provider trace",
      groupId, actions, messageCount: 1, windowStartedAt: "", replyMessage: message, attentionItemId: "stale",
    } as never);
    expect(t.shown()).toHaveLength(1);
    expect(t.screen()).toBe('**Smart triage failed after 3 attempts** in "\\*Casa\\*" [home]\n\nPlease check the chat manually.');
    expect(t.shown()[0].payload.reply_markup).toBeUndefined();
    expect(t.cards()).toEqual([]);
  });

  it("saves from a triage card only what the card showed", async () => {
    const t = await setup();
    const { groupId, actions } = t.approvals.createActionBatch([
      { actionType: "save_memory", payload: { title: "Fence is blue" }, previewText: "Fence is blue" },
    ]);
    const chat = t.conversations.getOrCreateConversation({ source: "whatsapp", externalId: ADA, chatType: "group", title: "*Casa*" });
    await t.service.sendTriageNotification({
      verdict: "propose_actions", project: { slug: "home" }, conversation: chat, summary: "The fence", reason: "", groupId, actions,
      messageCount: 1, windowStartedAt: "", replyMessage: null, attentionItemId: null,
    } as never);
    expect(t.screen()).toContain('in "\\*Casa\\*"');
    const approve = t.buttons().find((b) => b.callback_data.startsWith("grp_info:"))!.callback_data;
    expect(Buffer.byteLength(approve)).toBeLessThanOrEqual(64);
    const [[card]] = t.cards() as Array<[number, string]>;

    t.approvals.updatePendingAction(actions[0].id, { title: "Fence is red" }, "Fence is red");
    await t.tap(approve, card);
    expect(t.remember).not.toHaveBeenCalled();
    expect(t.approvals.getAction(actions[0].id)?.status).toBe("pending");
    expect(t.cards()).toHaveLength(1);
    t.approvals.updatePendingAction(actions[0].id, { title: "Fence is blue" }, "Fence is blue");
    await t.tap(approve, card);
    expect(t.remember).toHaveBeenCalledOnce();
  });

  it("says why an approved action failed, and still what it was", async () => {
    const t = await setup();
    t.send.mockRejectedValueOnce(new Error("WhatsApp is not connected"));
    const reply = t.draft("Ciao *Ada*");
    // Telegram gives a rich message back as blocks, without a text
    const blocks = [
      { type: "paragraph", text: [{ type: "bold", text: "⏳ Send WhatsApp Message" }] },
      { type: "blockquote", blocks: [{ type: "paragraph", text: "Ciao *Ada*" }] },
      { type: "paragraph", text: { type: "italic", text: "(Tap a button or reply naturally in chat.)" } },
    ];
    await t.tap(`act_ok:${reply.id}`, 700, { rich_message: { blocks } });
    expect(t.screen()).toContain("**Failed:** WhatsApp is not connected");
    expect(t.screen()).toContain("Ciao \\*Ada\\*");
    expect(t.screen()).not.toContain("Tap a button");
    await t.tap(`act_ok:${reply.id}`, 700, { rich_message: { blocks } });
    expect(t.screen()).toContain("Already failed");
    expect(t.send).toHaveBeenCalledOnce();
  });
});

it("opens the full proposal before deciding from an abbreviated Jobs preview", async () => {
  const t = await setup();
  const text = "a".repeat(150) + "END";
  const draft = t.draft(text);
  await t.say("/jobs");
  const review = t.buttons().find(b => b.callback_data === `jobs:review:${draft.id}`);
  expect(review).toBeDefined();
  expect(t.buttons().some(b => b.callback_data.startsWith("jobs:ok:"))).toBe(false);
  for (const data of [review!.callback_data, `jobs:ok:${draft.id}`]) {
    await t.tap(data);
    expect(t.screen()).toContain(text);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.approvals.getAction(draft.id)?.status).toBe("pending");
  }
  const approve = t.buttons().find(b => b.callback_data.startsWith(`act_ok:${draft.id}:`));
  expect(approve).toBeDefined();
  await t.tap(approve!.callback_data);
  expect(t.send).toHaveBeenCalledOnce();
});
