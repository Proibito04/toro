import { screencast } from "../live/screencast.js";
import { pointer } from "../live/pointer.js";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContext, ElementHandle, Page as Tab, Request, Route } from "playwright";
import type { ViewerInput } from "../contracts.js";
import { startDisplay, VIEW } from "../browser/display.js";
import { BrowserError } from "../browser/errors.js";
import { browserGroup, killGroup } from "../browser/processes.js";
import { openProfile } from "../browser/profile.js";
import { chromiumEnvironment } from "../browser/sandbox.js";
import { digest } from "./ledger.js";
import { pin } from "./policy.js";
import { startRelay, type Relay } from "./relay.js";
import { SNAPSHOT } from "./snapshot.js";
import type { Control, Page, Permit, Provider, Sent, TaskBrowser, TaskBrowserFactory } from "./types.js";

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const KEYS = new Set(["Enter", "Tab", "Backspace", "ArrowUp", "ArrowDown"]);

export interface TaskBrowserOptions {
  /** Reviewed test origins and the loopback port that serves each one. Leave it empty in production. */
  local?: ReadonlyMap<string, string>;
}

/**
 * Shared isolated Chromium: private display, one profile per provider account and one lock on
 * `root`. Pass the daemon's profile root, so workflows and tasks take turns.
 */
export function createTaskBrowser(root: string, options: TaskBrowserOptions = {}): TaskBrowserFactory {
  return (provider, signal) => open(root, provider, options.local ?? new Map(), signal);
}

