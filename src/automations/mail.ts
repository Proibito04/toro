import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { automationMail } from "../db/automation-mail.js";
import type { ToroDatabase } from "../db/client.js";
import type { EmailAccountRow } from "../db/schema.js";
import { emailAddresses, senderCheckFailed } from "../services/email-headers.js";
import {
  MailRefused, type EmailService, type FetchedImapMessage, type IntakeMail, type OriginalMail,
} from "../services/email.service.js";
import { newId, nowIso } from "../utils/ids.js";
import type { Automation, Execution, RunStore } from "./contracts.js";
import { matchesMail } from "./mail-filter.js";

const EVENT = "mail:";
const INBOX = "INBOX";
const REFETCH_MS = 60_000;

function mailboxKey(account: EmailAccountRow): string {
  return createHash("sha256").update(JSON.stringify([account.imapHost.toLowerCase(), account.username])).digest("hex");
}

/** Starts automations configured with a `mail` trigger from new inbox mail. */
export class AutomationMail {
  private detach: (() => void) | null = null;

  constructor(
    private readonly database: ToroDatabase,
    private readonly store: RunStore,
    private readonly email: EmailService,
  ) {}

  start(): void {
    this.detach ??= this.email.onIntake((intake) => this.capture(intake));
  }

  stop(): void {
    this.detach?.();
    this.detach = null;
  }

  warning(config: Automation): string | undefined {
    if (config.trigger.kind !== "mail" || config.retired) return;
    const account = this.email.getAccountBySlug(config.trigger.account);
    if (!account?.enabled || !this.email.isListening(account.id)) {
      return "Enable listening on the configured mailbox before activation.";
    }
  }

  private watchedAccount(config: Automation): EmailAccountRow | null {
    return config.trigger.kind === "mail" ? this.email.getAccountBySlug(config.trigger.account) : null;
  }

  private startedBy({ trigger }: Automation, mail: FetchedImapMessage): boolean {
    return trigger.kind === "mail" && matchesMail(mail, trigger.filter);
  }

  /** Why the owner must inspect before this email starts work: missing/forged sender checks. */
  private reviewReason(mail: FetchedImapMessage): string | undefined {
    return emailAddresses(mail.fromAddr).length !== 1 || senderCheckFailed(mail.headers ?? {})
      ? "unverified_sender"
      : undefined;
  }

  /** Runs inside the intake transaction: the email, its reference and the runs commit together. */
  private capture({ account, uidValidity, mail }: IntakeMail): void {
    const watching = this.store.list().filter(
      (config) =>
        config.enabled &&
        !config.retired &&
        this.watchedAccount(config)?.id === account.id &&
        this.startedBy(config, mail),
    );
    if (watching.length === 0) return;

    const id = newId("mailref");
    const { changes } = this.database.db
      .insert(automationMail)
      .values({
        id,
        accountId: account.id,
        mailboxKey: mailboxKey(account),
        uidValidity,
        uid: mail.uid,
        messageId: mail.messageId || null,
        createdAt: nowIso(),
      })
      .onConflictDoNothing()
      .run();
    if (changes === 0) return;

    for (const config of watching) {
      // The store derives preview mode from the revision. Only a manual preview can bypass pause.
      this.store.admit(config.id, config.revision, EVENT + id, { review: this.reviewReason(mail) });
    }
  }

  /** Where the email that started `ctx` is, or null if no email did. Refuses a mailbox that is no longer the same one. */
  private triggerRef(ctx: Execution) {
    if (!ctx.run.eventKey.startsWith(EVENT)) return null;
    const ref = this.database.db
      .select()
      .from(automationMail)
      .where(eq(automationMail.id, ctx.run.eventKey.slice(EVENT.length)))
      .get();
    const account = this.watchedAccount(ctx.config);
    if (!ref || !account?.enabled || account.id !== ref.accountId || mailboxKey(account) !== ref.mailboxKey) {
      throw new MailRefused("mailbox_changed");
    }
    const { messageId } = ref;
    if (!messageId) throw new MailRefused("unidentified_mail");
    return { account, ref: { ...ref, messageId } };
  }

  /**
   * Fetches the original IMAP email that triggered `ctx`, whole and with its attachments, or null if this run
   * was not mail-triggered. Throws MailRefused when it is not provably the same email from a trusted sender.
   */
  async fetchTriggerOriginal(ctx: Execution): Promise<OriginalMail | null> {
    if (!ctx.run.eventKey.startsWith(EVENT)) return null;
    if (ctx.run.preview) throw new MailRefused("preview_reads_no_mail");
    const found = this.triggerRef(ctx);
    if (!found) return null;
    const { account, ref: { uid, uidValidity, messageId } } = found;

    ctx.guard();
    const mail = await this.email.fetchOriginal(
      account,
      { mailbox: INBOX, uidValidity, uid, messageId },
      AbortSignal.any([ctx.signal, AbortSignal.timeout(REFETCH_MS)]),
    );
    ctx.guard();
    if (mail.uid !== uid || mail.messageId !== messageId) throw new MailRefused("mail_changed");
    if (this.reviewReason(mail)) throw new MailRefused("unverified_sender");
    return mail;
  }

  /** Same email as fetchTriggerOriginal(), for callers that need no attachments. */
  fetchTriggeredMail(ctx: Execution): Promise<FetchedImapMessage | null> {
    return this.fetchTriggerOriginal(ctx);
  }
}
