import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { createToroMcpServer } from "../src/mcp/server.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { CodexService } from "../src/services/codex.service.js";
import { ConversationService } from "../src/services/conversation.service.js";
import { EmailService } from "../src/services/email.service.js";
import { GarminApiError, GarminClient } from "../src/services/garmin/client.js";
import {
  addMonths,
  isoInZone,
  isoWeekKey,
  localDate,
  parseDay,
  resolveRange,
  splitRange,
} from "../src/services/garmin/dates.js";
import {
  decodeFit,
  distanceSplits,
  downsample,
  encodePolyline,
  extractActivityFile,
  hrZoneMinutes,
  simplifyTrack,
  trackPoints,
  type TrackPoint,
} from "../src/services/garmin/fit.js";
import { GarminService, createGarminService } from "../src/services/garmin/garmin.service.js";
import { activityRow, dailySummaryRow, massKg, plannedWorkouts, sleepRow } from "../src/services/garmin/transform.js";
import { MemoryService } from "../src/services/memory.service.js";
import { buildGarminTools } from "../src/tools/garmin.tools.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createLogger } from "../src/utils/logger.js";
import {
  CIRQA_ID,
  FR255_SERIAL,
  HRM_SERIAL,
  RUN_ID,
  activitySummary,
  buildRunFit,
  dailySummary,
  fakeGarmin,
  sleepSummary,
  zipOf,
  type Route,
} from "./garmin-fixture.js";
import { withOperations } from "./operations-fixture.js";

const logger = createLogger("silent");
const TZ = "Europe/Rome";
const NOW = Date.parse("2026-12-18T09:30:00Z"); // Friday, 10:30 in Rome
const BASE = "https://garmin.test";

function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

function client(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof GarminClient>[0]> = {}) {
  return new GarminClient({
    apiKey: "test-key",
    baseUrl: BASE,
    fetchImpl,
    tokenCachePath: null,
    retryBaseDelayMs: 1,
    sleep: async () => undefined,
    ...extra,
  });
}

// ====================================================================== dates

describe("Garmin dates", () => {
  const today = "2026-12-18";

  it("parses absolute, named and relative dates (English and Italian)", () => {
    expect(parseDay(undefined, today, TZ)).toBe(today);
    expect(parseDay("oggi", today, TZ)).toBe(today);
    expect(parseDay("Yesterday", today, TZ)).toBe("2026-12-17");
    expect(parseDay("ieri", today, TZ)).toBe("2026-12-17");
    expect(parseDay("-3d", today, TZ)).toBe("2026-12-15");
    expect(parseDay("-2w", today, TZ)).toBe("2026-12-04");
    expect(parseDay("-1m", today, TZ)).toBe("2026-11-18");
    expect(parseDay("10 days ago", today, TZ)).toBe("2026-12-08");
    expect(parseDay("2 settimane fa", today, TZ)).toBe("2026-12-04");
    expect(parseDay("2026-02-28", today, TZ)).toBe("2026-02-28");
    // An instant becomes the user's local calendar day (23:30 UTC is already tomorrow in Rome)
    expect(parseDay("2026-12-17T23:30:00Z", today, TZ)).toBe("2026-12-18");
    expect(() => parseDay("2026-02-30", today, TZ)).toThrow(/no such calendar day/);
    expect(() => parseDay("last tuesday", today, TZ)).toThrow(/Use YYYY-MM-DD/);
  });

  it("resolves presets, clamps future ends and enforces the maximum span", () => {
    expect(resolveRange({ period: "last_week" }, today, TZ, { defaultDays: 7, maxDays: 31 })).toMatchObject({ from: "2026-12-07", to: "2026-12-13", days: 7 });
    expect(resolveRange({ period: "this_week" }, today, TZ, { defaultDays: 7, maxDays: 31 })).toMatchObject({ from: "2026-12-14", to: today, days: 5 });
    expect(resolveRange({ period: "last_month" }, today, TZ, { defaultDays: 7, maxDays: 31 })).toMatchObject({ from: "2026-11-01", to: "2026-11-30", days: 30 });
    expect(resolveRange({}, today, TZ, { defaultDays: 7, maxDays: 31 })).toMatchObject({ from: "2026-12-12", to: today, days: 7 });
    expect(resolveRange({ start: "2026-12-10", end: "2027-01-10" }, today, TZ, { defaultDays: 7, maxDays: 31 })).toMatchObject({ to: today, clamped: true });
    expect(() => resolveRange({ start: "2026-01-01" }, today, TZ, { defaultDays: 7, maxDays: 31 })).toThrow(/at most 31/);
    expect(() => resolveRange({ start: "2026-12-10", end: "2026-12-01" }, today, TZ, { defaultDays: 7, maxDays: 31 })).toThrow(/after it ends/);
  });

  it("splits ranges into contiguous windows and handles month ends, ISO weeks and DST", () => {
    const windows = splitRange("2026-01-01", "2026-03-15", 31);
    expect(windows).toEqual([
      ["2026-01-01", "2026-01-31"],
      ["2026-02-01", "2026-03-03"],
      ["2026-03-04", "2026-03-15"],
    ]);
    expect(addMonths("2026-03-31", -1)).toBe("2026-02-28");
    expect(isoWeekKey("2026-12-31")).toBe("2026-W53");
    expect(isoWeekKey("2027-01-04")).toBe("2027-W01");
    // Rome switches to CEST at 01:00 UTC on 29 March 2026
    expect(isoInZone(Date.parse("2026-03-29T00:30:00Z"), TZ)).toBe("2026-03-29T01:30:00+01:00");
    expect(isoInZone(Date.parse("2026-03-29T01:30:00Z"), TZ)).toBe("2026-03-29T03:30:00+02:00");
    expect(localDate(TZ, Date.parse("2026-10-24T22:30:00Z"))).toBe("2026-10-25");
    expect(localDate("America/Los_Angeles", Date.parse("2026-10-25T05:00:00Z"))).toBe("2026-10-24");
  });
});

