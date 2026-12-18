# Toro

Local-first personal life API, Second-Brain MCP server, Telegram personal account (MTProto) listener with Smart Triage, multi-account IMAP/SMTP email manager, and Codex CLI project/computer orchestrator.

## Quick Start

Your `.env` is already configured with `TELEGRAM_BOT_TOKEN`, `TELEGRAM_API_ID`, and `TELEGRAM_API_HASH`.

### 1. Log in to your personal Telegram & WhatsApp accounts (one-time)
Telegram authenticates as **you** (no bot is ever added to your groups) and saves the session string in `data/toro.db`:

```bash
npm run cli -- telegram login
```

WhatsApp links as a personal Linked Device via terminal QR code (auth saved in `data/whatsapp-auth/`):

```bash
npm run cli -- whatsapp login
```

### 2. Start Toro
```bash
npm run dev
# Local API: http://127.0.0.1:3456
# Streamable HTTP MCP: http://127.0.0.1:3456/mcp
```

Then open your private 1-on-1 chat with your Telegram bot and send `/start` so Toro saves your chat ID for proactive notifications.

### 3. Register projects, link Telegram groups, and add email accounts

```bash
# Register a coding project (defaults to danger-full-access so Codex can run commands freely)
npm run cli -- project add toro /home/you/projects/toro --desc "Personal assistant API & MCP"

# List your personal Telegram chats/groups and find the chat ID
npm run cli -- telegram chats

# Link a Telegram group to a project: it is monitored with Smart Triage
npm run cli -- link -1001234567890 toro --instructions "Flag bugs, feature requests, and deadlines"
```

#### Use the same project chats in Toro and Codex Remote Control

Use the same OS user and Codex home for Toro and the connected Codex host. With the local Codex daemon running, open a registered project in Toro with `/project <name>`.

- **Start in Toro.** Send `/codex <prompt>` in the project topic. In Codex Remote, select the same host and folder and look for **Toro ·** in recent chats. You can follow the work while it runs and continue the thread in Codex.
- **Start in Codex.** In Toro, use `/sessions` and tap a chat. **Refresh** reads the latest three turns, **Continue** sends the next instruction to an idle thread, and **Stop** interrupts the displayed turn. You can also use `/reply <session_id> <prompt>`. Handle Codex approval requests in Codex.
- **Recover older Toro workers.** Run `npm run cli -- codex share` once, optionally followed by a Toro session ID. This creates interactive forks for saved, inactive `exec` workers and reconnects their existing Toro IDs. It keeps the original threads and never replays their prompts.

Toro discovers chats for the current Codex account by matching registered project folders exactly. It caches the session link and title, reads recent turns on demand, and keeps a local run log for work requested through Toro. The Telegram bot accepts commands from the configured or remembered owner. The same shared sessions are available through the existing Codex API and MCP tools. Internal assistant calls, triage and monitored chat histories stay out of Codex's chat list.

Toro uses the local Unix socket at `$CODEX_HOME/app-server-control/app-server-control.sock` (default home `~/.codex`). Set `CODEX_APP_SERVER_SOCKET` to a custom socket path or `off` to disable the connection. When the daemon is unavailable, new jobs fall back to `codex exec` and can be linked later with `codex share`. Shared sessions require the daemon to continue. Jobs that request a managed worktree use the CLI and appear in Codex after completion when the daemon is available.

#### Chat monitoring (continuous Smart Triage)
New messages of a monitored chat are saved in `messages` and stack up for 5 minutes (`TRIAGE_WINDOW_MS`, a fixed window from the first message, persisted in `triage_queue` so restarts lose nothing). The window is then evaluated against the project context (root path, description, chat triage instructions, recent Codex sessions, project memories/goals/reminders). Each chat↔project link has its own window and its own context: chats are never mixed. When someone tags you in a monitored chat, its check is brought forward to `ATTENTION_BURST_MS` (5 minutes by default). You are notified only when a message needs your answer; proposed memories, reminders or Codex tasks are attached to that notification. Every check is logged in `triage_runs` (verdict `silent` = useful, but nothing for you to answer).

