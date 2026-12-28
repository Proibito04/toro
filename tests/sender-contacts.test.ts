import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { AttentionService, type AttentionNotification } from "../src/services/attention.service.js";
import { ChatContextService, type ContextNotification } from "../src/services/chat-context.service.js";
import { CodexService } from "../src/services/codex.service.js";
import type { ContactItem } from "../src/services/contact.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { ImportanceRulesStore } from "../src/services/importance-rules.js";
import { MemoryService } from "../src/services/memory.service.js";
import { ReminderReaderService } from "../src/services/reminder-reader.service.js";
import { SenderContactService } from "../src/services/sender-contact.service.js";
import { TelegramUserService } from "../src/services/telegram-user.service.js";
import { TriageQueueStore } from "../src/services/triage-queue.js";
import { TriageService } from "../src/services/triage.service.js";
import { WhatsAppService } from "../src/services/whatsapp.service.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const logger = createLogger("silent");
const alice = {
  id: "/book/a.vcf", fullName: "Alice Rossi", organization: "Studio",
  phones: [{ value: "+39 (347) 111-2233", types: [] }, { value: "00393471112233", types: [] }],
  note: "PRIVATE NOTE", birthday: "1995-01-11", addresses: ["PRIVATE ADDRESS"],
  emails: [{ value: "private@example.org", types: [] }], uid: "a", addressBook: "Book",
  givenName: "Alice", familyName: "Rossi",
};
const bob = { ...alice, id: "/book/b.vcf", fullName: "Bob", uid: "b", organization: "", phones: [{ value: "+39 333 1234567", types: [] }] };
const saved = { id: alice.id, name: "Alice Rossi", organization: "Studio" };
const phoneJid = "393471112233@s.whatsapp.net";
const bobJid = "393331234567@s.whatsapp.net";
const lid = "999123456789@lid";
const start = Date.parse("2026-12-17T15:00:00Z");
const member = (senderId: string) => ({ senderId, role: "member" as const });

let db: ToroDatabase;
beforeEach(() => { db = createDatabase(":memory:"); });
afterEach(() => db.close());

async function setup(vip = "") {
  const config = loadConfig({
    TORO_DB_PATH: ":memory:", ATTENTION_VIP_WHATSAPP: vip, ATTENTION_BURST_MS: "1000",
    ATTENTION_FOLLOWUP_MINUTES: "60", CONTEXT_IDLE_MS: "0", CONTEXT_MIN_INTERVAL_MS: "0",
  });
  const cards = vi.fn(async (): Promise<ContactItem[]> => [alice, bob]);
  const senders = new SenderContactService(db, { allContacts: cards }, logger);
  await senders.refresh();
  const conversations = new ConversationService(db, senders);
  const memory = new MemoryService(db, senders);
  const approval = new ApprovalService(db);
  const codex = new CodexService(db, conversations, config, logger);
  const complete = vi.fn(async (_params: StructuredCompletionParams): Promise<unknown> => ({
    needs_reply: true, kind: "question", summary: "Can you call?",
  }));
  const ai = { name: "mock", completeStructured: complete } as unknown as AiProvider;
  let clock = start;
  const attention = new AttentionService(config, db, conversations, ai, logger, () => clock);
  const alerts: AttentionNotification[] = [];
  attention.setNotifier(async (a) => { alerts.push(a); });
  const triage = new TriageService(config, ai, conversations, memory, codex, approval, logger, new TriageQueueStore(db, 10000));
  const wa = new WhatsAppService(config, conversations, triage, logger, attention);
  const tg = new TelegramUserService(config, db, conversations, triage, logger, attention);
  const context = new ChatContextService(config, db, conversations, ai, approval, new ImportanceRulesStore(db), logger, attention, () => clock);
  const registry = new ToolRegistry(withOperations({
    conversationService: conversations, approvalService: approval, memoryService: memory,
    codexService: codex, emailService: new EmailService(db, approval, logger), reminderReader: new ReminderReaderService(db),
  }));
  const call = (name: string, args: Record<string, unknown>) => registry.invoke(name, args,
    { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] });
  const tick = async (ms: number) => { clock = start + ms; await attention.tick(); };
  return { cards, senders, conversations, memory, approval, codex, complete, attention, alerts, triage, wa, tg, context, call, tick };
}

