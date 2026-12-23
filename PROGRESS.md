# Toro automations

M0–M7 started at `0d496ed` on `t3/develop`. M9–M12 started at `2f22268` on `main`. See the [integration map](#m9m12-baseline-and-integration-map) and [verification results](#integrated-verification-and-operating-limits). Development and synthetic data only. No deployment, live sign-in, sending or payments. The automation runner, browser and new configurations stay off by default. Configuration mode defaults to preview.

This is a historical record of the milestone builds. The dashboard now uses a single secret key and defaults to 30-day sessions. For current setup and access limits, see the [desktop guide](docs/desktop.md).

## Milestones

- [x] M0 Audit, pin compatible libraries, verify native SQLite, cross-process queue and clock, freeze contracts
- [x] M1 Trusted registry, migrations, revisions, logical runs, attempts and outbox
- [x] M2 Liteque delivery, fencing, retries, cancellation and restart
- [x] M3 Calendar, example and transactional mail intake
- [x] M4 Optional Pi browser, fixture, preflight and private Android login verified on x64 and an emulator. Physical Pi acceptance remains open.
- [x] M5 Invoice validation, deduplication, archive and approval reconciliation
- [x] M6 Telegram, REST, MCP and jobs
- [x] M7 Integrated tests, operator guide, Android build and smoke instructions
- [x] M8 Accounting design only in docs/accounting-design.md
- [x] [M9 Learning, recovery and session reuse](#m9-recovery-gate) on synthetic fixtures
- [x] [M10 Supervision and control](#m10-integration-checks) on the development host and test client
- [x] [M11 Browser tasks and exact approvals](#m11-integration-checks) against mock sites
- [x] [M12 Desktop login](#m12-desktop-sign-in) against the shared kiosk

## Earlier proposal

- [x] [M4.2 desktop sign-in](docs/m4.2-accesso-desktop.md) is tracked under [M12](#m12-desktop-sign-in).

## M0–M7 evidence

- Ubuntu 26.04 x86_64, Node 22.23.1. System Bun 1.3.14 rejected lockfile v2. Used a temporary Bun 1.5.0 installation. Original frozen install and `npm run check` passed (386 tests, 5 skipped).
- Pinned better-sqlite3 13.2.0, Liteque 0.10.0 (private Zod 4 and Drizzle 0.45), Croner 11.2.0, Playwright 1.66.1, pdfjs-dist 6.5.438. Liteque 0.7.0 accepted 11.10.0 by manifest but failed dequeue with “Transaction function cannot return a promise”. 0.10.0 uses synchronous transactions and requires ^13.0.3. No forced peer resolution. A clean `bun install --frozen-lockfile` succeeded in a temporary directory. SQLite 3.54.1 opened. M0 npm run check passed (388 tests, 5 skipped), including native file-backed enqueue and independent Node runner process plus Rome clock. Contracts in src/automations/contracts.ts.
- Physical ARM64 Pi, phone sign-in on a Pi and real provider validation remain unverified. No authorized real provider details supplied.

## M0–M7 work allocation

Lead runs Astra 6.3 ultra in the existing session and owns contracts, dependency files, migration order, startup, registration, integration reviews and tests. T3 reported all 22 delegated assignments complete on Opus 5.6 xhigh in isolated worktrees. No fallback was needed. A1/A5 covered dependencies and tests, A2/A3 storage and trust, A4/A6 viewer and Android. B8/D6 implemented Android sign-in and tests.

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
| M1 | `src/db/automation-*.ts`, `src/db/migrate.ts`, `src/db/schema.ts`, `src/automations/handlers.ts`, `registry.ts`, `controls.ts` and `store.ts` |
| M2 | `src/automations/queue.ts`, `dispatcher.ts`, `runtime.ts`, `client.ts`, `src/index.ts`, `src/mcp-stdio.ts`, `src/services/job-tracker.service.ts` |
| M3 | `src/automations/calendar.ts`, `mail.ts`, `src/services/email.service.ts` |
| M4 | `src/automations/browser/`, `login/`, `imports.ts`, `import-cli.ts`, `private-files.ts`, `src/api/mobile*.ts`, `src/services/phone-notifications.ts` and `push.service.ts` |
| M4.1 | 21 paths in `android/` including `app/build.gradle.kts`, `MainActivity.kt`, `ToroApi.kt`, `core/network/`, `core/notifications/`, models, app navigation, the Today list, `feature/login/`, `LoginFlowTest.kt`, `LoginEndpointTest.kt`, `LoginViewModelTest.kt`, `PinnedCertificateTest.kt` and `docs/login.md` |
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

## Android integration and workstation checks

- B8/D6 `858806c` scoped certificate trust to the configured host and validated its chain. The integrated app then passed 36 JVM tests. `f217023` added the generic notification, verified request details, private viewer, app switching and automatic resumption. It passed 70 JVM tests, assembled debug and minified APKs and passed lint with warnings. MockWebServer, okhttp-tls and UI Automator are test-only dependencies.
- The worker reported briefly copying the owner's ADB private key into its scratch space before deleting the copy and switching to a disposable key. It reported the original unchanged. The owner was informed. The lead found no remaining ADB key files in the checked temporary directories or Android worker checkout before starting the isolated reruns. The lead used separate homes, private ADB ports, temporary keys, explicit emulator serials and no USB device.
- The first integrated 16-test emulator run had one failure in a pinch assertion. The test assumed the portrait image occupied the full screen width. The revised test compares the same off-centre tap before and after the pinch, and keeps the checks on header clipping and centre accuracy. Accessibility clicks focus the view without sending a tap. TalkBack cannot read the contents of the image.
- A separate temporary harness connected the actual debug APK on Android 15 to the compiled daemon, isolated SQLite database and sandboxed Chromium through private HTTPS/WSS. The app opened the generic notification, showed the verified request, entered only fixture data, switched apps for MFA and returned. Two grants and two connections resumed the same run in two attempts. One PDF and one pending EUR 41.70 proposal remained. The notification disappeared and the test cancelled the run without sending. The first successful app test took 19.06 seconds. No real messaging accounts, external provider or Firebase delivery were used.
- `0f4b428` and `b2227b1` addressed the fixture's changing port on restart. The broker supplies the current reviewed address and checks the launched session against it. The Android app checks the address again on every grant and requires another review if it has changed. Typecheck, 129 focused broker and live Chromium tests, and the server build passed.

## Server verification after the Android changes

An empty directory created from `git archive b2227b1` had no environment file. Bun 1.5.0 installed 349 packages with `bun install --frozen-lockfile`. With three Vitest forks, temporary Xvfb tools and disposable loopback Radicale 3.9.4, `npm run check` passed typecheck and all **1,248 tests across 88 suites** with zero skips in 109.48 seconds of Vitest time. `npm run build` succeeded. The compiled preflight reported these measurements on Ubuntu 26.04 x64 with kernel 7.0.0-48, Node 22.23.1 and Chromium 161.0.8219.4.

| Check | Workstation result |
| --- | --- |
| Available RAM and free disk at preflight | 22,234 MiB and 13,769 MiB |
| Chromium sandbox | PID namespace and seccomp verified |
| Launch, first frame and close | 798 ms, 661 ms, 95 ms |
| Peak summed RSS | 1,155 MiB, includes shared pages counted in multiple processes |
| Leftover processes | 0 |

No physical ARM64 measurements were taken. See [the standalone Pi smoke procedure](docs/automations.md#optional-pi-kiosk-and-android-smoke-test) before enabling the browser on a Pi.

## Final integration

- The isolated emulator initially went offline during startup before the test APK ran. The temporary harness now waits for Android package management and input to be ready on the intended serial. The corrected pinch test passed by itself in 11.074 seconds and in the full suite.
- `f88e0e4` added an explicit expiry check for pinned certificate issuers and a regression assertion. A coordinate-free click focuses the page for keyboard navigation. The physical tap path calls the Android click API directly.
- Android with JDK 21.0.13.1+2 and SDK 35 passed all **72 JVM tests**, zero skipped. Debug and instrumentation APKs assembled. The debug APK has SHA-256 `9133795188f1e236e5214843d9e2ee421d512e4c9df54939144cd104e6de647e`. All **16 instrumented tests** passed in 95.274 seconds on a disposable Android 15 API 35 x86_64 emulator, five for chat and eleven for sign-in. A separate sign-in with the rebuilt app, HTTPS/WSS, compiled daemon and real Chromium passed again in 27.283 seconds.
- `1df729d` put registration in one list for daemon and stdio, without binding execution in clients. All nine focused registry, daemon, runtime and real portal tests passed. `npm run build` passed. The [operator guide](docs/automations.md) includes the registration path, safe activation, fixture steps, failure recovery, backup and rollback.
- The final clean archive of `1df729d` passed `bun install --frozen-lockfile` (349 packages), `npm run check` (typecheck and **1,249 tests in 88 suites, no skips**, 115.11 seconds of Vitest time) and `npm run build`. The same disposable Radicale and Xvfb setup was used. The compiled Chromium 161.0.8219.4 preflight on Ubuntu 26.04 x64 with Node 22.23.1 recorded 18,026 MiB available RAM, 13,432 MiB free disk, 1,034 ms launch, 857 ms to first frame, 81 ms close, 1,153 MiB peak summed RSS, both sandbox checks passed and zero leftover processes.
- Final Android lint reported 0 errors and 59 warnings across the app. The minified benchmark APK built. The final emulator-to-daemon sign-in test after handler registration took 22.914 seconds. Two grants and two WSS connections, one archived PDF, one pending approval, notification dismissed, cancellation without sending and daemon exit 0. No temporary ADB key files were found in the checked paths after the emulators stopped.

## Before live use

- Both switches remain off. No live account was accessed and no changes were deployed. Real messaging, Firebase wake-up delivery, a physical phone, vendor keyboards, other Android versions and the disconnected-laptop ARM64 Pi test remain unverified. Only the test login page was used. TalkBack cannot read the streamed pixels.
- Confirm the Pi distribution, run the preflight as the service user and complete the [phone-only fixture test](docs/automations.md#optional-pi-kiosk-and-android-smoke-test). Configure owner authentication, the private HTTPS/WSS origin and certificate, and a private storage directory. Pair the app again if its saved certificate no longer validates the server. Entering credentials requires trust in the Pi.
- A real provider needs authorization, approved account and sender evidence, sanitized invoice and portal fixtures, a reviewed adapter, a chosen contact ID and an explicit allocation rule. The example contact, account and 50% share are synthetic. Test preview first and require separate Telegram review for a send.
- During the delegated display probe the filesystem socket `/tmp/.X11-unix/X0` disappeared. It was still absent at handoff. The existing session was left running. If new X11 clients cannot connect, a normal logout and login at a convenient time should recreate it.

## M9–M12 baseline and integration map

- **Passed** on 2026-12-23. Baseline `2f22268` on `main` included M0–M7 and the filtered-mail trigger. M8 remained a design proposal. M12 covers the M4.2 proposal.
- **Passed** from a disposable git archive with no project .env or data. Node 22.23.1, three forks, isolated HOME, existing private-display launcher. `npm run check` passed typecheck and 1,294 tests in 68.16 seconds with five optional DAV skips. `npm test -- tests/{notes,personal-data,calendar-migration}.test.ts` with temporary loopback Radicale 3.9.4 passed all 20 including the five skips. `npm run build` passed. No baseline failures.
- Existing owners are `src/automations/browser/{session,profile,display,fixture}.ts` (single kiosk, lock, network and synthetic portal), `login/{index,access,viewer}.ts` (Android and verified resume), `billing/{index,parser,archive}.ts` (attachment, portal and trusted PDF), `store.ts`, `dispatcher.ts`, `queue.ts` (fencing and Liteque), `approvals.ts` and `src/services/approval.service.ts` (outbound decisions). The daemon registers through `runtime.ts`, `handlers.ts` and `src/index.ts`. General tools use `src/tools/registry.ts`, REST, MCP and stdio. The existing portal E2E and browser-live fixtures exercise private displays. No existing authorized provider API, M9 learner, supervision ledger, generic task worker or desktop login implementation was found.

### Integration and ownership

| Area | Changed files and responsibilities |
| --- | --- |
| Runner | `src/automations/{calendar,client,contracts,handlers,controls,dispatcher,queue,store,runtime}.ts`, `src/mcp-stdio.ts`, `src/db/migrate.ts`, `src/config/env.ts`, `.env.example` and `src/index.ts` integrate opt-in dispatch, hooks, authorization, grants, cancellation and migrations. |
| M9 | `src/automations/{learning,navigation,browser}/` and `billing/index.ts` own semantic procedures, staged downloads, the local agent, linked MCP, budgets, teaching and account reset. [Version format and operator actions](docs/learning.md). |
| M10 | `src/automations/supervision/`, mobile APIs, job tracker, phone notifications, push and Android's `feature/runs`, `feature/today`, `feature/login`, app, chat, data and network classes share the [activity view and control protocol](docs/supervision.md). |
| M11 | `src/automations/{tasks,task-owner}/`, `navigation/{chat,procedures,semantic}.ts`, mobile chat, Telegram and tool registry connect [task execution](docs/tasks.md) to [owner decisions](docs/task-owner.md). |
| M12 | `src/automations/login/` and `src/api/server.ts` handle browser ownership, private viewer upgrades and expiry. [Desktop walkthrough](docs/desktop.md). |
| Verification | `tests/automation-*.test.ts` and their local harnesses. Android JVM and Compose tests under `android/app/src/{test,androidTest}/`. |

**Rollout** follows the [isolated setup, flags and automatic migrations](docs/automations.md#rollout-and-migration). Back up the stopped private store with queue, profiles and archive together. Start with fixtures and enable each switch independently as its prerequisites are met. Follow the [owner walkthrough](docs/automations.md#owner-walkthrough). **Rollback** uses [the feature switches and preserved evidence](docs/automations.md#rollback). Reconcile outstanding effects before restoring any matching snapshot. Never requeue unknown external outcomes from an older database.

## M9 recovery gate

- **Passed** in an isolated copy. `npm test -- tests/automation-navigation*.test.ts` passed 25 tests. The first run rejected two extension examples that requested 201 model calls, above the 100-call extension bound. Corrected those examples to two calls and retained the bound. Covered both modes and each ceiling, 30/100/15 minutes and 10/40/6 minutes with simulated time, reopens, review calls, grant expiry, forbidden actions, wrong account, page changes, single ownership, loops, profile isolation, attachment/API/portal order and pending proposal only.
- **Passed** for the configured local label ranker using an unseen Italian label through linked MCP SDK transports. The deterministic double separately checked filtered input and token accounting. This exercises an offline nearest-neighbour policy. No external model or provider was contacted.

### M9 verified bill sequence

- **PASS** in 13.312 s with `npm test -- tests/automation-milestones.test.ts`. Using the daemon registration, private owner requests, a file database, real Chromium, linked MCP SDK clients and a loopback-only history, one synthetic MFA sign-in led to a manual “Download PDF” recording. Approving v1 enabled the April bill after a March bill on a reordered list with zero navigation calls. The May link “Ritira copia fattura PDF” triggered one local model call and two MCP tool calls. The owner previewed and approved v2. The June bill replayed with zero calls. Four Chromium launches, four distinct downloads, four separate pending proposals, zero sends. A page-side OTP and instruction marker stayed out of the history and owner summary.
- The first pass of the integration test requested a second sign-in. The fixture required an explicit server-side session registry for persistent cookies. The opt-in history portal now passes its private registry file, including across service restarts. The default portal retains its original session-only behavior.
- **Passed** after broadening the test to exercise the actual calendar. The original handler accepted manual and email triggers only. A scheduled bill now requires the kiosk and learning. `npm test -- tests/automation-{private-surfaces,milestones,registry,calendar,runtime}.test.ts` passed 55/55 in 36.56 s, including the 11.595 s bill sequence. The owner started teaching manually. Two ticks at each simulated monthly occurrence admitted one queued run. Between April and May the test stopped the daemon, closed SQLite, reopened the same private store and started a new browser and portal. The original sign-in and active version survived. No second login and no sends. The [calendar instructions](docs/learning.md#schedule-a-replay) cover activation and overdue runs.
- **Passed** with `npm test -- tests/automation-private-surfaces.test.ts -t "disabling learning"`. With M9 off, server and stdio both refused a new bill schedule. The old due date did not advance. An already queued occurrence ended in review without starting a login.

### M9 acceptance evidence

All rows below use disposable host databases, private displays and synthetic documents. Run `npm test -- tests/automation-{learning*,navigation*,milestones,profile-pilot,browser-limits,procedures-page,portal-e2e}.test.ts`. Additional approval, archive and queue cases run under `npm run check`.

| Check | Result and evidence |
| --- | --- |
| Discover or demonstrate, then replay | **Passed** in learning-replay and milestones. Real Chromium, two methods of learning, one verified document for a changed month after a reorder and zero navigation calls on replay. |
| Original fast paths | **Passed** in navigation-fast and learning-replay. Attachment, injected API and original adapter retained their order. The API is a test seam. There is no live API adapter. The disabled daemon registers none of the new pages. |
| Local recovery | **Passed** in learning-repair. An approved alternate works after the primary label changes back. |
| Assisted repair | **Passed** in milestones and learning-repair. Offline validation, explicit activation and local replay of v2. |
| Ambiguous row or wrong bill | **Passed** in learning-repair. No duplicate-match click. Wrong account, number and incomplete PDF refused. |
| Timeout or death | **Passed** in learning-recovery, billing and approvals. A staged download survives a database reopen. A lost response stops repetition. Archive and proposal deduplication are checked independently. |
| Sign in once | **Passed** in learning-replay and milestones. Persistent synthetic access survived closing Chromium and restarting the test service. Physical reboot remains unverified. |
| Expiry or false alarm | **Passed** in profile-pilot, login and browser limits. A server revoked a still-present cookie. Two queued runs shared one MFA prompt and resumed once each. One detected the duplicate. Outage and lock contention were separate from login. |
| Reset and isolate accounts | **Passed** in profile-pilot and navigation-owner. Both approved procedures survived. Only A needed a new sign-in. B used a second test-only Playwright adapter. Production admission remains limited to DEMO-001. |
| Mid-run login | **Passed** in learning-recovery, desktop-broker and portal-e2e. Capture and agent stop, same run resumes. The Android wire protocol was exercised on the host. |
| Long productive runs | **Passed** in navigation with simulated elapsed time in both modes. |
| Quotas and outage | **Passed** in navigation and private-surfaces. Limits persist across retries. A zero-model support limit stopped before dispatch. One extension resumed the same run. Duplicate extension failed. Interrupted read-only calls retain costs up to the last sample plus at most one second. Interrupted tools require reconciliation. |
| Loop detection | **Passed** in navigation. Three unchanged failures stop. Verified progress clears the count. Unsafe ambiguity cannot be extended. |
| Permission checks | **Passed** in navigation, learning-repair, procedures-page and browser-limits. Wrong account, injected text, old or expired references, unauthorized tools and redirects rejected. The MCP client is directly linked to a scoped server inside the daemon. |
| Concurrent changes | **Passed** in learning and navigation. Only one candidate with a shared parent activates. Rollback and single-worker fencing checked. |
| Separate approval | **Passed** in milestones, portal-e2e and existing bill approval tests. No browser path can approve a send. |
| Host cleanup and regressions | **Passed** on the development host. See final preflight and regression counts below. Raspberry Pi measurements remain unverified. |

The focused command `npm test -- tests/automation-{browser-limits,navigation*,profile-pilot}.test.ts` passed 46/46 in 30.49 s before adding the separate semantic model checks. It exercised exclusive owner input during scripted Chromium work, drainage on return, clearing a manual recording on handback or discard and preserving consumed budget after a killed worker.

## M10 integration checks

- **Passed** before full UI integration. `npm test -- tests/{automation-{navigation*,dispatcher,store,migration,queue,api,login,login-viewer},mobile-api,push,job-tracker}.test.ts` passed 298 checks across 12 suites, including simultaneous migrations, crash recovery and job controls.
- **Passed** with the revised broker. The three navigation suites plus login, login-viewer, portal-e2e, runtime and daemon passed 115 checks. Two actual private Xvfb/Chromium runs confirmed login over the Android TLS/WSS protocol, unaffected heartbeat work, session retention through MFA reconnect, and one pending proposal without sending. One run also simulated a transient 503.
- **Passed** Android baseline with isolated JDK 21, copied offline Gradle dependency cache and Android SDK 35. `./gradlew --no-daemon --offline testDebugUnitTest assembleDebug assembleDebugAndroidTest` passed all 72 JVM checks. A disposable API 35 x86_64 emulator on its own ADB server with a newly generated key passed all 16 instrumented tests in 34.457 seconds. Brief offline responses during emulator startup cleared before installation. The post-change run is recorded below.

### M10 supervision gate

- **PASS** `npm test -- tests/automation-supervision.test.ts`, 28/28 in 2.83 seconds with controlled sessions. Covered two queued tasks, popup ancestry, a responsive stalled worker, long sign-in, dropped updates and cursor recovery, simultaneous takeovers, wrong account after return, deadlines, lost worker vs lost browser, expired controller, stale revision, cancellation, redaction and ledger migration. This gate preceded enabling M11 in the isolated runtime.
- **PASS** `npm test -- tests/automation-{task-owner*,store,dispatcher,desktop*,navigation*}.test.ts`, 307/307 in 69.70 seconds, including the private viewer over local HTTPS and WSS. `npm run typecheck` passed with task registration. Ordinary jobs retain their existing six-minute lease even when a longer browser timeout is configured.

- **Passed** with `npm test -- tests/automation-activity-page.test.ts`. A separate real Chromium browser at a phone-sized viewport paired over private HTTPS, paused a queued run, reloaded and resumed the same ID. Disconnect revoked access. The M12 sign-in cookie did not authorize supervision.

- **Passed** with `npm test -- tests/automation-{supervision*,milestones,activity-page,procedures-page}.test.ts`, 78/78 in 19.44 seconds. This includes the 75 supervision checks and three real browser flows. A private demonstration now displays an owner wait linked to the teaching page. Its own controls are exclusive, no model timer runs and generic takeover is unavailable while recording.

| M10 release check | Evidence |
| --- | --- |
| Two jobs, one browser | **Passed** in supervision and tasks-payment. Two separate run IDs, a visible resource wait, and automatic continuation when the first owner lets go. |
| Popup and tab selection | **Passed** in supervision with controlled sessions. The child keeps its parent identifier, and opening it does not create another job. |
| Responsive stall | **Passed** in supervision. A heartbeat did not reset the progress clock. The deadline or loop produced one alert. A query change alone did not count. |
| Long login | **Passed** in supervision and portal-e2e. Login remained an owner wait. Observers received no sensitive frame. A separate heartbeat job completed. |
| Phone connection loss | **Passed** in supervision-access and the emulator offline test. Controls disabled while offline. The host protocol recovered missed revisions once, without resubmitting input. An old cursor triggered a fresh snapshot. |
| Concurrent takeover | **Passed** in supervision, supervision-access and browser-limits. One owner gained control after agent input stopped. Return drained input, invalidated old references and required an account check. |
| History and recovery | **Passed** in supervision. Existing runs remained available after migration. Orphan sessions closed, lost workers and browsers were distinct, and unknown outcomes had no retry control. |

## M11 integration checks

The task handler is registered only with the opt-in task, browser and supervision flags. The only configured providers are synthetic. Owner chat intake goes through the durable queue. General tools can propose tasks but cannot call the decision API. Existing bill, task, login and private-screen permissions remain separate.

- **Passed** in an isolated daemon with `npm test -- tests/automation-{private-surfaces,navigation-semantic}.test.ts`, 10/10 in 24.54 s. Authenticated chat created the run once. The support request used a single private decision, verified its receipt, then offered only reviewed menu steps for reuse. A different invoice number on that route needed a fresh approval and zero navigation calls. The travel clarification retained its run ID. A separate invoice reached preview with two review calls and zero navigation calls. Keeping the draft ended the task without transmission.
- **Passed** in the later first-visit limit test, 1/1 in 7.24 s. The owner could extend the same run once. The stored usage and the subsequent approval were independent.
- **Passed** with `npm test -- tests/automation-private-surfaces.test.ts -t "keeps the chat run"` in 13.31 s and in the 55-test rerun above. One authenticated chat request, its clarification, journey selection, exact reservation decision, private checkout and verified ticket shared the same run ID. The local site observed zero reservations before authorization, zero payments until the simulated owner pressed Enter, one reservation and one mock payment at completion. The ticket reference matched the order.
- **Failed on the first combined run**, 1,661 passed and 3 failed in 275.61 s, with typecheck and build passing. The failures were reviewer redaction, ordinary chat misclassified as travel, and competing payment attempts. All three reproduced in focused checks. Follow-up fixes address the parser, privacy filter and ownership race. See the combined rerun below. A concurrent duplicate label in supervision also failed one intermediate typecheck and was removed.
- The configured runtime option `TORO_NAVIGATION_AGENT=local` uses compact local classifiers and deterministic field rules. The task reviewer compares redacted service, amount basis, line totals, period and opaque recipient. A separate test checks an unseen paraphrase and competing labels with the local ranker after the scripted planner abstains. Tests also inject deterministic failures. General-purpose language-model navigation, real providers and live issuance are unverified.

### M11 first visits and hybrid acceptance

Run `npm test -- tests/automation-{tasks*,task-owner*,private-surfaces,navigation-semantic}.test.ts`. All 58 task-engine checks passed in the isolated worker rerun. The owner-engine suite separately drove both requests through the real private API and demo pages. Tests use varied synthetic sites, routes, languages, record order and simulated acceptance only.

| Scenario | Result and evidence |
| --- | --- |
| First visit | **Passed** in travel, support, owner-engine and private-surfaces. Generic chat intake, no saved path, different names, reordered results and fresh references. A recorded support route contains approved navigation labels only. |
| Missing or conflicting travel details | **Passed** in travel. One clarification resolves the gaps, cancelled stays are excluded and corrections invalidate affected choices. |
| Prior booking or ticket | **Passed** in travel and support. Exact known matches return existing tickets or case references without another submission. |
| Login or payment | **Passed** in payment and task-owner. Only the owner used the protected simulation. No automatic final payment, credentials in model arguments or raw prompt in activity history. A payment with a missing ticket remained partial. |
| Changed fare, destination, account or attachment | **Passed** in travel, support, decisions, task-owner and navigation-owner. The private endpoint rejects stale or altered hashes and revisions. Even a matching masked account suffix is insufficient. No generic approval, chat command or bulk operation can claim a task effect. |
| Malicious email, site or planner | **Passed** in policy, support and travel. Approved origin and action rules reject redirection, unrelated data requests, duplicate controls and consequential clicks. |
| Lost acknowledgment | **Passed** in decisions, payment and invoice. Read-only history resolves the first receipt or leaves the effect uncertain. No second charge, invoice or support submission. A checked manual receipt does not re-enable the duplicate key. |
| Interruption | **Passed** in decisions, task-owner, supervision and private-surfaces. Pause during reconciliation, restart, dropped connection, cancellation and retirement preserve the relevant durable evidence. |
| Unsupported portal | **Passed** in support. The failure is visible. An owner may help. An unverified page cannot satisfy the task. |
| Regression | See combined server results below for existing reminders, mail, calendar, scheduling, login, learning, approvals and mocked message transport. |
| Complete known invoice | **Passed** in invoice and private-surfaces. Two separate reviews, zero navigation model calls, no redundant question, one transmission only after the specific mock approval. A draft can end without sending. |
| Two Rudys | **Passed** in invoice. A masked choice precedes data entry. Corrections renew affected reviews and invalidate the old decision. |
| EUR 565 instead of EUR 560 | **Passed** in invoice. The trusted comparison blocks even a positive reviewer verdict. |
| Changed controls or rules | **Passed** in invoice. Localized repair for a renamed field, explicit owner choice for a new fiscal field, permission before autosave, manual review for a missing reviewer. |
| Duplicate, stale or interrupted drafts | **Passed** in invoice and decisions. Competing prompts, expired or rejected decisions, interrupted review and a lost acknowledgment cannot produce another transmission. |

## M12 desktop sign-in

- **PASS D01–D04** with `npm test -- tests/automation-desktop-e2e.test.ts`. On this x64 host, two real Chromium instances (owner PC and server kiosk) ran against the private local HTTPS/WSS proxy and fake portal. Password and MFA led to one server browser, one download, one archived PDF, one pending proposal and zero messages. The server continued when the PC closed. Only the newest of phone, PC or second tab could control the page. A dropped connection, expired web session and server restart did not prove success or authorize another download.
- **PASS D05–D08** with `npm test -- tests/automation-desktop-{privacy,page}-e2e.test.ts`. Wrong account, confirmed cancellation, changed origin on a scripted portal, foreign site refusal, profile/log/DB privacy, desktop switch-off and phone login all exercised. The coordinate test checked multiple viewports, margins, text and keyboard filtering. No screen is streamed before a grant. Pairing is separate from task approval.
- **PASS** original login compatibility and viewer/broker checks. `npm test -- tests/automation-{desktop*,login*,private-surfaces}.test.ts` was split across runs. The separate CLI in a temporary environment printed a one-use code and the private URL. Only a digest of the code was stored. A paired desktop cookie failed to authorize the general jobs, automation and decision APIs. Shutdown revoked it. On disable the general API returns 401 without a key, 404 with one.

### M12 supplemental evidence

Run `npm test -- tests/automation-{desktop*,login*,portal-e2e}.test.ts` with Playwright, Xvfb, openssl, flock and private temporary profiles. The host protocol client uses the Android headers. The owner PC is a separate disposable Chromium.

| ID | Result and checks |
| --- | --- |
| D01 | **Passed** with local HTTPS/WSS, synthetic MFA, one server browser, one file, one pending approval, zero sends. |
| D02 | **Passed** with a session-only cookie and the desktop closed immediately after verification. The server finished independently. |
| D03 | **Passed** in the initial daemon run in 12.23 s. A later combined run timed out during controller switching. The follow-up checks wait for the fixture to apply the two keystrokes and focus the simulated second-factor field. See rerun evidence below. |
| D04 | **Passed** with disconnect, session expiry and a service restart. Old sessions were refused. There was no false success. |
| D05 | **Passed** with a real wrong-account and cancellation flow and a controlled address-change fixture. A reviewed address must match before any frame. |
| D06 | **Passed** for foreign or missing origins, wrong run, expired or reused grants, simultaneous claims, a silent socket and revoked sessions. |
| D07 | **Passed** with marker searches of the disposable web profile, storage, database and captured logs. Revoked credentials could not reopen the viewer. |
| D08 | **Passed** on feature shutdown with a viewer open. The Android protocol remained available. |
| Pairing and clocks | **Passed** for single-use two-minute CLI codes, concurrent redemption, 30-minute web session, 60-second grant, five-second WSS authentication, ten-minute inactivity and original 30-minute portal lifetime across device changes. |
| Interaction | **Passed** for resize margins, first-frame gating, keyboard filtering, list refresh, tab loss, explicit cancellation, PC disconnect and continued Android operation. |

The dashboard has since retired pairing codes. On Android, **Apri sul computer** shows the direct activity link. Open it on a trusted computer and sign in with `TORO_API_KEY` if prompted. The link carries no credentials. See the [desktop guide](docs/desktop.md).

## Integrated verification and operating limits

**Final result on 2026-12-23 — passed.** In a fresh private copy of the active worktree, `npm run check` passed typecheck and **1,702/1,702 tests in 120 files**, zero skips, Vitest duration 299.80 s. `npm run build` passed. Used Node 22.23.1, three Vitest forks, a private HOME and TMPDIR, local Radicale with `TORO_TEST_CALDAV_URL` on loopback, and the installed sandboxed Playwright browser. No project environment, personal profiles or live database were copied. The 66 automation files accounted for 1,309 passes. The other 393 included reminders, email, calendar, notes, messaging, chat and MCP regressions.

| Final test group | Result |
| --- | --- |
| M9 learning and navigation | **Passed** 44 learning and 41 navigation tests. The scheduled daemon sequence finished in 12.30 s, the two profile tests in 28.62 s. |
| M10 supervision and access | **Passed** 44 lifecycle and 31 access tests, plus separate browser and Android UI checks. |
| M11 tasks and decisions | **Passed** 58 task engine and 80 owner tests. All 11 cross-feature private surface checks passed, including the 13.95 s chat-to-ticket run. |
| M12 desktop | **Passed** 88 tests across six files, including D03 in 12.28 s. The original Android protocol and portal E2E tests also passed. |
| Worktree | **Passed** `git diff --check` and whitespace checks for new files. Checksum comparisons matched server sources, tests, scripts, build configuration and Android sources to the tested copies. |

### Android client

- **Passed** on the development host using an isolated JDK 21, API 35 SDK, offline Gradle dependencies, private temporary home and ephemeral debug signing. `./gradlew --no-daemon --offline --max-workers=3 :app:testDebugUnitTest :app:assembleDebug :app:assembleDebugAndroidTest :app:lintDebug` built both debug APKs. The final JVM XML reports contained **85 tests, zero skips, zero failures, zero errors**. The baseline had 72.
- **Passed** on a clean API 35 x86_64 AVD cut off from external services. The private ADB server used a disposable key and only the named emulator. Installed the two debug APKs and ran `adb -P 15487 -s emulator-5784 shell am instrument -w it.toro.app.dev.test/androidx.test.runner.AndroidJUnitRunner`. **18/18 passed in 43.413 s** including five chat, eleven login and two new supervision tests. These cover the Browser list, opening the same run without auto-streaming, read-only watch, offline controls and the existing Android login UI. HTTPS/WSS integration tests use Android protocol clients on the host. This does not constitute a physical phone test.
- **Passed** the offline Gradle run including `:app:assembleRelease :app:assembleBenchmark :benchmark:assembleBenchmark` in 5 min 34 s, 205 actionable tasks. Debug lint reported 0 errors and 47 warnings. None of the warnings named a changed file. No production signing material, publication or installation on a personal device.
- **Failed, then passed** the Android benchmarks. A notification prompt obscured the app, then an accessibility node went stale between Compose gestures. Denied notifications on the disposable benchmark app, changed `android/benchmark/src/main/java/it/toro/benchmark/ToroMacrobenchmark.kt` to rediscover the target for each gesture with bounded stale-node retries, and rebuilt `:benchmark:assembleBenchmark`. The app used only the loopback fixture server over private ADB reverse. `adb -P 15487 -s emulator-5784 shell am instrument -w -e androidx.benchmark.suppressErrors EMULATOR it.toro.benchmark/androidx.test.runner.AndroidJUnitRunner` reported **3/3 passed in 278.002 s**. Five iterations each of cold startup, chat and tab switching, and Today scrolling. Only the emulator check was suppressed. These are smoke results. Device performance remains unverified.

### Host regression and recovery

- **Passed** on the host for the M12 supplemental handoff rerun. `npm test -- tests/automation-desktop-e2e.test.ts -t D03` passed three consecutive attempts in 13.43, 13.50 and 13.39 s after checking input readiness. The prior combined run had 1,682 passing tests with only this case over its original 45-second bound. The bound was unchanged.
- **Failed, then passed** the account isolation case. In one combined run D03 passed in 12.26 s but the second test account did not reach its sign-in wait within 15 s, leaving 1,699/1,700 passing in 341.66 s. Added diagnostics to the assertion and retained its timeout. A subsequent run stopped on the host's temporary storage quota (Linux error 122, SQLite I/O and build errors). Moved verification to fresh private storage. `npm test -- tests/automation-profile-pilot.test.ts -t "forgetting demo"` passed three consecutive attempts in 13.87, 13.85 and 13.93 s. Both profile tests passed together in 26.20 s. The original missed prompt did not recur. Its exact cause is unconfirmed.
- **Passed** an additional TypeScript check of the automation tests. A disposable config extended the project with `rootDir: "."`, `noEmit: true`, `declaration: false`, libraries ES2023, DOM and DOM.Iterable, and included `src/**/*.ts` and `tests/automation-*.ts`. `node node_modules/typescript/bin/tsc --project tsconfig.fixture.json` initially exposed header, callback, frame and fixture type errors outside the normal build. The final rerun had no diagnostics.
- **Passed** the full pre-schedule rerun with `npm run check` and `npm run build` on private storage. All 120 suites and 1,700 tests passed in 297.66 s including the local DAV cases. Then added the schedule gate, daemon restart and full chat checkout above.
- **Passed** a compiled stdio check with two real SDK clients using `node dist/mcp-stdio.js` in separate disposable homes. With learning off, the scheduled bill proposal was refused. With learning enabled it produced one disabled preview for owner review. Neither client had browser controls, created a queue, started a run or enabled a job.
- **Passed** an in-place migration smoke test using `node --input-type=module` with the compiled baseline and new database clients. Seeded a disposable baseline SQLite database with a bill waiting for login and a queued heartbeat. Reopened it twice with the new migrations. Definitions, both runs, attempts and the single dispatch were unchanged. SQLite integrity and foreign-key checks passed. Claiming the old dispatch once produced the ordered running, heartbeat and succeeded events. The bill remained waiting. The automated concurrent migration check is in `tests/automation-migration.test.ts`.
- **Passed** the compiled preflight with `node dist/automations/browser/preflight.js "$private"`. Ubuntu 26.04 x64, Node 22.23.1, Chromium 161.0.8219.4. Available RAM 18,797 MiB of 31,096 MiB, free disk 148,954 MiB. PID namespace and seccomp enabled. Open 699 ms, first frame 834 ms, close 58 ms, peak summed RSS 1,171 MiB, zero leftover processes. The initial host run measured 575/831/60 ms and 1,167 MiB, also with zero leftovers.

### Outcomes and outstanding environment checks

- **Sign-in passed** with synthetic credentials and MFA on the owner PC and Android protocol. A pairing or a closed viewer never counts as a verified account.
- **Job execution passed** in the synthetic browser flows. A verified bill reached the archive and stopped at message approval. Travel, case and invoice results required matching mock receipts or were explicitly left unresolved. The task ledger survives restarts. The demo task sites keep order history in memory, so a full daemon restart may leave a missing receipt unresolved. Reconcile independently before any further action.
- **Outbound controls passed** with fake transports. Four M9 proposals and the separate D01 proposal stayed pending. No real approval, message, purchase, payment, invoice, support contact or deployment occurred.
- **Unverified on physical hardware.** No dedicated ARM64 Raspberry Pi or physical test phone was available. With a disposable store and mock transports, follow the [Pi and Android smoke test](docs/automations.md#optional-pi-kiosk-and-android-smoke-test). Repeat the synthetic scheduled replay after a Pi reboot, measure resource use and exercise PC → phone handoff, reconnection and takeover over private HTTPS on the intended LAN or VPN. Check for one retained sign-in, one new PDF, one pending proposal and zero sends.
- **Unverified by design** for live providers, real mail or accounting, external model services and arbitrary new sites. The configured offline label ranker passed unseen fixture cases. Its coverage is limited to the supported task classes and approved actions. No real provider adapters were added. Keep the switches off outside an isolated fixture pilot.