// ====================================================================== client

describe("GarminClient", () => {
  it("exchanges the API key once for concurrent calls and sends the bearer token", async () => {
    const fake = fakeGarmin({ "/a": () => ({ ok: 1 }), "/b": () => ({ ok: 2 }) });
    const c = client(fake.fetchImpl);
    const [a, b] = await Promise.all([c.getJson("/a"), c.getJson("/b")]);
    expect([a, b]).toEqual([{ ok: 1 }, { ok: 2 }]);
    expect(fake.tokenCount()).toBe(1);
    expect(fake.requests[0]).toMatchObject({ method: "POST", auth: "ApiKey test-key" });
    expect(fake.dataRequests().every((r) => r.auth?.startsWith("Bearer ey"))).toBe(true);
  });

  it("caches the token in a private file reused only for the same key and region", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-garmin-"));
    const file = path.join(dir, "garmin-token.json");
    try {
      const fake = fakeGarmin({ "/a": () => ({}) });
      await client(fake.fetchImpl, { tokenCachePath: file }).getJson("/a");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      const stored = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(stored.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(stored)).not.toContain("test-key");

      await client(fake.fetchImpl, { tokenCachePath: file }).getJson("/a");
      expect(fake.tokenCount()).toBe(1); // second process reused the cached token

      const other = fakeGarmin({ "/a": () => ({}) });
      await expect(client(other.fetchImpl, { tokenCachePath: file, apiKey: "other-key" }).getJson("/a")).rejects.toThrow(/GARMIN_PERSONAL_API_KEY/);
      expect(other.tokenCount()).toBe(0); // the cached token was not used for a different key
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renews the token when less than an hour is left and after a 401", async () => {
    let now = NOW;
    const fake = fakeGarmin({ "/a": () => ({ ok: true }) }, { now: () => now });
    const c = client(fake.fetchImpl, { now: () => now });
    await c.getJson("/a");
    expect(fake.tokenCount()).toBe(1);
    now += 23.5 * 3600 * 1000; // 30 min left
    await c.getJson("/a");
    expect(fake.tokenCount()).toBe(2);

    // A token rejected before its expiry is replaced once, then the request is retried
    let calls = 0;
    const flaky = fakeGarmin({ "/b": () => (++calls === 1 ? new Response("revoked", { status: 401 }) : { ok: "again" }) });
    const c2 = client(flaky.fetchImpl);
    expect(await c2.getJson("/b")).toEqual({ ok: "again" });
    expect(flaky.tokenCount()).toBe(2);
  });

  it("explains a rejected key and does not hammer the token service", async () => {
    const fake = fakeGarmin({ "/a": () => ({}) });
    const c = client(fake.fetchImpl, { apiKey: "wrong" });
    const err = await c.getJson("/a").catch((e) => e);
    expect(err).toBeInstanceOf(GarminApiError);
    expect(err.code).toBe("auth");
    expect(err.message).toMatch(/connect\.garmin\.com\/app\/settings\/personalApiToken/);
    await expect(c.getJson("/a")).rejects.toThrow(/GARMIN_PERSONAL_API_KEY/);
    expect(fake.requests.length).toBe(1); // second call failed fast from the held error
  });

  it("retries 429 (honouring Retry-After) and 5xx, then reports persistent failures", async () => {
    const sleeps: number[] = [];
    let n = 0;
    const fake = fakeGarmin({
      "/limited": () => (++n === 1 ? new Response("slow down", { status: 429, headers: { "retry-after": "2" } }) : { ok: true }),
      "/down": () => new Response("maintenance", { status: 503 }),
    });
    const c = client(fake.fetchImpl, { sleep: async (ms) => void sleeps.push(ms) });
    expect(await c.getJson("/limited")).toEqual({ ok: true });
    expect(sleeps[0]).toBe(2000);

    const err = await c.getJson("/down").catch((e) => e);
    expect(err).toMatchObject({ code: "server", status: 503 });
    expect(fake.dataRequests().filter((r) => r.path === "/down")).toHaveLength(3); // 1 + 2 retries
    expect(c.status().counters.retries).toBe(3);
  });

  it("caches JSON per URL and TTL, deduplicates in-flight requests and returns null for 204", async () => {
    let now = NOW;
    let hits = 0;
    const fake = fakeGarmin({ "/x": () => ({ hits: ++hits }), "/empty": () => undefined });
    const c = client(fake.fetchImpl, { now: () => now });
    const [a, b] = await Promise.all([c.getJson("/x", { ttlMs: 60_000, params: { b: 2, a: 1 } }), c.getJson("/x", { ttlMs: 60_000, params: { a: 1, b: 2 } })]);
    expect(a).toEqual({ hits: 1 });
    expect(b).toEqual({ hits: 1 });
    expect(await c.getJson("/x", { ttlMs: 60_000, params: { a: 1, b: 2 } })).toEqual({ hits: 1 });
    expect(await c.getJson("/x", { ttlMs: 60_000, params: { a: 1, b: 2 }, refresh: true })).toEqual({ hits: 2 });
    now += 61_000;
    expect(await c.getJson("/x", { ttlMs: 60_000, params: { a: 1, b: 2 } })).toEqual({ hits: 3 });
    expect(await c.getJson("/empty")).toBeNull();
    expect(fake.dataRequests().find((r) => r.path === "/x")!.params.toString()).toBe("a=1&b=2");
  });

  it("maps HTTP errors to typed, actionable errors", async () => {
    const fake = fakeGarmin({ "/bad": () => new Response("{}", { status: 400 }), "/forbidden": () => new Response("", { status: 403 }) });
    const c = client(fake.fetchImpl);
    await expect(c.getJson("/bad")).rejects.toMatchObject({ code: "bad_request" });
    await expect(c.getJson("/forbidden")).rejects.toMatchObject({ code: "forbidden" });
    await expect(c.getJson("/missing")).rejects.toMatchObject({ code: "not_found", status: 404 });
  });

  it("blocks cross-origin paths, deduplicates concurrent 401 refreshes, and bounds streamed downloads", async () => {
    const fake = fakeGarmin({ "/a": () => ({ ok: 1 }) });
    const c = client(fake.fetchImpl);
    await expect(c.getJson("//evil.test/steal")).rejects.toMatchObject({ code: "bad_request" });
    await expect(c.getJson("https://evil.test/steal")).rejects.toMatchObject({ code: "bad_request" });
    expect(fake.requests).toHaveLength(0);

    // Concurrent 401s on the same revoked token trigger only one extra token exchange
    let callsA = 0;
    let callsB = 0;
    const conc = fakeGarmin({
      "/a": () => (++callsA === 1 ? new Response("revoked", { status: 401 }) : { a: 1 }),
      "/b": () => (++callsB === 1 ? new Response("revoked", { status: 401 }) : { b: 2 }),
    });
    const c2 = client(conc.fetchImpl, { maxConcurrency: 2 });
    const [resA, resB] = await Promise.all([c2.getJson("/a"), c2.getJson("/b")]);
    expect([resA, resB]).toEqual([{ a: 1 }, { b: 2 }]);
    expect(conc.tokenCount()).toBe(2);

    // Oversized streamed binary download without Content-Length is rejected mid-stream
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 65; i++) controller.enqueue(new Uint8Array(1024 * 1024));
        controller.close();
      },
    });
    const streamFake = fakeGarmin({
      "/download-service/files/activity/99": () => new Response(bigStream, { status: 200 }),
    });
    const c3 = client(streamFake.fetchImpl);
    await expect(c3.getBytes("/download-service/files/activity/99")).rejects.toMatchObject({ code: "invalid_response" });
  });
});