describe("CardDAV sender associations", () => {
  it("uses only unique whole numbers, including across address books, and never promotes unrelated IDs or outgoing messages", async () => {
    const { senders, cards } = await setup();
    expect(senders.resolve("whatsapp", member("393471112233:5@s.whatsapp.net"))).toEqual(saved);
    expect(senders.resolve("whatsapp", member("3471112233@s.whatsapp.net"))).toBeUndefined();
    expect(senders.resolve("whatsapp", member("393471112233@lid"))).toBeUndefined();
    expect(senders.resolve("whatsapp", member("393471112233@g.us"))).toBeUndefined();
    expect(senders.resolve("telegram_user", member("393471112233"))).toBeUndefined();
    expect(senders.resolve("whatsapp", { role: "user", senderId: phoneJid })).toBeUndefined();
    expect(senders.resolve("telegram_bot", member(phoneJid))).toBeUndefined();
    expect(cards).toHaveBeenCalledTimes(1);

    cards.mockResolvedValueOnce([alice, { ...bob, phones: alice.phones, addressBook: "Shared" }]);
    await senders.refresh();
    expect(senders.resolve("whatsapp", member(phoneJid))).toBeUndefined();
    cards.mockResolvedValueOnce([{ ...alice, fullName: "Alice Verdi" }]);
    await senders.refresh();
    cards.mockRejectedValueOnce(new Error("offline"));
    await senders.refresh();
    expect(senders.resolve("whatsapp", member(phoneJid))?.name).toBe("Alice Verdi");
    cards.mockResolvedValueOnce([]);
    await senders.refresh();
    expect(senders.resolve("whatsapp", member(phoneJid))).toBeUndefined();
  });

  it("uses the participant's alternate JID, preserves the real message and resolves local LIDs after reconnect", async () => {
    const { wa, conversations, senders, call } = await setup();
    const group = "170@g.us";
    const key = { remoteJid: group, remoteJidAlt: bobJid, participant: lid, participantAlt: phoneJid, id: "g1" };
    expect(wa.ingestMessage({ key, pushName: "A", message: { conversation: "Invoice" } }, false)).toBe(true);
    expect(wa.ingestMessage({ key, message: { conversation: "Duplicate" } }, false)).toBe(false);
    const chat = conversations.getConversationByExternalId("whatsapp", group)!;
    expect(conversations.getMessages(chat.id)).toEqual([
      expect.objectContaining({ senderName: "A", senderId: lid, contact: saved, metadataJson: null, content: "Invoice" }),
    ]);
    expect(conversations.searchConversations("Invoice")[0].contact).toEqual(saved);
    expect(wa.readChatByQuery(group).messages[0].contact).toEqual(saved);
    expect(await call("read_whatsapp_chat", { chat_query: group })).toMatchObject({ data: { messages: [{ contact: saved }] } });

    const unknown = "123456789@lid";
    wa.ingestMessage({ key: { remoteJid: unknown, id: "d1" }, pushName: alice.fullName, message: { conversation: "Hi" } }, false);
    expect(wa.readChatByQuery(unknown).messages[0].contact).toBeUndefined();
    const socket = { signalRepository: { lidMapping: { getPNsForLIDs: vi.fn(async () => [{ lid: unknown, pn: "393471112233:0@s.whatsapp.net" }]) } } };
    Object.assign(wa, { sock: socket });
    await wa["resolveLids"](socket as never, senders.whatsappLids());
    expect(wa.readChatByQuery(unknown).messages[0].contact).toEqual(saved);
    expect(JSON.stringify(db.sqlite.prepare("SELECT * FROM sender_contacts").all())).not.toContain("393471112233");
    conversations.excludeChat(chat.id);
    expect(wa.ingestMessage({ key: { ...key, participantAlt: bobJid, id: "g2" }, message: { conversation: "No" } }, true)).toBe(false);
    expect(senders.resolve("whatsapp", member(lid))).toBeUndefined();
    expect(senders.resolve("whatsapp", member(unknown))).toEqual(saved);
  });

  it("uses visible Telegram user phones in history and live messages, ignoring bots, channel identities and own messages", async () => {
    const { conversations, tg } = await setup();
    const person = { id: 17, phone: "393471112233", firstName: "A", className: "User" };
    const chat = { title: "Work", className: "Chat" };
    const message = (id: number, sender: object, out = false) => ({
      id, message: "Hello", chatId: -40, out, getSender: async () => sender, getChat: async () => chat,
    });
    Object.assign(tg, { connected: true, client: {
      getEntity: async () => chat,
      getMessages: async () => [message(2, { ...person, id: 18, bot: true }), message(1, person)],
    } });
    const { conversationId } = await tg.syncChatHistory("-40");
    expect(conversations.getMessages(conversationId).find((m) => m.externalMsgId === "1")?.contact).toEqual(saved);
    for (const msg of [message(3, { ...person, className: "Channel" }), message(4, person, true), message(5, { ...person, id: 19 })]) {
      await tg["handleIncomingMessage"]({ message: msg } as never);
    }
    const rows = conversations.getMessages(conversationId);
    expect(rows.filter((m) => m.contact).map((m) => m.externalMsgId).sort()).toEqual(["1", "5"]);
    expect(rows.some((m) => m.metadataJson?.includes(person.phone))).toBe(false);
  });

  it("lets the owner link, override, disable and restore matches per platform sender across chats and restarts", async () => {
    const { conversations, call, cards, senders } = await setup();
    const dm = conversations.getOrCreateConversation({ source: "telegram_user", externalId: "123" });
    const group = conversations.getOrCreateConversation({ source: "telegram_user", externalId: "-4", chatType: "group" });
    const incoming = (conversationId: string) => conversations.appendMessage({
      conversationId, ...member("123"), senderName: "Alias", content: "Confirm tomorrow",
    }).message;
    const one = incoming(dm.id);
    const two = incoming(group.id);
    const own = conversations.appendMessage({ conversationId: dm.id, role: "user", senderId: "123", content: "Yes" }).message;
    const manual = { message_id: one.id, mode: "manual", contact_id: alice.id };
    expect((await call("set_sender_contact", { ...manual, contact_id: "missing" })).ok).toBe(false);
    expect((await call("set_sender_contact", { ...manual, message_id: own.id })).ok).toBe(false);
    expect(await call("set_sender_contact", manual)).toMatchObject({ ok: true, data: { contact: saved } });
    senders.observePhone("telegram_user", two, "393331234567");
    expect(conversations.getMessage(two.id)).toMatchObject({ contact: saved, senderName: "Alias" });
    const restart = new SenderContactService(db, { allContacts: cards }, logger);
    await restart.refresh();
    expect(restart.resolve("telegram_user", one)).toEqual(saved);
    expect(restart.resolve("whatsapp", member("123@lid"))).toBeUndefined();
    expect(await call("set_sender_contact", { message_id: one.id, mode: "off" })).toMatchObject({ data: { contact: null } });
    expect(conversations.getMessage(two.id)?.contact).toBeUndefined();
    expect(await call("set_sender_contact", { message_id: one.id, mode: "auto" })).toMatchObject({ data: { contact: { name: "Bob" } } });
    conversations.excludeChat(dm.id);
    expect((await call("set_sender_contact", manual)).ok).toBe(false);
  });

  it("retrieves a person's incoming messages across both apps with the chat context kept distinct", async () => {
    const { conversations, context, senders, call } = await setup();
    const dm = conversations.getOrCreateConversation({ source: "telegram_user", externalId: "123" });
    const group = conversations.getOrCreateConversation({ source: "whatsapp", externalId: "1@g.us", chatType: "group" });
    senders.setLink("telegram_user", member("123"), "manual", alice.id);
    const send = (conversationId: string, senderId: string, n: number, role: "member" | "user" = "member") =>
      conversations.appendMessage({ conversationId, role, senderId, senderName: "A", content: "Message " + n,
        sentAt: new Date(start + n).toISOString() });
    send(dm.id, "123", 1);
    send(group.id, phoneJid, 2);
    send(group.id, bobJid, 3);
    send(group.id, phoneJid, 4, "user");
    const lookup = () => call("get_contact_messages", { contact_id: alice.id, limit: 2 });
    expect(await lookup()).toMatchObject({ data: [
      { source: "whatsapp", conversationId: group.id, contact: saved, content: "Message 2" },
      { source: "telegram_user", conversationId: dm.id, contact: saved, content: "Message 1" },
    ] });
    expect(context.getContext(dm.id)?.contact).toEqual(saved);
    expect(context.getContext(group.id)?.contact).toBeUndefined();
    conversations.excludeChat(dm.id);
    expect(context.getContext(dm.id)?.contact).toBeUndefined();
    expect(await lookup()).toMatchObject({ data: [{ source: "whatsapp" }] });
  });

  it("drops a phone key only when the last chat is cleared and keeps manual choices", async () => {
    const { conversations, senders } = await setup();
    const chats = ["1@g.us", "2@g.us"].map((externalId) =>
      conversations.getOrCreateConversation({ source: "whatsapp", externalId, chatType: "group" })
    );
    for (const chat of chats) {
      conversations.appendMessage({ ...member(lid), conversationId: chat.id, content: "Hi" });
    }
    senders.observePhone("whatsapp", member(lid), "393471112233");
    conversations.excludeChat(chats[0].id);
    expect(senders.resolve("whatsapp", member(lid))).toEqual(saved);
    senders.setLink("whatsapp", member(lid), "manual", bob.id);
    conversations.excludeChat(chats[1].id);
    expect(senders.resolve("whatsapp", member(lid))?.name).toBe("Bob");
    expect(db.sqlite.prepare("SELECT phone_key FROM sender_contacts").get()).toEqual({ phone_key: null });
  });
});

