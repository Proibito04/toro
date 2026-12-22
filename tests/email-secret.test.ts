import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { EmailAccountRow } from "../src/db/schema.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { EMAIL_SECRET_FILE, emailPassword, emailSecretPath } from "../src/services/email-secret.js";
import { createLogger } from "../src/utils/logger.js";

vi.mock("imapflow", () => ({ ImapFlow: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn() } }));

describe("file-backed email login", () => {
  let home: string;
  let file: string;
  let account: EmailAccountRow;
  let db: ToroDatabase;
  let service: EmailService;
  const fixture = randomUUID();

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "toro-email-"));
    vi.stubEnv("HOME", home);
    db = createDatabase(":memory:");
    service = new EmailService(db, new ApprovalService(db), createLogger("silent"));
    service.addAccount({
      slug: "example",
      emailAddress: "user@example.test",
      imapHost: "mail.example.test",
      smtpHost: "mail.example.test",
      username: "user@example.test",
      password: EMAIL_SECRET_FILE,
    });
    account = service.getAccountBySlug("example")!;
    file = emailSecretPath(account);
    expect(file.startsWith(home + path.sep)).toBe(true);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, fixture, { mode: 0o600, flag: "wx" });
  });

  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("uses the external login for both authenticated TLS connections without sending mail", async () => {
    const imap = {
      on: vi.fn(), connect: vi.fn(), authenticated: true, logout: vi.fn().mockResolvedValue(true),
    };
    const smtp = { verify: vi.fn().mockResolvedValue(true), sendMail: vi.fn(), close: vi.fn() };
    vi.mocked(ImapFlow).mockImplementation(() => imap as unknown as ImapFlow);
    vi.mocked(nodemailer.createTransport).mockReturnValue(smtp as never);
    expect(await service.testAccount(account.slug)).toMatchObject({ imapOk: true, smtpOk: true });
    const imapOpts = vi.mocked(ImapFlow).mock.calls[0][0];
    const smtpOpts = vi.mocked(nodemailer.createTransport).mock.calls[0][0];
    const tls = { secure: true, tls: { rejectUnauthorized: true }, logger: false };
    expect(imapOpts).toMatchObject({ ...tls, port: 993, auth: { pass: fixture } });
    expect(smtpOpts).toMatchObject({ ...tls, port: 465, forceAuth: true, auth: { pass: fixture } });
    expect(smtp.verify).toHaveBeenCalledOnce();
    expect(smtp.sendMail).not.toHaveBeenCalled();
    expect(service.getAccountBySlug(account.slug)?.password).toBe(EMAIL_SECRET_FILE);
    expect(service.listAccounts()[0]).not.toHaveProperty("password");
    expect(service.listAccounts()[0]).not.toHaveProperty("smtpPassword");

    imap.connect.mockRejectedValue(new Error(fixture));
    smtp.verify.mockRejectedValue(new Error(fixture));
    const failed = await service.testAccount(account.slug);
    expect(failed).toMatchObject({ imapOk: false, smtpOk: false });
    expect(failed.details).not.toContain(fixture);
    await expect(service.syncAccount(account.slug)).rejects.toThrow("IMAP sync failed");
  });

  it("keeps a login quoted in incoming mail out of storage and the briefing", async () => {
    const imap = {
      on: vi.fn(), connect: vi.fn(), logout: vi.fn().mockResolvedValue(true),
      getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
      mailbox: { exists: 1 },
      async *fetch() {
        yield {
          uid: 3,
          envelope: { subject: fixture, messageId: fixture, from: [{ address: fixture }] },
          source: Buffer.from("Content-Type: text/plain\r\n\r\nWelcome " + fixture),
        };
      },
    };
    vi.mocked(ImapFlow).mockImplementation(() => imap as unknown as ImapFlow);
    await service.syncAccount(account.slug);
    expect(imap.getMailboxLock).toHaveBeenCalledWith("INBOX", { readOnly: true });
    expect(service.listEmails()[0].textBody).toBe("Welcome [redacted]");
    expect(db.sqlite.serialize().includes(Buffer.from(fixture))).toBe(false);
    expect(JSON.stringify(service.listBriefingEmails())).not.toContain(fixture);
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
  });

  it("changes the password in the file and says when the server refuses it", async () => {
    const imap = { on: vi.fn(), connect: vi.fn(), authenticated: true, logout: vi.fn().mockResolvedValue(true) };
    const smtp = { verify: vi.fn().mockResolvedValue(true), sendMail: vi.fn(), close: vi.fn() };
    vi.mocked(ImapFlow).mockImplementation(() => imap as unknown as ImapFlow);
    vi.mocked(nodemailer.createTransport).mockReturnValue(smtp as never);
    const next = randomUUID();
    expect(await service.changePassword(account.slug, next)).toMatchObject({ saved: true, imapOk: true, smtpOk: true });
    expect(emailPassword(service.getAccountBySlug(account.slug)!)).toBe(next);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
    expect(db.sqlite.serialize().includes(Buffer.from(next))).toBe(false);
    // Without this nodemailer calls a login it never tried a success
    expect(vi.mocked(nodemailer.createTransport).mock.calls[0][0]).toMatchObject({ forceAuth: true });

    imap.connect.mockRejectedValue(Object.assign(new Error("Command failed"), { authenticationFailed: true }));
    smtp.verify.mockRejectedValue(Object.assign(new Error("535"), { code: "EAUTH" }));
    expect(await service.changePassword(account.slug, "typo")).toEqual({ saved: false, imapOk: false, smtpOk: false, loginRefused: true });
    expect(emailPassword(account)).toBe(next);
    await expect(service.syncAccount(account.slug)).rejects.toThrow(/refused the password of "example".*\/password/);
  });

  it("rejects unsafe permissions, symlinks, missing files and changed destinations", () => {
    expect(emailPassword(account)).toBe(fixture);
    expect(emailPassword({ ...account, password: "legacy" })).toBe("legacy");
    for (const change of [{ imapHost: "other.test" }, { smtpPort: 587 }, { smtpSecure: false },
      { imapSecure: false }, { id: "another" }, { smtpUsername: "someone" }]) {
      expect(() => emailPassword({ ...account, ...change })).toThrow();
    }
    fs.chmodSync(path.dirname(file), 0o755);
    expect(() => emailPassword(account)).toThrow();
    fs.chmodSync(path.dirname(file), 0o700);
    fs.chmodSync(file, 0o640);
    expect(() => emailPassword(account)).toThrow();
    fs.chmodSync(file, 0o600);
    fs.renameSync(file, file + ".other");
    expect(() => emailPassword(account)).toThrow();
    fs.symlinkSync(file + ".other", file);
    expect(() => emailPassword(account)).toThrow();
  });
});
