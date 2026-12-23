# Toro dashboard

[Sign in on localhost](http://127.0.0.1:3456/) with the value of `TORO_API_KEY`. You can also use the exact private HTTPS origin in `TORO_PRIVATE_URL`. Toro refuses dashboard access if the key is empty. The session lasts 30 days by default. Set `TORO_DASHBOARD_SESSION_DAYS` to a whole number from 1 to 365 to change it. Settings shows the expiry in your local time. Reloading keeps the original deadline. Signing out or restarting the server ends the session early. No pairing code is needed.

## Daily use

- Open **Activity** to follow a job or watch the current page of a browser run. A queued task gets a view when a browser becomes available. Jobs without a browser show progress and steps. You can open a run in another tab and return to it later.
- **Browser tasks** lists requests across pages. Search by goal or filter by status. Open the request to answer questions, check a proposed action or take over. Check the address before opening a private sign-in or payment view. Click inside the remote page to type. On a phone, tap the keyboard icon. Return control when finished.
- In **Procedures**, choose a bill automation and start a demonstration. Sign in to the demo portal if prompted. Start recording, move the pointer and click through to the requested bill. Review the selected steps before confirming the download. Check validation and activate the saved version. Toro records the supported actions and their targets. A different bill, a changed page or a stale click requires review. A verified support request can also supply reusable steps.
- **Approvals** gathers outstanding proposals and browser requests. Check drafts and recipients before approving. **Tool library** lists the operations published by the server, including connected MCP servers. Search by purpose or select a category. Each invocation asks for confirmation.
- Use Ctrl+K or Cmd+K to find a page. **Settings** shows which features are available. Accounts, projects and external services use the running server's configuration.

## Browser setup

The installed browser providers use synthetic sites and accounts. See [browser preflight](../docs/automations.md) for Chromium and sandbox requirements. Run the server on loopback behind a [private HTTPS proxy](../docs/desktop.md). Forward the entire site, including WebSocket upgrades and unbuffered server-sent events. Keep the debugging interface and logs private.

To exercise all installed browser features, set a private HTTPS origin and a strong key in the server environment, enable these options and restart Toro.

```dotenv
TORO_AUTOMATIONS_ENABLED=true
TORO_AUTOMATION_BROWSER=true
TORO_AUTOMATION_TASKS=true
TORO_AUTOMATION_LEARNING=true
TORO_FIXTURE_HISTORY=true
TORO_NAVIGATION_AGENT=local
```

[Supervision](../docs/supervision.md) uses CDP screencasts over authenticated WebSockets. The viewer drops stale frames and clears the canvas when you leave. Open it again after changing tabs. Sign-in and payment views are restricted to the owner. Teaching stores reviewed procedure steps and excludes passwords, keyboard input and video. See [learning](../docs/learning.md) and [task review](../docs/task-owner.md).

## Development

From the repository root, install both locked dependency sets and build.

```sh
bun install --frozen-lockfile
(cd web && bun install --frozen-lockfile)
npm run build
npm start
```

Fastify serves the static SvelteKit build from `web/build`. Deploy that folder alongside `dist`. The client uses hash routes and same-origin API requests. Changing the server key needs a restart. Keep secrets out of the web build.

For UI development, run the API with `npm run dev` and start Vite with `npm run dev:web` in another terminal. Vite forwards requests to `http://127.0.0.1:3456` by default. Override the development target with `TORO_DEV_API`. Use the built site on private HTTPS to test the live viewer. Run `npm run check:web` for Svelte checks and `npm test` for the integrated suite. When invoking Vitest directly, run `npm run build:web` first.

The EB brand files and font licenses live in [static/brand](static/brand/). [layout.css](src/routes/layout.css) maps the brand colors and typefaces to the light and dark shadcn-svelte themes.
