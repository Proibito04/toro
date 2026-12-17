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
- you still have not answered one of those after 1 hour and again after 6 hours (`ATTENTION_FOLLOWUP_MINUTES=60,360`). Any message you send in that chat cancels the reminders; so does the **Stop reminders** button.

Messages of one chat are collected for `ATTENTION_BURST_MS` (5 minutes by default) and sent as one notification. Windows and reminders are stored in `attention_items`, so restarts lose nothing. Every timer is logged in the console with a `[timer]` prefix (started, closed, cancelled, fired).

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
- **Fixed `⏰ Reminders` subtopic:** automatically opened and receives all due reminder alerts, proposed reminders from chat context updates, and unanswered-message follow-ups/alerts.
- **Fixed `⚙️ Jobs` subtopic:** live pinned dashboard showing active jobs, pending approvals (with inline Approve/Reject buttons), waiting triage windows, and recently finished jobs, auto-updated in-place.
- **Always-open project subtopics (`📂 <project>`):** automatically opened for every project with a linked/followed chat (and whenever you say *"apri il progetto X"*, run `/project <name>`, link a chat, or run Codex on a project). Write directly inside a project's subtopic to talk about that project without running `/project` or `/exit` — its history, git snapshot, docs, memories, attachments, triage notifications, and Codex workers are scoped to that topic.
- `/clear` clears Toro's conversation context only for the current topic (without deleting Telegram messages); `/clear all` clears context across General, Reminders, and all project topics.
- Use `/topics` to list/sync subtopics (with direct links) or manually close an old project subtopic.
- If Threaded Mode is disabled on the bot, Toro falls back cleanly to single-chat `/project <name>` / `/exit` mode:
  - Folders under `TORO_PROJECTS_DIRS` (default `~/projects`) are found by name and registered on the fly; `/project <name> <path>` registers any other folder.
  - Each project has its own chat history. Every turn gets the project's git state, file layout, README/AGENTS.md excerpts, project memories, linked chats and Codex workers, and the brain runs read-only inside the project folder so it can read the code before answering.
  - Codex workers are pinned to that project (other projects and their sessions are refused) and their progress is shown live in the chat. `/codex <prompt>` also targets the active project.
  - Photos and files you send are saved to `data/attachments/<project>/`. With a caption they go straight to the brain; without one they wait for your next message. Workers receive images via `codex exec --image` and other files by path.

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
- `npm run cli -- <command>` — Admin CLI (`telegram login`, `telegram chats`, `project add`, `link`, `email add`, `mcp-cmd`)
- `npm test` — Run Vitest test suite
- `npm run typecheck` — TypeScript typecheck
