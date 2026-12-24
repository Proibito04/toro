import type { ToroDatabase } from "../db/client.js";
import type { ConversationRow, EmailCacheRow, MessageRow } from "../db/schema.js";
import { safeJsonParse } from "../utils/ids.js";
import { AlertReplyError, proposeReply } from "./alert-reply.js";
import type { ApprovalService } from "./approval.service.js";
import { MAX_SENDER_CONTEXT_CHARS, type AttentionService } from "./attention.service.js";
import { emailOriginOf } from "./chat-reply.js";
import type { ConversationService } from "./conversation.service.js";
import { readableEmail } from "./email-body.js";
import { displayName, emailAddresses, newEmailText, type EmailHeaders } from "./email-headers.js";
import type { EmailService } from "./email.service.js";

type Email = EmailCacheRow & { accountSlug: string };

export interface EmailReaderDeps {
  database: ToroDatabase;
  emailService: EmailService;
  conversationService: ConversationService;
  approvalService: ApprovalService;
  attentionService: AttentionService;
}

/** Folders whose emails are not part of an exchange: never sent, or thrown away */
const ASIDE = /\b(drafts?|bozze|trash|cestino|deleted|spam|junk|indesiderata)\b/i;
/** Earlier emails with the same person: enough to follow the thread, in the reader and for the AI */
const HISTORY = 5;

/** The email screens of the Android app: a clean list, one email with its context, and the reply to it. */
export class EmailReaderService {
  constructor(private readonly deps: EmailReaderDeps) {}

  /** Received mail, newest first. A search looks in every folder Toro has a copy of. */
  list(filter: { accountSlug?: string; unreadOnly?: boolean; query?: string; limit: number }) {
    const { emailService, database } = this.deps;
    const { query, ...rest } = filter;
    const own = emailService.ownAddresses();
    const mails = query ? emailService.searchEmails(query, rest) : emailService.listEmails({ ...rest, mailbox: "INBOX" });
    const unread = database.sqlite.prepare(`
      SELECT COUNT(*) FROM email_cache e JOIN email_accounts a ON a.id = e.account_id
      WHERE e.is_read = 0 AND e.mailbox = 'INBOX' AND (@slug IS NULL OR a.slug = @slug)
    `).pluck().get({ slug: filter.accountSlug?.trim().toLowerCase() ?? null }) as number;
    return {
      unread,
      hasMore: mails.length === filter.limit,
      messages: mails.map((mail) => ({
        ...summary(mail, own),
        hasDraft: Boolean(this.deps.approvalService.openEmailReply(mail.messageId)),
      })),
    };
  }

  /** One email to read: clean text, the quoted thread apart, and what Toro knows about its sender. */
  read(id: string) {
    const { emailService, approvalService } = this.deps;
    const mail = this.email(id);
    const own = emailService.ownAddresses();
    const base = summary(mail, own);
    const person = base.outgoing ? emailAddresses(mail.toAddrs)[0] : emailAddresses(mail.fromAddr)[0];
    const conversation = person ? this.senderConversation(person) : null;
    return {
      ...base,
      ...readableEmail(mail.textBody),
      canReply: !base.outgoing && this.origin(mail)?.canReply === true,
      draftActionId: approvalService.openEmailReply(mail.messageId)?.id ?? null,
      answeredAt: this.answeredAt(mail, own),
      context: conversation?.summary ?? null,
      history: person
        ? this.exchange(mail, person, own).slice(-3).reverse().map(({ id, subject, sentAt, fromAddr }) => ({
            id, subject, sentAt, outgoing: isOwn(fromAddr, own),
          }))
        : [],
    };
  }

