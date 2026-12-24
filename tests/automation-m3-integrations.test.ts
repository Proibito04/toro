import { createHash } from "node:crypto";
import type { WASocket } from "@whiskeysockets/baileys";
import { Bot, InputFile } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mobileDecision } from "../src/api/decisions.routes.js";
import type { ApiServerDeps } from "../src/api/server.js";
import type { Automation, Execution, RunStore } from "../src/automations/contracts.js";
import { AutomationMail } from "../src/automations/mail.js";
import { TelegramBotService, type TelegramBotDeps } from "../src/bot/telegram.bot.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { bootstrapDatabase } from "../src/db/migrate.js";
import type { PendingActionRow } from "../src/db/schema.js";
import {
  actionVersion, ApprovalService, MAX_WHATSAPP_DOCUMENT_BYTES, payloadHash, plainFileName, whatsAppAttachmentMeta,
  type CreatePendingActionInput, type WhatsAppDocument,
} from "../src/services/approval.service.js";
import type { AttentionService } from "../src/services/attention.service.js";
import { ContactService } from "../src/services/contact.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import type { DavClient } from "../src/services/dav/dav-client.js";
import { buildContact } from "../src/services/dav/icalendar.js";
import type { OriginalMail } from "../src/services/email.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { outgoingPreview } from "../src/services/outgoing-draft.js";
import { SenderContactService } from "../src/services/sender-contact.service.js";
import { TelegramTopicsService } from "../src/services/telegram-topics.service.js";
import type { TriageService } from "../src/services/triage.service.js";
import { resolveWhatsAppContact, WhatsAppService } from "../src/services/whatsapp.service.js";
import { createLogger } from "../src/utils/logger.js";
import { emailFixture, ME } from "./email-fixture.js";

const logger = createLogger("silent");
const PDF = Buffer.from("%PDF-1.7 synthetic invoice");
const MARIO = "393331112222@s.whatsapp.net";
const sha256 = (content: Buffer) => createHash("sha256").update(content).digest("hex");

const open: ToroDatabase[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const database of open.splice(0)) if (database.sqlite.open) database.close();
});
function memoryDatabase(): ToroDatabase {
  const database = createDatabase(":memory:");
  open.push(database);
  return database;
}

describe("plain file names", () => {
  it.each([
    ["fattura marzo.pdf", "fattura marzo.pdf"],
    ["/etc/toro/secret/fattura.pdf", "fattura.pdf"],
    ["..\\..\\C\\fattura.pdf", "fattura.pdf"],
    ["fattura\r\nTo: someone.pdf", "fattura To: someone.pdf"],
    ["fattura\u202efdp.exe", "fatturafdp.exe"], // would read as "fatturaexe.pdf"
    ["  città è\u0000 bella.pdf ", "città è bella.pdf"],
  ])("cleans %j", (name, expected) => {
    expect(plainFileName(name)).toBe(expected);
    expect(plainFileName(expected)).toBe(expected);
  });

  it("shortens a long name but keeps its extension, and refuses a name with nothing in it", () => {
    const short = plainFileName(`${"🧾".repeat(400)}.pdf`);
    expect([...short]).toHaveLength(200);
    expect(short).toMatch(/^🧾+\.pdf$/u);
    expect(plainFileName(short)).toBe(short);
    for (const empty of ["", "  ", ".", "..", "folder/", "\u200b\n"]) expect(() => plainFileName(empty)).toThrow("needs a file name");
  });
});

