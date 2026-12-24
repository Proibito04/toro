/**
 * What each garmin_* tool returns: Garmin sources combined, transformed and aggregated.
 * Composite views keep going when one source fails (the failure becomes a note), except for
 * authentication and rate-limit errors, which would fail every source anyway.
 */

import { errorMessage } from "../../utils/text.js";
import { GarminApiError } from "./client.js";
import { addDays, addMonths, daysBetween, eachDay, gmtIso, parseGmt, periodKey, previousRange, wallTime, type DateRange, type Granularity } from "./dates.js";
import { distanceSplits, downsample, encodePolyline, hrZoneMinutes, simplifyTrack, trackPoints, type RecordField } from "./fit.js";
import {
  activityDate,
  compareValues,
  isChild,
  loadBalance,
  metricStats,
  personalRecords,
  seriesRows,
  trainingSummary,
  type Agg,
  type DailyValues,
} from "./analytics.js";
import type { ActivityFilters, GarminQuery, GarminService } from "./garmin.service.js";
import {
  activityDetail,
  activityRow,
  arr,
  bodyBatteryDay,
  clean,
  compact,
  dailySummaryRow,
  fitnessAgeView,
  g,
  hasSleep,
  heartRateDay,
  hrZones,
  hrvRow,
  massKg,
  nutritionView,
  num,
  obj,
  plannedWorkouts,
  pos,
  profileView,
  rnd,
  sleepRow,
  spo2Day,
  sportFamily,
  str,
  vo2maxRows,
  weightEntry,
  wellnessActivityView,
  type Json,
  type SportFamily,
} from "./transform.js";

export interface ViewResult extends Json {
  date?: string;
  range?: DateRange;
}

/** Catch handler for one source of a composite view. */
function soft<T>(q: GarminQuery, what: string, fallback: T) {
  return (err: unknown): T => {
    if (err instanceof GarminApiError && (err.code === "auth" || err.code === "rate_limited")) throw err;
    if (err instanceof GarminApiError && err.code === "not_found") {
      q.notes.push(`${what}: Garmin has no data.`);
      return fallback;
    }
    q.notes.push(`${what} unavailable: ${errorMessage(err)}`);
    return fallback;
  };
}

function missingDates(range: DateRange, present: Iterable<string>): string[] | undefined {
  const have = new Set(present);
  const missing = eachDay(range.from, range.to).filter((d) => !have.has(d));
  return missing.length ? (missing.length > 31 ? [`${missing.length} days, e.g. ${missing.slice(0, 5).join(", ")}`] : missing) : undefined;
}

/** avg (and total for additive keys) of numeric columns across rows. */
function rangeStats(rows: Json[], keys: string[], additive: Set<string>, full: boolean): Json {
  const out: Json = {};
  for (const key of keys) {
    const values = rows.map((r) => num(r[key])).filter((v): v is number => v !== undefined);
    if (!values.length) continue;
    const sum = values.reduce((s, v) => s + v, 0);
    const avg = sum / values.length;
    const digits = Math.abs(avg) >= 100 ? 0 : 1;
    out[key] = clean({
      avg: rnd(avg, digits),
      total: additive.has(key) ? rnd(sum, digits) : undefined,
      min: full ? rnd(Math.min(...values), digits) : undefined,
      max: full ? rnd(Math.max(...values), digits) : undefined,
      days: values.length,
    });
  }
  return out;
}

const DAILY_KEYS = [
  "steps", "distance_km", "floors_up", "kcal_total", "kcal_active", "kcal_consumed", "resting_hr_bpm", "max_hr_bpm",
  "intensity_min", "stress_avg", "bb_max", "bb_min", "bb_charged", "bb_drained", "bb_before_sleep", "hydration_ml",
  "resp_avg_brpm", "spo2_avg_pct",
];
const ADDITIVE = new Set(["steps", "distance_km", "floors_up", "kcal_total", "kcal_active", "kcal_consumed", "intensity_min", "hydration_ml"]);

// ------------------------------------------------------------------ day / daily / recovery

