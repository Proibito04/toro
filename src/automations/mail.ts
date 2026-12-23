import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { automationMail } from "../db/automation-mail.js";
import type { ToroDatabase } from "../db/client.js";
import type { EmailAccountRow } from "../db/schema.js";
import { emailAddresses, senderCheckFailed } from "../services/email-headers.js";
import { MailRefused, type EmailService, type FetchedImapMessage, type IntakeMail } from "../services/email.service.js";
import { newId, nowIso } from "../utils/ids.js";
import type { Automation, Execution, RunStore } from "./contracts.js";
import { matchesMail } from "./mail-filter.js";

/** The only audited sender so far. A real provider needs its own reviewed entry, receiving server included. */
const PROVIDER = { name: "fixture", sender: "invoices@provider.example", receiver: "mx.example.test" };
const EVENT = "mail:";
const REFETCH_MS = 60_000;

/**
 * The receiving server confirms that the provider's domain wrote this. Only DMARC speaks about the From
 * address. mx.example.test puts its verdict above its own Received line, so one found lower, or under
 * another server's name, may have come with the email.
 */
function isVerified(mail: FetchedImapMessage): boolean {
  const from = emailAddresses(mail.fromAddr);
  if (from.length !== 1 || from[0] !== PROVIDER.sender || mail.authBelowReceived) return false;
  // Comments and quoted text can repeat what the sender wrote: drop them, and refuse what does not parse
  const results = (mail.headers?.authenticationResults ?? "").toLowerCase()
    .replace(/"(?:[^"\\]|\\.)*"|\((?:[^()\\]|\\.)*\)/g, (part) => (part[0] === "(" ? " " : "?"))
    .replace(/\s*=\s*/g, "=");
  if (/["()\\]/.test(results)) return false;
  const [server, ...checks] = results.split(";").map((part) => part.trim().split(/\s+/));
  const dmarc = checks.filter(([method]) => method.startsWith("dmarc"));
  const domains = dmarc.flat().filter((property) => property.startsWith("header.from="));
  return [PROVIDER.receiver, `${PROVIDER.receiver} 1`].includes(server.join(" "))
    && dmarc.length === 1 && dmarc[0][0] === "dmarc=pass"
    && domains.length === 1 && domains[0] === `header.from=${PROVIDER.sender.split("@")[1]}`;
}

function mailboxKey(account: EmailAccountRow): string {
  return createHash("sha256").update(JSON.stringify([account.imapHost.toLowerCase(), account.username])).digest("hex");
}

const isPdf = (content: Buffer) => content.subarray(0, 5).toString("latin1") === "%PDF-";

/** Starts automations from new inbox mail, and later reads the PDF of the email behind a bill. */
export class AutomationMail {
  private detach: (() => void) | null = null;

  constructor(
    private readonly database: ToroDatabase,
    private readonly store: RunStore,
    private readonly email: EmailService
  ) {}

  start(): void {
    this.detach ??= this.email.onIntake((intake) => this.capture(intake));
  }

  stop(): void {
    this.detach?.();
    this.detach = null;
  }

  /** The mail account a bill automation watches. Its `parameters.account` is the customer account at the provider. */
  private accountOf({ handler, trigger, parameters }: Automation): EmailAccountRow | null {
    if (handler !== "bill" || trigger.kind !== "email") return null;
    if (trigger.provider !== PROVIDER.name || parameters.provider !== PROVIDER.name) return null;
    return this.email.getAccountBySlug(trigger.account);
  }

  warning(config: Automation): string | undefined {
    const { kind } = config.trigger;
    if ((kind !== "email" && kind !== "mail") || config.retired) return;
    const account = this.watchedAccount(config);
    if (!account?.enabled || !this.email.isListening(account.id)) {
      return `${kind === "email" ? "Check the provider and enable" : "Enable"} listening on the configured mailbox before activation.`;
    }
  }

  private watchedAccount(config: Automation): EmailAccountRow | null {
    return config.trigger.kind === "mail" ? this.email.getAccountBySlug(config.trigger.account) : this.accountOf(config);
  }

  private startedBy({ trigger }: Automation, mail: FetchedImapMessage): boolean {
    if (trigger.kind === "mail") return matchesMail(mail, trigger.filter);
    return emailAddresses(mail.fromAddr).includes(PROVIDER.sender);
  }

  /** Why the owner must look before this email starts anything. Bills need proof of the sender, the rest no sign of forgery. */
  private reviewReason({ trigger }: Automation, mail: FetchedImapMessage): string | undefined {
    if (trigger.kind === "mail") {
      return emailAddresses(mail.fromAddr).length !== 1 || senderCheckFailed(mail.headers ?? {}) ? "unverified_sender" : undefined;
    }
    return !isVerified(mail) ? "unverified_sender" : !mail.messageId ? "unidentified_mail" : undefined;
  }

  /** Runs inside the intake transaction: the email, its reference and the runs are saved together or not at all. */
  private capture({ account, uidValidity, mail }: IntakeMail): void {
    const watching = this.store.list().filter((config) => config.enabled && !config.retired
      && this.watchedAccount(config)?.id === account.id && this.startedBy(config, mail));
    if (watching.length === 0) return;

    const id = newId("mailref");
    const { changes } = this.database.db.insert(automationMail).values({
      id, accountId: account.id, mailboxKey: mailboxKey(account), uidValidity, uid: mail.uid,
      messageId: mail.messageId || null, createdAt: nowIso(),
    }).onConflictDoNothing().run();
    if (changes === 0) return;

    for (const config of watching) {
      // The store derives preview mode from the revision. Only a manual preview can bypass pause.
      this.store.admit(config.id, config.revision, EVENT + id, { review: this.reviewReason(config, mail) });
    }
  }

  /**
   * The PDF of the email that started this run; null when no email did, or it carries none. Throws
   * MailRefused when the email cannot be trusted: that needs a person, trying again does not help.
   */
  async attachment(ctx: Execution): Promise<Buffer | null> {
    if (!ctx.run.eventKey.startsWith(EVENT)) return null;
    if (ctx.run.preview) throw new MailRefused("preview_reads_no_mail");
    const ref = this.database.db.select().from(automationMail)
      .where(eq(automationMail.id, ctx.run.eventKey.slice(EVENT.length))).get();
    const account = this.accountOf(ctx.config);
    if (!ref || !account?.enabled || account.id !== ref.accountId || mailboxKey(account) !== ref.mailboxKey) {
      throw new MailRefused("mailbox_changed");
    }
    const { uid, uidValidity, messageId } = ref;
    if (!messageId) throw new MailRefused("unidentified_mail");

    ctx.guard();
    const mail = await this.email.fetchOriginal(
      account, { mailbox: "INBOX", uidValidity, uid, messageId },
      AbortSignal.any([ctx.signal, AbortSignal.timeout(REFETCH_MS)])
    );
    ctx.guard();
    if (mail.uid !== uid || mail.messageId !== messageId) throw new MailRefused("mail_changed");
    if (!isVerified(mail)) throw new MailRefused("unverified_sender");

    const files = mail.attachments.filter(({ filename, contentType, content }) =>
      /^application\/(x-)?pdf$/i.test(contentType) || /\.pdf$/i.test(filename ?? "") || isPdf(content));
    if (files.length === 0) return null;
    if (!files.every(({ content }) => isPdf(content))) throw new MailRefused("invalid_attachment");
    if (files.some(({ content }) => !content.equals(files[0].content))) throw new MailRefused("conflicting_attachments");
    return files[0].content;
  }
}
