import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerEmailRoutes } from "../src/api/mobile-emails.routes.js";
import type { ApiServerDeps } from "../src/api/server.js";
import { proposeAlertReply } from "../src/services/alert-reply.js";
import { actionVersion } from "../src/services/approval.service.js";
import { ChatgptRequestService } from "../src/services/chatgpt-request.service.js";
import { readableEmail } from "../src/services/email-body.js";
import { emailFixture, ME } from "./email-fixture.js";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/** An account nobody listens to, as every account starts out, with the app's routes on top. */
function reader(env?: Record<string, string>) {
  const t = emailFixture(env);
  const app = Fastify();
  app.setErrorHandler((error: { message: string; statusCode?: number }, _req, reply) => {
    void reply.code(error.statusCode ?? 400).send({ error: error.message });
  });
  registerEmailRoutes(app, {
    database: t.database, emailService: t.emails, conversationService: t.conversations,
    approvalService: t.approvals, attentionService: t.attention,
  } as unknown as ApiServerDeps);
  cleanup.push(() => app.close());
  const get = async (url = "") => (await app.inject({ method: "GET", url: `/api/mobile/emails${url}` })).json();
  const post = (id: string, what: string, payload = {}) =>
    app.inject({ method: "POST", url: `/api/mobile/emails/${id}/${what}`, payload });
  const sync = (mailbox = "INBOX") => t.emails.syncAccount("home", { mailbox });
  const idOf = async (subject: string) =>
    (await get("?limit=200")).messages.find((m: { subject: string }) => m.subject === subject).id as string;
  const approve = (id: string) =>
    t.approvals.resolveReviewedActions([{ id, version: actionVersion(t.approvals.getAction(id)!) }], "approve");
  return { ...t, get, post, sync, idOf, approve };
}

