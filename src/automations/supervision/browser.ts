import type { BrowserContext, Frame, Page } from "playwright";
import { screencast } from "../live/screencast.js";
import type { BrowserSession } from "../contracts.js";
import { newId } from "../../utils/ids.js";
import type { PageLabel } from "./labels.js";
import type { SessionView, TabView } from "./view.js";

export type Phase = "open" | "login" | "verified" | "working" | "closed";
/** What supervision needs of a session, whichever module owns it. */
export type Supervised = Pick<BrowserSession, "origin" | "view" | "input"> & {
  /** Asks the site who is signed in. Without it the page is never handed over: nobody could check it afterwards. */
  check?: BrowserSession["check"];
  /** The page Toro acts on. Without it a session has no tabs and no watch view. */
  readonly portalPage?: Page;
  /** For a session that keeps the owner's input out while it works */
  control?(who: "owner" | "toro"): Promise<void>;
};

interface Tab {
  id: string;
  parentId: string | null;
  origin: string | null;
  label: string | null;
  openedAt: string;
}
export interface BrowserChange {
  code: "tab_opened" | "tab_closed" | "page_changed" | "page_crashed";
  tab: Tab;
  /** Reached for the first time in this session: the only kind of page change that is progress */
  progress: boolean;
}

const MAX_TABS = 20;
/** A page that keeps moving must not fill the history */
const MAX_PAGE_CHANGES = 200;

/**
 * One browser session of a run, while it is open. Only Toro's own context is listened to, never
 * another browser of this machine. URLs are reduced to a reviewed origin and label at once.
 */
export class LiveBrowser {
  readonly id = newId("brw");
  readonly contextId = newId("ctx");
  phase: Phase = "open";
  private readonly tabs = new Map<Page, Tab>();
  private readonly undo: (() => void)[] = [];
  private readonly seen = new Set<string>();
  private context?: BrowserContext;
  private changes = 0;
  private ended = false;

  constructor(
    readonly runId: string,
    readonly attempt: number,
    readonly session: Supervised,
    readonly openedAt: string,
    private readonly label: PageLabel,
    private readonly now: () => string,
    private readonly onChange: (change: BrowserChange) => void,
    /** Chromium went away without `closed` */
    private readonly onLost: () => void,
  ) {}

  /** The page Toro acts on, if there is one to show. */
  get page(): Page | undefined {
    const page = this.session.portalPage;
    return page && !page.isClosed() ? page : undefined;
  }

  /** Repeatable: a session can get its page after it was announced. */
  observe(): void {
    const context = this.page?.context();
    if (!context || this.context || this.ended) return;
    this.context = context;
    this.listen(context, "page", (page: Page) => void this.add(page));
    this.listen(context, "close", () => {
      if (!this.ended) this.onLost();
    });
    for (const page of context.pages()) void this.add(page, true);
  }

  private listen(source: BrowserContext | Page, event: string, listener: (...args: never[]) => void): void {
    const emitter = source as unknown as { on(event: string, l: unknown): void; off(event: string, l: unknown): void };
    emitter.on(event, listener);
    this.undo.push(() => emitter.off(event, listener));
  }

  private async add(page: Page, first = false): Promise<void> {
    if (this.tabs.has(page) || this.tabs.size >= MAX_TABS) return;
    const tab: Tab = { id: newId("tab"), parentId: null, ...this.place(page.url()), openedAt: this.now() };
    this.tabs.set(page, tab);
    if (tab.origin && tab.label) this.seen.add(tab.label);
    this.listen(page, "framenavigated", (frame: Frame) => {
      if (frame === page.mainFrame()) this.moved(page, tab);
    });
    this.listen(page, "crash", () => this.report("page_crashed", tab));
    this.listen(page, "close", () => {
      this.tabs.delete(page);
      this.report("tab_closed", tab);
    });
    if (!first) {
      const opener = await page.opener().catch(() => null);
      tab.parentId = (opener && this.tabs.get(opener)?.id) ?? null;
    }
    this.report("tab_opened", tab);
  }

  private moved(page: Page, tab: Tab): void {
    const place = this.place(page.url());
    // Only a newly reached reviewed page can verify progress. Never retain raw paths or queries.
    const progress = !!place.origin && !!place.label && !this.seen.has(place.label);
    if (progress) this.seen.add(place.label!);
    const same = place.origin === tab.origin && place.label === tab.label;
    Object.assign(tab, place);
    // A redraw or a reload of the same page says nothing new
    if (same) return;
    if (++this.changes > MAX_PAGE_CHANGES) return;
    this.report("page_changed", tab, progress);
  }

  private place(url: string): { origin: string | null; label: string | null } {
    const at = URL.canParse(url) ? new URL(url) : null;
    if (at?.origin !== this.session.origin) return { origin: null, label: at && /^https?:$/.test(at.protocol) ? "Altro sito" : null };
    return { origin: at.origin, label: this.label(at.origin, at.pathname) ?? null };
  }

  private report(code: BrowserChange["code"], tab: Tab, progress = false): void {
    if (!this.ended) this.onChange({ code, tab: { ...tab }, progress });
  }

  /** Still on the reviewed site, as far as the browser says. */
  onOrigin(): boolean {
    const page = this.session.portalPage;
    if (!page) return true;
    return !page.isClosed() && this.place(page.url()).origin === this.session.origin;
  }

  view(): SessionView {
    const acting = this.page;
    return {
      id: this.id, contextId: this.contextId, attempt: this.attempt, phase: this.phase, origin: this.session.origin,
      openedAt: this.openedAt, closedAt: null, endReason: null,
      tabs: [...this.tabs].map(([page, tab]): TabView => ({ ...tab, acting: page === acting })),
    };
  }

  end(): void {
    this.ended = true;
    for (const undo of this.undo.splice(0)) undo();
    this.tabs.clear();
  }
}

/** Fields that only the owner may see, on his own screen. */
const SENSITIVE = [
  "input[type=password]", "input[autocomplete^=cc-]", "input[autocomplete=one-time-code]",
  "input[autocomplete$=password]", "input[name*=cardnumber i]", "input[name*=cvc i]", "input[name*=cvv i]", "input[name*=otp i]",
].join(", ");

/**
 * Null when it cannot be told, for example while the page loads: that picture is skipped. The check
 * runs in Playwright's own world, so a script of the page cannot answer in its place.
 */
async function isSensitive(page: Page): Promise<boolean | null> {
  try {
    for (const frame of page.frames()) {
      if (await frame.locator(SENSITIVE).filter({ visible: true }).count() > 0) return true;
    }
    return false;
  } catch {
    return null;
  }
}

/** Watch only the original, still authorized page. Stop before a sensitive frame leaves the server. */
export async function watchPage(
  page: () => Page | undefined, send: (jpeg: Buffer) => void, onSensitive: () => void,
): Promise<() => Promise<void>> {
  const target = page();
  if (!target) throw new Error("screen_unavailable");
  const safe = async () => {
    if (page() !== target) return false;
    const url = target.url();
    const sensitive = await isSensitive(target);
    if (sensitive) onSensitive();
    return sensitive === false && page() === target && target.url() === url;
  };
  if (!await safe()) throw new Error("screen_unavailable");
  return screencast(target, send, safe);
}
