# Toro engineering audit

## Follow-up from `1cb54c5` on 24 December 2026

The capabilities and boundaries below still apply. The previous checkpoint left the bot and tool review interrupted and the integrated build and suite unverified. This pass starts from the committed changes, with a clean scoped working tree. It covers the Node service, shared HTTP endpoints, workers, CLI, dashboard, tests, scripts and documentation. Android is entirely outside the scope.

T3 reports Codex GPT-6.3 Astra (inherited ultra) with local file, shell, Git, test, Svelte diagnostics and orchestration tools. The requested parallel workers are Claude Code Opus 5.6 (effort xhigh) and Antigravity Gemini 4 Neon (thought level xhigh). Codex Astra supports xhigh for fallback. All three support cross-provider delegation. The session has local full access. Assignments permit scoped source edits, review and synthetic checks only. The provider inventory below distinguishes the other catalog entries from active workers. No live credentials or services are part of verification.

### T3 execution inventory

The session allowed local filesystem and command access with network capability. Worktrees separate files. The audit instructions restricted all agents to source, synthetic data and throwaway services. Reviews were read-only by assignment. These restrictions depend on agent behavior. This inventory comes from the session's T3 capabilities and completed task records.

| Agent | Model and reasoning used | Responsibilities and tools |
| --- | --- | --- |
| Codex | GPT-6.3 Astra, inherited ultra for orchestration, xhigh for review and fallback | T3 delegation, Git and patch review, shell, local files, SQLite, TypeScript, Svelte diagnostics, Vitest, Chromium and Radicale |
| Claude Code | Opus 5.6, xhigh | Local file reads and edits, shell, Git and focused tests in two worktrees |
| Antigravity (agy) | Gemini 4 Neon, xhigh | Local file reads and edits, shell, Git and focused tests in two worktrees |

The three active providers support cross-provider delegation. The catalog also identified the following alternatives. T3 abbreviated the Codex and Claude catalogs by five and ten models respectively.

- Codex lists low through xhigh plus max on Astra, Sol 6.2, Terra 6.1 and Luna 6. Astra, Sol and Terra also expose ultra. Astra includes persistent.
- Claude lists low through xhigh, max and ultrathink on Opus and Sonnet 5.6 and 5.5, Fable 5.2 and Haiku 5.5. Mythos 5.2 and 5.1 list default and low through max.
- Antigravity lists low through xhigh on Neon, Helium and Hydrogen, and low through high on Carbon and its Claude 5.5 options. Its two Gemini Pro Orchestrator variants have no advertised reasoning selector.
- Grok Build, OpenCode, fx, Kiro, Muse Code and Pi were unavailable for child tasks. These capabilities describe the engineering session. Toro's own runtime providers depend on local configuration.

### Milestones

1. Reproduce the baseline on tracked sources with clean environment, disposable home, database, browser profiles and loopback DAV.
2. Revisit the bot, tool and integration changes. Review persistence, service lifetimes, worker recovery, approval boundaries, dashboard and build tooling by subsystem.
3. Record focused regressions, compare repeatable measurements and run the complete checks and production builds on the integrated sources.

### Follow-up checkpoints

T3 prepared isolated worktrees from `1cb54c5` for the bot and tools, automation, messaging and personal services, and developer integrations. All builds here use fresh source copies with local dependency trees, a reset environment, temporary HOME and file paths, Codex socket and T3 discovery disabled, disposable Radicale and browser test profiles. The initial `npm run check` passed 2,079 tests in 143 files with zero Svelte errors or warnings. The earlier baseline below uses a different revision.

