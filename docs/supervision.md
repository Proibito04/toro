# Browser supervision (M10)

**Oggi → In corso → Browser** and **Activity** at `/#/runs` on the private dashboard show the same runs, including work waiting for a browser and results after the browser has closed. One card represents one run. Its tabs and popups appear in the detail. Toro observes only browser contexts that its own worker registers.

## Enable on a private installation

Use the [automation setup and rollback guide](automations.md) for the runner, dedicated storage and browser preflight. Enable `TORO_AUTOMATIONS_ENABLED` and `TORO_AUTOMATION_BROWSER`. Both default to false. The browser now includes supervision and desktop access. Set the owner's `TORO_API_KEY` and the exact HTTPS origin in `TORO_PRIVATE_URL`, with no path, query, credentials or fragment. Connect Android to that same address. Restart after changing settings.

Use direct private HTTPS or a TLS proxy on the same host as Toro. Preserve the configured Host, set X-Forwarded-Proto to HTTPS and supply the actual private client chain in X-Forwarded-For. Forward WebSocket upgrades and stream server-sent events without buffering. Public tunnels, foreign origins and credentials in URLs are refused.

Supervision works with `TORO_NAVIGATION_AGENT=off`. [Browser tasks](tasks.md) also require `TORO_AUTOMATION_TASKS`. Use the [dashboard sign-in](desktop.md) for all web pages. The current browser adapters use local synthetic sites. Use test identities only.

## Follow a run

1. On Android tap the count marked **in corso**, or **Attività** when idle. Open a card under **Browser** or **Cronologia del browser**. For a request just started in Chat, tap **Segui**. Opening a card or a notification only loads the run.
2. Check the current step, approved page label or origin, controller, waiting time, attempt and deadline. **Ultimo progresso** tracks verified work and meaningful page changes. A worker heartbeat, repeated click or change to a URL query does not advance it. The phone, worker and Chromium have separate connection indicators.
3. Read the verified facts, attempted action, proposal and owner question separately. The budget counts reviews and navigation calls separately within the shared model limit. A missing count stays unknown. The timeline shows up to 100 recent events with timestamps and evidence references such as `E42`.
4. On a PC open **Activity** at `/#/runs` or follow `/#/runs/<runId>`. Sign in with the owner key. Old `/attivita#<runId>` bookmarks open the same dashboard. The web session lasts 30 days by default across all sections. Use **Sign out** to end it early.
5. Opening a run with an eligible live page starts a **Watch only** view. **Close browser view** stops the stream and **Open browser** reopens it. A run waiting for Chromium or a job without a page still has a status view. Portal sign-in and private handoffs require an explicit origin check before the viewer opens.

The phone shows a generic notification for an unresolved intervention and clears it after resolution. A changed reason can generate a new alert. Existing bill sign-ins use **Accedi** and bill proposals retain their own approval flow. A browser task that needs information, login, review, payment or approval links to [Browser tasks](task-owner.md) at `/#/tasks/<runId>`. Each consequential action still requires a separate decision.

