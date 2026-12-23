# Toro automations

Baseline `0d496ed` on `t3/develop`. Development and synthetic data only. No deployment, live sign-in, sending or payments. The daemon, browser and new configurations stay off by default. Configuration mode defaults to preview.

## Milestones

- [x] M0 Audit, pin compatible libraries, verify native SQLite, cross-process queue and clock, freeze contracts
- [x] M1 Trusted registry, migrations, revisions, logical runs, attempts and outbox
- [x] M2 Liteque delivery, fencing, retries, cancellation and restart
- [x] M3 Calendar, example and transactional mail intake
- [ ] M4 Optional Pi browser, fixture, preflight and private Android login
- [x] M5 Invoice validation, deduplication, archive and approval reconciliation
- [x] M6 Telegram, REST, MCP and jobs
- [ ] M7 Integrated tests, operator guide, Android build and smoke instructions
- [x] M8 Accounting design only in docs/accounting-design.md

## Evidence

- Ubuntu 26.04 x86_64, Node 22.23.1. System Bun 1.3.14 rejected lockfile v2. Used a temporary Bun 1.5.0 installation. Original frozen install and `npm run check` passed (386 tests, 5 skipped).
- Pinned better-sqlite3 13.2.0, Liteque 0.10.0 (private Zod 4 and Drizzle 0.45), Croner 11.2.0, Playwright 1.66.1, pdfjs-dist 6.5.438. Liteque 0.7.0 accepted 11.10.0 by manifest but failed dequeue with “Transaction function cannot return a promise”. 0.10.0 uses synchronous transactions and requires ^13.0.3. No forced peer resolution. A clean `bun install --frozen-lockfile` succeeded in a temporary directory. SQLite 3.54.1 opened. M0 npm run check passed (388 tests, 5 skipped), including native file-backed enqueue and independent Node runner process plus Rome clock. Contracts in src/automations/contracts.ts.
- Physical ARM64 Pi, phone sign-in on a Pi and real provider validation remain unverified. No authorized real provider details supplied.

## Work allocation

Lead runs Astra 6.3 ultra in the existing session and owns contracts, dependency files, migration order, startup, registration, integration reviews and tests. T3 isolated worktrees requested on Opus 5.6 xhigh, with Astra 6.3 xhigh as fallback. A1/A5 dependency and test audit, A2/A3 storage and trust audit, A4/A6 viewer and Android audit. B8/D6 Android sign-in and tests.

## Parallel implementation

| Assignment | Ownership |
| --- | --- |
| B1 | SQLite store, outbox, fenced attempts |
| B2/C1 | Liteque adapter, dispatcher, live jobs |
| B3 | Croner and daylight-saving tests |
| B4 | Transactional mail intake and authenticated re-fetch |
| B5/C4/D3 | Sandboxed kiosk, preflight and local portal |
| B6/C5 | PDF, allocation, archive and billing handler |
| B7/C6 | Approval guards and reconciliation |
| B8/D6 | Android login, reconnect and UI tests |
| C2/D4 | Telegram management and bill cards |
| C3/D2 | Owner API and constrained MCP |
| C8/D6 | Durable requests, WSS and browser-session ownership |
| Lead | Registry, controls, migration serialization, push, daemon and MCP wiring, crash/acceptance tests, operator guide and M8 |

The read-only audits completed on Opus 5.6 xhigh. The store and dispatcher own separate failure boundaries. The same applies to the browser session, login broker and phone. No agent shares a test database or browser profile.