- **Run supervision.** A synthetic failed submission followed by 1,000 browser events used to expose Retry and lose evidence of partial success. Older decisive outcomes now survive the display window. Ordinary queued, waiting and successful cards fetch the checkpoint and latest sequence instead of materializing up to 1,000 events. The 80 supervision tests passed. Detailed timelines and active-run diagnostics still cost more than compact cards. Retention cannot reconstruct events already pruned.
- **Proposals and dashboard.** A failed second insert left a pending first proposal. A subscriber saw an unavailable T3 prompt before its in-memory handler existed. The review dialog stayed open after another proposal changed. All three regressions failed before the fixes. Batch inserts now commit and notify together, group assignment uses one statement, and T3 publishes the preview only when available. Group confirmations track every version and display partial delivery failures. The 88 focused tests passed, including Chromium. A committed group decision still cannot guarantee atomic delivery across external systems.
- **Context and project search.** The API fallback and the registry now reuse SQL scope, exclusion and recency filtering. A qualifying summary behind 5,000 newer unrelated conversations used to disappear. A search with 101 matching chats now prepares one project-link query instead of 101. Fuzzy name ranking still evaluates up to 5,000 candidates per source. The 38 focused tests passed.
- **Process and HTTP boundaries.** Closing the client's stdin left the stdio process alive with its upstream worker. A process test now checks the worker receives EOF and Toro exits cleanly. The cleanup path shares ordered shutdown with the daemon. Authenticated decisions use a common header check. Legacy query credentials remain available where already supported. Overlapping health checks share a single provider probe and public failures omit private diagnostics. The 12 MCP and lifecycle checks and 118 API and authorization checks passed. Focused test counts overlap.
- **Sessions, configuration and OAuth.** A delayed 401 previously ended a newer dashboard session. A browser regression now signs in again while the old request is still in flight. Vitest ignores local dotenv files and disables session discovery. Normal CLI invocations still read dotenv. CLI usage errors return through cleanup, and Telegram codes and passwords use a hidden prompt. OAuth grants and denials set no-store and no-referrer. Client deletion uses the existing SQLite cascade so a failed deletion leaves valid tokens intact. The browser checks and 63 CLI, OAuth, T3 and supervision checks passed.
- **Cross-interface checks.** An owner retry request through the automation REST API returned 202 even when the supervision UI refused to repeat an unverified submission. The API now returns 409. Ordinary retries and approvals still pass. The 93 focused checks included the owner API, supervision, messaging and approval queue.
- **Chat lists.** Cached WhatsApp, cached Telegram and connected Telegram listings now each fetch project slugs in one query. Three synthetic lists used eight queries before and three after. Tracked-chat discovery filters out untracked and excluded rows before applying the limit, including in MCP, the bot and message search. A valid MCP resource previously disappeared behind 100 unrelated rows. All 38 focused checks passed.
- **MCP lifecycle.** A worker writing 1 MiB to stderr before initialization previously stalled because its pipe was never drained. The hub discards that output and keeps protocol traffic on stdout. A shutdown concurrent with reload used to leave a worker connected. Discovery and disconnects are serialized. Settings with tokens are replaced atomically with owner-only permissions, retaining any symlink to the file.

