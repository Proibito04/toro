import { blob, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const conversations = sqliteTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    source: text("source").notNull(), // telegram_user | telegram_bot | api | mcp | codex
    externalId: text("external_id").notNull(),
    chatType: text("chat_type").notNull().default("dm"), // dm | group | supergroup | channel | bot | codex
    title: text("title").notNull().default(""),
    username: text("username"),
    triageEnabled: integer("triage_enabled", { mode: "boolean" }).notNull().default(false),
    lastSyncedMsgId: text("last_synced_msg_id"),
    /** Rolling context of the chat, written by chat-context.service.ts */
    summary: text("summary"),
    /** sentAt of the newest message the summary covers */
    summaryUntil: text("summary_until"),
    summaryUpdatedAt: text("summary_updated_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [uniqueIndex("conversations_source_ext_idx").on(table.source, table.externalId)]
);

export const messages = sqliteTable("messages", {
  id: text("id").primaryKey(),
  conversationId: text("conversation_id")
    .notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  externalMsgId: text("external_msg_id"),
  role: text("role").notNull(), // user | assistant | member | system | tool
  senderId: text("sender_id"),
  senderName: text("sender_name"),
  content: text("content").notNull(),
  metadataJson: text("metadata_json"),
  sentAt: text("sent_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const senderContacts = sqliteTable(
  "sender_contacts",
  {
    source: text("source").notNull(),
    senderId: text("sender_id").notNull(),
    phoneKey: text("phone_key"),
    mode: text("mode", { enum: ["auto", "manual", "off"] }).notNull().default("auto"),
    contactId: text("contact_id"),
  },
  (table) => [primaryKey({ columns: [table.source, table.senderId] })]
);

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  rootPath: text("root_path").notNull(),
  description: text("description").notNull().default(""),
  defaultSandbox: text("default_sandbox").notNull().default("danger-full-access"), // read-only | workspace-write | danger-full-access
  defaultWorktree: integer("default_worktree", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const projectLinks = sqliteTable("project_links", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  conversationId: text("conversation_id").references(() => conversations.id, {
    onDelete: "cascade",
  }),
  emailFilter: text("email_filter"),
  autoTriage: integer("auto_triage", { mode: "boolean" }).notNull().default(true),
  triageInstructions: text("triage_instructions"),
  createdAt: text("created_at").notNull(),
});

export const triageQueue = sqliteTable(
  "triage_queue",
  {
    linkId: text("link_id")
      .notNull()
      .references(() => projectLinks.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    enqueuedAt: text("enqueued_at").notNull(),
    batchId: text("batch_id"),
    leaseId: text("lease_id"),
    leaseUntil: integer("lease_until"),
    attempts: integer("attempts").notNull().default(0),
    retryAt: integer("retry_at"),
  },
  (table) => [primaryKey({ columns: [table.linkId, table.messageId] })]
);

export const triageRuns = sqliteTable("triage_runs", {
  id: text("id").primaryKey(),
  linkId: text("link_id")
    .notNull()
    .references(() => projectLinks.id, { onDelete: "cascade" }),
  messageCount: integer("message_count").notNull(),
  verdict: text("verdict").notNull(), // ignore | silent | notify_only | propose_actions | error
  summary: text("summary").notNull().default(""),
  reason: text("reason").notNull().default(""),
  groupId: text("group_id"),
  windowStartedAt: text("window_started_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const attentionItems = sqliteTable("attention_items", {
  id: text("id").primaryKey(),
  conversationId: text("conversation_id")
    .notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
  status: text("status").notNull(), // pending | open | answered | ignored | dismissed | done
  reason: text("reason").notNull(), // vip | mention | question | monitored | context
  /** urgent = instant ping (VIP / @mention), normal = silent board + calm digest */
  priority: text("priority").notNull().default("normal"),
  summary: text("summary").notNull().default(""),
  /** sentAt of the oldest message still waiting for Edoardo */
  firstMessageAt: text("first_message_at").notNull(),
  /** Original start of a running reminder schedule when a late triage tag extends the wait. */
  followupStartedAt: text("followup_started_at"),
  /** pending: when the collection window closes; open: when the next urgent follow-up is due */
  dueAt: text("due_at"),
  /** Hidden from the main waiting list until this ISO timestamp */
  snoozedUntil: text("snoozed_until"),
  /** When the item was first surfaced on the board / alerted */
  notifiedAt: text("notified_at"),
  /** Telegram message_id of an active instant ping card (auto-deleted once resolved) */
  pingMessageId: integer("ping_message_id"),
  followupsSent: integer("followups_sent").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Chats muted from Alerts only: messages and running context are still tracked. */
export const alertMutes = sqliteTable(
  "alert_mutes",
  {
    id: text("id").primaryKey(),
    source: text("source").notNull(), // telegram_user | whatsapp
    externalId: text("external_id").notNull(),
    title: text("title").notNull().default(""),
    chatType: text("chat_type").notNull().default(""),
    mutedUntil: text("muted_until"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [uniqueIndex("alert_mutes_ext_idx").on(table.source, table.externalId)]
);

export const chatExclusions = sqliteTable(
  "chat_exclusions",
  {
    id: text("id").primaryKey(),
    source: text("source").notNull(), // telegram_user | whatsapp
    externalId: text("external_id").notNull(),
    title: text("title").notNull().default(""),
    chatType: text("chat_type").notNull().default(""),
    createdAt: text("created_at").notNull(),
  },
  (table) => [uniqueIndex("chat_exclusions_ext_idx").on(table.source, table.externalId)]
);

export const linkRequests = sqliteTable("link_requests", {
  id: text("id").primaryKey(),
  sourceConversationId: text("source_conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  chatQuery: text("chat_query").notNull().default(""),
  projectQuery: text("project_query").notNull().default(""),
  platform: text("platform").notNull().default("any"), // any | telegram | whatsapp
  chatCandidatesJson: text("chat_candidates_json").notNull().default("[]"),
  projectCandidatesJson: text("project_candidates_json").notNull().default("[]"),
  chosenConversationId: text("chosen_conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  chosenProjectJson: text("chosen_project_json"),
  autoTriage: integer("auto_triage", { mode: "boolean" }).notNull().default(true),
  notes: text("notes"),
  status: text("status").notNull().default("open"), // open | completed | cancelled | superseded
  resultLinkId: text("result_link_id"),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const memories = sqliteTable("memories", {
  id: text("id").primaryKey(),
  category: text("category").notNull().default("context"), // fact | preference | context | decision | person | project
  title: text("title").notNull(),
  content: text("content").notNull(),
  tagsJson: text("tags_json").notNull().default("[]"),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  sourceConversationId: text("source_conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const goals = sqliteTable("goals", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  status: text("status").notNull().default("active"), // active | paused | completed | archived
  priority: text("priority").notNull().default("medium"), // low | medium | high
  targetDate: text("target_date"),
  progressNotes: text("progress_notes").notNull().default(""),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Edoardo's TODOs ("reminders"): optional due time (pings on Telegram when due), synced with his phone. */
export const reminders = sqliteTable("reminders", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  notes: text("notes").notNull().default(""),
  /** null = a TODO without a date (never pings) */
  dueAt: text("due_at"),
  status: text("status").notNull().default("pending"), // pending | notified | done | cancelled
  recurrence: text("recurrence").notNull().default("none"), // none | daily | weekly | monthly
  categories: text("categories_json", { mode: "json" }).$type<string[]>().notNull().default([]),
  /** Primary category for legacy clients. Never a CalDAV destination. */
  listSlug: text("list_slug"),
  /** Who created it: me | app | toro | whatsapp | telegram | email | api | mcp */
  source: text("source").notNull().default("me"),
  /** Human label of the source, e.g. "WhatsApp · Mario Rossi" */
  sourceLabel: text("source_label"),
  /** The approved attribution survives message retention. The original text stays in messages. */
  contactId: text("contact_id"),
  sourceMessageId: text("source_message_id").references(() => messages.id, { onDelete: "set null" }),
  goalId: text("goal_id").references(() => goals.id, { onDelete: "set null" }),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  sourceConversationId: text("source_conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  notifiedAt: text("notified_at"),
  completedAt: text("completed_at"),
  /** CalDAV task mirroring this reminder: server path, ETag, hash of the synced fields */
  taskHref: text("task_href"),
  taskEtag: text("task_etag"),
  taskSyncedHash: text("task_synced_hash"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Edoardo's notes, synced as VJOURNAL entries on his calendar. */
export const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  /** May be empty: a note can be only a body (phone notes often are) */
  title: text("title").notNull().default(""),
  body: text("body").notNull().default(""),
  tagsJson: text("tags_json").notNull().default("[]"),
  /** Optional legacy category alias. Never a CalDAV destination. */
  notebookSlug: text("notebook_slug"),
  /** Journal date (YYYY-MM-DD or ISO date-time, the VJOURNAL DTSTART); null = a plain note */
  noteDate: text("note_date"),
  status: text("status").notNull().default("active"), // active | deleted
  /** Who wrote it: me | app | toro | telegram | whatsapp | email | api | mcp */
  source: text("source").notNull().default("me"),
  /** Human label of the source, e.g. "Phone · Toro Notes" */
  sourceLabel: text("source_label"),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  sourceConversationId: text("source_conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  deletedAt: text("deleted_at"),
  /** CalDAV journal mirroring this note: server path, ETag, UID (to follow a move on the phone), hash of the synced fields */
  davHref: text("dav_href"),
  davEtag: text("dav_etag"),
  davUid: text("dav_uid"),
  davSyncedHash: text("dav_synced_hash"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const emailAccounts = sqliteTable("email_accounts", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  emailAddress: text("email_address").notNull(),
  displayName: text("display_name").notNull().default(""),
  imapHost: text("imap_host").notNull(),
  imapPort: integer("imap_port").notNull().default(993),
  imapSecure: integer("imap_secure", { mode: "boolean" }).notNull().default(true),
  smtpHost: text("smtp_host").notNull(),
  smtpPort: integer("smtp_port").notNull().default(465),
  smtpSecure: integer("smtp_secure", { mode: "boolean" }).notNull().default(true),
  username: text("username").notNull(),
  password: text("password").notNull(),
  smtpUsername: text("smtp_username"),
  smtpPassword: text("smtp_password"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  lastSyncAt: text("last_sync_at"),
  createdAt: text("created_at").notNull(),
});

export const emailCache = sqliteTable(
  "email_cache",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => emailAccounts.id, { onDelete: "cascade" }),
    mailbox: text("mailbox").notNull().default("INBOX"),
    uid: integer("uid").notNull(),
    messageId: text("message_id"),
    fromAddr: text("from_addr").notNull().default(""),
    toAddrs: text("to_addrs").notNull().default(""),
    subject: text("subject").notNull().default(""),
    snippet: text("snippet").notNull().default(""),
    textBody: text("text_body").notNull().default(""),
    sentAt: text("sent_at").notNull(),
    isRead: integer("is_read", { mode: "boolean" }).notNull().default(false),
    isFlagged: integer("is_flagged", { mode: "boolean" }).notNull().default(false),
    fetchedAt: text("fetched_at").notNull(),
    /** Reply-To address, when the sender asked for replies elsewhere */
    replyTo: text("reply_to"),
    /** Message-IDs of the thread so far, oldest first, space separated (for a reply's References) */
    threadRefs: text("thread_refs"),
  },
  (table) => [uniqueIndex("email_cache_acct_box_uid_idx").on(table.accountId, table.mailbox, table.uid)]
);

/** What the email listener decided about each new email (services/email-listener.service.ts). */
export const emailIntake = sqliteTable("email_intake", {
  emailId: text("email_id").primaryKey().references(() => emailCache.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull(),
  direction: text("direction", { enum: ["in", "out"] }).notNull(),
  status: text("status", { enum: ["new", "done", "failed"] }).notNull().default("new"),
  /** newsletter | automatic | unverified | spam | context | important | drafted | ... */
  outcome: text("outcome").notNull().default(""),
  headersJson: text("headers_json").notNull().default("{}"),
  receivedAt: text("received_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextTryAt: text("next_try_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** One tap on "Ask ChatGPT": what the conversation there may read and which draft it may write. */
export const chatgptRequests = sqliteTable("chatgpt_requests", {
  id: text("id").primaryKey(),
  /** The message to answer (messages.id), or... */
  messageId: text("message_id"),
  /** ...the cached email to answer, when Toro keeps no context for its sender */
  emailId: text("email_id"),
  actionId: text("action_id"),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  submittedAt: text("submitted_at"),
});

export const codexSessions = sqliteTable("codex_sessions", {
  id: text("id").primaryKey(),
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  cwd: text("cwd").notNull(),
  codexThreadId: text("codex_thread_id"),
  backend: text("backend", { enum: ["exec", "app-server", "external"] }).notNull().default("exec"),
  title: text("title").notNull().default(""),
  status: text("status").notNull().default("idle"), // running | idle | completed | failed
  sandboxMode: text("sandbox_mode").notNull().default("danger-full-access"),
  useWorktree: integer("use_worktree", { mode: "boolean" }).notNull().default(false),
  worktreePath: text("worktree_path"),
  lastPrompt: text("last_prompt").notNull().default(""),
  lastResponse: text("last_response").notNull().default(""),
  conversationId: text("conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  /** JSON CodexOrigin: the chat message that asked for this work (codex-handoff.ts) */
  originJson: text("origin_json"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const codexRuns = sqliteTable("codex_runs", {
  id: text("id").primaryKey(),
  sessionId: text("session_id")
    .notNull()
    .references(() => codexSessions.id, { onDelete: "cascade" }),
  prompt: text("prompt").notNull(),
  responseText: text("response_text").notNull().default(""),
  eventsSummaryJson: text("events_summary_json"),
  gitDiffStat: text("git_diff_stat"),
  exitCode: integer("exit_code"),
  durationMs: integer("duration_ms"),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at"),
});

export const pendingActions = sqliteTable("pending_actions", {
  id: text("id").primaryKey(),
  groupId: text("group_id"),
  actionType: text("action_type").notNull(), // save_memory | create_reminder | create_goal | start_codex_session | continue_codex_session | send_email
  projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  sourceConversationId: text("source_conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  payloadJson: text("payload_json").notNull(),
  previewText: text("preview_text").notNull(),
  status: text("status").notNull().default("pending"), // pending | approved | rejected | expired | executed | failed
  requestedBy: text("requested_by").notNull().default("brain"), // triage | brain | api | mcp
  expiresAt: text("expires_at").notNull(),
  resolvedAt: text("resolved_at"),
  resultJson: text("result_json"),
  createdAt: text("created_at").notNull(),
});

export const pendingEmailAttachments = sqliteTable(
  "pending_email_attachments",
  {
    actionId: text("action_id").notNull().references(() => pendingActions.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    content: blob("content", { mode: "buffer" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.actionId, table.position] })]
);

export const telegramTopics = sqliteTable(
  "telegram_topics",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id").notNull(),
    /** Stable key per chat: "reminders" or "project:<slug>" */
    topicKey: text("topic_key").notNull(),
    kind: text("kind").notNull(), // reminders | project
    projectSlug: text("project_slug"),
    threadId: integer("thread_id").notNull(),
    name: text("name").notNull(),
    pinnedMessageId: integer("pinned_message_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("telegram_topics_chat_key_idx").on(table.chatId, table.topicKey),
    uniqueIndex("telegram_topics_chat_thread_idx").on(table.chatId, table.threadId),
  ]
);

export const oauthClients = sqliteTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientSecretHash: text("client_secret_hash"),
  clientName: text("client_name").notNull().default(""),
  redirectUrisJson: text("redirect_uris_json").notNull(),
  grantTypesJson: text("grant_types_json").notNull(),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull(),
  scope: text("scope").notNull().default("mcp"),
  createdAt: integer("created_at").notNull(),
});

export const oauthAuthCodes = sqliteTable("oauth_auth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.clientId, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  codeChallengeMethod: text("code_challenge_method").notNull(),
  scope: text("scope").notNull(),
  resource: text("resource"),
  familyId: text("family_id").notNull(),
  used: integer("used").notNull().default(0),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const oauthTokens = sqliteTable("oauth_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  tokenType: text("token_type").notNull(), // access | refresh
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.clientId, { onDelete: "cascade" }),
  scope: text("scope").notNull(),
  resource: text("resource"),
  familyId: text("family_id").notNull(),
  revoked: integer("revoked").notNull().default(0),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** Distilled personal writing-style profiles (global, per register, per conversation/contact). Survives retention. */
export const styleProfiles = sqliteTable(
  "style_profiles",
  {
    id: text("id").primaryKey(),
    scopeType: text("scope_type").notNull(), // global | register | conversation | contact
    scopeId: text("scope_id").notNull(), // default | casual_dm | work_group | conv_... | contact_...
    profileText: text("profile_text").notNull().default(""),
    metricsJson: text("metrics_json").notNull().default("{}"),
    sampleCount: integer("sample_count").notNull().default(0),
    manualOverride: integer("manual_override", { mode: "boolean" }).notNull().default(false),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [uniqueIndex("style_profiles_scope_idx").on(table.scopeType, table.scopeId)]
);

/** Durable archive of Edoardo's authentic writing samples (immune to 90-day message retention). */
export const styleExamples = sqliteTable("style_examples", {
  id: text("id").primaryKey(),
  contentHash: text("content_hash").notNull().unique(),
  platform: text("platform").notNull(), // whatsapp | telegram | email
  register: text("register").notNull(), // casual_dm | casual_group | work_dm | work_group | email_informal | email_formal
  chatType: text("chat_type").notNull().default("dm"), // dm | group | email
  conversationId: text("conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  contactId: text("contact_id"),
  chatTitle: text("chat_title").notNull().default(""),
  contextText: text("context_text").notNull().default(""),
  myReply: text("my_reply").notNull(),
  language: text("language").notNull().default("unknown"), // it | en | mixed | unknown
  origin: text("origin").notNull().default("db_harvest"), // db_harvest | whatsapp_export | telegram_export | imap_sent | email_export
  sentAt: text("sent_at").notNull(),
  createdAt: text("created_at").notNull(),
});

/** PRELUDE/CIPHER edit-feedback log: captures how Edoardo edited AI/humanized drafts before sending. */
export const styleCorrections = sqliteTable("style_corrections", {
  id: text("id").primaryKey(),
  platform: text("platform").notNull(), // telegram | whatsapp | email
  register: text("register").notNull(),
  conversationId: text("conversation_id").references(() => conversations.id, {
    onDelete: "set null",
  }),
  chatTitle: text("chat_title").notNull().default(""),
  contextSummary: text("context_summary").notNull().default(""),
  rawDraft: text("raw_draft").notNull(),
  humanizedDraft: text("humanized_draft").notNull(),
  finalText: text("final_text").notNull(),
  inferredPreference: text("inferred_preference"),
  createdAt: text("created_at").notNull(),
});

export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type ProjectLinkRow = typeof projectLinks.$inferSelect;
export type LinkRequestRow = typeof linkRequests.$inferSelect;
export type MemoryRow = typeof memories.$inferSelect;
export type GoalRow = typeof goals.$inferSelect;
export type ReminderRow = typeof reminders.$inferSelect;
export type NoteRow = typeof notes.$inferSelect;
export type EmailAccountRow = typeof emailAccounts.$inferSelect;
export type EmailIntakeRow = typeof emailIntake.$inferSelect;
export type ChatgptRequestRow = typeof chatgptRequests.$inferSelect;
export type EmailCacheRow = typeof emailCache.$inferSelect;
export type CodexSessionRow = typeof codexSessions.$inferSelect;
export type CodexRunRow = typeof codexRuns.$inferSelect;
export type PendingActionRow = typeof pendingActions.$inferSelect;
export type TriageRunRow = typeof triageRuns.$inferSelect;
export type AttentionItemRow = typeof attentionItems.$inferSelect;
export type AlertMuteRow = typeof alertMutes.$inferSelect;
export type ChatExclusionRow = typeof chatExclusions.$inferSelect;
export type TelegramTopicRow = typeof telegramTopics.$inferSelect;
export type StyleProfileRow = typeof styleProfiles.$inferSelect;
export type StyleExampleRow = typeof styleExamples.$inferSelect;
export type StyleCorrectionRow = typeof styleCorrections.$inferSelect;

export const t3Threads = sqliteTable("t3_threads", {
  threadId: text("thread_id").primaryKey(),
  origin: text("origin").notNull(),
  lastReportedRunId: text("last_reported_run_id"),
});
export * from "./automation-store.js";
export * from "./automation-billing.js";
export * from "./automation-approvals.js";
export * from "./automation-mail.js";
export * from "./automation-login.js";
export * from "./automation-reconciliation.js";
