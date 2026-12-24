import { eq, inArray } from "drizzle-orm";
import { ImapFlow, type FetchMessageObject } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { simpleParser, type ParsedMail } from "mailparser";
import type { ToroDatabase } from "../db/client.js";
import {
  emailAccounts,
  emailCache,
  emailIntake,
  pendingEmailAttachments,
  type EmailAccountRow,
  type EmailCacheRow,
  type EmailIntakeRow,
  type PendingActionRow,
} from "../db/schema.js";
import { toSafeFtsQuery } from "../db/fts.js";
import { newId, nowIso, safeJsonParse } from "../utils/ids.js";
import type { ApprovalService } from "./approval.service.js";
import type { Logger } from "../utils/logger.js";
import { attachmentDirectory } from "./attachment.service.js";
import { prepareEmailAttachments, type EmailAttachment, type EmailAttachmentInput } from "./email-attachments.js";
import { EMAIL_SECRET_FILE, emailLoginTarget, emailPassword, writeEmailSecret } from "./email-secret.js";
import { ASK_PATTERN } from "./attention-patterns.js";
import { emailAddresses, readEmailHeaders, threadReferences, type EmailHeaders } from "./email-headers.js";

/** Toro reads text only: no HTML made from it, no pictures copied into the HTML as base64 */
const TEXT_ONLY = { skipTextToHtml: true, skipImageLinks: true };
const TRIAGE_PREFIX = "email_triage:";
const LISTEN_PREFIX = "email_listen:";
const SENT_PREFIX = "email_sent_position:";
/** Largest part of one email the listener downloads: attachments are not kept anyway */
const MAX_LISTEN_BYTES = 2_000_000;
/** Saved read-flag overrides expire once any in-flight sync has long finished */
const READ_MARK_TTL_MS = 60 * 60_000;
/** Largest email read again for its attachments */
export const MAX_ORIGINAL_BYTES = 15 * 1024 * 1024;
/** Drafts wait for Edoardo this long; an email is rarely answered within the hour */
export const EMAIL_DRAFT_TTL_MINUTES = 3 * 24 * 60;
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
  /** Message-IDs of the thread; looked up from the answered email when omitted */
  references?: string;
  attachments?: Attachment[];
  /** Raw pre-humanizer draft (optional, stored on PendingAction for Restyle/Original toggle) */
  originalText?: string;
  humanized?: boolean;
  register?: string;
  /** The text as Toro wrote it: a newer draft may replace this one until Edoardo changes it */
  autoDraft?: string;
  /** messages.id of the answered email, when its sender has a conversation */
  sourceMessageId?: string;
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
  ccAddrs?: string;
  subject: string;
  textBody: string;
  sentAt: string;
  isRead: boolean;
  isFlagged: boolean;
  headers?: EmailHeaders;
  /** When the mail server received it: unlike the Date header, the sender cannot choose it */
  receivedAt?: string;
  /** A Received line stands above the topmost Authentication-Results, so an earlier server or the sender may have written that */
  authBelowReceived?: boolean;
}

/** An inbox email queued for the first time, with the account and mailbox it was read from. */
export interface IntakeMail {
  account: EmailAccountRow;
  uidValidity: string;
  mail: FetchedImapMessage;
}

/** One exact email on the server. */
export interface OriginalRef {
  mailbox: string;
  uidValidity: string;
  uid: number;
  messageId: string;
}

export interface OriginalMail extends FetchedImapMessage {
  attachments: Array<{ filename?: string; contentType: string; content: Buffer }>;
}

/** An email that is not, or can no longer be shown to be, the expected one. The code holds no private data. */
export class MailRefused extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "MailRefused";
  }
}

/** Where the listener stopped reading a mailbox. */
export interface MailboxCursor {
  uidValidity: string;
  lastUid: number;
}

export interface NewMail {
  mailbox: string;
  cursor: MailboxCursor;
  messages: FetchedImapMessage[];
  /** More new mail than `limit`: ask again */
  more: boolean;
}

export interface MailboxWatch {
  /** Resolves once the connection is gone, whoever closed it */
  closed: Promise<void>;
  close(): void;
}

/** One email whose read flag Edoardo changed in Toro. */
export interface ReadFlag {
  mailbox: string;
  uid: number;
  messageId: string | null;
  isRead: boolean;
}

interface ListenState {
  inbox: MailboxCursor | null;
  sent: MailboxCursor | null;
  sentMailbox: string | null;
}

export interface SentEmail {
  accountSlug: string;
  messageId: string;
  to: string;
  cc?: string;
  subject: string;
  text: string;
  inReplyTo?: string;
}

export interface SentMessage {
  messageId: string;
  accepted: string[];
  /** The exact bytes handed to SMTP, so the Sent copy matches what recipients got. */
  raw?: Buffer;
}

// These providers file SMTP submissions in Sent themselves; another copy would be a duplicate.
const SAVES_SENT_ITSELF = /(^|\.)(gmail|googlemail|office365|outlook)\.com$/i;

export interface EmailLoginCheck {
  imapOk: boolean;
  smtpOk: boolean;
  /** A server answered and refused the login: the password is wrong, changed or expired */
  loginRefused?: boolean;
  details: string;
}

/** imapflow and nodemailer each have their own way to say "wrong password". */
function isLoginRefused(err: unknown): boolean {
  const { authenticationFailed, code } = (err ?? {}) as { authenticationFailed?: boolean; code?: string };
  return authenticationFailed === true || code === "EAUTH";
}