describe("contact context in alerts and reminders", () => {
  it("adds a current name to legacy DM reminders without rewriting them or guessing a group sender", async () => {
    const { conversations, memory, senders } = await setup();
    const dm = conversations.getOrCreateConversation({ source: "whatsapp", externalId: lid, title: "Alias" });
    const group = conversations.getOrCreateConversation({ source: "whatsapp", externalId: "2@g.us", chatType: "group", title: "Group" });
    const task = { title: "Call", source: "whatsapp" as const, sourceLabel: "WhatsApp · Alias", dueAt: new Date(start).toISOString() };
    const old = memory.reminders.create({ ...task, sourceConversationId: dm.id });
    const other = memory.reminders.create({ ...task, sourceConversationId: group.id });
    const beforeSourceLabels = memory.reminders.create({ title: "Coffee", sourceConversationId: dm.id });
    senders.observePhone("whatsapp", member(lid), "393471112233");
    expect(memory.reminders.getDue(new Date(start).toISOString()).find((r) => r.id === old.id))
      .toMatchObject({ contactId: alice.id, sourceLabel: "WhatsApp · Alice Rossi (Studio)", sourceMessageId: null });
    expect(memory.reminders.get(other.id)?.contactId).toBeNull();
    expect(memory.reminders.get(beforeSourceLabels.id)).toMatchObject({ source: "me", contactId: alice.id });
    expect(memory.reminders.list({ contactId: alice.id })).toHaveLength(2);
    expect(db.sqlite.prepare("SELECT source_label, contact_id FROM reminders WHERE id = ?").get(old.id))
      .toEqual({ source_label: task.sourceLabel, contact_id: null });
    senders.setLink("whatsapp", member(lid), "manual", bob.id);
    expect(memory.reminders.list({ query: "Bob" }).map((r) => r.id)).toContain(old.id);
    expect(memory.reminders.list({ contactId: alice.id })).toHaveLength(0);
    senders.setLink("whatsapp", member(lid), "off");
    expect(memory.reminders.get(old.id)?.sourceLabel).toBe(task.sourceLabel);
  });

  it("uses the original requester throughout a burst and follow-ups, even when another participant speaks last", async () => {
    const { conversations, attention, tick, alerts, complete } = await setup();
    const chat = conversations.getOrCreateConversation({ source: "whatsapp", externalId: "4@g.us", title: "Work", chatType: "group" });
    const first = conversations.appendMessage({
      conversationId: chat.id, ...member(phoneJid), content: "Can you call?", senderName: "A", sentAt: new Date(start).toISOString(),
    }).message;
    attention.onIncoming({ platform: "whatsapp", conversation: chat, message: first, fromMe: false, mentionsMe: true, monitored: false });
    conversations.appendMessage({
      conversationId: chat.id, ...member(bobJid), content: "Hi", senderName: "B", sentAt: new Date(start + 500).toISOString(),
    });
    await tick(1000);
    expect(alerts[0].senderName).toBe("Alice Rossi (Studio)");
    expect(alerts[0].messages.map((m) => m.senderName)).toEqual(["Alice Rossi (Studio)", "Bob"]);
    const prompt = complete.mock.calls[0][0].userPrompt;
    expect(prompt).toContain("Alice Rossi (Studio)");
    expect(prompt).not.toMatch(/PRIVATE|private@example|393471112233|a\.vcf/);
    await tick(3600_000);
    expect(alerts[1]).toMatchObject({ kind: "followup", senderName: "Alice Rossi (Studio)", messages: [{ content: "Can you call?" }] });
  });

  it("recognizes VIPs by their saved name when the WhatsApp profile has only a nickname", async () => {
    const { wa, tick, alerts, complete } = await setup("Alice Rossi");
    wa.ingestMessage({
      key: { remoteJid: lid, remoteJidAlt: phoneJid, id: "dm" }, pushName: "A",
      messageTimestamp: start / 1000, message: { conversation: "Hi!" },
    }, true);
    await tick(1000);
    expect(alerts[0]).toMatchObject({ reason: "vip", senderName: "Alice Rossi (Studio)" });
    expect(complete).not.toHaveBeenCalled();
  });

  it("ties context reminders to their own incoming message, preserving approval and retention rules", async () => {
    const { conversations, context, complete, approval, memory, call } = await setup();
    const chat = conversations.getOrCreateConversation({ source: "whatsapp", chatType: "group", externalId: "402@g.us", title: "Team" });
    const say = (id: string, n: number, role: "member" | "user" = "member") =>
      conversations.appendMessage({
        conversationId: chat.id, role, senderId: id, senderName: "Nickname",
        content: "Message " + n, sentAt: new Date(start - 5000 + n).toISOString(),
      }).message;
    const one = say(phoneJid, 1);
    const two = say(bobJid, 2);
    say(phoneJid, 3, "user");
    const notes: ContextNotification[] = [];
    context.setNotifier(async (n) => { notes.push(n); });
    complete.mockResolvedValueOnce({ chats: [{
      chat: "C1", context: "Context", alerts: [{ text: "Call", needs_reply: true, message_number: 2 }],
      reminders: [1, 2, 3, 42].map((n) => ({ title: "Task " + n, due_at: "2026-12-19T13:00Z", notes: "", message_number: n })),
    }] });
    await context.refreshChat(chat.id);
    expect(complete.mock.calls[0][0].userPrompt).toContain("Alice Rossi (Studio)");
    expect(notes[0].alerts[0].message.contact?.id).toBe(bob.id);
    expect(memory.reminders.list()).toHaveLength(0);
    expect(JSON.parse(notes[0].actions[0].payloadJson)).toMatchObject({
      sourceMessageId: one.id, contactId: alice.id, sourceLabel: "WhatsApp · Alice Rossi (Studio) · Team",
    });
    await approval.approveGroup(notes[0].groupId!);
    expect(memory.reminders.list({ contactId: alice.id }).map((r) => r.title)).toEqual(["Task 1"]);
    expect(memory.reminders.list({ query: "rossi" })[0].sourceMessageId).toBe(one.id);
    expect(memory.reminders.list({ contactId: bob.id })[0].sourceMessageId).toBe(two.id);
    for (const n of [3, 42]) {
      expect(memory.reminders.list({ query: "Task " + n })[0]).toMatchObject({
        sourceLabel: "WhatsApp · Team", sourceMessageId: null, contactId: null,
      });
    }
    const match = await call("list_reminders", { contactId: alice.id });
    expect(match).toMatchObject({ ok: true, type: "reminder_list", data: [{ title: "Task 1" }] });
    expect(match).not.toHaveProperty("data.0.source");
    expect(match).not.toHaveProperty("data.0.sourceLabel");
    expect(JSON.stringify(match)).not.toContain("Message 1");
    expect(await call("get_conversation_messages", { conversation_id: chat.id, message_id: one.id })).toMatchObject({ data: [{ content: "Message 1" }] });
    conversations.excludeChat(chat.id);
    expect(memory.reminders.list({ contactId: alice.id })[0]).toMatchObject({ sourceMessageId: null, sourceLabel: "WhatsApp · Alice Rossi (Studio) · Team" });
    expect(await call("get_conversation_messages", { conversation_id: chat.id, message_id: one.id })).toMatchObject({ data: [] });
  });

  it("keeps the monitored project request separate from another person's deadline", async () => {
    const { conversations, senders, triage, complete, codex, approval, memory } = await setup();
    const chat = conversations.getOrCreateConversation({ source: "telegram_user", chatType: "supergroup", externalId: "-80", title: "Dev" });
    const project = codex.registerProject({ slug: "demo", rootPath: os.tmpdir() });
    const link = conversations.linkConversationToProject({ conversationId: chat.id, projectId: project.id, autoTriage: true });
    const messages = ["12", "13"].map((id, i) => {
      const row = conversations.appendMessage({
        conversationId: chat.id, ...member(id), content: i ? "Deadline tomorrow" : "Can you fix it?",
        sentAt: new Date(start + i).toISOString(),
      }).message;
      triage.enqueueMessage({ conversation: chat, project, link, message: row });
      return row;
    });
    senders.setLink("telegram_user", messages[0], "manual", bob.id);
    senders.setLink("telegram_user", messages[1], "manual", alice.id);
    complete.mockResolvedValueOnce({
      verdict: "propose_actions", reason: "deadline", summary: "Bug", needs_reply: true, reply_message_number: 1, ack_reply: "",
      proposals: [{ type: "create_reminder", title: "Fix bug", due_at: "2026-12-20T13:00Z", details: "", message_number: 2 }],
    });
    const notify = vi.fn(async () => {});
    triage.setNotifier(notify);
    await triage.flushAll();
    expect(complete.mock.calls[0][0].userPrompt).toContain("Alice Rossi (Studio)");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ replyMessage: expect.objectContaining({ contact: { name: "Bob", id: bob.id } }) }));
    const proposal = approval.listPendingActions()[0];
    expect(proposal.previewText).toContain("Telegram · Alice Rossi (Studio) · Dev");
    await approval.approveAction(proposal.id);
    expect(memory.reminders.list()[0]).toMatchObject({
      source: "telegram", contactId: alice.id, sourceMessageId: messages[1].id, sourceConversationId: chat.id, projectId: project.id,
    });
  });

  it("knows a contact from the address book, a new card or a saved reminder, and refuses any other id", async () => {
    const { memory, senders, cards } = await setup();
    const carol = { ...alice, id: "/book/c.vcf", uid: "c", fullName: "Carol", phones: [] };
    const { reminders } = memory;
    await reminders.requireContact(alice.id);
    expect(cards).toHaveBeenCalledTimes(1);

    // Added a moment ago: the cached address book does not have it yet
    cards.mockResolvedValue([alice, bob, carol]);
    await reminders.requireContact(carol.id);
    await expect(reminders.requireContact("/book/typo.vcf"))
      .rejects.toMatchObject({ statusCode: 400, message: "Unknown contact. Use an id from search_contacts." });

    // Deleted from the address book, but a reminder still carries it
    reminders.create({ title: "Call Bob", contactId: bob.id });
    cards.mockResolvedValue([alice]);
    await senders.refresh();
    await reminders.requireContact(bob.id);
    await expect(reminders.requireContact(carol.id)).rejects.toMatchObject({ statusCode: 400 });

    // Offline: contacts from the last answer still count, but another id could be a card added since
    cards.mockRejectedValue(new Error("offline"));
    await reminders.requireContact(alice.id);
    await expect(reminders.requireContact(carol.id)).rejects.toMatchObject({
      statusCode: 503, message: "The address book cannot be reached, so this contact cannot be checked.",
    });
  });

  it("cannot check a contact before the address book answers, but knows the saved ones", async () => {
    const cards = vi.fn(async (): Promise<ContactItem[]> => { throw new Error("offline"); });
    const senders = new SenderContactService(db, { allContacts: cards }, logger);
    const { reminders } = new MemoryService(db, senders);
    reminders.create({ title: "Call Bob", contactId: bob.id });
    await reminders.requireContact(bob.id);
    expect(cards).not.toHaveBeenCalled();
    await expect(reminders.requireContact(alice.id)).rejects.toMatchObject({ statusCode: 503 });
    expect(cards).toHaveBeenCalledTimes(1);
    // The same without an address book in the settings
    const { reminders: withoutBook } = new MemoryService(db);
    await withoutBook.requireContact(bob.id);
    await expect(withoutBook.requireContact(alice.id)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("uses validated source IDs for user-requested tasks and proposals and carries them across recurrences", async () => {
    const { conversations, call, memory, approval } = await setup();
    const chat = conversations.getOrCreateConversation({ source: "whatsapp", externalId: phoneJid, title: "Ali" });
    const row = conversations.appendMessage({ ...member(phoneJid), conversationId: chat.id, content: "Send me the report" }).message;
    const input = { title: "Send report", sourceMessageId: row.id };
    expect((await call("create_reminder", { ...input, sourceMessageId: "missing" })).ok).toBe(false);
    expect(await call("create_reminder", { ...input, dueAt: "2030-01-01T10:00Z", recurrence: "daily" }))
      .toMatchObject({ ok: true, data: { contactId: alice.id, source: "WhatsApp · Alice Rossi (Studio)" } });
    const next = memory.reminders.complete(memory.reminders.list()[0].id).nextReminder;
    expect(next).toMatchObject({ sourceMessageId: row.id, contactId: alice.id });
    expect((await call("propose_reminder", input)).ok).toBe(true);
    conversations.clearConversationMessages(chat.id);
    const proposal = approval.listPendingActions()[0];
    const approved = await approval.approveAction(proposal.id);
    expect(approved).toMatchObject({ executed: true, result: { contactId: alice.id, sourceMessageId: null } });
  });
});
