/**
 * Aggregations computed by Toro from Garmin data (Garmin's Personal API has no endpoints for
 * training totals, load trends or personal-record lists). Everything here is a pure function.
 */

import { addDays, daysBetween, eachDay, periodKey, type Granularity } from "./dates.js";
import { activityRow, clean, formatDuration, num, rnd, type Json, type SportFamily, sportFamily, str } from "./transform.js";

// ------------------------------------------------------------------ activity helpers

export function activityDate(a: Json): string | undefined {
  const s = str(a.startTimeLocal);
  return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : undefined;
}

/** Multisport legs are children of a parent that already carries the totals. */
export function isChild(a: Json): boolean {
  return num(a.parentId) !== undefined && a.isParent !== true && a.parent !== true;
}

export function dedupeActivities(list: Json[]): Json[] {
  const seen = new Set<number>();
  const out: Json[] = [];
  for (const a of list) {
    const id = num(a.activityId);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    out.push(a);
  }
  return out;
}

interface Totals {
  count: number;
  seconds: number;
  meters: number;
  elevation: number;
  kcal: number;
  load: number;
  tss: number;
  zones: number[];
  hrWeighted: number;
  hrSeconds: number;
}

function emptyTotals(): Totals {
  return { count: 0, seconds: 0, meters: 0, elevation: 0, kcal: 0, load: 0, tss: 0, zones: [0, 0, 0, 0, 0], hrWeighted: 0, hrSeconds: 0 };
}

function add(t: Totals, a: Json): void {
  const seconds = num(a.duration) ?? num(a.elapsedDuration) ?? 0;
  t.count++;
  t.seconds += seconds;
  t.meters += num(a.distance) ?? 0;
  t.elevation += num(a.elevationGain) ?? 0;
  t.kcal += num(a.calories) ?? 0;
  t.load += num(a.activityTrainingLoad) ?? 0;
  t.tss += num(a.trainingStressScore) ?? 0;
  for (let i = 0; i < 5; i++) t.zones[i] += num(a[`hrTimeInZone_${i + 1}`]) ?? 0;
  const hr = num(a.averageHR);
  if (hr && seconds) {
    t.hrWeighted += hr * seconds;
    t.hrSeconds += seconds;
  }
}

function view(t: Totals): Json {
  return clean({
    activities: t.count,
    duration_h: rnd(t.seconds / 3600, 2),
    distance_km: t.meters ? rnd(t.meters / 1000, 1) : undefined,
    elev_gain_m: t.elevation ? rnd(t.elevation, 0) : undefined,
    kcal: t.kcal ? rnd(t.kcal, 0) : undefined,
    training_load: t.load ? rnd(t.load, 0) : undefined,
    tss: t.tss ? rnd(t.tss, 0) : undefined,
    avg_hr_bpm: t.hrSeconds ? rnd(t.hrWeighted / t.hrSeconds, 0) : undefined,
    hr_zone_min: t.zones.some((z) => z > 0) ? t.zones.map((z) => rnd(z / 60, 0)) : undefined,
  });
}

export function trainingSummary(activities: Json[], groupBy: Granularity | "total", splitBy: "sport" | "type" | "none"): Json[] {
  const periods = new Map<string, { total: Totals; parts: Map<string, Totals> }>();
  for (const a of activities) {
    if (isChild(a)) continue;
    const date = activityDate(a);
    if (!date) continue;
    const key = groupBy === "total" ? "total" : periodKey(date, groupBy);
    const p = periods.get(key) ?? { total: emptyTotals(), parts: new Map() };
    add(p.total, a);
    if (splitBy !== "none") {
      const typeKey = str((a.activityType as Json | undefined)?.typeKey) ?? "unknown";
      const part = splitBy === "sport" ? sportFamily(typeKey) : typeKey;
      const t = p.parts.get(part) ?? emptyTotals();
      add(t, a);
      p.parts.set(part, t);
    }
    periods.set(key, p);
  }
  return [...periods.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, p]) =>
      clean({
        period,
        ...view(p.total),
        [splitBy === "type" ? "by_type" : "by_sport"]:
          splitBy === "none" ? undefined : Object.fromEntries([...p.parts.entries()].sort((x, y) => y[1].seconds - x[1].seconds).map(([k, t]) => [k, view(t)])),
      })
    );
}

/**
 * Acute (7-day sum) and chronic (28-day weekly average) load from per-activity training load,
 * with their ratio. This is Toro's computation, not Garmin's Training Status.
 */
