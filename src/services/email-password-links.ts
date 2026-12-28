import { randomBytes } from "node:crypto";
import type { EmailService } from "./email.service.js";
import { EMAIL_SECRET_FILE, emailLoginTarget } from "./email-secret.js";

const TTL_MS = 15 * 60_000;
const MAX_TRIES = 5;

export type PasswordSubmitResult =
  | { status: "saved"; slug: string; imapOk: boolean; smtpOk: boolean }
  | { status: "refused" | "unreachable" | "invalid" }
  | { status: "expired" };

interface PasswordLink {
  slug: string;
  target: string;
  expiresAt: number;
  tries: number;
  running: Promise<PasswordSubmitResult> | null;
}

/**
 * One-time links to a page on Toro's private HTTPS address where Edoardo types a new email password, so it
 * never goes through a chat. Only the Telegram bot creates them, for one account, and they live in
 * memory: 15 minutes, a few tries, gone after a password is saved.
 */
export class EmailPasswordLinks {
  private readonly links = new Map<string, PasswordLink>();
  private onSaved: ((result: { slug: string; imapOk: boolean; smtpOk: boolean }) => void) | null = null;

  constructor(
    private readonly emailService: EmailService,
    private readonly baseUrl: string | undefined,
    private readonly now: () => number = Date.now
  ) {}

  setOnSaved(fn: (result: { slug: string; imapOk: boolean; smtpOk: boolean }) => void): void {
    this.onSaved = fn;
  }

  /** Null without an HTTPS address: a password must not travel in the clear. */
  create(slug: string): string | null {
    if (!this.baseUrl?.startsWith("https://")) return null;
    const account = this.emailService.getAccountBySlug(slug);
    if (!account) return null;
    for (const [token, link] of this.links) {
      if (link.slug === account.slug || link.expiresAt <= this.now()) this.links.delete(token);
    }
    const token = randomBytes(32).toString("base64url");
    this.links.set(token, { slug: account.slug, target: emailLoginTarget(account), expiresAt: this.now() + TTL_MS, tries: 0, running: null });
    return `${this.baseUrl.replace(/\/+$/, "")}/email-password/${token}`;
  }

  /** The account a link is for; opening the page does not use it up. */
  account(token: string): { slug: string; emailAddress: string } | null {
    const link = this.find(token);
    const account = link && this.emailService.getAccountBySlug(link.slug);
    return account && emailLoginTarget(account) === link?.target ? { slug: account.slug, emailAddress: account.emailAddress } : null;
  }

  async submit(token: string, password: string): Promise<PasswordSubmitResult> {
    const link = this.find(token);
    if (!link) return { status: "expired" };
    // A double tap waits for the first try instead of logging in twice
    link.running ??= this.tryPassword(token, link, password).finally(() => {
      link.running = null;
    });
    return link.running;
  }

  private find(token: string): PasswordLink | null {
    const link = this.links.get(token);
    if (!link) return null;
    if (link.expiresAt > this.now()) return link;
    this.links.delete(token);
    return null;
  }

  private async tryPassword(token: string, link: PasswordLink, password: string): Promise<PasswordSubmitResult> {
    if (!this.account(token)) {
      this.links.delete(token);
      return { status: "expired" };
    }
    if (!password || /[\r\n\0]/.test(password) || password === EMAIL_SECRET_FILE) return { status: "invalid" };
    if (++link.tries >= MAX_TRIES) this.links.delete(token);
    const { saved, imapOk, smtpOk, loginRefused } = await this.emailService.changePassword(link.slug, password);
    if (!saved) return { status: loginRefused ? "refused" : "unreachable" };
    this.links.delete(token);
    this.onSaved?.({ slug: link.slug, imapOk, smtpOk });
    return { status: "saved", slug: link.slug, imapOk, smtpOk };
  }
}
