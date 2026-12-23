import { screencast } from "../live/screencast.js";
import { pointer } from "../live/pointer.js";
import type { BrowserContext, Page, Request } from "playwright";
import type { BillParameters, BrowserSession, ViewerInput } from "../contracts.js";
import { startDisplay, VIEW } from "./display.js";
import { BrowserError, type BrowserErrorCode } from "./errors.js";
import { browserGroup, killGroup } from "./processes.js";
import { openProfile } from "./profile.js";
import { chromiumEnvironment } from "./sandbox.js";

const PROVIDER = "fixture";
const ACCOUNT = "DEMO-001";
/** Every request the browser may start by itself. A document is added only while Toro reads it. */
const ACTIONS = new Set(["GET /", "GET /login", "POST /login", "GET /mfa", "POST /mfa", "GET /account"]);
const INVOICE = "/invoice.pdf";
/** The portal pages a learned workflow may open, by the name it stores. Open only to automate(). */
export const ROUTES = { account: "/account", bill_history: "/bills" } as const;
export type RouteName = keyof typeof ROUTES;
/** The documents a learned workflow may ask for. The page chooses one, Toro reads it. */
const DOCUMENT = /^\/bills\/[a-f0-9]{12}\.pdf$/;
/** The only input a page of the portal takes in its address: the period filter. */
const FILTER = /^(\?(period=(\d{4}-\d{2})?)?)?$/;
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

const unavailable = (status: number) => status >= 500 || status === 429;

/** Where a request of the page leads, for the network guard and for whoever describes a control. */
export function classify(url: URL, origin: string): { route: RouteName } | { document: true } | null {
  if (url.origin !== origin || url.username || url.password) return null;
  if (DOCUMENT.test(url.pathname) && !url.search.slice(1)) return { document: true };
  const route = (Object.keys(ROUTES) as RouteName[]).find((name) => ROUTES[name] === url.pathname);
  return route && (route === "bill_history" ? FILTER.test(url.search) : !url.search) ? { route } : null;
}

/** True for a request that would replace the page or open another one, unlike a frame inside it. */
function leaves(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch {
    // A new window has no frame yet.
    return true;
  }
}