function safeIso(value: unknown): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** What went wrong in words Edoardo can act on; a file-backed login never leaks the server's text. */
function mailError(account: EmailAccountRow, err: unknown, generic: string): unknown {
  if (isLoginRefused(err)) {
    return new Error(`The mail server refused the password of "${account.slug}". Set the new one with /password in Telegram.`);
  }
  return account.password === EMAIL_SECRET_FILE ? new Error(generic) : err;
}

export interface EmailTransportAdapter {
  fetchMessages(
    account: EmailAccountRow,
    options: { mailbox: string; limit: number }
  ): Promise<FetchedImapMessage[]>;
  /** Mail that arrived after each cursor. A null (or outdated) cursor starts at the current end. */
  fetchNewMail?(
    account: EmailAccountRow,
    boxes: Array<{ mailbox: string; cursor: MailboxCursor | null }>,
    limit: number
  ): Promise<NewMail[]>;
  /** Reads one email again, whole. Throws MailRefused, before downloading it, when it is another one or too large. */
  fetchOriginal?(account: EmailAccountRow, ref: OriginalRef, signal: AbortSignal): Promise<OriginalMail>;
  /** Keeps a connection open and calls `onMail` as soon as the mailbox grows. */
  watchMailbox?(account: EmailAccountRow, mailbox: string, onMail: () => void): Promise<MailboxWatch>;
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
  /** Marks emails read or unread on the server, so every mail app agrees. */
  setReadFlags?(account: EmailAccountRow, flags: ReadFlag[]): Promise<void>;
  testConnection(account: EmailAccountRow): Promise<EmailLoginCheck>;
}