export async function dayView(s: GarminService, q: GarminQuery, date: string, include: { nutrition?: boolean; heartRate?: boolean; spo2?: boolean }): Promise<ViewResult> {
  const [summaries, sleep, hrv, acts, v1, food, hr, spo2] = await Promise.all([
    s.dailySummaries(q, date, date).catch(soft(q, "daily summary", [] as Json[])),
    s.sleepDay(q, date).catch(soft(q, "sleep", null)),
    s.hrvDay(q, date).catch(soft(q, "HRV", null)),
    s.searchActivities(q, date, date, {}, 0, 20).catch(soft(q, "activities", { rows: [] as Json[], exhausted: true })),
    date === q.today ? s.userSummary(q, date).catch(soft(q, "sync status", null)) : Promise.resolve(null),
    include.nutrition ? s.foodLog(q, date).catch(soft(q, "nutrition", null)) : Promise.resolve(null),
    include.heartRate ? s.heartRateDay(q, date).catch(soft(q, "heart rate", null)) : Promise.resolve(null),
    include.spo2 ? s.spo2Day(q, date).catch(soft(q, "SpO2", null)) : Promise.resolve(null),
  ]);
  const summary = summaries[0] ? dailySummaryRow(summaries[0], { full: true, today: q.today }) : undefined;
  const dayActivities = acts.rows.filter((a) => !isChild(a) && activityDate(a) === date);
  const sleepView = sleep ? sleepRow(sleep, { full: true }) : undefined;
  const hrvSummary = obj(hrv?.hrvSummary);
  const readings = arr(hrv?.hrvReadings).map((r) => num(g(r, "hrvValue"))).filter((v): v is number => v !== undefined && v > 0);
  const missing = [
    !summary || summary.has_wellness_data === false ? "wellness" : null,
    !sleepView || !hasSleep(sleepView) ? "sleep" : null,
    !hrvSummary ? "hrv" : null,
  ].filter(Boolean);
  return clean({
    date,
    summary: summary ? (({ date: _d, ...rest }) => rest)(summary) : undefined,
    sleep: sleepView && hasSleep(sleepView) ? (({ date: _d, ...rest }) => rest)(sleepView) : undefined,
    hrv: hrvSummary
      ? clean({
          ...(({ date: _d, ...rest }) => rest)(hrvRow(hrvSummary)),
          readings: readings.length || undefined,
          min_ms: readings.length ? Math.min(...readings) : undefined,
          max_ms: readings.length ? Math.max(...readings) : undefined,
        })
      : undefined,
    // The activity list is complete, so 0 is a real zero
    activity_count: dayActivities.length,
    activities: dayActivities.map((a) => activityRow(a)),
    nutrition: food ? nutritionView(food, { meals: false, foods: false, full: false }) : undefined,
    heart_rate: hr ? heartRateDay(hr, q.tz, 30) : undefined,
    spo2: spo2 ? spo2Day(spo2, q.tz, false) : undefined,
    last_sync_utc: gmtIso(v1?.lastSyncTimestampGMT),
    no_data: missing.length ? missing : undefined,
  });
}

export async function dailySummaryView(s: GarminService, q: GarminQuery, range: DateRange, full: boolean): Promise<ViewResult> {
  const rows = (await s.dailySummaries(q, range.from, range.to)).map((d) => dailySummaryRow(d, { full, today: q.today }));
  const withData = rows.filter((r) => r.has_wellness_data !== false);
  return clean({
    range,
    days: rows,
    range_stats: range.days > 1 ? rangeStats(withData, DAILY_KEYS, ADDITIVE, full) : undefined,
    days_without_data: missingDates(range, withData.map((r) => String(r.date))),
  });
}

export async function recoveryView(s: GarminService, q: GarminQuery, range: DateRange, includeTraining: boolean): Promise<ViewResult> {
  const loadFrom = addDays(range.to, -27) < range.from ? addDays(range.to, -27) : range.from;
  const [daily, sleeps, hrvs, acts] = await Promise.all([
    s.dailySummaries(q, range.from, range.to).catch(soft(q, "daily summaries", [] as Json[])),
    s.sleeps(q, range.from, range.to).catch(soft(q, "sleep", [] as Json[])),
    s.hrvSummaries(q, range.from, range.to).catch(soft(q, "HRV", [] as Json[])),
    includeTraining ? s.activitiesInRange(q, loadFrom, range.to, {}).catch(soft(q, "activities", { rows: [] as Json[], truncated: false })) : Promise.resolve(null),
  ]);
  const days = new Map<string, Json>();
  const row = (d: string) => days.get(d) ?? (days.set(d, { date: d }), days.get(d)!);
  for (const d of daily) {
    const r = dailySummaryRow(d, { today: q.today });
    if (!r.date || r.has_wellness_data === false) continue;
    Object.assign(row(String(r.date)), clean({
      resting_hr_bpm: r.resting_hr_bpm,
      stress_avg: r.stress_avg,
      bb_max: r.bb_max,
      bb_before_sleep: r.bb_before_sleep,
      steps: r.steps,
      intensity_min: r.intensity_min,
    }));
  }
  for (const sl of sleeps) {
    const r = sleepRow(sl);
    if (!r.date || !hasSleep(r)) continue;
    Object.assign(row(String(r.date)), clean({ sleep_h: r.sleep_h, sleep_score: r.score, sleep_deep_min: r.deep_min, sleep_rem_min: r.rem_min, sleep_awake_min: r.awake_min, bedtime_local: r.bedtime_local }));
  }
  for (const h of hrvs) {
    const r = hrvRow(h);
    if (!r.date) continue;
    Object.assign(row(String(r.date)), clean({ hrv_ms: r.night_avg_ms, hrv_week_avg_ms: r.week_avg_ms, hrv_status: r.status }));
  }
  if (acts) {
    for (const a of acts.rows) {
      const d = activityDate(a);
      if (!d || d < range.from || d > range.to || isChild(a)) continue;
      const r = row(d);
      r.activities = ((r.activities as number) ?? 0) + 1;
      const load = num(a.activityTrainingLoad);
      if (load !== undefined) r.training_load = rnd(((r.training_load as number) ?? 0) + load, 0);
    }
  }
  const rows = [...days.values()].filter((r) => Object.keys(r).length > 1).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const latestHrv = hrvs.length ? hrvRow(hrvs[hrvs.length - 1]) : undefined;
  return clean({
    range,
    days: rows,
    averages: range.days > 1
      ? rangeStats(rows, ["sleep_h", "sleep_score", "hrv_ms", "resting_hr_bpm", "stress_avg", "bb_max", "bb_before_sleep", "steps", "intensity_min", "training_load"], new Set(["steps", "intensity_min", "training_load"]), false)
      : undefined,
    hrv_baseline: latestHrv ? clean({ low_ms: latestHrv.baseline_low_ms, high_ms: latestHrv.baseline_high_ms, status: latestHrv.status, as_of: latestHrv.date }) : undefined,
    training_load_balance: acts ? loadBalance(acts.rows, range.to) : undefined,
    days_without_data: missingDates(range, rows.map((r) => String(r.date))),
  });
}

