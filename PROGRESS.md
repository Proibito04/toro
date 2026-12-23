# Toro automations

Baseline `0d496ed` on `t3/develop`. Development and synthetic data only. No deployment, live sign-in, sending or payments. The daemon, browser and new configurations stay off by default. Configuration mode defaults to preview.

## Milestones

- [x] M0 Audit, pin compatible libraries, verify native SQLite, cross-process queue and clock, freeze contracts
- [ ] M1 Trusted registry, migrations, revisions, logical runs, attempts and outbox
- [ ] M2 Liteque delivery, fencing, retries, cancellation and restart
- [ ] M3 Calendar, example and transactional mail intake
- [ ] M4 Optional Pi browser, fixture, preflight and private Android login
- [ ] M5 Invoice validation, deduplication, archive and approval reconciliation
- [ ] M6 Telegram, REST, MCP and jobs
- [ ] M7 Integrated tests, operator guide, Android build and smoke instructions
- [ ] M8 Accounting design only

## Evidence

- Ubuntu 26.04 x86_64, Node 22.23.1. System Bun 1.3.14 rejected lockfile v2. Used a temporary Bun 1.5.0 installation. Original frozen install and `npm run check` passed (386 tests, 5 skipped).
- Pinned better-sqlite3 13.2.0, Liteque 0.10.0 (private Zod 4 and Drizzle 0.45), Croner 11.2.0, Playwright 1.66.1, pdfjs-dist 6.5.438. Liteque 0.7.0 accepted 11.10.0 by manifest but failed dequeue with “Transaction function cannot return a promise”. 0.10.0 uses synchronous transactions and requires ^13.0.3. No forced peer resolution. A clean `bun install --frozen-lockfile` succeeded in a temporary directory. SQLite 3.54.1 opened. M0 npm run check passed (388 tests, 5 skipped), including native file-backed enqueue and independent Node runner process plus Rome clock. Contracts in src/automations/contracts.ts.
- Physical ARM64 Pi, phone sign-in on a Pi and real provider validation remain unverified. No authorized real provider details supplied.

## Work allocation

Lead runs Astra 6.3 ultra in the existing session and owns contracts, dependency files, migration order, startup, registration, integration reviews and tests. T3 isolated worktrees requested on Opus 5.6 xhigh, with Astra 6.3 xhigh as fallback. A1/A5 dependency and test audit, A2/A3 storage and trust audit, A4/A6 viewer and Android audit. B8/D6 Android sign-in and tests.