// ====================================================================== transforms

describe("Garmin transforms", () => {
  it("keeps real zeros, drops fake ones from days without wellness data and labels units", () => {
    const row = dailySummaryRow(dailySummary("2026-12-17", { movement: { steps: { value: 0 } }, hydration: {} }));
    expect(row.steps).toBe(0);
    expect(row.hydration_ml).toBeUndefined();
    expect(row).toMatchObject({ resting_hr_bpm: 48, intensity_min: 50, stress_qualifier: "BALANCED", kcal_total: 2600 });

    const notWorn = dailySummaryRow(dailySummary("2026-12-16", { includesWellnessData: false, movement: { steps: { value: 0 } } }));
    expect(notWorn.has_wellness_data).toBe(false);
    expect(notWorn.steps).toBeUndefined();
  });

  it("files sleep under the wake-up day with local times, stages and REM only when supported", () => {
    const row = sleepRow(sleepSummary("2026-12-17"), { full: true });
    expect(row).toMatchObject({ date: "2026-12-17", sleep_h: 7.5, score: 82, bedtime_local: "2026-12-16T23:40", wake_local: "2026-12-17T07:10", rem_min: 100, device_id: CIRQA_ID });
    expect(sleepRow(sleepSummary("2026-12-17", { deviceRemCapable: false })).rem_min).toBeUndefined();
  });

  it("normalizes weight in grams, activity rows and workout targets", () => {
    expect(massKg(72_450)).toBe(72.45);
    expect(massKg(72.45)).toBe(72.45);
    const run = activityRow(activitySummary(RUN_ID, "2026-12-16T07:30:00"));
    expect(run).toMatchObject({ id: RUN_ID, sport: "run", distance_km: 10, pace_min_per_km: "5:00", hr_zone_min: [5, 15, 20, 10, 0], start_local: "2026-12-16T07:30" });
    // FIT-style workout steps: custom HR targets are bpm + 100, power targets W + 1000
    const [workout] = plannedWorkouts([
      {
        workoutName: "Soglia",
        sport: "RUNNING",
        steps: [
          { stepIndex: 0, intensity: "ACTIVE", durationType: "TIME", durationValue: 600, targetType: "HEART_RATE", targetValueLow: 250, targetValueHigh: 262 },
          { stepIndex: 1, intensity: "ACTIVE", durationType: "DISTANCE", durationValue: 1000, targetType: "POWER", targetValueLow: 1250, targetValueHigh: 1300 },
          { stepIndex: 2, durationType: "REPEAT_UNTIL_STEPS_CMPLT", durationValue: 0, targetValue: 4 },
        ],
      },
    ]);
    expect(workout).toMatchObject({ name: "Soglia", sport: "running" });
    expect(workout.steps).toEqual([
      { step: 0, intensity: "active", duration: "10:00", target: { type: "heart_rate", low: "150 bpm", high: "162 bpm" } },
      { step: 1, intensity: "active", duration: "1 km", target: { type: "power", low: "250 W", high: "300 W" } },
      { step: 2, repeat_from_step: 0, repeat_times: 4 },
    ]);

    // Pace targets round cleanly (never "4:60/km") and ignore non-positive speed bounds
    const [paceWorkout] = plannedWorkouts([
      {
        workoutName: "Pace",
        sport: "RUNNING",
        steps: [
          { stepIndex: 0, durationType: "TIME", durationValue: 300, targetType: "PACE", targetValueLow: 0, targetValueHigh: 1000 / 299.6 },
        ],
      },
    ]);
    expect(paceWorkout.steps).toEqual([
      { step: 0, duration: "5:00", target: { type: "pace", high: "5:00/km" } },
    ]);
  });
});