- Lead foundation check passed 35 targeted tests plus typecheck. Three Node processes upgraded the same synthetic legacy reminders database concurrently. Generic login notifications coalesced and were removed after resolution. Browser host probe launched sandboxed pinned Chromium 161.0.8219.4 on x64. Full kiosk and session checks remain separate.
- Foundation full check passed 392 tests, 5 optional Radicale checks skipped. B3 integrated as `3ba53a9`. All 40 calendar and registry tests and typecheck passed. Rome fixed times run once on the repeated hour, missing fixed times move to the next valid instant. The skip policy tolerates 30 seconds for ordinary poll latency.
- 23 targeted tests and typecheck passed for child environment isolation and closing mobile SSE connections during shutdown.
- B2/C1 integrated as `4618212`. Typecheck and all 38 queue, dispatcher and live jobs tests passed. Added dispatch-ID coalescing for repeated handovers, then reran all 10 queue tests successfully, including SIGKILL and shutdown during a delivery. Integrated Toro-store crash verification still outstanding.
- B1 `251d013` and lead migration wiring passed typecheck, the schedule restart test and 80 tests for store, concurrent migrations, calendar and crash recovery. Four SIGKILL points covered admission before enqueue, enqueue before acknowledgement, claimed work and a committed idempotent effect. The separate stdio test awaits client wiring.
- C3/D2 `c775cde` passed 23 targeted REST, MCP and authorization tests. An intermediate frozen full run had one Telegram dashboard timing failure under heavy concurrent test load. Rerun pending.
- B6/C5 `41d637f` passed 55 PDF, allocation, archive and approval-proposal tests. The 12 dashboard tests passed on focused rerun. C4 local import `206cf6f` passed 61 targeted tests. Added billing migration and CLI wiring. Stdio MCP and owner API passed 24 tests plus typecheck, including two independent client processes.
- B7/C6 `bd19091` plus lead migration and controls passed 102 targeted tests and typecheck. The real queue, parser, archive and approval service combined two simulated mail copies and one portal copy into one proposal, with one mocked delivery on concurrent confirmations.
- B4 `f420ed4` plus lead migration, review mapping and minute-resolution Croner policy passed typecheck and 226 tests for mail, IMAP, schedules and billing. Sender evidence is specific to the synthetic provider. An existing limitation is that reused UIDs after a UID validity reset may already exist in email intake.
- C2/D4 `c4181be` passed 82 Telegram, billing and workflow tests. The earlier dashboard timing failure did not recur.
- C8/D6 `9f19bdc` passed 99 broker, viewer, push and workflow tests plus typecheck using simulated browser sessions. Added a second preview barrier at the browser broker.
- Approval ledger now checks copies across revisions and preserves already claimed deliveries through cancellation. Owner-only archive/import handles, backlog coalescing and linked bills through REST passed 174 tests plus typecheck. Seven crash/workflow tests passed, including a real subprocess killed after mocked acceptance. A second copy stayed in review with no further send.
- B5/C4/D3 `7b1363a` plus normalized taps passed all 28 real browser/fixture tests. An early delegated probe outside the final code removed the desktop X0 filesystem socket. The lead confirmed the missing path, informed the owner, left the session running and reviewed the replacement before testing. The committed launcher explicitly names only high displays, skips existing sockets and locks, uses private Xauthority and verifies the child PID. Never use Xvfb with automatic display selection and disabled local transport on this host.
- Local preflight via npm run automations:preflight, with Xvfb temporarily unpacked outside the checkout. Ubuntu 26.04 x64 Linux 7.0.0-48, Node 22.23.1, Chromium 161.0.8219.4. Available memory 10,062 MiB, disk 8,920 MiB. Open 623 ms, first frame 847 ms, close 88 ms, peak summed RSS 1,227 MiB (includes double-counted shared memory), 0 leftover processes, PID namespace and seccomp verified. Browser tests took 42.71 s. Physical ARM64 pending.
- Runtime `5ac6600` typecheck and build passed. D1 review follow-up `ce4d19d` passed 101 dispatch, queue, schedule and crash tests plus typecheck. Late checkpoint failures become uncertain. Queue error reporting now reaches the daemon. A handler with external effects must still own its own durable idempotency record, as billing does.
- Real HTTPS/WSS, temporary certificate, actual kiosk, queue and durable store passed in 8.15 s on x64. A heartbeat completed while the bill waited. MFA disconnect and a new grant resumed the same browser session. Both views stopped before the one invoice download. Only a separate Telegram decision could send. This test simulates the Android protocol.
- D2 follow-up `926d7c0` and daemon child process audit passed 261 checks and typecheck. Secret names are excluded from child environments. An external MCP service needing one must set its own explicit environment. This is not a filesystem sandbox for a local process run as the owner.
- Lead controls and authorization pass covered 171 tests and typecheck. Three daemon, schedule and billing tests passed. The real daemon booted four times with isolated HOME, optional transports disabled and a temporary database. It started no queue with defaults, refused insecure viewer requests, coalesced retries by request UUID and restored attempt history after disabling and restarting.
- First integrated `npm run check` with the kiosk dependencies on PATH passed 1,128 tests. Five optional Radicale checks skipped. `npm run build` passed. Three Vitest forks limited workstation load. The operator guide covers setup, private WSS, phone-only smoke, recovery, backup and rollback.
- Follow-up 75 tests passed. A post-reset INBOX UID reused for a different Message-ID now reaches automation capture even when an old intake row still exists. Replacing the recipient withdrew the old bill and required a fresh approval without duplicating the archive.
- D5 independent review reproduced a mailbox shutdown race, a proposal shutdown race, a blocked offline confirmation, a second login after a transient portal error and missing mailbox validation. It also flagged shutdown during a send. Lead fixes passed 163 tests and typecheck, plus a new full runtime test with a restart while parsing, missing mailbox, offline approval, fresh confirmation and a slow mocked transport. Portal session retry and manual delivery reconciliation are separate follow-ups.
- D5 mailbox-to-Telegram integration `f4b8b3e` passed after matching the current ledger result `duplicate_bill`. Added assertions for mailed copies after rejection and an uncertain delivery. Suppressed stale retry controls for paused and superseded revisions. All 34 intake, restart, Telegram and workflow checks passed.
- The CLI and real daemon passed 63 tests including an import into a running daemon with synthetic data, one private archive without a browser, a preserved pending bill across disabled startup, refused generic confirmation and owner cancellation.
- D5 follow-up `1abe2e9` plus lead integration passed 144 tests and typecheck. The authenticated owner records a checked WhatsApp outcome with an append-only audit record. Competing processes, a locked database, rollback, stale approvals and duplicate mail are covered. Reconciliation never starts a delivery.
- Preview semantics passed 143 integration tests. Pause holds previews triggered by email. The owner can still request an explicit preview. The API and Telegram both require a new preview instead of retrying an earlier preview.
- D5 follow-up `7aa8982`, HTTP error classification and connection recovery passed 132 browser and broker tests. A real Chromium session with a session-only cookie, TLS/WSS, an MFA app switch and a temporary invoice HTTP 503 completed in 9.31 seconds with one launch, one successful PDF response and one pending approval. The test advanced the stored retry deadline. A separate interrupted account request recovered the reviewed origin without a second MFA. The ten-minute retry window is bounded.
- Used a temporary Radicale 3.9.4 installation with a fresh collections folder and random loopback port. All 20 tests across notes, personal data and calendar migration passed, including the five previously skipped integration checks. No user calendar or address book was accessed.