export function loadBalance(activities: Json[], asOf: string): Json {
  const daily = new Map<string, number>();
  for (const a of activities) {
    if (isChild(a)) continue;
    const date = activityDate(a);
    const load = num(a.activityTrainingLoad);
    if (!date || load === undefined) continue;
    daily.set(date, (daily.get(date) ?? 0) + load);
  }
  const sum = (from: string) => {
    let s = 0;
    for (const d of eachDay(from, asOf)) s += daily.get(d) ?? 0;
    return s;
  };
  const acute = sum(addDays(asOf, -6));
  const chronicWeekly = sum(addDays(asOf, -27)) / 4;
  const ratio = chronicWeekly > 0 ? acute / chronicWeekly : undefined;
  return clean({
    as_of: asOf,
    acute_load_7d: rnd(acute, 0),
    chronic_load_weekly_avg_28d: rnd(chronicWeekly, 0),
    acute_chronic_ratio: rnd(ratio, 2),
    interpretation:
      ratio === undefined ? undefined : ratio < 0.8 ? "below usual load" : ratio <= 1.3 ? "in usual range" : ratio <= 1.5 ? "high: load rising fast" : "very high: injury risk",
    method: "computed by Toro from each activity's Garmin training load",
  });
}

// ------------------------------------------------------------------ personal records

const RUN_DISTANCES: Array<[number, string]> = [
  [1000, "1k"], [1609, "1 mile"], [5000, "5k"], [10000, "10k"], [21098, "half marathon"], [42195, "marathon"],
];
const SWIM_DISTANCES: Array<[number, string]> = [
  [100, "100m"], [400, "400m"], [750, "750m"], [1500, "1500m"], [91, "100y"], [457, "500y"], [914, "1000y"], [1508, "1650y"],
];
const BIKE_DISTANCES: Array<[number, string]> = [[40000, "40k"]];
const POWER_WINDOWS: Array<[number, string]> = [
  [1, "1s"], [5, "5s"], [10, "10s"], [30, "30s"], [60, "1min"], [300, "5min"], [600, "10min"], [1200, "20min"], [1800, "30min"], [3600, "1h"],
];

function ref(a: Json): Json {
  return clean({ activity_id: num(a.activityId), date: activityDate(a), name: str(a.activityName) });
}

export function personalRecords(activities: Json[], family: SportFamily | "all"): Json {
  const families: SportFamily[] = family === "all" ? ["run", "bike", "swim", "walk", "hike"] : [family];
  const out: Json = {};
  for (const fam of families) {
    const list = activities.filter((a) => !isChild(a) && sportFamily(str((a.activityType as Json | undefined)?.typeKey)) === fam);
    if (!list.length) continue;
    const best = (field: string, better: (x: number, y: number) => boolean) => {
      let pick: { v: number; a: Json } | undefined;
      for (const a of list) {
        const v = num(a[field]);
        if (v === undefined || v <= 0) continue;
        if (!pick || better(v, pick.v)) pick = { v, a };
      }
      return pick;
    };
    const fastest: Json = {};
    const distances = fam === "run" || fam === "walk" || fam === "hike" ? RUN_DISTANCES : fam === "swim" ? SWIM_DISTANCES : fam === "bike" ? BIKE_DISTANCES : [];
    for (const [meters, name] of distances) {
      const p = best(`fastestSplit_${meters}`, (x, y) => x < y);
      if (!p) continue;
      const perKm = p.v / (meters / 1000);
      fastest[name] = clean({
        time: formatDuration(p.v),
        time_s: rnd(p.v, 1),
        pace_min_per_km: fam !== "swim" ? formatDuration(perKm) : undefined,
        pace_min_per_100m: fam === "swim" ? formatDuration(p.v / (meters / 100)) : undefined,
        ...ref(p.a),
      });
    }
    const power: Json = {};
    if (fam === "bike") {
      for (const [sec, name] of POWER_WINDOWS) {
        const p = best(`maxAvgPower_${sec}`, (x, y) => x > y);
        if (p) power[name] = { watts: rnd(p.v, 0), ...ref(p.a) };
      }
    }
    const longest = best("distance", (x, y) => x > y);
    const longestTime = best("duration", (x, y) => x > y);
    const climb = best("elevationGain", (x, y) => x > y);
    const vo2 = best("vO2MaxValue", (x, y) => x > y);
    out[fam] = clean({
      activities_scanned: list.length,
      fastest,
      best_power: power,
      longest_distance: longest ? { distance_km: rnd(longest.v / 1000, 2), ...ref(longest.a) } : undefined,
      longest_duration: longestTime ? { duration: formatDuration(longestTime.v), ...ref(longestTime.a) } : undefined,
      most_elevation: climb ? { elev_gain_m: rnd(climb.v, 0), ...ref(climb.a) } : undefined,
      highest_vo2max: vo2 ? { vo2max: rnd(vo2.v, 1), ...ref(vo2.a) } : undefined,
    });
  }
  const flagged = activities
    .filter((a) => a.isPR === true || a.pr === true)
    .slice(0, 20)
    .map((a) => activityRow(a));
  return clean({ by_sport: out, activities_flagged_pr_by_garmin: flagged });
}

