import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { EmailAccountRow } from "../db/schema.js";

/** Only this marker is stored in email_accounts for a file-backed login. */
export const EMAIL_SECRET_FILE = "toro:email-secret:v1";

export function emailSecretPath(account: EmailAccountRow): string {
  // Bind the file to the account and both TLS endpoints. Changing a host via
  // the account API must never forward an existing password to another server.
  if (!account.imapSecure || !account.smtpSecure || account.smtpPassword) {
    throw new Error("External email credentials require implicit TLS and a shared password");
  }
  const binding = [
    account.id, account.slug, account.emailAddress, account.username, account.smtpUsername,
    account.imapHost, account.imapPort, account.smtpHost, account.smtpPort,
  ];
  const key = createHash("sha256").update(JSON.stringify(binding)).digest("hex");
  return join(homedir(), ".config", "toro", "email-secrets", key);
}

/** Resolve only inside the transport. Keep the DB row and public API free of the secret. */
export function emailPassword(account: EmailAccountRow): string {
  if (account.password !== EMAIL_SECRET_FILE) return account.password;
  const file = emailSecretPath(account);
  try {
    const dir = lstatSync(dirname(file));
    const uid = process.getuid?.();
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077)) throw new Error();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error();
      const password = readFileSync(fd, "utf8");
      if (!password || /[\r\n\0]/.test(password)) throw new Error();
      return password;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("External email credential missing or unsafe");
  }
}
