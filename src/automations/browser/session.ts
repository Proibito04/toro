import type { BrowserContext, Page } from "playwright";
import type { BillParameters, BrowserSession, ViewerInput } from "../contracts.js";
import { startDisplay, VIEW, type Display } from "./display.js";
import { BrowserError, type BrowserErrorCode } from "./errors.js";
import { browserGroup, killGroup } from "./processes.js";
import { openProfile } from "./profile.js";
import { chromiumEnvironment } from "./sandbox.js";

const PROVIDER = "fixture";
const ACCOUNT = "DEMO-001";
/** Every request the browser may start. The invoice is added only while download() runs. */
const ACTIONS = new Set(["GET /", "GET /login", "POST /login", "GET /mfa", "POST /mfa", "GET /account"]);
const INVOICE = "/invoice.pdf";
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_QUEUED_INPUTS = 64;
const KEYS = new Set(["Enter", "Tab", "Backspace", "ArrowUp", "ArrowDown"]);

/** The local fixture is the only reviewed origin. Anything else needs its own adapter. */
function reviewedOrigin(value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url?.port || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.origin !== value) {
    throw new BrowserError("unsupported_provider");
  }
  return url;
}

function launchFailure(error: unknown): BrowserErrorCode {
  const message = String(error);
  if (message.includes("Executable doesn't exist")) return "chromium_missing";
  return /no usable sandbox|setuid sandbox|running as root/i.test(message) ? "sandbox_blocked" : "browser_unavailable";
}

const navigationFailure = (error: unknown): BrowserErrorCode =>
  String(error).includes("ERR_NAME_NOT_RESOLVED") ? "navigation_blocked" : "portal_unavailable";

function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out")), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function openSession(
  root: string, fixtureOrigin: string, parameters: BillParameters, signal: AbortSignal,
): Promise<PortalSession> {
  if (parameters.provider !== PROVIDER || parameters.account !== ACCOUNT) throw new BrowserError("unsupported_provider");
  const { origin, host } = reviewedOrigin(fixtureOrigin);
  if (process.getuid?.() === 0) throw new BrowserError("sandbox_blocked");
  const checkAbort = () => { if (signal.aborted) throw new BrowserError("aborted"); };
  checkAbort();

  const undo: (() => Promise<void>)[] = [];
  let disposing: Promise<void> | undefined;
  const dispose = () => disposing ??= (async () => {
    for (let step; (step = undo.pop());) await step().catch(() => {});
  })();
  let stopDisplay = () => {};
  try {
    const profile = await openProfile(root, PROVIDER, ACCOUNT);
    undo.push(profile.release);
    const display = await startDisplay(profile.runtime);
    undo.push(display.stop);
    // Chromium exits with its display, which cuts short a launch or navigation in progress.
    stopDisplay = () => void display.stop();
    signal.addEventListener("abort", stopDisplay, { once: true });
    checkAbort();

    undo.push(async () => killGroup(browserGroup(profile.data)));
    // Loaded on demand because browser support is optional.
    const { chromium } = await import("playwright");
    const context = await chromium.launchPersistentContext(profile.data, {
      headless: false,
      chromiumSandbox: true,
      env: chromiumEnvironment(display.env),
      viewport: null,
      acceptDownloads: false,
      serviceWorkers: "block",
      permissions: [],
      // Toro's own shutdown closes the session.
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      timeout: 30_000,
      args: [
        "--kiosk", "--window-position=0,0", `--window-size=${VIEW.width},${VIEW.height}`,
        // Applies to redirects, sockets and background traffic too, which request routing does not see.
        `--host-resolver-rules=MAP ${host} ${host}, MAP * ~NOTFOUND`,
      ],
    }).catch((error) => { throw new BrowserError(launchFailure(error)); });
    const group = browserGroup(profile.data);
    undo.push(async () => {
      await within(5_000, context.close()).catch(() => {});
      killGroup(group);
    });
    const session = new PortalSession(origin, context, display, group, dispose);
    await session.start();
    checkAbort();
    return session;
  } catch (error) {
    await dispose();
    checkAbort();
    throw error instanceof BrowserError ? error : new BrowserError("browser_unavailable");
  } finally {
    signal.removeEventListener("abort", stopDisplay);
  }
}

