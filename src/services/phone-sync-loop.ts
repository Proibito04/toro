import type { Logger } from "../utils/logger.js";
import { errorMessage } from "../utils/text.js";
import type { DavStorageWatcher } from "./dav/storage-watcher.js";

export interface PhoneSyncOptions {
  intervalMs: number;
  /** Watches Radicale's storage folder for instant phone changes (optional) */
  watcher?: DavStorageWatcher;
}

/** Each adapter runs independently, even when both watch the same calendar. */
export abstract class PhoneSyncLoop<Report extends { errors: string[] }> {
  private timer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private unwatch: (() => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private running: Promise<Report> | null = null;
  private again = false;
  private lastError: string | null = null;

  // Adapters check this after calendar lookup and set it again on a write conflict.
  protected dirty = true;

  protected constructor(
    private readonly logger: Logger,
    private readonly options: PhoneSyncOptions,
    private readonly messages: { started: string; recovered: string; done: string; failed: string }
  ) {}

  protected abstract subscribeLocalChanges(): () => void;
  protected abstract runSync(): Promise<Report>;
  protected abstract changedCount(report: Report): number;

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.unsubscribe = this.subscribeLocalChanges();
    this.timer = setInterval(() => void this.syncNow().catch(() => undefined), this.options.intervalMs);
    this.timer.unref?.();
    this.unwatch = this.options.watcher?.onChange(() => this.requestSync()) ?? null;
    void this.syncNow({ force: true }).catch(() => undefined);
    this.logger.info(
      { intervalMs: this.options.intervalMs, watch: this.options.watcher?.dir ?? null },
      this.messages.started
    );
  }

  stop(): void {
    this.stopped = true;
    this.again = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.unwatch?.();
    this.unwatch = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Sync soon (something changed); coalesces with a running sync. */
  requestSync(): void {
    if (this.stopped) return;
    this.dirty = true;
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.stopped) void this.syncNow().catch(() => undefined);
    }, 300);
    this.debounceTimer.unref?.();
  }

  async syncNow(options: { force?: boolean } = {}): Promise<Report> {
    if (options.force) this.dirty = true;
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.runSync()
      .then((report) => {
        if (this.lastError) this.logger.info(this.messages.recovered);
        this.lastError = null;
        if (this.changedCount(report) > 0 || report.errors.length > 0) {
          this.logger.info({ report }, this.messages.done);
        }
        return report;
      })
      .catch((err: unknown) => {
        const message = errorMessage(err);
        // Log a failing server once, not every check
        if (message !== this.lastError) this.logger.warn({ err: message }, this.messages.failed);
        this.lastError = message;
        this.dirty = true;
        throw err;
      })
      .finally(() => {
        this.running = null;
        if (this.again && !this.stopped) {
          this.again = false;
          this.requestSync();
        }
      });
    return this.running;
  }
}