describe("WhatsAppService.sendDocument", () => {
  function setup(connected = true) {
    const database = memoryDatabase();
    const conversations = new ConversationService(database);
    const onIncoming = vi.fn();
    const service = new WhatsAppService(
      loadConfig({ TORO_DB_PATH: ":memory:" }), conversations, {} as TriageService, logger, { onIncoming } as unknown as AttentionService,
    );
    const sendMessage = vi.fn(async (..._args: unknown[]) => ({ key: { id: "WA1" } }));
    Object.assign(service, { sock: { sendMessage } as unknown as WASocket, connected });
    const stored = (jid = MARIO) => {
      const chat = conversations.getConversationByExternalId("whatsapp", jid);
      return chat ? conversations.getMessages(chat.id) : [];
    };
    return { service, conversations, onIncoming, sendMessage, stored };
  }
  const document = (over: object = {}) => ({ jid: MARIO, document: PDF, mimetype: "application/pdf", fileName: "fattura.pdf", ...over });

  it("sends the bytes with a caption, stores the message and tells the alerts", async () => {
    const t = setup();
    expect(await t.service.sendDocument(document({ fileName: "/private/archive/fattura.pdf", caption: " Ecco la fattura " })))
      .toEqual({ jid: MARIO, messageId: "WA1", fileName: "fattura.pdf", sent: true });
    expect(t.sendMessage).toHaveBeenCalledExactlyOnceWith(MARIO, {
      document: PDF, mimetype: "application/pdf", fileName: "fattura.pdf", caption: "Ecco la fattura",
    });

    const [message, ...others] = t.stored();
    expect(others).toEqual([]);
    expect(message).toMatchObject({
      role: "user", senderName: "Me", externalMsgId: "WA1", content: "Ecco la fattura\n[file: fattura.pdf]",
    });
    expect(JSON.parse(message.metadataJson!)).toEqual({
      sentByToroApproved: true, attachmentName: "fattura.pdf", attachmentMimeType: "application/pdf",
    });
    expect(t.onIncoming).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      platform: "whatsapp", fromMe: true, mentionsMe: false, monitored: false,
      message: expect.objectContaining({ id: message.id }), conversation: expect.objectContaining({ externalId: MARIO, chatType: "dm" }),
    }));
  });

  it("sends a document without a caption, also to a group", async () => {
    const t = setup();
    await t.service.sendDocument(document({ jid: "120363000111@g.us", caption: "  " }));
    expect(t.sendMessage.mock.calls[0][1]).toEqual({ document: PDF, mimetype: "application/pdf", fileName: "fattura.pdf" });
    expect(t.stored("120363000111@g.us")).toMatchObject([{ content: "[file: fattura.pdf]" }]);
    expect(t.conversations.getConversationByExternalId("whatsapp", "120363000111@g.us")?.chatType).toBe("group");
  });

  it("does not record a successful message or document when the socket returns no receipt", async () => {
    const t = setup();
    t.sendMessage.mockResolvedValue({ key: { id: "" } });
    await expect(t.service.sendDocument(document())).rejects.toThrow(/receipt/);
    await expect(t.service.sendMessage({ jid: MARIO, text: "ciao" })).rejects.toThrow(/receipt/);
    expect(t.stored()).toEqual([]);
    expect(t.onIncoming).not.toHaveBeenCalled();
  });

  it("sends nothing while disconnected", async () => {
    const t = setup(false);
    await expect(t.service.sendDocument(document())).rejects.toThrow("WhatsApp is not connected");
    await expect(t.service.sendMessage({ jid: MARIO, text: "ciao" })).rejects.toThrow("WhatsApp is not connected");
    expect(t.sendMessage).not.toHaveBeenCalled();
    expect(t.stored()).toEqual([]);
  });

  it.each<[string, object, string]>([
    ["an empty file", { document: Buffer.alloc(0) }, "non-empty document"],
    ["a file path", { document: "/etc/passwd" }, "non-empty document"],
    ["a URL Baileys would open", { document: { url: "/etc/passwd" } }, "non-empty document"],
    ["a file over the limit", { document: Buffer.alloc(MAX_WHATSAPP_DOCUMENT_BYTES + 1) }, "limited to 25 MiB"],
    ["no file name", { fileName: " / " }, "needs a file name"],
    ["a wrong MIME type", { mimetype: "pdf" }, "Expected a MIME type"],
    ["a MIME type with a line break", { mimetype: "application/pdf\r\nX: y" }, "Expected a MIME type"],
    ["a broadcast", { jid: "status@broadcast" }, "Expected the JID"],
    ["a name instead of a JID", { jid: "Mario Rossi" }, "Expected the JID"],
  ])("refuses %s", async (_name, over, message) => {
    const t = setup();
    await expect(t.service.sendDocument(document(over))).rejects.toThrow(message);
    expect(t.sendMessage).not.toHaveBeenCalled();
    expect(t.stored()).toEqual([]);
  });

  it("accepts a file exactly at the limit, and stores nothing when WhatsApp refuses it", async () => {
    const t = setup();
    await t.service.sendDocument(document({ document: Buffer.alloc(MAX_WHATSAPP_DOCUMENT_BYTES) }));
    expect(t.stored()).toHaveLength(1);
    const failing = setup();
    failing.sendMessage.mockRejectedValueOnce(new Error("upload failed"));
    await expect(failing.service.sendDocument(document())).rejects.toThrow("upload failed");
    expect([failing.stored(), failing.onIncoming.mock.calls]).toEqual([[], []]);
  });

  it("still sends and stores text messages as before", async () => {
    const t = setup();
    expect(await t.service.sendMessage({ jid: MARIO, text: "ciao" })).toEqual({ jid: MARIO, messageId: "WA1", sent: true });
    expect(t.sendMessage).toHaveBeenCalledExactlyOnceWith(MARIO, { text: "ciao" });
    expect(t.stored()).toMatchObject([{ content: "ciao", metadataJson: '{"sentByToroApproved":true}' }]);
    expect(t.onIncoming).toHaveBeenCalledOnce();
  });
});