#### Requests in project chats → Codex
In a chat linked to a project, when someone asks you to do something or asks a technical question, the notification carries a ready Codex prompt:
- **Start Codex** runs it in the background; **Edit prompt** sends you the prompt to copy, change and send back (Codex starts with your version).
- As soon as it starts, Toro suggests a quick reply for the chat ("ci guardo adesso…") with **Send / Edit / Skip**.
- When Codex is done you get its result and a **suggested answer** written from it, sent as a reply to the original message (Telegram) or in the WhatsApp chat, again with **Send / Edit / Skip**. Nothing is sent without your tap.
- Follow the work from the phone: **Progress** and `/jobs` (live phase, cancel), `/sessions` and `/session [id]` (the conversation with Codex: prompts and answers, **Continue** with a new instruction, **Stop**). On the PC the session view gives `cd <project> && codex resume <thread>` to open the same conversation in Codex.

#### Important-only notifications
Besides monitored chats, every live Telegram/WhatsApp message goes through `attention.service.ts`. You get a ping only when:
- a WhatsApp contact in `ATTENTION_VIP_WHATSAPP` writes to you (e.g. `Sam,Alex Taylor`; names or numbers);
- someone tags you or replies to you in a group and the AI confirms it needs an answer;
- a private message asks you something, asks whether you can do something, or proposes to meet (a quick keyword/`?` check, then the AI);
- you still have not answered one of those after 1 hour and again after 6 hours (`ATTENTION_FOLLOWUP_MINUTES=60,360`). Any message you send in that chat cancels the follow-ups; so does the **🔕 Stop alerts** button. All of these arrive in the **🔔 Alerts** topic.

Messages of one chat are collected for `ATTENTION_BURST_MS` (5 minutes by default) and sent as one notification. Windows and reminders are stored in `attention_items`, so restarts lose nothing. Every timer is logged in the console with a `[timer]` prefix (started, closed, cancelled, fired).

#### Recognizing people in WhatsApp and Telegram

With CardDAV configured, Toro checks your address books at startup and every minute. A unique full phone number identifies the sender. WhatsApp can supply the number directly or through its local mapping for a private ID. Telegram must expose the number to your account. Include the country code on the card for automatic matching. Shared numbers, partial matches and display names never create an automatic link.

Alerts, follow-ups and summaries use the saved name and organization. In a group, Toro identifies each participant separately. A reminder can show **WhatsApp · Giulia Rossi (Studio) · Team**. Tap **💬 Message preview** on a proposal or task to see the original request while it is still stored. Older direct-chat tasks can show a saved name even when Toro has no reference to a specific message.

In **💬 Generale**, try asking Toro in your own words.

- “Associa chi ha scritto ‘mandami il preventivo’ nel gruppo Telegram Team al contatto Giulia Rossi.”
- “Cosa mi ha scritto Giulia Rossi su WhatsApp e Telegram? Che promemoria ho per lei?”
- “Scollega il mittente di quel messaggio” disables matching for that sender. “Ripristina il riconoscimento automatico” enables phone matching again.

Manual choices apply to that sender ID in all chats on the same platform. The original sender name stays intact. The chat tools return a compact `contact` with the CardDAV ID, name and optional organization. Toro stores phone lookup hashes and manual choices locally. The source link and message preview stay out of CalDAV. Once a message is removed, an approved reminder keeps its saved attribution but loses the preview.

The bot and MCP expose `get_contact_messages(contact_id)` and `set_sender_contact(message_id, mode, contact_id?)`. Use the internal message ID and a contact ID from `search_contacts`. Modes are `manual`, `off` and `auto`. Pass `source_message_id` to `create_reminder` or `propose_reminder`, and `contact_id` to `list_reminders`. The REST equivalents are `sourceMessageId` on `POST /api/reminders` and `contactId` on `GET /api/reminders`.

