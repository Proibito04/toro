import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { emailAccounts } from "./schema.js";

/** Which email started an automation run: only where to find it again, never what it says. */
export const mailSql = `
CREATE TABLE IF NOT EXISTS automation_mail (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
  mailbox_key TEXT NOT NULL,
  uid_validity TEXT NOT NULL,
  uid INTEGER NOT NULL,
  message_id TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_mail_place_idx
  ON automation_mail (account_id, mailbox_key, uid_validity, uid);
`;

export const automationMail = sqliteTable(
  "automation_mail",
  {
    /** Opaque: the run's event key is "mail:" plus this */
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull().references(() => emailAccounts.id, { onDelete: "cascade" }),
    /** Hash of the server and login: an account can be pointed at another mailbox and keep its ID */
    mailboxKey: text("mailbox_key").notNull(),
    uidValidity: text("uid_validity").notNull(),
    uid: integer("uid").notNull(),
    messageId: text("message_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("automation_mail_place_idx").on(table.accountId, table.mailboxKey, table.uidValidity, table.uid),
  ]
);
