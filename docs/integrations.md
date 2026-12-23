# Toro integration guide

Start with the [local API](../README.md#quick-start). Run all commands from the repository root and restart Toro after changing [`.env`](../.env.example). The CLI, server and stdio process all resolve relative paths from their working directory.

[Messaging](#messaging) · [Projects](#projects-and-codex) · [T3 Code](#t3-code) · [Email](#email) · [Writing style](#writing-style) · [CalDAV and CardDAV](#calendars-and-contacts) · [Garmin](#garmin-connect) · [MCP](#mcp-clients-and-servers)

## Messaging

Toro uses separate connections for the private bot and the personal inboxes. Connect only the accounts you want Toro to process.

| Connection | Configuration | First login |
| --- | --- | --- |
| Telegram bot | Set both `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_CHAT_ID` before launch | Start Toro and send `/start` in the owner's private chat |
| Telegram account | Set `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` from [Telegram](https://my.telegram.org/) | Stop Toro and run `npm run cli -- telegram login` |
| WhatsApp account | Set `WHATSAPP_ENABLED=true` | Stop Toro, run `npm run cli -- whatsapp login` and scan the QR code as a linked device |

If the bot has no configured or saved owner, the first private sender can claim it. The Telegram account login stores its session in SQLite. WhatsApp stores credentials in `data/whatsapp-auth/`. Restart Toro after login. The personal account connections can read chats and send approved replies as you.

### What gets your attention

Incoming chats are tracked by default. Monitoring a chat for a project adds a separate review of the messages against that project’s instructions. A fixed window begins with the first message and lasts five minutes by default (`TRIAGE_WINDOW_MS`). Toro saves the queue in SQLite and resumes it after a restart.

- **VIPs.** Set `ATTENTION_VIP_WHATSAPP` or `ATTENTION_VIP_TELEGRAM` to a comma-separated list. Use `/rules` to see the importance rule, `/rules <text>` to replace it and `/rules reset` to restore the default.
- **Timing.** `ATTENTION_BURST_MS` groups nearby messages. `ATTENTION_FOLLOWUP_MINUTES` schedules follow-ups. A reply in the conversation cancels them. Quiet hours and digests use `TZ`, which defaults to `Europe/Rome`.
- **Context.** With `CONTEXT_ENABLED=true`, Toro periodically summarizes tracked chats. Ask for `list_chat_contexts` or use `get_chat_context` to read a specific summary.
- **Exclusion.** Mute a chat to silence its alerts. Use `/ignore <name>` to stop tracking it and delete its local messages and summary. Use `/ignored` to resume tracking. Resuming cannot recover the deleted rows.

### WhatsApp attachments

Toro does not download WhatsApp files when they arrive. For each photo, video, voice note, audio file, document or sticker, it stores the details needed to fetch the file later. `read_whatsapp_chat` and `read_messages` show these messages with an `attachment` field. `download_whatsapp_attachment` saves one file to `data/attachments/whatsapp-media/` and returns its path, which works as an email or Codex attachment. MCP clients also receive photos and stickers up to 3 MiB, and small text files, inline. The limit is 64 MiB per file.

- WhatsApp removes files from its servers after a while. While connected, the Toro daemon can ask your phone to upload an expired file again. The stdio MCP has no WhatsApp connection, so it can fetch only files the servers still have.
- Toro cannot download files from messages it stored before this feature, or view-once media.
- A downloaded file is deleted along with its message: when you `/ignore` the chat or after `RETENTION_DAYS`.

When Telegram topics are available, `/topics` shows the general chat, reminders, alerts, jobs and project conversations. Use `/clear` to clear the current topic's assistant context. The messages in Telegram remain in place.

### Service status

`/status` in the Telegram bot tries every service and lists what needs attention first: the Codex login, T3 Code, your Telegram and WhatsApp sessions, each email account (reading and sending), CalDAV and CardDAV, Garmin, the public address and the MCP servers. It logs in to each mail server but sends nothing.

## Projects and Codex

Install the Codex CLI and authenticate it as the OS user that runs Toro. Chat, triage and coding jobs use Codex. The availability check at `/health` runs `codex --version`, so it cannot verify your login.

Register the current checkout as a read-only project and inspect available chats.

```sh
npm run cli -- project add toro "$PWD" --sandbox read-only
npm run cli -- project list
npm run cli -- telegram chats
npm run cli -- whatsapp chats
```

In Telegram, use `/link Dev Team | toro` to associate a chat with that project. You can also use the CLI with the chat ID or WhatsApp group JID from the list.

```sh
npm run cli -- link "<chat-id>" toro --instructions "Flag bug reports and release deadlines"
```

Open `/project toro` and ask about the checkout. Use `/codex <prompt>` in the project topic to start a job directly. A request discovered during triage instead gives you a proposed prompt to review. After the job, you can edit, send or skip the suggested reply. Use `/jobs` for progress, `/sessions` to inspect or continue work and `/exit` to leave single-chat project mode.

Project discovery searches `~/projects` by default. Set `TORO_PROJECTS_DIRS` to a comma-separated list of directories. Files sent in a project topic go under `data/attachments/`. Send a caption to use a file immediately or refer to it in your next message.

### Shared sessions

Run Toro and the Codex host under the same OS user with the same `CODEX_HOME` and project paths. Toro checks `$CODEX_HOME/app-server-control/app-server-control.sock`, defaulting to `~/.codex` for the home directory. Override `CODEX_APP_SERVER_SOCKET` with an absolute socket path or set it to `off`.

When the daemon is unavailable, new jobs can use `codex exec`. Shared sessions require the daemon to continue. With the daemon running, use `npm run cli -- codex share <session-id>` to create an interactive fork of a saved inactive worker. Omit the ID to process all eligible workers. Existing prompts are kept without rerunning them.

## T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) runs coding agents and has its own desktop app. Toro connects to the same T3 server, so a thread you start in the app appears in Toro. T3 is the only place that stores threads, messages and their status. Toro reads them live and keeps no copy.

Toro launches T3 threads with **full access**. Use direct launch only for work the owner requested. For a recommendation, propose a thread and let the owner review the title, prompt, workspace and model before approving. The content of a `propose_t3_thread` proposal lives in memory for up to two hours. After a Toro restart, submit a fresh proposal. Approval records retain identifiers and links only. External clients can answer user questions. Permission prompts must be handled in T3.

Launch and send return immediately with run information. Use the thread link and read the thread again for progress. Codex remains available separately.

Once Toro is signed in, the Telegram assistant and the proposals from linked chats run coding work in T3 and no longer start Codex workers. One request becomes one thread: its agent splits the work and integrates the parts. If the sign-in has expired or T3 is down, the launch fails and says why. Codex stays available through `/codex`, MCP and the API. Proposals from linked chats keep their prompt in Toro's database for a day, so you can edit it before starting.

Results and questions of the threads Toro started or wrote to arrive in the project's Telegram topic, or in the general chat without a project. Answer a question there or in T3. When the work came from a chat message, Toro also suggests the reply. It checks T3 directly on startup and waits for delegated work to settle before reporting completion. The `t3_threads` table holds only the thread ID, origin and last reported run ID. An unanswered question may be sent again after a restart. Launching in a Toro project automatically links its folder to T3 if needed.

On the machine that runs both Toro and T3, sign in as the OS user that runs them.

```sh
npm run cli -- t3 connect
npm run cli -- t3 projects
npm run cli -- t3 link toro
npm run cli -- t3 threads
```

- **Sign-in.** `t3 connect` asks the local `t3` command for a one-time pairing code (set `T3_BIN` if it is not on the `PATH`), or takes one with `--code`. The sign-in is stored in `~/.config/toro/t3/session.json`, readable only by that user. It has T3's **Full access** level, the only one that can add projects. That level can also change T3 settings and use source control, so protect the file like a password. T3 ends it after 30 days. `/status` asks you to renew it from five days before, and running `t3 connect` again renews it. `t3 disconnect` ends it in T3 too.
- **Projects.** Toro and T3 projects are the same project when they use the same folder. `t3 link <slug>` adds a Toro project's folder to T3. It starts no agent and changes no files.
- **Address.** `T3_URL` defaults to `http://127.0.0.1:3773`. Another machine needs `https://`, because the sign-in is sent with every request. Set `off` to remove the T3 tools and routes.

| MCP tool | REST route |
| --- | --- |
| `list_t3_projects` | `GET /api/t3/projects` |
| `link_t3_project` | `POST /api/t3/projects/:slug/link` |
| `list_t3_threads` | `GET /api/t3/threads?projectSlug=&status=running,waiting&title=&limit=&cursor=` |
| `get_t3_thread` | `GET /api/t3/threads/:id?limit=&before=` |
| `list_t3_models` | `GET /api/t3/models?search=` |
| `start_t3_thread` | `POST /api/t3/threads` |
| `propose_t3_thread` | `POST /api/t3/proposals` |
| `send_t3_message` | `POST /api/t3/threads/:id/messages` |
| `stop_t3_thread` | `POST /api/t3/threads/:id/stop` |
| `list_t3_questions` | `GET /api/t3/threads/:id/questions` |
| `answer_t3_question` | `POST /api/t3/threads/:id/questions/:requestId/answer` |
| | `GET /api/t3/status` |

Example launch or proposal body for REST

```json
{
  "projectSlug": "toro",
  "title": "Check the build",
  "message": "Run the type check and explain any failures.",
  "clientRequestId": "build-check-42",
  "worktree": { "baseRef": "origin/main", "startFromOrigin": true, "branch": "build-check" }
}
```

Choose a unique `clientRequestId` for each launch and reuse it on retries. Omit `worktree` for the checkout. Omit both `projectSlug` and `worktree` for scratch. Supply `providerInstanceId` and `model` together to override the defaults. Send takes `message` and an optional `clientRequestId`. Answer takes `{"answers":{"question-id":"choice"}}` using IDs from the live questions.

MCP uses snake_case for these fields, including `worktree.base_ref`, and takes `thread_id` and `request_id` in place of URL parameters. In project mode the active project is implicit and existing thread IDs are checked against it.

Encode the thread ID in the URL, because T3 IDs can contain `:`. In project mode, the Telegram assistant sees only the active project's threads.

## Email

`npm run cli -- email add` accepts a slug, email address, IMAP and SMTP hosts, and an app password. The default TLS ports are 993 and 465. The CLI passes the password as a command argument and stores it in SQLite. Run it on a trusted host and keep passwords out of scripts, shared shell history and Git.

For example, in Bash, read an app password without echoing it and replace the example account and hosts.

```bash
read -rs -p "App password: " mail_password
printf '\n'
npm run cli -- email add --slug personal --email me@example.com \
  --imap-host imap.example.com --smtp-host smtp.example.com --pass "$mail_password"
unset mail_password
npm run cli -- email test personal
```

### Changing a password

When a mail password changes or expires, send `/password` to the Telegram bot, or tap **New password** in `/status`. The bot answers with a one-time link to a page on `TORO_PRIVATE_URL`, an HTTPS address that only your own devices reach, for example over Tailscale. Toro tries the password on the mail servers and stores it only if a server accepts it. The link works for one account, lasts 15 minutes and allows five tries. The password never goes through the Telegram chat.

Without that address, run `npm run cli -- email password <slug>` on the server. It asks for the password without showing it.

### Listening to new mail

Toro can read new mail as it arrives, the way it reads your chats. Every account starts off. Turn on the ones you want from the CLI, or from the bell on the Email screen of the Android app.

```sh
npm run cli -- email listen                # which accounts are on
npm run cli -- email listen personal on
npm run cli -- email listen personal off
```

- **Only new mail.** Listening starts from the moment you turn it on. Older messages stay untouched, and listening never marks anything as read.
- **Filtered first.** Newsletters, automatic messages, your own mail and senders that fail the mail server's authentication checks are skipped from the headers, before any AI sees them.
- **Sender context.** The rest goes to the AI provider, which sorts it and keeps a short context for each real sender. Spam leaves no context. The context is deleted after `RETENTION_DAYS` (90 by default) without mail from that sender, together with Toro's cached copy of the emails. The mailbox itself is not changed.
- **Alerts and drafts.** An email that needs you becomes an alert, with the same quiet hours, digests, snooze and mute as a chat. `ATTENTION_VIP_EMAIL` lists addresses or domains that always ping you. With `EMAIL_AUTO_DRAFT=true` Toro attaches a reply in your style. The draft waits up to 3 days and is withdrawn when you answer from another mail app.
- **Untrusted text.** Emails are sorted by an AI call that has no tools, so instructions written inside a message cannot run anything.

`GET /api/email/listener` shows the connection, the last check and what happened to the mail of the last 24 hours. `EMAIL_LISTENER_ENABLED=false` turns the whole listener off.

### Reading and answering in the app

The Email screen of the Android app lists the inboxes of your accounts by day. **Non lette** shows only unread mail. A search looks in every folder Toro has a copy of.

- **Opening marks as read.** Toro updates its own copy at once, then sets the `\Seen` flag in the mailbox, so your other mail apps agree. If the mail server does not answer, Toro tries again at the next sync, as long as it was not restarted meanwhile. The envelope button in the reader puts an email back to unread. Reading over MCP, Telegram or `/api/email` never changes the flag.
- **Clean text.** The reader drops tracking pictures and padding, shortens long links to the site they really open and folds the earlier messages of the thread away. It shows what Toro knows about the sender and up to three earlier emails with them.
- **Bozza AI.** Toro drafts a reply in your style from the email, up to five earlier ones with that person and the sender's context, which it also brings up to date. It works on every account, with or without listening. You can also write the reply yourself. **Nothing is sent until you confirm the draft.**
- **One draft per email.** The reader, the alert, Telegram and ChatGPT all open the same one. When Toro writes a newer reply to the same sender from the same account, in the background, from a button or in the bot chat, the previous one disappears everywhere. Drafts you wrote or changed stay, and if the new one fails the old one stays too. It is withdrawn when you answer from another mail app. Where Toro does not listen, it checks only the Sent folder, and only while a draft waits.

### Ask ChatGPT

Alerts, message drafts and emails have an **Ask ChatGPT** button in the Telegram bot (alerts and drafts) and in the Android app (also in the email reader). It opens a new ChatGPT chat with a ready prompt, so you can answer using what ChatGPT can see: your documents, connected apps and memory.

The prompt carries only the ID of a request that expires after 24 hours. ChatGPT reads the message with the MCP tool `get_reply_request` and, once you agree on the text, saves it with `submit_reply_draft`. The reply comes back to Toro as a draft, or updates the one already waiting. **ChatGPT cannot send or approve it.**

Connect Toro to ChatGPT once, as an [OAuth client](#mcp-clients-and-servers). If you connected it before these tools existed, refresh the connector in ChatGPT's settings so it sees them. When ChatGPT does not open, the Android app leaves the prompt in the clipboard.

### Drafts with attachments

Send the following JSON to `POST /api/email/send` to queue a draft. The attachment contains one line of text.

```json
{
  "accountSlug": "personal",
  "to": "alice@example.com",
  "subject": "Notes",
  "text": "Here are the notes.",
  "attachments": [
    { "filename": "notes.txt", "contentBase64": "SGVsbG8K", "contentType": "text/plain" }
  ]
}
```

Review the recipient, body, filenames and sizes in the proposal. Use its `id` with `POST /api/actions/:id/approve` or `POST /api/actions/:id/reject`. **Setting `confirmed` to `true` in the initial REST request sends immediately.**

The MCP tool `propose_send_email` and `POST /api/tools/propose_send_email` always queue a draft. They use `account_slug`, `content_base64` and `content_type`. Approve the returned `actionId` yourself, from the Telegram buttons, the Android app or `POST /api/actions/:id/approve`. An MCP client cannot approve or reject proposals: `approve_pending_action` and `reject_pending_action` are not listed over MCP or in `/openapi.json`, and `/api/tools` refuses them. Only the Telegram bot's assistant may call them, when you say yes in its chat.

Both interfaces accept up to 10 files totaling 15 MiB before Base64 encoding. Omit the data URL prefix. You can also pass an absolute path inside the attachments directory next to the database, or an object with `path` and `filename` to rename the attachment for the recipient. Toro snapshots the bytes in SQLite until the action reaches a final state.

## Android notifications

The app shows a notification for every urgent alert, every reminder that comes due and every proposal waiting for you. It removes the notification once you handle the item anywhere: in the chat, on Telegram or in the app. Alerts and proposals wait until `ATTENTION_QUIET_HOURS` end. Reminders ring at the time you chose.

Without Firebase the app checks Toro about every 15 minutes, and Android delays that check further while the screen is off. With a Firebase project of your own, Toro wakes the phone within seconds. Google only receives an empty wake-up message. The app then reads the content from Toro over your private network.

Set it up once, on the free plan:

1. Create a project in the [Firebase console](https://console.firebase.google.com). Google Analytics is not needed.
2. Add an Android app with the package name `it.toro.app` and download `google-services.json`. Skip the remaining steps of the wizard.
3. In **Project settings → Service accounts**, choose **Generate new private key** and download the file.
4. Put both files in `data/firebase/` on the server, or in the folder set by `TORO_FIREBASE_DIR`. The file names do not matter. Keep the private key private: `chmod 600 data/firebase/*`.
5. Restart Toro and open the Android app once, so it registers the phone.
6. Run `npm run cli -- push test`. The phone shows "Notifiche istantanee attive".

If the phone receives the push but cannot reach Toro, for example because the VPN is off, it shows "Novità su Toro" and catches up when the connection returns. On Samsung phones, keep Toro and the VPN app out of **Deep sleeping apps** in the battery settings.

A message still reaches you only after Toro has collected the chat for `ATTENTION_BURST_MS` (5 minutes by default), on Telegram as in the app. Lower it to be told sooner, at the cost of more AI checks.

## Writing style

Set `STYLE_SELF_NAMES` to your own display names in exported chats. Some assistant prompts and default sender names are personalized for Edoardo. Changing this setting only affects matching during import.

The [example configuration](../.env.example) disables automatic collection. When `STYLE_AUTO_HARVEST_ENABLED` is omitted, the runtime enables it. Collection can copy outgoing chat messages and Sent email into durable examples, independently of `STYLE_HUMANIZER_ENABLED`. The chat retention window does not erase those examples.

```sh
npm run cli -- style init
npm run cli -- style status
```

To import only the exports you put under `data/style-imports/`, run `npm run cli -- style import --no-db`. Without that flag the command also reads stored messages and can sync Sent email. Use `--no-email` to skip that sync. For local metrics, run `npm run cli -- style analyze --metrics-only`. AI-assisted rewriting can send examples and conversation context to Codex or the configured `STYLE_API_URL`.

## Calendars and contacts

Set `CALDAV_URL`, `CALDAV_USERNAME` and `CALDAV_PASSWORD`. Set `CALDAV_CALENDAR` to the slug or exact name of an **existing** collection supporting events (`VEVENT`), tasks (`VTODO`) and journals (`VJOURNAL`). Without a selector Toro requires exactly one compatible collection. Check the selection before enabling sync. The status command can create the configured address book if it is missing.

```sh
npm run cli -- caldav status
npm run cli -- tasks sync
npm run cli -- notes sync
npm run cli -- contacts search rossi
```

The server syncs changes in both directions. It polls every 15 seconds by default. If Radicale runs on the same host, `CALDAV_WATCH_DIR` can point at its collection storage to pick up writes sooner. Select the same calendar on your phone. A client must support journal entries to display synced notes.

| Item | REST example | MCP tools |
| --- | --- | --- |
| Open tasks | `GET /api/reminders?status=open&category=Work` | `list_reminders`, `create_reminder`, `complete_reminder`, `snooze_reminder` |
| Notes | `GET /api/notes?tag=Work&q=release` | `list_notes`, `create_note`, `append_to_note`, `restore_note` |
| Events | `POST /api/tools/list_calendar_events` | `list_calendars`, `create_calendar_event`, `update_calendar_event`, `delete_calendar_event` |
| Contacts | `POST /api/tools/search_contacts` | `search_contacts`, `get_contact`, `get_contact_messages`, `set_sender_contact` |

In the bot’s reminders topic, try `Comprare il dominio domani #work`. Each line becomes a task. Open `/reminders` to filter by category, complete, snooze or reopen it. Task categories and note tags map to iCalendar `CATEGORIES`. Project topics add the project category automatically.

CardDAV matching requires a unique full phone number including country code. Shared numbers and names alone do not trigger a match. To override a match, call `set_sender_contact` with the internal message ID, mode `manual` and a contact ID. Modes `off` and `auto` disable or restore automatic matching. Message previews stay out of CalDAV.

### Migrating separate calendars

Stop Toro first. Replace the sample slugs with the old task and note collections. Run the first command to inspect the plan. Run the second only after reviewing it.

```sh
npm run calendar:migrate -- --from toro,notes,work
npm run calendar:migrate -- --from toro,notes,work --apply
```

The migration backs up the database and calendars, copies resources, verifies them and updates local links. Originals remain unless you explicitly add `--cleanup` to `--apply`. Restart Toro and refresh your phone's calendar selection after the migration.

### Calendar integration tests

Use a disposable Radicale instance with authentication disabled and a loopback-only host port. The tests modify and delete collections. The following commands run a temporary instance with Docker and remove it when finished.

```sh
docker run --rm -d --name toro-test-dav -p 127.0.0.1:5299:5232 \
  ghcr.io/kozea/radicale:stable --hosts 0.0.0.0:5232 \
  --auth-type none --storage-filesystem-folder /tmp/collections
curl -fsS --retry 8 --retry-all-errors --retry-delay 1 http://127.0.0.1:5299/ -o /dev/null
TORO_TEST_CALDAV_URL=http://127.0.0.1:5299 npm test
docker stop toro-test-dav
```

## Garmin Connect

Create a [Garmin Personal API token](https://connect.garmin.com/app/settings/personalApiToken) and set `GARMIN_PERSONAL_API_KEY`. Restart Toro. Without a key, the Garmin tools stay hidden. The tools are available through MCP and `POST /api/tools/<name>`. The Telegram assistant cannot invoke them.

Start with `garmin_status`. Use `garmin_get_day` for a summary, `garmin_get_sleep` for a night, `garmin_list_activities` for workouts and `garmin_compare_periods` for trends. See the [tool definitions](../src/tools/garmin.tools.ts) for the full list and parameters.

Dates use the Garmin profile's time zone. Supported inputs include `YYYY-MM-DD`, `today`, `-7d` and `last_month`. Sleep and HRV belong to the day you wake up. Use `refresh: true` to bypass cached responses. Toro caches bearer tokens in `data/garmin-token.json` and stores requested activity exports in `data/garmin-exports/`. Keep both private.

## MCP clients and servers

**Local stdio.** Run `npm run build` and configure your client to launch `node dist/mcp-stdio.js` with the checkout as its working directory. During development, `npm run --silent mcp` runs the TypeScript entry point. Keep the main server running for live message listeners, scheduled reminders and calendar sync.

**Streamable HTTP.** Connect to `http://127.0.0.1:3456/mcp` with an `Authorization: Bearer <key>` header. Try reading `toro://notes/recent` or `toro://reminders/upcoming`.

**OAuth clients.** For a remote client, use a trusted HTTPS endpoint, set `TORO_PUBLIC_URL` to its origin including any nonstandard port, and restart Toro. Keep `TORO_OAUTH_ENABLED=true` and set a separate `TORO_OAUTH_PASSWORD`. The consent screen falls back to `TORO_API_KEY` when the password is blank. Point the client at the origin plus `/mcp`. An OAuth token works only there: the REST API refuses it with a 403 and accepts only `TORO_API_KEY`. Toro supports discovery, dynamic client registration and PKCE. Use `npm run cli -- oauth clients` to review access and `npm run cli -- oauth revoke <client-id>` to revoke it.

**Upstream servers.** Copy [`mcp-servers.example.json`](../mcp-servers.example.json) to `mcp-servers.json` if you have no existing configuration. The examples start disabled. Review each command or remote URL and configure `allowTools`, `denyTools` and `requireApprovalTools` before enabling a server. Run `npm run cli -- mcp list` to inspect the configuration. Restart the server or call `POST /api/mcp/reload` to load changes.