export class PortalSession implements BrowserSession {
  readonly version: string;
  private readonly page: Page;
  private viewer?: Promise<() => Promise<void>>;
  private inputs: Promise<unknown> = Promise.resolve();
  private queued = 0;
  /** True while automation, not the owner, controls the page. */
  private scripted = false;
  private interruptedNavigation = false;
  private closed?: Promise<void>;

  constructor(
    readonly origin: string,
    private readonly context: BrowserContext,
    private readonly display: Display,
    /** Chromium's process group, for resource checks. */
    readonly group: number | undefined,
    private readonly dispose: () => Promise<void>,
  ) {
    this.version = context.browser()?.version() ?? "";
    this.page = context.pages()[0];
  }

  /** Installs every safeguard before the first request to the portal. */
  async start(): Promise<void> {
    const { context, page } = this;
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const allowed = url.origin === this.origin && (ACTIONS.has(`${request.method()} ${url.pathname}`)
        || (this.scripted && request.method() === "GET" && url.pathname === INVOICE));
      return allowed ? route.continue() : route.abort("aborted");
    });
    // Native file and print dialogs would show the owner's files. A listener makes Playwright intercept every picker.
    page.on("filechooser", () => {});
    await context.addInitScript("window.print = () => {};");
    context.on("page", (popup) => void popup.close().catch(() => {}));
    const end = () => void this.close();
    context.on("close", end);
    page.on("close", end);
    page.on("crash", end);
    await this.home();
  }

  private async home(): Promise<void> {
    const response = await this.page.goto(`${this.origin}/`, { waitUntil: "domcontentloaded", timeout: 15_000 })
      .catch((error) => { throw new BrowserError(navigationFailure(error)); });
    if (!response?.ok()) throw new BrowserError("portal_unavailable");
  }

  private onOrigin(): boolean {
    return URL.canParse(this.page.url()) && new URL(this.page.url()).origin === this.origin;
  }

  private async run<T>(failure: BrowserErrorCode, work: () => Promise<T>): Promise<T> {
    if (this.closed) throw new BrowserError("browser_closed");
    try {
      return await work();
    } catch (error) {
      if (this.closed) throw new BrowserError("browser_closed");
      throw error instanceof BrowserError ? error : new BrowserError(failure);
    }
  }

  /** Asks the portal with this browser's cookies and leaves the owner's page alone. */
  check(): Promise<"signed_in" | "login" | "mismatch"> {
    return this.run("portal_unavailable", async () => {
      // A broken connection can leave Chromium on its own error page. Only the worker's
      // interrupted account navigation may reopen the reviewed origin, never a viewer action.
      if (this.interruptedNavigation) {
        await this.home();
        this.interruptedNavigation = false;
      }
      const response = await this.context.request.get(`${this.origin}/session`, { maxRedirects: 0, timeout: 10_000 });
      try {
        if (response.status() === 401) return "login";
        if (response.status() >= 500 || response.status() === 429) throw new BrowserError("portal_unavailable");
        const body = response.status() === 200 ? await response.json().catch(() => null) : null;
        return body?.account === ACCOUNT && this.onOrigin() ? "signed_in" : "mismatch";
      } finally {
        // This read-only check can run hundreds of times during MFA.
        await response.dispose();
      }
    });
  }

  /** Ends any view first. The caller's abort closes the whole session, so no request outlives it. */
  async download(signal: AbortSignal): Promise<Buffer> {
    if (signal.aborted) throw new BrowserError("aborted");
    const abort = () => void this.close();
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await this.run("portal_unavailable", async () => {
        if (this.scripted) throw new BrowserError("browser_busy");
        this.scripted = true;
        try {
          await this.endView();
          await this.inputs;
          return await this.fetchInvoice();
        } finally {
          this.scripted = false;
        }
      });
    } catch (error) {
      if (!signal.aborted) throw error;
      await this.close();
      throw new BrowserError("aborted");
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private async fetchInvoice(): Promise<Buffer> {
    const account = `${this.origin}/account`;
    const page = await this.page.goto(account, { waitUntil: "domcontentloaded", timeout: 15_000 })
      .catch((error) => {
        const code = navigationFailure(error);
        this.interruptedNavigation = code === "portal_unavailable";
        throw new BrowserError(code);
      });
    if (!page || page.status() >= 500 || page.status() === 429) throw new BrowserError("portal_unavailable");
    const state = await this.check();
    if (state !== "signed_in") throw new BrowserError(state === "login" ? "login_required" : "account_mismatch");

    const shown = await this.page.locator("[data-account]").allTextContents();
    const links = this.page.locator("a[data-invoice]");
    if (this.page.url() !== account || shown.length !== 1 || await links.count() !== 1) {
      throw new BrowserError("layout_changed");
    }
    if (shown[0].trim() !== ACCOUNT) throw new BrowserError("account_mismatch");
    const href = await links.getAttribute("href", { timeout: 5_000 }) ?? "";
    const target = `${this.origin}${INVOICE}`;
    if (!URL.canParse(href, account) || new URL(href, account).href !== target) throw new BrowserError("download_rejected");

    // Reading inside the page keeps the bill off the disk and allows a size limit while it arrives.
    const encoded = await within(60_000, this.page.evaluate(async ({ url, max }) => {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(55_000) });
      if (response.status >= 500 || response.status === 429) {
        await response.body?.cancel();
        return false;
      }
      if (response.status !== 200 || !response.body || response.headers.get("content-type") !== "application/pdf") return null;
      const reader = response.body.getReader();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      for (let size = 0; ;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
      return (bytes as unknown as { toBase64(): string }).toBase64();
    }, { url: target, max: MAX_PDF_BYTES }));
    if (encoded === false) throw new BrowserError("portal_unavailable");
    const pdf = Buffer.from(encoded ?? "", "base64");
    if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new BrowserError("download_rejected");
    return pdf;
  }

  /** A new view replaces the previous one. */
  async view(send: (jpeg: Buffer) => void): Promise<() => Promise<void>> {
    return this.run("viewer_unavailable", async () => {
      if (this.scripted) throw new BrowserError("browser_busy");
      const previous = this.viewer;
      const viewer = (async () => {
        await previous?.then((stop) => stop(), () => {});
        // A blocked redirect leaves Chromium's error page, which offers the owner no way back.
        if (!this.onOrigin()) await this.home();
        if (this.scripted || this.closed) throw new BrowserError("viewer_closed");
        return this.display.capture(send);
      })();
      this.viewer = viewer;
      const forget = () => { if (this.viewer === viewer) this.viewer = undefined; };
      try {
        const stop = await viewer;
        return async () => {
          forget();
          await stop();
        };
      } catch (error) {
        forget();
        throw error;
      }
    });
  }

  private async endView(): Promise<void> {
    const viewer = this.viewer;
    this.viewer = undefined;
    await viewer?.then((stop) => stop(), () => {});
  }

  /** Events apply in order and only while a view is open. Errors never contain the event. */
  async input(event: ViewerInput): Promise<void> {
    if (this.queued >= MAX_QUEUED_INPUTS) throw new BrowserError("input_rejected");
    this.queued++;
    const turn = this.inputs.then(() => this.run("input_rejected", async () => {
      if (!this.viewer || this.scripted) throw new BrowserError("viewer_closed");
      await within(5_000, this.apply(event));
    })).finally(() => { this.queued--; });
    this.inputs = turn.catch(() => {});
    return turn;
  }

  /** Playwright delivers these to the page only. They cannot reach Chromium's own controls or shortcuts. */
  private async apply(event: ViewerInput): Promise<void> {
    const { mouse, keyboard } = this.page;
    switch (event.type) {
      case "tap":
        if (!(event.x >= 0 && event.x <= 1 && event.y >= 0 && event.y <= 1)) break;
        return mouse.click(Math.min(VIEW.width - 1, event.x * VIEW.width),
          Math.min(VIEW.height - 1, event.y * VIEW.height));
      case "scroll":
        if (!Number.isFinite(event.dy)) break;
        return mouse.wheel(0, Math.max(-VIEW.height, Math.min(VIEW.height, event.dy)));
      case "text":
        // Enter, Tab and Backspace have their own event.
        if (typeof event.text !== "string" || !/^\P{Cc}{1,256}$/u.test(event.text)) break;
        return keyboard.type(event.text);
      case "key":
        if (!KEYS.has(event.key)) break;
        return keyboard.press(event.key);
    }
    throw new BrowserError("input_rejected");
  }

  close(): Promise<void> {
    // Together, because a view may still be waiting for a page that only stops loading when the browser ends.
    this.closed ??= Promise.resolve().then(() => Promise.all([this.endView(), this.dispose()])).then(() => {});
    return this.closed;
  }
}