During a [demonstration](learning.md#private-pilot), Activity shows **Teach Toro**. Start recording to interact with reviewed controls in the live page. Normal takeover controls are unavailable during teaching.

## Intervene safely

| Action | What happens |
| --- | --- |
| **Watch only** | Opens a read-only view on demand for up to ten minutes. Watching is unavailable off the approved origin and on sensitive steps. Leaving the view or backgrounding Android stops display. Reopening requires a new grant. |
| **Pause** | Stops new actions at the next safe boundary. An in-flight operation still has its actual status. Wait for **Paused**. An open browser can be held for up to four minutes. After that, or without a browser to hold, the run parks for review and frees the worker. |
| **Take control** | Requests exclusive control at a safe boundary on an eligible session with an account check. One device wins. Wait for **You have control** before interacting. Closing the picture leaves control with that device until return or expiry. |
| **Return to Toro** or **Resume** | Drains outstanding input and checks the origin, account, task revision and checkpoint before continuing. A handoff invalidates old element references. A failed check or expired ten-minute takeover stops for review. |
| **Cancel run** | Stops future work and closes access. An accepted payment, submission or ticket remains in effect. Check the history for completed steps. |
| **Retry** | Available only when the ledger permits a safe retry. If the result is **Esito non verificato**, inspect the provider's history first. Use the private request page to record an independently checked receipt when offered. This preserves the duplicate guard and leaves later work stopped. |

While disconnected, Android keeps the last snapshot and disables controls. Reconnection refreshes state without resubmitting a control. If another device changed the run, review the new state before acting again. A slow login, queue wait and paused work do not count as stalled operations.

The default operation deadlines in milliseconds are `{"page":90000,"step":180000,"model":180000,"download":300000}`. Set `TORO_BROWSER_DEADLINES_MS` to a JSON object overriding individual fields with integers from 1000 to 3600000. These thresholds detect lack of progress. They never authorize a retry.

## Private API and persistence

The phone sends the owner bearer header and a device UUID in `X-Toro-Device` to `/api/automations/supervision`. The PC uses `/attivita/api` with the shared [dashboard session](desktop.md#session-and-viewing-limits). The separate code exchange has been retired. Server restarts invalidate sessions and grants.

A watch stream attaches only to the authorized page using CDP over Playwright’s existing connection. Chromium emits changed JPEG frames. Toro acknowledges frames, coalesces updates, checks the active page and sensitive fields, and limits output to 15 frames per second. The dashboard decodes one frame at a time and skips stale frames.

- `GET /runs` returns up to 50 active and 20 historical runs. `GET /runs/:runId` returns one detail. Android also gets the list under `runs` in `GET /api/mobile/jobs`.
- `POST /runs/:runId/control` takes `{action, revision}`. Actions are `pause`, `resume`, `takeover`, `return`, `cancel` and `retry`. Use the server's allowed actions and the revision on screen. HTTP 409 returns the current run when available.
- `POST /runs/:runId/view` takes `{mode, revision}` with mode `watch` or `control`. A grant lasts 60 seconds and binds one client, run, revision, browser and mode. Android opens WSS at `/api/automations/supervision/viewer` with the same authorization and device headers plus `X-Toro-Run` and `X-Toro-Grant`. The PC opens `/attivita/viewer` and sends `{run, grant}` in the first message within five seconds.
- `GET /api/mobile/events` and `GET /attivita/api/events` publish `runs` events with the run ID, sequence and revision even when the job count is unchanged. Resume with `Last-Event-ID`. Deduplicate by sequence and reread the snapshot after a reset, including an unknown cursor, a cursor older than 24 hours or more than 100 changed runs.

The daemon owns supervision. SQLite triggers capture run and checkpoint transitions in the same transaction. `automation_supervision`, `automation_run_events` and `automation_browser_sessions` track controls, ordered events and session lifetimes. Restart marks orphaned sessions closed, keeps the original run ID and parks lost takeovers. Closed-run event and session history is pruned after 90 days. The ledger uses structured codes, approved origins and safe labels. It excludes prompts, hidden reasoning, raw titles, URL queries, credentials, document text, typed input and screen frames.

## Verify and disable

Use a disposable checkout and synthetic fixtures. Build the dashboard with `bun run build:web` before browser tests. Run `npx --no-install vitest run tests/automation-supervision.test.ts tests/automation-supervision-access.test.ts` at the project root. The suites cover browser contention, popups, a responsive but stalled worker, slow login, lost updates, competing controllers and stale grants. In the Android project, `./gradlew --offline testDebugUnitTest assembleDebug :app:compileDebugAndroidTestKotlin` builds the app and checks the synthetic client tests. The Compose tests in `RunFlowTest` cover navigation, read-only viewing and offline controls on a test device.

Before disabling the browser, stop new task intake, check any pending submissions and close viewers. Disable tasks and learning, set `TORO_AUTOMATION_BROWSER=false` and restart Toro. This also stops remote sign-in and supervision. Preserve the ledger for reconciliation. Accepted effects remain in place.
