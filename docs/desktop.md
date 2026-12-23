# Portal sign-in from the dashboard

When a run needs a portal login, open **Activity** at `/#/runs` on Toro’s private HTTPS origin. The dashboard shows the page in the isolated Chromium instance on the server. After Toro verifies the account, the run continues on the server and you can turn off the PC. The supplied portal uses synthetic data.

## Set up the private dashboard

1. Follow the [installation and browser preflight](automations.md#optional-pi-kiosk-and-android-smoke-test). Build the dashboard with the server. Configure a strong `TORO_API_KEY` and set `TORO_PRIVATE_URL` to the exact private HTTPS origin, with no path, query or fragment.
2. Enable `TORO_AUTOMATIONS_ENABLED=true` and `TORO_AUTOMATION_BROWSER=true`, then restart Toro. Both desktop portal access and [supervision](supervision.md) start with the browser. The older desktop and supervision switches have been retired.
3. Keep Toro behind private HTTPS. Preserve the Host and Origin headers, replace untrusted forwarding headers with the real private peer address and HTTPS protocol, and pass WebSocket upgrades for `/accessi/viewer`, `/attivita/viewer` and `/api/browser-tasks/screen`. Disable buffering for `/attivita/api/events`. Keep credentials, cookies, bodies, frames and input out of logs. Never expose a debugging or VNC port.
4. Sign in once with `TORO_API_KEY` on a trusted device. This gives access to **the entire owner dashboard**, including approvals and private data. Old bookmarks at `/accessi` and `/attivita` now open Activity. One-time pairing codes and the separate sign-in page have been retired.

The dashboard also accepts a direct loopback connection for local work. Remote browser views require the configured private HTTPS origin. A session on one origin does not carry over to another.

## Sign in to the portal

1. Select the waiting run. Check the goal, full site origin and masked account. Reading the request leaves the current controller in place.
2. Choose **Open browser**. Opening the page deliberately transfers control from any previous device. If another device takes over, open the page again only when you intend to resume control.
3. Click inside the remote page to focus it. Use the mouse, wheel and keyboard. Enter, Tab, Backspace and the up and down arrows reach the site. Escape returns focus to the dashboard. Complete any additional challenge required by the portal. Use only synthetic credentials on the test fixture.
4. Toro checks the account, ends the sign-in view and resumes the job when verification succeeds. Inspect the run timeline for the outcome. A message about a bill requires its own approval.

**Close browser view** leaves the sign-in request waiting. **Cancel sign-in** asks for confirmation and sends the run to review. **Sign out** ends dashboard access on this browser. Restarting Toro ends all dashboard sessions. Portal profiles may retain site sign-in state across these actions.

If the site changes origin, review the new address before opening a fresh view. An unapproved origin stops the browser. A dropped sign-in connection can retry after 1, 2, 4 and 8 seconds with fresh grants. Automatic retries cannot take the page from another controller.

## Session and viewing limits

| Limit | Result |
| --- | --- |
| 8 failed key attempts from a peer in a minute | Further attempts are rate limited until the window ends |
| 30 days from dashboard sign-in by default | Set `TORO_DASHBOARD_SESSION_DAYS` to 1–365 whole days. Settings shows the expiry. Reloading keeps the original deadline |
| 60 seconds to redeem a single-use viewer grant | Request a fresh grant |
| 5 seconds for the first socket message | Socket closes without an image |
| 10 minutes idle or 30 minutes total for a portal login | Browser closes. The request remains available to open again |

The web client sends the key in an authorization header to `POST /api/dashboard/session`. Private HTTPS uses a host-only `__Host-toro` cookie with Secure, HttpOnly and SameSite=Strict. The server stores sessions in memory. `GET` on the same endpoint checks the session and `DELETE` signs out. The key stays out of URLs and browser storage.

## How the portal view works

The browser streams changed JPEG frames through Chrome DevTools Protocol (CDP) on the existing Playwright connection. Toro acknowledges frames and drops stale ones when delivery falls behind. Capture runs only while requested. The dashboard receives image data over WSS, with no access to the server desktop or Chromium debugging interface.

| Route | Purpose |
| --- | --- |
| `GET /accessi/api/requests` | List waiting sign-ins for the current session |
| `GET /accessi/api/requests/:runId` | Inspect a listed request |
| `POST /accessi/api/requests/:runId/open` | Request a view with `{origin, opening?}`. Supply the previous opening only on reconnect |
| `POST /accessi/api/requests/:runId/cancel` | Cancel with `{confirmed: true}` |
| `WSS /accessi/viewer` | Send `{runId, opening, grant}` first, then viewer input |

Changes require the exact origin, JSON and `X-Toro-Dashboard: 1`. The [Android sign-in API](../android/docs/login.md) retains its own device headers. Credentials typed into the remote site travel through Toro’s server. Trust the server, service user and TLS endpoint. Screen readers cannot read the contents of streamed images.

## Verify

Build the web app first. Run `npm test -- tests/automation-desktop tests/automation-login` in an isolated checkout with Playwright Chromium, Xvfb, flock and OpenSSL. Use the demo portal. A workstation test does not verify a physical Raspberry Pi or a production proxy.
