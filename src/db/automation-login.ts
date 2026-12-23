import { sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * One row per run that needs the portal's browser and cannot have it yet. It outlives the browser
 * and the process. Viewer grants, the account and the page itself are never stored.
 */
export const loginSql = `
CREATE TABLE IF NOT EXISTS automation_logins (
  run_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK(state IN ('waiting', 'verified', 'deferred')),
  origin TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const automationLogins = sqliteTable("automation_logins", {
  runId: text("run_id").primaryKey(),
  /** waiting = the owner must sign in; verified = signed in, the run is queued again; deferred = another run has the browser */
  state: text("state", { enum: ["waiting", "verified", "deferred"] }).notNull(),
  /** Reported by the browser session; empty while deferred */
  origin: text("origin").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export type AutomationLoginRow = typeof automationLogins.$inferSelect;
