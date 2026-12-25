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
| | `PATCH /api/reminders/:id` | The same fields without `goalId`, which the form shows only for a new reminder. Since the migration, `recurrence` and `projectSlug` can be left out, see [older recurrences](#older-recurrences) and [clearing a project](#clearing-a-project) |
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

**No current caller sends a field that the server ignores, an empty string to clear, or a date without a time.** Strict input breaks one case only: the planner sent back an older `recurrence` that the contract refuses, see [older recurrences](#older-recurrences).

## Tool callers

| Caller | Tools | Parameters |
| --- | --- | --- |
| Brain (`src/services/brain.service.ts`) | All nine | Reads them from the generated catalog. The system prompt also names `source_message_id` |
| MCP clients | All nine | Read them from the tool list |
| Custom GPT, dashboard tool form | All nine, through `/api/tools/<name>` with source `api` | Read them from `/openapi.json` |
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
| Older pings in `telegram.bot.ts`: `rem_done`, `rem_snz` | Reminder ID and minutes | `execute` (B1). Errors follow B3 |
| Quick add and `new` | Internal project ID and category key | Stays on the service (B1) |
| Drawing the board, `/reminders` | Internal project ID and category key | Stays on the service (B1) |
| Proposal buttons and answers (`rp:`, `prop_title`, `prop_due`) | A pending action, not a reminder | Stays on `ApprovalService` |
| Alerts: move to reminders | Internal conversation and sender | Stays on the service (B1) |

Sync, scheduler, triage, chat context, email listener, approval handlers, automations, the CLI and `/api/mobile/...` call the service directly (L2).

## Differences and decisions

| Input | REST today | Tool today | Decision |
| --- | --- | --- | --- |
| `recurrence: "yearly"` | Saved, then repeated every day | Rejected | Reject. Saved rows keep it, see below |
| Unknown `goalId` on creation | 400 "FOREIGN KEY constraint failed" | Same | Reject with "Unknown goal". The service checks it (D2) |
| `goalId` in an update | Ignored, 200 | Ignored | Save it, `null` clears it (K2) |
| Unknown `projectSlug` | 400 | Rejected | Reject |
| `projectSlug: null` on creation | No project | Rejected | No project. In project mode, create and propose reject it (P4). Absent still means the active project |
| `projectSlug: null` in an update | Another category that names a project takes its place | Same | No project, see below |
| Active project or proposed project removed meanwhile | No project mode | The reminder loses its project without a word, or "FOREIGN KEY constraint failed" | Reject with "Unknown project. It may have been removed." The service checks it (D2) |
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
| Impossible offset such as `+25:00` | 400 | Rejected, but a proposal accepted it and failed when it was approved | Reject everywhere with a 400, and before a proposal is saved |
| `list: ""` in an update | Clears | Clears | Reject. `null` clears |
| `minutes` when snoozing | Any number, even negative or text | 1 to 525600 | 1 to 525600 |
| `until` and `minutes` together | `until` wins | `until` wins | `until` wins |
| `recurrence` in `propose_reminder` | No route | Ignored | Save it in the proposal, which the approval handler already reads, and show it before the approval, see below |
| Hashtags in the title | Kept as text | Categories for the brain only | Keep both (O6) |

### Contacts

Reminder rows store the contact as text, so no foreign key protects it. An ID is known when the address book has it, or when a saved reminder still carries it, for example after the contact was deleted. A saved ID always works, also without the address book. For any other ID the list asks the address book once more, because the cached copy is up to a minute old:

- The address book answers and does not have it: 400.
- The address book does not answer, or Toro has none: 503, because nobody can tell a wrong ID from a missing answer.

### Project mode

A new or proposed reminder belongs to the active project, or to another project named with `projectSlug`. Only `null` is refused, because it would leave the scope (P4). An update can still take a reminder out of its project, as before.

The service refuses an unknown project ID in a list too (D2), with the same text as in a create or an update. An open Telegram board of a removed project shows "This project was removed." instead of an empty list. Its TODOs keep their own buttons.

Approving a proposal whose project was removed in the meantime now fails, and the reason is saved with the action. Older proposals stay valid (D8): without a project, with a date without a time, or with a source message that is no longer stored.

### Clearing a project

`selectCategories` links a reminder to the project that one of its categories names. That stays for every input without the project field, and for a new reminder: it has no project to clear, and the web form always sends `projectSlug: null` for "No project".

In an update, `null` now means no project, whatever the categories say. An update that sends categories chooses the project again. These details follow:

- The phone sends the categories with every edit. The same categories no longer link a project, so a new title does not undo the clearing. Different categories still do.
- A rename on the Telegram board, and a title with a hashtag from the brain, send categories only when a hashtag adds one. They always sent the stored ones, which linked the project again. The same goes for a typed category that the reminder already has.
- New hashtags, other categories and a list that the brain sends itself still choose the project.
- The planner leaves `projectSlug` out when a reminder without a project gets other categories, so they can still choose one.
- Notes use the same function. They follow the same decision since phase 3, see the [notes record](notes-migration.md#clearing-a-project).

### Older recurrences

A row saved over REST can hold a value such as `yearly`. It repeats every day, as before the migration. No row is converted. The value stays until another one is chosen:

- The planner shows "Keep yearly" and leaves `recurrence` out of the request.
- The Telegram card shows the value. It showed "undefined".
- The phone gets `FREQ=YEARLY`, which Toro reads back as `none`. The sync keeps the value only while the rule on the phone says the same, also in other words such as `FREQ=YEARLY;WKST=SU`.
- Any other rule from the phone replaces the value, and so does removing the rule. A rule that Toro has no word for, such as every 2 weeks or every 2 years, reads as `none`. It stays on the phone until a repetition is chosen in Toro, as for every other reminder.
- Nobody can choose such a value now, so a different rule on the phone is newer. It wins even when an unread phone edit is older than an edit in Toro, and Toro never writes the value to a task that already exists.
- The synced fields and the stored hash did not change (D7).
- Android sends only changed fields, so it was not affected.

### Repetition before an approval

A proposal could not repeat before the migration, so nothing showed it. The existing texts now do, and no field was added. A proposal that does not repeat reads as before.

| Place | Text |
| --- | --- |
| Stored `previewText` and the tool's `preview` | `TODO (<date>, repeats monthly): <title>` |
| Telegram card and "To approve" list | `🔁 every month` |
| `previewText` of `/api/mobile/decisions` | `🔁 Ogni mese`, the words of the app. It is the first line, because lists cut the text after two or three |
| The stored preview after an edit there | The same words, after the title and the date |
| Dashboard | The list already shows `previewText`. The page of one approval now shows it too |
| Android | Notifications, the review of a group and the project page already show `previewText`. The Today card and the detail sheet now show it too |

The Android card and sheet show `previewText` as the server sends it, when it differs from the title. They do not read the repetition out of it, so the notes appear too. The field that the owner edits still holds only the title, and the original message stays where it was: the card shows the proposed reminder below it. The app sends the same requests as before.

The app that is already installed keeps working. It shows the repetition in notifications and groups, but not on the card and the sheet until it is updated.

### Errors and logs

`ownerErrorMessage` logs only the kind of an unexpected error, its codes and where it happened (E5). The logger does the same for every grammY error, because it holds the whole request, or the address with the bot token. It also does so when another error carries one, for example a failed workflow step.

Nothing of Telegram's explanation is logged. It can quote the text or a refused link, in any quotes or none, and a link can hold the temporary token of an email password page. The method and the error code stay.

A typed date that Toro cannot read is no longer repeated in the answer. It says "I could not read a date in your answer." and gives the same two examples.

### Differences from the reference code

The [reference](architecture-reference.md) is not followed in these points:

- It decides the shorter list with `ctx.source === "api"`. `/api/tools` has the same source, so a Custom GPT would have received longer lists than today. The tool adapter now sets `forModel` instead.
- It does not check an unknown `contactId`.
- It accepts `projectSlug: null` in project mode, which breaks P4, and does not check that the active project still exists.
- Its preview does not show the repetition.
- It logs the whole error.

## What must not change

- REST paths, status codes and response fields. `tests/reminder-rest.test.ts` holds the exact requests above and was written before the migration.
- Tool names, results, `kind` and exposure. `get_reminder` and `list_reminder_categories` have a route but no tool. `propose_reminder` has a tool but no route.
- Pending action payloads (D8) and the CalDAV fields and hash (D7).