- **Telegram and tools.** A proposal created indirectly by another tool in the same model turn, or edited during inference, used to be executable immediately. Conversational decisions now check proposal versions captured before inference. Telegram disarms an edit after a failed prompt or a topic-local cancellation. Literal drafts survive Markdown punctuation, and long redraws send the whole message before displaying a keyboard. A shortened Jobs preview opens the full proposal, including when tapped on a previously pinned dashboard. Short, unchanged proposals retain direct approval. The bot, Jobs and card suites passed 53 checks.
- **Upstream integrations.** MCP discovery uses at most three concurrent connections and keeps configuration order. Late connections cannot overwrite a newer generation. Codex and Git child processes share cancellation and cleanup, including pre-aborted requests. A failed repository probe blocks a requested isolated checkout. T3 preserves its event position during temporary failures, releases subscriptions on sign-out and drains on shutdown. Malformed provider output can no longer become a successful turn. The developer integration pass included 113 focused tests.
- **Workflow and login recovery.** Pending delivery state is reconciled with owner decisions before a repeat proposal. A second run cannot close the first run's approval while its worker is still recording the wait. Recovery writes commit together, notification failures back off, and one bad record cannot block the others. Login cleanup releases the browser even when SQLite is unavailable. Deferred login rows survive inconclusive lookups. Browser downloads use the shared private file writer. A failed rename removes its partial file. Staged file cleanup now obtains terminal and archived flags in the initial query. Six targeted suites passed 184 checks.
- **Messages, alerts and email.** New questions arriving during classification get a subsequent evaluation when the first window closes silently. Rebuilds skip covered reminders and late answers suppress stale reply alerts. Sent-message echoes retain their approval attribution. History import isolates failed messages. Retention and reclassification keep reply context and its deduplication hash together. A reused mailbox UID with a different Message-ID no longer inherits the old cache and intake state. Plain text parsing skips unused HTML generation. Garmin track reduction keeps endpoints and distributes points over repeated laps.
- **DAV and recurrence.** Unchanged ETags avoid parsing. Two changed items among five notes and five tasks required two parses. A malformed remote date on a linked item leaves the local date and ETag intact, while explicitly removing the property clears the date. Existing UTC series retain their exclusions across a clock change. New recurring events preserve local time for supported server zones. Monthly reminders carry the intended day through a short month and a process restart. An additive, nullable SQLite column and reset trigger keep this state internal. Catch-up jumps directly to the current period, removing the 1,000-iteration cutoff. The joint service and recovery selection passed 200 tests.
- **Upgrade rehearsal.** A synthetic file created by `1cb54c5` was reopened twice with the integrated code. Messages, summaries, reminders, grouped proposals and approval versions compared equal. A stale group decision left both items pending. A valid rejection settled both. A reminder due on 31 January moved to 28 February and 31 March at the same local hour. SQLite integrity and foreign-key checks passed.

### Review and scope

Claude Code covered Telegram, the tool registry, MCP, messaging, mail, calendar and personal services. Antigravity covered developer integrations and the automation runtime, including all 110 automation source files outside supervision. Codex handled supervision, shared persistence, API and dashboard boundaries, CLI, startup, shutdown, scripts, documentation, integration and verification. Four independent Codex xhigh reviews examined the worker changes. Two Codex xhigh follow-ups addressed prompt and card behavior and monthly recurrence in the shared checkout. The four isolated source patches were reviewed before integration. Parent changes were checked against the baseline, caller contracts and regression cases.

Review discarded a proposed hard-link then unlink implementation for file moves because a crash could strand both paths or a replacement could be deleted. Workspace renames retain the existing destination check and atomic rename. Extra rejection handlers around races were omitted where the race already observes late rejections. Changes preserve the existing public routes, versioned decisions, workflow-owner controls and approval types. The intentional refusal of unsafe retries and additional review of abbreviated proposals are described above.

The worker copies initially lacked some dashboard or browser dependencies, and a long temporary socket path broke Codex fixtures. The integrated checks use short temporary paths, both dependency trees, Chromium under Xvfb and a dedicated loopback Radicale instance. The non-Android suite includes server-side shared API contract tests. No Android checkout content, build or application tests were used.

### Verification and measurements

The final isolated `npm run check` passed **2,207 tests in all 148 files**, with zero skipped, in 243.27 seconds of Vitest time. The baseline was 2,079 in 143 files, a net increase of 128 tests. Focused counts above overlap. TypeScript, the additional unused-local and unused-parameter checks, and Svelte diagnostics passed with zero errors or warnings. `npm run build` compiled the Node service and static dashboard. The compiled CLI listed projects against an empty in-memory database. Compiled stdio MCP accepted an initialize request and exited cleanly on EOF.

Verification used a clean environment with temporary home, database, mail, browser and DAV storage. All 655 selected source, test, documentation and build inputs matched the checkout byte for byte. One preliminary integrated run encountered a temporary storage quota while creating an additional dependency copy. It recorded SQLite and DAV write errors, a failed suite load and a browser timeout. Removing obsolete test copies restored capacity. The 19 tests in the three affected files passed sequentially, then all three files passed in the full rerun. No test or timeout was relaxed.

The same [benchmark script](scripts/bench-storage.mjs) ran against the baseline and the integrated code on an x86-64 development host with Node 22.23.1. All fixtures were synthetic and in memory. The comparison alternated three invocations per revision after verification, taking the middle of the three medians. Each invocation warmed up once, then timed 15 samples per operation, or five for deletes.