async function open(
  root: string, provider: Provider, local: ReadonlyMap<string, string>, signal: AbortSignal,
): Promise<TaskBrowser> {
  if (process.getuid?.() === 0) throw new BrowserError("sandbox_blocked");
  const handoff = provider.handoffOrigins ?? [];
  const targets = await Promise.all([provider.origin, ...handoff].map((origin) => pin(origin, local)));
  const checkAbort = () => { if (signal.aborted) throw new BrowserError("aborted"); };
  checkAbort();
  const undo: (() => Promise<void>)[] = [];
  let disposing: Promise<void> | undefined;
  const dispose = () => disposing ??= (async () => {
    for (let step; (step = undo.pop());) await step().catch(() => {});
  })();
  let stopDisplay = () => {};
  try {
    const profile = await openProfile(root, provider.id, provider.account);
    undo.push(profile.release);
    const display = await startDisplay(profile.runtime);
    undo.push(display.stop);
    stopDisplay = () => void display.stop();
    signal.addEventListener("abort", stopDisplay, { once: true });
    checkAbort();
    const relays: Relay[] = [];
    for (const { address, port } of targets) {
      const relay = await startRelay(address, port);
      undo.push(relay.close);
      relays.push(relay);
    }
    const rules = targets.map(({ host }, index) => `MAP ${host} 127.0.0.1:${relays[index].port}`);
    undo.push(async () => killGroup(browserGroup(profile.data)));
    const { chromium } = await import("playwright");
    const context = await chromium.launchPersistentContext(profile.data, {
      headless: false, chromiumSandbox: true, env: chromiumEnvironment(display.env), viewport: null,
      acceptDownloads: false, serviceWorkers: "block", permissions: [],
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, timeout: 30_000,
      args: [
        "--kiosk", "--window-position=0,0", `--window-size=${VIEW.width},${VIEW.height}`,
        // Redirects, frames, sockets and background traffic meet this rule even where request routing does not.
        `--host-resolver-rules=${rules.join(", ")}, MAP * ~NOTFOUND`,
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        // The relays carry TCP only
        "--disable-quic",
      ],
    }).catch(() => { throw new BrowserError("browser_unavailable"); });
    const group = browserGroup(profile.data);
    undo.push(async () => {
      await Promise.race([context.close(), sleep(5_000, undefined, { ref: false })]).catch(() => {});
      killGroup(group);
    });
    const session = new TaskSession(provider.origin, new Set(handoff), context, relays, dispose);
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

type Raw = Omit<Page, "controls" | "rows" | "details"> & {
  controls: Omit<Control, "ref">[];
  rows: { lines: string[]; controls: number[] }[];
  details: [string, string][];
};

/** The few parts of a form control that Toro reads. This project compiles without browser types. */
interface FormField {
  type: string;
  value?: string;
  files?: Iterable<{ name: string }>;
  selectedOptions?: ArrayLike<{ text: string }>;
  form: { elements: ArrayLike<FormField>; getAttribute(name: string): string | null } | null;
  getAttribute(name: string): string | null;
}

class TaskSession implements TaskBrowser {
  private readonly tab: Tab;
  /** Elements of the last snapshot. Any later one, or a handoff, makes them invalid. */
  private refs = new Map<string, ElementHandle>();
  private owner = false;
  private sealing = false;
  private permit?: { origin: string; path?: string; left: number; once: boolean };
  /** A submission on its way to the site. Everything else waits for its answer. */
  private alone?: Promise<unknown>;
  /** Whether anything at all has left since the permit was given */
  private touched = false;
  private denied: Sent[] = [];
  private readonly loading = new Set<Request>();
  private stopView?: () => Promise<void>;
  private inputs: Promise<unknown> = Promise.resolve();
  private closed?: Promise<void>;

  constructor(
    readonly origin: string,
    private readonly handoff: ReadonlySet<string>,
    private readonly context: BrowserContext,
    private readonly relays: Relay[],
    private readonly dispose: () => Promise<void>,
  ) {
    this.tab = context.pages()[0];
  }

  /** For supervision, which only watches. */
  get portalPage(): Tab {
    return this.tab;
  }

  /** For the owner's screen: whose page this is. Null for anything that is not a reviewed address. */
  get ownerOrigin(): string | null {
    const address = this.closed ? "" : this.tab.url();
    if (!URL.canParse(address)) return null;
    const { origin, username, password } = new URL(address);
    return !username && !password && (origin === this.origin || this.handoff.has(origin)) ? origin : null;
  }

  async start(): Promise<void> {
    const { context, tab } = this;
    await context.route("**/*", (route) => this.gate(route));
    await context.routeWebSocket(/.*/, (socket) => { void socket.close(); });
    context.on("request", (request) => this.loading.add(request));
    for (const event of ["requestfinished", "requestfailed"] as const) {
      context.on(event as "requestfinished", (request) => this.loading.delete(request));
    }
    tab.on("filechooser", () => {});
    await context.addInitScript("window.print = () => {};");
    // A popup never becomes the page that Toro acts on.
    context.on("page", (popup) => void popup.close().catch(() => {}));
    const end = () => void this.close();
    context.on("close", end);
    tab.on("close", end);
    tab.on("crash", end);
  }

  /** The last word on what leaves the browser. Labels and models cannot widen it. */
  private async gate(route: Route): Promise<void> {
    await this.alone;
    const request = route.request();
    const url = new URL(request.url());
    const own = url.origin === this.origin;
    const read = request.method() === "GET" || request.method() === "HEAD";
    if (this.owner) {
      if (!own && !this.handoff.has(url.origin)) return route.abort("aborted");
      // A payment is a form too
      return !read && request.isNavigationRequest() ? this.once(route) : route.continue();
    }
    if (!own) return route.abort("aborted");
    if (read && !this.sealing) {
      this.touched = true;
      return route.continue();
    }
    const entry = { method: request.method(), path: url.pathname };
    const { permit } = this;
    if (permit && permit.left > 0 && permit.origin === url.origin && permit.path === url.pathname &&
        !url.search && request.method() === "POST" && (!permit.once || request.isNavigationRequest())) {
      permit.left--;
      this.touched = true;
      return permit.once ? this.once(route) : route.continue();
    }
    this.denied.push(entry);
    return route.abort("aborted");
  }

  /** On a connection that has carried nothing before, where Chromium never repeats a request. */
  private async once(route: Route): Promise<void> {
    const answered = route.request().response().catch(() => null);
    const alone = this.alone = Promise.race([answered, sleep(20_000, undefined, { ref: false })]);
    void alone.then(() => { if (this.alone === alone) this.alone = undefined; });
    // A read that is still open could move to the new connection and be the first to use it
    for (let tries = 0; this.loading.size > 1 && tries < 40; tries++) await sleep(50);
    await Promise.all(this.relays.map((relay) => relay.fresh()));
    await route.continue();
  }

  private async run<T>(work: () => Promise<T>, failure: "layout_changed" | "portal_unavailable" = "layout_changed"): Promise<T> {
    if (this.closed) throw new BrowserError("browser_closed");
    if (this.owner) throw new BrowserError("browser_busy");
    try {
      return await work();
    } catch (error) {
      if (this.closed) throw new BrowserError("browser_closed");
      throw error instanceof BrowserError ? error : new BrowserError(failure);
    }
  }

  open(path: string): Promise<void> {
    return this.run(async () => {
      const response = await this.tab.goto(new URL(path, this.origin).href, { waitUntil: "domcontentloaded", timeout: 15_000 });
      if (!response || response.status() >= 500 || response.status() === 429) throw new BrowserError("portal_unavailable");
      await this.settle();
    }, "portal_unavailable");
  }

  /** Loaded, and quiet for a moment. A page that never stops loading is read as it is. */
  private async settle(): Promise<void> {
    await sleep(80);
    await this.tab.waitForLoadState("load", { timeout: 15_000 }).catch(() => {});
    for (let quiet = 0, until = Date.now() + 5_000; quiet < 3 && Date.now() < until;) {
      await sleep(40);
      quiet = this.loading.size ? 0 : quiet + 1;
    }
  }

  private releaseRefs(stale: Map<string, ElementHandle> = this.refs): void {
    if (stale === this.refs) this.refs = new Map();
    for (const handle of stale.values()) void handle.dispose().catch(() => {});
  }

  read(): Promise<Page> {
    return this.run(async () => {
      if (!URL.canParse(this.tab.url()) || new URL(this.tab.url()).origin !== this.origin) {
        throw new BrowserError("portal_unavailable");
      }
      // A page that is still navigating loses its context once.
      const result = await this.tab.evaluateHandle(SNAPSHOT).catch(async () => {
        await this.settle();
        return this.tab.evaluateHandle(SNAPSHOT);
      });
      let dataHandle: Awaited<ReturnType<typeof result.getProperty>> | undefined;
      let elementsHandle: Awaited<ReturnType<typeof result.getProperty>> | undefined;
      try {
        dataHandle = await result.getProperty("data");
        elementsHandle = await result.getProperty("elements");
        const data = await dataHandle.jsonValue() as Raw;
        const elements = await elementsHandle.getProperties();
        const nextRefs = new Map<string, ElementHandle>();
        const kept = new Set<string>();
        const refs = data.controls.map((_, index) => {
          const ref = randomUUID();
          const key = String(index);
          const element = elements.get(key)?.asElement();
          if (element) {
            nextRefs.set(ref, element as ElementHandle);
            kept.add(key);
          }
          return ref;
        });
        for (const [key, handle] of elements) {
          if (!kept.has(key)) void handle.dispose().catch(() => {});
        }
        const previous = this.refs;
        this.refs = nextRefs;
        this.releaseRefs(previous);
        return {
          ...data,
          controls: data.controls.map((control, index) => ({ ...control, ref: refs[index] })),
          rows: data.rows.map((row) => ({
            lines: row.lines, text: row.lines.join(" · "), controls: row.controls.map((index) => refs[index]),
          })),
          details: Object.fromEntries(data.details),
        };
      } finally {
        await Promise.allSettled([
          dataHandle?.dispose(),
          elementsHandle?.dispose(),
          result.dispose(),
        ]);
      }
    });
  }

  private element(ref: string): ElementHandle {
    const element = this.refs.get(ref);
    if (!element) throw new BrowserError("layout_changed");
    return element;
  }

  click(ref: string): Promise<void> {
    return this.run(async () => {
      await this.element(ref).click({ timeout: 5_000 });
      await this.settle();
    });
  }
  fill(ref: string, value: string): Promise<void> {
    return this.run(() => this.element(ref).fill(value, { timeout: 5_000 }));
  }
  select(ref: string, option: string): Promise<void> {
    return this.run(async () => {
      const chosen = await this.element(ref).selectOption({ label: option }, { timeout: 5_000 });
      if (chosen.length !== 1) throw new BrowserError("layout_changed");
    });
  }
  attach(ref: string, files: { name: string; bytes: Buffer }[]): Promise<void> {
    return this.run(() => this.element(ref).setInputFiles(
      files.map(({ name, bytes }) => ({ name, mimeType: "application/octet-stream", buffer: bytes })), { timeout: 5_000 }));
  }
  value(ref: string): Promise<string> {
    return this.run(async () => {
      const read = await this.element(ref).evaluate((node) => {
        const field = node as unknown as FormField;
        if (field.selectedOptions) return field.selectedOptions[0]?.text;
        return field.type === "file" ? Array.from(field.files ?? []).map((file) => file.name).join() : field.value;
      });
      return (read ?? "").trim();
    });
  }

  refused(): Sent[] {
    return this.denied.splice(0);
  }

  destination(ref: string): Promise<{ origin: string; method: string; path: string; formHash: string } | null> {
    return this.run(async () => {
      const form = await this.element(ref).evaluate((node) => {
        const button = node as unknown as FormField;
        if (!button.form || !["submit", "image"].includes(button.type)) return null;
        return {
          action: button.getAttribute("formaction") ?? button.form.getAttribute("action") ?? "",
          method: button.getAttribute("formmethod") ?? button.form.getAttribute("method") ?? "get",
          fields: Array.from(button.form.elements, (field) =>
            [field.getAttribute("name"), field.type, field.type === "hidden" ? field.value : undefined]),
        };
      });
      if (!form) return null;
      const url = new URL(form.action, this.tab.url());
      if (url.username || url.password || url.search || url.hash) return null;
      return { origin: url.origin, path: url.pathname, method: form.method.toUpperCase(), formHash: digest(form.fields) };
    });
  }

  async permitted(permit: Permit, work: () => Promise<void>): Promise<boolean> {
    const given = this.permit = { origin: permit.origin, path: permit.path, left: permit.uses, once: permit.uses === 1 };
    this.touched = false;
    try {
      await work();
      const until = Date.now() + 5_000;
      while (given.left === permit.uses && Date.now() < until && !this.closed) await sleep(50);
      await this.settle();
      return this.touched;
    } catch (error) {
      // The button could not be pressed. Anything else may have reached the site.
      if (!this.touched && !this.closed) return false;
      throw error;
    } finally {
      this.permit = undefined;
    }
  }

  async sealed(work: () => Promise<void>, permit?: Permit): Promise<void> {
    this.sealing = true;
    if (permit) this.permit = { origin: permit.origin, path: permit.path, left: permit.uses, once: false };
    try {
      await work();
      // Autosave usually waits for a pause in the typing.
      await sleep(700);
    } finally {
      this.sealing = false;
      this.permit = undefined;
    }
  }

  /** Read inside the page, so the document never touches the disk and stops at the size limit. */
  document(ref: string): Promise<Buffer | null> {
    return this.run(async () => {
      const link = await this.element(ref).evaluate((node) => (node as unknown as { href?: string }).href);
      if (typeof link !== "string" || !URL.canParse(link) || new URL(link).origin !== this.origin) return null;
      const encoded = await this.tab.evaluate(async ({ url, max }) => {
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
        if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("application/pdf")) {
          await response.body?.cancel();
          return null;
        }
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
      }, { url: link, max: MAX_DOCUMENT_BYTES });
      const bytes = Buffer.from(encoded ?? "", "base64");
      return bytes.subarray(0, 5).toString("latin1") === "%PDF-" ? bytes : null;
    }, "portal_unavailable").catch((error) => {
      // A page that refuses the fetch leaves the ticket unavailable, not the purchase.
      if (error instanceof BrowserError && error.code === "browser_closed") throw error;
      return null;
    });
  }

  /** Takes effect before the first await: a late tap from the owner's screen cannot reach Toro's page. */
  async control(who: "owner" | "toro"): Promise<void> {
    this.owner = who === "owner";
    this.releaseRefs();
    this.denied = [];
    if (who === "toro") {
      await this.endView();
      await this.inputs;
    }
  }

  async view(send: (jpeg: Buffer) => void): Promise<() => Promise<void>> {
    if (this.closed || !this.owner) throw new BrowserError("viewer_closed");
    await this.endView();
    const stop = await screencast(this.tab, send, () => this.owner && !!this.ownerOrigin);
    if (this.closed || !this.owner) {
      await stop();
      throw new BrowserError("viewer_closed");
    }
    this.stopView = stop;
    return async () => {
      if (this.stopView === stop) this.stopView = undefined;
      await stop();
    };
  }
  private async endView(): Promise<void> {
    const stop = this.stopView;
    this.stopView = undefined;
    await stop?.();
  }

  input(event: ViewerInput): Promise<void> {
    const turn = this.inputs.then(async () => {
      if (this.closed || !this.owner || !this.stopView) throw new BrowserError("viewer_closed");
      await this.apply(event).catch((error) => { throw error instanceof BrowserError ? error : new BrowserError("input_rejected"); });
    });
    this.inputs = turn.catch(() => {});
    return turn;
  }
  private async apply(event: ViewerInput): Promise<void> {
    const { keyboard } = this.tab;
    if (event.type === "tap" || event.type === "move" || event.type === "scroll") return pointer(this.tab, event);
    if (event.type === "text" && typeof event.text === "string" && /^\P{Cc}{1,256}$/u.test(event.text)) return keyboard.type(event.text);
    if (event.type === "key" && KEYS.has(event.key)) return keyboard.press(event.key);
    throw new BrowserError("input_rejected");
  }

  close(): Promise<void> {
    this.releaseRefs();
    this.closed ??= Promise.resolve().then(() => Promise.all([this.endView().catch(() => {}), this.dispose()])).then(() => {});
    return this.closed;
  }
}