describe("resolveWhatsAppContact", () => {
  interface Card { name: string; phones?: string[]; organization?: string }

  /** The real address book and sender directory over a fake CardDAV server. */
  async function setup(input: { chats?: Array<[jid: string, title: string]>; cards?: Card[] } = {}) {
    const database = memoryDatabase();
    const objects = (input.cards ?? []).map(({ name, phones = [], organization }, i) => ({
      href: `/book/${i}.vcf`, etag: "1",
      data: buildContact(null, `card-${i}`, { fullName: name, organization, phones: phones.map((value) => ({ value, types: ["cell"] })) }),
    }));
    const client = {
      listCollections: async () => [{ href: "/book/", kind: "addressbook", displayName: "Contatti", ctag: "1" }],
      listAddressObjects: async () => objects,
    } as unknown as DavClient;
    const contactService = new ContactService(client, { defaultAddressBookSlug: "book" });
    const senderContacts = new SenderContactService(database, contactService, logger);
    await senderContacts.refresh();
    const conversationService = new ConversationService(database, senderContacts);
    for (const [externalId, title] of input.chats ?? []) {
      conversationService.getOrCreateConversation({
        source: "whatsapp", externalId, title, chatType: externalId.endsWith("@g.us") ? "group" : "dm",
      });
    }
    const deps = { conversationService, contactService, senderContacts };
    return { ...deps, find: (query: string) => resolveWhatsAppContact(query, deps) };
  }
  const jids = (result: Awaited<ReturnType<typeof resolveWhatsAppContact>>) =>
    result.kind === "ambiguous" ? result.candidates.map(({ jid }) => jid).sort() : result.kind === "resolved" ? result.candidate.jid : null;

  it("takes a JID as it is, with the chat's title when there is one", async () => {
    const t = await setup({ chats: [[MARIO, "Mario"]] });
    expect(await t.find(MARIO)).toEqual({
      kind: "resolved", candidate: { jid: MARIO, displayName: "Mario", source: "jid", phone: "+393331112222" },
    });
    expect(await t.find("393331112222:14@S.WhatsApp.net")).toMatchObject({ candidate: { jid: MARIO } });
    expect(await resolveWhatsAppContact("998877@lid", {})).toEqual({
      kind: "resolved", candidate: { jid: "998877@lid", displayName: "998877", source: "jid" },
    });
    expect(jids(await resolveWhatsAppContact("39333-1600000000@g.us", {}))).toBe("39333-1600000000@g.us");
    for (const other of ["status@broadcast", "1203@newsletter", "mario@s.whatsapp.net", "", "  "]) {
      expect(await t.find(other), other).toEqual({ kind: "not_found" });
    }
  });

  it("finds the only chat, contact or group with that name", async () => {
    const t = await setup({
      chats: [["393339998888@s.whatsapp.net", "Giulia Bianchi"], ["120363000111@g.us", "Condominio Via Roma"]],
      cards: [{ name: "Mario Rossi", phones: ["+39 333 111 2222"] }],
    });
    expect(await t.find("mario ROSSI")).toEqual({
      kind: "resolved", candidate: { jid: MARIO, displayName: "Mario Rossi", source: "contact", phone: "+393331112222" },
    });
    expect(await t.find("giulia")).toEqual({
      kind: "resolved",
      candidate: { jid: "393339998888@s.whatsapp.net", displayName: "Giulia Bianchi", source: "conversation", phone: "+393339998888" },
    });
    expect(await t.find("condominio via roma")).toMatchObject({ kind: "resolved", candidate: { jid: "120363000111@g.us", source: "conversation" } });
  });

  it("does not take a similar name for the person", async () => {
    const t = await setup({
      chats: [["393330000001@s.whatsapp.net", "Mario Bianchi"], ["393330000002@s.whatsapp.net", "Giovanni"]],
      cards: [{ name: "Luca Verdi", phones: ["+39 333 000 0003"], organization: "Acme" }],
    });
    for (const query of ["Mario Rossi", "Ann", "Acme", "👍", "nobody"]) expect(await t.find(query), query).toEqual({ kind: "not_found" });
  });

  it("returns every candidate when several chats match", async () => {
    const t = await setup({
      chats: [["393330000001@s.whatsapp.net", "Mario Bianchi"], ["120363000111@g.us", "Compleanno Mario"]],
      cards: [{ name: "Mario Rossi", phones: ["+39 333 111 2222"] }],
    });
    const result = await t.find("Mario");
    expect(result.kind).toBe("ambiguous");
    expect(jids(result)).toEqual(["120363000111@g.us", "393330000001@s.whatsapp.net", MARIO]);
  });

  it("prefers a full name over partial ones, unless two people have it", async () => {
    const cards = [{ name: "Mario Rossi", phones: ["+39 333 111 2222"] }, { name: "Mario Rossi Junior", phones: ["+39 333 000 0009"] }];
    expect(jids(await (await setup({ cards })).find("Mario Rossi"))).toBe(MARIO);
    const twice = await setup({ cards, chats: [["393330000001@s.whatsapp.net", "mario rossi"]] });
    const result = await twice.find("Mario Rossi");
    expect(result).toMatchObject({ kind: "ambiguous" });
    expect(jids(result)).toHaveLength(3);
  });

  it("counts a chat and its contact once, also behind a LID", async () => {
    const t = await setup({
      chats: [[MARIO, "Super Mario"], ["555@lid", "~ giuls"]],
      cards: [{ name: "Mario Rossi", phones: ["+39 333 111 2222"] }, { name: "Giulia Bianchi", phones: ["+39 333 999 8888"] }],
    });
    t.senderContacts.observePhone("whatsapp", { role: "member", senderId: "555@lid" }, "393339998888");
    expect(await t.find("Mario")).toMatchObject({ kind: "resolved", candidate: { jid: MARIO } });
    expect(await t.find("Giulia Bianchi")).toEqual({
      kind: "resolved", candidate: { jid: "555@lid", displayName: "Giulia Bianchi", source: "sender_contact" },
    });
    // The directory of the conversation service is enough
    expect(jids(await resolveWhatsAppContact("Giulia Bianchi", { conversationService: t.conversationService }))).toBe("555@lid");
  });

  it("asks which number when none of someone's numbers is known, and uses the known one otherwise", async () => {
    const cards = [{ name: "Mario Rossi", phones: ["+39 333 111 2222", "0039 02 1234 5678"] }];
    expect(jids(await (await setup({ cards })).find("Mario Rossi"))).toEqual(["390212345678@s.whatsapp.net", MARIO]);
    expect(jids(await (await setup({ cards, chats: [[MARIO, "M."]] })).find("Mario Rossi"))).toBe(MARIO);
  });

  it("matches a whole phone number and nothing like it", async () => {
    const t = await setup({
      chats: [["393339998888@s.whatsapp.net", "Giulia"]], cards: [{ name: "Mario Rossi", phones: ["+39 333 111 2222"] }],
    });
    expect(await t.find("+39 333 1112222")).toMatchObject({ kind: "resolved", candidate: { jid: MARIO, source: "contact" } });
    expect(await t.find("0039 333 999 8888")).toMatchObject({ kind: "resolved", candidate: { displayName: "Giulia", source: "conversation" } });
    for (const query of ["333 111 2222", "+1 333 111 2222", "112222", "+39 333 111 2223"]) {
      expect(await t.find(query), query).toEqual({ kind: "not_found" });
    }
  });

  it("does not build a chat from a number without a country code", async () => {
    // 333 111 2222 would be a French number
    const cards = [{ name: "Mario Rossi", phones: ["333 111 2222", "+44 (0)20 7946 0958", "+39 02 1234567 ext. 5"] }];
    expect(await (await setup({ cards })).find("Mario Rossi")).toEqual({ kind: "not_found" });
  });

  it("sees a second match far down the chat list", async () => {
    const chats: Array<[string, string]> = [["393330000001@s.whatsapp.net", "Mario Uno"]];
    for (let i = 0; i < 150; i++) chats.push([`39444${String(i).padStart(7, "0")}@s.whatsapp.net`, `Chat ${i}`]);
    chats.push(["393330000002@s.whatsapp.net", "Mario Due"]);
    const t = await setup({ chats });
    expect(await t.find("Mario")).toMatchObject({ kind: "ambiguous" });
    const whatsappService = new WhatsAppService(loadConfig({ TORO_DB_PATH: ":memory:" }), t.conversationService, {} as TriageService, logger);
    expect(await resolveWhatsAppContact("Mario", { whatsappService })).toMatchObject({ kind: "ambiguous" });
  });

  it("does not call a match unique when the address book cannot be read", async () => {
    const t = await setup({ chats: [[MARIO, "Mario Rossi"]] });
    const contactService = { search: async () => { throw new Error("CardDAV is down"); } };
    await expect(resolveWhatsAppContact("Mario Rossi", { ...t, contactService })).rejects.toThrow("CardDAV is down");
  });
});