| Median server time | `1cb54c5` | Integrated | Interpretation |
| --- | ---: | ---: | --- |
| Search 100 linked chats with 4 KiB summaries | 10.31 ms | 0.50 ms | 95.2% less time |
| List 20 successful runs with 1,000 browser events each | 13.55 ms | 1.25 ms | 90.8% less time |
| Describe 100 monitored chats | 1.15 ms | 1.13 ms | Within run-to-run variation |
| Delete 250 of 5,000 messages | 2.89 ms | 2.91 ms | Within run-to-run variation |

The direct query counts and smaller result sets are the evidence relevant to Pi 5. Absolute host timings exclude disk latency, network calls and client rendering.

### Remaining limitations

- The development host cannot establish Pi 5 latency, storage wear or peak browser memory. Browser tests use local pages. Messaging, AI, Garmin and remote development providers use fixtures. No production data, push or deployment was involved.
- External delivery can succeed before a receipt is saved. Uncertain actions stay subject to owner review. Previously lost monthly schedule days and pruned run history cannot be reconstructed. Calendar time-zone synthesis requires a stable annual rule and cannot anticipate legislation.
- Private workspace renames assume no unrelated process creates the destination between the check and the move. Some full mail and style exports, broad fuzzy searches and conversational approval version snapshots scale with their respective candidate sets. OAuth scopes remain coarse. The Telegram controller and tool registry still concentrate several independent responsibilities.

## Historical audit from `1756eff0`

The following record describes the earlier revision and its stopping point. Current review, integration, test status and remaining limitations are above.

## Baseline and boundaries

Local revision `1756eff0`, 24 December 2026. Scope covers the server, tools, dashboard, scripts, examples and tests. Android is excluded. No production configuration, data, sessions, accounts, remote servers, pushes or deployments are needed. Test with disposable storage, synthetic identities and loopback fixtures. Keep existing API shapes, approval transitions and stored records compatible.

### What Toro already does

- `src/index.ts` wires a single-user Node 22 process. Fastify serves the static SvelteKit dashboard, REST, tool schemas and HTTP MCP. The stdio MCP process, admin CLI and calendar migration are separate entry points. The tool registry and service layer are shared across interfaces. The Telegram control bot includes project, alert, reminder and workflow boards.
- SQLite via better-sqlite3 and Drizzle stores settings, conversations, memory, notes, tasks, alerts, projects, drafts, jobs and automation state. File databases enable WAL, a busy timeout and foreign keys. Startup runs migrations. Full-text indexes support search. Attachments and browser profiles also live on disk.
- Telegram, WhatsApp and email ingestion feed triage, chat context, attention rules, reply drafts, writing-style assistance and retention. Optional services include CalDAV notes, tasks and calendars, CardDAV contacts, Garmin reads, Codex project work, T3 event tracking, ChatGPT handoffs and upstream MCP tools.
- Scheduled work, mail rules, workflow revisions, simulation, private files and browser tasks share durable state. The browser subsystem includes learning, navigation, live supervision, owner takeover and recovery. Configuration controls availability. Owners review consequential actions. MCP proposals, operator decisions and reviewed workflow policies have different authority.

### Constraints at entry

The service assumes a trusted private network and one owner. API key and OAuth configuration matter, and dashboard sessions are in memory. Stored content may be sensitive. External effects cannot in general be rolled back after a crash. Synchronous SQLite work competes with the event loop. Browser processes and concurrent compilation are expensive on small machines. Pi checks already use flock and serial Vitest files. The 5,108-line Telegram controller and 2,473-line tool registry concentrate many responsibilities. The dashboard needs a build before integration tests. Live DAV and browser coverage depends on local prerequisites.

### Execution inventory

T3 reported the following enabled providers for this run. The catalog is a snapshot, not a requirement for using Toro.

