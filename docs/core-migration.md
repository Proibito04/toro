# Core migration: what each entry point starts and stops

Record for phase 2 of the [architecture rules](architecture.md#11-migration-plan). It describes the code at `afb9d34`, before `src/core.ts` existed. "Today" always means that commit. `tests/entry-points.test.ts` runs the three real entry points with recorded stand-ins and was written against that code, so it proves the orders below.

Phase 2 changes who builds the services, not what runs. Where today's behaviour does not fit rule M2, it stays and is listed under [open decisions](#open-decisions-for-the-owner).

## The daemon: `src/index.ts`

### What it creates

In this order: configuration, logger, database, job tracker, the services of `createCoreServices`, then triage, attention, importance rules, style services, chat contexts, email listener, retention, Telegram account, WhatsApp, links, OAuth and MCP hub. Importance rules, style services, chat contexts, links and the hub also exist in stdio, see below. After the hub has connected it builds the rest: attachments, T3, project mode, reminder categories, the reminder sync, `NoteService` and `NotebookCatalog`, the note sync, Garmin, status, automations, tool registry, brain, Telegram bot, push, scheduler and API server.

Reminder operations are built twice without Telegram, by the REST routes and by the tool registry. The reminder board that the bot creates when it starts builds them a third time, and every tap on a button of an older reminder ping once more. Note operations are built twice, for REST and for the tool registry.

### Start order

| Step | Service | Waits for it | When its start fails |
| --- | --- | --- | --- |
| 1 | `senderContacts`, only with `CALDAV_*`. Starts inside `createCoreServices`, before the conversation and memory services exist | No | Startup fails |
| 2 | `mcp` (the hub), before the automations and the tool registry are built | Yes | Startup fails. The hub itself logs an unreadable file or an unreachable server and goes on |
| 3 | `api`: listens, then marks approved actions that a restart interrupted. Until that is done, every request gets a 503 | Yes | Startup fails. When only the marking fails, the API server is closed first |
| 4 | `telegramBot`, then a check every second that sends the notice about interrupted actions once the bot is connected | Yes | Logged, startup goes on |
| 5 | `telegramUser` | Yes | Logged, startup goes on |
| 6 | `whatsapp` | Yes | Logged, startup goes on |
| 7 | `t3Watcher`, `push`, `scheduler`, `automations`, `reminderTasks`, `notes`, `triage`, `attention`, `chatContext`, `email`, `retention`, `humanizer`, in one go | No | Startup fails |

`davWatcher` has no start of its own. The first phone sync that starts also starts it. `t3Watcher`, `push`, `automations`, both syncs and `davWatcher` exist only when they are configured. Automations that cannot be built are logged and left out.

### Stop order

`senderContacts`, `push`, `scheduler`, `reminderTasks`, `notes`, `davWatcher`, `triage`, `attention`, `chatContext`, `email`, `retention`, `humanizer`, `automations`, `t3Watcher`, `mcp`, `whatsapp`, `telegramUser`, `telegramBot`, `api`, `database`.

The timer of the notice is cleared before the first of them.

## MCP over stdio: `src/mcp-stdio.ts`

It creates configuration, a logger that writes to stderr, database, the services of `createCoreServices`, importance rules, chat contexts, hub, links, notes, style services, tool registry and MCP server. Chat contexts are only read and updated on request: their timer is never started.

| | Order |
| --- | --- |
| Start | `senderContacts` (inside `createCoreServices`), `hub` (waits), `server` (waits: it connects to stdin and stdout) |
| Stop | `senderContacts`, `server`, `hub`, `database` |

## The CLI: `src/cli.ts`

Every command creates configuration, a logger that shows warnings, database, the services of `createCoreServices` without the calendar, the address book and the configured email retention, the triage queue, the approval handlers, the Telegram account and WhatsApp. It starts none of them. Then:

| Commands | Creates | Starts |
| --- | --- | --- |
| `project`, `link`, `codex share`, `email`, `whatsapp chats` | Nothing more | Nothing |
| `telegram chats`, `telegram sync` | Nothing more | The Telegram account |
| `telegram login` | A Telegram client of its own, closed by the command | That client |
| `whatsapp login` | Nothing more | The WhatsApp login |
| `caldav`, `contacts`, `tasks sync`, `notes sync` | Calendar and address book. The two syncs also create their sync service, and `notes sync` a `NoteService` | One sync, without its timer |
| `t3`, `push test`, `oauth`, `mcp` | The one service that they use. `mcp` only edits the configuration file | Nothing |
| `style` | The style services | Nothing |
| `mcp-cmd`, help | Nothing more | Nothing |

Stop order, also after an error or wrong arguments: `telegram`, `whatsapp`, `database`.

## Signals, exit codes and time limits

| | Daemon | stdio | CLI |
| --- | --- | --- | --- |
| Stops on | SIGINT, SIGTERM | SIGINT, SIGTERM, the end of stdin or an error on it | The end of the command |
| Listens to signals from | The end of startup | Just before the server connects | Never |
| An earlier signal | Ends the process at once. Nothing is stopped and the database is not closed | The same | The same, at any time |
| A second signal while stopping | Ignored | Ignored | Ends the process |
| Exit code | 0, or 1 when a stop failed | The same | 0, or 1 when the command or a stop failed |
| Start fails halfway | "Fatal startup error:" on stderr, exit code 1. Nothing is stopped and the database is not closed | "Fatal MCP stdio error:", the same | Before the command runs: the error, exit code 1, database not closed. During the command: everything is stopped first |
| Time limit for stopping | None | None | None |

After a crash or a signal during startup, SQLite recovers the database from its write-ahead log at the next start.

## Compared with M2

| Rule | Daemon | stdio | CLI |
| --- | --- | --- | --- |
| Stops in the reverse of the start order | **No**, decision 1 | **No**, decision 1 | Yes, nothing is started in a fixed order |
| Stops one after the other | Yes | Yes | Yes |
| A failing stop is logged and prevents neither the next one nor `database.close()` | Yes | Yes | Yes |
| The database closes last | Yes | Yes | Yes |

`davWatcher` has a place in the list but no fixed moment. It opens when the first phone sync subscribes to it, during the start of `reminderTasks` or `notes`, and closes by itself when the last one unsubscribes, during their stop. Its explicit stop comes right after both syncs, as M2 asks, and then finds nothing left to close. It still comes before the stops of `triage`, `attention`, `chatContext`, `email`, `retention` and `humanizer`, which start later. That is part of decision 1.

`shutdownServices` waits for each stop. Only inside one service do several things stop together: the connections of the hub, and the dispatcher and approvals of the automations.

## What phase 2 changed

`createCore(config, database)` in `src/core.ts` wraps `createCoreServices` and adds `ReminderListCatalog`, `NoteService` and the reminder and note operations. All three entry points call it. REST, the tool registry and the bot receive the operations from it and no longer build their own. `tests/architecture.test.ts` refuses any other caller of the factories.

Each entry point has one list of `{ name, start, stop }` in start order. `waits: true` marks the starts that the next service waits for, the ones with "Yes" above. A start that returns a promise without that mark does not compile. `startServices` and `stopServices` run the list, and `stopServices` hands the stops to `shutdownServices`. The daemon and stdio also have a `STOP_ORDER`, which keeps the order recorded above and is the only place that departs from M2. The daemon and stdio start their list in parts, because the automations and the tools are built after the hub has connected. The CLI never starts its list as a whole: `telegram chats` and `telegram sync` run the start of `telegram` themselves, after they have checked their arguments, and use its result.

Nothing changes for the owner or for a client: the same tests of the orders above pass on the code before and after it. Two details are different inside:

- `createCoreServices` no longer starts `senderContacts` (M1). The daemon and stdio start it as the first part of their list, right after `createCore` and before they build anything of their own. So it still runs when a later step of the startup fails, and when it fails itself, nothing else has been created. The one difference is that the services of `createCore` now exist before it starts. Their constructors start nothing. Only the one of `ApprovalService` writes: it creates its tables and indexes when they are missing, as on a fresh database. It did that before this start already.
- The CLI also builds the note service and the operations, which neither start nor write anything.

## Open decisions for the owner

1. **Stop order.** M2 asks for the reverse of the start order. The daemon differs in three ways, stdio only in the first one:
   - `senderContacts` starts first and also stops first.
   - `push`, `scheduler`, `reminderTasks`, `notes`, `triage`, `attention`, `chatContext`, `email`, `retention` and `humanizer` stop in the order in which they started. `davWatcher` stops after the two syncs, but before the six that follow them. `push` and `scheduler` also stop before `automations`, which started after them.
   - `mcp` stops before `whatsapp`, `telegramUser`, `telegramBot` and `api`, although it started before them. For a moment the bot and the API still accept requests that can no longer reach the tools of the hub.

   The reverse order would fix the last point and looks safe for the others, because most of these stops only clear a timer. It changes behaviour, so this phase keeps today's order. To change it, stop passing `STOP_ORDER` to `stopServices`.
2. **A stop that never ends.** M2 speaks of a stop that fails. One that hangs blocks all later ones, `database.close()` and the exit, and a second signal does not help. A time limit for each stop would solve it.
3. **Startup that fails or is interrupted.** Nothing that already runs is stopped and the database is not closed. M2 does not cover this case.