// ------------------------------------------------------------------ wellness details

export async function sleepView(s: GarminService, q: GarminQuery, date: string | null, range: DateRange, full: boolean): Promise<ViewResult> {
  if (date) {
    const sleep = await s.sleepDay(q, date);
    const row = sleep ? sleepRow(sleep, { full: true }) : null;
    return row && hasSleep(row) ? { date, ...row } : { date, no_data: "Garmin has no sleep recorded for this night (sleep is filed under the date you woke up)." };
  }
  const rows = (await s.sleeps(q, range.from, range.to)).map((x) => sleepRow(x, { full })).filter(hasSleep);
  return clean({
    range,
    nights: rows,
    averages: rows.length > 1 ? rangeStats(rows, ["sleep_h", "score", "deep_min", "light_min", "rem_min", "awake_min", "avg_hr_bpm", "avg_stress", "resp_avg_brpm", "spo2_avg_pct", "awakenings"], new Set(), full) : undefined,
    nights_without_data: missingDates(range, rows.map((r) => String(r.date))),
  });
}

export async function hrvView(s: GarminService, q: GarminQuery, date: string | null, range: DateRange, includeReadings: boolean): Promise<ViewResult> {
  if (date) {
    const day = await s.hrvDay(q, date);
    const summary = obj(day?.hrvSummary);
    if (!summary) return { date, no_data: "No overnight HRV for this date (it needs a night of sleep with the watch)." };
    const readings = arr(day?.hrvReadings)
      .map((r) => ({ t: parseGmt(g(r, "readingTimeGMT")), v: num(g(r, "hrvValue")) }))
      .filter((r): r is { t: number; v: number } => r.t !== undefined && r.v !== undefined && r.v > 0);
    return clean({
      date,
      ...(({ date: _d, ...rest }) => rest)(hrvRow(summary)),
      sleep_local: str(day?.sleepStartTimestampLocal) ? `${str(day?.sleepStartTimestampLocal)!.slice(0, 16)}/${str(day?.sleepEndTimestampLocal)?.slice(0, 16) ?? ""}` : undefined,
      readings_count: readings.length || undefined,
      readings_min_ms: readings.length ? Math.min(...readings.map((r) => r.v)) : undefined,
      readings_max_ms: readings.length ? Math.max(...readings.map((r) => r.v)) : undefined,
      readings: includeReadings && readings.length ? { columns: ["time_local", "hrv_ms"], rows: readings.map((r) => [wallTime(r.t, q.tz), r.v]) } : undefined,
    });
  }
  const rows = (await s.hrvSummaries(q, range.from, range.to)).map(hrvRow).filter((r) => r.night_avg_ms !== undefined);
  return clean({
    range,
    nights: rows,
    averages: rows.length > 1 ? rangeStats(rows, ["night_avg_ms", "night_5min_high_ms"], new Set(), true) : undefined,
    nights_without_data: missingDates(range, rows.map((r) => String(r.date))),
  });
}

export async function heartRateView(s: GarminService, q: GarminQuery, date: string | null, range: DateRange, resolutionMin: number): Promise<ViewResult> {
  if (date) {
    const day = await s.heartRateDay(q, date);
    if (!day) return { date, no_data: "No heart-rate data for this date." };
    return { date, ...heartRateDay(day, q.tz, resolutionMin) };
  }
  const rows = (await s.dailySummaries(q, range.from, range.to))
    .map((d) => dailySummaryRow(d, { full: true }))
    .filter((r) => r.resting_hr_bpm !== undefined || r.max_hr_bpm !== undefined)
    .map((r) => clean({ date: r.date, resting_hr_bpm: r.resting_hr_bpm, min_hr_bpm: r.min_hr_bpm, max_hr_bpm: r.max_hr_bpm, abnormal_hr_alerts: r.abnormal_hr_alerts }));
  return clean({
    range,
    days: rows,
    averages: rows.length > 1 ? rangeStats(rows, ["resting_hr_bpm", "min_hr_bpm", "max_hr_bpm"], new Set(), true) : undefined,
    days_without_data: missingDates(range, rows.map((r) => String(r.date))),
  });
}

export async function bodyBatteryView(s: GarminService, q: GarminQuery, range: DateRange, resolutionMin: number): Promise<ViewResult> {
  const reports = await s.bodyBattery(q, range.from, range.to);
  const days = reports.map((r) => bodyBatteryDay(r, q.tz, resolutionMin)).filter((d) => Object.keys(d).length > 1);
  return clean({ range, days, days_without_data: missingDates(range, days.map((d) => String(d.date))) });
}

