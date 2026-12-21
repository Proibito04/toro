import { and, desc, eq } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { simpleParser } from "mailparser";
import type { ToroDatabase } from "../db/client.js";
import {
  emailAccounts,
  emailCache,
  pendingEmailAttachments,
  type EmailAccountRow,
  type EmailCacheRow,
  type PendingActionRow,
} from "../db/schema.js";
import { toSafeFtsQuery } from "../db/fts.js";
import { newId, nowIso } from "../utils/ids.js";
import type { ApprovalService } from "./approval.service.js";
import type { Logger } from "../utils/logger.js";
import { attachmentDirectory } from "./attachment.service.js";
import { prepareEmailAttachments, type EmailAttachment, type EmailAttachmentInput } from "./email-attachments.js";
import { EMAIL_SECRET_FILE, emailPassword } from "./email-secret.js";
import { ASK_PATTERN } from "./attention-patterns.js";

const TRIAGE_PREFIX = "email_triage:";
const DEADLINE_PATTERN = /\b(scadenz[ae]|scade|entro (oggi|domani)|deadline|due (today|tomorrow|by))\b/i;

export interface AddEmailAccountInput {
  slug: string;
  emailAddress: string;
  displayName?: string;
  imapHost: string;
  imapPort?: number;
  imapSecure?: boolean;
  smtpHost: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  username: string;
  password: string;
  smtpUsername?: string | null;
  smtpPassword?: string | null;
}

export interface SendEmailInput<Attachment = EmailAttachmentInput> {
  accountSlug: string;
  to: string;
  cc?: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  attachments?: Attachment[];
  /** Raw pre-humanizer draft (optional, stored on PendingAction for Restyle/Original toggle) */
  originalText?: string;
  humanized?: boolean;
  register?: string;
}

type PendingAttachment = Omit<EmailAttachment, "content"> & { sizeBytes: number };

export interface EmailMailboxInfo {
  path: string;
  specialUse?: string;
}

export interface FetchedImapMessage {
  uid: number;
  messageId?: string;
  fromAddr: string;
  toAddrs: string;
  subject: string;
  textBody: string;
  sentAt: string;
  isRead: boolean;
  isFlagged: boolean;
}

export interface SentMessage {
  messageId: string;
  accepted: string[];
  /** The exact bytes handed to SMTP, so the Sent copy matches what recipients got. */
  raw?: Buffer;
}

// These providers file SMTP submissions in Sent themselves; another copy would be a duplicate.
const SAVES_SENT_ITSELF = /(^|\.)(gmail|googlemail|office365|outlook)\.com$/i;

export interface EmailTransportAdapter {
  fetchMessages(
    account: EmailAccountRow,
    options: { mailbox: string; limit: number }
  ): Promise<FetchedImapMessage[]>;
  listMailboxes?(account: EmailAccountRow): Promise<EmailMailboxInfo[]>;
  sendMessage(
    account: EmailAccountRow,
    input: SendEmailInput<EmailAttachment>
  ): Promise<SentMessage>;
  /** Stores a sent message in a mailbox. Returns false when a copy with that Message-ID is already there. */
  appendMessage?(
    account: EmailAccountRow,
    options: { mailbox: string; raw: Buffer; messageId: string }
  ): Promise<boolean>;
  testConnection(account: EmailAccountRow): Promise<{ imapOk: boolean; smtpOk: boolean; details: string }>;
}

export class RealEmailTransportAdapter implements EmailTransportAdapter {
  private imapClient(account: EmailAccountRow, pass = emailPassword(account)) {
    const client = new ImapFlow({
      host: account.imapHost,
      port: account.imapPort,
      secure: account.imapSecure,
      tls: { rejectUnauthorized: true },
      auth: {
        user: account.username,
        pass,
      },
      logger: false,
    });
    client.on("error", () => client.close());
    return client;
  }

