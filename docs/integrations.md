# Toro integration guide

Start with the [local setup](../README.md#quick-start). These commands assume the repository root and the intended server configuration. The CLI uses the same database as the server. Keep account setup separate from the [disposable integration tests](#calendar-integration-tests).

## Private HTTPS

Set `TORO_PRIVATE_URL` to the exact HTTPS origin the owner will open. Keep `TORO_HOST` on loopback behind a proxy on the same machine. Preserve the host, replace incoming forwarding headers with the actual client address and protocol, and pass WebSocket upgrades and event streams through. Toro checks the origin, the private address chain and the proxy connection. Public tunnels do not provide this private access.

Sign in with `TORO_API_KEY`. Local dashboard access works on loopback. Private sign-in, observation and takeover require the private HTTPS address. Keep request paths, authentication headers and cookies out of shared logs. See the [dashboard guide](../web/README.md#browser-setup) and [approval and recovery guide](automations.md#approval-recovery-and-storage).

## Messaging

The control bot uses `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_CHAT_ID`. Personal Telegram messages use a separate login with `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`. Run `npm run cli -- telegram login` and check `telegram chats` through the same CLI. Link WhatsApp with `npm run cli -- whatsapp login`. Treat session strings, QR codes and the WhatsApp authentication directory as credentials.

Review tracking before connecting a personal account. Ignoring a chat removes its tracked history. Review VIP rules, quiet hours, context generation and message retention in [the example settings](../.env.example).

## Projects and Codex

Register a checkout with `npm run cli -- project add <slug> <path>`. Add `--worktree` for separate work by default. Check `project list` before using `link <chat-id> <slug>`. A link supplies project context to monitoring. Check the target folder, sandbox and worktree setting in a coding proposal before approving it. Leave sandbox bypass disabled unless the worker is intentionally trusted with host access.

## T3 Code

Set `T3_URL` and `T3_BIN` if the defaults do not match the installation. Use `npm run cli -- t3 connect`, then `t3 projects` and `t3 threads`. The latter two are also CLI subcommands. Use `t3 link <slug>` to add a registered project and `t3 disconnect` to sign out. Pairing grants the configured T3 permissions. An in-memory thread proposal must be proposed again after a restart.

## Email

Use the admin CLI's `email add` command for IMAP and SMTP configuration. Its password arguments can appear in history and process listings. For changes use the hidden prompt in `npm run cli -- email password <slug>` or the short-lived private page from the control bot. Check connectivity with `email test <slug>`. Keep the database and any separate password files private.

### Listening to new mail

Use `npm run cli -- email listen` to inspect accounts and `npm run cli -- email listen <slug> on` or `off` to change one. `EMAIL_LISTENER_ENABLED` controls the background service. `EMAIL_AUTO_DRAFT` permits draft preparation. Check the account, recipients, text and attachments before any send. Listening reads a bounded message prefix. A full account sync can read larger messages.

## Ask ChatGPT

Open the handoff from an alert, a draft or an email. The link carries a request identifier. A connected ChatGPT client fetches the request over MCP and can submit revised text for the original recipient. Review and approve the resulting draft in Toro. Expired or already handled requests require a fresh review of the original conversation.

## Calendars and contacts

Configure `CALDAV_URL`, `CALDAV_USERNAME` and `CALDAV_PASSWORD`. Inspect the collections with `npm run cli -- caldav status`. Choose the calendar and address book with `CALDAV_CALENDAR` and `CARDDAV_ADDRESS_BOOK`. Check the selected collections and backups before running `tasks sync` or `notes sync`. Both commands can change records in both directions. Calendar events, tasks and journals can share a calendar. Contacts use CardDAV.

### Calendar integration tests

Use a new empty directory and an unused loopback port. In one terminal run a disposable Radicale instance with a fresh storage path and no other users. For example, with Radicale 3 installed in a test virtual environment, run the following in a temporary directory.

```sh
radicale --server-hosts 127.0.0.1:5299 --auth-type none --storage-filesystem-folder "$PWD/collections"
```

In the isolated Toro test checkout, run `TORO_TEST_CALDAV_URL=http://127.0.0.1:5299/ npm test`. The suite creates and deletes collections. Never use a real server. Stop the disposable instance afterwards and discard its temporary storage. Without this variable the live tests skip.

## Garmin Connect

Set `GARMIN_PERSONAL_API_KEY` to enable read-only tools. The client exchanges the key for a token, shares in-flight reads and caches results. Keep token files private. On small machines check `GARMIN_MAX_CONCURRENCY`, `GARMIN_CACHE_MAX_MB` and the separate FIT processing workload.

## MCP clients and servers

Run `npm run mcp` for stdio, or connect an HTTP client to the configured MCP endpoint. Review OAuth clients with `npm run cli -- oauth clients`. Revoke access with `oauth revoke <client_id>`. Treat connected clients as trusted. Scope strings alone do not restrict individual tools.

For upstream services, copy the [example server file](../mcp-servers.example.json) to a private configuration path. Give each server a unique prefix. Check `allowTools`, `denyTools` and `requireApprovalTools` before loading it. The last option accepts `["*"]` for all tools from that server. Stdio commands run locally. Review their executable, environment and working directory.

## Writing style

`npm run cli -- style status` reports stored examples and profiles. Review the input folders and self names before using `style import`. Import can read chat exports, local history and sent mail. Use `--no-email` to omit the sent-mail harvest. Review the configured AI provider before analysis. Examples and manual corrections may persist past message retention. Automatic harvesting is a separate setting.
