import type { ToroDatabase } from "../db/client.js";
import { nowIso } from "../utils/ids.js";
import type { Logger } from "../utils/logger.js";
import type { FirebaseAppConfig, FirebaseClient, FirebaseMessage } from "./firebase.js";
import { listPhoneItems, type PhoneItemSources } from "./phone-notifications.js";

/** Changes that arrive together (an alert and its draft) make one push */
const SETTLE_MS = 1_000;
/** Also check without a change: quiet hours end, a failed push is tried again */
const CHECK_INTERVAL_MS = 60_000;

/** The phones that asked for push. */
export class PushDeviceStore {
  constructor(private readonly database: ToroDatabase) {
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS push_devices (
        token TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL
      );
    `);
  }

  add(token: string): void {
    const ts = nowIso();
    this.database.sqlite.prepare(`
      INSERT INTO push_devices (token, created_at, last_seen_at) VALUES (?, ?, ?)
      ON CONFLICT(token) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `).run(token, ts, ts);
  }

  remove(token: string): void {
    this.database.sqlite.prepare("DELETE FROM push_devices WHERE token = ?").run(token);
  }

  list(): string[] {
    return this.database.sqlite.prepare("SELECT token FROM push_devices ORDER BY created_at").pluck().all() as string[];
  }
}

/** Sends one message to every phone and forgets the phones that are gone. */
export async function pushToPhones(
  client: Pick<FirebaseClient, "send">, devices: PushDeviceStore, message: FirebaseMessage
): Promise<{ sent: number; errors: unknown[] }> {
  let sent = 0;
  const errors: unknown[] = [];
  await Promise.all(devices.list().map(async (token) => {
    try {
      if (await client.send(token, message) === "sent") sent++;
      else devices.remove(token);
    } catch (err) {
      errors.push(err);
    }
  }));
  return { sent, errors };
}

/**
 * Wakes the Android app as soon as its notifications have to change. The push carries no content:
 * the app reads the list from Toro over the private network and shows or removes notifications.
 */
export class PushService {
  /** Items the phones were already woken for. Empty after a restart: one extra push, which shows nothing twice. */
  private announced = new Set<string>();
  private settleTimer: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;
  private unsubscribe: Array<() => void> = [];

  constructor(
    readonly appConfig: FirebaseAppConfig,
    private readonly client: Pick<FirebaseClient, "send">,
    readonly devices: PushDeviceStore,
    private readonly sources: PhoneItemSources,
    private readonly logger: Logger
  ) {}

  start(): void {
    if (this.interval) return;
    const changed = () => this.schedule();
    this.unsubscribe = [
      this.sources.attentionService.onChange(changed),
      this.sources.approvalService.onChange(changed),
      this.sources.reminders.onChange(changed),
    ];
    if (this.sources.supervision) this.unsubscribe.push(this.sources.supervision.onChange(changed));
    if (this.sources.logins) this.unsubscribe.push(this.sources.logins.onChange(changed));
    if (this.sources.workflowMonitor) this.unsubscribe.push(this.sources.workflowMonitor.onChange(changed));
    this.interval = setInterval(changed, CHECK_INTERVAL_MS);
    this.interval.unref?.();
    this.schedule();
    this.logger.info({ phones: this.devices.list().length }, "Push notifications to the Android app are on");
  }

  stop(): void {
    for (const off of this.unsubscribe.splice(0)) off();
    if (this.interval) clearInterval(this.interval);
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.interval = this.settleTimer = null;
  }

  private schedule(): void {
    if (this.settleTimer) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      void this.check().catch((err) => this.logger.warn({ err }, "Push check failed"));
    }, SETTLE_MS);
    this.settleTimer.unref?.();
  }

  /** Compares the list with what was announced and wakes the phones if it changed. */
  async check(): Promise<void> {
    const items = listPhoneItems(this.sources);
    const waiting = new Set(items.map((item) => item.key));
    const news = items.filter((item) => item.ring && !this.announced.has(item.key)).map((item) => item.key);
    const kept = [...this.announced].filter((key) => waiting.has(key));
    const handled = kept.length < this.announced.size;
    // Set before sending, so a change during the request is compared with the new state
    this.announced = new Set([...kept, ...news]);
    if (!news.length && !handled) return;

    const { sent, errors } = await pushToPhones(this.client, this.devices, news.length
      ? { data: { type: "sync", news: "1" }, urgent: true, collapseKey: "news" }
      : { data: { type: "sync" }, urgent: false, collapseKey: "handled" });
    if (errors.length) {
      // Announce them again at the next check
      for (const key of news) this.announced.delete(key);
      this.logger.warn({ err: errors[0], failed: errors.length }, "Could not push to the phone, retrying within a minute");
    } else if (sent) {
      this.logger.debug({ news: news.length, phones: sent }, "Phone woken");
    }
  }
}
