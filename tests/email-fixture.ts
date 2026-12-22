import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { dismissDraftsWhenHandled } from "../src/services/answered-drafts.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { AttentionService } from "../src/services/attention.service.js";
import type { ContextNotification } from "../src/services/chat-context.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailListenerService } from "../src/services/email-listener.service.js";
import {
  EmailService, type EmailTransportAdapter, type FetchedImapMessage, type ReadFlag, type SendEmailInput,
} from "../src/services/email.service.js";
import type { EmailHeaders } from "../src/services/email-headers.js";
import { ImportanceRulesStore } from "../src/services/importance-rules.js";
import { createLogger } from "../src/utils/logger.js";

export const ME = "me@example.test";

export interface SortReply {
  category: string; context: string; important: boolean; needs_reply: boolean;
  email_number: number; summary: string; reminders: unknown[];
}
export const sorted = (over: Partial<SortReply> = {}): SortReply => ({
  category: "person", context: "Works with Edoardo on the garden plan.", important: true, needs_reply: true,
  email_number: 1, summary: "Asks which day suits you", reminders: [], ...over,
});

/** Real services on an in-memory database, with a mailbox and an AI the test controls. */
export function emailFixture(env: Record<string, string> = {}) {
  const database = createDatabase(":memory:");
  const config = loadConfig({ TORO_DB_PATH: ":memory:", ...env });
  const logger = createLogger("silent");
  const conversations = new ConversationService(database);
  const approvals = new ApprovalService(database);

  const boxes: Record<string, { uidValidity: string; mails: FetchedImapMessage[] }> = {
    INBOX: { uidValidity: "1", mails: [] }, Sent: { uidValidity: "1", mails: [] },
  };
  const sent: Array<SendEmailInput<unknown>> = [];
  const flagged: Array<Pick<ReadFlag, "uid" | "isRead">> = [];
  const server = { down: false };
  const transport: EmailTransportAdapter = {
    fetchMessages: async (_account, { mailbox }) => boxes[mailbox].mails,
    listMailboxes: async () => [{ path: "INBOX" }, { path: "Sent", specialUse: "\\Sent" }],
    fetchNewMail: async (_account, wanted, limit) => wanted.map(({ mailbox, cursor }) => {
      const { uidValidity, mails } = boxes[mailbox];
      const end = mails.at(-1)?.uid ?? 0;
      if (!cursor || cursor.uidValidity !== uidValidity) {
        return { mailbox, cursor: { uidValidity, lastUid: end }, messages: [], more: false };
      }
      const fresh = mails.filter((m) => m.uid > cursor.lastUid);
      const messages = fresh.slice(0, limit);
      return {
        mailbox, messages, more: fresh.length > messages.length,
        cursor: { uidValidity, lastUid: messages.at(-1)?.uid ?? cursor.lastUid },
      };
    }),
    sendMessage: async (_account, input) => {
      sent.push(input);
      return { messageId: `<toro-${sent.length}@example.test>`, accepted: [input.to] };
    },
    setReadFlags: async (_account, flags) => {
      if (server.down) throw new Error("no answer");
      for (const { mailbox, uid, isRead } of flags) {
        flagged.push({ uid, isRead });
        for (const m of boxes[mailbox].mails) if (m.uid === uid) m.isRead = isRead;
      }
    },
    testConnection: async () => ({ imapOk: true, smtpOk: true, details: "ok" }),
  };
  const emails = new EmailService(database, approvals, logger, transport, { retentionDays: 90 });
  emails.addAccount({
    slug: "home", emailAddress: ME, imapHost: "imap.example.test", smtpHost: "smtp.example.test",
    username: ME, password: "x",
  });

  const calls: StructuredCompletionParams[] = [];
  const answers = { sort: (_prompt: string): SortReply => sorted(), draft: () => "Ciao, martedì va bene.\n\nEdoardo", context: "" };
  const ai: AiProvider = {
    name: "fake",
    healthCheck: async () => ({ ok: true, details: "ok" }),
    completeStructured: async <T>(params: StructuredCompletionParams) => {
      calls.push(params);
      return (params.schemaName === "email_sort" ? answers.sort(params.userPrompt) : { reply: answers.draft(), context: answers.context }) as T;
    },
  };
  const attention = new AttentionService(config, database, conversations, ai, logger);
  dismissDraftsWhenHandled(attention, approvals, logger);
  const pings: string[] = [];
  attention.setNotifier(async (n) => void pings.push(`${n.reason}:${n.summary}`));

  const clock = { offset: 0 };
  const listener = new EmailListenerService(
    config, database, emails, conversations, attention, approvals, ai, new ImportanceRulesStore(database), logger,
    () => Date.now() + clock.offset
  );
  const cards: ContextNotification[] = [];
  listener.setNotifier(async (n) => void cards.push(n));

  const deliver = (mailbox: string, input: Partial<FetchedImapMessage> & { headers?: EmailHeaders } = {}) => {
    const { mails } = boxes[mailbox];
    const uid = (mails.at(-1)?.uid ?? 0) + 1;
    const at = new Date(Date.now() - 1000).toISOString();
    const mail: FetchedImapMessage = {
      uid, messageId: `<${mailbox.toLowerCase()}-${uid}@mail.test>`, fromAddr: "Ada Rossi <ada@friends.test>", toAddrs: ME,
      subject: "Garden plan", textBody: "Which day suits you, Tuesday or Friday?", sentAt: at, receivedAt: at,
      isRead: false, isFlagged: false, headers: {}, ...input,
    };
    mails.push(mail);
    return mail;
  };
  const sender = (address = "ada@friends.test") => conversations.getConversationByExternalId("email", address);
  const outcomes = () => database.sqlite.prepare("SELECT status || ':' || outcome FROM email_intake ORDER BY rowid").pluck().all();
  const drafts = (status = "pending") => database.sqlite
    .prepare("SELECT * FROM pending_actions WHERE action_type = 'send_email' AND status = ?").all(status) as Array<{
      id: string; payload_json: string; source_conversation_id: string;
    }>;

  return {
    database, config, logger, conversations, approvals, attention, emails, listener, ai, answers, calls, boxes, sent, flagged, server, transport, pings, cards,
    clock, sender, outcomes, drafts,
    inbox: (input?: Parameters<typeof deliver>[1]) => deliver("INBOX", input),
    outbox: (input?: Parameters<typeof deliver>[1]) => deliver("Sent", { fromAddr: ME, toAddrs: "ada@friends.test", ...input }),
    check: () => listener.checkAccount("home"),
    /** Turned on with the mailbox position already known */
    listen: async () => {
      emails.setListening("home", true);
      await listener.checkAccount("home");
    },
    alerts: () => attention.listBoardEntries().waiting.map((e) => ({ summary: e.item.summary, reason: e.item.reason, priority: e.item.priority })),
  };
}
