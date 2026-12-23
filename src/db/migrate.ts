import type Database from "better-sqlite3";
import { categoryKey, selectCategories } from "../services/categories.js";
import { migrateLearning } from "../automations/learning/schema.js";
import { migrateTasks } from "../automations/tasks/schema.js";
import { migrateSupervision } from "../automations/supervision/schema.js";
import { migrateNavigation } from "../automations/navigation/budget.js";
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
CREATE INDEX IF NOT EXISTS messages_conv_sent_idx ON messages (conversation_id, sent_at);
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

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (message_id, conversation_id, sender_name, content)
  VALUES (new.id, new.conversation_id, COALESCE(new.sender_name, ''), new.content);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE message_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content, sender_name ON messages BEGIN
  DELETE FROM messages_fts WHERE message_id = old.id;
  INSERT INTO messages_fts (message_id, conversation_id, sender_name, content)
  VALUES (new.id, new.conversation_id, COALESCE(new.sender_name, ''), new.content);
END;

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

CREATE TRIGGER IF NOT EXISTS email_cache_ai AFTER INSERT ON email_cache BEGIN
  INSERT INTO email_cache_fts (email_id, account_id, from_addr, to_addrs, subject, text_body)
  VALUES (new.id, new.account_id, new.from_addr, new.to_addrs, new.subject, new.text_body);
END;

CREATE TRIGGER IF NOT EXISTS email_cache_ad AFTER DELETE ON email_cache BEGIN
  DELETE FROM email_cache_fts WHERE email_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS email_cache_au AFTER UPDATE OF from_addr, to_addrs, subject, text_body ON email_cache BEGIN
  DELETE FROM email_cache_fts WHERE email_id = old.id;
  INSERT INTO email_cache_fts (email_id, account_id, from_addr, to_addrs, subject, text_body)
  VALUES (new.id, new.account_id, new.from_addr, new.to_addrs, new.subject, new.text_body);
END;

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
  }).immediate();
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
}
