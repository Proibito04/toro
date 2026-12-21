import { describe, expect, it } from "vitest";
import { mobileDecision } from "../src/api/decisions.routes.js";
import type { ApiServerDeps } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { dismissDraftsWhenHandled } from "../src/services/answered-drafts.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { AttentionService } from "../src/services/attention.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { createLogger } from "../src/utils/logger.js";

const SEC = 1000;

function setup() {
  const database = createDatabase(":memory:");
  const config = loadConfig({ TORO_DB_PATH: ":memory:" });
  const logger = createLogger("silent");
  const conversations = new ConversationService(database);
  const approvals = new ApprovalService(database);
  const ai: AiProvider = {
    name: "unused",
    healthCheck: async () => ({ ok: true, details: "ok" }),
    completeStructured: async () => {
      throw new Error("no AI in these tests");
    },
  };
  const attention = new AttentionService(config, database, conversations, ai, logger);
  dismissDraftsWhenHandled(attention, approvals, logger);
  let changes = 0;
  approvals.onChange(() => changes++);

  const whatsapp = conversations.getOrCreateConversation({
    source: "whatsapp", externalId: "393331112222@s.whatsapp.net", chatType: "dm", title: "Sam",
  });
  const telegram = conversations.getOrCreateConversation({
    source: "telegram_user", externalId: "5550001", chatType: "dm", title: "Alex",
  });
  const other = conversations.getOrCreateConversation({
    source: "whatsapp", externalId: "393339998888@s.whatsapp.net", chatType: "dm", title: "Robin",
  });

  const draftWhatsApp = (jid: string, text = "Sì, domani ci sono") =>
    approvals.createPendingAction({
      actionType: "send_whatsapp_message", payload: { jid, text }, previewText: text,
    });
  const draftTelegram = (externalChatId: string, text = "Arrivo alle 9") =>
    approvals.createPendingAction({
      actionType: "send_telegram_message", payload: { externalChatId, text }, previewText: text,
    });

  /** A message in the chat from Edoardo, `offsetMs` from now (as the phone would sync it). */
  const iWrite = (
    conversation: typeof whatsapp,
    content: string,
    opts: { offsetMs?: number; sentByToro?: boolean } = {}
  ) => {
    const { message } = conversations.appendMessage({
      conversationId: conversation.id,
      role: "user",
      senderName: "Me",
      content,
      sentAt: new Date(Date.now() + (opts.offsetMs ?? SEC)).toISOString(),
      ...(opts.sentByToro ? { metadata: { sentByToroApproved: true } } : {}),
    });
    attention.onIncoming({
      platform: conversation.source === "whatsapp" ? "whatsapp" : "telegram",
      conversation,
      message,
      fromMe: true,
      mentionsMe: false,
      monitored: false,
    });
  };

  const status = (id: string) => approvals.getAction(id)?.status;
  return {
    database, conversations, approvals, attention, whatsapp, telegram, other,
    draftWhatsApp, draftTelegram, iWrite, status, changes: () => changes,
  };
}

