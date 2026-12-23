# Browser tasks: the owner's page (M11)

Open **Browser tasks** at `/#/tasks` on the private dashboard to follow a task, answer its questions, approve one exact action or open the site on the server. The engine is described in [tasks.md](tasks.md).

```ts
import { registerTaskOwner } from "./automations/task-owner/index.js";

registerTaskOwner(app, database, tasks, TORO_API_KEY, TORO_PRIVATE_URL); // before the server listens
```

A link to one task is `/#/tasks/<runId>`. Older `/richieste#<runId>` links open the same dashboard. The run ID stays in the fragment, so it reaches no server log.

## Access

- Sign in with `TORO_API_KEY` at the private HTTPS origin in `TORO_PRIVATE_URL`. [The dashboard session](desktop.md#session-and-viewing-limits) covers tasks, Activity and Procedures for 30 days by default. Use **Sign out** to end it early.
- The dashboard sends its session cookie and `X-Toro-Dashboard: 1`. Toro validates the session and supplies the owner header internally. Direct API clients still send `Authorization: Bearer <TORO_API_KEY>` over private HTTPS. The task API rejects OAuth tokens, URL credentials and public addresses.
- Each task action uses the current revision. Signing in grants access to the page. It never approves a proposed effect.

## Calls

All paths start with `/api/browser-tasks`. Bodies are JSON and unknown properties are refused.

| Call | Body | Result |
| --- | --- | --- |
| `GET /` | | `{ items }`: up to 50 tasks, open ones first. No facts, no effects. |
| `GET /:runId` | | The engine's `TaskView`, plus the properties below |
| `GET /:runId/documents/:id` | | A document of the task, always as a download |
| `POST /:runId/respond` | `{ revision, action, input }` with `answer`, `choose`, `reject`, `keep_draft` or `returned` | The new view |
| `POST /:runId/decision` | `{ revision, action: "approve", input: { effectId, hash } }` or `{ revision, action: "accept_review", input: { checkpoint } }` | The new view |
| `POST /:runId/screen` | `{ revision, origin }` | `{ grant, expiresAt }` for the site's page |
| `POST /:runId/receipt` | `{ revision, action: "record_receipt", input: { effectId, hash, checked: true, reference } }` | Records a checked receipt for an uncertain effect only |

Added to `TaskView`:

- `screen`: `{ origin }` while the owner can open the site's page, otherwise `null`.
- `corrections`: the fields that the owner may correct for this kind of task.
- `monitor`: the compatibility link at `/attivita#<runId>`, which opens `/#/runs/<runId>` in Activity.

`/decision` is the only way to approve. It takes one reviewed action per call and refuses a list, so there is no bulk approval. MCP tools and chat handlers must never call it.

After an interruption, check the provider history first. Use the private receipt form only when the exact reference is known. Recording the reference preserves the duplicate guard and closes the stopped task once all uncertain effects have been accounted for. It cannot authorize another attempt or certify the entire task.

Errors from the engine keep their status and arrive as `{ error: "refused", message }` with an Italian message that is safe to show. Any other error has a generic message.

## The site's page

For `login`, `payment` and `takeover` choose **Continue on site**, check the displayed origin and choose **Open browser**. The page runs in isolated Chromium on the server. When finished, choose **Return to Toro** so the engine can verify the result.

1. `POST /:runId/screen` with the address that the owner has just read. The grant works once, for 60 seconds, for this task, revision and browser.
2. Open a WebSocket to `/api/browser-tasks/screen` and send `{ "runId", "grant" }` as the first message within 5 seconds.
3. The server streams CDP JPEG frames over WSS. The client sends `move`, `tap`, `scroll`, `text` and `key` input messages.

One page is open at a time. Opening it on another device closes the first. Any owner action closes it as well and waits for the last input to finish, so Toro never acts while the owner's hands are on the page.

| Close code | Meaning |
| --- | --- |
| 1001 | Toro is stopping |
| 4000 | Opened on another device |
| 4001 | The task no longer waits for the owner |
| 4002 | The grant is wrong, used or expired |
| 4004 | The browser closed |
| 4006 | The site's address changed |

What the owner types reaches the site through Toro's server. It is not logged or stored by this surface.

## What the page does

- Filters tasks by **Needs attention**, **In progress** and **Closed**. **Open browser** goes to the run in Activity.
- Shows an effect exactly as it will be sent. A form's labels and values are quoted, not translated. Hidden and direction-changing characters are made visible.
- Asks for a second tap before an approval. The second tap is tied to the effect's hash: if the proposal changes in between, the dialog closes and nothing is approved.
- Keeps what the owner is typing when the task updates.
- After something was sent, it offers no corrections and says that stopping does not take it back.
- Offers **Review reusable steps** (`/#/procedures/<runId>`) after a verified support request with recorded steps.

## Tests

| File | Covers |
| --- | --- |
| `tests/automation-task-owner.test.ts` | Access, calls, grants and the socket, with a mock engine |
| `tests/automation-task-owner-page.test.ts` | The page in headless Chromium behind a local HTTPS proxy, with a mock engine |
| `tests/automation-task-owner-engine.test.ts` | The real engine, its isolated browser and the demo sites: a trip through the calls and a support request from the phone page |

Build the dashboard with `bun run build:web` first. The page tests need `openssl` and Playwright's Chromium, the engine tests also `Xvfb` and `flock`. Without them they are skipped with a warning.

## Limits

- If a checkout moves to another authorized origin, the old viewer closes. Check the new address before opening a fresh view. An unrecognized origin cannot receive a grant.
- The site's page is a picture, so a screen reader cannot read it.
