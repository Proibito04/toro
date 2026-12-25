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

The CalDAV sync, the CLI and the MCP resource `toro://notes/recent` call `NoteService` directly (L2). None of them passes a project ID, so the project check of the service never runs for them. Telegram has no buttons or commands for notes, and no approval handler or `/api/mobile` route uses them.

## Differences and decisions

| Input | REST today | Tool today | Decision |
| --- | --- | --- | --- |
| Any unknown field | Ignored | Ignored | Reject (C3) |
| Unknown `projectSlug` | 400 | Rejected | Reject |
| `projectSlug: null` on creation | No project | Rejected | No project. In project mode, reject it (P4). Absent still means the active project |
| `projectSlug: null` in an update | A tag that names a project takes its place | Same | Keep. Open owner decision, see [clearing a project](#clearing-a-project) |
| Active project removed meanwhile | No project mode | The new note loses its project without a word, and the list is empty | Reject with "Unknown project. It may have been removed." The service checks it (D2) |
| `projectSlug: ""` | No project, or no filter | Active project, or no filter. An update rejects it | Reject. `null` clears |
| `notebook: null` | No notebook | Rejected | No notebook |
| `notebook: ""` in a create or an update | No notebook | No notebook | Reject. `null` clears |
| `notebook: ""` as a filter | Uncategorized | Uncategorized | Uncategorized |
| `notebook: "Toro Notes"` or `"Senza categoria"`, in any case, also as a filter | Uncategorized | Uncategorized | Same: the catalog reads both as no notebook |
| Any other `notebook` | A tag | A tag | A tag, see [notebooks](#notebooks) |
| Date as other text (`10 January 2030`), without an offset, or `""` | Accepted, in the time zone of the server. `""` clears | Same | Reject. `null` clears a date (C5) |
| `date: null` on creation | No date | Rejected | No date |
| Day that does not exist, such as `2030-02-31` | Saved | Saved | Reject |
| Impossible offset such as `+25:00` | 400 | Rejected | Reject |
| `limit` above 200 | Accepted up to 500, then 400 | Rejected | Accept up to 500. Models get at most 200 rows (C13) |
| `limit` absent | 100 rows | 30 rows, also through `/api/tools` | Keep both |
| Name of the search text | `q` | `query` | `q` (C11) |
| Neither title nor body | 400 | Rejected | Reject. The service decides, because it depends on two fields (C10) |
| Unknown note | 404 | Rejected | Same |
| Empty note ID, such as `/api/notes/` | 404 | Rejected | Same. Tools now say "Note not found", and `/openapi.json` no longer asks for one character |
| `null` as the body of an update or a restore | Read as `{}` | Not possible | Reject, see [stricter input](#stricter-input) |
| A list, a text or a number as the body of a restore | Ignored | Not possible | Reject |
| Hashtags in the title | Kept as text | Kept as text, also for the brain | Same |

### Stricter input

**Open decision for the owner.** These REST requests used to succeed and now get a 400. No known caller sends them:

- unknown fields
- `projectSlug: ""`, and `notebook: ""` in a create or an update
- a date that is empty, other text, without an offset or for a day that does not exist
- `null` as the body of an update or a restore, and any other JSON that is not an object as the body of a restore

### Notebooks

A notebook is an older name for a tag, not a reference to something that must exist. A new name creates the tag, and a filter with an unused name finds nothing. So there is no unknown notebook to refuse (O7).

This also holds for `notes-project-<slug>`. A note keeps that value after its project is removed, and the app sends it back with every edit. Refusing it would make such a note impossible to edit on the phone (A2).

### Project mode

As before, a new note and a list belong to the active project, or to another one named with `projectSlug`. The tools that take an ID work on every note, and an update can take a note out of its project.

### Rejected input in errors

Validation errors do not repeat what was refused, because it can be private text (E5). REST and `ToolRegistry.invoke` give the path, what was expected and the allowed fields. An unknown `projectSlug` is repeated only when it looks like one: up to 32 letters, digits, `_` or `-`. "Note not found" repeats the ID, only in the answer to the caller. The HTTP log keeps the kind of an expected failure, its status and the route, never its message or the URL.

**Open minor point for the owner, for notes and reminders together.** The MCP SDK checks the input before `invoke`, and its text still names unknown keys and rejected enum values. Only the client that sent them gets that text, and Toro does not log it. Messages of our own in each contract, on `.strict()` and on every enum, would remove it without another schema. This phase does not add them: the reminder contracts, which are already accepted, behave the same, and a client would no longer see which field it misspelled.

### Clearing a project

**Open decision for the owner.** This phase did not change the behaviour below. Commit `cc7a337` changes it and was reverted, because the owner has not approved it.

What notes do today: when an edit contains tags, `notebook` or `projectSlug`, `selectCategories` chooses the project again from the tags. A named project always wins.

- `projectSlug: null` alone removes the project and its tag. If exactly one other tag names a project, the note moves to that project. If several do, it has none.
- `projectSlug: null` with tags: the tags decide. The tag of the current project keeps the note in it.
- Unchanged tags link a note that has no project, if exactly one of them names one. For example, the project was registered after the note was written. The app and the phone sync send all tags with every edit, and the planner sends them with `projectSlug: null`. So any edit there links the note, even a new title or "No project".
- An edit with only a title, a text or a date does not touch the project.

How [reminders](reminders-migration.md#clearing-a-project) differ since phase 1: in an update, `null` always means no project. The same categories from the phone sync do not link a project again. In an update from any other caller they still do.

What `cc7a337` would change for notes:

- In an update, `null` always means no project, whatever the tags say.
- Unchanged tags no longer link a note that has no project, for every caller. That goes further than reminders, because Android sends all tags with every edit of a note.
- **Edits from the phone sync give another result.** A note tagged with a project that was registered later stays without it until its tags change or the project is chosen. Today the next edit on the phone links it. The sync code, the synced fields and the stored hash stay the same.
- The planner leaves `projectSlug` out when a note without a project gets other tags, so they can still choose one.
- New notes and different tags still choose the project, as today.

To apply it: `git cherry-pick cc7a337`, which includes its tests and the line in the reminders record. Then update this section, the `projectSlug: null` row above, the descriptions of `projectSlug` and `update_note`, and one test in `tests/personal-data.test.ts`: "links a note to a project registered after it when only its text changes on the phone" must then expect no project.

## What must not change

- REST paths, status codes and response fields. `tests/note-rest.test.ts` holds the exact requests above and was written before the migration.
- Tool names, results, `kind` and exposure.
- What the CalDAV sync reads, writes and hashes. `NoteService` stays the only writer of notes.
