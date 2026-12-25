# Notes migration: callers and decisions

Record for phase 3 of the [architecture rules](architecture.md#11-migration-plan) (rule K1). It describes the code at `534bd5b`, before the migration, and the behaviour chosen for each difference. "Today" always means before the migration. Where a case is the same as for reminders, the decision is the one in the [reminders record](reminders-migration.md).

## REST callers

### Web dashboard

| File | Request | Exact input |
| --- | --- | --- |
| `web/src/lib/personal/Planner.svelte` | `GET /api/notes` | `status` (`active`, `deleted` or `all`), `limit=500`, and `q`, `projectSlug`, `tag` when filled in. Empty values are not sent |
| | `GET /api/notes/:id` | None |
| | `POST /api/notes` | `title`, `body`, `tags`, `date`, `projectSlug` (or `null`). `title` or `body` can be `""` |
| | `PATCH /api/notes/:id` | The same five fields, all of them with every edit. `date` is the stored value when the day did not change, else a day, or `null` |
| | `POST /api/notes/:id/append` | `text` |
| | `POST /api/notes/:id/restore` | `{}` |
| | `DELETE /api/notes/:id` | None |
| `web/src/lib/System.svelte` | `POST /api/tools/<name>` | Any tool, from a form built on `/openapi.json` |

`web/src/lib/Overview.svelte` only links to the form.

### Android

Every version of the app in the Git history sends the same fields. `ToroApi` sends no body with DELETE.

| File | Request | Exact input |
| --- | --- | --- |
| `HubViewModel.kt` | `GET /api/notes` | `limit=100`, and `q` when filled in |
| | `POST /api/notes` | `title`, `body`, `tags`, `notebook`. The first two can be `""`, and an empty notebook is `null` |
| | `PATCH /api/notes/:id` | The same four fields, all of them with every edit. `notebook` is the stored `notebookSlug` unless it was edited |
| | `DELETE /api/notes/:id` | None |

The app cannot append, restore or change the date or the project. `NoteItem` reads `noteDate`, which the server calls `date`, so the app never has the date. Nothing shows it, and this phase does not change it.

`android/scripts/fixture-server.ts` calls `NoteService` directly with existing projects and serves the real routes. No caller uses `GET /api/notebooks`, `notebook` as a filter or `dated` over REST. The README shows `POST /api/notes` with `title`, `body` and `tags`, and `GET /api/notes?q=`.

**No current caller sends a field that the server ignores, an empty string to clear, or a date without an offset.** Two values that they do send set limits for the contract: the dashboard asks for 500 rows, and the app sends back a `notebookSlug` that can name a removed project, see [notebooks](#notebooks).

## Tool callers

| Caller | Tools | Parameters |
| --- | --- | --- |
| Brain (`src/services/brain.service.ts`) | All eight | Reads them from the generated catalog. The prompts name four of the tools and `tags`, but no renamed parameter |
| MCP clients | All eight | Read them from the tool list |
| Custom GPT, dashboard tool form | All eight, through `/api/tools/<name>` with source `api` | Read them from `/openapi.json` |
| `save_memory` in `src/tools/memory.tools.ts` | Points to `create_note` | Names no parameter |
| `TARGET_KEYS` in `src/bot/tool-status.ts` | Progress text | Reads `project_slug`, `projectSlug`, `query`, `q` and `title`. The new names are there since phase 1 |
| Tests | `notes` | Old snake_case names |

### Renamed tool parameters

| Before | After | Tools |
| --- | --- | --- |
| `note_id` | `id` | `get_note`, `update_note`, `append_to_note`, `delete_note`, `restore_note` |
| `project_slug` | `projectSlug` | `list_notes`, `create_note`, `update_note` |
| `query` | `q` | `list_notes` |

A Custom GPT that uses these tools must import `/openapi.json` again.

`date` accepts a day or a date-time, so in `/openapi.json` it is an `anyOf` of two texts. The dashboard tool form must show it as an ordinary text input, and the brain's catalog must still say `string | null`.

## Internal callers

The CalDAV sync, the CLI and the MCP resource `toro://notes/recent` call `NoteService` directly (L2). Telegram has no buttons or commands for notes.

## Differences and decisions

| Input | REST today | Tool today | Decision |
| --- | --- | --- | --- |
| Any unknown field | Ignored | Ignored | Reject (C3) |
| Unknown `projectSlug` | 400 | Rejected | Reject |
| `projectSlug: null` on creation | No project | Rejected | No project. In project mode, reject it (P4). Absent still means the active project |
| `projectSlug: null` in an update | Another tag that names a project takes its place | Same | No project, see [clearing a project](#clearing-a-project) |
| Active project removed meanwhile | No project mode | The new note loses its project without a word, and the list is empty | Reject with "Unknown project. It may have been removed." The service checks it (D2) |
| `projectSlug: ""` | No project, or no filter | Active project, or no filter. An update rejects it | Reject. `null` clears |
| `notebook: null` | No notebook | Rejected | No notebook |
| `notebook: ""` in a create or an update | No notebook | No notebook | Reject. `null` clears |
| `notebook: ""` as a filter | Uncategorized | Uncategorized | Uncategorized |
| Any other `notebook` | A tag | A tag | A tag, see [notebooks](#notebooks) |
| Date as other text (`10 January 2030`), without an offset, or `""` | Accepted, in the time zone of the server. `""` clears | Same | Reject. `null` clears a date (C5) |
| Day that does not exist, such as `2030-02-31` | Saved | Saved | Reject |
| Impossible offset such as `+25:00` | 400 | Rejected | Reject |
| `limit` above 200 | Accepted up to 500, then 400 | Rejected | Accept up to 500. Models get at most 200 rows (C13) |
| `limit` absent | 100 rows | 30 rows, also through `/api/tools` | Keep both |
| Name of the search text | `q` | `query` | `q` (C11) |
| Neither title nor body | 400 | Rejected | Reject. The service decides, because it depends on two fields (C10) |
| Unknown note | 404 | Rejected | Same |
| Hashtags in the title | Kept as text | Kept as text, also for the brain | Same |

### Notebooks

A notebook is an older name for a tag, not a reference to something that must exist. A new name creates the tag, and a filter with an unused name finds nothing. So there is no unknown notebook to refuse (O7).

This also holds for `notes-project-<slug>`. A note keeps that value after its project is removed, and the app sends it back with every edit. Refusing it would make such a note impossible to edit on the phone (A2).

### Project mode

As before, a new note and a list belong to the active project, or to another one named with `projectSlug`. The tools that take an ID work on every note, and an update can take a note out of its project.

### Clearing a project

`selectCategories` links a note to the project that one of its tags names. Reminders had the same problem in phase 1, and notes follow the same decision:

- In an update, `null` means no project, whatever the tags say.
- A new note has no project to clear, so its tags can still choose one. The planner always sends `projectSlug: null` for "No project".
- The app and the phone sync send all tags with every edit. The same tags do not link a note without a project, so a new title does not undo the clearing. Different tags still choose the project.
- For the same reason, a note whose tag names a project that was registered later stays without it until its tags change or the project is chosen. Before, any edit from the app or the phone linked it.
- The planner leaves `projectSlug` out when a note without a project gets other tags, so they can still choose one.

## What must not change

- REST paths, status codes and response fields. `tests/note-rest.test.ts` holds the exact requests above and was written before the migration.
- Tool names, results, `kind` and exposure.
- What the CalDAV sync reads, writes and hashes. `NoteService` stays the only writer of notes.