/** What trusted code may do with the page while neither the owner nor another job can touch it. */
export interface Automation {
  readonly origin: string;
  readonly page: Page;
  check(): Promise<"signed_in" | "login" | "mismatch">;
  goto(route: RouteName): Promise<void>;
  /** Throws when the page tried to leave the reviewed routes, or the portal failed to answer, since the last action. */
  assertHealthy(): void;
  act(action: () => Promise<unknown>): Promise<void>;
  /**
   * The document that one action asks for, or null when it asks for none. The page's own request never leaves
   * the browser: `requested` runs first, then Toro reads the document once, with a size limit and no redirects.
   */
  document(action: () => Promise<unknown>, timeoutMs: number, requested: () => void): Promise<Buffer | null>;
}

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
    const session = new PortalSession(origin, context, group, dispose);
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
  private ownerAtBoundary = false;
  /** Set while a learned workflow, rather than the original download, has the page. */
  private guard?: { problem?: BrowserErrorCode; armed?: (url: string) => void; wake?: () => void };
  /** The one document that may be read now. */
  private reading?: string;
  private interruptedNavigation = false;
  private closed?: Promise<void>;

  constructor(
    readonly origin: string,
    private readonly context: BrowserContext,
    /** Chromium's process group, for resource checks. */
    readonly group: number | undefined,
    private readonly dispose: () => Promise<void>,
  ) {
    this.version = context.browser()?.version() ?? "";
    this.page = context.pages()[0];
  }

  /** The page the task acts on, for trusted code that shows it. Automation goes through automate(). */
  get portalPage(): Page {
    return this.page;
  }

  /** Installs every safeguard before the first request to the portal. */
  async start(): Promise<void> {
    const { context, page } = this;
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const read = request.method() === "GET";
      const { guard } = this;
      if (read && url.href === this.reading) return route.continue();
      if (guard) {
        const own = url.origin === this.origin;
        const target = read ? classify(url, this.origin) : null;
        if (target && "route" in target) return route.continue();
        if (read && own && ACTIONS.has(`GET ${url.pathname}`)) return route.continue();
        if (target && guard.armed && ["document", "fetch", "xhr"].includes(request.resourceType())) guard.armed(url.href);
        // Images, frames and trackers are dropped in silence. Leaving the portal or sending it something is not.
        else if (leaves(request) || (own && !read)) this.trouble("navigation_blocked");
        return route.abort("aborted");
      }
      const allowed = url.origin === this.origin && ACTIONS.has(`${request.method()} ${url.pathname}`);
      return allowed ? route.continue() : route.abort("aborted");
    });
    // Redirects are not routed, so a page that failed or left the portal shows up only here.
    page.on("response", (response) => {
      if (this.guard && unavailable(response.status()) && leaves(response.request())) this.trouble("portal_unavailable");
    });
    page.on("requestfailed", (request) => {
      const reason = request.failure()?.errorText ?? "";
      if (!this.guard || reason.includes("ERR_ABORTED") || !leaves(request)) return;
      const code = navigationFailure(reason);
      this.trouble(code);
      this.interruptedNavigation ||= code === "portal_unavailable";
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
        if (unavailable(response.status())) throw new BrowserError("portal_unavailable");
        const body = response.status() === 200 ? await response.json().catch(() => null) : null;
        return body?.account === ACCOUNT && this.onOrigin() ? "signed_in" : "mismatch";
      } finally {
        // This read-only check can run hundreds of times during MFA.
        await response.dispose();
      }
    });
  }

  /** Ends any view first. The caller's abort closes the whole session, so no request outlives it. */
  private async exclusive<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw new BrowserError("aborted");
    const abort = () => void this.close();
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await this.run("portal_unavailable", async () => {
        if (this.scripted || this.ownerAtBoundary) throw new BrowserError("browser_busy");
        this.scripted = true;
        try {
          await this.endView();
          await this.inputs;
          return await work();
        } finally {
          if (this.ownerAtBoundary) await this.control("toro");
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

  download(signal: AbortSignal): Promise<Buffer> {
    return this.exclusive(signal, () => this.fetchInvoice());
  }

  /** Gives a learned workflow the page, limited to ROUTES and to the documents it is armed for. */
  automate<T>(signal: AbortSignal, work: (automation: Automation) => Promise<T>): Promise<T> {
    // The errors of its caller decide what happens to the run, so run() must not rename them.
    let failure: { error: unknown } | undefined;
    return this.exclusive(signal, async () => {
      this.guard = {};
      try {
        return await work(this.automation());
      } catch (error) {
        if (!signal.aborted && !(this.closed && error instanceof BrowserError)) failure = { error };
        throw error;
      } finally {
        this.guard = undefined;
      }
    }).catch((error) => { throw failure ? failure.error : error; });
  }

  /** The first problem since the last action counts, and ends the wait for a document. */
  private trouble(code: BrowserErrorCode): void {
    if (!this.guard) return;
    this.guard.problem ??= code;
    this.guard.wake?.();
  }

  private automation(): Automation {
    const { page, origin } = this;
    const assertHealthy = () => {
      if (this.ownerAtBoundary) throw new BrowserError("browser_busy");
      if (this.guard?.problem) throw new BrowserError(this.guard.problem);
    };
    const act = async (action: () => Promise<unknown>) => {
      if (this.ownerAtBoundary) throw new BrowserError("browser_busy");
      this.guard = {};
      await action();
      assertHealthy();
    };
    return {
      origin, page, assertHealthy, act,
      check: () => this.check(),
      goto: async (route) => {
        if (this.ownerAtBoundary) throw new BrowserError("browser_busy");
        this.guard = {};
        const response = await page.goto(origin + ROUTES[route], { waitUntil: "domcontentloaded", timeout: 15_000 })
          .catch((error) => {
            const code = navigationFailure(error);
            this.interruptedNavigation = code === "portal_unavailable";
            throw new BrowserError(code);
          });
        if (!response || unavailable(response.status())) throw new BrowserError("portal_unavailable");
      },
      document: async (action, timeoutMs, requested) => {
        if (this.ownerAtBoundary) throw new BrowserError("browser_busy");
        const urls = new Set<string>();
        let wake = () => {};
        const something = new Promise<void>((resolve) => { wake = resolve; });
        try {
          await act(() => {
            Object.assign(this.guard!, { wake, armed: (url: string) => { urls.add(url); wake(); } });
            return action();
          });
          await within(timeoutMs, something).catch(() => {});
          assertHealthy();
        } finally {
          if (this.guard) this.guard.armed = undefined;
        }
        const [url, ...others] = urls;
        if (!url) return null;
        if (others.length) throw new BrowserError("download_rejected");
        requested();
        return this.readDocument(url);
      },
    };
  }

  private async fetchInvoice(): Promise<Buffer> {
    const account = `${this.origin}/account`;
    const page = await this.page.goto(account, { waitUntil: "domcontentloaded", timeout: 15_000 })
      .catch((error) => {
        const code = navigationFailure(error);
        this.interruptedNavigation = code === "portal_unavailable";
        throw new BrowserError(code);
      });
    if (!page || unavailable(page.status())) throw new BrowserError("portal_unavailable");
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
    return this.readDocument(target);
  }

  /** Reading inside the page keeps the bill off the disk and allows a size limit while it arrives. */
  private async readDocument(target: string): Promise<Buffer> {
    this.reading = target;
    const encoded = await within(60_000, this.page.evaluate(async ({ url, max }) => {
      try {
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
      } catch (error) {
        // The connection failed. A timeout is another error, because the portal may still have answered.
        if (error instanceof TypeError) return false;
        throw error;
      }
    }, { url: target, max: MAX_PDF_BYTES })).finally(() => { this.reading = undefined; });
    if (encoded === false) throw new BrowserError("portal_unavailable");
    const pdf = Buffer.from(encoded ?? "", "base64");
    if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new BrowserError("download_rejected");
    return pdf;
  }

  /** Called only by supervision while the worker is parked at a verified boundary.
   * Never loosen the network guard or share a live document operation. */
  async control(who: "owner" | "toro"): Promise<void> {
    if (who === "toro") {
      this.ownerAtBoundary = false;
      await this.endView();
      await this.inputs;
      return;
    }
    if (this.ownerAtBoundary || this.reading || (this.scripted && !this.guard) ||
        this.guard?.armed || this.guard?.problem) throw new BrowserError("browser_busy");
    const state = await this.check();
    if (state !== "signed_in") throw new BrowserError(state === "login" ? "login_required" : "account_mismatch");
    this.ownerAtBoundary = true;
  }

  /** A new view replaces the previous one. */
  async view(send: (jpeg: Buffer) => void): Promise<() => Promise<void>> {
    return this.run("viewer_unavailable", async () => {
      if (this.scripted && !this.ownerAtBoundary) throw new BrowserError("browser_busy");
      const previous = this.viewer;
      const viewer = (async () => {
        await previous?.then((stop) => stop(), () => {});
        // A blocked redirect leaves Chromium's error page, which offers the owner no way back.
        if (!this.onOrigin()) await this.home();
        if ((this.scripted && !this.ownerAtBoundary) || this.closed) throw new BrowserError("viewer_closed");
        return screencast(this.page, send, () => !this.closed && this.onOrigin());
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
      if (!this.viewer || (this.scripted && !this.ownerAtBoundary)) throw new BrowserError("viewer_closed");
      await within(5_000, this.apply(event));
    })).finally(() => { this.queued--; });
    this.inputs = turn.catch(() => {});
    return turn;
  }

  /** Playwright delivers these to the page only. They cannot reach Chromium's own controls or shortcuts. */
  private async apply(event: ViewerInput): Promise<void> {
    const { keyboard } = this.page;
    switch (event.type) {
      case "tap":
      case "move":
      case "scroll":
        return pointer(this.page, event);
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