describe("WhatsApp documents waiting for approval", () => {
  const FILE: WhatsAppDocument = { filename: "fattura.pdf", contentType: "application/pdf", content: PDF };
  const META = { filename: "fattura.pdf", contentType: "application/pdf", sizeBytes: PDF.length, sha256: sha256(PDF) };

  function setup() {
    const database = memoryDatabase();
    const approvals = new ApprovalService(database);
    const propose = (over: Partial<CreatePendingActionInput> = {}) => approvals.createPendingAction({
      actionType: "send_whatsapp_message", payload: { jid: MARIO, text: "Ecco la fattura" },
      previewText: 'Reply on WhatsApp "Mario":\n"Ecco la fattura"', whatsappAttachment: FILE, ...over,
    });
    const files = () => database.sqlite.prepare("SELECT action_id FROM pending_whatsapp_attachments ORDER BY rowid").pluck().all();
    const deps = { approvalService: approvals, conversationService: new ConversationService(database) } as unknown as ApiServerDeps;
    return { database, approvals, propose, files, card: (row: PendingActionRow) => mobileDecision(deps, row) };
  }

  it("stores the bytes apart from the proposal, which lists name, type, size and hash", () => {
    const t = setup();
    const action = t.propose({ whatsappAttachment: { ...FILE, filename: "/tmp/staged/fattura.pdf", contentType: "Application/PDF" } });
    expect(t.approvals.getWhatsAppAttachment(action.id)).toEqual({ ...META, content: PDF });
    expect(t.approvals.getWhatsAppAttachmentMeta(action.id)).toEqual(META);
    expect(JSON.parse(action.payloadJson)).toEqual({ jid: MARIO, text: "Ecco la fattura", attachments: [META] });
    expect(t.approvals.getAction(action.id)).toEqual(action);
    for (const shown of [action, t.card(action)]) {
      expect(JSON.stringify(shown)).not.toContain(PDF.toString());
      expect(JSON.stringify(shown)).not.toContain(PDF.toString("base64"));
    }
  });

  it("shows the exact chat, the caption and the file on every card", () => {
    const t = setup();
    const action = t.propose();
    const file = `Attachment: fattura.pdf (application/pdf, ${PDF.length} bytes, SHA-256 ${META.sha256.slice(0, 16)})`;
    expect(action.previewText).toBe(`Reply on WhatsApp "Mario":\n"Ecco la fattura"\nTo: ${MARIO}\n${file}`);
    expect(t.card(action)).toMatchObject({
      recipient: MARIO, text: "Ecco la fattura", attachments: [{ filename: "fattura.pdf", sizeBytes: PDF.length }],
    });
    const automated = t.propose({ requestedBy: "automation", previewText: "Monthly invoice" });
    expect(t.card(automated)).toMatchObject({
      recipient: MARIO, previewText: `Monthly invoice\n"Ecco la fattura"\nTo: ${MARIO}\n${file}`,
      attachments: [{ filename: "fattura.pdf", sizeBytes: PDF.length }],
    });
    expect(t.propose({ payload: { jid: MARIO }, previewText: "" }).previewText).toBe(`To: ${MARIO}\n${file}`);
  });

  it("changes the version and the payload hash when one byte of the file changes", () => {
    const t = setup();
    const action = t.propose();
    const other = t.propose({ whatsappAttachment: { ...FILE, content: Buffer.from(PDF.toString().replace("1.7", "1.6")) } });
    expect(payloadHash(other.payloadJson)).not.toBe(payloadHash(action.payloadJson));
    // The same proposal, except for the file
    expect(actionVersion({ ...action, payloadJson: other.payloadJson })).not.toBe(actionVersion(action));
    expect(actionVersion({ ...action, payloadJson: t.propose().payloadJson })).toBe(actionVersion(action));
  });

  it("keeps the payload a caller already hashed with the document in it", () => {
    const t = setup();
    const payload = { attachments: [whatsAppAttachmentMeta(FILE)], jid: MARIO, text: "Ecco la fattura" };
    expect(t.propose({ payload }).payloadJson).toBe(JSON.stringify(payload));
  });

  it("keeps the file until it is sent, and gives the handler what was approved", async () => {
    const t = setup();
    const sent: unknown[] = [];
    t.approvals.registerHandler("send_whatsapp_message", async (payload, action) => {
      expect(action.status).toBe("approved");
      sent.push([payload.jid, payload.text, t.approvals.getWhatsAppAttachment(action.id)]);
      return { sent: true };
    });
    const action = t.propose();
    expect((await t.approvals.approveAction(action.id, actionVersion(action))).executed).toBe(true);
    expect(sent).toEqual([[MARIO, "Ecco la fattura", { ...META, content: PDF }]]);
    expect(t.files()).toEqual([]);
    expect(t.approvals.getWhatsAppAttachment(action.id)).toBeNull();
    expect(t.approvals.getWhatsAppAttachmentMeta(action.id)).toEqual(META); // the history still says what was sent
  });

  it("deletes the file as soon as the proposal is refused, expired, failed or deleted, and no other file", async () => {
    const t = setup();
    const kept = t.propose();
    t.approvals.registerHandler("send_whatsapp_message", async () => { throw new Error("offline"); });
    const endings: Array<(row: PendingActionRow) => unknown> = [
      (row) => t.approvals.rejectAction(row.id),
      (row) => t.approvals.resolveReviewedActions([{ id: row.id, version: actionVersion(row) }], "reject"),
      (row) => t.approvals.approveAction(row.id),
      (row) => t.database.sqlite.prepare("DELETE FROM pending_actions WHERE id = ?").run(row.id),
    ];
    for (const end of endings) {
      const action = t.propose();
      expect(t.files()).toEqual([kept.id, action.id]);
      await end(action);
      expect(t.files()).toEqual([kept.id]);
      expect(t.approvals.getWhatsAppAttachment(action.id)).toBeNull();
    }
    const automated = t.propose({ requestedBy: "automation" });
    t.approvals.withdrawExternalAction(automated.id);
    expect(t.files()).toEqual([kept.id]);
    t.approvals.expireStaleActions("2099-01-01T00:00:00.000Z");
    expect(t.files()).toEqual([]);
  });

  it("lets the owner edit the caption but not the document", async () => {
    const t = setup();
    const action = t.propose();
    const payload = { jid: MARIO, text: "Buongiorno", attachments: [{ ...META, filename: "other.pdf" }] };
    const updated = t.approvals.updatePendingAction(action.id, payload, outgoingPreview(action, payload, payload.text))!;
    expect(JSON.parse(updated.payloadJson)).toEqual({ ...payload, attachments: [META] });
    expect(updated.previewText).toContain('"Buongiorno"\nTo: ');
    expect(updated.previewText).toContain("Attachment: fattura.pdf");
    expect(updated.previewText).not.toContain("Ecco la fattura");
    expect(actionVersion(updated)).not.toBe(actionVersion(action));

    const handler = vi.fn(async (_payload: Record<string, unknown>, row: PendingActionRow) => {
      expect(t.approvals.getWhatsAppAttachment(row.id)?.content).toEqual(PDF);
    });
    t.approvals.registerHandler("send_whatsapp_message", handler);
    await t.approvals.resolveReviewedActions(
      [{ id: action.id, version: actionVersion(updated), edit: { payload: { jid: MARIO, text: "Salve" }, previewText: "Salve" } }], "approve",
    );
    expect(handler.mock.calls[0][0]).toEqual({ jid: MARIO, text: "Salve", attachments: [META] });
    expect(t.approvals.getAction(action.id)).toMatchObject({ status: "executed", previewText: expect.stringContaining("Attachment: fattura.pdf") });
  });

  it.each<[string, string]>([
    ["other bytes", "UPDATE pending_whatsapp_attachments SET content = x'00'"],
    ["other bytes with their own hash", `UPDATE pending_whatsapp_attachments SET content = x'00', size_bytes = 1, sha256 = '${sha256(Buffer.from([0]))}'`],
    ["another name", "UPDATE pending_whatsapp_attachments SET filename = 'other.pdf'"],
    ["no file", "DELETE FROM pending_whatsapp_attachments"],
  ])("does not send when the database holds %s", async (_name, sql) => {
    const t = setup();
    const send = vi.fn();
    t.approvals.registerHandler("send_whatsapp_message", async (_payload, action) => send(t.approvals.getWhatsAppAttachment(action.id)));
    const action = t.propose();
    t.database.sqlite.exec(sql);
    expect(await t.approvals.approveAction(action.id)).toMatchObject({ executed: false, error: expect.stringMatching(/pending WhatsApp attachment/) });
    expect(send).not.toHaveBeenCalled();
  });

  it("stores nothing for a document it cannot send", () => {
    const t = setup();
    for (const over of [
      { whatsappAttachment: { ...FILE, content: Buffer.alloc(0) } },
      { whatsappAttachment: { ...FILE, content: Buffer.alloc(MAX_WHATSAPP_DOCUMENT_BYTES + 1) } },
      { whatsappAttachment: { ...FILE, content: "/etc/passwd" as unknown as Buffer } },
      { whatsappAttachment: { ...FILE, contentType: "pdf" } },
      { whatsappAttachment: { ...FILE, filename: ".." } },
      { payload: { text: "no chat" } },
      { actionType: "send_email" as const },
    ]) expect(() => t.propose(over)).toThrow();
    expect(t.database.sqlite.prepare("SELECT count(*) FROM pending_actions").pluck().get()).toBe(0);
  });

  it("leaves messages without a document as they were", () => {
    const t = setup();
    const action = t.propose({ whatsappAttachment: undefined });
    expect(action).toMatchObject({
      payloadJson: JSON.stringify({ jid: MARIO, text: "Ecco la fattura" }), previewText: 'Reply on WhatsApp "Mario":\n"Ecco la fattura"',
    });
    expect([t.approvals.getWhatsAppAttachment(action.id), t.approvals.getWhatsAppAttachmentMeta(action.id)]).toEqual([null, null]);
    expect(t.approvals.getWhatsAppAttachment("act_unknown")).toBeNull();
  });

  it("adds the table to an existing database once, and keeps the files in it", () => {
    const t = setup();
    t.database.sqlite.exec("DROP TRIGGER clear_pending_whatsapp_attachments; DROP TABLE pending_whatsapp_attachments");
    bootstrapDatabase(t.database.sqlite);
    const action = t.propose();
    bootstrapDatabase(t.database.sqlite);
    expect(t.approvals.getWhatsAppAttachment(action.id)?.content).toEqual(PDF);
    t.approvals.rejectAction(action.id);
    expect(t.files()).toEqual([]);
  });
});