// ====================================================================== FIT files

describe("Garmin FIT processing", () => {
  const fit = buildRunFit();

  it("extracts the FIT file from Garmin's ZIP and decodes devices, laps and records", () => {
    expect(extractActivityFile(fit).fit).toBe(fit);
    const { fit: inner, files } = extractActivityFile(zipOf(`${RUN_ID}_ACTIVITY.fit`, fit));
    expect(files).toEqual([`${RUN_ID}_ACTIVITY.fit`]);
    expect(Buffer.from(inner!).equals(Buffer.from(fit))).toBe(true);

    const decoded = decodeFit(inner!);
    expect(decoded.creator).toMatchObject({ product: "Forerunner 255", serial: FR255_SERIAL });
    expect(decoded.devices.find((d) => d.serial === HRM_SERIAL)).toBeTruthy();
    expect(decoded.laps).toHaveLength(2);
    expect(decoded.records.length).toBe(751);
    expect(decoded.records.cols.lat![0]).toBeCloseTo(45, 4);
    expect(decoded.records.cols.lon![0]).toBeCloseTo(9, 4);
  });

  it("names the CIRQA band and does not guess names for other brands", () => {
    expect(decodeFit(buildRunFit({ product: 5019, seconds: 10 })).creator?.product).toBe("CIRQA Smart Band");
    const other = decodeFit(buildRunFit({ product: 3992, manufacturer: "wahooFitness", seconds: 10 })).creator;
    expect(other?.product).not.toBe("Forerunner 255");
  });

  it("computes splits, HR-zone time, downsampled series and a simplified track", () => {
    const { records } = decodeFit(fit);
    const splits = distanceSplits(records, 1000, "run");
    expect(splits).toHaveLength(3);
    expect(splits[0]).toMatchObject({ split: 1, pace_min_per_km: "5:00" });
    expect(splits[2]).toMatchObject({ partial: true, distance_km: 0.5 });

    const zones = hrZoneMinutes(records, [100, 120, 140, 155, 170])!;
    expect(zones.reduce((a, b) => a + b, 0)).toBeCloseTo(12.5, 0);
    expect(zones[0]).toBe(0);

    const series = downsample(records, ["hr_bpm", "dist_m", "power_w"], 10);
    expect(series.columns).toEqual(["elapsed_s", "hr_bpm", "dist_m"]);
    expect(series.rows).toHaveLength(10);
    expect(series.rows[0][2]).toBe(0); // cumulative distance at the row's time, not averaged

    const track = simplifyTrack(trackPoints(records), 20);
    expect(track).toHaveLength(20);
    expect(track[0].lat).toBeCloseTo(45, 4);
  });

  it("keeps the whole route of a run made of equal laps", () => {
    const run = (laps: number, lap: number, at: (part: number) => { lat: number; lon: number }) =>
      Array.from({ length: laps * lap + 1 }, (_, t): TrackPoint => ({ ...at((t % lap) / lap), t }));
    const ring = run(20, 100, (part) => ({
      lat: 45 + 0.0004 * Math.sin(2 * Math.PI * part), lon: 9 + 0.0009 * Math.cos(2 * Math.PI * part),
    }));
    const hill = run(8, 300, (part) => {
      const up = 0.01 * (1 - Math.abs(2 * part - 1));
      return { lat: 45 + up, lon: 9 + up + 0.00002 * Math.sin(40 * part) };
    });
    for (const [track, max, laps, lap] of [[ring, 300, 20, 100], [hill, 100, 8, 300]] as const) {
      const kept = simplifyTrack(track, max);
      expect(kept).toHaveLength(max);
      expect([kept[0], kept.at(-1)]).toEqual([track[0], track.at(-1)]);
      expect(kept.map((p) => p.t)).toEqual(kept.map((p) => p.t).sort((a, b) => a - b));
      for (let n = 0; n < laps; n++) expect(kept.filter((p) => Math.floor(p.t / lap) === n).length).toBeGreaterThan(0);
    }
  });

  it("encodes polylines like Google's reference implementation", () => {
    expect(
      encodePolyline([
        { lat: 38.5, lon: -120.2 },
        { lat: 40.7, lon: -120.95 },
        { lat: 43.252, lon: -126.453 },
      ])
    ).toBe("_p~iF~ps|U_ulLnnqC_mqNvxq`@");
  });

  it("rejects malformed ZIP bounds cleanly and preserves final partial splits across trailing NaN distance", () => {
    // Corrupt ZIP with localHeaderOffset pointing past EOF
    const badZip = zipOf("1_ACTIVITY.fit", fit).slice();
    const view = new DataView(badZip.buffer, badZip.byteOffset, badZip.byteLength);
    let cd = -1;
    for (let i = 0; i <= badZip.length - 4; i++) {
      if (view.getUint32(i, true) === 0x02014b50) { cd = i; break; }
    }
    view.setUint32(cd + 42, badZip.length + 100, true);
    expect(() => extractActivityFile(badZip)).toThrow(/Corrupt ZIP archive/);

    // Trailing NaN distance sample must not drop the final partial split
    const t0 = Date.parse("2026-12-16T06:30:00Z");
    const splits = distanceSplits(
      {
        t: new Float64Array([t0, t0 + 5000, t0 + 10_000, t0 + 15_000]),
        cols: { dist_m: new Float64Array([0, 1000, 1500, Number.NaN]) },
        length: 4,
      },
      1000,
      "run"
    );
    expect(splits).toHaveLength(2);
    expect(splits[1]).toMatchObject({ split: 2, distance_km: 0.5, partial: true });
  });
});