describe("reply drafts Edoardo already answered", () => {
  it("leave the queue when he replies from his phone, and only for that chat", () => {
    const t = setup();
    const stale = t.draftWhatsApp(t.whatsapp.externalId);
    const elsewhere = t.draftWhatsApp(t.other.externalId);
    const reminder = t.approvals.createPendingAction({
      actionType: "create_reminder", sourceConversationId: t.whatsapp.id,
      payload: { title: "Portare il libro" }, previewText: "Portare il libro",
    });
    const before = t.changes();

    t.iWrite(t.whatsapp, "ci sono, a domani");

    expect(t.status(stale.id)).toBe("rejected");
    expect(JSON.parse(t.approvals.getAction(stale.id)!.resultJson!)).toEqual({ dismissed: "answered_in_chat" });
    expect(t.status(elsewhere.id)).toBe("pending");
    // A TODO found in the chat is still worth deciding on
    expect(t.status(reminder.id)).toBe("pending");
    expect(t.approvals.listPendingActions().map((a) => a.id)).not.toContain(stale.id);
    // The Jobs dashboard, Telegram cards and the app's live stream all hear about it
    expect(t.changes()).toBeGreaterThan(before);
  });

  it("leave the queue when he reacts to the chat", () => {
    const t = setup();
    const stale = t.draftTelegram(t.telegram.externalId);
    t.attention.markAnsweredByExternalId("telegram_user", t.telegram.externalId, new Date(Date.now() + SEC).toISOString());
    expect(t.status(stale.id)).toBe("rejected");
  });

  it("leave the queue when he closes the chat's alert", () => {
    const t = setup();
    const { message } = t.conversations.appendMessage({
      conversationId: t.whatsapp.id, role: "member", senderName: "Sam",
      content: "Domani ci sei?", sentAt: new Date(Date.now() - 60 * SEC).toISOString(),
    });
    const itemId = t.attention.trackNotified({ conversation: t.whatsapp, message, summary: "Ti chiede se domani ci sei" });
    const stale = t.draftWhatsApp(t.whatsapp.externalId);

    expect(t.attention.dismiss(itemId!)).toBe(true);

    expect(t.status(stale.id)).toBe("rejected");
    expect(JSON.parse(t.approvals.getAction(stale.id)!.resultJson!)).toEqual({ dismissed: "alert_dismissed" });
  });

  it("stay when the message is one Toro sent for an approved draft", () => {
    const t = setup();
    const approved = t.draftWhatsApp(t.whatsapp.externalId, "Controllo subito.");
    const later = t.draftWhatsApp(t.whatsapp.externalId, "Fatto, ora funziona.");
    t.approvals.registerHandler("send_whatsapp_message", async () => ({ sent: true }));

    // Toro's own record of the message it sent
    t.iWrite(t.whatsapp, "Controllo subito.", { sentByToro: true });
    expect(t.status(later.id)).toBe("pending");

    // The same message coming back from WhatsApp without Toro's mark
    return t.approvals.approveAction(approved.id).then(() => {
      t.iWrite(t.whatsapp, "Controllo subito.");
      expect(t.status(later.id)).toBe("pending");
      t.iWrite(t.whatsapp, "In realtà ti scrivo io dopo");
      expect(t.status(later.id)).toBe("rejected");
    });
  });

  it("stay when they were drafted after his message", () => {
    const t = setup();
    t.iWrite(t.whatsapp, "ti chiamo dopo", { offsetMs: -60 * SEC });
    const fresh = t.draftWhatsApp(t.whatsapp.externalId);
    t.iWrite(t.whatsapp, "vecchio messaggio sincronizzato in ritardo", { offsetMs: -30 * SEC });
    expect(t.status(fresh.id)).toBe("pending");
  });

  it("tell the app why the draft went away", () => {
    const t = setup();
    const stale = t.draftWhatsApp(t.whatsapp.externalId);
    t.iWrite(t.whatsapp, "ci sono");
    const deps = {
      approvalService: t.approvals,
      conversationService: t.conversations,
      codexService: { getProjectById: () => null },
    } as unknown as ApiServerDeps;
    const shown = mobileDecision(deps, t.approvals.getAction(stale.id)!);
    expect(shown).toMatchObject({ status: "rejected", dismissedReason: "answered_in_chat" });
  });
});

describe("Telegram approval cards", () => {
  it("are taken down once every proposal on them is settled, unless their own buttons answered them", () => {
    const t = setup();
    const a = t.draftWhatsApp(t.whatsapp.externalId);
    const b = t.draftTelegram(t.telegram.externalId);
    const c = t.draftWhatsApp(t.other.externalId);
    t.approvals.trackCard({ chatId: "42", messageId: 1, mode: "delete" }, [a.id]);
    t.approvals.trackCard({ chatId: "42", messageId: 2, mode: "strip" }, [a.id, b.id]);
    t.approvals.trackCard({ chatId: "42", messageId: 3, mode: "delete" }, [c.id]);
    expect(t.approvals.takeSettledCards()).toEqual([]);

    t.iWrite(t.whatsapp, "ci sono");
    expect(t.approvals.takeSettledCards()).toEqual([{ chatId: "42", messageId: 1, mode: "delete" }]);
    // Returned once only
    expect(t.approvals.takeSettledCards()).toEqual([]);

    t.approvals.rejectAction(b.id);
    expect(t.approvals.takeSettledCards()).toEqual([{ chatId: "42", messageId: 2, mode: "strip" }]);

    t.approvals.untrackCard("42", 3);
    t.approvals.rejectAction(c.id);
    expect(t.approvals.takeSettledCards()).toEqual([]);
  });
});