export async function spo2View(s: GarminService, q: GarminQuery, date: string | null, range: DateRange, hourly: boolean): Promise<ViewResult> {
  if (date) {
    const day = await s.spo2Day(q, date);
    const view = day ? spo2Day(day, q.tz, hourly) : null;
    return view && Object.keys(view).length > 1 ? { date, ...view } : { date, no_data: "No pulse-ox readings for this date (Pulse Ox may be off on the device)." };
  }
  const [daily, sleeps] = await Promise.all([s.dailySummaries(q, range.from, range.to), s.sleeps(q, range.from, range.to).catch(soft(q, "sleep SpO2", [] as Json[]))]);
  const sleepSpo2 = new Map(sleeps.map((x) => [str(x.calendarDate)?.slice(0, 10), x]));
  const rows = daily
    .map((d) => {
      const r = dailySummaryRow(d, { full: true });
      const sl = sleepSpo2.get(String(r.date));
      return clean({ date: r.date, avg_pct: r.spo2_avg_pct, min_pct: r.spo2_min_pct, sleep_avg_pct: rnd(pos(sl?.averageSpO2Value)), sleep_min_pct: pos(sl?.lowestSpO2Value), altitude_avg_m: r.altitude_avg_m });
    })
    .filter((r) => Object.keys(r).length > 1);
  return clean({ range, days: rows, days_without_data: missingDates(range, rows.map((r) => String(r.date))) });
}

export async function bodyCompositionView(s: GarminService, q: GarminQuery, range: DateRange, includeAll: boolean, includeGoals: boolean): Promise<ViewResult> {
  const [weight, goals] = await Promise.all([
    s.weight(q, range.from, range.to, includeAll),
    includeGoals ? s.weightGoals(q, range.from, range.to).catch(soft(q, "weight goals", null)) : Promise.resolve(null),
  ]);
  const days = weight.days.map((d): Json =>
    clean({
      date: str(d.summaryDate)?.slice(0, 10),
      weigh_ins: num(d.numOfWeightEntries),
      ...weightEntry(obj(d.latestWeight) ?? {}),
      min_kg: (num(d.numOfWeightEntries) ?? 0) > 1 ? massKg(d.minWeight) : undefined,
      max_kg: (num(d.numOfWeightEntries) ?? 0) > 1 ? massKg(d.maxWeight) : undefined,
      all: includeAll && arr(d.allWeightMetrics).length > 1 ? arr(d.allWeightMetrics).map((w) => weightEntry(obj(w) ?? {})) : undefined,
    })
  );
  const latest = days[days.length - 1];
  const first = days[0];
  const average = weight.average
    ? weightEntry(weight.average)
    : rangeStats(days, ["weight_kg", "body_fat_pct", "muscle_kg", "bmi"], new Set(), false);
  return clean({
    range,
    days,
    range_average: average,
    change_kg: first && latest && first !== latest && num(first.weight_kg) !== undefined && num(latest.weight_kg) !== undefined ? rnd((latest.weight_kg as number) - (first.weight_kg as number), 2) : undefined,
    previous_weigh_in: weight.previous ? clean({ date: str(weight.previous.calendarDate), ...weightEntry(weight.previous) }) : undefined,
    goals: goals
      ? clean({
          targets: arr(goals.userGoals).map((x) => {
            const o = obj(x) ?? {};
            return clean({ name: str(o.goalName), target_kg: massKg(o.goalValue), from: str(g(o, "startDate", "localDate")), until: str(g(o, "endDate", "localDate")), kind: str(o.userGoalCategory)?.toLowerCase(), period: str(o.trackingPeriodType)?.toLowerCase() });
          }),
          ranges: arr(goals.userGoalRanges).map((x) => {
            const o = obj(x) ?? {};
            return clean({ low_kg: massKg(o.lowWeightGoalInGrams), high_kg: massKg(o.highWeightGoalInGrams), from: str(g(o, "startDate", "localDate")), until: str(g(o, "endDate", "localDate")), week: num(o.weekNum) });
          }),
        })
      : undefined,
    days_without_weigh_in: days.length && range.days <= 31 ? missingDates(range, days.map((d) => String(d.date))) : undefined,
  });
}

export async function nutritionDayView(s: GarminService, q: GarminQuery, date: string, opts: { meals: boolean; foods: boolean; full: boolean }): Promise<ViewResult> {
  const [food, summary] = await Promise.all([s.foodLog(q, date), s.dailySummaries(q, date, date).catch(soft(q, "hydration", [] as Json[]))]);
  const view = nutritionView(food, opts);
  const daily = summary[0] ? dailySummaryRow(summary[0], { full: true }) : {};
  return clean({
    date,
    ...view,
    hydration: clean({ intake_ml: daily.hydration_ml, goal_ml: daily.hydration_goal_ml }),
    burned_kcal: daily.kcal_total,
    no_data: !view.totals && !daily.hydration_ml ? "Nothing logged in Garmin Connect nutrition or hydration for this date." : undefined,
  });
}

export async function fitnessView(s: GarminService, q: GarminQuery, range: DateRange, sport?: string[]): Promise<ViewResult> {
  const [vo2, age] = await Promise.all([s.vo2max(q, range.from, range.to, sport), s.fitnessAge(q, range.to).catch(soft(q, "fitness age", null))]);
  const rows = vo2maxRows(vo2);
  const trend: Json = {};
  for (const key of ["vo2max_run_or_walk", "vo2max_cycling", "vo2max_rowing"]) {
    const values = rows.filter((r) => num(r[key]) !== undefined);
    if (values.length) {
      trend[key] = clean({
        latest: values[values.length - 1][key],
        latest_date: values[values.length - 1].date,
        first: values.length > 1 ? values[0][key] : undefined,
        change: values.length > 1 ? rnd((values[values.length - 1][key] as number) - (values[0][key] as number), 1) : undefined,
      });
    }
  }
  return clean({ range, vo2max: trend, vo2max_days: rows.length > 60 ? rows.filter((_, i) => i % Math.ceil(rows.length / 60) === 0 || i === rows.length - 1) : rows, fitness_age: fitnessAgeView(age) ?? undefined });
}