// ------------------------------------------------------------------ metric series

export type Agg = "mean" | "sum" | "min" | "max";

/** Daily values: metric -> date -> value */
export type DailyValues = Map<string, Map<string, number>>;

function linearSlopePerWeek(points: Array<[number, number]>): number | undefined {
  if (points.length < 3) return undefined;
  const n = points.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [x, y] of points) {
    sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const denom = n * sxx - sx * sx;
  return denom === 0 ? undefined : ((n * sxy - sx * sy) / denom) * 7;
}

function aggregate(values: number[], agg: Agg): number | undefined {
  if (!values.length) return undefined;
  if (agg === "sum") return values.reduce((s, v) => s + v, 0);
  if (agg === "min") return Math.min(...values);
  if (agg === "max") return Math.max(...values);
  return values.reduce((s, v) => s + v, 0) / values.length;
}

function digitsFor(values: number[]): number {
  const max = Math.max(...values.map(Math.abs));
  return max >= 100 ? 0 : max >= 10 ? 1 : 2;
}

export function metricStats(byDate: Map<string, number>, from: string, to: string, additive: boolean): Json {
  const entries = [...byDate.entries()].filter(([d]) => d >= from && d <= to).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return { days_with_data: 0 };
  const values = entries.map(([, v]) => v);
  const digits = digitsFor(values);
  let minE = entries[0];
  let maxE = entries[0];
  for (const e of entries) {
    if (e[1] < minE[1]) minE = e;
    if (e[1] > maxE[1]) maxE = e;
  }
  const t0 = Date.parse(`${from}T00:00:00Z`);
  const slope = linearSlopePerWeek(entries.map(([d, v]) => [(Date.parse(`${d}T00:00:00Z`) - t0) / 86_400_000, v]));
  return clean({
    days_with_data: entries.length,
    coverage_pct: rnd((entries.length / daysBetween(from, to)) * 100, 0),
    avg: rnd(aggregate(values, "mean"), digits),
    total: additive ? rnd(aggregate(values, "sum"), digits) : undefined,
    min: { value: rnd(minE[1], digits), date: minE[0] },
    max: { value: rnd(maxE[1], digits), date: maxE[0] },
    trend_per_week: rnd(slope, digits + 1),
  });
}

export function seriesRows(
  daily: DailyValues,
  metrics: Array<{ name: string; agg: Agg }>,
  from: string,
  to: string,
  granularity: Granularity
): Array<Array<string | number | null>> {
  const buckets = new Map<string, string[]>();
  for (const d of eachDay(from, to)) {
    const key = periodKey(d, granularity);
    const list = buckets.get(key) ?? [];
    list.push(d);
    buckets.set(key, list);
  }
  const rows: Array<Array<string | number | null>> = [];
  for (const [key, days] of buckets) {
    const row: Array<string | number | null> = [key];
    let any = false;
    for (const m of metrics) {
      const byDate = daily.get(m.name);
      const values = days.map((d) => byDate?.get(d)).filter((v): v is number => v !== undefined);
      const v = aggregate(values, m.agg);
      if (v !== undefined) any = true;
      row.push(v === undefined ? null : rnd(v, digitsFor([v]))!);
    }
    if (any || granularity !== "day") rows.push(row);
  }
  return rows;
}

export function compareValues(a: Json, b: Json): Json {
  const va = num(a.total) ?? num(a.avg);
  const vb = num(b.total) ?? num(b.avg);
  if (va === undefined || vb === undefined) return {};
  const delta = va - vb;
  return clean({ delta: rnd(delta, digitsFor([va, vb]) ), delta_pct: vb !== 0 ? rnd((delta / Math.abs(vb)) * 100, 1) : undefined });
}
