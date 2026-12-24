import type Database from "better-sqlite3";
import { migrateSearchLookups } from "./fts.js";
import { categoryKey, selectCategories } from "../services/categories.js";
import { migrateLearning } from "../automations/learning/schema.js";
import { migrateTasks } from "../automations/tasks/schema.js";
import { migrateSupervision } from "../automations/supervision/schema.js";
import { migrateNavigation } from "../automations/navigation/budget.js";
import { migrateSharedDedup } from "../automations/shared/dedup.js";
import { nowIso } from "../utils/ids.js";
import { storeSql } from "./automation-store.js";
import { billingSql } from "./automation-billing.js";
import { approvalSql } from "./automation-approvals.js";
import { mailSql } from "./automation-mail.js";
import { loginSql } from "./automation-login.js";
import { reconciliationSql } from "./automation-reconciliation.js";

const BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS t3_threads (
  thread_id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  last_reported_run_id TEXT
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'dm',
  title TEXT NOT NULL DEFAULT '',
  username TEXT,
  triage_enabled INTEGER NOT NULL DEFAULT 0,
  last_synced_msg_id TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_source_ext_idx
  ON conversations (source, external_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  external_msg_id TEXT,
  role TEXT NOT NULL,
  sender_id TEXT,
  sender_name TEXT,
  content TEXT NOT NULL,
  metadata_json TEXT,
  sent_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conv_sent_idx
  ON messages (conversation_id, sent_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS messages_conv_ext_msg_idx
  ON messages (conversation_id, external_msg_id)
  WHERE external_msg_id IS NOT NULL;

-- A sender can appear in both DMs and groups. Store only a lookup key for
-- visible phone numbers and the owner's explicit CardDAV choices.
CREATE TABLE IF NOT EXISTS sender_contacts (
  source TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  phone_key TEXT,
  mode TEXT NOT NULL DEFAULT 'auto' CHECK(mode IN ('auto', 'manual', 'off')),
  contact_id TEXT,
  PRIMARY KEY (source, sender_id)
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  default_sandbox TEXT NOT NULL DEFAULT 'danger-full-access',
  default_worktree INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_links (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  email_filter TEXT,
  auto_triage INTEGER NOT NULL DEFAULT 1,
  triage_instructions TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS project_links_proj_conv_idx
  ON project_links (project_id, conversation_id)
  WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS project_links_conversation_idx ON project_links (conversation_id);

-- Natural-language chat<->project link requests awaiting Edoardo's choice (ambiguous chat or project)
CREATE TABLE IF NOT EXISTS link_requests (
  id TEXT PRIMARY KEY,
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  chat_query TEXT NOT NULL DEFAULT '',
  project_query TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT 'any',
  chat_candidates_json TEXT NOT NULL DEFAULT '[]',
  project_candidates_json TEXT NOT NULL DEFAULT '[]',
  chosen_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  chosen_project_json TEXT,
  auto_triage INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  result_link_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS link_requests_status_idx
  ON link_requests (status, expires_at);

-- Smart Triage monitoring: messages of monitored chats waiting for their 5-minute window to close
-- (persisted so a restart never loses a half-filled window)
CREATE TABLE IF NOT EXISTS triage_queue (
  link_id TEXT NOT NULL REFERENCES project_links(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  enqueued_at TEXT NOT NULL,
  PRIMARY KEY (link_id, message_id)
);

-- One row per evaluated window (what the monitor saw and decided)
CREATE TABLE IF NOT EXISTS triage_runs (
  id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL REFERENCES project_links(id) ON DELETE CASCADE,
  message_count INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  group_id TEXT,
  window_started_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS triage_runs_link_idx
  ON triage_runs (link_id, created_at DESC);

-- Messages that may need Edoardo's answer (VIP contacts, tags, direct questions):
-- pending = short collection window open, open = notified and waiting for his reply (follow-ups)
CREATE TABLE IF NOT EXISTS attention_items (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  reason TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  summary TEXT NOT NULL DEFAULT '',
  first_message_at TEXT NOT NULL,
  due_at TEXT,
  snoozed_until TEXT,
  notified_at TEXT,
  ping_message_id INTEGER,
  followups_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attention_items_due_idx ON attention_items (status, due_at);
CREATE INDEX IF NOT EXISTS attention_items_conv_idx ON attention_items (conversation_id, status);

-- Chats muted from Alerts only (messages and context stay tracked; reversible in the Alerts board)
CREATE TABLE IF NOT EXISTS alert_mutes (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  chat_type TEXT NOT NULL DEFAULT '',
  muted_until TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS alert_mutes_ext_idx ON alert_mutes (source, external_id);

-- Chats Edoardo does not want tracked: nothing is stored, summarized or notified for them.
-- Keyed by platform id (not conversation id) so it survives the 90-day cleanup.
CREATE TABLE IF NOT EXISTS chat_exclusions (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  chat_type TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_exclusions_ext_idx ON chat_exclusions (source, external_id);
CREATE INDEX IF NOT EXISTS messages_sent_idx ON messages (sent_at);
CREATE INDEX IF NOT EXISTS messages_role_sent_idx ON messages (role, sent_at DESC);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL DEFAULT 'context',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  priority TEXT NOT NULL DEFAULT 'medium',
  target_date TEXT,
  progress_notes TEXT NOT NULL DEFAULT '',
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  recurrence TEXT NOT NULL DEFAULT 'none',
  list_slug TEXT,
  source TEXT NOT NULL DEFAULT 'me',
  source_label TEXT,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  notified_at TEXT,
  completed_at TEXT,
  task_href TEXT,
  task_etag TEXT,
  task_synced_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reminders_status_due_idx
  ON reminders (status, due_at);

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  notebook_slug TEXT,
  note_date TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'me',
  source_label TEXT,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  deleted_at TEXT,
  dav_href TEXT,
  dav_etag TEXT,
  dav_uid TEXT,
  dav_synced_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_status_updated_idx
  ON notes (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS email_accounts (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  email_address TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_secure INTEGER NOT NULL DEFAULT 1,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL DEFAULT 465,
  smtp_secure INTEGER NOT NULL DEFAULT 1,
  username TEXT NOT NULL,
  password TEXT NOT NULL,
  smtp_username TEXT,
  smtp_password TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_sync_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS email_cache (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
  mailbox TEXT NOT NULL DEFAULT 'INBOX',
  uid INTEGER NOT NULL,
  message_id TEXT,
  from_addr TEXT NOT NULL DEFAULT '',
  to_addrs TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  text_body TEXT NOT NULL DEFAULT '',
  sent_at TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  is_flagged INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL,
  reply_to TEXT,
  thread_refs TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS email_cache_acct_box_uid_idx
  ON email_cache (account_id, mailbox, uid);

CREATE TABLE IF NOT EXISTS email_intake (
  email_id TEXT PRIMARY KEY REFERENCES email_cache(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  outcome TEXT NOT NULL DEFAULT '',
  headers_json TEXT NOT NULL DEFAULT '{}',
  received_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS email_intake_status_idx ON email_intake (status, next_try_at);

CREATE TABLE IF NOT EXISTS chatgpt_requests (
  id TEXT PRIMARY KEY,
  message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
  email_id TEXT REFERENCES email_cache(id) ON DELETE CASCADE,
  action_id TEXT REFERENCES pending_actions(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  submitted_at TEXT
);

CREATE TABLE IF NOT EXISTS codex_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  cwd TEXT NOT NULL,
  codex_thread_id TEXT,
  backend TEXT NOT NULL DEFAULT 'exec',
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'idle',
  sandbox_mode TEXT NOT NULL DEFAULT 'danger-full-access',
  use_worktree INTEGER NOT NULL DEFAULT 0,
  worktree_path TEXT,
  last_prompt TEXT NOT NULL DEFAULT '',
  last_response TEXT NOT NULL DEFAULT '',
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS codex_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES codex_sessions(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  response_text TEXT NOT NULL DEFAULT '',
  events_summary_json TEXT,
  git_diff_stat TEXT,
  exit_code INTEGER,
  duration_ms INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  group_id TEXT,
  action_type TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  payload_json TEXT NOT NULL,
  preview_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by TEXT NOT NULL DEFAULT 'brain',
  expires_at TEXT NOT NULL,
  resolved_at TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_actions_status_idx
  ON pending_actions (status, group_id);

-- Keep file bytes out of pending action responses and retain them only until resolution.
CREATE TABLE IF NOT EXISTS pending_email_attachments (
  action_id TEXT NOT NULL REFERENCES pending_actions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  content BLOB NOT NULL,
  PRIMARY KEY (action_id, position)
);
CREATE TRIGGER IF NOT EXISTS clear_pending_email_attachments AFTER UPDATE OF status ON pending_actions
WHEN NEW.action_type = 'send_email' AND NEW.status IN ('executed', 'failed', 'rejected', 'expired')
BEGIN
  DELETE FROM pending_email_attachments WHERE action_id = NEW.id;
END;

-- The one document of a WhatsApp proposal, under the same rules. Its name, size and hash are also in payload_json.
CREATE TABLE IF NOT EXISTS pending_whatsapp_attachments (
  action_id TEXT PRIMARY KEY REFERENCES pending_actions(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  content BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS clear_pending_whatsapp_attachments AFTER UPDATE OF status ON pending_actions
WHEN NEW.action_type = 'send_whatsapp_message' AND NEW.status NOT IN ('pending', 'approved')
BEGIN
  DELETE FROM pending_whatsapp_attachments WHERE action_id = NEW.id;
END;

-- Private-chat forum topics (subtopics): one fixed for reminders and one per followed project
CREATE TABLE IF NOT EXISTS telegram_topics (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  project_slug TEXT,
  thread_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  pinned_message_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_topics_chat_key_idx
  ON telegram_topics (chat_id, topic_key);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_topics_chat_thread_idx
  ON telegram_topics (chat_id, thread_id);

-- OAuth 2.1 Authorization Server storage (secrets, codes and tokens are stored as SHA-256 hashes)
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uris_json TEXT NOT NULL,
  grant_types_json TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'mcp',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  family_id TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  token_type TEXT NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  resource TEXT,
  family_id TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family_idx ON oauth_tokens (family_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_client_idx ON oauth_tokens (client_id, revoked, expires_at);

-- Personal writing-style learning & humanizer tables (never purged by RetentionService)
CREATE TABLE IF NOT EXISTS style_profiles (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  profile_text TEXT NOT NULL DEFAULT '',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  sample_count INTEGER NOT NULL DEFAULT 0,
  manual_override INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS style_profiles_scope_idx
  ON style_profiles (scope_type, scope_id);

CREATE TABLE IF NOT EXISTS style_examples (
  id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL,
  register TEXT NOT NULL,
  chat_type TEXT NOT NULL DEFAULT 'dm',
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  contact_id TEXT,
  chat_title TEXT NOT NULL DEFAULT '',
  context_text TEXT NOT NULL DEFAULT '',
  my_reply TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'unknown',
  origin TEXT NOT NULL DEFAULT 'db_harvest',
  sent_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS style_examples_conv_sent_idx
  ON style_examples (conversation_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS style_examples_reg_sent_idx
  ON style_examples (register, sent_at DESC);
CREATE INDEX IF NOT EXISTS style_examples_plat_sent_idx
  ON style_examples (platform, sent_at DESC);

CREATE TABLE IF NOT EXISTS style_corrections (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  register TEXT NOT NULL,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  chat_title TEXT NOT NULL DEFAULT '',
  context_summary TEXT NOT NULL DEFAULT '',
  raw_draft TEXT NOT NULL,
  humanized_draft TEXT NOT NULL,
  final_text TEXT NOT NULL,
  inferred_preference TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS style_corrections_conv_idx
  ON style_corrections (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS style_corrections_reg_idx
  ON style_corrections (register, created_at DESC);

-- FTS5 Full-Text Search virtual tables (standalone with sync triggers)
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  conversation_id UNINDEXED,
  sender_name,
  content
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  category,
  title,
  content,
  tags
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts (memory_id, category, title, content, tags)
  VALUES (new.id, new.category, new.title, new.content, new.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  DELETE FROM memories_fts WHERE memory_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF category, title, content, tags_json ON memories BEGIN
  DELETE FROM memories_fts WHERE memory_id = old.id;
  INSERT INTO memories_fts (memory_id, category, title, content, tags)
  VALUES (new.id, new.category, new.title, new.content, new.tags_json);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_id UNINDEXED,
  title,
  body,
  tags
);

CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts (note_id, title, body, tags)
  VALUES (new.id, new.title, new.body, new.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
  DELETE FROM notes_fts WHERE note_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE OF title, body, tags_json ON notes BEGIN
  DELETE FROM notes_fts WHERE note_id = old.id;
  INSERT INTO notes_fts (note_id, title, body, tags)
  VALUES (new.id, new.title, new.body, new.tags_json);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS email_cache_fts USING fts5(
  email_id UNINDEXED,
  account_id UNINDEXED,
  from_addr,
  to_addrs,
  subject,
  text_body
);

CREATE VIRTUAL TABLE IF NOT EXISTS style_examples_fts USING fts5(
  example_id UNINDEXED,
  chat_title,
  context_text,
  my_reply
);

CREATE TRIGGER IF NOT EXISTS style_examples_ai AFTER INSERT ON style_examples BEGIN
  INSERT INTO style_examples_fts (example_id, chat_title, context_text, my_reply)
  VALUES (new.id, new.chat_title, new.context_text, new.my_reply);
END;

CREATE TRIGGER IF NOT EXISTS style_examples_ad AFTER DELETE ON style_examples BEGIN
  DELETE FROM style_examples_fts WHERE example_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS style_examples_au AFTER UPDATE OF chat_title, context_text, my_reply ON style_examples BEGIN
  DELETE FROM style_examples_fts WHERE example_id = old.id;
  INSERT INTO style_examples_fts (example_id, chat_title, context_text, my_reply)
  VALUES (new.id, new.chat_title, new.context_text, new.my_reply);
END;
`;

/** Reminders (Edoardo's TODOs) columns, shared by the bootstrap and the rebuild below. */
const REMINDERS_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  recurrence TEXT NOT NULL DEFAULT 'none',
  list_slug TEXT,
  source TEXT NOT NULL DEFAULT 'me',
  source_label TEXT,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  notified_at TEXT,
  completed_at TEXT,
  task_href TEXT,
  task_etag TEXT,
  task_synced_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
`;

/**
 * Older databases had reminders.due_at NOT NULL and fewer columns: SQLite cannot drop a
 * NOT NULL, so the table is rebuilt once (same rows, new columns at their defaults).
 */
function migrateRemindersTable(sqlite: Database.Database): void {
  const cols = sqlite.prepare(`PRAGMA table_info(reminders)`).all() as Array<{ name: string; notnull: number }>;
  const dueAt = cols.find((c) => c.name === "due_at");
  const names = new Set(cols.map((c) => c.name));
  const wanted = ["list_slug", "source", "source_label", "completed_at", "task_href", "task_etag", "task_synced_hash"];
  if (dueAt && dueAt.notnull === 0 && wanted.every((c) => names.has(c))) return;

  const shared = [
    "id", "title", "notes", "due_at", "status", "recurrence", "goal_id", "project_id",
    "source_conversation_id", "notified_at", "created_at", "updated_at",
    ...wanted.filter((c) => names.has(c)),
  ].join(", ");
  sqlite.exec(`CREATE TABLE reminders_rebuild (${REMINDERS_COLUMNS_SQL})`);
  sqlite.exec(`INSERT INTO reminders_rebuild (${shared}) SELECT ${shared} FROM reminders`);
  sqlite.exec(`DROP TABLE reminders`);
  sqlite.exec(`ALTER TABLE reminders_rebuild RENAME TO reminders`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS reminders_status_due_idx ON reminders (status, due_at)`);
  // Completed TODOs keep their completion time
  sqlite.exec(`UPDATE reminders SET completed_at = updated_at WHERE status = 'done' AND completed_at IS NULL`);
}

export function bootstrapDatabase(sqlite: Database.Database): void {
  // The daemon, CLI and stdio MCP can open the same older database concurrently.
  // Read column lists only after reserving the write lock. The legacy reminders
  // rebuild needs foreign keys off before BEGIN, on this connection alone.
  sqlite.exec("PRAGMA foreign_keys = OFF");
  try {
    sqlite.transaction(() => {
      sqlite.exec(BOOTSTRAP_SQL);
      migrateRemindersTable(sqlite);
    }).immediate();
  } finally {
    sqlite.exec("PRAGMA foreign_keys = ON");
  }
  sqlite.transaction(() => {
    migrateColumns(sqlite);
    migrateSearchLookups(sqlite);
    // Automation state belongs to Toro. Liteque migrates only its own file.
    sqlite.exec(storeSql);
    migrateSupervision(sqlite);
    sqlite.exec(mailSql);
    sqlite.exec(loginSql);
    sqlite.exec(billingSql);
    sqlite.exec(approvalSql);
    sqlite.exec(reconciliationSql);
    migrateNavigation(sqlite);
    migrateLearning(sqlite);
    migrateTasks(sqlite);
    migrateSharedDedup(sqlite);
    migrateRetireBilling(sqlite);
  }).immediate();
}

const OPEN_BILL_RUNS = "('queued', 'running', 'waiting_for_login', 'waiting_for_approval')";
const RETIRED_BILL_REVISION = `(v.handler = 'bill' OR (json_valid(v.trigger_json) AND json_extract(v.trigger_json, '$.kind') = 'email'))`;

/**
 * Safe, strictly idempotent M1 retirement of dedicated utility-bill automations and `email` triggers.
 * Preserves legacy tables (`automation_invoices`, `automation_bill_approvals`, `automation_reconciliations`),
 * archived PDF files, and existing `uncertain` deliveries for owner reconciliation.
 * Every statement predicates on pre-migration state so repeated startups modify 0 rows and emit 0 duplicate events.
 */
export function migrateRetireBilling(sqlite: Database.Database): void {
  const ts = nowIso();

  // 1. Settle already-executed open bill approvals and resolve their open runs to succeeded/share_sent.
  const executed = sqlite
    .prepare(
      `SELECT b.action_id AS actionId, b.run_id AS runId
       FROM automation_bill_approvals b
       JOIN pending_actions p ON p.id = b.action_id
       WHERE b.outcome IS NULL AND p.status = 'executed'`,
    )
    .all() as Array<{ actionId: string; runId: string }>;
  for (const { actionId, runId } of executed) {
    sqlite
      .prepare(
        `UPDATE automation_bill_approvals SET outcome = 'executed', settled_at = ?
         WHERE action_id = ? AND outcome IS NULL`,
      )
      .run(ts, actionId);
    sqlite
      .prepare(
        `UPDATE automation_attempts SET finished_at = ?, outcome = 'succeeded', result = 'share_sent'
         WHERE run_id = ? AND finished_at IS NULL`,
      )
      .run(ts, runId);
    sqlite
      .prepare(
        `UPDATE automation_runs
         SET status = 'succeeded', result = 'share_sent', claim_token = NULL, lease_until = NULL, updated_at = ?
         WHERE id = ? AND status IN ${OPEN_BILL_RUNS}`,
      )
      .run(ts, runId);
    sqlite.prepare(`DELETE FROM automation_dispatches WHERE run_id = ?`).run(runId);
  }

  // 2. Flag unknown or in-flight deliveries for owner reconciliation (never drop or overwrite existing uncertain rows).
  const uncertain = sqlite
    .prepare(
      `SELECT b.action_id AS actionId, b.run_id AS runId
       FROM automation_bill_approvals b
       LEFT JOIN pending_actions p ON p.id = b.action_id
       WHERE b.outcome IS NULL AND (
         p.id IS NULL
         OR p.status = 'approved'
         OR (p.status = 'failed' AND p.result_json IS NOT NULL AND json_valid(p.result_json) AND json_extract(p.result_json, '$.uncertain') = 1)
       )`,
    )
    .all() as Array<{ actionId: string; runId: string }>;
  for (const { actionId, runId } of uncertain) {
    sqlite
      .prepare(
        `UPDATE automation_bill_approvals SET outcome = 'uncertain', settled_at = ?
         WHERE action_id = ? AND outcome IS NULL`,
      )
      .run(ts, actionId);
    sqlite
      .prepare(
        `UPDATE automation_attempts SET finished_at = ?, outcome = 'uncertain', result = 'delivery_uncertain'
         WHERE run_id = ? AND finished_at IS NULL`,
      )
      .run(ts, runId);
    sqlite
      .prepare(
        `UPDATE automation_runs
         SET status = 'uncertain', result = 'delivery_uncertain', claim_token = NULL, lease_until = NULL, updated_at = ?
         WHERE id = ? AND status IN ${OPEN_BILL_RUNS}`,
      )
      .run(ts, runId);
    sqlite.prepare(`DELETE FROM automation_dispatches WHERE run_id = ?`).run(runId);
  }

  // 3. Settle already rejected, expired, or non-uncertain failed open bill approvals and mirror to open runs.
  const settled = sqlite
    .prepare(
      `SELECT b.action_id AS actionId, b.run_id AS runId, p.status AS actionStatus, p.result_json AS resultJson
       FROM automation_bill_approvals b
       JOIN pending_actions p ON p.id = b.action_id
       WHERE b.outcome IS NULL AND p.status IN ('rejected', 'expired', 'failed')`,
    )
    .all() as Array<{
      actionId: string;
      runId: string;
      actionStatus: "rejected" | "expired" | "failed";
      resultJson: string | null;
    }>;
  for (const { actionId, runId, actionStatus, resultJson } of settled) {
    let dismissed = false;
    if (actionStatus === "rejected" && resultJson) {
      try {
        dismissed = Boolean((JSON.parse(resultJson) as { dismissed?: unknown }).dismissed);
      } catch {
        dismissed = false;
      }
    }
    if (dismissed) {
      sqlite
        .prepare(
          `UPDATE automation_bill_approvals SET outcome = 'withdrawn', settled_at = ?
           WHERE action_id = ? AND outcome IS NULL`,
        )
        .run(ts, actionId);
      continue;
    }
    const mirrored =
      actionStatus === "rejected"
        ? { outcome: "rejected", status: "rejected", result: "owner_rejected" }
        : actionStatus === "expired"
          ? { outcome: "expired", status: "expired", result: "approval_expired" }
          : { outcome: "failed", status: "failed", result: "send_not_started" };
    sqlite
      .prepare(
        `UPDATE automation_bill_approvals SET outcome = ?, settled_at = ?
         WHERE action_id = ? AND outcome IS NULL`,
      )
      .run(mirrored.outcome, ts, actionId);
    sqlite
      .prepare(
        `UPDATE automation_attempts SET finished_at = ?, outcome = ?, result = ?
         WHERE run_id = ? AND finished_at IS NULL`,
      )
      .run(ts, mirrored.status, mirrored.result, runId);
    sqlite
      .prepare(
        `UPDATE automation_runs
         SET status = ?, result = ?, claim_token = NULL, lease_until = NULL, updated_at = ?
         WHERE id = ? AND status IN ${OPEN_BILL_RUNS}`,
      )
      .run(mirrored.status, mirrored.result, ts, runId);
    sqlite.prepare(`DELETE FROM automation_dispatches WHERE run_id = ?`).run(runId);
  }

  // 4. Withdraw all remaining pending legacy bill actions (without touching generic automation_deliveries actions).
  sqlite
    .prepare(
      `UPDATE pending_actions
       SET status = 'rejected', resolved_at = ?, result_json = '{"dismissed":"bill_retired"}'
       WHERE status = 'pending'
         AND (
           id IN (SELECT action_id FROM automation_bill_approvals)
           OR (
             requested_by = 'automation'
             AND id NOT IN (SELECT action_id FROM automation_deliveries WHERE action_id IS NOT NULL)
           )
         )`,
    )
    .run(ts);
  sqlite
    .prepare(
      `UPDATE automation_bill_approvals
       SET outcome = 'withdrawn', settled_at = ?
       WHERE outcome IS NULL`,
    )
    .run(ts);

  // 5. Retire all bill handler and email-trigger definitions in automations.
  sqlite
    .prepare(
      `UPDATE automations
       SET enabled = 0, retired = 1, next_at = NULL, updated_at = ?
       WHERE retired = 0
         AND EXISTS (
           SELECT 1 FROM automation_revisions v
           WHERE v.automation_id = automations.id
             AND v.revision = automations.revision
             AND ${RETIRED_BILL_REVISION}
         )`,
    )
    .run(ts);

  // 6. Cancel remaining active/queued bill & email-trigger runs and clean auxiliary state.
  const activeRetiredRuns = sqlite
    .prepare(
      `SELECT r.id
       FROM automation_runs r
       JOIN automation_revisions v ON v.automation_id = r.automation_id AND v.revision = r.revision
       WHERE r.status IN ${OPEN_BILL_RUNS}
         AND ${RETIRED_BILL_REVISION}
         AND NOT EXISTS (
           SELECT 1 FROM automation_bill_approvals b
           WHERE b.run_id = r.id AND b.outcome = 'uncertain'
         )`,
    )
    .pluck()
    .all() as string[];

  for (const runId of activeRetiredRuns) {
    sqlite
      .prepare(
        `UPDATE automation_attempts SET finished_at = ?, outcome = 'retired', result = 'retired'
         WHERE run_id = ? AND finished_at IS NULL`,
      )
      .run(ts, runId);
    sqlite
      .prepare(
        `UPDATE automation_runs
         SET status = 'cancelled', result = 'retired', claim_token = NULL, lease_until = NULL, updated_at = ?
         WHERE id = ? AND status IN ${OPEN_BILL_RUNS}`,
      )
      .run(ts, runId);
  }

  // Delete dispatches and logins for all bill / email-trigger runs.
  sqlite
    .prepare(
      `DELETE FROM automation_dispatches
       WHERE run_id IN (
         SELECT r.id FROM automation_runs r
         JOIN automation_revisions v ON v.automation_id = r.automation_id AND v.revision = r.revision
         WHERE ${RETIRED_BILL_REVISION}
       )`,
    )
    .run();
  sqlite
    .prepare(
      `DELETE FROM automation_logins
       WHERE run_id IN (
         SELECT r.id FROM automation_runs r
         JOIN automation_revisions v ON v.automation_id = r.automation_id AND v.revision = r.revision
         WHERE ${RETIRED_BILL_REVISION}
       )`,
    )
    .run();

  // Remove staged local bill import references.
  sqlite.prepare(`DELETE FROM app_settings WHERE key LIKE 'automation-import:%'`).run();

  // Settle open non-requested staged learning downloads for retired bill/email runs.
  sqlite
    .prepare(
      `UPDATE automation_learning_downloads
       SET state = CASE state WHEN 'armed' THEN 'no_effect' ELSE 'archived' END,
           updated_at = ?
       WHERE state IN ('armed', 'staged', 'verified')
         AND run_id IN (
           SELECT r.id FROM automation_runs r
           JOIN automation_revisions v ON v.automation_id = r.automation_id AND v.revision = r.revision
           WHERE ${RETIRED_BILL_REVISION}
         )`,
    )
    .run(ts);

  // Clear pending teach/learn flags on legacy download_bill workflows.
  sqlite
    .prepare(
      `UPDATE automation_workflows
       SET pending = NULL, pending_automation = NULL, pending_selection = NULL, updated_at = ?
       WHERE task = 'download_bill'
         AND (pending IS NOT NULL OR pending_automation IS NOT NULL OR pending_selection IS NOT NULL)`,
    )
    .run(ts);
}

function migrateColumns(sqlite: Database.Database): void {
  sqlite.function("category_key", { deterministic: true }, categoryKey);

  // Upgrade local aliases once, including completed items, with no change to dates or status.
  if (!sqlite.prepare("SELECT 1 FROM pragma_table_info('reminders') WHERE name = 'categories_json'").get()) {
    sqlite.transaction(() => {
      sqlite.exec("ALTER TABLE reminders ADD COLUMN categories_json TEXT NOT NULL DEFAULT '[]'");
      const rows = sqlite.prepare("SELECT id, list_slug AS slug, project_id AS projectId FROM reminders").all() as
        { id: string; slug: string | null; projectId: string | null }[];
      const update = sqlite.prepare("UPDATE reminders SET categories_json = ?, list_slug = ?, project_id = ?, task_etag = NULL, task_synced_hash = NULL WHERE id = ?");
      for (const row of rows) {
        const c = selectCategories(sqlite, "task", row);
        update.run(JSON.stringify(c.categories), c.slug, c.projectId, row.id);
      }
      const notes = sqlite.prepare("SELECT id, notebook_slug AS slug, project_id AS projectId, tags_json FROM notes").all() as
        { id: string; slug: string | null; projectId: string | null; tags_json: string }[];
      const updateNote = sqlite.prepare("UPDATE notes SET tags_json = ?, notebook_slug = ?, project_id = ? WHERE id = ?");
      for (const row of notes) {
        const c = selectCategories(sqlite, "note", { ...row, categories: JSON.parse(row.tags_json) });
        updateNote.run(JSON.stringify(c.categories), c.slug, c.projectId, row.id);
      }
    })();
  }

  // Additive column migrations for existing local databases
  const reminderCols = new Set(
    (sqlite.prepare("PRAGMA table_info(reminders)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!reminderCols.has("source_message_id")) {
    sqlite.exec("ALTER TABLE reminders ADD COLUMN source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL");
  }
  if (!reminderCols.has("contact_id")) {
    sqlite.exec("ALTER TABLE reminders ADD COLUMN contact_id TEXT");
  }
  // Only a shortened month needs a separate day. Keep it out of the public ReminderRow.
  if (!reminderCols.has("monthly_anchor_day")) {
    sqlite.exec("ALTER TABLE reminders ADD COLUMN monthly_anchor_day INTEGER");
  }
  sqlite.exec(`
    -- CalDAV echoes due times at whole-second precision, even on title-only edits.
    CREATE TRIGGER IF NOT EXISTS reset_reminder_monthly_anchor AFTER UPDATE OF due_at, recurrence ON reminders
    WHEN OLD.monthly_anchor_day IS NOT NULL
      AND (unixepoch(NEW.due_at) IS NOT unixepoch(OLD.due_at) OR NEW.recurrence IS NOT OLD.recurrence)
    BEGIN
      UPDATE reminders SET monthly_anchor_day = NULL WHERE id = NEW.id;
    END;
  `);

  const emailCols = sqlite.prepare(`PRAGMA table_info(email_accounts)`).all() as Array<{
    name: string;
  }>;
  const colNames = new Set(emailCols.map((c) => c.name));
  if (!colNames.has("smtp_username")) {
    sqlite.exec(`ALTER TABLE email_accounts ADD COLUMN smtp_username TEXT`);
  }
  if (!colNames.has("smtp_password")) {
    sqlite.exec(`ALTER TABLE email_accounts ADD COLUMN smtp_password TEXT`);
  }

  // Where a reply goes and which thread it belongs to
  const mailCols = new Set(
    (sqlite.prepare(`PRAGMA table_info(email_cache)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  for (const name of ["reply_to", "thread_refs"]) {
    if (!mailCols.has(name)) sqlite.exec(`ALTER TABLE email_cache ADD COLUMN ${name} TEXT`);
  }

  // Rolling chat context: up to which message the summary is written, and when
  const convCols = new Set(
    (sqlite.prepare(`PRAGMA table_info(conversations)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!convCols.has("summary_until")) {
    sqlite.exec(`ALTER TABLE conversations ADD COLUMN summary_until TEXT`);
  }
  if (!convCols.has("summary_updated_at")) {
    sqlite.exec(`ALTER TABLE conversations ADD COLUMN summary_updated_at TEXT`);
  }

  // Codex sessions started from a chat request remember it (to suggest the reply when done)
  const sessionCols = new Set(
    (sqlite.prepare(`PRAGMA table_info(codex_sessions)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!sessionCols.has("origin_json")) {
    sqlite.exec(`ALTER TABLE codex_sessions ADD COLUMN origin_json TEXT`);
  }
  if (!sessionCols.has("backend")) {
    sqlite.exec(`ALTER TABLE codex_sessions ADD COLUMN backend TEXT NOT NULL DEFAULT 'exec'`);
  }

  // Interactive Alerts board columns on attention_items
  const attentionCols = new Set(
    (sqlite.prepare(`PRAGMA table_info(attention_items)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!attentionCols.has("priority")) {
    sqlite.exec(`ALTER TABLE attention_items ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal'`);
  }
  if (!attentionCols.has("snoozed_until")) {
    sqlite.exec(`ALTER TABLE attention_items ADD COLUMN snoozed_until TEXT`);
  }
  if (!attentionCols.has("notified_at")) {
    sqlite.exec(`ALTER TABLE attention_items ADD COLUMN notified_at TEXT`);
  }
  if (!attentionCols.has("ping_message_id")) {
    sqlite.exec(`ALTER TABLE attention_items ADD COLUMN ping_message_id INTEGER`);
  }
  if (!attentionCols.has("followup_started_at")) {
    sqlite.exec(`ALTER TABLE attention_items ADD COLUMN followup_started_at TEXT`);
  }

  // Existing queued messages start unclaimed, with their original window intact.
  const triageCols = new Set(sqlite.prepare("SELECT name FROM pragma_table_info('triage_queue')").pluck().all());
  if (!triageCols.has("lease_id")) sqlite.exec("ALTER TABLE triage_queue ADD COLUMN lease_id TEXT");
  if (!triageCols.has("lease_until")) sqlite.exec("ALTER TABLE triage_queue ADD COLUMN lease_until INTEGER");
  if (!triageCols.has("attempts")) sqlite.exec("ALTER TABLE triage_queue ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
  if (!triageCols.has("retry_at")) sqlite.exec("ALTER TABLE triage_queue ADD COLUMN retry_at INTEGER");
  if (!triageCols.has("batch_id")) sqlite.exec("ALTER TABLE triage_queue ADD COLUMN batch_id TEXT");
}