export async function wellnessActivitiesView(s: GarminService, q: GarminQuery, range: DateRange): Promise<ViewResult> {
  const rows = (await s.wellnessActivities(q, range.from, range.to)).map(wellnessActivityView);
  return clean({ range, sessions: rows });
}

export async function menstrualView(s: GarminService, q: GarminQuery, date: string, detail: boolean): Promise<ViewResult> {
  const [summary, day] = await Promise.all([
    s.menstrualSummary(q, date),
    detail ? s.menstrualDay(q, date).catch(soft(q, "day view", null)) : Promise.resolve(null),
  ]);
  if (!summary && !day) return { date, no_data: "No menstrual cycle tracking data for this date." };
  return clean({ date, summary: compact(summary) as Json, day: detail ? (compact(day, 30) as Json) : undefined });
}

export async function profileViewFull(s: GarminService, q: GarminQuery): Promise<ViewResult> {
  const [settings, zones] = await Promise.all([s.profile(q), s.heartRateZones(q).catch(soft(q, "heart rate zones", [] as Json[]))]);
  return clean({ ...profileView(settings), heart_rate_zones: hrZones(zones) });
}

export async function activityTypesView(s: GarminService, q: GarminQuery, parent?: string): Promise<ViewResult> {
  const types = await s.activityTypes(q);
  const groups = new Map<string, string[]>();
  for (const t of types) {
    const key = str(t.key);
    if (!key) continue;
    const p = str(t.parent);
    if (!p) {
      if (!groups.has(key)) groups.set(key, []);
    } else groups.set(p, [...(groups.get(p) ?? []), key]);
  }
  const entries = [...groups.entries()].filter(([k]) => !parent || k === parent).sort(([a], [b]) => a.localeCompare(b));
  return { types: Object.fromEntries(entries.map(([k, v]) => [k, v.sort()])), note: "Keys are parent activity types (use as activity_type); values are their subtypes (activity_subtype)." };
}

// ------------------------------------------------------------------ activities

export async function listActivitiesView(s: GarminService, q: GarminQuery, range: DateRange | null, f: ActivityFilters, offset: number, limit: number, full: boolean): Promise<ViewResult> {
  const { rows, exhausted } = await s.searchActivities(q, range?.from, range?.to, f, offset, limit);
  return clean({
    range: range ?? undefined,
    activities: rows.map((a) => activityRow(a, full)),
    pagination: { offset, returned: rows.length, next_offset: exhausted ? null : offset + rows.length },
  });
}

function zoneFloors(zones: Json[], sport: SportFamily): number[] | undefined {
  const wanted = sport === "run" ? "running" : sport === "bike" ? "cycling" : sport === "swim" ? "swimming" : undefined;
  const pick = zones.find((z) => wanted && str(z.sport)?.toLowerCase() === wanted) ?? zones.find((z) => !z.sport || str(z.sport)?.toLowerCase() === "default");
  const floors = pick ? [1, 2, 3, 4, 5].map((i) => num(pick[`zone${i}Floor`])) : [];
  return floors.length === 5 && floors.every((f) => f !== undefined) ? (floors as number[]) : undefined;
}

export async function activityView(s: GarminService, q: GarminQuery, id: number, opts: { file: boolean; maxLaps: number; splitKm?: number; workout: boolean }): Promise<ViewResult> {
  const [detail, workouts, file, zones] = await Promise.all([
    s.activity(q, id),
    opts.workout ? s.activityWorkouts(q, id).catch(soft(q, "planned workout", [] as unknown[])) : Promise.resolve([]),
    opts.file ? s.activityFit(q, id).catch(soft(q, "activity file", null)) : Promise.resolve(null),
    opts.file ? s.heartRateZones(q).catch(soft(q, "heart rate zones", [] as Json[])) : Promise.resolve([] as Json[]),
  ]);
  if (!detail) throw new Error(`Garmin has no activity ${id}.`);
  const view = activityDetail(detail);
  const sport = sportFamily(view.type);
  const out: Json = { ...view };
  const planned = plannedWorkouts(workouts);
  if (planned.length) out.planned_workout = planned;
  if (file) {
    const fit = file.fit;
    if (!fit) {
      out.file_note = `The original file is not FIT (${file.files.join(", ") || "unknown format"}): laps and records are unavailable.`;
    } else {
      out.laps = fit.laps.slice(0, opts.maxLaps);
      if (fit.lapCount > opts.maxLaps) out.laps_omitted = fit.lapCount - opts.maxLaps;
      if (fit.sessions.length > 1) out.legs = fit.sessions;
      const splitKm = opts.splitKm ?? (sport === "run" || sport === "walk" || sport === "hike" ? 1 : sport === "bike" ? 5 : 0);
      if (splitKm > 0 && fit.records.cols.dist_m) out.distance_splits = { every_km: splitKm, splits: distanceSplits(fit.records, splitKm * 1000, sport) };
      const minutes = hrZoneMinutes(fit.records, zoneFloors(zones, sport));
      if (minutes) out.hr_zone_min_from_records = minutes;
      out.recorded_with = clean({
        device: fit.creator || fit.devices.length ? clean({ ...fit.creator, ...fit.devices.find((d) => d.index === "creator" || d.index === 0) }) : undefined,
        sensors: fit.devices.filter((d) => d.index !== "creator" && d.index !== 0 && (d.serial === undefined || d.serial !== fit.creator?.serial)),
      });
      out.has_gps = !!fit.records.cols.lat;
      out.records = fit.records.length;
      if (fit.errors.length) out.file_warnings = fit.errors.slice(0, 3);
    }
  }
  return clean(out);
}

