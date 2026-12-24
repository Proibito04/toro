# Toro engineering audit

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