#### Every chat is tracked, except your blacklist
- **Blacklist (from Telegram):** `/ignore <name>` stops tracking a person or group on Telegram or WhatsApp; `/ignore` alone lists your 10 busiest chats as buttons; every alert has an **Ignore this chat** button; `/ignored` lists them with a button to track one again. Or just say *"non tracciare più il gruppo GAMES CLUB"*. A blacklisted chat is not stored, summarized or notified, and its stored messages and context are deleted.
- **Chat context:** every other chat gets a short running context (`conversations.summary`), updated once it has been quiet for `CONTEXT_IDLE_MS` (20 min) or has 20+ new messages, at most once per `CONTEXT_MIN_INTERVAL_MS` (1 h) per chat. Up to 8 chats share one AI call. The brain uses it for *"cosa mi sono perso?"* (`list_chat_contexts`) and *"cosa si dice in Viaggio?"* (`get_chat_context`).
- **One rule for what matters:** the same update raises alerts and proposes reminders (approve with a button) following your importance rule. `/rules` shows it, `/rules <text>` replaces it, `/rules reset` restores the default; or say *"aggiungi alla regola: avvisami per gli esami"*. Every AI check (fast alerts, Smart Triage, context updates) reads it.
- **90-day retention:** at start and every 6 hours, messages older than `RETENTION_DAYS` (90) are deleted, with chats left empty (unless linked to a project) and their context. Memories, reminders, goals, links and the blacklist are kept. Logged with a `[retention]` prefix.

Just tell the bot, e.g. *"monitora il gruppo Dev Team per il progetto toro, segnala bug e date di rilascio"*, *"quali chat stai monitorando?"*, *"smetti di monitorare Dev Team"* or *"controlla subito Dev Team"*. The tools behind this are `set_chat_monitoring`, `list_monitored_chats` and `run_chat_triage_now`, also available over MCP.

```bash

# Add an IMAP/SMTP email account (e.g. Gmail App Password or custom provider)
npm run cli -- email add \
  --slug personal \
  --email me@example.com \
  --imap-host imap.gmail.com \
  --smtp-host smtp.gmail.com \
  --pass "your-app-password"

npm run cli -- email test personal
```

**Linking chats to projects in plain language:** tell the bot e.g. *"collega il gruppo Dev Team al progetto toro"*. Toro searches **both** Telegram and WhatsApp chats, plus your registered projects and the folders in `~/projects` (`TORO_PROJECTS_DIRS`). When it is not sure (the same name on both apps, `shopdemo` vs `shopdemoV2`, …) it shows a numbered list with buttons: tap one or reply "la 2". Links are saved in SQLite (`project_links`) and are always in the AI's context, so "novità su toro?" means reading the linked chats. Shortcuts: `/link Dev Team | toro`, `/links`, `/unlink <link_id>`.

### Subtopics & Project mode in the Telegram bot
Toro uses Telegram's private-chat subtopics (**Threaded Mode** — auto-configured on start via `setMySettings` with `has_topics_enabled: true`, `has_topic_sidebar: true`, and `allows_users_to_create_topics: false`, or configure in `@BotFather` → Bot Settings → Threaded Mode):
- **Fixed `💬 Generale` subtopic:** isolated main chat with Toro (never shows project or reminder messages).
- **Fixed `⏰ Reminders` subtopic:** your TODOs (see *Reminders (TODOs)* below): a pinned live board, due pings, and TODO proposals to approve.
- **Fixed `🔔 Alerts` subtopic:** messages you should not miss (VIPs, tags, questions, chat-context alerts) and the unanswered-message follow-ups.
- **Fixed `⚙️ Jobs` subtopic:** live pinned dashboard showing active jobs, pending approvals (with inline Approve/Reject buttons), waiting triage windows, and recently finished jobs, auto-updated in-place.
- **Always-open project subtopics (`📂 <project>`):** automatically opened for every project with a linked/followed chat (and whenever you say *"apri il progetto X"*, run `/project <name>`, link a chat, or run Codex on a project). Write directly inside a project's subtopic to talk about that project without running `/project` or `/exit` — its history, git snapshot, docs, memories, attachments, triage notifications, and Codex workers are scoped to that topic.
- `/clear` clears Toro's conversation context only for the current topic (without deleting Telegram messages); `/clear all` clears context across General, Reminders, and all project topics.
- Use `/topics` to list/sync subtopics (with direct links) or manually close an old project subtopic.
- If Threaded Mode is disabled on the bot, Toro falls back cleanly to single-chat `/project <name>` / `/exit` mode:
  - Folders under `TORO_PROJECTS_DIRS` (default `~/projects`) are found by name and registered on the fly; `/project <name> <path>` registers any other folder.
  - Each project has its own chat history. Every turn gets the project's git state, file layout, README/AGENTS.md excerpts, project memories, linked chats and Codex workers, and the brain runs read-only inside the project folder so it can read the code before answering.
  - Codex workers are pinned to that project (other projects and their sessions are refused) and their progress is shown live in the chat. `/codex <prompt>` also targets the active project.
  - Photos and files you send are saved to `data/attachments/<project>/`. With a caption they go straight to the brain. Without one they wait for your next message. Workers receive images as visual inputs and other files by path.