export async function trackView(s: GarminService, q: GarminQuery, id: number, maxPoints: number, format: "polyline" | "points"): Promise<ViewResult> {
  const { fit, files } = await s.activityFit(q, id);
  if (!fit) return { activity_id: id, has_gps: false, note: `No FIT file (${files.join(", ") || "unknown format"}).` };
  const all = trackPoints(fit.records);
  if (!all.length) return { activity_id: id, has_gps: false, note: "This activity has no GPS positions (indoor or GPS off)." };
  const kept = simplifyTrack(all, maxPoints);
  const t0 = all[0].t;
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (const p of all) {
    minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat);
    minLon = Math.min(minLon, p.lon); maxLon = Math.max(maxLon, p.lon);
  }
  const r5 = (v: number) => rnd(v, 5)!;
  return clean({
    activity_id: id,
    has_gps: true,
    points_recorded: all.length,
    points_returned: kept.length,
    simplification: "Douglas-Peucker (shape-preserving)",
    bounds: { south: r5(minLat), west: r5(minLon), north: r5(maxLat), east: r5(maxLon) },
    start: [r5(all[0].lat), r5(all[0].lon)],
    end: [r5(all[all.length - 1].lat), r5(all[all.length - 1].lon)],
    distance_km: all[all.length - 1].dist !== undefined ? rnd(all[all.length - 1].dist! / 1000, 2) : undefined,
    polyline: format === "polyline" ? encodePolyline(kept) : undefined,
    elevation_profile:
      format === "polyline" && kept.some((p) => p.alt !== undefined)
        ? { columns: ["dist_km", "alt_m"], rows: kept.filter((_, i) => i % Math.ceil(kept.length / 100) === 0).map((p) => [rnd((p.dist ?? 0) / 1000, 2), rnd(p.alt, 0) ?? null]) }
        : undefined,
    points:
      format === "points"
        ? { columns: ["lat", "lon", "alt_m", "elapsed_s", "dist_km", "hr_bpm"], rows: kept.map((p) => [r5(p.lat), r5(p.lon), rnd(p.alt, 0) ?? null, Math.round((p.t - t0) / 1000), p.dist !== undefined ? rnd(p.dist / 1000, 3)! : null, p.hr ?? null]) }
        : undefined,
  });
}

export async function seriesView(s: GarminService, q: GarminQuery, id: number, fields: RecordField[], points: number): Promise<ViewResult> {
  const { fit, files } = await s.activityFit(q, id);
  if (!fit) return { activity_id: id, note: `No FIT file (${files.join(", ") || "unknown format"}).` };
  const sport = sportFamily(fit.sport);
  const series = downsample(fit.records, fields, points);
  // Pace is easier to read than m/s for foot sports
  const speedIdx = series.columns.indexOf("speed_mps");
  if (speedIdx >= 0 && (sport === "run" || sport === "walk" || sport === "hike")) {
    series.columns[speedIdx] = "pace_s_per_km";
    for (const row of series.rows) {
      const v = row[speedIdx];
      row[speedIdx] = typeof v === "number" && v > 0.3 ? Math.round(1000 / v) : null;
    }
  }
  return clean({
    activity_id: id,
    sport: fit.sport,
    records: fit.records.length,
    duration_s: fit.records.length ? Math.round((fit.records.t[fit.records.length - 1] - fit.records.t[0]) / 1000) : undefined,
    resolution_s: series.rows.length > 1 ? Math.round(((series.rows[series.rows.length - 1][0] as number) - (series.rows[0][0] as number)) / (series.rows.length - 1)) : undefined,
    missing_fields: fields.filter((f) => !fit.records.cols[f]),
    columns: series.columns,
    rows: series.rows,
  });
}

const SPORT_TYPE: Partial<Record<SportFamily, string>> = { run: "running", bike: "cycling", swim: "swimming", walk: "walking", hike: "hiking" };

export async function trainingSummaryView(s: GarminService, q: GarminQuery, range: DateRange, groupBy: Granularity | "total", splitBy: "sport" | "type" | "none", f: ActivityFilters, includeLoad: boolean): Promise<ViewResult> {
  const fetchFrom = includeLoad && addDays(range.to, -27) < range.from ? addDays(range.to, -27) : range.from;
  const { rows, truncated } = await s.activitiesInRange(q, fetchFrom, range.to, f);
  const inRange = rows.filter((a) => {
    const d = activityDate(a);
    return d && d >= range.from && d <= range.to;
  });
  if (truncated) q.notes.push("Stopped after 3000 activities: narrow the range for complete totals.");
  const periods = trainingSummary(inRange, groupBy, splitBy);
  if (groupBy !== "total") {
    // Periods without activities are real zeros (the activity list is complete), not missing data
    const keys = [...new Set(eachDay(range.from, range.to).map((d) => periodKey(d, groupBy)))];
    if (keys.length <= 120) {
      const have = new Map(periods.map((p) => [p.period as string, p]));
      periods.splice(0, periods.length, ...keys.map((k) => have.get(k) ?? { period: k, activities: 0 }));
    }
  }
  const total = groupBy === "total" ? undefined : trainingSummary(inRange, "total", "none")[0];
  return clean({
    range,
    group_by: groupBy,
    periods,
    total: total ? (({ period: _p, ...rest }) => rest)(total) : undefined,
    training_load_balance: includeLoad ? loadBalance(rows, range.to) : undefined,
    note: "Totals computed by Toro from Garmin's activity list; multisport legs are counted once (in their parent).",
  });
}