export class RealEmailTransportAdapter implements EmailTransportAdapter {
  private imapClient(account: EmailAccountRow, pass = emailPassword(account), extra: { maxIdleTime?: number } = {}) {
    const client = new ImapFlow({
      ...extra,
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

  private smtpTransport(account: EmailAccountRow, forceAuth = account.password === EMAIL_SECRET_FILE) {
    const options = {
      host: account.smtpHost,
      port: account.smtpPort,
      secure: account.smtpSecure,
      tls: { rejectUnauthorized: true },
      // Nodemailer can otherwise report success without trying AUTH.
      forceAuth,
      auth: {
        user: account.smtpUsername || account.username,
        pass: account.smtpPassword || emailPassword(account),
      },
      logger: false as const,
      debug: false,
    };
    return nodemailer.createTransport(options);
  }

  // A provider's welcome message can quote the login. Keep it out of the cache and FTS.
  private redactor(account: EmailAccountRow, pass: string) {
    return (text: string) =>
      account.password === EMAIL_SECRET_FILE && pass.length > 0 ? text.replaceAll(pass, "[redacted]") : text;
  }

  private async parseMessage(msg: FetchMessageObject, clean: (text: string) => string): Promise<FetchedImapMessage> {
    return this.readMessage(msg, clean, msg.source && await simpleParser(msg.source, TEXT_ONLY));
  }

  private readMessage(msg: FetchMessageObject, clean: (text: string) => string, parsed?: ParsedMail): FetchedImapMessage {
    let textBody = "";
    let headers: EmailHeaders | undefined;
    let authBelowReceived = false;
    if (parsed) {
      textBody = (parsed.text ?? "").trim();
      if (!textBody && typeof parsed.html === "string") {
        textBody = parsed.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      }
      headers = readEmailHeaders(parsed.headerLines);
      for (const [name, value] of Object.entries(headers)) headers[name as keyof EmailHeaders] = clean(value);
      const names = parsed.headerLines.map(({ key }) => key.toLowerCase());
      const auth = names.indexOf("authentication-results");
      authBelowReceived = auth > 0 && names.slice(0, auth).includes("received");
    }

    const addresses = (list: Array<{ name?: string; address?: string }> = []) => list
      // A name like "<boss@company.com>" must not read as the address
      .map((a) => (a.name ? `${a.name.replace(/[<>"]/g, "")} <${a.address}>` : a.address ?? ""))
      .filter(Boolean)
      .join(", ");
    const flags = msg.flags ?? new Set<string>();
    const receivedAt = safeIso(msg.internalDate);
    return {
      uid: msg.uid,
      messageId: msg.envelope?.messageId && clean(msg.envelope.messageId),
      fromAddr: clean(addresses(msg.envelope?.from)),
      toAddrs: clean(addresses(msg.envelope?.to)),
      ...(msg.envelope?.cc?.length ? { ccAddrs: clean(addresses(msg.envelope.cc)) } : {}),
      subject: clean(msg.envelope?.subject ?? "(no subject)"),
      textBody: clean(textBody).slice(0, 50_000),
      sentAt: safeIso(msg.envelope?.date) ?? receivedAt ?? nowIso(),
      isRead: flags.has("\\Seen"),
      isFlagged: flags.has("\\Flagged"),
      headers,
      ...(receivedAt ? { receivedAt } : {}),
      ...(authBelowReceived ? { authBelowReceived } : {}),
    };
  }

  async fetchNewMail(
    account: EmailAccountRow,
    boxes: Array<{ mailbox: string; cursor: MailboxCursor | null }>,
    limit: number
  ): Promise<NewMail[]> {
    const pass = emailPassword(account);
    const client = this.imapClient(account, pass);
    const clean = this.redactor(account, pass);
    const results: NewMail[] = [];
    try {
      await client.connect();
      for (const { mailbox, cursor } of boxes) {
        const lock = await client.getMailboxLock(mailbox, { readOnly: true });
        try {
          const box = client.mailbox;
          if (!box) throw new Error(`Mailbox not open: ${mailbox}`);
          const uidValidity = String(box.uidValidity);
          const end = box.uidNext - 1;
          if (!cursor || cursor.uidValidity !== uidValidity || end <= cursor.lastUid) {
            const lastUid = cursor?.uidValidity === uidValidity ? cursor.lastUid : end;
            results.push({ mailbox, cursor: { uidValidity, lastUid }, messages: [], more: false });
            continue;
          }
          // "N:*" always matches the last message, even when it is older than N
          const found = ((await client.search({ uid: `${cursor.lastUid + 1}:*` }, { uid: true })) || [])
            .filter((uid) => uid > cursor.lastUid).sort((a, b) => a - b);
          const uids = found.slice(0, limit);
          const messages: FetchedImapMessage[] = [];
          if (uids.length > 0) {
            for await (const msg of client.fetch(uids, {
              uid: true, envelope: true, flags: true, internalDate: true, source: { maxLength: MAX_LISTEN_BYTES },
            }, { uid: true })) {
              messages.push(await this.parseMessage(msg, clean));
            }
          }
          results.push({
            mailbox, cursor: { uidValidity, lastUid: uids.at(-1) ?? end }, messages, more: found.length > uids.length,
          });
        } finally {
          lock.release();
        }
      }
    } catch (err) {
      throw mailError(account, err, "IMAP check failed");
    } finally {
      await client.logout().catch(() => undefined);
    }
    return results;
  }

  async fetchOriginal(account: EmailAccountRow, ref: OriginalRef, signal: AbortSignal): Promise<OriginalMail> {
    signal.throwIfAborted();
    const pass = emailPassword(account);
    const client = this.imapClient(account, pass);
    let onAbort: (() => void) | undefined;
    // imapflow never settles a connection closed while it is being made, so the abort ends the wait itself
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        client.close();
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([aborted, this.readOriginal(client, ref, this.redactor(account, pass))]);
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      throw err instanceof MailRefused ? err : mailError(account, err, "IMAP fetch failed");
    } finally {
      try {
        await client.logout().catch(() => undefined);
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    }
  }

  private async readOriginal(client: ImapFlow, ref: OriginalRef, clean: (text: string) => string): Promise<OriginalMail> {
    // A dropped connection also finds nothing, but trying again may help
    const missing = () => (client.usable ? new MailRefused("mail_missing") : new Error("IMAP connection closed"));
    await client.connect();
    const lock = await client.getMailboxLock(ref.mailbox, { readOnly: true });
    try {
      if (!client.mailbox) throw new Error(`Mailbox not open: ${ref.mailbox}`);
      if (String(client.mailbox.uidValidity) !== ref.uidValidity) throw new MailRefused("mailbox_changed");
      const range = String(ref.uid);
      const found = await client.fetchOne(range, { uid: true, envelope: true, size: true }, { uid: true });
      if (!found) throw missing();
      if (found.uid !== ref.uid || clean(found.envelope?.messageId ?? "") !== ref.messageId) throw new MailRefused("mail_changed");
      if ((found.size ?? Infinity) > MAX_ORIGINAL_BYTES) throw new MailRefused("mail_too_large");

      // One byte more than allowed: a server can announce a wrong size
      const msg = await client.fetchOne(range, {
        uid: true, envelope: true, flags: true, internalDate: true, source: { maxLength: MAX_ORIGINAL_BYTES + 1 },
      }, { uid: true });
      if (!msg || !msg.source) throw missing();
      if (msg.source.length > MAX_ORIGINAL_BYTES) throw new MailRefused("mail_too_large");
      const parsed = await simpleParser(msg.source, TEXT_ONLY);
      return {
        ...this.readMessage(msg, clean, parsed),
        attachments: parsed.attachments.map(({ filename, contentType, content }) => ({ filename, contentType, content })),
      };
    } finally {
      lock.release();
    }
  }

  async watchMailbox(account: EmailAccountRow, mailbox: string, onMail: () => void): Promise<MailboxWatch> {
    // Restarting IDLE every few minutes keeps routers from dropping a silent connection
    const client = this.imapClient(account, undefined, { maxIdleTime: 4 * 60_000 });
    const closed = new Promise<void>((resolve) => client.on("close", () => resolve()));
    client.on("exists", (event) => {
      if (event.count > event.prevCount) onMail();
    });
    try {
      await client.connect();
      await client.mailboxOpen(mailbox, { readOnly: true });
    } catch (err) {
      client.close();
      throw mailError(account, err, "IMAP connection failed");
    }
    // Right away: imapflow by itself waits 15 seconds. It keeps restarting until the connection ends
    void client.idle().catch(() => client.close());
    return { closed, close: () => client.close() };
  }

  async fetchMessages(
    account: EmailAccountRow,
    options: { mailbox: string; limit: number }
  ): Promise<FetchedImapMessage[]> {
    const pass = emailPassword(account);
    const client = this.imapClient(account, pass);
    const clean = this.redactor(account, pass);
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
        internalDate: true,
        // Full sync may need a MIME part after a large attachment. Only live polling reads a prefix.
        source: true,
      })) {
        results.push(await this.parseMessage(msg, clean));
      }
    } catch (err) {
      throw mailError(account, err, "IMAP sync failed");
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
      throw mailError(account, err, "IMAP mailbox listing failed");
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
      ? { name: account.displayName, address: account.emailAddress }
      : account.emailAddress;

    // Build the MIME message once: SMTP gets these bytes and the Sent copy gets the same ones.
    const mail = new MailComposer({
      from: fromHeader,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      text: input.text,
      inReplyTo: input.inReplyTo,
      references: input.references,
      attachments: input.attachments?.map(({ filename, contentType, content }) => ({
        filename, contentType, content, contentDisposition: "attachment" as const,
      })),
      disableFileAccess: true,
      disableUrlAccess: true,
    }).compile();
    const messageId = mail.messageId();
    const raw = await mail.build();

    let info;
    try {
      info = await transporter.sendMail({
        envelope: mail.getEnvelope(),
        raw,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
    } catch (err) {
      throw mailError(account, err, "SMTP delivery failed");
    } finally {
      transporter.close?.();
    }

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
      throw mailError(account, err, "IMAP append failed");
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async setReadFlags(account: EmailAccountRow, flags: ReadFlag[]): Promise<void> {
    const client = this.imapClient(account);
    try {
      await client.connect();
      for (const mailbox of new Set(flags.map((f) => f.mailbox))) {
        const lock = await client.getMailboxLock(mailbox);
        try {
          for (const { uid, messageId, isRead } of flags.filter((f) => f.mailbox === mailbox)) {
            // UIDs change when a mailbox is rebuilt: the Message-ID says which email it really is
            const found = messageId ? await client.search({ header: { "message-id": messageId } }, { uid: true }) : [uid];
            if (!found || found.length === 0) continue; // moved or deleted meanwhile
            if (isRead) await client.messageFlagsAdd(found, ["\\Seen"], { uid: true });
            else await client.messageFlagsRemove(found, ["\\Seen"], { uid: true });
          }
        } finally {
          lock.release();
        }
      }
    } catch (err) {
      throw mailError(account, err, "IMAP flag update failed");
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  async testConnection(account: EmailAccountRow): Promise<EmailLoginCheck> {
    let imapOk = false;
    let smtpOk = false;
    let loginRefused = false;
    const notes: string[] = [];

    const imap = this.imapClient(account);
    try {
      await imap.connect();
      imapOk = Boolean(imap.authenticated);
      if (!imapOk) notes.push("IMAP authentication failed");
    } catch (err) {
      loginRefused ||= isLoginRefused(err);
      notes.push(account.password === EMAIL_SECRET_FILE
        ? "IMAP connection failed" : `IMAP error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      await imap.logout().catch(() => undefined);
    }

    const smtp = this.smtpTransport(account, true);
    try {
      await smtp.verify();
      smtpOk = true;
    } catch (err) {
      loginRefused ||= isLoginRefused(err);
      notes.push(account.password === EMAIL_SECRET_FILE
        ? "SMTP connection failed" : `SMTP error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      smtp.close();
    }

    return {
      imapOk,
      smtpOk,
      loginRefused,
      details: notes.length === 0 ? "IMAP and SMTP verified successfully" : notes.join("; "),
    };
  }
}

export type PublicEmailAccount = Omit<EmailAccountRow, "password" | "smtpPassword">;

function toPublicAccount(row: EmailAccountRow): PublicEmailAccount {
  const { password: _password, smtpPassword: _smtpPassword, ...pub } = row;
  return pub;
}

/** Cached emails older than the cutoff go, with what the listener noted about them. */
export function pruneEmailCache(database: ToroDatabase, cutoff: string): number {
  return database.sqlite.prepare("DELETE FROM email_cache WHERE sent_at < ?").run(cutoff).changes;
}

/** The approval card of an email; outgoingPreview() keeps everything above "Body:" when the text changes. */
export function emailPreview(
  account: { slug: string; emailAddress: string },
  input: Pick<SendEmailInput, "to" | "cc" | "subject" | "text">,
  attachments: Array<{ filename: string; sizeBytes: number }> = []
): string {
  // Keep the count visible even in the Jobs dashboard's short preview.
  const count = attachments.length ? ` with ${attachments.length} attachment${attachments.length === 1 ? "" : "s"}` : "";
  return [
    `Send email${count} via [${account.slug}] (${account.emailAddress})`,
    `To: ${input.to}`,
    ...(input.cc ? [`Cc: ${input.cc}`] : []),
    `Subject: ${input.subject}`,
    ...attachments.map((file) => `- ${file.filename} (${file.sizeBytes} bytes)`),
    `Body:\n${input.text.slice(0, 600)}${input.text.length > 600 ? "..." : ""}`,
  ].join("\n");
}

/** A read flag he changed, until a sync that started after the server took it. */
interface ReadMark extends ReadFlag {
  accountId: string;
  savedAt: number | null;
}

export class EmailService {
  private readonly sentListeners = new Set<(mail: SentEmail) => void>();
  private intakeFrozen = false;
  private readonly intakeListeners = new Set<(intake: IntakeMail) => void>();
  private readonly readMarks = new Map<string, ReadMark>();
  /** One connection per account at a time: "read" then "unread" must arrive in that order */
  private readonly flagging = new Map<string, Promise<unknown>>();

  constructor(
    private readonly database: ToroDatabase,
    private readonly approvalService: ApprovalService,
    private readonly logger: Logger,
    private readonly transport: EmailTransportAdapter = new RealEmailTransportAdapter(),
    private readonly options: { retentionDays?: number } = {}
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

  listAccounts(): Array<PublicEmailAccount & { listening: boolean }> {
    return this.database.db
      .select()
      .from(emailAccounts)
      .orderBy(emailAccounts.slug)
      .all()
      .map((row) => ({ ...toPublicAccount(row), listening: this.isListening(row.id) }));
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
    const removed = this.database.sqlite.transaction(() => {
      this.database.sqlite.prepare("DELETE FROM app_settings WHERE key IN (?, ?, ?)")
        .run(TRIAGE_PREFIX + account.id, LISTEN_PREFIX + account.id, SENT_PREFIX + account.id);
      return this.database.db.delete(emailAccounts).where(eq(emailAccounts.id, account.id)).run().changes > 0;
    })();
    if (removed) {
      for (const [key, mark] of this.readMarks) {
        if (mark.accountId === account.id) this.readMarks.delete(key);
      }
      this.flagging.delete(account.id);
    }
    return removed;
  }

  // ---- Listener (opt in per account): reads new mail as it arrives ----

  /** From now on, not backwards: mail already in the inbox is never sorted. */
  setListening(slug: string, enabled: boolean): void {
    const acct = this.getAccountBySlug(slug);
    if (!acct) throw new Error(`Email account not found: ${slug}`);
    const key = LISTEN_PREFIX + acct.id;
    if (!enabled) this.database.sqlite.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
    else if (this.database.getSetting(key) === null) {
      this.saveListenState(acct.id, { inbox: null, sent: null, sentMailbox: null });
    }
  }

  isListening(accountId: string): boolean {
    return this.listenState(accountId) !== null;
  }

  listListening(): EmailAccountRow[] {
    return this.database.db.select().from(emailAccounts).where(eq(emailAccounts.enabled, true)).all()
      .filter((acct) => this.isListening(acct.id));
  }

  ownAddresses(): Set<string> {
    return new Set(this.listAccounts().flatMap((a) => emailAddresses(a.emailAddress)));
  }

  private listenState(accountId: string): ListenState | null {
    return safeJsonParse<ListenState | null>(this.database.getSetting(LISTEN_PREFIX + accountId), null);
  }

  private saveListenState(accountId: string, state: ListenState): void {
    this.database.setSetting(LISTEN_PREFIX + accountId, JSON.stringify(state));
  }

  watchInbox(slug: string, onMail: () => void): Promise<MailboxWatch> {
    const acct = this.getAccountBySlug(slug);
    if (!acct || !this.transport.watchMailbox) throw new Error(`Cannot watch email account: ${slug}`);
    return this.transport.watchMailbox(acct, "INBOX", onMail);
  }

  /** Daemon shutdown only. Leave in-flight batches before the cursor for the next process. */
  freezeIntake(): void {
    this.intakeFrozen = true;
  }

  /**
   * Queues the mail received and sent since the last check in `email_intake`. The emails and the new
   * position are saved together, so a crash neither loses an email nor reads one twice.
   */
  async collectNewMail(slug: string, limit = 25): Promise<{ queued: number; more: boolean }> {
    if (this.intakeFrozen) return { queued: 0, more: false };
    const acct = this.getAccountBySlug(slug);
    if (!acct || !this.transport.fetchNewMail) throw new Error(`Cannot listen to email account: ${slug}`);
    const state = this.listenState(acct.id);
    if (!state) return { queued: 0, more: false };
    const sentMailbox = state.sentMailbox ?? (await this.findSentMailbox(slug)) ?? "Sent";

    const inbox = await this.transport.fetchNewMail(acct, [{ mailbox: "INBOX", cursor: state.inbox }], limit);
    // A missing Sent folder must not stop the inbox
    const sent = await this.transport.fetchNewMail(acct, [{ mailbox: sentMailbox, cursor: state.sent }], limit)
      .catch((err) => {
        this.logger.warn({ err, slug, mailbox: sentMailbox }, "Could not check the Sent folder");
        return [];
      });

    if (this.intakeFrozen) return { queued: 0, more: false };
    let queued = 0;
    const ts = nowIso();
    this.database.sqlite.transaction(() => {
      if (!this.isListening(acct.id)) return; // turned off meanwhile
      for (const { mailbox, cursor, messages } of [...inbox, ...sent]) {
        for (const { row, mail } of this.storeMessages(acct, mailbox, messages, ts)) {
          const added = this.database.db.insert(emailIntake).values({
            emailId: row.id, accountId: acct.id, direction: mailbox === "INBOX" ? "in" : "out",
            headersJson: JSON.stringify(mail.headers ?? {}),
            receivedAt: mail.receivedAt ?? mail.sentAt, createdAt: ts, updatedAt: ts,
          }).onConflictDoNothing().run().changes;
          queued += added;
          if (mailbox !== "INBOX") continue;
          // After a rebuild a new email without a Message-ID can still land on a cached UID and its
          // old intake row. The automation reference is unique by mailbox generation, so capture it.
          if (!added && (!state.inbox || state.inbox.uidValidity !== cursor.uidValidity ||
              mail.uid <= state.inbox.lastUid || row.messageId === mail.messageId)) continue;
          for (const listener of this.intakeListeners) listener({ account: acct, uidValidity: cursor.uidValidity, mail });
        }
      }
      this.saveListenState(acct.id, {
        inbox: inbox[0]?.cursor ?? state.inbox, sent: sent[0]?.cursor ?? state.sent,
        sentMailbox: sent.length > 0 ? sentMailbox : null,
      });
      if (inbox[0]?.messages.length) this.updateBriefingTriage(acct.id);
    }).immediate();
    return { queued, more: [...inbox, ...sent].some((box) => box.more) };
  }

  /**
   * The mail sent since the last look, for an account nobody listens to. The first look only finds
   * where the Sent folder ends.
   */
  async collectSentMail(slug: string, limit = 25): Promise<Array<{ row: EmailCacheRow; mail: FetchedImapMessage }>> {
    const acct = this.getAccountBySlug(slug);
    if (!acct || !this.transport.fetchNewMail) return [];
    const key = SENT_PREFIX + acct.id;
    const last = safeJsonParse<{ mailbox: string; cursor: MailboxCursor } | null>(this.database.getSetting(key), null);
    const mailbox = last?.mailbox ?? (await this.findSentMailbox(slug)) ?? "Sent";
    const [sent] = await this.transport.fetchNewMail(acct, [{ mailbox, cursor: last?.cursor ?? null }], limit);
    if (!sent) return [];
    return this.database.sqlite.transaction(() => {
      this.database.setSetting(key, JSON.stringify({ mailbox, cursor: sent.cursor }));
      return this.storeMessages(acct, mailbox, sent.messages, nowIso());
    }).immediate();
  }

  forgetSentPosition(slug: string): void {
    const acct = this.getAccountBySlug(slug);
    if (acct) this.database.sqlite.prepare("DELETE FROM app_settings WHERE key = ?").run(SENT_PREFIX + acct.id);
  }

  getIntake(emailId: string): EmailIntakeRow | null {
    return this.database.db.select().from(emailIntake).where(eq(emailIntake.emailId, emailId)).get() ?? null;
  }

  updateIntake(
    emailIds: string[], patch: Partial<Pick<EmailIntakeRow, "status" | "outcome" | "attempts" | "nextTryAt">>
  ): void {
    if (emailIds.length === 0) return;
    this.database.db.update(emailIntake).set({ ...patch, updatedAt: nowIso() })
      .where(inArray(emailIntake.emailId, emailIds)).run();
  }

  /** Mail delivered through Toro, after approval. */
  onSent(listener: (mail: SentEmail) => void): () => void {
    this.sentListeners.add(listener);
    return () => {
      this.sentListeners.delete(listener);
    };
  }

  /**
   * Each new inbox email, inside the transaction that queues it and moves the mailbox position. The
   * listener must be synchronous. If it throws, all of that is undone and the next check starts over.
   */
  onIntake(listener: (intake: IntakeMail) => void): () => void {
    this.intakeListeners.add(listener);
    return () => {
      this.intakeListeners.delete(listener);
    };
  }

  /** One email again, with its attachments, from the mailbox this account row points to. */
  async fetchOriginal(account: EmailAccountRow, ref: OriginalRef, signal: AbortSignal): Promise<OriginalMail> {
    if (!this.transport.fetchOriginal) throw new Error(`Cannot read an email again: ${account.slug}`);
    return this.transport.fetchOriginal(account, ref, signal);
  }

  private get cutoff(): string | null {
    const days = this.options.retentionDays;
    return days ? new Date(Date.now() - days * 24 * 3600_000).toISOString() : null;
  }

  /** Old Sent mail is read again to learn the writing style: drop it as soon as that is done. */
  pruneOldEmails(): number {
    return this.cutoff ? pruneEmailCache(this.database, this.cutoff) : 0;
  }

  private storeMessages(
    acct: EmailAccountRow, mailbox: string, fetched: FetchedImapMessage[], ts: string, keepOld = false
  ): Array<{ row: EmailCacheRow; mail: FetchedImapMessage }> {
    const stored: Array<{ row: EmailCacheRow; mail: FetchedImapMessage }> = [];
    for (const mail of fetched) {
      // A Date header can say anything: just-received mail is not from 1970 or from next year
      const wrongDate = mail.receivedAt && (mail.sentAt > ts || (this.cutoff && mail.sentAt < this.cutoff));
      const sentAt = wrongDate ? mail.receivedAt! : mail.sentAt;
      // Retention already deleted (or would delete) these: do not bring them back
      if (!keepOld && this.cutoff && sentAt < this.cutoff) continue;
      const values = {
        fromAddr: mail.fromAddr, toAddrs: mail.toAddrs, subject: mail.subject, textBody: mail.textBody,
        snippet: mail.textBody.replace(/\s+/g, " ").trim().slice(0, 240),
        sentAt, isRead: mail.isRead, isFlagged: mail.isFlagged, fetchedAt: ts,
        ...(mail.headers ? {
          replyTo: mail.headers.replyTo ?? null, threadRefs: threadReferences(mail.headers, mail.messageId),
        } : {}),
      };
      // A rebuilt mailbox gives old numbers to new mail: another Message-ID is another email. Its copy
      // goes with what the listener noted, or the new email would count as already sorted.
      this.database.sqlite.prepare(`
        DELETE FROM email_cache WHERE account_id = ? AND mailbox = ? AND uid = ? AND message_id IS NOT ?
      `).run(acct.id, mailbox, mail.uid, mail.messageId ?? null);
      const row = this.database.db.insert(emailCache)
        .values({ id: newId("mail"), accountId: acct.id, mailbox, uid: mail.uid, messageId: mail.messageId ?? null, ...values })
        .onConflictDoUpdate({ target: [emailCache.accountId, emailCache.mailbox, emailCache.uid], set: values })
        .returning().get();
      stored.push({ row, mail });
    }
    return stored;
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

  /**
   * Tries the new password on the mail servers and stores it only when one of them accepts it, so a
   * typo never replaces a password that works. Never returns or logs the password or the server's text.
   */
  async changePassword(slug: string, password: string): Promise<Omit<EmailLoginCheck, "details"> & { saved: boolean }> {
    const acct = this.getAccountBySlug(slug);
    if (!acct) throw new Error(`Email account not found: ${slug}`);
    if (!password || /[\r\n\0]/.test(password) || password === EMAIL_SECRET_FILE) throw new Error("Invalid password");

    // A separate SMTP password stays, unless it was just a copy of the old one
    const smtpPassword = acct.smtpPassword === acct.password ? null : acct.smtpPassword;
    const { imapOk, smtpOk, loginRefused } = await this.transport.testConnection({ ...acct, password, smtpPassword });
    const saved = (imapOk || (smtpOk && !smtpPassword)) && this.database.sqlite.transaction(() => {
      // Another client can replace the login while IMAP or SMTP is checking the new password.
      const current = this.getAccountBySlug(slug);
      if (!current || emailLoginTarget(current) !== emailLoginTarget(acct) ||
        current.password !== acct.password || current.smtpPassword !== acct.smtpPassword) return false;
      if (acct.password === EMAIL_SECRET_FILE) writeEmailSecret(acct, password);
      else this.database.db.update(emailAccounts).set({ password, smtpPassword }).where(eq(emailAccounts.id, acct.id)).run();
      return true;
    }).immediate();
    this.logger.info({ slug: acct.slug, saved, imapOk, smtpOk }, "Email password change");
    return { saved, imapOk, smtpOk, loginRefused };
  }

  async syncAccount(
    slug: string,
    options?: { mailbox?: string; limit?: number; keepOld?: boolean }
  ): Promise<{ accountSlug: string; syncedCount: number; mailbox: string }> {
    const acct = this.getAccountBySlug(slug);
    if (!acct) throw new Error(`Email account not found: ${slug}`);

    const mailbox = options?.mailbox ?? "INBOX";
    const limit = options?.limit ?? 30;
    await this.saveReadMarks(acct); // a server that was down gets them now
    const startedAt = Date.now();
    const fetched = this.keepReadMarks(acct.id, mailbox, startedAt, await this.transport.fetchMessages(acct, { mailbox, limit }));
    const ts = nowIso();
    this.database.sqlite.transaction(() => this.storeMessages(acct, mailbox, fetched, ts, options?.keepOld)).immediate();

    if (mailbox === "INBOX") this.updateBriefingTriage(acct.id);
    this.database.db
      .update(emailAccounts)
      .set({ lastSyncAt: ts })
      .where(eq(emailAccounts.id, acct.id))
      .run();

    this.logger.info({ slug, mailbox, count: fetched.length }, "Synced email account");
    return { accountSlug: acct.slug, syncedCount: fetched.length, mailbox };
  }

  // ---- Read and unread ----

  /**
   * Edoardo opened an email (or wants it back as unread): at once in Toro, then in the mailbox. When
   * the server does not answer, `synced` is false and the next sync tries again.
   */
  async setRead(id: string, isRead: boolean): Promise<{ id: string; isRead: boolean; synced: boolean } | null> {
    const mail = this.readEmail(id);
    const acct = mail && this.getAccountBySlug(mail.accountSlug);
    if (!mail || !acct) return null;
    const key = `${acct.id}:${mail.mailbox}:${mail.uid}`;
    if (mail.isRead === isRead && this.readMarks.get(key)?.savedAt !== null) return { id, isRead, synced: true };
    this.database.sqlite.prepare("UPDATE email_cache SET is_read = ? WHERE id = ?").run(isRead ? 1 : 0, id);
    if (mail.mailbox === "INBOX") this.updateBriefingTriage(acct.id);
    const { mailbox, uid, messageId } = mail;
    this.readMarks.set(key, { accountId: acct.id, mailbox, uid, messageId, isRead, savedAt: null });
    return { id, isRead, synced: await this.saveReadMarks(acct) };
  }

  /** Sends the changed flags of an account together. Never throws: Toro already shows them. */
  private saveReadMarks(acct: EmailAccountRow): Promise<boolean> {
    const run = (this.flagging.get(acct.id) ?? Promise.resolve()).then(async () => {
      const marks = [...this.readMarks.values()].filter((m) => m.accountId === acct.id && m.savedAt === null);
      if (marks.length === 0) return true;
      if (!this.transport.setReadFlags) return false;
      try {
        await this.transport.setReadFlags(acct, marks);
        const now = Date.now();
        for (const mark of marks) mark.savedAt = now;
        this.pruneReadMarks(now);
        return true;
      } catch (err) {
        this.logger.warn({ err, slug: acct.slug }, "Could not mark email on the server, retrying at the next sync");
        return false;
      }
    });
    this.flagging.set(acct.id, run);
    void run.finally(() => {
      if (this.flagging.get(acct.id) === run) this.flagging.delete(acct.id);
    });
    return run;
  }

  private pruneReadMarks(now: number): void {
    for (const [key, mark] of this.readMarks) {
      if (mark.savedAt !== null && now - mark.savedAt > READ_MARK_TTL_MS) this.readMarks.delete(key);
    }
  }

  /** A sync that was already reading, or a flag the server does not have yet, must not undo what he did. */
  private keepReadMarks(
    accountId: string, mailbox: string, startedAt: number, fetched: FetchedImapMessage[]
  ): FetchedImapMessage[] {
    return fetched.map((mail) => {
      const key = `${accountId}:${mailbox}:${mail.uid}`;
      const mark = this.readMarks.get(key);
      // A rebuilt mailbox gives the same number to another email
      if (!mark || (mark.messageId && mail.messageId && mark.messageId !== mail.messageId)) return mail;
      if (mark.savedAt === null || mark.savedAt >= startedAt) return { ...mail, isRead: mark.isRead };
      this.readMarks.delete(key);
      return mail;
    });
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
        results.push(await this.syncAccount(acct.slug, { mailbox, limit, keepOld: true }));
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
          e.fetched_at AS fetchedAt,
          e.reply_to AS replyTo,
          e.thread_refs AS threadRefs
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
    options?: { accountSlug?: string; unreadOnly?: boolean; limit?: number }
  ): Array<EmailCacheRow & { accountSlug: string }> {
    const limit = options?.limit ?? 20;
    const ftsQuery = toSafeFtsQuery(query, "OR");
    if (!ftsQuery) return this.listEmails({ accountSlug: options?.accountSlug, unreadOnly: options?.unreadOnly, limit });

    const clauses = ["email_cache_fts MATCH ?"];
    const params: unknown[] = [ftsQuery];
    if (options?.accountSlug) {
      clauses.push("a.slug = ?");
      params.push(options.accountSlug.trim().toLowerCase());
    }
    if (options?.unreadOnly) clauses.push("e.is_read = 0");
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
          e.fetched_at AS fetchedAt,
          e.reply_to AS replyTo,
          e.thread_refs AS threadRefs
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
          e.fetched_at AS fetchedAt,
          e.reply_to AS replyTo,
          e.thread_refs AS threadRefs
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
          e.fetched_at AS fetchedAt,
          e.reply_to AS replyTo,
          e.thread_refs AS threadRefs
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

  /** The email a reply answers. The model may pass its Message-ID, with or without <>, or Toro's own ID. */
  findAnswered(accountSlug: string, ref: string): { messageId: string | null; fromAddr: string } | null {
    const row = this.database.sqlite.prepare(`
      SELECT e.message_id AS messageId, e.from_addr AS fromAddr FROM email_cache e JOIN email_accounts a ON a.id = e.account_id
      WHERE a.slug = ? AND (e.message_id IN (@ref, '<' || @ref || '>') OR e.id = @ref) LIMIT 1
    `).get(accountSlug.trim().toLowerCase(), { ref: ref.trim() }) as { messageId: string | null; fromAddr: string } | undefined;
    return row ?? null;
  }

  /** The References of a reply: what the answered email listed, plus the email itself. */
  private withThread<T extends SendEmailInput<unknown>>(input: T): T {
    const answered = input.inReplyTo?.trim();
    if (!answered || input.references) return input;
    const refs = this.database.sqlite
      .prepare("SELECT thread_refs FROM email_cache WHERE message_id = ? AND thread_refs IS NOT NULL LIMIT 1")
      .pluck().get(answered) as string | undefined;
    return { ...input, references: refs ?? answered };
  }

  proposeSendEmail(
    input: SendEmailInput,
    requestedBy: "brain" | "api" | "mcp" | "triage" = "brain",
    sourceConversationId?: string
  ): PendingActionRow {
    const acct = this.getAccountBySlug(input.accountSlug);
    if (!acct) throw new Error(`Email account not found: ${input.accountSlug}`);

    const files = prepareEmailAttachments(input.attachments, attachmentDirectory(this.database.sqlite.name));
    const attachments: PendingAttachment[] = files.map(({ filename, contentType, content }) => ({
      filename, contentType, sizeBytes: content.length,
    }));
    return this.database.sqlite.transaction(() => {
      const action = this.approvalService.createPendingAction({
        actionType: "send_email",
        payload: { ...input, attachments: attachments.length ? attachments : undefined },
        previewText: emailPreview(acct, input, attachments),
        requestedBy,
        sourceConversationId,
        ttlMinutes: EMAIL_DRAFT_TTL_MINUTES,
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

  private async deliver(draft: SendEmailInput<EmailAttachment>) {
    const input = this.withThread(draft);
    const acct = this.getAccountBySlug(input.accountSlug);
    if (!acct) throw new Error(`Email account not found: ${input.accountSlug}`);
    const { raw, ...result } = await this.transport.sendMessage(acct, input);
    this.logger.info({ slug: acct.slug, to: input.to, subject: input.subject }, "Sent SMTP email");
    for (const listener of this.sentListeners) {
      try {
        listener({
          accountSlug: acct.slug, messageId: result.messageId, to: input.to, cc: input.cc,
          subject: input.subject, text: input.text, inReplyTo: input.inReplyTo,
        });
      } catch (err) {
        // The email is already delivered: never report it as failed
        this.logger.warn({ err }, "Sent email listener failed");
      }
    }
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