// ====================================================================== service & tools

function garminRoutes(overrides: Record<string, Route> = {}): Record<string, Route> {
  const fit = buildRunFit({ startMs: Date.parse("2026-12-16T06:30:00Z") });
  const range = (r: { params: URLSearchParams }) => daysOf(r.params.get("startDate")!, r.params.get("endDate")!);
  return {
    "/userprofile-service/userprofile/settings": () => ({ timeZone: TZ, measurementSystem: "metric" }),
    "/usersummary-service/v2/dailysummaries": (r) => ({ data: range(r).map((d) => dailySummary(d)) }),
    "/usersummary-service/usersummary/daily": () => ({ lastSyncTimestampGMT: "2026-12-18T09:05:00.0", wellnessEndTimeLocal: "2026-12-18T10:05:00.0" }),
    "/sleep-service/sleep/dailySleepSummariesByDate": (r) => range(r).filter((d) => d !== "2026-12-15").map((d) => sleepSummary(d)),
    "/sleep-service/sleep/dailySleep": (r) => sleepSummary(r.params.get("date")!),
    "/hrv-service/hrv/*": (r) => ({
      hrvSummary: { calendarDate: r.path.slice(-10), lastNightAvg: 62, weeklyAvg: 60, status: "BALANCED" },
      hrvReadings: [
        { readingTimeGMT: "2026-12-17T23:05:00.0", hrvValue: 58 },
        { readingTimeGMT: "2026-12-17T23:10:00.0", hrvValue: 66 },
      ],
    }),
    "/hrv-service/hrv/daily/*/*": () => ({ hrvSummaries: [{ calendarDate: "2026-12-17", lastNightAvg: 62, weeklyAvg: 60, status: "BALANCED" }] }),
    "/wellness-service/wellness/dailyHeartRate": (r) => ({
      calendarDate: r.params.get("date"),
      restingHeartRate: 47,
      maxHeartRate: 160,
      heartRateValueDescriptors: [
        { key: "timestamp", index: 0 },
        { key: "heartrate", index: 1 },
      ],
      heartRateValues: [
        [Date.parse("2026-12-17T23:00:00Z"), 60], // 00:00 local
        [Date.parse("2026-12-17T23:10:00Z"), 70],
        [Date.parse("2026-12-17T23:20:00Z"), null], // no reading
        [Date.parse("2026-12-17T23:40:00Z"), 50],
      ],
    }),
    "/activitylist-service/activities/search/activities": (r) => {
      const all = [
        activitySummary(RUN_ID, "2026-12-16T07:30:00"),
        activitySummary(RUN_ID + 1, "2026-12-10T18:00:00", { activityType: { typeKey: "road_biking" }, distance: 40_000, duration: 4800, averageSpeed: 8.33, activityTrainingLoad: 90 }),
        activitySummary(RUN_ID + 2, "2026-11-02T09:00:00", { distance: 21_097, duration: 6300, fastestSplit_1000: 280, fastestSplit_21098: 6290, activityTrainingLoad: 210 }),
      ];
      const from = r.params.get("startDate") ?? "0000";
      const to = r.params.get("endDate") ?? "9999";
      const matching = all.filter((a) => a.startTimeLocal.slice(0, 10) >= from && a.startTimeLocal.slice(0, 10) <= to);
      const start = Number(r.params.get("start") ?? 0);
      return matching.slice(start, start + Number(r.params.get("limit") ?? 20));
    },
    "/activity-service/activity/*": (r) =>
      r.path.endsWith(String(RUN_ID))
        ? { activityId: RUN_ID, activityName: "Corsa", activityTypeDTO: { typeKey: "running" }, summaryDTO: { distance: 2500, duration: 750, averageSpeed: 3.333, averageHR: 145 } }
        : new Response("", { status: 404 }),
    "/activity-service/activity/*/workouts": () => [],
    "/download-service/files/activity/*": () => zipOf(`${RUN_ID}_ACTIVITY.fit`, fit),
    "/biometric-service/heartRateZones/v2": () => [{ sport: "DEFAULT", trainingMethod: "HR_MAX_BASED", zone1Floor: 100, zone2Floor: 120, zone3Floor: 140, zone4Floor: 155, zone5Floor: 170 }],
    "/weight-service/weight/range/*/*": () => ({
      dailyWeightSummaries: [
        { summaryDate: "2026-12-01", numOfWeightEntries: 1, latestWeight: { weight: 73_100, bodyFat: 15.2, timestampGMT: Date.parse("2026-12-01T06:00:00Z"), sourceType: "INDEX_SCALE" } },
        { summaryDate: "2026-12-15", numOfWeightEntries: 1, latestWeight: { weight: 72_400, bodyFat: 14.8, timestampGMT: Date.parse("2026-12-15T06:00:00Z"), sourceType: "MANUAL" } },
      ],
    }),
    ...overrides,
  };
}