export async function personalRecordsView(s: GarminService, q: GarminQuery, range: DateRange, sport: SportFamily | "all"): Promise<ViewResult> {
  const filter: ActivityFilters = sport !== "all" && SPORT_TYPE[sport] ? { activityType: SPORT_TYPE[sport] } : {};
  const { rows, truncated } = await s.activitiesInRange(q, range.from, range.to, filter);
  if (truncated) q.notes.push("Only the newest 3000 activities were scanned: narrow the range to cover older ones.");
  return clean({
    range,
    activities_scanned: rows.length,
    ...personalRecords(rows, sport),
    note: "Bests computed by Toro from each activity's fastest splits, power curve and totals (Garmin's Personal API has no records endpoint).",
  });
}

// ------------------------------------------------------------------ metric series & comparisons

type MetricSource = "daily" | "sleep" | "hrv" | "weight" | "vo2max" | "activities";
interface MetricDef {
  source: MetricSource;
  key: string;
  additive?: boolean;
}

export const METRICS: Record<string, MetricDef> = {
  steps: { source: "daily", key: "steps", additive: true },
  distance_km: { source: "daily", key: "distance_km", additive: true },
  floors_up: { source: "daily", key: "floors_up", additive: true },
  kcal_total: { source: "daily", key: "kcal_total", additive: true },
  kcal_active: { source: "daily", key: "kcal_active", additive: true },
  kcal_consumed: { source: "daily", key: "kcal_consumed", additive: true },
  intensity_min: { source: "daily", key: "intensity_min", additive: true },
  resting_hr_bpm: { source: "daily", key: "resting_hr_bpm" },
  max_hr_bpm: { source: "daily", key: "max_hr_bpm" },
  stress_avg: { source: "daily", key: "stress_avg" },
  stress_high_min: { source: "daily", key: "stress_high_min", additive: true },
  bb_max: { source: "daily", key: "bb_max" },
  bb_min: { source: "daily", key: "bb_min" },
  bb_charged: { source: "daily", key: "bb_charged" },
  bb_drained: { source: "daily", key: "bb_drained" },
  bb_before_sleep: { source: "daily", key: "bb_before_sleep" },
  hydration_ml: { source: "daily", key: "hydration_ml", additive: true },
  resp_avg_brpm: { source: "daily", key: "resp_avg_brpm" },
  spo2_avg_pct: { source: "daily", key: "spo2_avg_pct" },
  sleep_h: { source: "sleep", key: "sleep_h" },
  sleep_score: { source: "sleep", key: "score" },
  sleep_deep_min: { source: "sleep", key: "deep_min" },
  sleep_light_min: { source: "sleep", key: "light_min" },
  sleep_rem_min: { source: "sleep", key: "rem_min" },
  sleep_awake_min: { source: "sleep", key: "awake_min" },
  sleep_hr_bpm: { source: "sleep", key: "avg_hr_bpm" },
  sleep_stress: { source: "sleep", key: "avg_stress" },
  sleep_resp_brpm: { source: "sleep", key: "resp_avg_brpm" },
  sleep_awakenings: { source: "sleep", key: "awakenings" },
  nap_min: { source: "sleep", key: "nap_min", additive: true },
  hrv_ms: { source: "hrv", key: "night_avg_ms" },
  hrv_week_avg_ms: { source: "hrv", key: "week_avg_ms" },
  weight_kg: { source: "weight", key: "weight_kg" },
  body_fat_pct: { source: "weight", key: "body_fat_pct" },
  bmi: { source: "weight", key: "bmi" },
  muscle_kg: { source: "weight", key: "muscle_kg" },
  vo2max_run: { source: "vo2max", key: "vo2max_run_or_walk" },
  vo2max_cycling: { source: "vo2max", key: "vo2max_cycling" },
  activity_count: { source: "activities", key: "count", additive: true },
  activity_min: { source: "activities", key: "minutes", additive: true },
  activity_km: { source: "activities", key: "km", additive: true },
  activity_kcal: { source: "activities", key: "kcal", additive: true },
  training_load: { source: "activities", key: "load", additive: true },
  tss: { source: "activities", key: "tss", additive: true },
};
export const METRIC_NAMES = Object.keys(METRICS) as [string, ...string[]];

