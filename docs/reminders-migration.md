# Reminders migration: callers and decisions

Record for phase 1 of the [architecture rules](architecture.md#11-migration-plan) (rule K1). It describes the code at `51c4bc0`, before the migration, and the behaviour chosen for each difference. "Today" always means before the migration.

## REST callers

### Web dashboard

| File | Request | Exact input |
| --- | --- | --- |
| `web/src/lib/data.svelte.ts` | `GET /api/reminders` | `status=open`, `limit=100` |
| `web/src/lib/Overview.svelte` | `POST /api/reminders/:id/complete` | `{}` |
| `web/src/lib/personal/Planner.svelte` | `GET /api/reminders` | `status`, `limit=500`, and `q`, `projectSlug`, `category` when filled in. Empty values are not sent |
| | `GET /api/reminders/:id` | None |
| | `POST /api/reminders` | `title`, `notes`, `recurrence`, `categories`, `dueAt` (UTC date-time or `null`), `projectSlug` (or `null`), `goalId` when chosen |
| | `PATCH /api/reminders/:id` | The same fields without `goalId`, which the form shows only for a new reminder |
| | `POST /api/reminders/:id/snooze` | `until` (UTC date-time) |
| | `POST /api/reminders/:id/reopen` | `{}`, only for a deleted reminder |
| | `DELETE /api/reminders/:id` | None |
| `web/src/lib/personal/Contacts.svelte` | `GET /api/reminders` | `contactId`, `limit=100` |
| `web/src/lib/personal/Conversations.svelte` | `POST /api/reminders` | `sourceMessageId`, `title` |
| `web/src/lib/System.svelte` | `POST /api/tools/<name>` | Any tool, from a form built on `/openapi.json` |

### Android

Every version of the app in the Git history sends the same fields. `ToroApi` sends `{}` when a POST has no body, and no body with DELETE.

| File | Request | Exact input |
| --- | --- | --- |
| `ReminderViewModel.kt` | `GET /api/reminders` | `status` (`open` or `done`), `limit` (101, 201, ... without a maximum), and `projectSlug`, `category` when set. An empty `category` means uncategorized |
| | `GET /api/reminder-categories` | None. Reads `name`, which can be `null` |
| | `GET /api/reminders/:id` | None |
| | `PATCH /api/reminders/:id` | Only the changed ones of `title`, `notes`, `recurrence`, `categories`, `dueAt` (UTC date-time or `null`). Undoing a snooze sends `dueAt` alone |
| | `POST /api/reminders/:id/snooze` | `minutes` (15 or 60) or `until` (UTC date-time) |
| | `POST /api/reminders/:id/reopen` | `{}` |
| | `DELETE /api/reminders/:id` | None |
| `widget/ToroRemindersWidget.kt` | `GET /api/reminders` | `status=open`, `limit=25` |

Completing, quick add and undo use `/api/mobile/reminders/...`. Those routes are not part of the migration plan and stay as they are.

`android/scripts/fixture-server.ts` calls `ReminderService` directly and serves the real routes. No caller uses `GET /api/reminder-lists`, `list`, `dueBefore` or `dated` over REST.

**No current caller sends a field that the server ignores, an empty string to clear, or a date without a time.** Strict input therefore breaks none of them.

## Tool callers

| Caller | Tools | Parameters |
| --- | --- | --- |
| Brain (`src/services/brain.service.ts`) | All eight | Reads them from the generated catalog. The system prompt also names `source_message_id` |
| MCP clients | All eight | Read them from the tool list |
| Custom GPT, dashboard tool form | All eight, through `/api/tools/<name>` with source `api` | Read them from `/openapi.json` |
| `get_contact_messages` in `src/tools/personal-data.tools.ts` | Points to `list_reminders` | Names `contact_id` |
| `TARGET_KEYS` in `src/bot/tool-status.ts` | Progress text | Reads `project_slug`, `query`, `title` |
| Tests | `reminders`, `reminder-dates`, `sender-contacts`, `brain-tool-loop` | Old snake_case names |

`due_at` in the triage, chat context and email listener schemas is model output, not a tool parameter (K5).

### Renamed tool parameters

| Before | After | Tools |
| --- | --- | --- |
| `reminder_id` | `id` | `update_reminder`, `complete_reminder`, `reopen_reminder`, `snooze_reminder`, `delete_reminder` |
| `due_at` | `dueAt` | `create_reminder`, `propose_reminder`, `update_reminder` |
| `project_slug` | `projectSlug` | `list_reminders`, `create_reminder`, `propose_reminder`, `update_reminder` |
| `goal_id` | `goalId` | `create_reminder` |
| `source_message_id` | `sourceMessageId` | `create_reminder`, `propose_reminder` |
| `contact_id` | `contactId` | `list_reminders` |
| `due_before` | `dueBefore` | `list_reminders` |
| `query` | `q` | `list_reminders` |

A Custom GPT that uses these tools must import `/openapi.json` again.

A nullable field with a constraint, such as `dueAt`, is now an `anyOf` in `/openapi.json`. The dashboard tool form still shows it as an ordinary text input.

## Telegram

| Place | Input | After the migration |
| --- | --- | --- |
| Board and cards: `d`, `u`, `x`, `z`, `T`, `L`, `p` | Reminder ID, plus minutes, a preset time, categories or a recurrence | `execute` |
| Typed answers: `rename`, `notes`, `due`, `newlist` | Title and categories, notes, a parsed time, categories | `execute` |
| Older pings in `telegram.bot.ts`: `rem_done`, `rem_snz` | Reminder ID and minutes | `execute` (B1) |
| Quick add and `new` | Internal project ID and category key | Stays on the service (B1) |
| Drawing the board, `/reminders` | Internal project ID and category key | Stays on the service (B1) |
| Proposal buttons and answers (`rp:`, `prop_title`, `prop_due`) | A pending action, not a reminder | Stays on `ApprovalService` |
| Alerts: move to reminders | Internal conversation and sender | Stays on the service (B1) |

Sync, scheduler, triage, chat context, email listener, approval handlers, automations, the CLI and `/api/mobile/...` call the service directly (L2).

## Differences and decisions

| Input | REST today | Tool today | Decision |
| --- | --- | --- | --- |
| `recurrence: "yearly"` | Saved, then treated as monthly | Rejected | Reject |
| Unknown `goalId` on creation | 400 "FOREIGN KEY constraint failed" | Same | Reject with "Unknown goal". The service checks it (D2) |
| `goalId` in an update | Ignored, 200 | Ignored | Save it, `null` clears it (K2) |
| Unknown `projectSlug` | 400 | Rejected | Reject |
| `projectSlug: null` on creation | No project | Rejected | No project, also in project mode. Absent still means the active project |
| `projectSlug: ""` | No project, or no filter | Active project, or no project. An update rejects it | Reject. `null` clears |
| Unknown `contactId` in the list | 200 with `[]` | `[]` | Reject (O7). See below |
| `contactId` on creation | Ignored, 201 | Ignored | Reject. The contact comes from the source message |
| Unknown `sourceMessageId` | 400 | Rejected | Reject |
| Any unknown field | Ignored | Ignored | Reject (C3) |
| `status` | Unknown values and `deleted` return `[]` | `open`, `done`, `deleted`, `all` only | Accept the values of both. `deleted` and `cancelled` mean the same (C12) |
| `limit` above 200 | Accepted | Rejected | Accept. Models get at most 200 rows |
| `limit` absent | 100 rows | 50 rows, also through `/api/tools` | Keep both |
| `limit` of `0` or not a number | `0` returns nothing, text returns everything | Rejected | Reject |
| `dated` | Ignored | Supported | Supported |
| Date without a time or offset, `""`, free text | Mostly accepted | Mostly accepted | Reject. `null` clears a date (C5) |
| `list: ""` in an update | Clears | Clears | Reject. `null` clears |
| `minutes` when snoozing | Any number, even negative or text | 1 to 525600 | 1 to 525600 |
| `until` and `minutes` together | `until` wins | `until` wins | `until` wins |
| `recurrence` in `propose_reminder` | No route | Ignored | Save it in the proposal, which the approval handler already reads |
| Hashtags in the title | Kept as text | Categories for the brain only | Keep both (O6) |

**Contacts.** Reminder rows store the contact as text, so no foreign key protects it. An ID is known when the address book has it, or when a saved reminder still carries it, for example after the contact was deleted. The list asks the address book once more before it rejects an ID, because the cached copy is up to a minute old. If the address book has never answered, nobody can tell a wrong ID from a missing answer: the list then filters on the saved contact, as today.

**Differences from the reference code.** The [reference](architecture-reference.md) decides the shorter list with `ctx.source === "api"`. `/api/tools` has the same source, so a Custom GPT would have received longer lists than today. The tool adapter now sets `forModel` instead. The reference also leaves an unknown `contactId` unchecked.

## What must not change

- REST paths, status codes and response fields. `tests/reminder-rest.test.ts` holds the exact requests above and was written before the migration.
- Tool names, results, `kind` and exposure. `get_reminder` and `list_reminder_categories` have a route but no tool. `propose_reminder` has a tool but no route.
- Pending action payloads (D8) and the CalDAV fields and hash (D7).
