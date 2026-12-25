# Toro

Toro is a self-hosted personal assistant built by [Edoardo](https://github.com/Proibito04). It connects the conversations where work arrives with the notes, reminders and code repositories where you act on it.

For example, someone reports a bug in a WhatsApp group linked to a project. Toro can flag the message in your private Telegram chat and suggest a coding task. You can edit the prompt, start the work, follow the session and review a reply to the original sender.

You can also use Toro with no messaging accounts at all. The REST API and Model Context Protocol (MCP) server share a local SQLite database. Try saving a note first.

[Quick start](#quick-start) · [Interfaces](#interfaces) · [Integration guide](docs/integrations.md) · [Automations](docs/automations.md) · [Privacy and permissions](#privacy-and-permissions) · [Development](#development)

## Quick start

Use **Node.js 22** with npm and **Bun 1.5.0** for the locked dependency install. The commands below use a POSIX shell. The first example works without Codex or third-party credentials.

### 1. Install and configure

```sh
git clone https://github.com/Proibito04/toro.git
cd toro
bun install --frozen-lockfile
(cd web && bun install --frozen-lockfile)
npm run build:web
```

Create a private `.env` from the [configuration template](.env.example). This generates a random API key and refuses to overwrite an existing file.

```sh
node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const template = readFileSync('.env.example', 'utf8')
const key = randomBytes(32).toString('hex')
writeFileSync('.env', template.replace(/^TORO_API_KEY=$/m, 'TORO_API_KEY=' + key), {
  flag: 'wx', mode: 0o600
})
JS
```

### 2. Start the server

```sh
npm run dev
```

Toro creates `data/toro.db` and applies migrations on startup. Leave the process running. In another terminal, from the same directory, check the server.

```sh
curl -fsS http://127.0.0.1:3456/health
```

Look for `"ok":true` and `"service":"toro"`. The separate `aiProvider` check reports whether the Codex CLI is available. You can continue with the notes API if that check fails.

Open [the dashboard](http://127.0.0.1:3456/) on the server and enter the value of `TORO_API_KEY`. This is the single dashboard credential. The browser receives an HttpOnly session cookie that lasts 30 days by default. Set `TORO_DASHBOARD_SESSION_DAYS` to change the lifetime. Sign out from the sidebar to close the session and its browser views.

For browser viewing, teaching and private handoffs, open Toro at its [private HTTPS address](docs/integrations.md#private-https). The [dashboard guide](web/README.md) covers setup, available providers and the development server.

### 3. Save and find a note

The commands below read the generated key from `.env` and pass it to curl through standard input.

```sh
toro_api() {
  sed -n 's/^TORO_API_KEY=/Authorization: Bearer /p' .env |
    curl -fsS -H @- "$@"
}

toro_api --json '{"title":"Release checklist","body":"Test the upgrade on a copy of the database.","tags":["release"]}' \
  http://127.0.0.1:3456/api/notes

toro_api 'http://127.0.0.1:3456/api/notes?q=upgrade'
```

The first request returns the saved note with its ID. The second returns an array containing the same note. Use a **note** for your own writing, a **memory** for a fact the assistant should recall, and a **reminder** for something you need to do.

## Interfaces

| Interface | Entry point | What it does |
| --- | --- | --- |
| [Dashboard](web/README.md) | [Local workspace](http://127.0.0.1:3456/) or your private HTTPS address | Manage Toro, watch browser runs, teach procedures and review proposed actions |
| REST | `http://127.0.0.1:3456/api` | Search notes and messages, manage projects, review actions and start jobs |
| MCP over HTTP | `http://127.0.0.1:3456/mcp` | Connect an MCP client to the running server with a bearer token or OAuth |
| MCP over stdio | `node dist/mcp-stdio.js` after `npm run build` | Run tools and read resources from a local client |
| Telegram | `/start` in your private bot chat | Review alerts, manage tasks and follow project work |
| Admin CLI | `npm run cli` | List commands for account setup, sync and project registration |

The server publishes the tool schemas at [`/openapi.json`](http://127.0.0.1:3456/openapi.json). Call a tool with `POST /api/tools/<name>`. For example, `list_notes` reads the same notes as `GET /api/notes`. The [REST routes](src/api/) also include endpoints outside the generated tool schema.

## Connect your accounts

Enable only the integrations you want. Restart the server after changing `.env`.

- [Telegram and WhatsApp](docs/integrations.md#messaging) can flag direct questions, group mentions and VIP messages. The private control bot and your personal Telegram session have separate logins.
- [Projects and Codex](docs/integrations.md#projects-and-codex) link chats to local repositories and let you continue coding sessions from Telegram.
- [T3 Code](docs/integrations.md#t3-code) lets Toro launch, follow and interrupt coding threads, including threads started in the T3 desktop app.
- [Email](docs/integrations.md#email) supports multiple IMAP and SMTP accounts, searchable messages and drafts with attachments. Toro can [listen to new mail](docs/integrations.md#listening-to-new-mail) on the accounts you choose, flag what matters and prepare replies.
- [Ask ChatGPT](docs/integrations.md#ask-chatgpt) opens a ready ChatGPT chat from an alert, a draft or an email, and brings the reply back as a draft to approve.
- [Calendars and contacts](docs/integrations.md#calendars-and-contacts) sync tasks and notes through CalDAV and match senders to CardDAV contacts.
- [Automations](docs/automations.md) run trusted schedules, mail filters and workflows. The runner and browser default to off. Start with one of [six importable workflow examples](docs/automations.md#importable-examples), simulate it, then approve the reviewed revision.
- [Android notifications](android/README.md#notifiche) (guide in Italian) reach the phone within seconds through your own Firebase project. Put its service account key and `google-services.json` for `it.toro.app` in `TORO_FIREBASE_DIR`, restart Toro, open the app once and run `npm run cli -- push test`.
- [Garmin Connect](docs/integrations.md#garmin-connect) exposes read-only health and training tools over MCP and REST.
- [MCP clients and servers](docs/integrations.md#mcp-clients-and-servers) can connect locally, use OAuth over HTTPS or add upstream tools to Toro.

## Privacy and permissions

**Run Toro as a single-user service.** The default listener is `127.0.0.1:3456`. Keep it private. A client with access can read personal data and start coding jobs. A REST client can also approve queued actions through `/api/actions`, while MCP clients can only propose them. The health endpoint and tool schema are public to anyone who can reach the server. Disabling OAuth with no API key configured leaves the API unauthenticated.

- **Storage.** Keep `.env`, `mcp-servers.json`, `data/` and backups private. The database can contain session credentials, email passwords, messages, drafts and writing samples. If you change storage paths, protect those locations too.
- **Chat history.** Toro tracks incoming personal chats by default. The bot command `/ignore` removes a chat's stored messages and context and stops tracking it. Message retention defaults to 90 days, for chats and for Toro's copy of your email. Notes, memories and saved writing examples can persist longer.
- **External services.** Account sync and AI features can send content to the configured providers. Review [writing-style collection](docs/integrations.md#writing-style) before connecting accounts.
- **Interrupted actions.** If Toro stops while it carries out an approved action, the next start marks that action as failed and never repeats it. Check the chat, mailbox or coding session before you approve a new one. Interrupted workflow sends follow the [automation recovery steps](docs/automations.md#approval-recovery-and-storage).
- **Codex access.** The example configuration selects `read-only`. Omitting `CODEX_DEFAULT_SANDBOX` falls back to `danger-full-access` in the [runtime configuration](src/config/env.ts). Check each project's sandbox setting and keep `CODEX_BYPASS_SANDBOX=false`.

## Development

```sh
npm run check
npm run build
npm start
```

`npm run check` checks the backend and Svelte project, builds the dashboard and runs the tests. `npm run build` compiles the server and the dashboard. On Raspberry Pi,
the TypeScript scripts and one-shot Vitest runs use `flock` to take turns even
when launched separately. Vitest runs one test file at a time. Watch mode
does not hold the lock between edits.

Vitest skips local dotenv files and disables automatic Codex and T3 session discovery. Use a disposable checkout, a temporary home directory and a clean shell environment for integration runs. Settings exported by your shell can still reach test processes. Run `node --import tsx scripts/bench-storage.mjs` there to measure synthetic SQLite and automation workloads in memory.

Stop the development server and wait for it to exit before starting the compiled server. Run only one server per database, even on different ports. The CLI and the stdio MCP server can use the same database while it runs. For the optional live sync tests, point `TORO_TEST_CALDAV_URL` at a **disposable** Radicale instance. The tests create and remove collections. See the [integration test instructions](docs/integrations.md#calendar-integration-tests).

The [server entry point](src/index.ts) connects [Fastify routes](src/api/), the [Telegram bot](src/bot/) and the [tool registry](src/tools/registry.ts) to [shared services](src/services/) and [SQLite](src/db/). [`createCore`](src/core.ts) builds the services that the server, the stdio MCP server and the CLI share. Routes and tools are grouped by area in `src/api/*.routes.ts` and [`src/tools/`](src/tools/). Both MCP transports use the [same server implementation](src/mcp/server.ts).

Build [Toro for Android](android/) with JDK 21 and the Android SDK. From `android/`, run `./gradlew :app:testDebugUnitTest :app:assembleDebug`. See the [Android guide](android/README.md) (in Italian) for connecting the app and [automations](docs/automations.md) for private sign-in.