| Provider | Selected model and reasoning | Role and tools |
| --- | --- | --- |
| Codex | GPT-6.3 Astra, inherited ultra, supports xhigh | Orchestration through T3, local shell, patching, Git, testing, Svelte diagnostics, integration and fallback |
| Claude Code | Opus 5.6, effort xhigh | Parallel implementation and regression checks |
| Antigravity (agy) | Gemini 4 Neon, thought level xhigh | Parallel implementation and regression checks |

T3 permits cross-provider children for all three. Codex has full local access. Child scope is restricted by assignment to isolated source changes and synthetic tests. T3 lists Sonnet, earlier Opus, Haiku, Fable and Mythos variants, other Gemini models and other GPT-6 variants. Grok Build, OpenCode, fx, Kiro, Muse and Pi are disabled. Provider availability does not grant Toro access to those models or to any account.

## Milestones

1. Inventory, establish baseline and isolate builds.
2. Review persistence, API boundaries, lifecycle and integrations.
3. Review automation, workflows, browser resources, bot, tools and dashboard.
4. Integrate reviewed changes, run checks and builds, measure and record residual risks.

## Verified changes

The T3 parent is attached to a different project and could not prepare worktrees for this checkout. Parallel work uses separate file ownership. Builds run on a tracked-source copy with a clean environment, temporary home and storage, disconnected agent sockets, test Chromium profiles and a disposable loopback Radicale instance.

### Reminders and persistence

- Two new regressions failed on the baseline. A slow notification allowed a second poll and four stale notifications. A failed next-occurrence insert left the first occurrence completed. The scheduler now claims the pending due time with one conditional update. Recurrence, completion and transfer of the calendar identity share a transaction. The 30-test selection passed, including live calendar sync. Delivery failure after the claim still requires operator attention to avoid duplicate sends.
- Project links now join their projects and optional conversations. The monitor loads the latest indexed runs together and prepares three statements for a ten-chat view that previously prepared 35. Draining a queue uses a join and a write transaction instead of duplicating every ID in parameter lists. Single-link dispatch no longer loads every project.
- Search results now apply note filters before limiting. A test with 501 higher-ranked notes previously missed a match. Removed the second sort and ID array. Closing a failed database bootstrap releases its handle.
- Message and email retention previously scanned FTS text for every deleted ID. Startup builds ID-to-document lookups from the existing FTS rows once in a write transaction. Inserts and changes maintain these lookups in the same transaction. This adds disk space proportional to the number of indexed messages and emails and a one-time scan on upgrade. There is no rewrite of message bodies or mail. Tests exercise old rowids, repeat startup, rollback, edits, VACUUM and cascading deletes.

Run `node --import tsx scripts/bench-storage.mjs` on a development machine for the synthetic in-memory benchmark. The harness warms up once, takes 15 monitor samples and 5 deletion samples, and rolls back each deletion. Absolute times depend on the machine and other work.

### Sessions, chat history and approvals

- OAuth code exchange and refresh rotation issue both tokens in the transaction that consumes the grant. Tests inject a storage failure, verify rollback and check replay revocation. A refresh cannot add scope or replace a bound resource. Listing clients aggregates active tokens in one query.
- The dashboard uses the last hop supplied by a trusted local proxy for failed-login limits and the socket peer on direct TLS. Unmounting after expiry clears cached builders and invalidates late responses before a new sign-in. A Chromium regression covers unsaved text, expiry and signing in again.
- Message writes and conversation timestamps commit together. Exclusion defers file cleanup until the database commits. Triage, attention and context work recheck state after waits. Clearing, ignoring, unlinking, answering or editing a chat while a model is working must not resurrect stale results. Context listing now filters and counts in SQLite. A sweep loads at most 24 due chats and the latest 80 messages per chat.
- The job tracker now assigns stable step handles across its rolling 12-step history. Approving, refusing or expiring a T3 proposal releases its in-memory handler and timer. Delayed email drafts retain ordering state only while requests overlap. Owner review, action versions and dedicated workflow approvals remain in place.
- The daemon attempts each shutdown step in order and reports a nonzero exit on failure. New database and attachment directories are owner-only. Attachment listing uses one file metadata read per entry, skips links and tolerates a disappearing file. Existing file permissions are unchanged.