function setupService(routes = garminRoutes(), exportDir: string | null = null) {
  const fake = fakeGarmin(routes);
  const garmin = new GarminService(client(fake.fetchImpl), { defaultTz: "UTC", exportDir });
  const tools = new Map(buildGarminTools({ garminService: garmin }).map((t) => [t.name, t]));
  const ctx = { source: "mcp" as const, createdPendingActions: [], spawnedCodexTasks: [] };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    return (await tool.execute(tool.schema.parse(args), ctx)) as Record<string, any>;
  };
  return { fake, garmin, tools, call };
}

describe("Garmin tools", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("all start with garmin_, are read-only except the file export, and describe units", () => {
    const { tools } = setupService();
    expect(tools.size).toBeGreaterThanOrEqual(25);
    for (const tool of tools.values()) {
      expect(tool.name).toMatch(/^garmin_[a-z0-9_]+$/);
      expect(tool.category).toBe("garmin");
      expect(tool.hideFromBrain).toBe(true);
      expect(tool.compactOutput).toBe(true);
      expect(tool.kind).toBe(tool.name === "garmin_export_activity_file" ? "safe_write" : "read");
    }
  });

  it("uses the Garmin profile time zone and wraps answers with freshness metadata", async () => {
    const { call } = setupService();
    const day = await call("garmin_get_day", { date: "yesterday" });
    expect(day.meta).toMatchObject({ tz: TZ, date: "2026-12-17" });
    expect(day.meta.data_as_of).toMatch(/^2026-12-18T10:30:00\+01:00$/);
    expect(day.summary).toMatchObject({ steps: 10_000, resting_hr_bpm: 48 });
    expect(day.sleep).toMatchObject({ score: 82, wake_local: "2026-12-17T07:10" });
    expect(day.hrv).toMatchObject({ night_avg_ms: 62 });
    expect(day.activity_count).toBe(0);
    expect(day.activities).toBeUndefined();
    const runDay = await call("garmin_get_day", { date: "2026-12-16" });
    expect(runDay).toMatchObject({ activity_count: 1, activities: [expect.objectContaining({ id: RUN_ID })] });

    const today = await call("garmin_get_daily_summary", { period: "this_week" });
    expect(today.meta).toMatchObject({ range: { from: "2026-12-14", to: "2026-12-18", days: 5 }, includes_today: true });
    expect(today.days).toHaveLength(5);
    expect(today.days.at(-1).data_until_local).toBe("2026-12-18T21:15");
  });

  it("splits long ranges into Garmin's windows and reports nights without data", async () => {
    const { call, fake } = setupService();
    const sleep = await call("garmin_get_sleep", { start: "2026-10-01", end: "2026-12-17" });
    const windows = fake.dataRequests().filter((r) => r.path === "/sleep-service/sleep/dailySleepSummariesByDate");
    expect(windows).toHaveLength(3);
    for (const w of windows) {
      const span = (Date.parse(w.params.get("endDate")!) - Date.parse(w.params.get("startDate")!)) / 86_400_000 + 1;
      expect(span).toBeLessThanOrEqual(31);
    }
    expect(sleep.nights).toHaveLength(77);
    expect(sleep.nights_without_data).toEqual(["2026-12-15"]);
  });

  it("buckets intraday heart rate in local time and skips missing samples", async () => {
    const { call } = setupService();
    const hr = await call("garmin_get_heart_rate", { date: "2026-12-18", resolution_min: 30 });
    expect(hr).toMatchObject({ resting_hr_bpm: 47, samples: 3, first_sample_local: "00:00" });
    expect(hr.series.rows).toEqual([
      ["00:00", 65, 60, 70],
      ["00:30", 50, 50, 50],
    ]);
  });

  it("lists, paginates and filters activities without double counting", async () => {
    const { call, fake } = setupService();
    const page = await call("garmin_list_activities", { limit: 2, activity_type: "running", min_distance_km: 5 });
    expect(page.activities.map((a: { id: number }) => a.id)).toEqual([RUN_ID, RUN_ID + 1]);
    expect(page.pagination).toEqual({ offset: 0, returned: 2, next_offset: 2 });
    const req = fake.dataRequests().find((r) => r.path.endsWith("/search/activities"))!;
    expect(req.params.get("activityType")).toBe("running");
    expect(req.params.get("minDistance")).toBe("5000");

    const next = await call("garmin_list_activities", { limit: 2, offset: 2 });
    expect(next.activities.map((a: { id: number }) => a.id)).toEqual([RUN_ID + 2]);
    expect(next.pagination.next_offset).toBeNull();
  });

  it("details an activity from its summary and FIT file, with device, sensors, laps and zones", async () => {
    const { call } = setupService();
    const a = await call("garmin_get_activity", { activity_id: RUN_ID });
    expect(a).toMatchObject({ id: RUN_ID, sport: "run", distance_km: 2.5, has_gps: true });
    expect(a.laps).toHaveLength(2);
    expect(a.distance_splits.splits).toHaveLength(3);
    expect(a.recorded_with.device).toMatchObject({ product: "Forerunner 255", serial: FR255_SERIAL });
    expect(a.hr_zone_min_from_records).toHaveLength(5);

    const track = await call("garmin_get_activity_track", { activity_id: RUN_ID, max_points: 25 });
    expect(track.points_returned).toBe(25);
    expect(typeof track.polyline).toBe("string");
    const pts = await call("garmin_get_activity_track", { activity_id: RUN_ID, max_points: 10, format: "points" });
    expect(pts.points.rows).toHaveLength(10);
    expect(pts.points.columns[0]).toBe("lat");

    const series = await call("garmin_get_activity_series", { activity_id: RUN_ID, fields: ["hr_bpm", "speed_mps"], points: 10 });
    expect(series.columns).toEqual(["elapsed_s", "hr_bpm", "pace_s_per_km"]);
    expect(series.rows[0][2]).toBe(300);

    await expect(call("garmin_get_activity", { activity_id: 99 })).rejects.toThrow(/404/);
  });

  it("infers devices (Forerunner 255 and CIRQA band) and the last sync", async () => {
    const { call } = setupService();
    const res = await call("garmin_list_devices", { days: 7, inspect_activities: 1 });
    const byId = new Map(res.devices.map((d: { device_id: number }) => [d.device_id, d]));
    expect(byId.get(CIRQA_ID)).toMatchObject({ recorded: ["body_battery_events", "sleep"], preferred_tracker: true });
    expect(byId.get(FR255_SERIAL)).toMatchObject({ name: "Forerunner 255", firmware: 21.19 });
    expect(res.sensors).toEqual([expect.objectContaining({ serial: HRM_SERIAL })]);
    expect(res.sync).toMatchObject({ last_sync_utc: "2026-12-18T09:05:00Z", last_sync_local: "2026-12-18T10:05:00+01:00" });
  });

  it("summarizes training per week with explicit empty weeks, load balance and records", async () => {
    const { call } = setupService();
    const summary = await call("garmin_get_training_summary", { start: "2026-11-30", end: "2026-12-18" });
    expect(summary.periods.map((p: { period: string }) => p.period)).toEqual(["2026-W49", "2026-W50", "2026-W51"]);
    expect(summary.periods[0]).toEqual({ period: "2026-W49", activities: 0 });
    expect(summary.periods[1].by_sport.bike).toMatchObject({ activities: 1, distance_km: 40 });
    expect(summary.total).toMatchObject({ activities: 2, distance_km: 50, training_load: 210 });
    expect(summary.training_load_balance).toMatchObject({ acute_load_7d: 120 });

    const prs = await call("garmin_get_personal_records");
    expect(prs.by_sport.run.fastest["1k"]).toMatchObject({ time_s: 280, activity_id: RUN_ID + 2 });
    expect(prs.by_sport.run.longest_distance).toMatchObject({ distance_km: 21.1 });
  });

  it("builds metric series and compares this week with the same days of last week", async () => {
    const { call } = setupService();
    const series = await call("garmin_get_metric_series", { metrics: ["steps", "sleep_h"], start: "2026-11-30", end: "2026-12-13", granularity: "week" });
    expect(series.rows).toEqual([
      ["2026-W49", 70_000, 7.5],
      ["2026-W50", 70_000, 7.5],
    ]);
    expect(series.stats.steps).toMatchObject({ days_with_data: 14, coverage_pct: 100 });

    const cmp = await call("garmin_compare_periods", { a_period: "this_week", metrics: ["steps", "sleep_h"] });
    expect(cmp.period_a).toMatchObject({ from: "2026-12-14", to: "2026-12-18" });
    expect(cmp.period_b).toMatchObject({ from: "2026-12-07", to: "2026-12-11" });
    expect(cmp.metrics.steps).toMatchObject({ delta: 0 });
    expect(cmp.metrics.sleep_h.a.days).toBe(4); // 15 December has no sleep
  });

  it("reads weight in grams as kg and computes the change", async () => {
    const { call } = setupService();
    const body = await call("garmin_get_body_composition", { start: "2026-12-01", end: "2026-12-18", include_goals: false });
    expect(body.days.map((d: { weight_kg: number }) => d.weight_kg)).toEqual([73.1, 72.4]);
    expect(body.change_kg).toBe(-0.7);
  });

  it("answers missing data explicitly and refuses future dates", async () => {
    const { call } = setupService(garminRoutes({ "/usersummary-service/v2/dailysummaries": () => ({ data: [] }), "/wellness-service/wellness/dailyHeartRate": () => new Response("", { status: 404 }) }));
    const hr = await call("garmin_get_heart_rate", { date: "2026-12-10" });
    expect(hr.no_data).toMatch(/No heart-rate data/);
    const fitness = await call("garmin_get_fitness_metrics");
    expect(fitness.no_data ?? fitness.vo2max).toBeDefined();
    await expect(call("garmin_get_sleep", { date: "2027-01-02" })).rejects.toThrow(/future/);
  });

  it("exports an activity file privately and restricts the raw escape hatch to API paths", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-garmin-export-"));
    try {
      const { call } = setupService(garminRoutes(), path.join(dir, "garmin-exports"));
      const out = await call("garmin_export_activity_file", { activity_id: RUN_ID });
      expect(out.archive_contents).toEqual([`${RUN_ID}_ACTIVITY.fit`]);
      expect(fs.statSync(out.fit_file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(dir, "garmin-exports")).mode & 0o777).toBe(0o700);

      const raw = await call("garmin_api_get", { path: "/hrv-service/hrv/daily/2026-12-01/2026-12-17" });
      expect(raw.data.hrvSummaries[0].lastNightAvg).toBe(62);
      await expect(call("garmin_api_get", { path: "/download-service/files/activity/1" })).rejects.toThrow(/disallowed/);
      await expect(call("garmin_api_get", { path: "/personalapitoken-service/personal-api/personal-api-key/token" })).rejects.toThrow(/disallowed/);
      await expect(call("garmin_api_get", { path: "/hrv-service/hrv/../../x" })).rejects.toThrow(/disallowed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports status and a failing connection without throwing", async () => {
    const { call } = setupService();
    const ok = await call("garmin_status", { check: true });
    expect(ok.connection).toMatchObject({ ok: true, time_zone: TZ, today: "2026-12-18" });
    expect(ok.not_available_from_garmin_personal_api.length).toBeGreaterThan(3);

    const fake = fakeGarmin({});
    const garmin = new GarminService(client(fake.fetchImpl, { apiKey: "revoked" }), { defaultTz: "UTC", exportDir: null });
    const status = buildGarminTools({ garminService: garmin }).find((t) => t.name === "garmin_status")!;
    const res = (await status.execute({ check: true }, { source: "mcp", createdPendingActions: [], spawnedCodexTasks: [] })) as Record<string, any>;
    expect(res.connection.ok).toBe(false);
    expect(res.connection.error).toMatch(/GARMIN_PERSONAL_API_KEY/);
  });
});

