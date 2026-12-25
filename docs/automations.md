# Automations

Toro runs a checklist on demand, on a schedule, or when incoming mail matches a filter. The dashboard, Telegram and Android share the same run history. The daemon owns scheduling, permissions and execution.

## Start with a draft

1. Set a strong `TORO_API_KEY` and enable `TORO_AUTOMATIONS_ENABLED=true` in the server environment. Restart Toro. Browser support is optional. Leave it off for mail, calendar and messaging workflows.
2. Open **Automations** on the dashboard. Choose a starter, describe what you want in chat, or import one of the files below. Replace example account names, recipients, routes and file references before enabling it. Save the draft to continue on another device.
3. Validate and simulate. Inspect the steps, sample results, schedule, data access, sites, recipients, AI instructions and approval requirements. Resolve missing integrations first. Simulation uses sample data. The server may check the availability of a configured site with a credential-free HEAD request. It does not sign in, send messages, submit forms or change accounts.
4. Choose **Approve and enable** to publish the reviewed revision. A manual trigger still needs a run request. A scheduled or mail trigger can start work as soon as the revision is active.
5. Inspect a run to see its current step, duration, AI use and results. An input request resumes at the indicated step. A pause takes effect between steps. A decision made on another device invalidates the old controls.

A draft is independent of the current revision. Editing or discarding it leaves the active schedule alone. To restore an older revision, start a draft from its saved definition, then simulate and approve it. A changed draft, active revision or review can require a fresh simulation.

## Continue on another device