describe("TelegramBotService.sendOwnerDocument", () => {
  type Call = { method: string; payload: Record<string, unknown> };
  let service: TelegramBotService | undefined;
  afterEach(async () => { await service?.stop(); service = undefined; });

  async function setup(options: { topics?: boolean; owner?: string } = {}) {
    const { topics = true, owner = "42" } = options;
    const database = memoryDatabase();
    const calls: Call[] = [];
    const refuse: string[] = [];
    let messageId = 1000;
    let threadId = 100;
    const info = { id: 999, is_bot: true, first_name: "Toro", username: "toro_test_bot", has_topics_enabled: topics };
    const bot = new Bot("123456:TEST", { botInfo: info as never });
    vi.spyOn(bot, "start").mockResolvedValue(undefined);
    vi.spyOn(bot, "stop").mockResolvedValue(undefined);
    // No request leaves the process
    bot.api.config.use(async (_next, method, payload) => {
      calls.push({ method, payload: payload as Call["payload"] });
      const description = method === "sendDocument" ? refuse.shift() : undefined;
      if (description) return { ok: false, error_code: 400, description } as never;
      if (method === "getMe") return { ok: true, result: info } as never;
      if (method === "createForumTopic") {
        return { ok: true, result: { message_thread_id: ++threadId, name: (payload as { name: string }).name } } as never;
      }
      return { ok: true, result: method.startsWith("send") ? { message_id: ++messageId } : true } as never;
    });
    const topicsService = new TelegramTopicsService(database, logger);
    service = new TelegramBotService({
      config: loadConfig({ TORO_DB_PATH: ":memory:", TELEGRAM_BOT_TOKEN: "123456:TEST", TELEGRAM_OWNER_CHAT_ID: owner }),
      database, logger, topicsService,
      approvalService: new ApprovalService(database), conversationService: new ConversationService(database),
      memoryService: new MemoryService(database), brainService: {}, codexService: { getProjectBySlug: () => null },
      emailService: {}, telegramUserService: { setIgnoredBotUserId: () => undefined }, createBot: () => bot,
    } as unknown as TelegramBotDeps);
    // Only what this method needs: start() would also open and fill every topic
    Object.assign(service, { bot, topicsEnabled: topics });
    const documents = () => calls.filter(({ method }) => method === "sendDocument").map(({ payload }) => payload);
    const thread = (kind: "general" | "alerts" | "jobs") => topicsService.getFixedTopic("42", kind)?.threadId;
    return { service, calls, refuse, documents, thread };
  }
  const bytesOf = async (file: unknown) => {
    const chunks: Uint8Array[] = [];
    const raw = await (file as InputFile).toRaw();
    if (raw instanceof Uint8Array) return Buffer.from(raw);
    for await (const chunk of raw) chunks.push(chunk);
    return Buffer.concat(chunks);
  };

  it("sends the file and its caption to Generale", async () => {
    const t = await setup();
    const result = await t.service.sendOwnerDocument({ data: PDF, fileName: "/private/fattura.pdf", caption: "Fattura di *marzo*" });
    const [sent, ...others] = t.documents();
    expect(others).toEqual([]);
    expect(result).toEqual({ messageId: expect.any(Number), sent: true });
    expect(sent).toMatchObject({ chat_id: "42", caption: "Fattura di *marzo*", message_thread_id: t.thread("general") });
    expect(sent.message_thread_id).toEqual(expect.any(Number));
    expect(sent.document).toBeInstanceOf(InputFile);
    expect((sent.document as InputFile).filename).toBe("fattura.pdf");
    expect(await bytesOf(sent.document)).toEqual(PDF);
  });

  it("uses the requested topic, and leaves out an empty caption", async () => {
    const t = await setup();
    await t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf", topicKind: "alerts", caption: " " });
    expect(t.documents()).toEqual([{ chat_id: "42", document: expect.any(InputFile), message_thread_id: t.thread("alerts") }]);
    expect(t.thread("general")).toBeUndefined();
  });

  it("uses the main chat without topics", async () => {
    const t = await setup({ topics: false });
    expect(await t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf" })).toMatchObject({ sent: true });
    expect(t.documents()).toEqual([{ chat_id: "42", document: expect.any(InputFile) }]);
    expect(t.calls.map(({ method }) => method)).toEqual(["sendDocument"]);
  });

  it("opens a topic again after the owner deleted it, and falls back when topics are turned off", async () => {
    const t = await setup();
    await t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf" });
    const before = t.thread("general");
    t.refuse.push("Bad Request: message thread not found");
    expect(await t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf" })).toMatchObject({ sent: true });
    expect(t.thread("general")).not.toBe(before);
    expect(t.documents().map((payload) => payload.message_thread_id)).toEqual([before, before, t.thread("general")]);

    t.refuse.push("Bad Request: the chat is not a forum");
    expect(await t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf" })).toMatchObject({ sent: true });
    expect(t.documents().at(-1)).not.toHaveProperty("message_thread_id");
  });

  it("does not send a second copy after an error that says nothing about delivery", async () => {
    const t = await setup();
    t.refuse.push("Internal Server Error");
    await expect(t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf" })).rejects.toThrow("Internal Server Error");
    expect(t.documents()).toHaveLength(1);
  });

  it("says when there is nobody to send to", async () => {
    const t = await setup({ owner: "" });
    expect(await t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf" })).toEqual({ messageId: null, sent: false });
    Object.assign(t.service, { bot: null });
    expect(await t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf" })).toEqual({ messageId: null, sent: false });
    expect(t.calls).toEqual([]);
  });

  it("refuses what Telegram would refuse, and shortens a long caption", async () => {
    const t = await setup({ topics: false });
    for (const [data, message] of [
      [Buffer.alloc(0), "non-empty document"], ["/etc/passwd", "non-empty document"], [Buffer.alloc(50 * 1024 * 1024 + 1), "up to 50 MiB"],
    ] as Array<[Buffer, string]>) {
      await expect(t.service.sendOwnerDocument({ data, fileName: "a.pdf" })).rejects.toThrow(message);
    }
    await expect(t.service.sendOwnerDocument({ data: PDF, fileName: "" })).rejects.toThrow("needs a file name");
    expect(t.calls).toEqual([]);
    await t.service.sendOwnerDocument({ data: PDF, fileName: "a.pdf", caption: "x".repeat(2000) });
    expect(t.documents()[0].caption).toBe(`${"x".repeat(1023)}…`);
  });
});

describe("the email that started a run", () => {
  const VERIFIED = "mx.example.test; dmarc=pass header.from=shop.example";
  const SENDER = "Shop <orders@shop.example>";
  const attachment = { filename: "order.pdf", contentType: "application/pdf", content: PDF };
  const config = (over: Partial<Automation> = {}): Automation => ({
    id: "auto_1", revision: 1, enabled: true, retired: false, nextAt: null, name: "Orders", handler: "any handler", version: 1,
    mode: "live", parameters: {}, trigger: { kind: "mail", account: "home" }, ...over,
  });

  async function captured(sent: Parameters<ReturnType<typeof emailFixture>["inbox"]>[0] = {}) {
    const t = emailFixture();
    open.push(t.database);
    const events: string[] = [];
    const store = { list: () => [config()], admit: (_id: string, _revision: number, eventKey: string) => events.push(eventKey) };
    const mail = new AutomationMail(t.database, store as unknown as RunStore, t.emails);
    mail.start();
    await t.listen();
    const order = async (over: typeof sent = {}) => {
      const email = t.inbox({
        fromAddr: SENDER, ccAddrs: "Bob <bob@shop.example>", subject: "Your order", textBody: "Your order\nis on its way.",
        headers: { authenticationResults: VERIFIED, references: "<earlier@mail.test>" }, ...over,
      });
      await t.check();
      return email;
    };
    const email = await order(sent);
    const fetchOriginal = vi.fn(async (..._args: unknown[]): Promise<OriginalMail> => ({ ...email, attachments: [attachment] }));
    t.transport.fetchOriginal = fetchOriginal;
    const guard = vi.fn();
    const ctx = (run: Partial<Execution["run"]> = {}, over: Partial<Automation> = {}) => ({
      config: config(over), token: "t", signal: new AbortController().signal, guard, checkpoint: () => undefined,
      run: { id: "run_1", eventKey: events[0], preview: false, ...run },
    }) as Execution;
    return { ...t, mail, email, events, order, ctx, guard, fetchOriginal };
  }
  const refused = (code: string) => expect.objectContaining({ name: "MailRefused", code });

  it("reads Toro's own copy, without opening the mailbox or showing the login", async () => {
    const t = await captured();
    const record = t.mail.readTriggerMail(t.ctx());
    const account = t.emails.getAccountBySlug("home")!;
    expect(record).toEqual({
      mailRefId: t.events[0].slice("mail:".length), accountSlug: "home", accountId: account.id, mailbox: "INBOX", uidValidity: "1", uid: 1,
      messageId: "<inbox-1@mail.test>", from: SENDER, to: ME, cc: null, subject: "Your order", date: t.email.sentAt,
      textBody: "Your order\nis on its way.", snippet: "Your order is on its way.",
      emailCacheId: t.emails.listEmails()[0].id,
    });
    expect(t.mail.readTriggerMail(t.ctx({ preview: true }))).toEqual(record);
    expect(t.fetchOriginal).not.toHaveBeenCalled();
  });

  it("fetches the whole email with its attachments", async () => {
    const t = await captured();
    const original = await t.mail.fetchTriggerOriginal(t.ctx());
    expect(original).toMatchObject({ messageId: "<inbox-1@mail.test>", ccAddrs: "Bob <bob@shop.example>", textBody: "Your order\nis on its way." });
    expect(original!.attachments).toEqual([attachment]);
    expect(t.fetchOriginal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slug: "home" }),
      { mailbox: "INBOX", uidValidity: "1", uid: 1, messageId: "<inbox-1@mail.test>" },
      expect.any(AbortSignal),
    );
    expect(t.guard).toHaveBeenCalledTimes(2);
    expect(await t.mail.fetchTriggeredMail(t.ctx())).toEqual(original);
  });

  it("returns null for a run no email started", async () => {
    const t = await captured();
    for (const eventKey of ["manual:1", "cron:2026-12-24T08:00:00.000Z"]) {
      const ctx = t.ctx({ eventKey }, { trigger: { kind: "manual" } });
      expect([await t.mail.fetchTriggeredMail(ctx), await t.mail.fetchTriggerOriginal(ctx)]).toEqual([null, null]);
    }
    expect(t.fetchOriginal).not.toHaveBeenCalled();
  });

  it("refuses an unknown email, another mailbox and a changed account, in both ways of reading", async () => {
    const t = await captured();
    const contexts = [
      t.ctx({ eventKey: "mail:mailref_unknown" }), t.ctx({}, { trigger: { kind: "mail", account: "work" } }), t.ctx({}, { trigger: { kind: "manual" } }),
    ];
    for (const ctx of contexts) {
      await expect(t.mail.fetchTriggeredMail(ctx)).rejects.toEqual(refused("mailbox_changed"));
      await expect(t.mail.fetchTriggerOriginal(ctx)).rejects.toEqual(refused("mailbox_changed"));
    }
    t.database.sqlite.exec("UPDATE email_accounts SET username = 'someone@example.test'");
    await expect(t.mail.fetchTriggerOriginal(t.ctx())).rejects.toEqual(refused("mailbox_changed"));
    expect(t.fetchOriginal).not.toHaveBeenCalled();
  });

  it("keeps the checks on the original: previews, sender and Message-ID", async () => {
    const t = await captured();
    await expect(t.mail.fetchTriggerOriginal(t.ctx({ preview: true }))).rejects.toEqual(refused("preview_reads_no_mail"));
    t.fetchOriginal.mockResolvedValueOnce({ ...t.email, attachments: [], headers: { authenticationResults: VERIFIED.replace("pass", "fail") } });
    await expect(t.mail.fetchTriggerOriginal(t.ctx())).rejects.toEqual(refused("unverified_sender"));
    t.fetchOriginal.mockResolvedValueOnce({ ...t.email, attachments: [], messageId: "<other@mail.test>" });
    await expect(t.mail.fetchTriggerOriginal(t.ctx())).rejects.toEqual(refused("mail_changed"));

    const anonymous = await captured({ messageId: undefined });
    await expect(anonymous.mail.fetchTriggerOriginal(anonymous.ctx())).rejects.toEqual(refused("unidentified_mail"));
    expect(anonymous.fetchOriginal).not.toHaveBeenCalled();
  });

  it("says so when retention deleted the copy, while the original can still be fetched", async () => {
    const t = await captured();
    t.database.sqlite.exec("DELETE FROM email_cache");
    expect(t.emails.listEmails()).toEqual([]);
    expect((await t.mail.fetchTriggerOriginal(t.ctx()))?.attachments).toHaveLength(1);
  });

  it("does not mistake the email that took over the number after the mailbox was rebuilt", async () => {
    const t = await captured();
    t.boxes.INBOX = { uidValidity: "2", mails: [] };
    await t.check();
    const replacement = await t.order({ messageId: "<fresh@mail.test>", subject: "Another order" });
    expect(t.events).toHaveLength(2);
    t.fetchOriginal.mockResolvedValue({ ...replacement, attachments: [] });
    await expect(t.mail.fetchTriggerOriginal(t.ctx())).rejects.toEqual(refused("mail_changed"));
    expect(t.fetchOriginal.mock.lastCall![1]).toMatchObject({ uidValidity: "1", uid: 1, messageId: "<inbox-1@mail.test>" });
    expect(await t.mail.fetchTriggerOriginal(t.ctx({ eventKey: t.events[1] }))).toMatchObject({
      uid: 1, messageId: "<fresh@mail.test>", subject: "Another order",
    });
    expect(t.fetchOriginal.mock.lastCall![1]).toMatchObject({ uidValidity: "2", uid: 1, messageId: "<fresh@mail.test>" });
  });
});