// ====================================================================== integration with Toro

describe("Garmin integration with Toro", () => {
  function registry(garminService?: GarminService) {
    const database = createDatabase(":memory:");
    const config = loadConfig({ TORO_DB_PATH: ":memory:", TORO_API_KEY: "" });
    const conversationService = new ConversationService(database);
    const memoryService = new MemoryService(database);
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const codexService = new CodexService(database, conversationService, config, logger);
    const toolRegistry = new ToolRegistry(withOperations({ conversationService, memoryService, emailService, codexService, approvalService, garminService }));
    return { toolRegistry, conversationService, memoryService, emailService, codexService };
  }

  it("stays off without an API key", () => {
    expect(createGarminService(loadConfig({ TORO_DB_PATH: ":memory:", GARMIN_PERSONAL_API_KEY: "" }))).toBeUndefined();
    expect(registry().toolRegistry.listTools().some((t) => t.name.startsWith("garmin_"))).toBe(false);
    const service = createGarminService(loadConfig({ TORO_DB_PATH: ":memory:", GARMIN_PERSONAL_API_KEY: "abc" }));
    expect(service).toBeInstanceOf(GarminService);
  });

  it("is exposed over MCP as compact JSON but hidden from and refused to the Telegram brain", async () => {
    const fake = fakeGarmin(garminRoutes());
    const garmin = new GarminService(client(fake.fetchImpl), { defaultTz: "UTC", exportDir: null });
    const s = registry(garmin);
    expect(s.toolRegistry.renderToolCatalogForPrompt()).not.toContain("garmin_");
    const refused = await s.toolRegistry.invoke("garmin_status", {}, { source: "brain", createdPendingActions: [], spawnedCodexTasks: [] });
    expect(refused).toMatchObject({ ok: false });
    expect((await s.toolRegistry.invoke("garmin_status", {}, { source: "api", createdPendingActions: [], spawnedCodexTasks: [] })).ok).toBe(true);

    const mcpServer = createToroMcpServer({ ...s, toolRegistry: s.toolRegistry });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const mcp = new Client({ name: "garmin-test", version: "1.0.0" });
    await mcp.connect(clientTransport);
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["garmin_status", "garmin_get_day", "garmin_list_activities", "garmin_get_activity", "garmin_compare_periods"]));

    const res = await mcp.callTool({ name: "garmin_get_daily_summary", arguments: { period: "last_7_days" } });
    const text = (res.content as Array<{ text: string }>)[0].text;
    expect(text).not.toContain("\n");
    expect(JSON.parse(text).days.length).toBeGreaterThan(0);

    const bad = await mcp.callTool({ name: "garmin_get_sleep", arguments: { start: "nonsense" } });
    expect(bad.isError).toBe(true);
    await mcp.close();
  });
});
