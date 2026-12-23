export type BrowserErrorCode =
  | "unsupported_provider" | "aborted" | "browser_busy" | "browser_closed"
  | "browser_unavailable" | "chromium_missing" | "sandbox_blocked" | "display_unavailable" | "unsafe_profile"
  | "viewer_unavailable" | "viewer_closed" | "input_rejected"
  | "portal_unavailable" | "navigation_blocked" | "layout_changed"
  | "login_required" | "account_mismatch" | "download_rejected";

/** The code is the whole message. Playwright's own errors quote URLs, paths and page content. */
export class BrowserError extends Error {
  constructor(readonly code: BrowserErrorCode) {
    super(code);
    this.name = "BrowserError";
  }
}