  /**
   * The reply that waits for his approval: `text` when he wrote it, otherwise drafted by the AI from the
   * email, the earlier ones and the sender's context. It belongs to the sender's conversation, as for the
   * mail Toro listens to, so it is one draft everywhere and leaves when he answers himself.
   */
  async propose(id: string, text?: string): Promise<{ actionId: string }> {
    const { attentionService, conversationService } = this.deps;
    const mail = this.email(id);
    const own = this.deps.emailService.ownAddresses();
    if (isOwn(mail.fromAddr, own)) throw new AlertReplyError(409, "Questa email l'hai scritta tu.");
    if (!this.origin(mail)?.canReply) throw new AlertReplyError(409, "Questo mittente non legge le risposte.");
    const sender = emailAddresses(mail.fromAddr)[0];
    if (!sender || conversationService.isExcluded("email", sender)) {
      throw new AlertReplyError(409, "Hai escluso questo mittente. Riattivalo in Chat e contesti per rispondere da qui.");
    }
    // Prepared by ChatGPT or before Toro knew this sender: still the one reply to this email
    const waiting = this.deps.approvalService.openEmailReply(mail.messageId);
    if (waiting && !text) return { actionId: waiting.id };
    if (waiting) throw new AlertReplyError(409, "C'è già una bozza per questa email. Aprila per modificarla.");

    const { conversation, message } = this.remember(mail, sender, own);
    return proposeReply(this.deps, {
      conversation, messageId: message.id, requester: conversation.title, again: true,
      write: async () => {
        const draft = await attentionService.draftEmailReply(conversation, message);
        // Excluded or cleared while the AI was writing: its messages are gone, and so is the context
        if (conversationService.getMessage(message.id)) this.saveContext(conversation.id, message.sentAt, draft.context);
        return draft;
      },
    }, { text });
  }

  // ------------------------------------------------------------------ internals

  private email(id: string): Email {
    const mail = this.deps.emailService.readEmail(id);
    if (!mail) throw Object.assign(new Error("Email non trovata."), { statusCode: 404 });
    return mail;
  }

  private origin(mail: Email) {
    const account = this.deps.emailService.getAccountBySlug(mail.accountSlug);
    const headers = safeJsonParse<EmailHeaders>(this.deps.emailService.getIntake(mail.id)?.headersJson, {});
    return account && emailOriginOf(mail, account, headers);
  }

  private senderConversation(address: string): ConversationRow | null {
    const { conversationService } = this.deps;
    return conversationService.isExcluded("email", address)
      ? null : conversationService.getConversationByExternalId("email", address);
  }

  /** What he and this person wrote to each other before this email, oldest first. */
  private exchange(mail: Email, person: string, own: ReadonlySet<string>): Email[] {
    const { database, emailService } = this.deps;
    const escaped = person.replace(/[\\%_]/g, "\\$&");
    const rows = database.sqlite.prepare(`
      SELECT id, mailbox, from_addr AS fromAddr, to_addrs AS toAddrs, message_id AS messageId FROM email_cache
      WHERE sent_at < @before AND id != @id AND (from_addr LIKE @like ESCAPE '\\' OR to_addrs LIKE @like ESCAPE '\\')
      ORDER BY sent_at DESC LIMIT 60
    `).all({ before: mail.sentAt, id: mail.id, like: `%${escaped}%` }) as Array<Pick<Email, "id" | "mailbox" | "fromAddr" | "toAddrs" | "messageId">>;
    const seen = new Set<string>();
    const ids = rows.filter((row) => {
      // The same email can be in two folders
      if (ASIDE.test(row.mailbox) || seen.has(row.messageId ?? row.id)) return false;
      const from = emailAddresses(row.fromAddr);
      if (!from.includes(person) && !(isOwn(row.fromAddr, own) && emailAddresses(row.toAddrs).includes(person))) return false;
      seen.add(row.messageId ?? row.id);
      return true;
    }).slice(0, HISTORY).map((row) => row.id);
    return emailService.readEmailsBatch(ids).reverse();
  }