  private smtpTransport(account: EmailAccountRow) {
    const options = {
      host: account.smtpHost,
      port: account.smtpPort,
      secure: account.smtpSecure,
      tls: { rejectUnauthorized: true },
      // Nodemailer can otherwise report success without trying AUTH.
      forceAuth: account.password === EMAIL_SECRET_FILE,
      auth: {
        user: account.smtpUsername || account.username,
        pass: account.smtpPassword || emailPassword(account),
      },
      logger: false as const,
      debug: false,
    };
    return nodemailer.createTransport(options);
  }

  async fetchMessages(
    account: EmailAccountRow,
    options: { mailbox: string; limit: number }
  ): Promise<FetchedImapMessage[]> {
    const pass = emailPassword(account);
    const client = this.imapClient(account, pass);
    // A provider's welcome message can quote the login. Keep it out of the cache and FTS.
    const clean = (text: string) => account.password === EMAIL_SECRET_FILE
      ? text.replaceAll(pass, "[redacted]") : text;
    let lock;
    const results: FetchedImapMessage[] = [];
    try {
      await client.connect();
      lock = await client.getMailboxLock(options.mailbox, { readOnly: true });
      const mailboxInfo = client.mailbox;
      const total = mailboxInfo && typeof mailboxInfo === "object" ? mailboxInfo.exists : 0;
      if (total === 0) return [];

      const start = Math.max(1, total - options.limit + 1);
      const range = `${start}:${total}`;

      for await (const msg of client.fetch(range, {
        uid: true,
        envelope: true,
        flags: true,
        source: true,
      })) {
        let textBody = "";
        if (msg.source) {
          const parsed = await simpleParser(msg.source);
          textBody = (parsed.text ?? "").trim();
          if (!textBody && typeof parsed.html === "string") {
            textBody = parsed.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          }
        }

        const fromList = msg.envelope?.from ?? [];
        const toList = msg.envelope?.to ?? [];
        const fromAddr = fromList
          .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address ?? ""))
          .filter(Boolean)
          .join(", ");
        const toAddrs = toList
          .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address ?? ""))
          .filter(Boolean)
          .join(", ");

        const flags = msg.flags ?? new Set<string>();
        results.push({
          uid: msg.uid,
          messageId: msg.envelope?.messageId && clean(msg.envelope.messageId),
          fromAddr: clean(fromAddr),
          toAddrs: clean(toAddrs),
          subject: clean(msg.envelope?.subject ?? "(no subject)"),
          textBody: clean(textBody).slice(0, 50_000),
          sentAt: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : nowIso(),
          isRead: flags.has("\\Seen"),
          isFlagged: flags.has("\\Flagged"),
        });
      }
    } catch (err) {
      if (account.password === EMAIL_SECRET_FILE) throw new Error("IMAP sync failed");
      throw err;
    } finally {
      lock?.release();
      await client.logout().catch(() => undefined);
    }

    return results;
  }

  async listMailboxes(account: EmailAccountRow): Promise<EmailMailboxInfo[]> {
    const client = this.imapClient(account);
    try {
      await client.connect();
      const boxes = await client.list();
      return boxes.map((b) => ({
        path: b.path,
        ...(b.specialUse ? { specialUse: b.specialUse } : {}),
      }));
    } catch (err) {
      if (account.password === EMAIL_SECRET_FILE) throw new Error("IMAP mailbox listing failed");
      throw err;
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async sendMessage(
    account: EmailAccountRow,
    input: SendEmailInput<EmailAttachment>
  ): Promise<SentMessage> {
    const transporter = this.smtpTransport(account);

    const fromHeader = account.displayName
      ? `"${account.displayName}" <${account.emailAddress}>`
      : account.emailAddress;

    // Build the MIME message once: SMTP gets these bytes and the Sent copy gets the same ones.
    const mail = new MailComposer({
      from: fromHeader,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      text: input.text,
      inReplyTo: input.inReplyTo,
      attachments: input.attachments?.map(({ filename, contentType, content }) => ({
        filename, contentType, content, contentDisposition: "attachment" as const,
      })),
      disableFileAccess: true,
      disableUrlAccess: true,
    }).compile();
    const messageId = mail.messageId();
    const raw = await mail.build();

    const info = await transporter.sendMail({
      envelope: mail.getEnvelope(),
      raw,
      disableFileAccess: true,
      disableUrlAccess: true,
    }).catch((err) => {
      if (account.password === EMAIL_SECRET_FILE) throw new Error("SMTP delivery failed");
      throw err;
    });

    return {
      messageId,
      accepted: (info.accepted ?? []).map(String),
      raw,
    };
  }

  async appendMessage(
    account: EmailAccountRow,
    options: { mailbox: string; raw: Buffer; messageId: string }
  ): Promise<boolean> {
    const client = this.imapClient(account);
    try {
      await client.connect();
      const lock = await client.getMailboxLock(options.mailbox);
      try {
        const existing = await client.search({ header: { "message-id": options.messageId } }, { uid: true });
        if (existing && existing.length > 0) return false;
      } finally {
        lock.release();
      }
      await client.append(options.mailbox, options.raw, ["\\Seen"]);
      return true;
    } catch (err) {
      if (account.password === EMAIL_SECRET_FILE) throw new Error("IMAP append failed");
      throw err;
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async testConnection(
    account: EmailAccountRow
  ): Promise<{ imapOk: boolean; smtpOk: boolean; details: string }> {
    let imapOk = false;
    let smtpOk = false;
    const notes: string[] = [];

    const imap = this.imapClient(account);
    try {
      await imap.connect();
      imapOk = Boolean(imap.authenticated);
      if (!imapOk) notes.push("IMAP authentication failed");
    } catch (err) {
      notes.push(account.password === EMAIL_SECRET_FILE
        ? "IMAP connection failed" : `IMAP error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      await imap.logout().catch(() => undefined);
    }

    const smtp = this.smtpTransport(account);
    try {
      await smtp.verify();
      smtpOk = true;
    } catch (err) {
      notes.push(account.password === EMAIL_SECRET_FILE
        ? "SMTP connection failed" : `SMTP error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      smtp.close();
    }

    return {
      imapOk,
      smtpOk,
      details: notes.length === 0 ? "IMAP and SMTP verified successfully" : notes.join("; "),
    };
  }
}

export type PublicEmailAccount = Omit<EmailAccountRow, "password" | "smtpPassword">;

function toPublicAccount(row: EmailAccountRow): PublicEmailAccount {
  const { password: _password, smtpPassword: _smtpPassword, ...pub } = row;
  return pub;
}

export class EmailService {
  constructor(
    private readonly database: ToroDatabase,
    private readonly approvalService: ApprovalService,
    private readonly logger: Logger,
    private readonly transport: EmailTransportAdapter = new RealEmailTransportAdapter()
  ) {
    this.approvalService.registerHandler("send_email", async (payload, action) => {
      const input = payload as unknown as SendEmailInput<PendingAttachment>;
      const attachments = this.loadPendingAttachments(action.id, input.attachments);
      return this.deliver({ ...input, attachments });
    });
  }

  addAccount(input: AddEmailAccountInput): PublicEmailAccount {
    const slug = input.slug.trim().toLowerCase();
    const existing = this.database.db
      .select()
      .from(emailAccounts)
      .where(eq(emailAccounts.slug, slug))
      .get();

    if (existing) {
      this.database.db
        .update(emailAccounts)
        .set({
          emailAddress: input.emailAddress,
          displayName: input.displayName ?? existing.displayName,
          imapHost: input.imapHost,
          imapPort: input.imapPort ?? 993,
          imapSecure: input.imapSecure ?? true,
          smtpHost: input.smtpHost,
          smtpPort: input.smtpPort ?? 465,
          smtpSecure: input.smtpSecure ?? true,
          username: input.username,
          password: input.password,
          smtpUsername: input.smtpUsername ?? null,
          smtpPassword: input.smtpPassword ?? null,
          enabled: true,
        })
        .where(eq(emailAccounts.id, existing.id))
        .run();

      return toPublicAccount(
        this.database.db.select().from(emailAccounts).where(eq(emailAccounts.id, existing.id)).get()!
      );
    }

    const row: EmailAccountRow = {
      id: newId("mailacct"),
      slug,
      emailAddress: input.emailAddress,
      displayName: input.displayName ?? "",
      imapHost: input.imapHost,
      imapPort: input.imapPort ?? 993,
      imapSecure: input.imapSecure ?? true,
      smtpHost: input.smtpHost,
      smtpPort: input.smtpPort ?? 465,
      smtpSecure: input.smtpSecure ?? true,
      username: input.username,
      password: input.password,
      smtpUsername: input.smtpUsername ?? null,
      smtpPassword: input.smtpPassword ?? null,
      enabled: true,
      lastSyncAt: null,
      createdAt: nowIso(),
    };
    this.database.db.insert(emailAccounts).values(row).run();
    return toPublicAccount(row);
  }

  listAccounts(): PublicEmailAccount[] {
    return this.database.db
      .select()
      .from(emailAccounts)
      .orderBy(emailAccounts.slug)
      .all()
      .map(toPublicAccount);
  }

  getAccountBySlug(slug: string): EmailAccountRow | null {
    return (
      this.database.db
        .select()
        .from(emailAccounts)
        .where(eq(emailAccounts.slug, slug.trim().toLowerCase()))
        .get() ?? null
    );
  }

  removeAccount(slug: string): boolean {
    const account = this.getAccountBySlug(slug);
    if (!account) return false;
    return this.database.sqlite.transaction(() => {
      this.database.sqlite.prepare("DELETE FROM app_settings WHERE key = ?").run(TRIAGE_PREFIX + account.id);
      return this.database.db.delete(emailAccounts).where(eq(emailAccounts.id, account.id)).run().changes > 0;
    })();
  }

  /** Opt in per account. Store only INBOX UIDs, never message text, in the briefing state. */
  setBriefingTriage(slug: string, enabled: boolean): void {
    const acct = this.getAccountBySlug(slug);
    if (!acct) throw new Error(`Email account not found: ${slug}`);
    const key = TRIAGE_PREFIX + acct.id;
    if (!enabled) this.database.sqlite.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
    else if (this.database.getSetting(key) === null) this.database.setSetting(key, "[]");
  }

  private updateBriefingTriage(accountId: string): void {
    const key = TRIAGE_PREFIX + accountId;
    if (this.database.getSetting(key) === null) return;
    const unread = this.database.sqlite.prepare(`
      SELECT uid, subject, snippet, is_flagged FROM email_cache
      WHERE account_id = ? AND mailbox = 'INBOX' AND is_read = 0
      ORDER BY sent_at DESC
    `).iterate(accountId) as IterableIterator<{
      uid: number; subject: string; snippet: string; is_flagged: number;
    }>;
    const alerts: number[] = [];
    for (const mail of unread) {
      const text = `${mail.subject} ${mail.snippet}`;
      if (mail.is_flagged || ASK_PATTERN.test(text) || DEADLINE_PATTERN.test(text)) alerts.push(mail.uid);
      if (alerts.length === 5) break;
    }
    this.database.setSetting(key, JSON.stringify(alerts));
  }

  /** Local alerts appear only in the requested briefing. No push delivery or AI call. */
  listBriefingEmails() {
    return this.database.sqlite.prepare(`
      SELECT a.slug AS accountSlug, e.subject, e.from_addr AS fromAddr,
        (a.enabled AND e.mailbox = 'INBOX' AND e.uid IN (SELECT value FROM json_each(s.value))) AS priority
      FROM email_cache e
      JOIN email_accounts a ON a.id = e.account_id
      LEFT JOIN app_settings s ON s.key = ? || a.id
      WHERE e.is_read = 0
      ORDER BY priority DESC, e.sent_at DESC LIMIT 5
    `).all(TRIAGE_PREFIX) as Array<{
      accountSlug: string; subject: string; fromAddr: string; priority: number;
    }>;
  }

  async testAccount(slug: string) {
    const acct = this.getAccountBySlug(slug);
    if (!acct) throw new Error(`Email account not found: ${slug}`);
    return this.transport.testConnection(acct);
  }

  async syncAccount(
    slug: string,
    options?: { mailbox?: string; limit?: number }
  ): Promise<{ accountSlug: string; syncedCount: number; mailbox: string }> {
    const acct = this.getAccountBySlug(slug);
    if (!acct) throw new Error(`Email account not found: ${slug}`);

    const mailbox = options?.mailbox ?? "INBOX";
    const limit = options?.limit ?? 30;
    const fetched = await this.transport.fetchMessages(acct, { mailbox, limit });
    const ts = nowIso();

    for (const msg of fetched) {
      const snippet = msg.textBody.replace(/\s+/g, " ").trim().slice(0, 240);
      const existing = this.database.db
        .select()
        .from(emailCache)
        .where(
          and(
            eq(emailCache.accountId, acct.id),
            eq(emailCache.mailbox, mailbox),
            eq(emailCache.uid, msg.uid)
          )
        )
        .get();

      if (existing) {
        this.database.db
          .update(emailCache)
          .set({
            fromAddr: msg.fromAddr,
            toAddrs: msg.toAddrs,
            subject: msg.subject,
            snippet,
            textBody: msg.textBody,
            sentAt: msg.sentAt,
            isRead: msg.isRead,
            isFlagged: msg.isFlagged,
            fetchedAt: ts,
          })
          .where(eq(emailCache.id, existing.id))
          .run();
      } else {
        this.database.db
          .insert(emailCache)
          .values({
            id: newId("mail"),
            accountId: acct.id,
            mailbox,
            uid: msg.uid,
            messageId: msg.messageId ?? null,
            fromAddr: msg.fromAddr,
            toAddrs: msg.toAddrs,
            subject: msg.subject,
            snippet,
            textBody: msg.textBody,
            sentAt: msg.sentAt,
            isRead: msg.isRead,
            isFlagged: msg.isFlagged,
            fetchedAt: ts,
          })
          .run();
      }
    }

    if (mailbox === "INBOX") this.updateBriefingTriage(acct.id);
    this.database.db
      .update(emailAccounts)
      .set({ lastSyncAt: ts })
      .where(eq(emailAccounts.id, acct.id))
      .run();

    this.logger.info({ slug, mailbox, count: fetched.length }, "Synced email account");
    return { accountSlug: acct.slug, syncedCount: fetched.length, mailbox };
  }

  async syncAllAccounts(limit: number = 25) {
    const accounts = this.database.db
      .select()
      .from(emailAccounts)
      .where(eq(emailAccounts.enabled, true))
      .all();

    const results = [];
    for (const acct of accounts) {
      try {
        results.push(await this.syncAccount(acct.slug, { limit }));
      } catch (err) {
        this.logger.warn({ err, slug: acct.slug }, "Failed syncing email account");
        results.push({
          accountSlug: acct.slug,
          syncedCount: 0,
          mailbox: "INBOX",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  /** Finds the Sent folder for an IMAP account using \\Sent specialUse or common folder names. */
  async findSentMailbox(slug: string): Promise<string | null> {
    const acct = this.getAccountBySlug(slug);
    if (!acct) throw new Error(`Email account not found: ${slug}`);

    const fallbacks = [
      "[Gmail]/Sent Mail",
      "[Gmail]/Posta inviata",
      "Sent",
      "Sent Messages",
      "Sent Items",
      "INBOX.Sent",
      "Posta inviata",
    ];

    if (this.transport.listMailboxes) {
      try {
        const boxes = await this.transport.listMailboxes(acct);
        const bySpecialUse = boxes.find((b) => b.specialUse?.toLowerCase() === "\\sent");
        if (bySpecialUse) return bySpecialUse.path;

        const lowerMap = new Map(boxes.map((b) => [b.path.toLowerCase(), b.path]));
        for (const name of fallbacks) {
          const hit = lowerMap.get(name.toLowerCase());
          if (hit) return hit;
        }
        const fuzzy = boxes.find((b) => /\b(sent|inviat[ae])\b/i.test(b.path));
        if (fuzzy) return fuzzy.path;
      } catch (err) {
        this.logger.warn({ err, slug }, "Could not list IMAP mailboxes; falling back to default Sent names");
      }
    }

    return "Sent";
  }

  /** Syncs the Sent mailbox for one account or all enabled accounts (used for style harvesting). */
  async syncSentEmails(options?: {
    accountSlug?: string;
    limit?: number;
  }): Promise<Array<{ accountSlug: string; syncedCount: number; mailbox: string; error?: string }>> {
    const limit = options?.limit ?? 80;
    const accounts = options?.accountSlug
      ? [this.getAccountBySlug(options.accountSlug)].filter((a): a is EmailAccountRow => a !== null)
      : this.database.db.select().from(emailAccounts).where(eq(emailAccounts.enabled, true)).all();

    const results: Array<{ accountSlug: string; syncedCount: number; mailbox: string; error?: string }> = [];
    for (const acct of accounts) {
      try {
        const mailbox = (await this.findSentMailbox(acct.slug)) ?? "Sent";
        results.push(await this.syncAccount(acct.slug, { mailbox, limit }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn({ err, slug: acct.slug }, "Failed syncing Sent mailbox");
        results.push({ accountSlug: acct.slug, syncedCount: 0, mailbox: "Sent", error: msg });
      }
    }
    return results;
  }

  listEmails(filter?: {
    accountSlug?: string;
    mailbox?: string;
    unreadOnly?: boolean;
    since?: string;
    limit?: number;
  }): Array<EmailCacheRow & { accountSlug: string }> {
    const limit = filter?.limit ?? 20;
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.accountSlug) {
      clauses.push("a.slug = ?");
      params.push(filter.accountSlug.trim().toLowerCase());
    }
    if (filter?.mailbox) {
      clauses.push("LOWER(e.mailbox) = LOWER(?)");
      params.push(filter.mailbox.trim());
    }
    if (filter?.unreadOnly) {
      clauses.push("e.is_read = 0");
    }
    if (filter?.since) {
      clauses.push("e.sent_at >= ?");
      params.push(filter.since);
    }
    params.push(limit);

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.database.sqlite
      .prepare(
        `
        SELECT
          e.id,
          e.account_id AS accountId,
          a.slug AS accountSlug,
          e.mailbox,
          e.uid,
          e.message_id AS messageId,
          e.from_addr AS fromAddr,
          e.to_addrs AS toAddrs,
          e.subject,
          e.snippet,
          e.text_body AS textBody,
          e.sent_at AS sentAt,
          e.is_read AS isRead,
          e.is_flagged AS isFlagged,
          e.fetched_at AS fetchedAt
        FROM email_cache e
        JOIN email_accounts a ON a.id = e.account_id
        ${where}
        ORDER BY e.sent_at DESC
        LIMIT ?
      `
      )
      .all(...params) as Array<
      Omit<EmailCacheRow, "isRead" | "isFlagged"> & {
        isRead: number;
        isFlagged: number;
        accountSlug: string;
      }
    >;

    return rows.map((r) => ({
      ...r,
      isRead: Boolean(r.isRead),
      isFlagged: Boolean(r.isFlagged),
    }));
  }

  searchEmails(
    query: string,
    options?: { accountSlug?: string; limit?: number }
  ): Array<EmailCacheRow & { accountSlug: string }> {
    const limit = options?.limit ?? 20;
    const ftsQuery = toSafeFtsQuery(query, "OR");
    if (!ftsQuery) return this.listEmails({ accountSlug: options?.accountSlug, limit });

    const clauses = ["email_cache_fts MATCH ?"];
    const params: unknown[] = [ftsQuery];
    if (options?.accountSlug) {
      clauses.push("a.slug = ?");
      params.push(options.accountSlug.trim().toLowerCase());
    }
    params.push(limit);

    const rows = this.database.sqlite
      .prepare(
        `
        SELECT
          e.id,
          e.account_id AS accountId,
          a.slug AS accountSlug,
          e.mailbox,
          e.uid,
          e.message_id AS messageId,
          e.from_addr AS fromAddr,
          e.to_addrs AS toAddrs,
          e.subject,
          e.snippet,
          e.text_body AS textBody,
          e.sent_at AS sentAt,
          e.is_read AS isRead,
          e.is_flagged AS isFlagged,
          e.fetched_at AS fetchedAt
        FROM email_cache_fts
        JOIN email_cache e ON e.id = email_cache_fts.email_id
        JOIN email_accounts a ON a.id = e.account_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY bm25(email_cache_fts), e.sent_at DESC
        LIMIT ?
      `
      )
      .all(...params) as Array<
      Omit<EmailCacheRow, "isRead" | "isFlagged"> & {
        isRead: number;
        isFlagged: number;
        accountSlug: string;
      }
    >;

    return rows.map((r) => ({
      ...r,
      isRead: Boolean(r.isRead),
      isFlagged: Boolean(r.isFlagged),
    }));
  }

  readEmail(id: string): (EmailCacheRow & { accountSlug: string }) | null {
    const row = this.database.sqlite
      .prepare(
        `
        SELECT
          e.id,
          e.account_id AS accountId,
          a.slug AS accountSlug,
          e.mailbox,
          e.uid,
          e.message_id AS messageId,
          e.from_addr AS fromAddr,
          e.to_addrs AS toAddrs,
          e.subject,
          e.snippet,
          e.text_body AS textBody,
          e.sent_at AS sentAt,
          e.is_read AS isRead,
          e.is_flagged AS isFlagged,
          e.fetched_at AS fetchedAt
        FROM email_cache e
        JOIN email_accounts a ON a.id = e.account_id
        WHERE e.id = ?
      `
      )
      .get(id) as
      | (Omit<EmailCacheRow, "isRead" | "isFlagged"> & {
          isRead: number;
          isFlagged: number;
          accountSlug: string;
        })
      | undefined;

    if (!row) return null;
    return {
      ...row,
      isRead: Boolean(row.isRead),
      isFlagged: Boolean(row.isFlagged),
    };
  }

  /** Reads full bodies of up to 20 cached emails in a single query. */
  readEmailsBatch(
    ids: string[],
    options?: { maxBodyChars?: number }
  ): Array<EmailCacheRow & { accountSlug: string }> {
    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, 20);
    if (unique.length === 0) return [];
    const maxChars = options?.maxBodyChars;
    const rows = this.database.sqlite
      .prepare(
        `
        SELECT
          e.id,
          e.account_id AS accountId,
          a.slug AS accountSlug,
          e.mailbox,
          e.uid,
          e.message_id AS messageId,
          e.from_addr AS fromAddr,
          e.to_addrs AS toAddrs,
          e.subject,
          e.snippet,
          e.text_body AS textBody,
          e.sent_at AS sentAt,
          e.is_read AS isRead,
          e.is_flagged AS isFlagged,
          e.fetched_at AS fetchedAt
        FROM email_cache e
        JOIN email_accounts a ON a.id = e.account_id
        WHERE e.id IN (${unique.map(() => "?").join(", ")})
        ORDER BY e.sent_at DESC
      `
      )
      .all(...unique) as Array<
      Omit<EmailCacheRow, "isRead" | "isFlagged"> & {
        isRead: number;
        isFlagged: number;
        accountSlug: string;
      }
    >;

    return rows.map((r) => ({
      ...r,
      textBody: maxChars && r.textBody.length > maxChars ? `${r.textBody.slice(0, maxChars)}…` : r.textBody,
      isRead: Boolean(r.isRead),
      isFlagged: Boolean(r.isFlagged),
    }));
  }

  proposeSendEmail(
    input: SendEmailInput,
    requestedBy: "brain" | "api" | "mcp" | "triage" = "brain"
  ): PendingActionRow {
    const acct = this.getAccountBySlug(input.accountSlug);
    if (!acct) throw new Error(`Email account not found: ${input.accountSlug}`);

    const files = prepareEmailAttachments(input.attachments, attachmentDirectory(this.database.sqlite.name));
    const attachments: PendingAttachment[] = files.map(({ filename, contentType, content }) => ({
      filename, contentType, sizeBytes: content.length,
    }));
    // Keep the count visible even in the Jobs dashboard's short preview.
    const count = attachments.length ? ` with ${attachments.length} attachment${attachments.length === 1 ? "" : "s"}` : "";
    const previewLines = [
      `Send email${count} via [${acct.slug}] (${acct.emailAddress})`,
      `To: ${input.to}`,
      ...(input.cc ? [`Cc: ${input.cc}`] : []),
      `Subject: ${input.subject}`,
      ...attachments.map((file) => `- ${file.filename} (${file.sizeBytes} bytes)`),
      `Body:\n${input.text.slice(0, 600)}${input.text.length > 600 ? "..." : ""}`,
    ];

    return this.database.sqlite.transaction(() => {
      const action = this.approvalService.createPendingAction({
        actionType: "send_email",
        payload: { ...input, attachments: attachments.length ? attachments : undefined },
        previewText: previewLines.join("\n"),
        requestedBy,
        ttlMinutes: 60,
      });
      if (files.length) {
        this.database.db.insert(pendingEmailAttachments).values(
          files.map(({ content }, position) => ({ actionId: action.id, position, content }))
        ).run();
      }
      return action;
    })();
  }

  private loadPendingAttachments(actionId: string, attachments: PendingAttachment[] = []): EmailAttachment[] {
    const rows = this.database.db.select().from(pendingEmailAttachments)
      .where(eq(pendingEmailAttachments.actionId, actionId))
      .orderBy(pendingEmailAttachments.position).all();
    if (rows.length !== attachments.length) throw new Error("Missing pending email attachments");
    return attachments.map(({ filename, contentType, sizeBytes }, index) => {
      const { position, content } = rows[index];
      if (position !== index || content.length !== sizeBytes) throw new Error("Incomplete pending email attachment");
      return { filename, contentType, content };
    });
  }

  async sendEmailDirect(input: SendEmailInput) {
    const attachments = prepareEmailAttachments(input.attachments, attachmentDirectory(this.database.sqlite.name));
    return this.deliver({ ...input, attachments });
  }

  private async deliver(input: SendEmailInput<EmailAttachment>) {
    const acct = this.getAccountBySlug(input.accountSlug);
    if (!acct) throw new Error(`Email account not found: ${input.accountSlug}`);
    const { raw, ...result } = await this.transport.sendMessage(acct, input);
    this.logger.info({ slug: acct.slug, to: input.to, subject: input.subject }, "Sent SMTP email");
    const savedToSent = raw ? await this.saveSentCopy(acct, raw, result.messageId) : null;
    return {
      accountSlug: acct.slug,
      to: input.to,
      subject: input.subject,
      ...result,
      savedToSent,
    };
  }

  /**
   * SMTP alone leaves no copy in Sent on most servers, so file one over IMAP the way mail
   * clients do. The email is already delivered: a failure here is logged, never thrown.
   */
  private async saveSentCopy(acct: EmailAccountRow, raw: Buffer, messageId: string): Promise<string | null> {
    if (!this.transport.appendMessage || SAVES_SENT_ITSELF.test(acct.smtpHost)) return null;
    try {
      const mailbox = await this.findSentMailbox(acct.slug) ?? "Sent";
      const appended = await this.transport.appendMessage(acct, { mailbox, raw, messageId });
      this.logger.info({ slug: acct.slug, mailbox, appended }, "Saved sent email to IMAP");
      return mailbox;
    } catch (err) {
      this.logger.warn({ err, slug: acct.slug }, "Sent email could not be saved to the Sent folder");
      return null;
    }
  }
}
