import { watch, type FSWatcher } from "node:fs";
import type { Logger } from "../../utils/logger.js";

/**
 * Watches Radicale's storage folder on this machine (CALDAV_WATCH_DIR), so a change made on
 * the phone reaches Toro within seconds instead of at the next periodic check. One watcher
 * feeds both sync services for the shared calendar.
 */
export class DavStorageWatcher {
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly dir: string,
    private readonly logger: Logger,
    private readonly debounceMs = 1500
  ) {}

  /** Calls the listener (debounced) after Radicale wrote an item; watching starts with the first listener. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  }

  private start(): void {
    if (this.watcher) return;
    try {
      this.watcher = watch(this.dir, { recursive: true }, (_event, filename) => {
        // Radicale's own cache/lock files change on reads too: only real items count
        if (!filename || /\.Radicale\./.test(String(filename))) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          for (const listener of this.listeners) {
            try {
              listener();
            } catch {
              // one failing sync must not stop the others
            }
          }
        }, this.debounceMs);
        this.timer.unref?.();
      });
      this.watcher.on("error", (err) => {
        this.logger.warn({ err: String(err) }, "[dav] Stopped watching Radicale storage: phone changes arrive at the next check");
        this.stop();
      });
    } catch (err) {
      this.logger.warn({ err: String(err), dir: this.dir }, "[dav] Cannot watch Radicale storage: phone changes arrive at the next check");
    }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
  }
}
