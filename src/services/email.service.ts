import { and, desc, eq } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { simpleParser } from "mailparser";
import type { ToroDatabase } from "../db/client.js";
import {
  emailAccounts,
  emailCache,
  type EmailAccountRow,
  type EmailCacheRow,
  type PendingActionRow,
} from "../db/schema.js";
import { toSafeFtsQuery } from "../db/fts.js";
import { newId, nowIso } from "../utils/ids.js";
import type { ApprovalService } from "./approval.service.js";
import type { Logger } from "../utils/logger.js";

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

export interface SendEmailInput {
  accountSlug: string;
  to: string;
  cc?: string;
  subject: string;
  text: string;
  inReplyTo?: string;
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

export interface EmailTransportAdapter {
  fetchMessages(
    account: EmailAccountRow,
    options: { mailbox: string; limit: number }
  ): Promise<FetchedImapMessage[]>;
  sendMessage(
    account: EmailAccountRow,
    input: SendEmailInput
  ): Promise<{ messageId: string; accepted: string[] }>;
  testConnection(account: EmailAccountRow): Promise<{ imapOk: boolean; smtpOk: boolean; details: string }>;
}

export class RealEmailTransportAdapter implements EmailTransportAdapter {
  async fetchMessages(
    account: EmailAccountRow,
    options: { mailbox: string; limit: number }
  ): Promise<FetchedImapMessage[]> {
    const client = new ImapFlow({
      host: account.imapHost,
      port: account.imapPort,
      secure: account.imapSecure,
      auth: {
        user: account.username,
        pass: account.password,
      },
      logger: false,
    });

    await client.connect();
    const lock = await client.getMailboxLock(options.mailbox);
    const results: FetchedImapMessage[] = [];
    try {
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
          messageId: msg.envelope?.messageId,
          fromAddr,
          toAddrs,
          subject: msg.envelope?.subject ?? "(no subject)",
          textBody: textBody.slice(0, 50_000),
          sentAt: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : nowIso(),
          isRead: flags.has("\\Seen"),
          isFlagged: flags.has("\\Flagged"),
        });
      }
    } finally {
      lock.release();
      await client.logout().catch(() => undefined);
    }

    return results;
  }

  async sendMessage(
    account: EmailAccountRow,
    input: SendEmailInput
  ): Promise<{ messageId: string; accepted: string[] }> {
    const transporter = nodemailer.createTransport({
      host: account.smtpHost,
      port: account.smtpPort,
      secure: account.smtpSecure,
      auth: {
        user: account.smtpUsername || account.username,
        pass: account.smtpPassword || account.password,
      },
    });

    const fromHeader = account.displayName
      ? `"${account.displayName}" <${account.emailAddress}>`
      : account.emailAddress;

    const info = await transporter.sendMail({
      from: fromHeader,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      text: input.text,
      inReplyTo: input.inReplyTo,
    });

    return {
      messageId: info.messageId,
      accepted: (info.accepted ?? []).map(String),
    };
  }

  async testConnection(
    account: EmailAccountRow
  ): Promise<{ imapOk: boolean; smtpOk: boolean; details: string }> {
    let imapOk = false;
    let smtpOk = false;
    const notes: string[] = [];

    const imap = new ImapFlow({
      host: account.imapHost,
      port: account.imapPort,
      secure: account.imapSecure,
      auth: { user: account.username, pass: account.password },
      logger: false,
    });
    try {
      await imap.connect();
      imapOk = true;
      await imap.logout().catch(() => undefined);
    } catch (err) {
      notes.push(`IMAP error: ${err instanceof Error ? err.message : String(err)}`);
    }

    const smtp = nodemailer.createTransport({
      host: account.smtpHost,
      port: account.smtpPort,
      secure: account.smtpSecure,
      auth: {
        user: account.smtpUsername || account.username,
        pass: account.smtpPassword || account.password,
      },
    });
    try {
      await smtp.verify();
      smtpOk = true;
    } catch (err) {
      notes.push(`SMTP error: ${err instanceof Error ? err.message : String(err)}`);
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
    this.approvalService.registerHandler("send_email", async (payload) => {
      const input = payload as unknown as SendEmailInput;
      return this.sendEmailDirect(input);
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
    const res = this.database.db
      .delete(emailAccounts)
      .where(eq(emailAccounts.slug, slug.trim().toLowerCase()))
      .run();
    return res.changes > 0;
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

  listEmails(filter?: {
    accountSlug?: string;
    unreadOnly?: boolean;
    limit?: number;
  }): Array<EmailCacheRow & { accountSlug: string }> {
    const limit = filter?.limit ?? 20;
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.accountSlug) {
      clauses.push("a.slug = ?");
      params.push(filter.accountSlug.trim().toLowerCase());
    }
    if (filter?.unreadOnly) {
      clauses.push("e.is_read = 0");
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

  proposeSendEmail(
    input: SendEmailInput,
    requestedBy: "brain" | "api" | "mcp" | "triage" = "brain"
  ): PendingActionRow {
    const acct = this.getAccountBySlug(input.accountSlug);
    if (!acct) throw new Error(`Email account not found: ${input.accountSlug}`);

    const previewLines = [
      `Send email via [${acct.slug}] (${acct.emailAddress})`,
      `To: ${input.to}`,
      ...(input.cc ? [`Cc: ${input.cc}`] : []),
      `Subject: ${input.subject}`,
      `Body:\n${input.text.slice(0, 600)}${input.text.length > 600 ? "..." : ""}`,
    ];

    return this.approvalService.createPendingAction({
      actionType: "send_email",
      payload: input as unknown as Record<string, unknown>,
      previewText: previewLines.join("\n"),
      requestedBy,
      ttlMinutes: 60,
    });
  }

  async sendEmailDirect(input: SendEmailInput) {
    const acct = this.getAccountBySlug(input.accountSlug);
    if (!acct) throw new Error(`Email account not found: ${input.accountSlug}`);
    const result = await this.transport.sendMessage(acct, input);
    this.logger.info({ slug: acct.slug, to: input.to, subject: input.subject }, "Sent SMTP email");
    return {
      accountSlug: acct.slug,
      to: input.to,
      subject: input.subject,
      ...result,
    };
  }
}