- **Telegram** — In the configured owner's chat, open `/automations` and tap **New**. Choose **Describe it** or **Import JSON** to start a draft. Use **Change it in chat** or **JSON** to edit it, then **Simulate and review**. Read the full review before choosing **Approve and enable**. The private dashboard link opens the same draft.
- **Android** — Open **Automazioni** from **Oggi**, **Attività** or **Strumenti** and select a run. Tap **Automazione in attesa** to see a question or approval inside the app. The [Android guide](../android/README.md#automazioni) covers setup and notifications.
- **Dashboard** — Open an automation and select **Details** in its run history. The checklist shows where a paused run will continue. For a pending file, choose **Download for review** to check the file before deciding. Another device can resolve the request while this view is open.

To message yourself on Telegram, set `recipient` to `"owner"` and leave `chatId` empty. An explicit `chatId` uses the linked personal account. WhatsApp resolves contact names through the address book and chat history. Always check the resolved address on the approval card.

## Importable examples

| Definition | What to configure |
| --- | --- |
| [Weekly email summary](workflows/weekly-summary.json) | Set the mailbox slug, AI provider and Telegram owner. The Friday schedule uses Europe/Rome. The read covers seven days and includes cached replies. |
| [Automatic attachment archive](workflows/attachment-archive.json) | Enable the email listener for the named account. Replace the sender and subject filter. Matching PDF attachments go to the private workspace. |
| [Calendar briefing](workflows/calendar-briefing.json) | Connect CalDAV, AI and the Telegram owner bot. Weekday briefings cover the following 24 hours. |
| [Portal document](workflows/retrieve-document.json) | Configure the approved site and account described below. The workflow saves the latest verified PDF. |
| [Website change alert](workflows/site-alert.json) | Configure the site and Telegram owner. The first run establishes a baseline. Later runs compare visible text and send a notification only on change. |
| [Document delivery](workflows/deliver-document.json) | Link WhatsApp, select a contact, configure AI and place the named file in the workspace. Review the resolved recipient, caption and document before delivery. |

For Telegram owner messages configure `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_CHAT_ID`. Sending to another Telegram chat also requires a connected personal account. Email history is bounded to 200 cached messages, with up to eight related messages per email by default. Without synchronized sent mail the summary may miss replies. Attachment retrieval needs the original triggering message or explicit attachment data.

The JSON field `version` identifies the workflow format. Each publication has a separate revision. Step IDs are stable. Assign an output name and use `{{report}}`, `{{contact.jid}}` or `{{steps.read}}` in later steps. A step can also have a `when` condition. Keep instructions, sites and recipients under owner control. Email, web pages and AI results can supply data to later steps but cannot grant permissions or choose a new destination. Keep credentials in the server integrations.

## Browser preflight and approved sites

Use a private HTTPS origin in `TORO_PRIVATE_URL` with the owner key. Forward WebSocket upgrades and unbuffered server-sent events to Toro on loopback. Install the project's pinned Playwright Chromium and Xvfb on the Linux host. Run `npm run automations:preflight` as the daemon user to check a sandboxed Chromium session, private display, frame capture and cleanup.

Enable `TORO_AUTOMATION_BROWSER=true`. For verified downloads also enable `TORO_AUTOMATION_LEARNING=true` and select `TORO_NAVIGATION_AGENT=local` for local navigation or teach a procedure in **Procedures**.

Set `TORO_AUTOMATION_SITES` to a JSON array in the server environment. The [example environment](../.env.example) contains a single-line version of this configuration.

```json
[
  {
    "siteId": "records",
    "origin": "https://records.example.org",
    "accounts": ["MEMBER-01"],
    "entryRoute": "home",
    "routes": { "home": "/account", "reports": "/reports" },
    "loginPaths": ["/login", "/mfa"],
    "documents": { "route": "reports", "pathPrefix": "/pdf/", "numberPrefix": "DOC" }
  }
]
```

Only approve reviewed, same-origin, server-rendered HTTPS pages. Each workflow uses one fixed site and account. A visible account marker must match the configured identifier exactly. The default selector is `[data-account]`. Sign in and complete MFA yourself in the private viewer. Routes allow read-only navigation. The adapter can follow verified links and fill explicitly allowed text filters. It blocks site scripts, arbitrary selectors and automated submission.

For downloads, each candidate in the main region must expose a document identifier such as `DOC-123` and a month such as `2026-03`. The PDF must include matching `Account:`, `Number:` and `Period:` lines. Use `selection: "requested"` with both `number` and `period` to retrieve a specific document. Toro scopes learned steps by site, account and objective, checks the document again on replay and stops on ambiguous or unverifiable results. Review or roll back learned procedures in **Procedures**.

## Approval, recovery and storage

Plan approval and permission for a particular action are separate. A pending send is tied to the reviewed recipient, message, attachment and action version. The pending file review uses the exact bytes recorded for that proposal. Its download expires when the decision is made. A permission-only approval queues the worker to check the resolved inputs again. If a Telegram file changed in the meantime, Toro asks for a fresh approval. Check delivery status in the run.

If the worker loses a receipt, check the destination directly before recording an outcome on the dashboard. Leave the run uncertain if you cannot verify it. Reconciliation records a final decision once, skips remaining steps and never retries the send. A new attempt needs a new run.

Protect the SQLite database, its backups and the private automation directory. Draft conversations, workflow inputs, intermediate results, comparison snapshots and staged approval data can contain private material. Files use paths relative to `workflow-files/` inside `TORO_AUTOMATION_DIR`, which defaults to `~/.local/share/toro/automations`. Keep that directory outside the checkout. AI actions send the chosen inputs to the configured provider.

Before upgrading, stop the old server, wait for it to exit and back up the database and private files. Run only one server per database. Startup retires legacy utility-bill configurations and provider-specific email triggers, removes queued work and withdraws pending sends. Existing archives and history remain available. Unconfirmed transmissions require manual review. General mail filters and diagnostic heartbeats remain supported.

The separate browser tasks for invoices, travel and support no longer exist, and `TORO_AUTOMATION_TASKS` has no effect. Their history stays available. A saved task cannot run, and a queued one fails without opening a browser. Retire it on the dashboard or in Telegram, then build a workflow with browser steps if you still need the job.