## Handoff map

| Area | Changed files and directories |
| --- | --- |
| M0 | `package.json`, `bun.lock`, `.env.example`, `src/config/env.ts`, `src/automations/contracts.ts` |
| M1 | `src/db/automation-*.ts`, `src/db/migrate.ts`, `src/db/schema.ts`, `src/automations/registry.ts`, `controls.ts` and `store.ts` |
| M2 | `src/automations/queue.ts`, `dispatcher.ts`, `runtime.ts`, `client.ts`, `src/index.ts`, `src/mcp-stdio.ts`, `src/services/job-tracker.service.ts` |
| M3 | `src/automations/calendar.ts`, `mail.ts`, `src/services/email.service.ts` |
| M4 | `src/automations/browser/`, `login/`, `imports.ts`, `import-cli.ts`, `private-files.ts`, `src/api/mobile*.ts`, `src/services/phone-notifications.ts` and `push.service.ts` |
| M5 | `src/automations/billing/`, `approvals.ts`, `reconciliation.ts`, `src/services/approval.service.ts` and `src/bot/bill-card.ts` |
| M6 | `src/bot/automation-board*.ts`, `telegram.bot.ts`, `src/api/{automations.routes,decisions.routes,server}.ts`, `src/tools/{automations,registry}.ts` |
| Trust boundaries | `src/utils/child-env.ts`, `src/cli.ts`, `src/mcp/hub.service.ts`, `src/providers/codex-cli-provider.ts` and the service call sites for brain, ChatGPT, Codex, project mode, status and triage |
| M7 | `tests/automation-*.ts`, `tests/fixtures/automation-*.ts`, `tests/mobile-api.test.ts`, `tests/push.test.ts`, `README.md`, `docs/automations.md` and this checklist |
| M8 | `docs/accounting-design.md` only |

Use `git diff --name-status 0d496ed HEAD` for the individual paths. The lead retained the existing runtime model settings. The development session exposed Astra 6.3 ultra for the lead. The requested Max label was unavailable. Wave D included an independent review of the integrated server, an intake-to-approval harness and separate follow-ups for dispatcher failures, credential isolation, session reuse and owner reconciliation.

## Clean server acceptance

`git archive 7b63105` into an empty temporary directory without an environment file. Bun 1.5.0 installed 349 packages with `bun install --frozen-lockfile`. `npm run check` passed typecheck and 1,242 tests in 86.51 seconds of Vitest time. Five optional Radicale checks were skipped on this run. `npm run build` passed. The compiled preflight on Ubuntu 26.04 x64 with Node 22.23.1 and Chromium 161.0.8219.4 passed PID namespace and seccomp checks. It recorded 9,324 MiB available RAM and 7,703 MiB free disk, 593 ms launch, 849 ms to first frame, 58 ms close, 1,212 MiB peak summed RSS and zero leftover processes.
- Full checkout acceptance after the server fixes used `VITEST_MAX_FORKS=3 VITEST_MIN_FORKS=1 npm run check` with the temporary Xvfb tools and a disposable Radicale 3.9.4 loopback endpoint. All 88 suites and **1,247 tests passed**, with no skips, in 97.50 seconds of Vitest time. Typecheck and `npm run build` passed. A disposable API 35 x86_64 emulator booted with its own ADB server and no personal device.
- Android baseline on this workstation before sign-in integration. The system Java 21 was runtime-only. Using the full local JDK 21.0.13.1+2 and SDK 35, Gradle built debug and instrumentation APKs. 32 JVM tests and the five existing ChatFlowTest cases passed in a fresh Android 15 API 35 x86_64 emulator. The chat tests took 19.496 seconds. Separate ADB port and temporary home, no physical devices.