/** Daily values for the requested metrics over from..to, fetching each source once. */
async function dailyValues(s: GarminService, q: GarminQuery, metrics: string[], from: string, to: string): Promise<DailyValues> {
  const sources = new Set(metrics.map((m) => METRICS[m].source));
  const values: DailyValues = new Map(metrics.map((m) => [m, new Map<string, number>()]));
  const put = (source: MetricSource, date: string | undefined, row: Json) => {
    if (!date) return;
    for (const m of metrics) {
      const def = METRICS[m];
      if (def.source !== source) continue;
      const v = num(row[def.key]);
      if (v !== undefined) values.get(m)!.set(date, v);
    }
  };
  const tasks: Array<Promise<void>> = [];
  if (sources.has("daily")) {
    tasks.push(s.dailySummaries(q, from, to).then((rows) => {
      for (const d of rows) {
        const r = dailySummaryRow(d, { full: true });
        if (r.has_wellness_data !== false || num(r.kcal_consumed) !== undefined) put("daily", str(r.date), r);
      }
    }));
  }
  if (sources.has("sleep")) {
    tasks.push(s.sleeps(q, from, to).then((rows) => {
      for (const x of rows) {
        const r = sleepRow(x);
        if (hasSleep(r)) put("sleep", str(r.date), r);
      }
    }));
  }
  if (sources.has("hrv")) tasks.push(s.hrvSummaries(q, from, to).then((rows) => rows.forEach((h) => put("hrv", str(h.calendarDate)?.slice(0, 10), hrvRow(h)))));
  if (sources.has("weight")) {
    tasks.push(s.weight(q, from, to, false).then((w) => {
      for (const d of w.days) put("weight", str(d.summaryDate)?.slice(0, 10), weightEntry(obj(d.latestWeight) ?? {}));
    }));
  }
  if (sources.has("vo2max")) tasks.push(s.vo2max(q, from, to).then((rows) => vo2maxRows(rows).forEach((r) => put("vo2max", str(r.date), r))));
  if (sources.has("activities")) {
    tasks.push(s.activitiesInRange(q, from, to, {}).then(({ rows, truncated }) => {
      if (truncated) q.notes.push("Activity metrics stop after 3000 activities.");
      const perDay = new Map<string, Json>();
      for (const a of rows) {
        const d = activityDate(a);
        if (!d || isChild(a)) continue;
        const r = (perDay.get(d) ?? { count: 0, minutes: 0, km: 0, kcal: 0, load: 0, tss: 0 }) as Record<string, number>;
        r.count += 1;
        r.minutes += (num(a.duration) ?? 0) / 60;
        r.km += (num(a.distance) ?? 0) / 1000;
        r.kcal += num(a.calories) ?? 0;
        r.load += num(a.activityTrainingLoad) ?? 0;
        r.tss += num(a.trainingStressScore) ?? 0;
        perDay.set(d, r);
      }
      for (const [d, r] of perDay) put("activities", d, r);
    }));
  }
  await Promise.all(tasks);
  return values;
}

export async function metricSeriesView(s: GarminService, q: GarminQuery, range: DateRange, metrics: string[], granularity: Granularity, agg: Agg | "auto"): Promise<ViewResult> {
  const values = await dailyValues(s, q, metrics, range.from, range.to);
  const defs = metrics.map((name) => ({ name, agg: (agg === "auto" ? (METRICS[name].additive ? "sum" : "mean") : agg) as Agg }));
  const rows = seriesRows(values, defs, range.from, range.to, granularity);
  const stats: Json = {};
  for (const m of metrics) stats[m] = metricStats(values.get(m)!, range.from, range.to, !!METRICS[m].additive);
  return clean({
    range,
    granularity,
    aggregation: Object.fromEntries(defs.map((d) => [d.name, d.agg])),
    columns: ["period", ...metrics],
    rows,
    stats,
    note: "null = no data in that period. Weeks are ISO weeks (Monday to Sunday); the first and last period may be partial.",
  });
}

export const DEFAULT_COMPARE_METRICS = [
  "sleep_h", "sleep_score", "hrv_ms", "resting_hr_bpm", "stress_avg", "bb_max", "steps", "intensity_min", "activity_count", "activity_min", "activity_km", "training_load",
];

export async function compareView(s: GarminService, q: GarminQuery, a: DateRange, b: DateRange, metrics: string[]): Promise<ViewResult> {
  const from = a.from < b.from ? a.from : b.from;
  const to = a.to > b.to ? a.to : b.to;
  // One fetch over the union when the periods are close; separate fetches for distant periods
  const gap = daysBetween(from, to) - a.days - b.days;
  const [va, vb] = gap <= 60
    ? await dailyValues(s, q, metrics, from, to).then((v) => [v, v])
    : await Promise.all([dailyValues(s, q, metrics, a.from, a.to), dailyValues(s, q, metrics, b.from, b.to)]);
  const sameLength = a.days === b.days;
  const out: Json = {};
  for (const m of metrics) {
    const additive = !!METRICS[m].additive;
    const sa = metricStats(va.get(m)!, a.from, a.to, additive);
    const sb = metricStats(vb.get(m)!, b.from, b.to, additive);
    const pick = (x: Json) => clean({ avg: x.avg, total: additive && sameLength ? x.total : undefined, days: x.days_with_data });
    out[m] = clean({ a: pick(sa), b: pick(sb), ...compareValues(pick(sa), pick(sb)) });
  }
  return clean({
    period_a: a,
    period_b: b,
    metrics: out,
    note: "delta = a - b. Additive metrics compare totals when both periods have the same length, otherwise daily averages.",
  });
}

/**
 * What period a is naturally compared with: the same days of the previous week/month/year for the
 * "this_*" presets (this week so far vs last week up to the same weekday), else the equally long
 * range right before a.
 */
export function defaultPreviousRange(a: DateRange, preset?: string): DateRange {
  const back =
    preset === "this_week" ? (d: string) => addDays(d, -7) : preset === "this_month" ? (d: string) => addMonths(d, -1) : preset === "this_year" ? (d: string) => addMonths(d, -12) : null;
  if (!back) return previousRange(a);
  const from = back(a.from);
  // addMonths clamps (31 Mar -> 28 Feb), so the shifted end never leaves the previous month/year
  const to = back(a.to);
  return { from, to, days: daysBetween(from, to) };
}
