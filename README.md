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
A reminder is a TODO: a title, an optional due time (Toro pings you on Telegram when it is due), a list, and where it came from. The same `ReminderService` is behind the Telegram buttons, the REST API and the tools, so every path behaves the same and every change shows everywhere at once.

- **Where TODOs come from:** you write them in **⏰ Reminders** or add them on your phone (added right away); you ask Toro in any chat (*"ricordami di pagare l'F24 lunedì"*); Toro proposes one (`propose_reminder`), or finds one reading your WhatsApp/Telegram chats. Those last two wait for your ✅ in a proposal card (source and quote shown, date and title editable) and in the board's *💡 To approve* section.
- **Writing in ⏰ Reminders = a new TODO, no AI:** `chiamare Rossi domani 15`, `latte #spesa`, `palestra ogni lunedì 19`, `ricordami di pagare la bolletta il 20/12`, `buttare la pasta tra 10 minuti`. `#tag` picks (or creates) a list; several lines add several TODOs. A line ending with `?` goes to Toro instead.
- **The pinned board** groups open TODOs (⚠️ Overdue, 📅 Today, 🌅 Tomorrow, 🗓 Next 7 days, 🔭 Later, 📝 No date) and redraws itself on every change, from Telegram, the phone, MCP or the API. Tap a number to open a TODO in place: ✅ Done, ⏰ +1h, 🌅 Tomorrow, 📅 date presets or ⌨️ type a date, 📋 move to a list, 🔁 repeat, ✏️ rename, 📝 notes, 🗑 delete (↩ undo). Filter by list, ✔️ see what you completed, ➕ add. `⏰ Reminders` / `/reminders` re-posts it at the bottom.
- **Lists = your phone's task lists:** the default list *Toro*, one list per project (`project-<slug>`, shown as `📂 <slug>`; TODOs made in a project topic go there and the `✅ TODO` button shows them), and any list you create on the phone or with `#tag`.
- **REST API** (`Authorization: Bearer $TORO_API_KEY`): `GET /api/reminders?status=open|done|cancelled|all&list=&projectSlug=&dueBefore=&q=`, `GET /api/reminders/:id`, `POST /api/reminders {title, dueAt?, notes?, recurrence?, list?, projectSlug?}`, `PATCH /api/reminders/:id`, `POST /api/reminders/:id/complete`, `/reopen`, `/snooze {minutes|until}`, `DELETE /api/reminders/:id` (undo with `/reopen`), `GET /api/reminder-lists`.
- **Tools** (bot and MCP): `list_reminders`, `list_reminder_lists`, `create_reminder`, `propose_reminder`, `update_reminder`, `complete_reminder`, `reopen_reminder`, `snooze_reminder`, `delete_reminder`.

### Calendar, tasks & contacts (Radicale, CalDAV/CardDAV)
Toro reads and writes your calendars, task lists and address books on a self-hosted [Radicale](https://radicale.org) server (`~/radicale`, also at `https://calendar.example.com` over Tailscale), the same data your phone shows.

```bash
# .env: CALDAV_URL=http://127.0.0.1:5232, CALDAV_USERNAME=demo, CALDAV_PASSWORD=<your Radicale password>
npm run cli -- caldav status                      # calendars, task lists, address books (creates "Toro" and "Contatti")
npm run cli -- contacts import ~/contacts.vcf     # Google Contacts export (vCard); re-importing overwrites, never duplicates
npm run cli -- contacts search rossi
npm run cli -- tasks sync                         # reminders <-> the phone's task lists, right now
```

- **Tools** (bot and MCP): `list_calendars`, `list_calendar_events`, `create_calendar_event`, `update_calendar_event`, `delete_calendar_event` (needs your approval), `search_contacts`, `get_contact`, `create_contact`, `update_contact`. They appear only once `CALDAV_*` is set.
- **Every task list on the phone = reminders**, synced both ways (`[tasks]` in the log). A change made in Toro is pushed right away; a change made on the phone arrives within ~2 s, because Toro watches Radicale's storage folder (`CALDAV_WATCH_DIR`, e.g. `~/radicale/data/collections/collection-root`). Without it, or as a safety net, a cheap check runs every `CALDAV_SYNC_INTERVAL_MS` (15 s; it skips the work when nothing changed). Completing, moving, renaming or deleting a task on the phone updates the reminder; a task you add (with or without a due time) becomes a reminder in its list. `CALDAV_REMINDER_LIST` (`toro`) is the default list. A repeating reminder is one repeating task: completing it moves it to the next occurrence. If both sides changed, the newer edit wins.
- **Phone:** iPhone → Settings → Calendar/Contacts → Accounts → Add CalDAV and CardDAV account, server `calendar.example.com`, user `demo`. Android → DAVx⁵ (base URL `https://calendar.example.com/`) + Tasks.org or jtx Board for tasks. The `*.example.com` certificates come from Caddy's local CA, which the phone must trust.
- **Tests against a real server:** start a throwaway Radicale with `[auth] type = none` on port 5299 and run `TORO_TEST_CALDAV_URL=http://127.0.0.1:5299 npm test`.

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
- `npm run cli -- <command>` — Admin CLI (`telegram login`, `telegram chats`, `project add`, `link`, `email add`, `caldav status`, `contacts import`, `tasks sync`, `mcp-cmd`)
- `npm test` — Run Vitest test suite
- `npm run typecheck` — TypeScript typecheck
