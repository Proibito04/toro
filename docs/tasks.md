# Browser tasks (M11)

One audited handler, `browser_task`, turns an owner request into one durable run for travel, support requests or invoices. The installed providers, mailbox and billing directory use synthetic data.

## Local walkthrough

The feature is off by default. Follow the [private HTTPS setup](desktop.md#set-up-the-private-dashboard) with `TORO_API_KEY` and `TORO_PRIVATE_URL` configured. Enable `TORO_AUTOMATIONS_ENABLED`, `TORO_AUTOMATION_BROWSER` and `TORO_AUTOMATION_TASKS` on the isolated installation. Supervision starts with the browser. Select `TORO_NAVIGATION_AGENT=local` for offline assistance. With assistance disabled, unfamiliar pages require owner help and invoice reviews are manual.

1. Sign in once to the private dashboard. Open [Browser tasks](task-owner.md) at `/#/tasks`, choose **New task** and use **Prepare an invoice**. Select **Review task** and then **Start task**. Alternatively, send **Prepara una fattura da 560 € per Rudy** in an authorized chat. Open **Activity** at `/#/runs` to watch a live page or perform a requested handoff.
2. Provide the description and specify whether €560 is the final total or the fee. Check the recipient, amounts and preview. **Keep draft** ends this run. Any authorized remote save remains on the demo site. **Issue invoice** requires a separate decision on the current invoice.
3. For support, try **Apri un ticket con Luce Demo per la fattura FX-4587 addebitata due volte**. Inspect the complete message and attachments. A successful submission returns a case number. Saving the safe navigation steps is optional and separate.
4. For travel, try **Comprami un biglietto FlixBus per Amsterdam nelle date della prenotazione dell'ostello nella mia email**. Supply the departure city and return preference. Select an offer, check it and confirm the reservation. Only the owner can pay on the private checkout page. Toro checks the order and retrieves the synthetic ticket.

To roll back, first check open submissions against the demo portal and retain the run ledger. Disable `TORO_AUTOMATION_TASKS` and restart Toro. The demo portals keep their own history in memory, so a full daemon restart loses that history. A missing receipt never authorizes a second submission.

## Engine

```ts
import { BrowserTasks, migrateTasks, taskDefinition } from "./tasks/index.js";

migrateTasks(sqlite);                                   // after storeSql, repeatable
const tasks = new BrowserTasks(database, store, hooks); // synthetic defaults
const handler = { ...taskDefinition, execute: tasks.execute.bind(tasks) };
```

## Methods

| Method | Use |
| --- | --- |
| `canHandle(text)` | True when the text is one of the three task classes. Reads and stores nothing. |
| `intake(text, requestId)` | Stores the request and queues its run in one transaction. Returns `{ runId, duplicate, kind, revision, status, summary }`. The same `requestId` always returns the same run. Call it for authorized chats only. |
| `inspect(runId)` | The owner's view, described below. It contains private details. Use `redactTask(view)` for MCP and lock screens. |
| `respond(runId, revision, action, input)` | One owner action on the revision the owner saw. Returns the new view. |
| `execute(ctx)` | For the dispatcher only. |
| `handoff(runId)` | The live browser while the owner must sign in, pay or take over, otherwise `null`. |
| `tick()` | Closes expired handoffs and wakes runs that waited for the browser. It also runs by itself every second while needed. Call it once at startup. |
| `close()` | Daemon shutdown. |

Errors carry `statusCode` 404 for an unknown task, 409 for a stale revision or wrong state, and 422 for invalid input. Their messages are Italian and safe to show.

## Owner view

```ts
interface TaskView {
  runId: string;
  kind: "travel" | "support" | "invoice";
  goal: string;                 // the original request
  revision: number;             // send it back with respond()
  status: RunStatus;            // from the run ledger
  result: string | null;        // result code from the run ledger
  phase: string;
  summary: string;              // Italian, from verified facts only
  facts: { name: string; label: string; value: unknown; source: FactSource; evidence: string | null }[];
  pending: Pending | null;      // what the owner has to do now
  effects: EffectView[];        // every external change ever proposed, with its state
  reviews: { checkpoint: string; outcome: string; source: "ai" | "owner"; note: string | null }[];
  outcome: object | null;       // verified result: reference, legs, ticket, case or invoice status
  workflow: { available: boolean; steps: number }; // offer "Salva procedura" separately
}

interface Pending {
  kind: "details" | "choice" | "approval" | "login" | "payment" | "takeover" | "manual_review" | "browser";
  question: string;             // Italian
  fields?: { name: string; label: string; type: "text" | "boolean" | "choice"; options?: { id: string; label: string }[] }[];
  options?: { id: string; label: string; details?: Record<string, unknown> }[];
  effect?: EffectView;          // for approval and payment
  actions: string[];            // the only actions respond() accepts now, plus "answer" for corrections
}

interface EffectView {
  id: string;
  hash: string;                 // send both back to approve
  kind: "booking" | "payment" | "support_request" | "remote_draft" | "invoice_transmission";
  state: "proposed" | "approved" | "claimed" | "verified" | "uncertain" | "void" | "superseded" | "rejected";
  origin: string;
  account: string;              // masked
  payload: Record<string, unknown>; // exactly what will be sent
  expiresAt: string;
  reference: string | null;     // from the provider
}
```

## Actions

| Action | Input | Who |
| --- | --- | --- |
| `answer` | `{ values: { field: value } }` or `{ text: "Milano, solo andata" }` | Owner chat or app |
| `choose` | `{ option: "id" }` | Owner chat or app |
| `approve` | `{ effectId, hash }` | **Authenticated decision surface only** |
| `reject` | `{}` | Owner |
| `keep_draft` | `{}` | Owner. Ends an invoice task without issuing it. |
| `accept_review` | `{ checkpoint }` | **Authenticated decision surface only.** Replaces an AI review that could not run. |
| `returned` | `{}` | The owner finished signing in, paying or acting in the browser. Toro checks what happened. |

`OWNER_DECISIONS` lists the actions that MCP, a chat message or a bulk confirmation must never call. `answer` never approves anything, whatever the text says. Approve one effect per call.

An answer or a new proposal increases `revision`. Everything proposed for an older revision is superseded. A correction clears dependent facts. Once an outbound action has been claimed, its inputs are locked.

The decision binds the run, revision, expiry, site, full account, reviewed payload and form destination. The owner sees a masked account. A changed form, amount, billing record or attachment invalidates the approval. Immediately before a submission the executor checks the current form again and spends the approval in a SQLite transaction. If the final control is ambiguous, the owner takes over and Toro checks the history afterwards.

## Run states

| Ledger status and result | Meaning |
| --- | --- |
| `waiting_for_approval` + `needs_details`, `needs_choice`, `needs_approval`, `needs_payment`, `needs_takeover`, `needs_review`, `needs_browser` | Waiting for the owner, or for the browser. The worker is free. |
| `waiting_for_login` + `login_required` | Sign-in. `returned` resumes it. |
| `transient` | Safe automatic retry. After a submission it only reads the provider's history. |
| `uncertain` + `outcome_unverified` | The provider may have accepted the request. Nothing is sent again. |
| `rejected` | The owner declined before sending, or the portal still shows no submission or payment after the owner declined a handoff. |
| `review` + `paused_by_owner` | Resume the same run. An already claimed submission can only be reconciled. |
| `review` + `invoice_rejected` | The portal received the document and rejected it. The receipt stays with the run. |
| `review` + `ticket_missing` | Partial completion. The payment is confirmed, the ticket is not available yet. A retry only looks for the ticket. |
| `review` + another code | Stopped with a specific reason. |
| `succeeded` | A typed check found the evidence, or the task ended at the draft or existing match that was requested. |

The run keeps its ID through questions, corrections, restarts and handoffs. The owner may pause all tasks by pausing the automation named `Attività nel browser`, which `intake` creates once. Editing or retiring it cancels open tasks.

## Hooks

- `event(runId, step, outcome, actor)` receives short codes, never page text or values.
- `boundary(ctx)` runs before each browser action. Block there while paused.
- `charge(runId, mode, kind, work)` wraps every model, tool and review call. Local replay of known steps is not charged. The mode is chosen once per run and stored.

When a hook must end the attempt, for example because the budget is used up, throw an error with an `outcome: Outcome` property. The handler returns that outcome.

## Dependencies

Each one is optional and defaults to a synthetic version. Inject others through the fourth constructor argument.

| Name | Role |
| --- | --- |
| `mail` | Read-only search for the sources that the request authorized |
| `providers` | Verified web origins by task class and name. Never derived from an email link. |
| `billing` | Issuer, customers, versioned charges and document history |
| `profile` | The passenger's name |
| `documents` | Attachments by opaque reference |
| `procedures` | Known workflows with typed inputs. Connect M9 here. |
| `planner` | Chooses the next step on an unfamiliar site or repairs one step. `null` turns it off. |
| `reviewer` | Read-only review at checkpoints. `null` shows a manual review. |
| `checkpoints` | Required invoice reviews and the number of verified steps before a progress review. |
| `session` | Reports the task browser lifecycle to supervision. |
| `browser` | Opens the isolated browser. `createTaskBrowser(root, options)` is the real one. |
| `now` | Clock |

Pass the shared profile root to `createTaskBrowser` in the daemon. Its lock allows one Chromium for bills and tasks together.

## Verification

Run `npm test -- tests/automation-tasks*.test.ts` in an isolated checkout with Playwright Chromium, Xvfb and flock. The scenarios use temporary SQLite files and profiles, synthetic mail and loopback sites. The bundled word-based planner and deterministic reviewer exercise the interfaces. These tests do not establish that a separately configured model can navigate a previously unseen public service.