### Workflows and browser supervision

- The engine pins the prior outputs in `automation_run_baselines` with the initial checklist. A pause, error retry or crash retains the same comparison. A delayed older run cannot replace a newer snapshot. The comparison action reuses the loaded map, including raw keys that differ from output names. Existing snapshot accessors remain available.
- The successful step, snapshot and remaining skips for an early stop are atomic. Tests interrupt and resume runs, check `steps.` references, and exercise both empty and overlapping baselines. Terminal baseline copies are pruned on subsequent starts. Retryable failures retain their copies.
- Completing one learning request no longer clears another automation's pending request. The classification schema now requires every declared field. Supervision takes one active-job snapshot for a whole list or tick and skips browser checks irrelevant to finished runs. The evidence needed for retry and owner controls remains available.
- Review included workflow authoring, templates, action contracts, revision checks, delivery, recovery, queues and scheduling, file handling, browser isolation, login, learning, navigation, provider tasks, live views and operator takeover. Tests use synthetic services, recorded inputs and local browser pages.

### Mail, messaging and personal services

- Live IMAP polling remains bounded. Full manual sync still requests the whole message because a MIME text part can follow a large attachment. Invalid envelope dates fall back to the received date. SMTP transports and abort listeners are released. Read-flag bookkeeping is pruned. Replacement accounts cannot inherit a password link by reusing a slug. Listener shutdown stops queued work and clears timers.
- WhatsApp reconnects back off after repeated failures and ignore superseded connection updates. Pending media downloads recheck that the message still exists. Telegram user login releases a failed connection, and name matching respects username boundaries.
- DAV requests and redirects stay on the configured origin. Calendar and contact operations share file validation. Notes and tasks use normalized path indexes during sync, coalesce rapid edits and retry conflicting ETags. Renamed tasks can relink by their embedded identity. A partial contact rename preserves the rest of the name. The integration checks used disposable Radicale collections.
- Garmin reads share concurrent token renewal, enforce a binary download limit while streaming and check archive bounds. Tests cover oversized responses, stale cache entries, incomplete splits and pace rounding. No external account was required.

The [integration guide](docs/integrations.md) replaces missing setup references in both READMEs. It separates private access and account setup from isolated tests.

### Integration checkpoint at the requested stop

The tool and bot pass covered MCP discovery, transport cleanup, duplicate names, project scoping, cancellation, draft previews, reminder input, T3 event handling and style imports. Both external agents used local file and shell tools, TypeScript and Vitest. The last Claude pass was stopped before handoff. Its edits remain for final review. The original MCP configuration methods were restored for compatibility. Unknown project names now fail instead of silently querying or writing global memories and goals. Email password links also check the mail endpoints, including changes during login verification.

| Synthetic median on x86-64, Node 22.23.1 | Baseline | Updated |
| --- | ---: | ---: |
| Describe 100 monitored chats | 26.95 ms | 1.06 ms |
| Delete 250 of 5,000 messages in memory | 252.03 ms | 2.96 ms |

These are development-host samples, not measurements on a Raspberry Pi 5. The untouched baseline passed all 2,004 tests in 136 files. Focused integration runs passed, including 123 workflow and integration tests, 120 supervision and tool tests and 55 final API, email, triage and Garmin checks. These selections overlap. The server typecheck and production builds succeeded, with zero Svelte errors or warnings. The full modified suite was stopped on request. The final API, credential and compatibility edits still need a clean repeat of the builds and full suite. No release or deployment was performed.

### Remaining work and limits

Finish reviewing the interrupted bot and tool pass and run `npm run check` and `npm run build` on a fresh isolated copy with disposable DAV. Test upgrade costs and storage on Pi hardware. Existing runs that predate baseline capture cannot reconstruct overwritten snapshots. Failed runs can still write partial snapshots. Supervision still reads up to 1,000 events per card. Large mail, export and browser workloads need real hardware profiling. Live provider and account behavior was simulated. OAuth scopes do not provide per-tool authorization. The large bot and registry still merit gradual extraction.
