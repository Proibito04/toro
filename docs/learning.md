# Learned bill downloads (M9)

Toro can learn how to find one requested bill on a portal page and repeat it locally with no model calls. The trusted TypeScript adapter stays the default. Learning starts only when the adapter reports a verified interface change (`layout_changed`), or when the owner asks for it.

## Private pilot

Start with the [isolated setup and owner walkthrough](automations.md#owner-walkthrough). Enable `TORO_AUTOMATIONS_ENABLED`, `TORO_AUTOMATION_BROWSER` and `TORO_AUTOMATION_LEARNING`. Leave `TORO_FIXTURE_HISTORY=true` for the three-bill demo. Sign in once with `TORO_API_KEY` on the private HTTPS origin in `TORO_PRIVATE_URL`. The [dashboard session](desktop.md#session-and-viewing-limits) lasts 30 days by default. The old `/procedure` bookmark opens **Procedures** at `/#/procedures`.

1. Choose **Teach Toro**, open an enabled live bill automation, select **Latest billing period** or **Bill named by the verified source**, then confirm **Start demonstration**. Activity opens the run at `/#/runs/<runId>`.
2. If a sign-in is required, review the origin and masked account, choose **Open browser** and sign in with the synthetic credentials. Recording is available only after account verification.
3. Choose **Start recording**. Move the pointer in the CDP view, scroll to the requested bill and click the relevant controls. Toro verifies each click against the current allowed actions. A miss or ambiguous target leaves the step unrecorded and clears any pending download selection. **Available actions** also lets you choose a control by name.
4. Use **Pause recording** and **Resume recording** to interrupt the lesson or **Discard** to abandon it. Selecting a download stages a choice. Choose **Review steps**, verify the proposed path and then **Confirm download**. **Return to Toro** ends manual recording. With local assistance enabled, the remaining work counts as discovery.
5. In **Procedures**, open **Versions** and check **Local preview**. A candidate still requires validation and the appropriate owner decision. **Forget session** removes local browser access only. The site may retain its own server-side session.

### Schedule a replay

With the kiosk and learning enabled, a bill definition also accepts a calendar trigger. For example, use `{"kind":"cron","expression":"0 9 1 * *","timezone":"Europe/Rome","misfire":"once"}` for the first of each month at 09:00 Rome time. Create the synthetic configuration, check its next dates and explicitly resume the reviewed revision. Start the demonstration manually on that configuration, select the latest period and approve the tested version. A scheduled run never starts recording. Bill validation, deduplication and separate message approval apply on every occurrence.

Pause scheduled bills before switching off learning. While disabled the daemon leaves their due dates untouched. An already queued run stops for review before opening the portal. On reactivation the saved misfire policy governs overdue occurrences, so inspect the next dates and any pending effects first. Manual and email bill triggers remain available independently.

## Integration

```ts
import { Learning, migrateLearning, type RecoveryRequest } from "./learning/index.js";

migrateLearning(sqlite);                                    // additive, repeatable
const learning = new Learning(database, privateDirectory);  // staged PDFs live in <privateDirectory>/staged

// Instead of session.download(ctx.signal)
const pdf = await learning.download(ctx, session, recover, { boundary, event });

const saved = await learning.staged(ctx);                   // optional, before opening a browser
learning.report(runId, { modelCalls, tokens });             // optional, after recovery
learning.sweep();                                           // optional, deletes staged PDFs no run needs. Every download does it too
learning.command(action, input);                            // authenticated owner surfaces only, synchronous
```

- `recover(request)` runs the agent, or offers teaching when `request.manual` is true. Return when `request.done()` is true. Throwing or returning early stops the run, and the active version stays as it was.
- `boundary` is awaited before every replayed step. `event(step, "attempted" | "verified" | "blocked")` reports it.
- `new Learning(database, directory, { requested })` can supply the invoice named by a trusted source: `requested(ctx)` returns `{ number, period }` or `null`.

```ts
interface RecoveryRequest {
  readonly mode: "discovery" | "repair";
  /** The owner asked to teach: offer the demonstration, use no model */
  readonly manual: boolean;
  snapshot(): Promise<{ state: string; controls: Choice[] }>;
  act(action: string, ref: string, input?: string): Promise<{ verified: boolean; artifact?: string }>;
  done(): boolean;
}
/** input names the value that a filter takes, and act() needs the same name. Neither ever holds the value */
interface Choice { ref: string; role: string; name: string; action: string; input?: "billingPeriod" | "invoiceNumber" }
```

Discovery and teaching start on the bill history page, with the requested bill already identified by trusted code. `snapshot()` lists only controls Toro could replay: those of the requested bill, page navigation, registered routes (`role: "route"`), a named condition (`role: "condition"`) and scrolling (`role: "region"`). In repair mode it lists only replacements for the failed step. Every snapshot replaces the previous references. `act()` returns `verified: false` when nothing happened and may be tried again. It throws a `BrowserError` when the run must stop.

## Commands

`command(action, input)` returns plain JSON. Inputs are strict: an unknown field throws `ZodError`. A decision that does not fit the current state throws an error with `statusCode` 409, an unknown ID one with 404. Accounts are always masked. No result contains invoice numbers, periods, amounts or file paths.

| Action | Input | Result |
| --- | --- | --- |
| `list` | `{}` | `Workflow[]` |
| `inspect` | `{ workflowId }` | `Workflow & { versions: Version[] }`, newest first |
| `inspect` | `{ versionId }` | `Version & { definition }` |
| `review` | `{}` or `{ workflowId }` | `Version[]` still waiting for a decision |
| `compare` | `{ from, to }` (version IDs) | `{ from, to, changes: Change[] }` |
| `preview` | `{ versionId }` | `{ live: false, steps: { step, action, target, alternative }[], stopped: string \| null }`, on saved fixtures only |
| `teach` | `{ automationId, selection? }` | `Workflow`. The automation's next manually started live run calls `recover` with `manual: true` |
| `learn` | `{ automationId, selection? }` | `Workflow`. The automation's next live run asks the agent, even if a version is active |
| `cancel` | `{ workflowId }` | `Workflow`. Drops a pending `teach` or `learn` |
| `answer` | `{ versionId, selection }` | `Version`, a new candidate with the open question answered. The old one is superseded |
| `approve` | `{ versionId, acceptIncompatible? }` | `{ activated: true, workflow }` or `{ activated: false, reason: "stale", workflow }` |
| `reject` | `{ versionId }` | `Version` |
| `rollback` | `{ workflowId, versionId, unsafe? }` | `Workflow`. `versionId` is the active version the owner sees. Returns to the version before it, or to the adapter. `unsafe: true` also stops runs that are using it |
| `pause`, `resume` | `{ workflowId }` | `Workflow`. While paused only the original adapter runs |
| `disable`, `enable` | `{ workflowId }` | `Workflow`. Turns recovery by an agent off or on. Learned steps keep working |
| `policy` | `{ workflowId, autoPromote }` | `Workflow`. Off by default |
| `propose` | `{ workflowId, definition }` | `Version`, always a candidate for the owner |
| `metrics` | `{}` or `{ workflowId }` | `Metrics[]` |

`selection` is `"latest"` (most recent billing period on the page) or `"requested"` (the invoice from a trusted source). Without it a taught version has the open question `"selection"` and cannot be approved until `answer`.

An MCP client may be given `list`, `inspect`, `review`, `compare`, `preview`, `metrics` and `propose`. Everything else is an owner decision.

```ts
interface Workflow {
  id: string; provider: string; maskedAccount: string; task: "download_bill"; adapter: string;
  paused: boolean; recovery: boolean; autoPromote: boolean;
  pending: "teach" | "learn" | null;
  active: { id: string; number: number } | null;   // null = the original adapter
  candidates: number;                               // waiting for the owner
  lastSuccessAt: string | null;
}
interface Version {
  id: string; workflowId: string; number: number; parentId: string | null;
  source: "teach" | "discovery" | "repair" | "answer" | "proposal";
  change: "first" | "selector" | "workflow";
  status: "candidate" | "active" | "superseded" | "rejected" | "stale" | "revoked";
  changes: Change[];                                // compared with its parent
  questions: "selection"[];
  validation: { passed: boolean; compatible: boolean | null; checks: { name: string; passed: boolean }[] };
  createdAt: string;
}
interface Change { step: string; kind: "added" | "removed" | "target" | "alternatives" | "other"; from: string | null; to: string | null }
interface Metrics {
  workflowId: string; runs: number; succeeded: number; successRate: number | null; lastSuccessAt: string | null;
  locators: { step: string; target: string; succeeded: number; missed: number; lastSuccessAt: string | null }[];
  suggestions: { step: string; first: string }[];
  recent: {
    runId: string; path: "adapter" | "replay" | "repair" | "discovery" | "teach"; version: number | null;
    lastStep: string | null; alternative: string | null; outcome: "succeeded" | "stopped" | null; failure: string | null;
    nextAction: "none" | "retry" | "sign_in" | "review" | "teach"; durationMs: number;
    modelCalls: number | null; tokens: number | null; interventions: number;   // null = unknown
  }[];
}
```

## How a bill is found

1. A document that an earlier attempt of the same run already has is checked again and used. No browser step is repeated.
2. A paused workflow runs the original adapter only.
3. A pending `learn` asks the agent. A pending `teach` waits for the owner, only in a run that was started by hand.
4. An active version is replayed with no model call. A run keeps its version across restarts, unless the owner withdrew it with `unsafe`.
5. Otherwise the original adapter runs. If it reports `layout_changed` and recovery is on, the agent is asked.

Trusted code chooses the bill before anything depends on it, saves the choice with the run and never changes it afterwards. Before every step it checks the sign-in and the account shown on the page. A control is found by role and exact name inside the one row that shows the requested number and period. Two matching rows or controls stop the run. Nothing is pressed.

When the control of a replayed step is gone, its saved alternatives are tried in order. If none matches, `recover` is called for that step only. The repair puts the new control first and keeps the old ones as alternatives. Changed alternatives never reorder themselves: `metrics` suggests a better order in `suggestions`, and the owner decides.

## What is stored

A step holds an action, a registered route, a role and a stable name. Names that contain an amount, an email address, a URL or three or more digits cannot be recorded, except where the number or period of the bill can become `{invoiceNumber}` or `{billingPeriod}`. Coordinates, row positions, XPath, page references and typed values are never saved.

Each version also keeps the outline of the pages it was learned on: routes, roles, names and which row was the requested one. It has no account, number, period, amount or link. Saving a version tests it on that outline with invented bills:

| Check | Expected |
| --- | --- |
| `changed_page` | finds the requested bill |
| `next_bill_reordered` | finds next month's bill with every row moved |
| `duplicate_bill`, `duplicate_control` | stops |
| `wrong_account_page`, `wrong_account_document` | stops |

`compatible` says whether it also works on the pages of its parent. Without that, `approve` needs `acceptIncompatible`.

Versions and decisions are append-only, enforced by the database. `approve` works only while the parent of the version is still the active one. Otherwise the version becomes `stale` and stays so: read its definition with `inspect` and send it to `propose`, which makes a new candidate on top of the current version. With `policy` on, Toro activates by itself only a repair that changed nothing but the control of a step and is compatible.

## Downloads and restarts

One row records every press of a download control, and it is written before the press.

| State | Meaning after a restart |
| --- | --- |
| `armed` | The portal was not asked, because Toro intercepts the page's own request. It may be pressed again |
| `requested` | The portal may have been asked. If no complete file is there, the run ends as `uncertain` and nothing is pressed |
| `staged` | The whole file is in `<privateDirectory>/staged` with mode 0600. It is checked, not downloaded again |
| `verified` | Account, number and period match. The file stays until the archive has it |
| `rejected`, `no_effect`, `archived` | Final. The file is deleted |

Files of runs in `failed`, `review` or `uncertain` stay, because the owner can still retry some of them.

## Why a run stops

| Code | Meaning |
| --- | --- |
| `login_required` | The sign-in expired. The same run continues after the owner signs in |
| `portal_unavailable` | An outage. Retried with the same version. It never counts as a changed portal |
| `layout_changed` | No saved control matches, and recovery is off or had nothing to offer |
| `account_mismatch`, `wrong_bill` | The page or document belongs to another account or bill |
| `ambiguous_bill`, `ambiguous_control` | More than one match |
| `bill_not_found`, `missing_bill_reference` | The requested bill is not listed, or no trusted source named one |
| `control_disabled`, `control_not_ready`, `input_rejected` | The portal did not accept the action |
| `unexpected_page`, `navigation_blocked` | The step led somewhere that is not reviewed |
| `download_not_started`, `download_rejected` | No document, or not a single valid PDF |
| `recovery_unresolved`, `recovery_closed` | `recover` returned without a verified document, or used its request afterwards |
| `version_revoked` | The owner withdrew the version during the run |

Errors that `recover` or `boundary` throw pass through unchanged.

## Example

1. The portal replaces its old page with a list of bills. The adapter reports `layout_changed`, the agent picks "Download PDF" in the row of the newest bill, and version 1 waits as a candidate. The bill is archived in the same run.
2. The owner approves version 1. Next month's run opens the list, finds the new row and downloads it with 0 model calls.
3. The button becomes a link named "Scarica fattura". Only `download_requested_bill` is repaired. Version 2 has the link first and the button as an alternative.
4. The owner approves version 2. The following run makes 0 model calls, also if the old button comes back.

`tests/automation-learning-replay.test.ts` and `tests/automation-learning-repair.test.ts` run these steps on the synthetic portal in a real browser.

## Migration and rollback

`migrateLearning` only adds tables and can run at every start. To stop using a learned version, send `rollback` with the active version ID. To stop using all of them, send `pause`, or turn the feature off so that `session.download()` is called as before. Older code ignores the new tables, so nothing has to be migrated back. A new `revision` in `provider.ts` starts without the old workflows, which is right when the reviewed adapter changes.

## Limits

- Only the synthetic portal has a provider in `provider.ts`. A real one needs its own number and period patterns, filters and account marker, and its routes in `session.ts`.
- A control counts as missing after 2 seconds. A portal that draws its list later needs its own readiness rule.
- Teaching is scoped to reviewed bill controls. Pointer motion and scrolling position the page. Each accepted click becomes a semantic action. Credentials, typed values and raw pointer paths stay out of the learned version.

## Workflow schema

`definition` in `inspect` and `propose`. Unknown fields, operations and conditions are refused. `requires` and `requiresAfter` are fixed by the trusted adapter for each action, so a definition cannot weaken a check.

```json
{
  "schema": 1,
  "task": "download_bill",
  "selection": "latest",
  "steps": [
    {
      "step": "open_bill_history",
      "route": "bill_history",
      "requires": ["verified_account"],
      "action": "navigate",
      "timeoutMs": 15000,
      "onTimeout": "recheck_page",
      "requiresAfter": ["bill_history_visible"]
    },
    {
      "step": "download_requested_bill",
      "route": "bill_history",
      "requires": ["verified_account", "bill_history_visible"],
      "scope": {
        "role": "row",
        "match": { "invoice_number": { "param": "invoiceNumber" }, "billing_period": { "param": "billingPeriod" } },
        "expectedMatches": 1
      },
      "action": "download",
      "target": { "role": "button", "name": "Download PDF", "exact": true },
      "alternatives": [{ "role": "link", "name": "Download invoice", "exact": true }],
      "timeoutMs": 15000,
      "onTimeout": "reconcile_download",
      "requiresAfter": ["verified_pdf", "account_matches", "invoice_matches"]
    }
  ]
}
```
