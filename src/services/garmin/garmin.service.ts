import { promises as fs } from "node:fs";
import path from "node:path";
import type { AppConfig } from "../../config/env.js";
import type { Logger } from "../../utils/logger.js";
import { errorMessage } from "../../utils/text.js";
import { GarminApiError, GarminClient, newFetchStats, type FetchStats, type QueryValue } from "./client.js";
import { addDays, daysBetween, gmtIso, isValidTimeZone, isoInZone, localDate, localWall, parseGmt, splitRange } from "./dates.js";
import { decodeFit, extractActivityFile, fitSizeBytes, productName, type FitActivity, type FitDevice } from "./fit.js";
import { dedupeActivities } from "./analytics.js";
import { arr, clean, g, num, obj, str, type Json } from "./transform.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Longest inclusive range each endpoint accepts per request (Garmin's OpenAPI document). */
export const MAX_WINDOW_DAYS = {
  dailySummaries: 365, // "up to a maximum of 1 year"
  sleep: 31,
  hrv: 365,
  bodyBattery: 31,
  steps: 28,
  stress: 28,
  hydration: 31,
  weight: 364,
  wellnessActivities: 31,
  vo2max: 365,
} as const;

/** Garmin caps activity search pages. */
export const ACTIVITY_PAGE_SIZE = 45;
const ID_PATH = /^\/(activity-service\/activity\/\d|download-service\/)/;

/** Context of one tool call: user time zone/date, cache policy and request bookkeeping. */
export interface GarminQuery {
  tz: string;
  today: string;
  refresh: boolean;
  stats: FetchStats;
  notes: string[];
}

export interface ActivityFilters {
  activityType?: string;
  activitySubType?: string;
  eventType?: string;
  search?: string;
  minDistance?: number;
  maxDistance?: number;
  minDuration?: number;
  maxDuration?: number;
  minElevation?: number;
  maxElevation?: number;
  favorite?: 0 | 1;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  excludeChildren?: boolean;
}

interface FitCacheEntry {
  fit: FitActivity | null;
  files: string[];
  size: number;
}

export interface GarminServiceOptions {
  defaultTz: string;
  exportDir: string | null;
  logger?: Logger;
  fitCacheMaxBytes?: number;
}

export class GarminService {
  private tzCache: { tz: string; at: number } | null = null;
  private readonly fitCache = new Map<number, FitCacheEntry>();
  private fitCacheBytes = 0;
  private readonly fitInFlight = new Map<number, Promise<FitCacheEntry>>();

  constructor(
    readonly client: GarminClient,
    private readonly opts: GarminServiceOptions
  ) {}

  /** Resolves the user's time zone (Garmin profile, else Toro's TZ) and local date. */
  async query(refresh = false): Promise<GarminQuery> {
    const stats = newFetchStats();
    const tz = await this.timeZone(stats);
    return { tz, today: localDate(tz), refresh, stats, notes: [] };
  }

  private async timeZone(stats: FetchStats): Promise<string> {
    if (this.tzCache && Date.now() - this.tzCache.at < 6 * HOUR) return this.tzCache.tz;
    let tz = this.opts.defaultTz;
    try {
      const settings = await this.client.getJson<Json>("/userprofile-service/userprofile/settings", { ttlMs: HOUR, stats });
      const fromProfile = str(settings?.timeZone);
      if (fromProfile && isValidTimeZone(fromProfile)) tz = fromProfile;
    } catch (err) {
      // Authentication problems must surface; anything else falls back to Toro's TZ
      if (err instanceof GarminApiError && err.code === "auth") throw err;
    }
    this.tzCache = { tz, at: Date.now() };
    return tz;
  }

  /** Recent days still change as devices sync; older days are effectively immutable. */
  ttlFor(to: string, q: GarminQuery): number {
    const age = daysBetween(to <= q.today ? to : q.today, q.today) - 1;
    if (age <= 1) return 3 * MIN;
    if (age <= 7) return 30 * MIN;
    return 6 * HOUR;
  }