### Reminders (TODOs)

A reminder is a task with a title, optional due time, categories and a source. The Telegram bot, REST API, MCP tools and phone sync use the same `ReminderService`. Dated tasks trigger Telegram notifications.

- **Quick entry.** Write `Comprare il dominio domani #produce #urgente` in **⏰ Reminders**. Toro saves the title, sets the due date and adds both categories. Repeating a hashtag with different capitalization has no effect. Use one line per task. A line ending with `?` goes to the assistant.
- **Categories.** Open a task and tap **🏷 Categorie** to toggle individual labels, add new ones or clear them. In the pinned board, the category buttons filter open tasks. A task appears once on the board and counts towards each of its categories. **Senza categoria** selects untagged tasks. The **Tutte** button clears the filter.
- **Projects.** Tasks created in a project topic automatically carry that project's category alongside other tags. The **✅ TODO** button opens the project's tasks. An unambiguous project slug in phone categories links the task to the project. Removing the category removes the link.
- **Board.** Use `/reminders` to show tasks by due date. Tap a number to complete, snooze, reschedule, rename, annotate, repeat or delete a task. Open **✔️ Done** to reopen one. Proposals from Toro and monitored conversations need approval before they become tasks.
- **REST API** uses `Authorization: Bearer $TORO_API_KEY`. Use `GET /api/reminders?status=open&category=Produce`, `GET /api/reminder-categories`, `GET /api/reminders/:id`, `POST /api/reminders` and `PATCH /api/reminders/:id`. Send `categories` as a string array. An empty array clears labels. Other fields include `title`, `dueAt`, `notes`, `recurrence` and `projectSlug`. Actions include `POST /api/reminders/:id/complete`, `/reopen`, `/snooze` and `DELETE /api/reminders/:id`.
- **Bot and MCP tools** include `list_reminders`, `list_reminder_lists`, `create_reminder`, `propose_reminder`, `update_reminder`, `complete_reminder`, `reopen_reminder`, `snooze_reminder` and `delete_reminder`. Legacy `list` inputs and `/api/reminder-lists` refer to categories.

### Notes

Notes hold your own writing. Use `create_note` for personal notes and `save_memory` for facts Toro should recall. A note needs a title or a body. Its optional journal date distinguishes a dated journal entry from an undated note.

- **Categories.** Note `tags` map to iCalendar `CATEGORIES`. Project topics add the project category automatically. Legacy `notebook` inputs select a category. On Android use jtx Board with DAVx⁵.
- **REST API** supports `GET /api/notes?status=active&tag=Casa`, full-text search with `q`, filters for `projectSlug` and `dated`, `GET /api/notes/:id`, `POST /api/notes`, `PATCH /api/notes/:id`, `POST /api/notes/:id/append`, `DELETE /api/notes/:id`, `POST /api/notes/:id/restore` and `GET /api/notebooks`. Note fields include `title`, `body`, `tags`, `date` and `projectSlug`.
- **Bot and MCP tools** include `list_notes`, `get_note`, `list_notebooks`, `create_note`, `update_note`, `append_to_note`, `delete_note` and `restore_note`. Recent notes are available at `toro://notes/recent`.

### Calendar, tasks and contacts on Radicale

