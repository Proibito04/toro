# Operating Toro automations

The Toro daemon runs one automation at a time by default. Interactive browser features allow one more worker so a demonstration cannot stop ordinary work. One lock still covers all browser profiles. Croner calculates due dates. Toro commits each run and a dispatch request together in its own SQLite database. Liteque delivers only the two IDs from a separate file. Waiting for sign-in or approval frees the worker. The reminder scheduler and email listener retain their original roles.

The heartbeat, synthetic bill portal and optional [browser pilots](#private-browser-pilots) are included. A real integration needs reviewed sender evidence, invoice formats, allowed origins, account verification and sanitized fixtures. Never enter real credentials into the test portal.

## Install on a development copy first

Use Node 22.23.1 or a compatible Node 22 release with npm, and Bun 1.5.0 for the v2 lockfile. Use the existing systemd service user and an isolated checkout with a private environment file. Set a restrictive file creation mask such as `UMask=0077`. Keep the service user's home and automation directory inaccessible to other users. Anyone with full access as that user can access private documents and browser state.

```sh
bun install --frozen-lockfile
(cd web && bun install --frozen-lockfile)
bun run check:web
npm run build
npm run check
```

- Leave `TORO_AUTOMATIONS_ENABLED=false` for the first startup. The additive tables are installed when Toro opens the database. No schedule is seeded.
- Configure a strong `TORO_API_KEY` and an explicit `TELEGRAM_OWNER_CHAT_ID`. Keep the Telegram bot in its owner's private chat. Only use the private HTTPS address from a trusted device.
- Choose an absolute `TORO_AUTOMATION_DIR` outside the checkout. The default is `~/.local/share/toro/automations`. Do not reuse a personal browser profile.
- Turn on `TORO_AUTOMATIONS_ENABLED=true` and restart Toro once. Keep `TORO_AUTOMATION_BROWSER=false` unless testing the optional kiosk. Further configuration changes through Toro need no restart. Stdio MCP reads the same state and starts no runner.

## Try a harmless schedule

Create a configuration with this JSON. It begins disabled. The omitted mode defaults to preview.

```json
{
  "name": "Morning check",
  "handler": "heartbeat",
  "version": 1,
  "parameters": {},
  "trigger": {
    "kind": "cron",
    "expression": "0 9 * * *",
    "timezone": "Europe/Rome",
    "misfire": "once"
  }
}
```

Inspect the next three UTC instants and preview the job. The only output is a local result code. To run it live, save a new revision with `"mode": "live"`, review the new schedule and confirm activation. Review every edit before resuming. In the dashboard use **Activity** at `/#/runs` for active progress and **Automations** at `/#/automations` for durable history. The existing chat commands are `/jobs` and `/automations`.

The default policy admits only the oldest missed instant once after downtime, then schedules the next future one. The `skip` policy discards occurrences more than 30 seconds late. A resume starts from the next future occurrence. A fixed local time in a spring gap moves to the next valid instant. A repeated fixed time runs once in autumn.

## Start from new mail

The `mail` trigger starts a run for each new inbox email that passes its filter. `account` is a Toro mailbox slug. The server email listener must be enabled and the mailbox monitored with `npm run cli -- email listen home on`. Otherwise activation is blocked with a warning. Of the installed handlers only `heartbeat` accepts it so far. Bills keep the stricter `email` trigger described below.

```json
{
  "name": "Receipts",
  "handler": "heartbeat",
  "version": 1,
  "trigger": {
    "kind": "mail",
    "account": "home",
    "filter": {
      "and": [
        { "field": "from", "op": "is", "value": "@shop.example" },
        { "or": [
          { "field": "subject", "op": "is", "value": "Your receipt" },
          { "field": "subject", "op": "contains", "value": "invoice" }
        ] }
      ]
    }
  }
}
```

- `field` is `from`, `to`, `cc`, `subject` or `body`.
- `op` is `is`, `is_not`, `contains`, `not_contains`, `starts_with` or `ends_with`. Case and repeated spaces do not matter.
- A filter is one condition, or an `and` or `or` group of up to 20 items. An item can be another group, but that one holds only conditions. Without a filter every new email matches.
- `from`, `to` and `cc` compare addresses and ignore display names, which anyone can choose. With `is` and `is_not` write a full address or `@domain`. With several recipients one match is enough, and the negative forms require that none match.
- `body` is the text of the email, including any quoted replies.
- Like every setting, a value cannot be a URL or a path.

An email that fails its sender check, or names several senders, is stored as a run in review instead of starting. In live mode you can retry it after checking the email.

## Register another trusted handler

Implement [Handler](../src/automations/contracts.ts) in reviewed TypeScript. Use a stable name, a positive version, a strict Zod schema and an explicit set of triggers. Add one entry to [the installed handlers](../src/automations/handlers.ts). The daemon binds the implementation at startup and stdio receives the same schema with execution disabled. The [heartbeat](../src/automations/registry.ts) is a minimal example.

Keep previews free of external effects. Honour the abort signal and check the claim after I/O and before each effect. Give any external effect its own durable idempotency record and recovery procedure. Add tests for cancellation and duplicate delivery. Deploy new handler code through the normal release process. The owner can then create multiple configurations with no code changes. Keep previous versions available while any saved revisions still need them.

## Manage a job

In the configured owner's private Telegram chat use `/automations`, **New**, then paste the definition. Alternatively send `/automations create {JSON}` or `/automations update ID REVISION {JSON}`. An update replaces the full definition, cancels work tied to the old revision and pauses the new revision. Review the settings and next three times before activating. Live runs and retirement also need a second tap. Confirmations expire after ten minutes. Inspect durable history here even after a restart. The five-field calendar has minute precision and coalesces occurrences if a scheduled run is already queued.

Owner REST requests use `Authorization: Bearer <TORO_API_KEY>` over private HTTPS. Never put secrets in URLs. Use the prefix `/api/automations` with these routes. The two example definitions in this guide are complete REST bodies.

| Request | Action or JSON body |
| --- | --- |
| GET or POST at the prefix | List configurations or save a disabled definition |
| GET `/:id` | Read configuration, last result and `review` with revision, mode and the next three UTC occurrences |
| PATCH `/:id` | `{"revision":1,"definition":{…}}` with the complete replacement |
| POST `/:id/pause`, `/:id/retire` or `/:id/preview` | `{"revision":1}` |
| POST `/:id/resume` or `/:id/run` | Return the exact `review` object after inspecting it. Run requires enabled live mode |
| GET `/:id/history` or `/runs/:runId` | Most recent 20 runs or one run with all its attempts |
| POST `/runs/:runId/cancel` | Cancel pending work |
| POST `/runs/:runId/retry` | The current review plus `automationId`. Retry after fixing a failure or review condition |
| POST `/runs/:runId/reconcile` | Only for a bill with uncertain delivery. See recovery below |

Use a new UUID in the optional `Idempotency-Key` header for each manual run or preview and reuse it for transport retries. A stale revision or schedule requires a fresh inspection. The MCP tools `list_automations`, `get_automation` and `propose_automation` expose redacted summaries and disabled preview proposals. They cannot approve a bill or activate a configuration. Subprocesses no longer inherit Toro's owner credentials. Give each external MCP service only its own required environment settings.

## Try a synthetic bill

Use a fresh development database and `WHATSAPP_ENABLED=false`. The ID below is synthetic. The 50% allocation is only a fixture. No configuration is installed automatically.

```json
{
  "name": "Fixture bill",
  "handler": "bill",
  "version": 1,
  "mode": "preview",
  "trigger": { "kind": "manual" },
  "parameters": {
    "provider": "fixture",
    "account": "DEMO-001",
    "recipient": "390000000001@s.whatsapp.net",
    "shareBps": 5000
  }
}
```

Preview reads a generated PDF, reports only a code and creates no archive or real action. The fixture totals EUR 83.41. The recipient share rounds down in integer cents to EUR 41.70. The owner keeps the remaining EUR 41.71. The Telegram review shows the exact draft, contact ID, period, share and total. Reject it in a smoke test. Never approve a fixture against a real transport. A review expires after 48 hours.

For email intake replace the manual trigger with `{"kind":"email","account":"home","provider":"fixture"}`. The trigger account is a Toro mailbox slug. Enable the server email listener and use `npm run cli -- email listen home on` for that mailbox. A missing, disabled or unmonitored mailbox blocks activation and shows a warning when you inspect it. The parameter account is the expected customer ID on the bill. The synthetic sender is `invoices@provider.example`, vouched for by a topmost `mx.example.test` authentication result with a single matching DMARC pass. Those test domains are deliberately unusable as a live provider. Unverified mail needs review. Re-fetch checks the original mailbox, UID validity, UID and Message-ID, with a 15 MiB message limit and a 60-second timeout. PDFs are limited to 10 MiB and 20 pages. The reviewed PDF takes priority. The installation has no real provider API. The optional fixture portal runs only when no document was supplied.

For a local fallback, from a private shell running as the service user, provide a PDF on stdin to a reviewed, enabled live bill revision. Include the optional run ID to resume that specific login wait. Without it Toro queues a new run. The same document checks, deduplication and separate approval still apply.

```sh
# New run
npm run automations:import -- "$automation_id" "$revision" < "$local_pdf"
# Or resume an existing login wait
npm run automations:import -- "$automation_id" "$revision" "$waiting_run_id" < "$local_pdf"
```

## Check the Android build

Use JDK 21 with `javac`, the Android SDK 35 platform and a disposable emulator. From the checkout, build the debug app and test APK. Run connected tests only with the intended test emulator attached.

```sh
cd android
./gradlew :app:testDebugUnitTest :app:assembleDebug :app:assembleDebugAndroidTest
./gradlew :app:connectedDebugAndroidTest
```

The JVM tests and instrumented Compose tests cover different paths. The standard emulator suite uses a simulated server. A separate workstation test connected the app to the compiled daemon and real Chromium fixture over private HTTPS and WSS. The Pi still needs its own preflight. Never install a test APK over a personal installation.

## Optional Pi kiosk and Android smoke test

This procedure has **not been run on a physical Raspberry Pi**. Use an isolated copy of Toro under the same non-root Linux user and systemd restrictions intended for operation. Keep the primary database, queue, browser data and test files separate from any live instance. The existing Toro service owns the runner, display, broker and private fixture. No desktop session or second service is required.

1. Check 64-bit Linux, available RAM, disk and the [pinned Playwright browser requirements](https://playwright.dev/docs/browsers). On supported Debian or Ubuntu hosts install Chromium's system libraries with the pinned Playwright CLI's `install-deps chromium` as administrator, plus `xvfb`, `util-linux` (flock) and `openssl`. As the service user run the following from the checkout. The folder must be outside the repository and owned by that user.

   ```sh
   umask 077
   private="$HOME/.local/share/toro/automations"
   mkdir -p "$private"
   ./node_modules/.bin/playwright install chromium --no-shell
   npm run automations:preflight -- "$private"
   npm test -- --maxWorkers=1 tests/automation-browser tests/automation-portal-e2e
   ```

   On Ubuntu hosts with [AppArmor user namespace restrictions](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md), Toro can use Chrome's installed sandbox helper for Playwright. Toro checks that `/opt/google/chrome/chrome-sandbox` is a regular file owned by root with mode `04755`. If the check fails, Chromium keeps its defaults. Leave AppArmor enabled and run the preflight as the service user.

   Record the actual OS, architecture, Node and Chromium versions, available memory, disk, peak summed RSS, times, namespace and seccomp flags and leftover process count. Require support for the exact distribution and architecture, both sandbox checks, zero leftovers and no skipped browser tests. If any check fails leave the browser off. Never use `--no-sandbox`. A successful workstation check cannot validate a Pi.
2. Keep Toro on loopback behind private HTTPS reachable from Android over the LAN or VPN. Set `TORO_PRIVATE_URL` to that HTTPS origin with no path. Preserve the Host and WebSocket upgrade, replace untrusted forwarding headers with the real private peer address in `X-Forwarded-For` and `https` in `X-Forwarded-Proto`. Deny public access, especially to `/api/automations/`. Do not log request headers, cookies, bodies, frames or viewer input. Leave Playwright debugging and tracing off. Do not publish a VNC or debugging port. Configure the [Android app](../android/README.md) with the same private origin, trusted certificate and owner key. Enable notifications. Firebase is optional and only wakes the phone. The existing polling fallback can take about 15 minutes.
3. Enable `TORO_AUTOMATIONS_ENABLED=true` and `TORO_AUTOMATION_BROWSER=true` on this private copy. Keep WhatsApp off. Restart the test instance. Confirm the service user can write only its own data and profile folders. Preview the fixture job. For a test with no messaging accounts, manage the job from an authenticated REST client on the phone and cancel the run at the approval wait. Use the prefix and bodies above. Create the preview with POST, then PATCH its ID with the saved revision and the full live definition. For each of `resume` and `run`, GET the saved ID and POST the returned `review` object. Copy the run ID from the response to `run`. Check it at GET `/runs/:runId` and cancel with POST `/runs/:runId/cancel`.
4. Disconnect the laptop. From the phone save a **new live revision of the fixture only**, inspect and activate it, then use **Run now**. Tap the generic **Accesso richiesto** notification or go to **Oggi → Accessi richiesti**. Verify the provider, site address, job and masked account in Toro, then tap **Accedi**. The test portal uses a random loopback port on the Pi. After a restart, review the new address if prompted. The proxy must keep WebSockets open while the app is in use.
   - Use **Scrivi** to enter `demo`, **Tab** to move to the password, then `demo` and **Invio**. Switch apps and return within five minutes. Enter `000000` for MFA and tap **Invio**. Check for **Accesso riuscito** and a dismissed notification. Returning later requires another tap on **Accedi**.
   - For a separate negative test, use `altro` as the username. This must block the download. Cancel that request before retrying.
5. Check that the notification disappears and the same run reaches `waiting_for_approval`. Confirm one PDF in the private archive. Check another heartbeat can complete during a login wait. Reject the bill in Telegram if using the configured bot, or cancel the pending run through REST. Confirm no WhatsApp send. Repeat with a delayed tap after browser expiry and a service restart. Record the observed results and verify that Chromium and Xvfb exit after the run. Turn both switches off afterwards.

The server captures the isolated Chromium page through CDP and streams JPEG frames over WSS. Typed credentials reach the Pi, so trust the Pi, its service user and private TLS endpoint. A browser profile may retain sign-in state. The grant lasts 60 seconds, is single use and bound to the device, run and browser. After a dropped connection the phone retries four times with fresh grants. If the certificate chain changes, verify the host and fingerprint independently before pairing again. TalkBack cannot read the contents of the streamed page. See the [Android sign-in guide in Italian](../android/docs/login.md).

A display closes after ten idle minutes or thirty minutes total. The pending request outlives that display. The broker checks the signed-in account on the Pi and stops input and frames before scripted retrieval. Cancelling login moves the run to review. After sign-in a temporary provider outage can keep the same private session available for automatic retries for up to ten minutes. Each retry rechecks the account. A longer outage or restart may require another sign-in. Other portal runs wait for the display to close. Non-browser jobs continue.

## Registering another trusted handler

Add an audited TypeScript `Handler` with a stable name, version, strict Zod schema and allowed triggers. Register it in `src/automations/runtime.ts` and expose its validation metadata in `src/automations/client.ts`. Preserve old versions for existing revisions. Return short result codes, guard every effect, honor the abort signal and checkpoint durable steps. A lease does not prove a remote operation failed. Use a permanent effect key or the approval ledger and reconcile uncertain delivery before taking any further action. A provider adapter must separately review trusted mailbox evidence, permitted requests, redirects, account checks and invoice fixtures.

## Recovery

| State | Owner action |
| --- | --- |
| Queued or running | Pause the configuration to prevent new work. Cancel a specific run if it should never proceed. |
| Waiting for login | Open the pending list in Toro. Request a fresh viewer if the old display expired. |
| Waiting for approval | Compare the recipient, share, total, provider and period against the bill before deciding in Telegram. An offline confirmation leaves the approval pending. Reconnect WhatsApp and review it again. |
| Review | Inspect the account, evidence and document locally. Correct the cause before any manual retry. |
| Failed | Check the attempt history, fix the cause, then use an explicit retry where allowed. A preview is a separate run. |
| Uncertain | Inspect WhatsApp and the recipient conversation manually. Never retry a possible send or create a second proposal to test it. |
| Rejected or expired | Leave the recorded decision in place. Sign-in is never approval. |

When WhatsApp delivery is uncertain, first check the recipient conversation yourself. Allow time for delayed delivery. Leave it unresolved if there is any doubt. With conclusive evidence, the owner can POST `{"checkedWhatsApp":true,"decision":"sent"}` or `{"checkedWhatsApp":true,"decision":"not_sent"}` to `/api/automations/runs/:runId/reconcile`. This writes a one-time audit entry and never sends or queues anything. A confirmed send remains deduplicated. A confirmed non-send cancels the original run. Any further attempt needs another run and a fresh Telegram approval. Toro cannot detect a message that arrives after this decision. Uncertainty unrelated to a bill has no automatic recovery.

## Disable, back up and roll back

1. Pause the configurations and reject outstanding bill proposals. Cancel pending sign-ins. For an emergency stop, set `TORO_AUTOMATIONS_ENABLED=false` and restart the existing service. This disables new automation work and approvals while reminders continue after restart. A message already handed to a transport cannot be recalled.
2. Before re-enabling, inspect pending work and remove any stale decisions. Retire a configuration to preserve its history without admitting new events.
3. For a consistent offline snapshot stop Toro and other writers, including stdio clients. Back up the primary database, `automation-queue.db` beside it, any WAL or journal files, and the private automation directory together. Protect backup permissions and encryption keys. Browser profiles can contain credentials. Exclude them from portable backups and sign in again on restore.
4. To roll back, keep automation switches off. Never run older approval code on a database with pending bill actions. Use the pre-upgrade snapshot with its matching code and lockfile, or run the current release with automations disabled. Preserve the newer snapshot for reconciliation. Compare external delivery evidence before any restored run can act.

The [accounting proposal](accounting-design.md) is design work only.

## Private browser pilots

Use a disposable copy of the daemon with a fresh database and automation directory. The supplied providers, mailbox, billing directory, passenger and documents are test data. Disconnect real messaging, listener and push integrations. Keep all personal accounts, payment details, browser profiles and production data out of this environment. A synthetic invoice can still produce a pending message in Toro. Reject the proposal.

### Rollout and migration

1. Stop the test daemon. Back up the entire private data directory, including SQLite databases and any WAL files, the Liteque queue, profiles and archive together. Do not copy the files over a running instance. Run the install, check and build commands above. On first database open the idempotent migrations in `src/db/migrate.ts` add the run and session history, budgets, version and document records, task ledger and reviewed effects. They create no new scheduled jobs. No manual SQL is needed.
2. Run `npm run automations:preflight` as the service user. Check Chromium sandboxing, display isolation, resources and cleanup. Set the private HTTPS origin and owner key as described above. Require a trusted reverse proxy, WebSocket upgrades and no buffering for event streams. Strip incoming forwarding headers before setting them from the authenticated connection. Keep bodies, headers, screen traffic and query strings out of proxy logs.
3. Enable only the switches needed below in the daemon's private environment. Restart after a setting changes. The runner, browser, learning and task flags default to false. Synthetic history defaults to true and takes effect only when learning is enabled. The fixture pilots never enable an external provider or change the configured chat model.

| Setting | Enables | Requires |
| --- | --- | --- |
| `TORO_AUTOMATIONS_ENABLED` | Durable runner | Dedicated private storage |
| `TORO_AUTOMATION_BROWSER` | Isolated Chromium, [supervision](supervision.md) and [portal sign-in](desktop.md) | Runner, private HTTPS, owner key, successful preflight |
| `TORO_AUTOMATION_LEARNING` | [Bill learning](learning.md) at `/#/procedures` | Browser |
| `TORO_FIXTURE_HISTORY` | Synthetic history of three bills and persistent demo cookie | Learning |
| `TORO_AUTOMATION_TASKS` | [Task intake](tasks.md) and [owner decisions](task-owner.md) at `/#/tasks`, budget and saved-path review at `/#/procedures` | Browser |

**Migration from the standalone pages.** The former desktop and supervision flags and pairing command have been retired. Sign in once with `TORO_API_KEY` at the exact private HTTPS origin configured in `TORO_PRIVATE_URL`. All sections share one session that lasts 30 days by default. Old links at `/accessi`, `/attivita`, `/richieste` and `/procedure` open the corresponding dashboard sections. [Proxy and session setup](desktop.md) covers the WSS endpoints and event stream. The local loopback dashboard cannot display private browser sessions.

Set `TORO_NAVIGATION_AGENT=local` for the offline pilot. The default `off` leaves deterministic steps, owner teaching and manual review available. The local option ranks approved labels by word and character similarity. Known fields use reviewed rules. The read-only invoice classifier checks an opaque recipient, redacted descriptions, amount basis, line totals and possible unrelated instructions. It may ask the owner to resolve a discrepancy. Deterministic checks still control every effect. It has no shell, external provider, coding tools, unrestricted browser or outbound approval capability. These fixture tests do not establish that it can navigate arbitrary sites. Stdio starts no browser and receives no recovery grants. The general daemon MCP tools can inspect redacted results or leave proposals for owner review.

Discovery starts at 40 model calls, 160 tools and 20 active minutes. Repair starts at 20, 80 and 10 minutes. An example setting is `TORO_NAVIGATION_LIMITS={"bill":{"repair":{"models":10}},"travel":{"discovery":{"tools":120}}}`. The other workflow keys are `support` and `invoice`. Limits also accept `activeMs` and `tokens`. `TORO_NAVIGATION_TOKEN_LIMIT` sets the shared starting token ceiling. Tokens stay unknown when no count is reported. Each run keeps its original limits, including after a retry. Only the owner can add a finite allowance at a limit in **Procedures**. A limit extension cannot authorize an action. Three failed bill repairs suspend automatic repair for that account until reviewed. If a worker dies mid-call the next worker retains the count and charges through the last heartbeat with at most one second of rounding. An interrupted tool stops for reconciliation.

Set `TORO_BROWSER_DEADLINES_MS` to a JSON object to override operation thresholds. Defaults are `{"download":300000,"model":180000,"page":90000,"step":180000}`. These describe lack of progress. Waiting for the owner has its own lifecycle. Set `TORO_INVOICE_REVIEW_AFTER_STEPS` to a positive count for an additional progress check. Zero leaves the initial and preview checks in place.

### Owner walkthrough

1. In **Automations**, create the manual synthetic bill configuration above and enable its reviewed live revision. Enable history and learning. In **Procedures** choose **Teach Toro**, open the configuration, select **Latest billing period** and confirm **Start demonstration**. Complete the synthetic portal login when prompted. In Activity, choose **Start recording**, point and click through the bill history and select the scoped download. Choose **Review steps** and **Confirm download**. Follow the [learning guide](learning.md#private-pilot) to preview and activate the candidate. A message needs a separate approval. Use **View metrics** to inspect replay and **Roll back** to restore an earlier version. **Forget session** removes local access for the selected account. It keeps the workflow and cannot revoke server-side sessions at a provider.
2. Open **Activity** at `/#/runs` to follow the run. Eligible pages stream over CDP on demand. **Watch only** accepts no input. Wait for a pause acknowledgement, take over only when offered and explicitly return control. If Toro cannot establish the previous origin, identity or checkpoint, review the run before retrying. Closing the page leaves the job intact. On Android the activity list remains in **Oggi → In corso**.
3. In authenticated personal chat try “Comprami un biglietto FlixBus per Amsterdam nelle date della prenotazione dell’ostello nella mia email”, “Apri un ticket con Luce Demo per la fattura FX-4587 addebitata due volte” or “Prepara una fattura per Rudy per ‘Consulenza tecnica’ di 560 euro totale finale”. A receipt names the run. Use `Stato run_…`, `Rispondi run_… 2 Milano, solo andata` or `Scegli run_… 3 <id>` with the actual current revision and option. Use the private request link to correct facts and review exact effects. A chat answer cannot grant permission. On the synthetic checkout the owner alone completes the payment step. Inspect the receipt before considering a task finished. After verified support submission, **Review reusable steps** offers only validated navigation labels for that account. Reuse always needs fresh inputs and a fresh submission decision.
4. To resolve a pending portal login, select the run in Activity. Check the origin and masked customer. **Open browser** takes the page from any previous device. **Close browser view** leaves the sign-in waiting. **Cancel sign-in** requests confirmation and stops for review. **Sign out** ends dashboard access. Check login verification, job outcome and the pending message independently.

### Rollback

Pause the affected automation, end viewers, and check for submissions already in flight. Record the provider reference for any verified effect. With a missing receipt use read-only reconciliation and keep the original ledger. Never use a fresh database to retry a possibly accepted action. Disable tasks and learning first. Set `TORO_FIXTURE_HISTORY=false` to test the original portal on a later learning run. Restart Toro to invalidate sessions. Keep the browser enabled if Android sign-in is still needed. Disabling the browser stops desktop access, supervision and Android portal sign-in together. Disable the runner as well for a full stop. Unused additive tables may remain in place. If a binary downgrade is required, restore the matching pre-upgrade backup offline only after reconciling all later effects. Keep the newer ledger for auditing.