  /** GET through the client. A 404 from a date-based endpoint means "nothing recorded" (null); for an id it is an error. */
  private async get<T = unknown>(q: GarminQuery, pathname: string, ttlMs: number, params?: Record<string, QueryValue>): Promise<T | null> {
    try {
      return await this.client.getJson<T>(pathname, { params, ttlMs, refresh: q.refresh, stats: q.stats });
    } catch (err) {
      if (err instanceof GarminApiError && err.code === "not_found" && !ID_PATH.test(pathname)) return null;
      throw err;
    }
  }

  /** Fetches from..to in the windows an endpoint accepts (in parallel, bounded by the client). */
  private async windowed(from: string, to: string, maxDays: number, fetchWindow: (a: string, b: string) => Promise<unknown>): Promise<unknown[]> {
    const windows = splitRange(from, to, maxDays);
    const pages = await Promise.all(windows.map(([a, b]) => fetchWindow(a, b)));
    return pages.flatMap((p) => (Array.isArray(p) ? p : p ? [p] : []));
  }

  /** One row per calendar date (later windows win; Garmin sometimes repeats boundary days). */
  private byDate(rows: unknown[], dateOf: (r: Json) => unknown): Json[] {
    const map = new Map<string, Json>();
    for (const r of rows) {
      const o = obj(r);
      const d = str(dateOf(o ?? {}))?.slice(0, 10);
      if (o && d) map.set(d, o);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
  }

  // ------------------------------------------------------------------ wellness sources

  async dailySummaries(q: GarminQuery, from: string, to: string): Promise<Json[]> {
    const rows = await this.windowed(from, to, MAX_WINDOW_DAYS.dailySummaries, async (a, b) => {
      const page = await this.get<Json>(q, "/usersummary-service/v2/dailysummaries", this.ttlFor(b, q), { startDate: a, endDate: b });
      return arr(page?.data ?? page);
    });
    return this.byDate(rows, (r) => r.calendarDate);
  }

  /** v1 daily summary: the only place with the account's last-sync time. */
  userSummary(q: GarminQuery, date: string): Promise<Json | null> {
    return this.get<Json>(q, "/usersummary-service/usersummary/daily", this.ttlFor(date, q), { calendarDate: date });
  }

  async sleeps(q: GarminQuery, from: string, to: string): Promise<Json[]> {
    const rows = await this.windowed(from, to, MAX_WINDOW_DAYS.sleep, (a, b) =>
      this.get(q, "/sleep-service/sleep/dailySleepSummariesByDate", this.ttlFor(b, q), { startDate: a, endDate: b })
    );
    return this.byDate(rows, (r) => r.calendarDate);
  }

  sleepDay(q: GarminQuery, date: string): Promise<Json | null> {
    return this.get<Json>(q, "/sleep-service/sleep/dailySleep", this.ttlFor(date, q), { date });
  }

  async hrvSummaries(q: GarminQuery, from: string, to: string): Promise<Json[]> {
    const rows = await this.windowed(from, to, MAX_WINDOW_DAYS.hrv, async (a, b) => {
      const page = await this.get<Json>(q, `/hrv-service/hrv/daily/${a}/${b}`, this.ttlFor(b, q));
      return arr(page?.hrvSummaries);
    });
    return this.byDate(rows, (r) => r.calendarDate);
  }

  hrvDay(q: GarminQuery, date: string): Promise<Json | null> {
    return this.get<Json>(q, `/hrv-service/hrv/${date}`, this.ttlFor(date, q));
  }

  heartRateDay(q: GarminQuery, date: string): Promise<Json | null> {
    return this.get<Json>(q, "/wellness-service/wellness/dailyHeartRate", this.ttlFor(date, q), { date });
  }

  async bodyBattery(q: GarminQuery, from: string, to: string): Promise<Json[]> {
    const rows = await this.windowed(from, to, MAX_WINDOW_DAYS.bodyBattery, (a, b) =>
      this.get(q, "/wellness-service/wellness/bodyBattery/reports/daily", this.ttlFor(b, q), { startDate: a, endDate: b })
    );
    return this.byDate(rows, (r) => r.date);
  }

  spo2Day(q: GarminQuery, date: string): Promise<Json | null> {
    return this.get<Json>(q, `/wellness-service/wellness/daily/spo2acclimation/${date}`, this.ttlFor(date, q));
  }

  /** Weight summaries; windows are merged and the range average recomputed when split. */
  async weight(q: GarminQuery, from: string, to: string, includeAll: boolean): Promise<{ days: Json[]; average: Json | null; previous: Json | null; next: Json | null }> {
    const windows = splitRange(from, to, MAX_WINDOW_DAYS.weight);
    const pages = await Promise.all(
      windows.map(([a, b]) => this.get<Json>(q, `/weight-service/weight/range/${a}/${b}`, this.ttlFor(b, q), { includeAll }))
    );
    const days = this.byDate(pages.flatMap((p) => arr(p?.dailyWeightSummaries)), (r) => r.summaryDate);
    return {
      days,
      average: windows.length === 1 ? obj(pages[0]?.totalAverage) ?? null : null,
      previous: obj(pages[0]?.previousDateWeight) ?? null,
      next: obj(pages[pages.length - 1]?.nextDateWeight) ?? null,
    };
  }

  weightGoals(q: GarminQuery, from: string, to: string): Promise<Json | null> {
    return this.get<Json>(q, `/goal-service/goal/user/effective/weightgoal/${from}/${to}`, this.ttlFor(to, q));
  }

  foodLog(q: GarminQuery, date: string): Promise<Json | null> {
    return this.get<Json>(q, `/nutrition-service/food/logs/${date}`, this.ttlFor(date, q), { includeMedia: false });
  }

  async vo2max(q: GarminQuery, from: string, to: string, sport?: string[]): Promise<unknown[]> {
    return this.windowed(from, to, MAX_WINDOW_DAYS.vo2max, (a, b) =>
      this.get(q, `/metrics-service/metrics/maxmet/daily/${a}/${b}`, this.ttlFor(b, q), sport?.length ? { sport } : undefined)
    );
  }

  fitnessAge(q: GarminQuery, date: string): Promise<unknown> {
    return this.get(q, `/fitnessage-service/fitnessage/v2/${date}`, this.ttlFor(date, q));
  }

  async wellnessActivities(q: GarminQuery, from: string, to: string): Promise<Json[]> {
    const rows = await this.windowed(from, to, MAX_WINDOW_DAYS.wellnessActivities, (a, b) =>
      this.get(q, `/wellnessactivity-service/activity/summary/range/${a}/${b}`, this.ttlFor(b, q))
    );
    return rows.map((r) => obj(r) ?? {});
  }

  menstrualSummary(q: GarminQuery, date: string): Promise<Json | null> {
    return this.get<Json>(q, `/periodichealth-service/menstrualcycle/summary/${date}`, this.ttlFor(date, q));
  }

  menstrualDay(q: GarminQuery, date: string): Promise<Json | null> {
    return this.get<Json>(q, `/periodichealth-service/menstrualcycle/dayview/${date}`, this.ttlFor(date, q), { todayDate: q.today, includeAnalysis: true });
  }

  profile(q: GarminQuery): Promise<Json | null> {
    return this.get<Json>(q, "/userprofile-service/userprofile/settings", HOUR);
  }

  async heartRateZones(q: GarminQuery): Promise<Json[]> {
    return arr(await this.get(q, "/biometric-service/heartRateZones/v2", HOUR)).map((z) => obj(z) ?? {});
  }

  async activityTypes(q: GarminQuery): Promise<Json[]> {
    return arr(await this.get(q, "/activity-service/activity/activityTypes/simple", 48 * HOUR)).map((t) => obj(t) ?? {});
  }

  /** Raw GET for the escape-hatch tool. */
  raw(q: GarminQuery, pathname: string, params?: Record<string, QueryValue>): Promise<unknown> {
    return this.get(q, pathname, 3 * MIN, params);
  }

  // ------------------------------------------------------------------ activities

  private activityParams(from: string | undefined, to: string | undefined, f: ActivityFilters, start: number, limit: number): Record<string, QueryValue> {
    return {
      start,
      limit,
      startDate: from,
      endDate: to,
      activityType: f.activityType,
      activitySubType: f.activitySubType,
      eventType: f.eventType,
      search: f.search,
      minDistance: f.minDistance,
      maxDistance: f.maxDistance,
      minDuration: f.minDuration,
      maxDuration: f.maxDuration,
      minElevation: f.minElevation,
      maxElevation: f.maxElevation,
      favorite: f.favorite,
      sortBy: f.sortBy,
      sortOrder: f.sortOrder,
      excludeChildren: f.excludeChildren === false ? false : undefined,
    };
  }

  /** One page window [offset, offset+limit) of matching activities, newest first by default. */
  async searchActivities(q: GarminQuery, from: string | undefined, to: string | undefined, f: ActivityFilters, offset: number, limit: number): Promise<{ rows: Json[]; exhausted: boolean }> {
    const ttl = this.ttlFor(to ?? q.today, q);
    const rows: Json[] = [];
    let cursor = offset;
    let exhausted = false;
    while (rows.length < limit) {
      const size = Math.min(ACTIVITY_PAGE_SIZE, limit - rows.length);
      const page = arr(await this.get(q, "/activitylist-service/activities/search/activities", ttl, this.activityParams(from, to, f, cursor, size))).map((a) => obj(a) ?? {});
      rows.push(...page);
      cursor += page.length;
      if (page.length < size) {
        exhausted = true;
        break;
      }
    }
    return { rows: dedupeActivities(rows), exhausted };
  }

  /** Every activity in a range, up to `cap`: one page first, then a few pages at a time. */
  async activitiesInRange(q: GarminQuery, from: string, to: string, f: ActivityFilters, cap = 3000): Promise<{ rows: Json[]; truncated: boolean }> {
    const ttl = this.ttlFor(to, q);
    const rows: Json[] = [];
    let offset = 0;
    for (let parallel = 1; ; parallel = 3) {
      const batch = await Promise.all(
        Array.from({ length: parallel }, (_, i) =>
          this.get(q, "/activitylist-service/activities/search/activities", ttl, this.activityParams(from, to, f, offset + i * ACTIVITY_PAGE_SIZE, ACTIVITY_PAGE_SIZE))
        )
      );
      let done = false;
      for (const page of batch) {
        const list = arr(page).map((a) => obj(a) ?? {});
        rows.push(...list);
        if (list.length < ACTIVITY_PAGE_SIZE) {
          done = true;
          break;
        }
      }
      offset += parallel * ACTIVITY_PAGE_SIZE;
      if (done) return { rows: dedupeActivities(rows), truncated: false };
      if (rows.length >= cap) return { rows: dedupeActivities(rows).slice(0, cap), truncated: true };
    }
  }

  activity(q: GarminQuery, id: number): Promise<Json | null> {
    return this.get<Json>(q, `/activity-service/activity/${id}`, 30 * MIN);
  }

  async activityWorkouts(q: GarminQuery, id: number): Promise<unknown[]> {
    return arr(await this.get(q, `/activity-service/activity/${id}/workouts`, 30 * MIN));
  }

  private async download(q: GarminQuery, id: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("activity_id must be a positive integer");
    return this.client.getBytes(`/download-service/files/activity/${id}`, { stats: q.stats });
  }

  /** Downloads and decodes an activity's FIT file once; later calls reuse the parsed columns. */
  async activityFit(q: GarminQuery, id: number): Promise<FitCacheEntry> {
    const cached = this.fitCache.get(id);
    if (cached && !q.refresh) {
      this.fitCache.delete(id);
      this.fitCache.set(id, cached);
      q.stats.cacheHits++;
      return cached;
    }
    let pending = this.fitInFlight.get(id);
    if (!pending) {
      pending = (async () => {
        const bytes = await this.download(q, id);
        const { fit, files } = extractActivityFile(bytes);
        const parsed = fit ? decodeFit(fit) : null;
        const entry: FitCacheEntry = { fit: parsed, files, size: parsed ? fitSizeBytes(parsed) : 1024 };
        this.storeFit(id, entry);
        return entry;
      })().finally(() => this.fitInFlight.delete(id));
      this.fitInFlight.set(id, pending);
    }
    return pending;
  }

  private storeFit(id: number, entry: FitCacheEntry): void {
    const max = this.opts.fitCacheMaxBytes ?? 32 * 1024 * 1024;
    const old = this.fitCache.get(id);
    if (old) {
      this.fitCacheBytes -= old.size;
      this.fitCache.delete(id);
    }
    if (entry.size > max) return;
    this.fitCache.set(id, entry);
    this.fitCacheBytes += entry.size;
    for (const [key, e] of this.fitCache) {
      if (this.fitCacheBytes <= max || this.fitCache.size <= 1) break;
      this.fitCache.delete(key);
      this.fitCacheBytes -= e.size;
    }
  }

  /** Saves the original file (and the extracted .fit) under Toro's data folder. */
  async exportActivityFile(q: GarminQuery, id: number): Promise<Json> {
    if (!this.opts.exportDir) throw new Error("Activity export needs a file-backed Toro database (TORO_DB_PATH is :memory:).");
    const bytes = await this.download(q, id);
    const { fit, files } = extractActivityFile(bytes);
    await fs.mkdir(this.opts.exportDir, { recursive: true, mode: 0o700 });
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
    const original = path.join(this.opts.exportDir, `activity-${id}${isZip ? ".zip" : fit ? ".fit" : ".dat"}`);
    await fs.writeFile(original, bytes, { mode: 0o600 });
    let fitPath: string | undefined;
    if (fit && isZip) {
      fitPath = path.join(this.opts.exportDir, `activity-${id}.fit`);
      await fs.writeFile(fitPath, fit, { mode: 0o600 });
    }
    return clean({
      activity_id: id,
      original_file: original,
      original_bytes: bytes.byteLength,
      archive_contents: isZip ? files : undefined,
      fit_file: fitPath ?? (fit ? original : undefined),
      fit_bytes: fit?.byteLength,
      note: fit ? undefined : "The original upload is not a FIT file (e.g. GPX/TCX); it was saved as downloaded.",
    });
  }

  // ------------------------------------------------------------------ devices

  /**
   * Garmin's Personal API has no device list: devices are inferred from the data they recorded
   * (sleep, Body Battery events, wellness sessions and, optionally, recent activity files).
   */
  async devices(q: GarminQuery, days: number, inspectActivities: number): Promise<Json> {
    const to = q.today;
    const from = addDays(to, -(days - 1));
    const [sleeps, summaries, wellness, recent, v1] = await Promise.all([
      this.sleeps(q, from, to).catch(() => []),
      this.dailySummaries(q, from, to).catch(() => []),
      this.wellnessActivities(q, from, to).catch(() => []),
      this.searchActivities(q, from, to, {}, 0, Math.max(5, inspectActivities)).then((r) => r.rows).catch(() => []),
      this.userSummary(q, to).catch(() => null),
    ]);

    interface DeviceInfo {
      device_id?: number;
      name?: string;
      product_key?: string;
      firmware?: string | number;
      recorded: Set<string>;
      first_seen?: string;
      last_seen?: string;
      preferred_tracker?: boolean;
    }
    const devices = new Map<string, DeviceInfo>();
    const touch = (id: number | undefined, date: string | undefined, kind: string, extra: Partial<DeviceInfo> = {}) => {
      if (id === undefined && !extra.name) return;
      const key = id !== undefined ? String(id) : `name:${extra.name}`;
      const d = devices.get(key) ?? { device_id: id, recorded: new Set<string>() };
      d.recorded.add(kind);
      if (date) {
        if (!d.first_seen || date < d.first_seen) d.first_seen = date;
        if (!d.last_seen || date > d.last_seen) d.last_seen = date;
      }
      for (const [k, v] of Object.entries(extra)) if (v !== undefined) (d as unknown as Json)[k] = v;
      devices.set(key, d);
    };

    for (const s of sleeps) {
      const date = str(s.calendarDate)?.slice(0, 10);
      const alignment = obj(s.sleepAlignment);
      touch(num(g(s, "sleepNeed", "deviceId")) ?? num(alignment?.deviceId), date, "sleep", {
        preferred_tracker: alignment?.isPreferredActivityTracker === true ? true : undefined,
      });
      for (const nap of arr(s.dailyNapDTOS)) touch(num(g(nap, "deviceId")), date, "naps");
    }
    for (const d of summaries) {
      const date = str(d.calendarDate)?.slice(0, 10);
      for (const e of arr(g(d, "bodyBattery", "activityEvents"))) {
        const kind = str(g(e, "eventType"))?.toLowerCase() === "activity" ? "activities" : "body_battery_events";
        touch(num(g(e, "deviceId")), date, kind);
      }
    }
    for (const w of wellness) {
      const meta = obj(w.deviceMetaData);
      if (!meta) continue;
      touch(num(meta.deviceId), str(g(w, "calendarDate", "localDate")), "wellness_sessions", {
        name: str(meta.deviceName),
        firmware: str(meta.deviceVersion),
      });
    }

    // Activity files name the recording device (its serial number is Garmin's device id) and sensors
    const sensors = new Map<string, FitDevice>();
    const inspected: number[] = [];
    for (const a of recent.slice(0, inspectActivities)) {
      const id = num(a.activityId);
      if (id === undefined) continue;
      try {
        const { fit } = await this.activityFit(q, id);
        inspected.push(id);
        if (!fit) continue;
        const infoCreator = fit.devices.find((d) => d.index === "creator" || d.index === 0);
        const creator: FitDevice | undefined = fit.creator || infoCreator ? { ...fit.creator, ...infoCreator } : undefined;
        if (creator) {
          touch(creator.serial ?? undefined, str(a.startTimeLocal)?.slice(0, 10), "activities", {
            name: creator.product,
            product_key: creator.product_key,
            firmware: creator.firmware,
          });
        }
        for (const s of fit.devices) {
          if (s === infoCreator || s.index === "creator" || s.index === 0) continue;
          if (s.serial !== undefined && s.serial === creator?.serial) continue;
          const key = `${s.serial ?? ""}|${s.product ?? ""}`;
          if (key !== "|") sensors.set(key, { ...sensors.get(key), ...s });
        }
      } catch (err) {
        q.notes.push(`Could not read the file of activity ${id}: ${errorMessage(err)}`);
      }
    }
    const lastSync = parseGmt(v1?.lastSyncTimestampGMT);
    const latest = recent[0];
    return clean({
      window: { from, to, days },
      devices: [...devices.values()]
        .sort((a, b) => String(b.last_seen ?? "").localeCompare(String(a.last_seen ?? "")))
        .map((d) =>
          clean({
            device_id: d.device_id,
            name: d.name ?? (d.product_key ? productName(d.product_key).name : undefined),
            firmware: d.firmware,
            recorded: [...d.recorded].sort(),
            first_seen: d.first_seen,
            last_seen: d.last_seen,
            preferred_tracker: d.preferred_tracker,
          })
        ),
      sensors: [...sensors.values()],
      sync: clean({
        last_sync_utc: gmtIso(lastSync),
        last_sync_local: lastSync !== undefined ? isoInZone(lastSync, q.tz) : undefined,
        today_data_until_local: localWall(v1?.wellnessEndTimeLocal),
        latest_activity: latest ? clean({ id: num(latest.activityId), start_local: localWall(latest.startTimeLocal), name: str(latest.activityName) }) : undefined,
      }),
      activity_files_inspected: inspected,
      note: "Garmin's Personal API has no device list: devices are inferred from the data they recorded in this window. Garmin merges wellness data from several devices into one daily summary (the preferred tracker wins), so daily totals are not double counted.",
    });
  }
}

// ------------------------------------------------------------------ factory

/** Garmin service when GARMIN_PERSONAL_API_KEY is set, else undefined (the tools stay hidden). */
export function createGarminService(config: AppConfig, logger?: Logger, fetchImpl?: typeof fetch): GarminService | undefined {
  const apiKey = config.GARMIN_PERSONAL_API_KEY?.trim();
  if (!apiKey) return undefined;
  const dataDir = config.resolvedDbPath === ":memory:" ? null : path.dirname(config.resolvedDbPath);
  const client = new GarminClient({
    apiKey,
    baseUrl: config.GARMIN_API_BASE_URL,
    timeoutMs: config.GARMIN_REQUEST_TIMEOUT_MS,
    maxConcurrency: config.GARMIN_MAX_CONCURRENCY,
    cacheMaxBytes: Math.round(config.GARMIN_CACHE_MAX_MB * 1024 * 1024),
    tokenCachePath: dataDir ? path.join(dataDir, "garmin-token.json") : null,
    fetchImpl,
    logger,
  });
  return new GarminService(client, {
    defaultTz: config.TZ,
    exportDir: dataDir ? path.join(dataDir, "garmin-exports") : null,
    logger,
  });
}