Set `CALDAV_URL`, `CALDAV_USERNAME` and `CALDAV_PASSWORD` in `.env`. Set `CALDAV_CALENDAR` to the stable slug or exact name of one existing calendar supporting events (`VEVENT`), tasks (`VTODO`) and notes (`VJOURNAL`). Without a selector Toro requires exactly one compatible calendar. The old explicit `CALDAV_EVENT_CALENDAR` selector is still accepted as a fallback. Toro never creates calendars or writes project-specific collections. Contacts remain in the CardDAV address book.

Changes sync both ways. Toro pushes local changes, watches `CALDAV_WATCH_DIR` for Radicale writes and checks every `CALDAV_SYNC_INTERVAL_MS` (default 15 seconds). Phone changes reach Toro after the phone syncs with Radicale. The newest edit wins a conflict. Completing a recurring task advances it to its next occurrence. Deleting a note removes it from the phone and restoring it puts it back.

```bash
npm run cli -- caldav status
npm run cli -- tasks sync
npm run cli -- notes sync
npm run cli -- contacts import ~/contacts.vcf
npm run cli -- contacts search rossi
```

**Phone setup.** The local server in `~/radicale` is available at `https://calendar.example.com/` over Tailscale. Trust the local Caddy CA on the phone. On Android add the account in DAVx⁵ and enable the shared calendar for your calendar and task apps. On iPhone add CalDAV and CardDAV accounts in Settings. Apple's built-in apps do not show CalDAV journal notes.

**Calendar and contact tools.** Once CalDAV is configured, the bot and MCP expose `list_calendars`, `list_calendar_events`, `create_calendar_event`, `update_calendar_event`, `delete_calendar_event` (requires approval), `search_contacts`, `get_contact`, `create_contact` and `update_contact`.

**Migrating existing collections.** Stop the old daemon before applying the migration. Pass the slugs of the dedicated task and note collections explicitly. The first command inventories the calendars without making changes. The second saves a private database and calendar backup next to the database, copies the resources and updates local links after verification.

```bash
npm run calendar:migrate -- --from toro,notes,produce
npm run calendar:migrate -- --from toro,notes,produce --apply
```

By default the originals remain on Radicale. If you also want to remove the source collections, add `--cleanup` to `--apply`. The migration reuses identical copies, refuses conflicting UIDs or paths, checks ETags, and removes only verified originals and empty source collections. It preserves existing categories and adds the old custom collection or project name as a category. The old defaults `toro` and `notes` contribute no extra label. Restart the daemon and refresh the phone's calendar selection. The sync stops if existing links point outside the selected calendar.

**Integration tests.** Use a throwaway Radicale with `[auth] type = none` bound to loopback. Run `TORO_TEST_CALDAV_URL=http://127.0.0.1:5299 npm test`. Only the test fixtures provision calendars.

### Garmin Connect (MCP tools)

