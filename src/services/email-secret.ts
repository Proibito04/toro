import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EmailAccountRow } from "../db/schema.js";
import { readPrivateFile, writePrivateFile } from "../utils/private-file.js";

/** Only this marker is stored in email_accounts for a file-backed login. */
export const EMAIL_SECRET_FILE = "toro:email-secret:v1";

function loginFields(account: EmailAccountRow) {
  return [
    account.id, account.slug, account.emailAddress, account.username, account.smtpUsername,
    account.imapHost, account.imapPort, account.smtpHost, account.smtpPort,
  ];
}

/** Identifies the login a password was requested for, without retaining its secret. */
export function emailLoginTarget(account: EmailAccountRow): string {
  return JSON.stringify([...loginFields(account), account.imapSecure, account.smtpSecure]);
}

export function emailSecretPath(account: EmailAccountRow): string {
  // Bind the file to the account and both TLS endpoints. Changing a host via
  // the account API must never forward an existing password to another server.
  if (!account.imapSecure || !account.smtpSecure || account.smtpPassword) {
    throw new Error("External email credentials require implicit TLS and a shared password");
  }
  const key = createHash("sha256").update(JSON.stringify(loginFields(account))).digest("hex");
  return join(homedir(), ".config", "toro", "email-secrets", key);
}

/** Resolve only inside the transport. Keep the DB row and public API free of the secret. */
export function emailPassword(account: EmailAccountRow): string {
  if (account.password !== EMAIL_SECRET_FILE) return account.password;
  const file = emailSecretPath(account);
  try {
    const password = readPrivateFile(file);
    if (!password || /[\r\n\0]/.test(password)) throw new Error();
    return password;
  } catch {
    throw new Error("External email credential missing or unsafe");
  }
}

/** Replaces the password of a file-backed account in one step: readers see the old one or the new one. */
export function writeEmailSecret(account: EmailAccountRow, password: string): void {
  writePrivateFile(emailSecretPath(account), password);
  if (emailPassword(account) !== password) throw new Error("External email credential could not be saved");
}
