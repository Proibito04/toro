import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiServer, type ApiServerDeps } from "../src/api/server.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { MemoryService } from "../src/services/memory.service.js";
import { EmailPasswordLinks } from "../src/services/email-password-links.js";
import { EMAIL_SECRET_FILE } from "../src/services/email-secret.js";
import { EmailService, type EmailTransportAdapter } from "../src/services/email.service.js";
import { createLogger } from "../src/utils/logger.js";
import { withOperations } from "./operations-fixture.js";

const GOOD = "s3cret & <new> pass+word%";

describe("setting a new email password", () => {
  let db: ToroDatabase;
  let emails: EmailService;
  let clock: number;
  let links: EmailPasswordLinks;
  let app: ReturnType<typeof createApiServer>;
  const login = vi.fn();
  const saved = vi.fn();

  beforeEach(() => {
    clock = 1_000;
    db = createDatabase(":memory:");
    login.mockReset().mockImplementation(async (account) => account.password === GOOD
      ? { imapOk: true, smtpOk: true, details: "ok" }
      : { imapOk: false, smtpOk: false, loginRefused: true, details: `refused ${account.password}` });
    saved.mockReset();
    emails = new EmailService(db, new ApprovalService(db), createLogger("silent"), { testConnection: login } as unknown as EmailTransportAdapter);
    emails.addAccount({
      slug: "uni", emailAddress: "me@uni.test", imapHost: "imap.uni.test", smtpHost: "smtp.uni.test",
      username: "me@uni.test", password: "old",
    });
    links = new EmailPasswordLinks(emails, "https://toro.test/", () => clock);
    links.setOnSaved(saved);
    app = createApiServer(withOperations({
      config: loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "key" }),
      logger: createLogger("silent"), emailService: emails, emailPasswordLinks: links, memoryService: new MemoryService(db),
      toolRegistry: { listTools: () => [], listExternalTools: () => [] },
    } as unknown as ApiServerDeps));
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const stored = () => emails.getAccountBySlug("uni")!.password;
  const path = () => new URL(links.create("uni")!).pathname;
  const post = (url: string, password: string) => app.inject({
    method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ password }).toString(),
  });

  it("saves a password that works, confirms it and closes the link", async () => {
    const url = path();
    const form = await app.inject({ url });
    expect(form.statusCode).toBe(200);
    expect(form.body).toContain("me@uni.test");
    expect(form.headers["cache-control"]).toBe("no-store");
    expect(form.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

    const res = await post(url, GOOD);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("s3cret");
    expect(stored()).toBe(GOOD);
    expect(saved).toHaveBeenCalledExactlyOnceWith({ slug: "uni", imapOk: true, smtpOk: true });
    expect((await post(url, GOOD)).statusCode).toBe(410);
    expect(login).toHaveBeenCalledOnce();
  });

  it("keeps the old password when the new one is refused, and stops after five tries", async () => {
    const url = path();
    for (let i = 0; i < 5; i++) {
      const res = await post(url, "wrong");
      expect(res.statusCode).toBe(422);
      expect(res.body).toContain("refused this password");
      expect(res.body).not.toContain("wrong");
    }
    expect((await post(url, GOOD)).statusCode).toBe(410);
    expect(stored()).toBe("old");
    expect(saved).not.toHaveBeenCalled();
  });

  it("does not save a password it could not check", async () => {
    login.mockResolvedValue({ imapOk: false, smtpOk: false, details: "timeout" });
    expect((await post(path(), GOOD)).body).toContain("does not answer");
    expect(stored()).toBe("old");
  });

  it("ends a link after 15 minutes or when a newer one exists, and rejects made-up ones", async () => {
    const first = path();
    const second = path();
    expect((await app.inject({ url: first })).statusCode).toBe(410);
    expect((await app.inject({ url: second })).statusCode).toBe(200);
    clock += 15 * 60_000;
    expect((await post(second, GOOD)).statusCode).toBe(410);
    expect((await app.inject({ url: "/email-password/guess" })).statusCode).toBe(410);
    expect(login).not.toHaveBeenCalled();
    expect((await app.inject({ url: "/api/email/accounts" })).statusCode).toBe(401);
  });

  it("checks once when the button is tapped twice", async () => {
    login.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100)); // a real login takes seconds
      return { imapOk: true, smtpOk: true, details: "ok" };
    });
    const url = path();
    const [a, b] = await Promise.all([post(url, GOOD), post(url, GOOD)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(login).toHaveBeenCalledOnce();
  });

  it("gives no link without HTTPS", () => {
    expect(new EmailPasswordLinks(emails, "http://toro.test").create("uni")).toBeNull();
    expect(new EmailPasswordLinks(emails, undefined).create("uni")).toBeNull();
  });

  it("drops an SMTP password that was a copy of the old one and keeps a different one", async () => {
    const set = (smtpPassword: string) => db.sqlite.prepare("UPDATE email_accounts SET password = 'old', smtp_password = ?").run(smtpPassword);
    set("old");
    await emails.changePassword("uni", GOOD);
    expect(emails.getAccountBySlug("uni")!.smtpPassword).toBeNull();
    set("relay");
    await emails.changePassword("uni", GOOD);
    expect(emails.getAccountBySlug("uni")!.smtpPassword).toBe("relay");
    // The relay password working says nothing about the new one
    set("relay");
    login.mockResolvedValue({ imapOk: false, smtpOk: true, loginRefused: true, details: "" });
    expect(await emails.changePassword("uni", "typo")).toMatchObject({ saved: false });
    expect(stored()).toBe("old");
  });

  it("expires a password page when either mail endpoint changes", async () => {
    const token = path().split("/").pop()!;
    db.sqlite.prepare("UPDATE email_accounts SET smtp_host = ?").run("replacement.test");
    expect(await links.submit(token, GOOD)).toEqual({ status: "expired" });
    expect(login).not.toHaveBeenCalled();
  });

  it("does not save a login checked for a different endpoint", async () => {
    login.mockImplementationOnce(async () => {
      db.sqlite.prepare("UPDATE email_accounts SET imap_host = ?").run("replacement.test");
      return { imapOk: true, smtpOk: true, details: "ok" };
    });
    expect(await emails.changePassword("uni", GOOD)).toMatchObject({ saved: false });
    expect(stored()).toBe("old");
  });

  it("does not submit credentials to a replacement account with the same slug", async () => {
    const token = path().split("/").pop()!;
    emails.removeAccount("uni");
    emails.addAccount({
      slug: "uni", emailAddress: "new@uni.test", imapHost: "imap.uni.test", smtpHost: "smtp.uni.test",
      username: "new@uni.test", password: "unchanged",
    });
    expect(links.account(token)).toBeNull();
    expect(await links.submit(token, GOOD)).toEqual({ status: "expired" });
    expect(login).not.toHaveBeenCalled();
    expect(stored()).toBe("unchanged");
  });

  it("rejects the internal secret marker cleanly and expires links for removed accounts", async () => {
    const url = links.create("uni")!;
    const token = url.split("/").pop()!;
    expect(await links.submit(token, EMAIL_SECRET_FILE)).toEqual({ status: "invalid" });
    expect(login).not.toHaveBeenCalled();

    emails.removeAccount("uni");
    expect(await links.submit(token, GOOD)).toEqual({ status: "expired" });
    expect(login).not.toHaveBeenCalled();
  });
});