Set `GARMIN_PERSONAL_API_KEY` in `.env` with a key from [Garmin Connect → Personal API token](https://connect.garmin.com/app/settings/personalApiToken) and restart Toro. Toro uses Garmin's official read-only Personal API. It turns the key into 24-hour bearer tokens automatically, renews them before they expire or when Garmin rejects one, and shares them between the daemon and `npm run mcp` through `data/garmin-token.json` (mode 0600). When a key expires, the tools say so and link to the page where you create a new one. Without a key, no `garmin_` tool is registered.

The 27 `garmin_` tools are available over MCP (stdio and `/mcp`) and `POST /api/tools/<name>`. They are hidden from the Telegram brain for now.

- **Health and wellness**: `garmin_get_day`, `garmin_get_daily_summary`, `garmin_get_recovery`, `garmin_get_sleep`, `garmin_get_hrv`, `garmin_get_heart_rate` (intraday), `garmin_get_body_battery`, `garmin_get_spo2`, `garmin_get_body_composition`, `garmin_get_nutrition`, `garmin_get_fitness_metrics` (VO2 max, Fitness Age), `garmin_get_wellness_activities`, `garmin_get_menstrual_cycle`
- **Activities and training**: `garmin_list_activities` (filters and pagination), `garmin_get_activity` (laps, splits, HR zones, planned workout and recording device from the FIT file), `garmin_get_activity_track` (GPS polyline or points), `garmin_get_activity_series`, `garmin_get_training_summary` (weekly/monthly volume and acute/chronic load), `garmin_get_personal_records`, `garmin_export_activity_file` (saves the original file to `data/garmin-exports/`)
- **History and trends**: `garmin_get_metric_series` (44 daily metrics by day/week/month/year with trends), `garmin_compare_periods`
- **Account**: `garmin_status`, `garmin_get_profile` (settings and HR zones), `garmin_list_devices` (devices such as the Forerunner 255 and CIRQA band, inferred from recorded data, plus last sync), `garmin_list_activity_types`, and `garmin_api_get` for raw access to any documented Personal API path

Dates accept `YYYY-MM-DD`, `today`/`yesterday` (or `oggi`/`ieri`), relative forms like `-7d` or `2 weeks ago`, and presets like `this_week` or `last_month`. Days are calendar days in your Garmin profile's time zone. Sleep and HRV are filed under the morning you woke up. Long ranges are split into the windows Garmin accepts. Each answer starts with `meta`, which gives the time zone, the range, when the data was fetched and any notes. Units are part of each key name (`_km`, `_bpm`, `_min`). An absent key means Garmin recorded nothing, while `0` is a real zero.

Responses are cached in memory only, for 3 minutes for today's data and up to 6 hours for older days; pass `refresh: true` to bypass the cache. Requests are limited to `GARMIN_MAX_CONCURRENCY` in parallel, retried on 429/5xx and they respect `Retry-After`. A Garmin failure only affects the `garmin_` tool that was called. The Personal API has no write endpoints and offers no device list, battery level, training status or readiness. `garmin_status` lists every gap.

### 4. Aggregate external MCP servers (MCP Hub)
Add any external Stdio or HTTP MCP servers to `mcp-servers.json` (see `mcp-servers.example.json`) or via CLI:

```bash
# Example: add a Stdio MCP server (with optional allow/approval tool filters)
npm run cli -- mcp add myserver --cmd npx --args "-y some-mcp-server" --approve "delete_item"

# Example: add a remote Streamable HTTP MCP server
npm run cli -- mcp add remote --url https://example.com/mcp

# List configured servers
npm run cli -- mcp list
```

Every connected external MCP server is automatically merged into **both** your Telegram AI and Toro's single unified MCP endpoint (`/mcp` and `dist/mcp-stdio.js`).

### 5. Connect Personal ChatGPT & Codex CLI to Toro's Unified MCP Hub
```bash
# A) Connect Codex CLI locally
npm run build
codex mcp add toro -- node /home/you/projects/toro/dist/mcp-stdio.js

# B) Connect your Personal ChatGPT (Web/Mobile) over HTTPS via OAuth 2.1
# Start Tailscale Funnel (or Cloudflare Tunnel):
tailscale funnel --bg 3456
#
# Then in ChatGPT MCP Connector (Apps & Connectors / Developer Mode):
#   - MCP Server URL: https://toro.example.com/mcp
#   - Authentication: OAuth (auto-discovers /.well-known/oauth-protected-resource,
#     registers via DCR, opens Toro consent page where you enter TORO_OAUTH_PASSWORD
#     or TORO_API_KEY, and issues PKCE S256 OAuth 2.1 tokens!)
#   - Manage / revoke clients: `npm run cli -- oauth clients` / `oauth revoke <id>`
#
#   - Classic Custom GPT Actions (OpenAPI 3.1): https://toro.example.com/openapi.json
```

## Scripts
- `npm run dev` — Run Toro daemon with watch reload
- `npm run build` — Compile TypeScript to `dist/`
- `npm start` — Run compiled daemon (`node dist/index.js`)
- `npm run mcp` — Run stdio MCP server directly (`tsx src/mcp-stdio.ts`)
- `npm run cli -- <command>` — Admin CLI (`telegram login`, `telegram chats`, `project add`, `link`, `email add`, `caldav status`, `contacts import`, `tasks sync`, `notes sync`, `mcp-cmd`)
- `npm test` — Run Vitest test suite
- `npm run typecheck` — TypeScript typecheck