  /** Stores the email and the ones before it in the sender's conversation, as the listener does. */
  private remember(mail: Email, sender: string, own: ReadonlySet<string>): { conversation: ConversationRow; message: MessageRow } {
    const { conversationService, database } = this.deps;
    return database.sqlite.transaction(() => {
      const conversation = conversationService.getOrCreateConversation({
        source: "email", externalId: sender, chatType: "dm", title: displayName(mail.fromAddr),
      });
      const append = (email: Email) => {
        const mine = isOwn(email.fromAddr, own);
        return conversationService.appendMessage({
          conversationId: conversation.id,
          role: mine ? "user" : "member",
          content: [mine ? "" : email.subject, newEmailText(email.textBody)].filter(Boolean).join("\n\n") || email.subject,
          externalMsgId: email.messageId ?? email.id,
          senderId: mine ? undefined : conversation.externalId,
          senderName: mine ? "Edoardo" : conversation.title,
          metadata: mine ? undefined : { email: this.origin(email) },
          sentAt: email.sentAt,
        }).message;
      };
      for (const earlier of this.exchange(mail, sender, own)) append(earlier);
      return { conversation, message: append(mail) };
    }).immediate();
  }

  private saveContext(conversationId: string, coversUntil: string, context?: string): void {
    const { conversationService } = this.deps;
    const current = conversationService.getConversationById(conversationId);
    // An older email must not replace what Toro learned from newer ones
    if (!context || !current || (current.summary && current.summaryUntil && current.summaryUntil > coversUntil)) return;
    conversationService.setConversationContext(conversationId, { context, coversUntil, maxChars: MAX_SENDER_CONTEXT_CHARS });
  }

  /** When he answered this very email: from another app (once Toro has his Sent mail) or through Toro. */
  private answeredAt(mail: Email, own: ReadonlySet<string>): string | null {
    if (!mail.messageId) return null;
    const { sqlite } = this.deps.database;
    const replies = sqlite.prepare(`
      SELECT from_addr AS fromAddr, mailbox, sent_at AS sentAt FROM email_cache
      WHERE id != ? AND sent_at >= ? AND instr(thread_refs, ?) > 0
    `).all(mail.id, mail.sentAt, mail.messageId) as Array<{ fromAddr: string; mailbox: string; sentAt: string }>;
    const byToro = sqlite.prepare(`
      SELECT MAX(resolved_at) FROM pending_actions
      WHERE action_type = 'send_email' AND status = 'executed' AND json_extract(payload_json, '$.inReplyTo') = ?
    `).pluck().get(mail.messageId) as string | null;
    return [
      ...replies.filter((r) => isOwn(r.fromAddr, own) && !ASIDE.test(r.mailbox)).map((r) => r.sentAt),
      ...(byToro ? [byToro] : []),
    ].sort().at(-1) ?? null;
  }
}

function isOwn(from: string, own: ReadonlySet<string>): boolean {
  return emailAddresses(from).some((address) => own.has(address));
}

/** What the list needs: no body, and names already apart from addresses. */
function summary(mail: Email, own: ReadonlySet<string>) {
  const { id, accountSlug, subject, sentAt, isRead, isFlagged } = mail;
  return {
    id, accountSlug, subject, sentAt, isRead, isFlagged,
    snippet: preview(mail.textBody),
    fromName: displayName(mail.fromAddr),
    fromAddress: emailAddresses(mail.fromAddr)[0] ?? mail.fromAddr,
    to: mail.toAddrs.split(",").map((to) => displayName(to)).filter(Boolean).join(", "),
    // A note to himself arrives in the inbox like any other email
    outgoing: mail.mailbox !== "INBOX" && isOwn(mail.fromAddr, own),
  };
}

/** The first words he would read. Taken from the email itself: the stored snippet can end in the middle of a link. */
function preview(textBody: string): string {
  return readableEmail(textBody.slice(0, 5000)).body
    .replace(/[[<]?https?:\/\/\S*/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
}
