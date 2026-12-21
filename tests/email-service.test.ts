import { describe, expect, it, afterEach, vi } from "vitest";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { createLogger } from "../src/utils/logger.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService, type EmailTransportAdapter } from "../src/services/email.service.js";

describe("EmailService (multi-account IMAP/SMTP + permission-gated send)", () => {
  let database: ToroDatabase;

  afterEach(() => {
    database?.close();
  });

  it("syncs multiple accounts into FTS5 cache and requires approval before sending SMTP email", async () => {
    database = createDatabase(":memory:");
    const approvalSvc = new ApprovalService(database);
    const sendSpy = vi.fn(async () => ({ messageId: "<msg-1@test>", accepted: ["alice@example.com"] }));

    const adapter: EmailTransportAdapter = {
      fetchMessages: async (acct) => [
        {
          uid: 101,
          messageId: `<101@${acct.slug}>`,
          fromAddr: "Marco <marco@client.it>",
          toAddrs: acct.emailAddress,
          subject: `Invoice Q4 (${acct.slug})`,
          textBody: "Please review the attached invoice for December.",
          sentAt: "2026-12-16T08:00:00.000Z",
          isRead: false,
          isFlagged: false,
        },
      ],
      sendMessage: sendSpy,
      testConnection: async () => ({ imapOk: true, smtpOk: true, details: "ok" }),
    };

    const emailSvc = new EmailService(database, approvalSvc, createLogger("silent"), adapter);

    emailSvc.addAccount({
      slug: "personal",
      emailAddress: "me@example.com",
      imapHost: "imap.gmail.com",
      smtpHost: "smtp.gmail.com",
      username: "me@example.com",
      password: "app-password-1",
    });
    emailSvc.addAccount({
      slug: "work",
      emailAddress: "me@company.com",
      imapHost: "imap.company.com",
      smtpHost: "smtp.company.com",
      username: "me@company.com",
      password: "app-password-2",
    });

    expect(emailSvc.listAccounts()).toHaveLength(2);
    // Passwords are never leaked by listAccounts
    expect("password" in emailSvc.listAccounts()[0]).toBe(false);

    await emailSvc.syncAllAccounts(10);
    expect(emailSvc.listEmails()).toHaveLength(2);

    const hits = emailSvc.searchEmails("invoice December", { accountSlug: "work" });
    expect(hits).toHaveLength(1);
    expect(hits[0].accountSlug).toBe("work");

    // Propose send -> should NOT call SMTP yet
    const pending = emailSvc.proposeSendEmail({
      accountSlug: "work",
      to: "alice@example.com",
      subject: "Re: Invoice Q4",
      text: "Looks good, thanks!",
    });
    expect(pending.status).toBe("pending");
    expect(sendSpy).not.toHaveBeenCalled();

    // Approve -> sends via SMTP once
    const approved = await approvalSvc.approveAction(pending.id);
    expect(approved.executed).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it("files a copy of each sent email in the IMAP Sent folder, except where the provider does it", async () => {
    database = createDatabase(":memory:");
    const approvalSvc = new ApprovalService(database);
    const raw = Buffer.from("Message-ID: <sent-1@test>\r\nSubject: Hi\r\n\r\nHello\r\n");
    const appendSpy = vi.fn(async () => true);
    const adapter: EmailTransportAdapter = {
      fetchMessages: async () => [],
      listMailboxes: async () => [{ path: "INBOX" }, { path: "Archive" }, { path: "Sent", specialUse: "\\Sent" }],
      sendMessage: async () => ({ messageId: "<sent-1@test>", accepted: ["bob@example.com"], raw }),
      appendMessage: appendSpy,
      testConnection: async () => ({ imapOk: true, smtpOk: true, details: "ok" }),
    };
    const emailSvc = new EmailService(database, approvalSvc, createLogger("silent"), adapter);
    for (const [slug, host] of [["own", "mail.example.org"], ["gmail", "gmail.com"]]) {
      emailSvc.addAccount({
        slug, emailAddress: `me@${host}`, imapHost: `imap.${host}`, smtpHost: `smtp.${host}`,
        username: `me@${host}`, password: "pw",
      });
    }

    const sent = await emailSvc.sendEmailDirect({ accountSlug: "own", to: "bob@example.com", subject: "Hi", text: "Hello" });
    expect(sent.savedToSent).toBe("Sent");
    expect(sent).not.toHaveProperty("raw");
    expect(appendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "own" }),
      { mailbox: "Sent", raw, messageId: "<sent-1@test>" }
    );

    // Gmail already files SMTP submissions in Sent.
    const viaGmail = await emailSvc.sendEmailDirect({ accountSlug: "gmail", to: "bob@example.com", subject: "Hi", text: "Hello" });
    expect(viaGmail.savedToSent).toBeNull();
    expect(appendSpy).toHaveBeenCalledTimes(1);

    // The email is already delivered, so a failed IMAP save must not turn the send into an error.
    appendSpy.mockRejectedValueOnce(new Error("IMAP down"));
    const stillSent = await emailSvc.sendEmailDirect({ accountSlug: "own", to: "bob@example.com", subject: "Hi", text: "Hello" });
    expect(stillSent.accepted).toEqual(["bob@example.com"]);
    expect(stillSent.savedToSent).toBeNull();
  });
});