describe("readable email text", () => {
  it("drops pictures, padding and doubled links, and keeps where links go", () => {
    const { body, quoted } = readableEmail([
      "Logo [https://x.test/logo.png]", "\u200c\u00a0\u200c\u00a0", "", "", "",
      "Conferma", "[https://t.x.test/track?id=1]", "====================",
      "Scrivi a help@x.test [help@x.test] o https://x.test <https://x.test/>",
      "", "[https://x.test/banner]", "", "\u202eCiao 👩‍💻",
    ].join("\n"));
    expect(body).toBe("Logo\n\nConferma https://t.x.test/track?id=1\n\nScrivi a help@x.test o https://x.test\n\nCiao 👩‍💻");
    expect(quoted).toBe("");
  });

  it("puts the earlier thread apart, unless it is all there is", () => {
    const thread = "Il giorno lun 21 dic 2026 alle ore 10:00 Me <me@example.test> ha scritto:\n> Venerdì?";
    expect(readableEmail(`Va bene.\n\n${thread}`)).toEqual({ body: "Va bene.", quoted: thread });
    expect(readableEmail("Sì\n\n> Venerdì?\n> Ciao")).toEqual({ body: "Sì", quoted: "> Venerdì?\n> Ciao" });
    expect(readableEmail(thread)).toEqual({ body: thread, quoted: "" });
    const forwarded = "Guarda\n\n---------- Forwarded message ---------\nFrom: Bo <bo@else.test>\n\nCiao";
    expect(readableEmail(forwarded).quoted).toBe("");
  });

  it("stays fast on hostile text", () => {
    const started = performance.now();
    for (const text of ["[https://".repeat(5500), "a".repeat(50_000), `da: ${" ".repeat(49_000)}x`, "a <".repeat(16_000)]) readableEmail(text);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("Android email list", () => {
  it("shows the inbox only, without bodies, and searches everywhere", async () => {
    const t = reader();
    t.inbox({ subject: "First", sentAt: ago(9) });
    t.inbox({ subject: "Second", fromAddr: '"Bo, of Else" <bo@else.test>', sentAt: ago(5), isRead: true });
    t.outbox({ subject: "Mine to Ada", textBody: "Ecco", sentAt: ago(3), isRead: true });
    await t.sync();
    await t.sync("Sent");
    const all = await t.get();
    expect(all).toMatchObject({ unread: 1, hasMore: false });
    expect(all.messages.map((m: { subject: string }) => m.subject)).toEqual(["Second", "First"]);
    expect(all.messages[1]).toMatchObject({ fromName: "Ada Rossi", fromAddress: "ada@friends.test", isRead: false, outgoing: false, hasDraft: false });
    expect(all.messages[0]).not.toHaveProperty("textBody");
    expect((await t.get("?unread=true")).messages).toHaveLength(1);
    expect((await t.get("?limit=1")).hasMore).toBe(true);
    expect((await t.get("?account=other")).messages).toEqual([]);
    expect((await t.get("?q=Mine")).messages).toMatchObject([{ subject: "Mine to Ada", outgoing: true, to: "ada@friends.test" }]);
    expect((await t.get("?q=Mine&unread=true")).messages).toEqual([]);
  });

  it("previews the words of an email, never a piece of a link", async () => {
    const t = reader();
    const link = `https://click.shop.test/${"x".repeat(400)}`;
    t.inbox({ textBody: `[https://cdn.shop.test/logo.png]\n\nDecember fares\n\nBook now [${link}]\n\nSee you soon` });
    t.inbox({ textBody: `Pay here ${"https://pay.shop.test/".padEnd(6000, "y")}` });
    await t.sync();
    expect((await t.get()).messages.map((m: { snippet: string }) => m.snippet).sort())
      .toEqual(["December fares Book now See you soon", "Pay here"]);
  });
});

describe("opening an email", () => {
  it("marks it as read in Toro and in the mailbox, and back", async () => {
    const t = reader();
    t.inbox();
    await t.sync();
    const id = await t.idOf("Garden plan");
    await t.get(`/${id}`); // looking is not opening: the app says when he opened it
    expect((await t.get()).unread).toBe(1);

    expect((await t.post(id, "read")).json()).toEqual({ id, isRead: true, synced: true });
    expect((await t.get()).unread).toBe(0);
    await t.post(id, "read");
    expect(t.flagged).toEqual([{ uid: 1, isRead: true }]);
    await t.sync();
    expect((await t.get(`/${id}`)).isRead).toBe(true);

    await t.post(id, "read", { read: false });
    expect(t.flagged.at(-1)).toEqual({ uid: 1, isRead: false });
    expect((await t.get()).unread).toBe(1);
    expect((await t.post("mail_nope", "read")).statusCode).toBe(404);
  });

  it("stays read when the server was down, and tells it at the next sync", async () => {
    const t = reader();
    t.inbox();
    await t.sync();
    const id = await t.idOf("Garden plan");
    t.server.down = true;
    expect((await t.post(id, "read")).json()).toMatchObject({ isRead: true, synced: false });
    await t.sync();
    expect((await t.get()).unread).toBe(0);
    t.server.down = false;
    await t.sync();
    expect(t.flagged).toEqual([{ uid: 1, isRead: true }]);
    // From here on the mailbox decides again
    t.boxes.INBOX.mails[0].isRead = false;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await t.sync();
    expect((await t.get()).unread).toBe(1);
  });

  it("does not mark as read a new email that got the same number after the mailbox was rebuilt", async () => {
    const t = reader();
    t.inbox({ messageId: "<old@mail.test>" });
    await t.sync();
    t.server.down = true;
    await t.post(await t.idOf("Garden plan"), "read");
    t.boxes.INBOX = { uidValidity: "2", mails: [] };
    t.inbox({ messageId: "<new@mail.test>", subject: "New plan" });
    await t.sync();
    expect((await t.get()).messages).toMatchObject([{ subject: "New plan", isRead: false }]);
  });

  it("is not undone by a sync that was already reading, and keeps the last choice", async () => {
    const t = reader();
    t.inbox();
    await t.sync();
    const id = await t.idOf("Garden plan");
    const fetchMessages = t.transport.fetchMessages;
    t.transport.fetchMessages = async (...args) => {
      const stale = (await fetchMessages(...args)).map((m) => ({ ...m }));
      await t.post(id, "read");
      return stale;
    };
    await t.sync();
    expect((await t.get()).unread).toBe(0);
    await Promise.all([t.post(id, "read", { read: false }), t.post(id, "read"), t.post(id, "read", { read: false })]);
    expect(t.flagged.at(-1)).toEqual({ uid: 1, isRead: false });
    expect((await t.get()).unread).toBe(1);
  });

  it("shows clean text, the earlier emails with that person and whether he answered", async () => {
    const t = reader();
    t.inbox({ subject: "Hello", sentAt: ago(60) });
    t.inbox({ subject: "Other", fromAddr: "Bo <bo@else.test>", sentAt: ago(50) });
    t.outbox({ subject: "Re: Hello", sentAt: ago(40), headers: { inReplyTo: "<inbox-1@mail.test>" } });
    t.inbox({ subject: "Plan", textBody: "Friday?\n\nOn Mon, Me <me@example.test> wrote:\n> Hi", sentAt: ago(30) });
    await t.sync();
    await t.sync("Sent");
    const mail = await t.get(`/${await t.idOf("Plan")}`);
    expect(mail).toMatchObject({
      body: "Friday?", quoted: "On Mon, Me <me@example.test> wrote:\n> Hi", canReply: true, draftActionId: null, answeredAt: null, context: null,
      history: [{ subject: "Re: Hello", outgoing: true }, { subject: "Hello", outgoing: false }],
    });
    expect((await t.get(`/${await t.idOf("Hello")}`)).answeredAt).toBe(t.boxes.Sent.mails[0].sentAt);
    expect((await t.get("/mail_nope")).error).toBe("Email non trovata.");
  });
});

describe("a draft from the email reader", () => {
  it("answers in the thread, knows the earlier emails and keeps the sender's context", async () => {
    const t = reader();
    t.answers.context = "Ada plans the garden with Edoardo.";
    t.inbox({ subject: "Hello", textBody: "First hello", sentAt: ago(60) });
    t.outbox({ textBody: "My first answer", sentAt: ago(40) });
    t.inbox({ sentAt: ago(30) });
    t.inbox({ subject: "Newer", textBody: "Something later", sentAt: ago(5) });
    await t.sync();
    await t.sync("Sent");
    const id = await t.idOf("Garden plan");
    const { actionId } = (await t.post(id, "draft")).json();
    expect(t.drafts()).toHaveLength(1);
    expect(JSON.parse(t.drafts()[0].payload_json)).toMatchObject({
      accountSlug: "home", to: "ada@friends.test", subject: "Re: Garden plan", inReplyTo: "<inbox-2@mail.test>",
      text: "Ciao, martedì va bene.\n\nEdoardo",
    });
    const [call] = t.calls;
    expect(call.untrusted).toBe(true);
    expect(call.userPrompt.indexOf("First hello")).toBeLessThan(call.userPrompt.indexOf("Edoardo (me): My first answer"));
    expect(call.userPrompt.indexOf("My first answer")).toBeLessThan(call.userPrompt.indexOf("Tuesday or Friday"));
    expect(call.userPrompt).not.toContain("Something later");
    expect(t.sent).toEqual([]);

    // The same draft wherever he looks, and never a second one
    expect(await t.get(`/${id}`)).toMatchObject({ draftActionId: actionId, context: "Ada plans the garden with Edoardo." });
    expect((await t.get()).messages.map((m: { hasDraft: boolean }) => m.hasDraft)).toEqual([false, true, false]);
    expect((await t.post(id, "draft")).json()).toEqual({ actionId });
    expect((await t.post(id, "draft", { text: "Altro" })).statusCode).toBe(409);
    expect(t.calls).toHaveLength(1);
    expect(t.alerts()).toEqual([]);

    // The next one starts from that context, and an older email does not overwrite it
    t.answers.context = "Newer facts.";
    await t.post(await t.idOf("Newer"), "draft");
    expect(t.calls[1].userPrompt).toContain("Chat context: Ada plans the garden");
    t.answers.context = "Old facts.";
    await t.post(await t.idOf("Hello"), "draft");
    expect(t.sender()!.summary).toBe("Newer facts.");
  });

  it("takes his own words without the AI, and a follow-up after sending", async () => {
    const t = reader();
    t.inbox();
    await t.sync();
    const id = await t.idOf("Garden plan");
    const { actionId } = (await t.post(id, "draft", { text: "Venerdì!" })).json();
    expect(t.calls).toEqual([]);
    const [done] = await t.approve(actionId);
    expect(done.status).toBe("executed");
    expect(t.sent).toMatchObject([{ to: "ada@friends.test", text: "Venerdì!", references: "<inbox-1@mail.test>" }]);
    const mail = await t.get(`/${id}`);
    expect(mail.draftActionId).toBeNull();
    expect(mail.answeredAt).toBeTruthy();
    expect((await t.post(id, "draft", { text: "Alle nove" })).json().actionId).not.toBe(actionId);
  });

  it("goes away when he answers from another app, also where Toro does not listen", async ({ onTestFinished }) => {
    const t = reader();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    onTestFinished(() => {
      t.listener.stop();
      vi.useRealTimers();
    });
    t.inbox();
    t.inbox({ fromAddr: "Bo <bo@else.test>", subject: "Hi" });
    t.outbox({ subject: "Before", toAddrs: "bo@else.test" });
    await t.sync();
    t.listener.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.database.sqlite.prepare("SELECT COUNT(*) FROM app_settings WHERE key LIKE 'email_sent_position:%'").pluck().get()).toBe(0);
    const { actionId } = (await t.post(await t.idOf("Garden plan"), "draft")).json();
    await t.post(await t.idOf("Hi"), "draft");
    await vi.advanceTimersByTimeAsync(60_000); // finds the end of Sent
    expect(t.drafts()).toHaveLength(2);

    t.outbox({ textBody: "Venerdì, ci vediamo lì", headers: { inReplyTo: "<inbox-1@mail.test>" }, sentAt: ago(0), receivedAt: ago(0) });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.drafts()).toHaveLength(2); // not more often than EMAIL_POLL_MS
    await vi.advanceTimersByTimeAsync(t.config.EMAIL_POLL_MS - 60_000);
    expect(t.drafts()).toHaveLength(1);
    expect(JSON.parse(t.approvals.getAction(actionId)!.resultJson!)).toEqual({ dismissed: "answered_in_chat" });
    // Only the reply check ran: no email was sorted or turned into an alert
    expect(t.outcomes()).toEqual([]);
    expect(t.calls.filter((c) => c.schemaName === "email_sort")).toEqual([]);
  });

  it("is shared with the alert and with ChatGPT", async () => {
    const t = reader({ EMAIL_AUTO_DRAFT: "false" });
    await t.listen();
    t.inbox();
    await t.check();
    const id = await t.idOf("Garden plan");
    const { actionId } = (await t.post(id, "draft")).json();
    const [alert] = t.attention.listBoardEntries().waiting;
    expect(await proposeAlertReply({
      database: t.database, attentionService: t.attention, approvalService: t.approvals, conversationService: t.conversations,
    }, alert.item.id)).toEqual({ actionId });

    const chatgpt = new ChatgptRequestService(t.database, t.approvals, t.conversations, t.emails, t.attention);
    chatgpt.submit(chatgpt.create("email", id).id, "Giovedì.");
    expect(t.drafts()).toHaveLength(1);

    t.inbox({ fromAddr: "Bo <bo@else.test>", subject: "Hi", sentAt: ago(1) });
    await t.sync();
    const hi = await t.idOf("Hi");
    const theirs = chatgpt.submit(chatgpt.create("email", hi).id, "Ciao Bo");
    expect((await t.post(hi, "draft")).json()).toEqual({ actionId: theirs.id });
  });

  it("is refused where nobody reads it, for his own mail and for excluded senders", async () => {
    const t = reader();
    t.inbox({ fromAddr: "Shop <no-reply@shop.test>", subject: "Order" });
    t.inbox({ fromAddr: ME, subject: "Note" });
    t.inbox();
    await t.sync();
    expect((await t.get(`/${await t.idOf("Order")}`)).canReply).toBe(false);
    expect((await t.post(await t.idOf("Order"), "draft")).json().error).toBe("Questo mittente non legge le risposte.");
    expect((await t.post(await t.idOf("Note"), "draft")).statusCode).toBe(409);
    const id = await t.idOf("Garden plan");
    await t.post(id, "draft", { text: "Ciao" });
    t.conversations.excludeChat(t.sender()!.id);
    expect((await t.post(id, "draft", { text: "Ciao di nuovo" })).statusCode).toBe(409);
    expect((await t.get(`/${id}`)).context).toBeNull();
    expect(t.calls).toEqual([]);
  });

  it("learns nothing about a sender he excludes while the AI writes", async () => {
    const t = reader();
    t.inbox();
    await t.sync();
    t.answers.context = "Plans the garden with Edoardo.";
    t.answers.draft = () => {
      t.conversations.excludeChat(t.sender()!.id);
      return "Ciao";
    };
    expect((await t.post(await t.idOf("Garden plan"), "draft")).statusCode).toBe(410);
    expect(t.sender()?.summary).toBeNull();
    expect(t.drafts()).toEqual([]);
  });

  it("normalizes accountSlug for unread counts and escapes LIKE wildcards in sender history", async () => {
    const t = reader();
    t.inbox({ fromAddr: "Underscore <a_b@friends.test>", subject: "Exact sender", sentAt: ago(30) });
    t.inbox({ fromAddr: "Wildcard <axb@friends.test>", subject: "Different sender", sentAt: ago(20) });
    t.inbox({ fromAddr: "Underscore <a_b@friends.test>", subject: "Follow-up", sentAt: ago(10) });
    await t.sync();

    expect((await t.get("?account=%20HOME%20")).unread).toBe(3);
    const mail = await t.get(`/${await t.idOf("Follow-up")}`);
    expect(mail.history.map((h: { subject: string }) => h.subject)).toEqual(["Exact sender"]);
  });
});
