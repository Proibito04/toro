# Operating Toro automations

The existing Toro daemon runs one automation at a time. Croner calculates due dates. Toro commits each run and a dispatch request together in its own SQLite database. Liteque delivers only the two IDs from a separate file. Waiting for sign-in or approval frees the worker. The reminder scheduler and email listener retain their original roles.

Only the heartbeat and the synthetic invoice provider are included. A real integration needs reviewed sender evidence, invoice formats, allowed origins, account verification and sanitized fixtures. Never enter real credentials into the test portal.

## Install on a development copy first

Use Node 22.23.1 or a compatible Node 22 release with npm, and Bun 1.5.0 for the v2 lockfile. Use the existing systemd service user and an isolated checkout with a private environment file. Set a restrictive file creation mask such as `UMask=0077`. Keep the service user's home and automation directory inaccessible to other users. Anyone with full access as that user can access private documents and browser state.

```sh
bun install --frozen-lockfile
npm run check
npm run build
```

- Leave `TORO_AUTOMATIONS_ENABLED=false` for the first startup. The additive tables are installed when Toro opens the database. No schedule is seeded.
- Configure a strong `TORO_API_KEY` and an explicit `TELEGRAM_OWNER_CHAT_ID`. Keep the Telegram bot in its owner's private chat. Only use the private HTTPS address from a trusted device.
- Choose an absolute `TORO_AUTOMATION_DIR` outside the checkout. The default is `~/.local/share/toro/automations`. Do not reuse a personal browser profile.
- Turn on `TORO_AUTOMATIONS_ENABLED=true` and restart Toro once. Keep `TORO_AUTOMATION_BROWSER=false` unless testing the optional kiosk. Further configuration changes through Toro need no restart. Stdio MCP reads the same state and starts no runner.

## Try a harmless schedule

Create a configuration with this JSON. It begins disabled. The omitted mode defaults to preview.

```json
{
  "name": "Morning check",
  "handler": "heartbeat",
  "version": 1,
  "parameters": {},
  "trigger": {
    "kind": "cron",
    "expression": "0 9 * * *",
    "timezone": "Europe/Rome",
    "misfire": "once"
  }
}
```

Inspect the next three UTC instants and preview the job. The only output is a local result code. To run it live, save a new revision with `"mode": "live"`, review the new schedule and confirm activation. Review every edit before resuming. Use `/jobs` for active progress and `/automations` for durable history.

The default policy admits only the oldest missed instant once after downtime, then schedules the next future one. The `skip` policy discards occurrences more than 30 seconds late. A resume starts from the next future occurrence. A fixed local time in a spring gap moves to the next valid instant. A repeated fixed time runs once in autumn.

## Recovery

| State | Owner action |
| --- | --- |
| Queued or running | Pause the configuration to prevent new work. Cancel a specific run if it should never proceed. |
| Waiting for login | Open the pending list in Toro. Request a fresh viewer if the old display expired. |
| Waiting for approval | Compare the recipient, share, total, provider and period against the bill before deciding in Telegram. |
| Review | Inspect the account, evidence and document locally. Correct the cause before any manual retry. |
| Failed | Check the attempt history, fix the cause, then use an explicit retry where allowed. A preview is a separate run. |
| Uncertain | Inspect WhatsApp and the recipient conversation manually. Never retry a possible send or create a second proposal to test it. |
| Rejected or expired | Leave the recorded decision in place. Sign-in is never approval. |

## Disable, back up and roll back

1. Pause the configurations and reject outstanding bill proposals. Cancel pending sign-ins. For an emergency stop, set `TORO_AUTOMATIONS_ENABLED=false` and restart the existing service. This disables new automation work and approvals while reminders continue after restart. A message already handed to a transport cannot be recalled.
2. Before re-enabling, inspect pending work and remove any stale decisions. Retire a configuration to preserve its history without admitting new events.
3. For a consistent offline snapshot stop Toro and other writers, including stdio clients. Back up the primary database, `automation-queue.db` beside it, any WAL or journal files, and the private automation directory together. Protect backup permissions and encryption keys. Browser profiles can contain credentials. Exclude them from portable backups and sign in again on restore.
4. To roll back, keep automation switches off. Never run older approval code on a database with pending bill actions. Use the pre-upgrade snapshot with its matching code and lockfile, or run the current release with automations disabled. Preserve the newer snapshot for reconciliation. Compare external delivery evidence before any restored run can act.

The [accounting proposal](accounting-design.md) is design work only.
