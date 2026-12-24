/**
 * Turns Garmin Personal API payloads (field names as in Garmin's OpenAPI document) into compact,
 * unit-labelled rows for an LLM.
 *
 * Conventions:
 * - Every key carries its unit: _bpm _ms _s _min _h _km _m _kg _pct _kcal _ml _g _brpm _w _spm.
 * - Absent key = Garmin recorded nothing. Zero is only kept where zero is a real measurement
 *   (counts and durations on days the device recorded data). Garmin's "no data" sentinels
 *   (-1/-2 stress, 0 heart rate, 0 SpO2...) are dropped.
 * - "_local" times are the user's wall clock (YYYY-MM-DDTHH:MM); "_utc" times end in Z.
 */

import { gmtIso, localWall, minutesToClock, parseGmt, wallTime } from "./dates.js";

export type Json = Record<string, unknown>;

export function obj(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function g(value: unknown, ...path: string[]): unknown {
  let cur: unknown = value;
  for (const key of path) {
    const o = obj(cur);
    if (!o) return undefined;
    cur = o[key];
  }
  return cur ?? undefined;
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Non-negative number (Garmin uses -1/-2 for "not enough data"). */
export function nn(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

/** Strictly positive number: for measurements where 0 means "not measured" (HR, SpO2, HRV...). */
export function pos(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && n > 0 ? n : undefined;
}

export function rnd(value: number | undefined, digits = 1): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export const sToMin = (s: unknown, digits = 0) => rnd(num(s) !== undefined ? (s as number) / 60 : undefined, digits);
export const msToMin = (ms: unknown, digits = 0) => rnd(num(ms) !== undefined ? (ms as number) / 60_000 : undefined, digits);
export const sToH = (s: unknown) => rnd(num(s) !== undefined ? (s as number) / 3600 : undefined, 2);
export const mToKm = (m: unknown) => rnd(num(m) !== undefined ? (m as number) / 1000 : undefined, 2);

/** Garmin reports body masses in kg in its documentation but grams in practice: normalise to kg. */
export function massKg(value: unknown): number | undefined {
  const n = pos(value);
  if (n === undefined) return undefined;
  return rnd(n > 500 ? n / 1000 : n, 2);
}

/** Drops undefined, null, "", empty arrays and empty objects (absent = not recorded). */
export function clean<T extends Json>(row: T): T {
  const out: Json = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (obj(v) && Object.keys(v as Json).length === 0) continue;
    out[k] = v;
  }
  return out as T;
}

const NOISE_KEYS = /(profileimage|imageurl|image_url|userprofilepk|userprofileid|ownerid|uuid|^userid$|^id$|displayorder|translated)/i;

/** Generic squeeze for payloads without a dedicated transform. */
export function compact(value: unknown, maxList = 50, depth = 0): unknown {
  if (depth > 6) return "…";
  if (Array.isArray(value)) {
    const items = value.slice(0, maxList).map((v) => compact(v, maxList, depth + 1));
    if (value.length > maxList) items.push(`… ${value.length - maxList} more items omitted`);
    return items;
  }
  const o = obj(value);
  if (o) {
    const out: Json = {};
    for (const [k, v] of Object.entries(o)) {
      if (v === null || v === undefined || v === "" || NOISE_KEYS.test(k)) continue;
      const c = compact(v, maxList, depth + 1);
      if (Array.isArray(c) && c.length === 0) continue;
      if (obj(c) && Object.keys(c as Json).length === 0) continue;
      out[k] = c;
    }
    return out;
  }
  if (typeof value === "number" && !Number.isInteger(value)) return rnd(value, 2);
  return value;
}

/** Garmin enum labels like NONE / INVALID / UNKNOWN carry no information. */
function label(value: unknown): string | undefined {
  const s = str(value);
  if (!s || /^(none|invalid|unknown|not_available|undefined)$/i.test(s)) return undefined;
  return s;
}

export function pace(speedMps: unknown, family: string): Json {
  const v = pos(speedMps);
  if (v === undefined) return {};
  const fmt = (sec: number) => {
    const total = Math.round(sec);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  };
  if (family === "run" || family === "walk") return { pace_min_per_km: fmt(1000 / v) };
  if (family === "swim") return { pace_min_per_100m: fmt(100 / v) };
  return { speed_kmh: rnd(v * 3.6) };
}

export function formatDuration(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

// ------------------------------------------------------------------ sport families

export type SportFamily = "run" | "bike" | "swim" | "walk" | "hike" | "multisport" | "strength" | "cardio" | "other";

export function sportFamily(typeKey: unknown): SportFamily {
  const key = (str(typeKey) ?? "").toLowerCase();
  if (!key) return "other";
  if (/multi_sport|triathlon|duathlon|transition/.test(key)) return "multisport";
  if (key.includes("swim")) return "swim";
  if (/cycling|biking|bike|ride|gravel|velo/.test(key)) return "bike";
  if (/hik|mountaineering/.test(key)) return "hike";
  if (/walk/.test(key)) return "walk";
  if (/run|treadmill|track|ultra/.test(key)) return "run";
  if (/strength|hiit|fitness_equipment|pilates|yoga|crossfit/.test(key)) return "strength";
  if (/elliptical|stair|rowing|cardio|skiing|ski|skating|paddl|kayak/.test(key)) return "cardio";
  return "other";
}

// ------------------------------------------------------------------ daily summaries (v2)

function bbEvent(e: Json): Json {
  return clean({
    type: str(e.eventType)?.toLowerCase(),
    start_local: localWall(e.eventStartTimeLocal),
    duration_min: msToMin(e.durationInMillis ?? e.durationInMilliseconds),
    impact: num(e.bodyBatteryImpact),
    feedback: label(e.shortFeedback),
    activity: str(e.activityName),
    activity_id: num(e.activityId),
    device_id: num(e.deviceId),
  });
}

export function dailySummaryRow(d: Json, opts: { full?: boolean; today?: string } = {}): Json {
  const full = !!opts.full;
  // When the watch was not worn Garmin still sends a row (and BMR calories): counts would be fake zeros
  const wellness = d.includesWellnessData !== false;
  const count = (v: unknown) => (wellness ? nn(v) : undefined);
  const steps = obj(g(d, "movement", "steps")) ?? {};
  const floorsUp = obj(g(d, "movement", "floorsAscended")) ?? {};
  const floorsDown = obj(g(d, "movement", "floorsDescended")) ?? {};
  const pushes = obj(g(d, "movement", "pushes")) ?? {};
  const cal = obj(d.calories) ?? {};
  const hr = obj(d.heartRate) ?? {};
  const im = obj(d.intensityMinutes) ?? {};
  const st = obj(d.stress) ?? {};
  const bb = obj(d.bodyBattery) ?? {};
  const hy = obj(d.hydration) ?? {};
  const rs = obj(d.respiration) ?? {};
  const po = obj(d.pulseOx) ?? {};
  const wc = obj(d.wellnessChronology) ?? {};
  const date = str(d.calendarDate)?.slice(0, 10);
  const moderate = count(im.moderate);
  const vigorous = count(im.vigorous);
  const source = str(d.source)?.toLowerCase();

  return clean({
    date,
    has_wellness_data: wellness ? undefined : false,
    source: source && source !== "garmin" ? source : undefined,
    steps: count(steps.value),
    steps_goal: full ? pos(steps.goal) : undefined,
    distance_km: wellness ? mToKm(steps.distanceInMeters) : undefined,
    floors_up: count(floorsUp.value),
    floors_down: full ? count(floorsDown.value) : undefined,
    pushes: pos(pushes.value),
    kcal_total: nn(cal.burnedTotal),
    kcal_active: nn(cal.burnedActive),
    kcal_resting: full ? nn(cal.burnedResting) : undefined,
    kcal_consumed: pos(cal.consumedValue),
    kcal_consumed_goal: full ? pos(cal.consumedGoal) : undefined,
    resting_hr_bpm: pos(hr.restingValue),
    min_hr_bpm: full ? pos(hr.minValue) : undefined,
    max_hr_bpm: pos(hr.maxValue),
    abnormal_hr_alerts: pos(hr.alertCount),
    intensity_min: moderate !== undefined || vigorous !== undefined ? (moderate ?? 0) + 2 * (vigorous ?? 0) : undefined,
    intensity_moderate_min: full ? moderate : undefined,
    intensity_vigorous_min: full ? vigorous : undefined,
    intensity_goal_week_min: full ? pos(im.goal) : undefined,
    stress_avg: nn(st.avgLevel),
    stress_max: full ? nn(st.maxLevel) : undefined,
    stress_qualifier: label(st.qualifier),
    stress_high_min: full ? msToMin(st.highStressDurationInMillis) : undefined,
    stress_medium_min: full ? msToMin(st.mediumStressDurationInMillis) : undefined,
    stress_low_min: full ? msToMin(st.lowStressDurationInMillis) : undefined,
    rest_min: full ? msToMin(st.restDurationInMillis) : undefined,
    bb_max: pos(bb.maxValue),
    bb_min: pos(bb.minValue),
    bb_charged: nn(bb.chargedValue),
    bb_drained: nn(bb.drainedValue),
    bb_latest: full ? pos(bb.latestValue) : undefined,
    bb_before_sleep: pos(bb.endOfDayValue),
    bb_feedback: full ? label(g(bb, "endOfDayDynamicFeedbackEvent", "feedbackLongType") ?? g(bb, "dynamicFeedbackEvent", "feedbackLongType")) : undefined,
    bb_events: full ? arr(bb.activityEvents).map((e) => bbEvent(obj(e) ?? {})) : undefined,
    hydration_ml: rnd(pos(hy.consumedInFractionalMl), 0),
    hydration_goal_ml: full ? rnd(pos(hy.goalInFractionalMl ?? hy.goalInMl), 0) : undefined,
    resp_avg_brpm: pos(rs.avgValue),
    resp_min_brpm: full ? pos(rs.minValue) : undefined,
    resp_max_brpm: full ? pos(rs.maxValue) : undefined,
    spo2_avg_pct: pos(po.avgValue),
    spo2_min_pct: full ? pos(po.minValue) : undefined,
    altitude_avg_m: full ? rnd(num(po.avgAltitudeInMeters), 0) : undefined,
    jet_lag_trip: str(g(d, "jetLag", "tripName")),
    // Freshness of a day still in progress
    data_until_local: full || (date && date === opts.today) ? localWall(wc.endTimestampLocal) : undefined,
  });
}

// ------------------------------------------------------------------ sleep

export function sleepRow(s: Json, opts: { full?: boolean } = {}): Json {
  const full = !!opts.full;
  const scores = obj(s.sleepScores) ?? {};
  const overall = obj(scores.overall) ?? {};
  const need = obj(s.sleepNeed);
  const nextNeed = obj(s.nextSleepNeed);
  const alignment = obj(s.sleepAlignment);
  const needView = (n: Json | undefined) =>
    n
      ? clean({
          need_min: pos(n.actual),
          baseline_min: pos(n.baseline),
          feedback: label(n.feedback),
          recommended_bedtime:
            num(n.recommendedBedtimeStartMins) !== undefined
              ? `${minutesToClock(n.recommendedBedtimeStartMins)}-${minutesToClock(n.recommendedBedtimeEndMins)}`
              : undefined,
        })
      : undefined;

  const subscores: Json = {};
  if (full) {
    for (const [key, item] of Object.entries(scores)) {
      const it = obj(item);
      if (!it || key === "overall") continue;
      subscores[key] = clean({ value: num(it.value), rating: label(it.qualifierKey) });
    }
  }

  return clean({
    date: str(s.calendarDate)?.slice(0, 10),
    sleep_h: sToH(pos(s.sleepTimeSeconds)),
    score: pos(overall.value),
    quality: label(overall.qualifierKey),
    bedtime_local: localWall(s.sleepStartTimestampLocal),
    wake_local: localWall(s.sleepEndTimestampLocal),
    deep_min: sToMin(nn(s.deepSleepSeconds)),
    light_min: sToMin(nn(s.lightSleepSeconds)),
    rem_min: s.deviceRemCapable === false ? undefined : sToMin(nn(s.remSleepSeconds)),
    awake_min: sToMin(nn(s.awakeSleepSeconds)),
    unmeasurable_min: sToMin(pos(s.unmeasurableSleepSeconds)),
    awakenings: nn(s.awakeCount),
    avg_hr_bpm: rnd(pos(s.avgHeartRate)),
    avg_stress: rnd(nn(s.avgSleepStress)),
    resp_avg_brpm: rnd(pos(s.averageRespirationValue)),
    spo2_avg_pct: rnd(pos(s.averageSpO2Value)),
    spo2_min_pct: full ? pos(s.lowestSpO2Value) : undefined,
    nap_min: sToMin(pos(s.napTimeSeconds)),
    need_min: pos(need?.actual),
    feedback: label(s.sleepScoreFeedback),
    insight: full ? label(s.sleepScoreInsight) : undefined,
    personalized_insight: full ? label(s.sleepScorePersonalizedInsight) : undefined,
    breathing_disruption: full ? label(s.breathingDisruptionSeverity) : undefined,
    rem_capable_device: s.deviceRemCapable === false ? false : undefined,
    window_confirmation: full ? str(s.sleepWindowConfirmationType)?.toLowerCase() : undefined,
    subscores: full ? subscores : undefined,
    sleep_need: full ? needView(need) : undefined,
    next_sleep_need: full ? needView(nextNeed) : undefined,
    optimal_window: full && alignment
      ? clean({
          start: minutesToClock(alignment.optimalSleepWindowStartMins),
          end: minutesToClock(alignment.optimalSleepWindowEndMins),
          status: label(alignment.status),
        })
      : undefined,
    naps: full
      ? arr(s.dailyNapDTOS).map((n) => {
          const nap = obj(n) ?? {};
          const source = num(nap.napSource);
          return clean({
            start_utc: gmtIso(nap.napStartTimestampGMT),
            end_utc: gmtIso(nap.napEndTimestampGMT),
            duration_min: sToMin(nap.napTimeSec),
            source: source === 0 ? "auto" : source === 1 ? "device" : source === 2 ? "garmin_connect" : undefined,
            feedback: label(nap.napFeedback),
            device_id: num(nap.deviceId),
          });
        })
      : undefined,
    note: full ? str(s.userNote) : undefined,
    device_id: full ? num(need?.deviceId ?? alignment?.deviceId) : undefined,
  });
}

export function hasSleep(row: Json): boolean {
  return row.sleep_h !== undefined || row.score !== undefined;
}

// ------------------------------------------------------------------ HRV

export function hrvRow(h: Json): Json {
  const baseline = obj(h.baseline) ?? {};
  return clean({
    date: str(h.calendarDate)?.slice(0, 10),
    night_avg_ms: pos(h.lastNightAvg),
    night_5min_high_ms: pos(h.lastNight5MinHigh),
    week_avg_ms: pos(h.weeklyAvg),
    status: label(h.status),
    baseline_low_ms: pos(baseline.balancedLow),
    baseline_high_ms: pos(baseline.balancedUpper),
    feedback: label(h.feedbackPhrase),
  });
}

// ------------------------------------------------------------------ intraday series

/** Column index from Garmin's descriptor lists ({index,key} pairs under various names). */
export function descriptorIndex(descriptors: unknown, key: string, fallback: number): number {
  for (const d of arr(descriptors)) {
    const o = obj(d) ?? {};
    const k = str(o.key ?? o.bodyBatteryValueDescriptorKey ?? o.spo2ValueDescriptorKey ?? o.spo2ValueDescKey ?? o.monitoringEnvironmentDescriptorKey);
    const i = num(o.index ?? o.bodyBatteryValueDescriptorIndex ?? o.spo2ValueDescriptorIndex ?? o.spo2ValueDescIndex ?? o.monitoringEnvironmentDescriptorIndex);
    if (k && i !== undefined && k.toLowerCase() === key.toLowerCase()) return i;
  }
  return fallback;
}

export interface Sample {
  t: number; // epoch ms (UTC)
  v: number;
}

export function samples(rows: unknown, tIndex: number, vIndex: number, valid: (v: number) => boolean = (v) => v > 0): Sample[] {
  const out: Sample[] = [];
  for (const r of arr(rows)) {
    if (!Array.isArray(r)) continue;
    const t = parseGmt(r[tIndex]);
    const v = num(r[vIndex]);
    if (t !== undefined && v !== undefined && valid(v)) out.push({ t, v });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Buckets samples into fixed wall-clock intervals: [HH:MM, avg, min, max]. */
export function bucketSeries(points: Sample[], resolutionMin: number, tz: string, digits = 0): Array<[string, number, number, number]> {
  const size = Math.max(1, resolutionMin) * 60_000;
  const buckets = new Map<number, { sum: number; n: number; min: number; max: number }>();
  for (const p of points) {
    const key = Math.floor(p.t / size) * size;
    const b = buckets.get(key) ?? { sum: 0, n: 0, min: Infinity, max: -Infinity };
    b.sum += p.v;
    b.n++;
    b.min = Math.min(b.min, p.v);
    b.max = Math.max(b.max, p.v);
    buckets.set(key, b);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, b]) => [wallTime(t, tz), rnd(b.sum / b.n, digits)!, b.min, b.max]);
}

export function heartRateDay(dto: Json, tz: string, resolutionMin: number): Json {
  const ti = descriptorIndex(dto.heartRateValueDescriptors, "timestamp", 0);
  const vi = descriptorIndex(dto.heartRateValueDescriptors, "heartrate", 1);
  const pts = samples(dto.heartRateValues, ti, vi);
  const abnormal = samples(dto.abnormalHRValuesArray, 0, 1);
  return clean({
    date: str(g(dto, "calendarDate", "localDate")) ?? str(dto.calendarDate),
    resting_hr_bpm: pos(dto.restingHeartRate),
    min_hr_bpm: pos(dto.minHeartRate),
    max_hr_bpm: pos(dto.maxHeartRate),
    resting_hr_7d_avg_bpm: pos(dto.lastSevenDaysAvgRestingHeartRate),
    high_alert_threshold_bpm: pos(dto.abnormalHrThresholdValue),
    low_alert_threshold_bpm: pos(dto.lowAbnormalHrThresholdValue),
    samples: pts.length || undefined,
    first_sample_local: pts.length ? wallTime(pts[0].t, tz) : undefined,
    last_sample_local: pts.length ? wallTime(pts[pts.length - 1].t, tz) : undefined,
    abnormal_readings: abnormal.length ? abnormal.slice(0, 50).map((p) => [wallTime(p.t, tz), p.v]) : undefined,
    series:
      resolutionMin > 0 && pts.length
        ? { resolution_min: resolutionMin, columns: ["time_local", "avg_bpm", "min_bpm", "max_bpm"], rows: bucketSeries(pts, resolutionMin, tz) }
        : undefined,
  });
}

export function bodyBatteryDay(r: Json, tz: string, resolutionMin: number): Json {
  const ti = descriptorIndex(r.bodyBatteryValueDescriptorDTOList, "timestamp", 0);
  const vi = descriptorIndex(r.bodyBatteryValueDescriptorDTOList, "bodyBatteryLevel", 1);
  const pts = samples(r.bodyBatteryValuesArray, ti, vi);
  let hi: Sample | undefined;
  let lo: Sample | undefined;
  for (const p of pts) {
    if (!hi || p.v > hi.v) hi = p;
    if (!lo || p.v < lo.v) lo = p;
  }
  const events = arr(r.bodyBatteryActivityEvent).map((e) => {
    const ev = obj(e) ?? {};
    const start = parseGmt(ev.eventStartTimeGmt);
    const offset = num(ev.timezoneOffset);
    return clean({
      type: str(ev.eventType)?.toLowerCase(),
      start_local: start !== undefined ? (offset !== undefined ? new Date(start + offset).toISOString().slice(0, 16) : wallTime(start, tz)) : undefined,
      duration_min: msToMin(ev.durationInMilliseconds),
      impact: num(ev.bodyBatteryImpact),
      feedback: label(ev.shortFeedback),
    });
  });
  return clean({
    date: str(r.date)?.slice(0, 10),
    charged: nn(r.charged),
    drained: nn(r.drained),
    start_level: pts[0]?.v,
    end_level: pts.length ? pts[pts.length - 1].v : undefined,
    max: hi ? { level: hi.v, time_local: wallTime(hi.t, tz) } : undefined,
    min: lo ? { level: lo.v, time_local: wallTime(lo.t, tz) } : undefined,
    feedback: label(g(r, "endOfDayBodyBatteryDynamicFeedbackEvent", "feedbackLongType") ?? g(r, "bodyBatteryDynamicFeedbackEvent", "feedbackLongType")),
    events,
    series:
      resolutionMin > 0 && pts.length
        ? { resolution_min: resolutionMin, columns: ["time_local", "avg", "min", "max"], rows: bucketSeries(pts, resolutionMin, tz) }
        : undefined,
  });
}

export function spo2Day(d: Json, tz: string, includeHourly: boolean): Json {
  const ti = descriptorIndex(d.spO2HourlyAveragesDescriptorList, "timestamp", 0);
  const vi = descriptorIndex(d.spO2HourlyAveragesDescriptorList, "spo2Level", 1);
  const ei = descriptorIndex(d.spO2HourlyAveragesDescriptorList, "monitoringEnvironmentLevel", 2);
  const hourly: Array<[string, number, number | undefined]> = [];
  for (const row of arr(d.spO2HourlyAverages)) {
    if (!Array.isArray(row)) continue;
    const t = parseGmt(row[ti]);
    const v = pos(row[vi]);
    if (t !== undefined && v !== undefined) hourly.push([wallTime(t, tz), v, num(row[ei])]);
  }
  return clean({
    date: str(d.calendarDate)?.slice(0, 10),
    avg_pct: rnd(pos(d.averageSpO2)),
    lowest_pct: pos(d.lowestSpO2),
    latest_pct: pos(d.latestSpO2),
    latest_local: localWall(d.latestSpO2TimestampLocal),
    avg_7d_pct: rnd(pos(d.lastSevenDaysAvgSpO2)),
    sleep_avg_pct: rnd(pos(d.avgSleepSpO2)),
    sleep_local: localWall(d.sleepStartTimestampLocal) ? `${localWall(d.sleepStartTimestampLocal)}/${localWall(d.sleepEndTimestampLocal) ?? ""}` : undefined,
    readings: arr(d.spO2SingleValues).length || undefined,
    hourly: includeHourly && hourly.length ? { columns: ["time_local", "spo2_pct", "altitude_level"], rows: hourly } : undefined,
  });
}

// ------------------------------------------------------------------ body composition

export function weightEntry(w: Json): Json {
  const gmt = num(w.timestampGMT);
  return clean({
    time_utc: gmt !== undefined ? new Date(gmt).toISOString().slice(0, 16) + "Z" : undefined,
    weight_kg: massKg(w.weight),
    bmi: rnd(pos(w.bmi)),
    body_fat_pct: rnd(pos(w.bodyFat)),
    body_water_pct: rnd(pos(w.bodyWater)),
    muscle_kg: massKg(w.muscleMass),
    bone_kg: massKg(w.boneMass),
    visceral_fat: pos(w.visceralFat),
    metabolic_age: rnd(pos(w.metabolicAge), 0),
    physique_rating: pos(w.physiqueRating),
    change_kg: num(w.weightDelta) !== undefined ? rnd(Math.abs(w.weightDelta as number) > 50 ? (w.weightDelta as number) / 1000 : (w.weightDelta as number), 2) : undefined,
    source: str(w.sourceType)?.toLowerCase(),
  });
}

// ------------------------------------------------------------------ activities

export function activityRow(a: Json, full = false): Json {
  const typeKey = str(g(a, "activityType", "typeKey"));
  const family = sportFamily(typeKey);
  const zones = (prefix: string, n: number) => {
    const values = Array.from({ length: n }, (_, i) => num(a[`${prefix}${i + 1}`]));
    return values.every((v) => v === undefined) ? undefined : values.map((v) => sToMin(v ?? 0, 1));
  };
  const cadence =
    family === "run" || family === "walk" || family === "hike"
      ? { avg_cadence_spm: rnd(pos(a.averageRunningCadenceInStepsPerMinute), 0) }
      : family === "bike"
        ? { avg_cadence_rpm: rnd(pos(a.averageBikingCadenceInRevPerMinute), 0) }
        : family === "swim"
          ? { avg_stroke_rate_spm: rnd(pos(a.averageSwimCadenceInStrokesPerMinute), 0) }
          : {};
  return clean({
    id: num(a.activityId),
    start_local: localWall(a.startTimeLocal),
    start_utc: full ? gmtIso(a.startTimeGMT) : undefined,
    name: str(a.activityName),
    type: typeKey,
    sport: family,
    event: full ? label(g(a, "eventType", "typeKey")) : undefined,
    duration_min: sToMin(pos(a.duration), 1),
    moving_min: full ? sToMin(pos(a.movingDuration), 1) : undefined,
    elapsed_min: full ? sToMin(pos(a.elapsedDuration), 1) : undefined,
    distance_km: mToKm(pos(a.distance)),
    ...pace(a.averageSpeed, family),
    elev_gain_m: rnd(nn(a.elevationGain), 0),
    elev_loss_m: full ? rnd(nn(a.elevationLoss), 0) : undefined,
    avg_hr_bpm: rnd(pos(a.averageHR), 0),
    max_hr_bpm: rnd(pos(a.maxHR), 0),
    ...cadence,
    avg_power_w: rnd(pos(a.avgPower), 0),
    norm_power_w: rnd(pos(a.normPower), 0),
    max_20min_power_w: full ? rnd(pos(a.max20MinPower), 0) : undefined,
    tss: rnd(pos(a.trainingStressScore)),
    intensity_factor: full ? rnd(pos(a.intensityFactor), 2) : undefined,
    training_load: rnd(nn(a.activityTrainingLoad)),
    aerobic_te: rnd(nn(a.aerobicTrainingEffect)),
    anaerobic_te: rnd(nn(a.anaerobicTrainingEffect)),
    te_label: label(a.trainingEffectLabel),
    vo2max: full ? rnd(pos(a.vO2MaxValue)) : undefined,
    kcal: rnd(nn(a.calories), 0),
    hr_zone_min: zones("hrTimeInZone_", 5),
    power_zone_min: full ? zones("powerTimeInZone_", 7) : undefined,
    steps: full ? pos(a.steps) : undefined,
    avg_resp_brpm: full ? rnd(pos(a.avgRespirationRate)) : undefined,
    body_battery_delta: num(a.differenceBodyBattery),
    stress_avg: full ? rnd(nn(a.avgStress), 0) : undefined,
    laps: full ? pos(a.lapCount) : undefined,
    location: full ? str(a.locationName) : undefined,
    manufacturer: str(a.manufacturer) && str(a.manufacturer) !== "GARMIN" ? str(a.manufacturer) : undefined,
    pr: a.isPR === true || a.pr === true ? true : undefined,
    manual: a.isManualActivity === true || a.manualActivity === true ? true : undefined,
    favorite: full && (a.isFavorite === true || a.favorite === true) ? true : undefined,
    multisport_parent: a.isParent === true || a.parent === true ? true : undefined,
    parent_id: num(a.parentId),
  });
}

function sensorView(s: Json): Json {
  return clean({
    name: str(s.productName) ?? str(s.sku),
    manufacturer: str(s.manufacturer)?.toLowerCase(),
    type: str(s.antplusDeviceType ?? s.bleDeviceType ?? s.localDeviceType)?.toLowerCase(),
    connection: str(s.sourceType)?.toLowerCase(),
    firmware: str(s.softwareVersion) ?? num(s.softwareVersion),
    battery: str(s.batteryStatus)?.toLowerCase(),
    battery_pct: nn(s.batteryLevel),
    position: label(s.bodyLocation),
  });
}

export function activityDetail(d: Json): Json {
  const s = obj(d.summaryDTO) ?? {};
  const typeKey = str(g(d, "activityTypeDTO", "typeKey"));
  const family = sportFamily(typeKey);
  const meta = obj(d.metadataDTO) ?? {};
  const cadence =
    family === "bike"
      ? { avg_cadence_rpm: rnd(pos(s.averageBikeCadence), 0), max_cadence_rpm: rnd(pos(s.maxBikeCadence), 0) }
      : family === "swim"
        ? { avg_stroke_rate_spm: rnd(pos(s.averageSwimCadence), 0) }
        : { avg_cadence_spm: rnd(pos(s.averageRunCadence), 0), max_cadence_spm: rnd(pos(s.maxRunCadence), 0) };
  return clean({
    id: num(d.activityId),
    name: str(d.activityName),
    description: str(d.description),
    type: typeKey,
    sport: family,
    event: label(g(d, "eventTypeDTO", "typeKey")),
    location: str(d.locationName),
    time_zone: str(g(d, "timeZoneUnitDTO", "timeZone")),
    start_local: localWall(s.startTimeLocal),
    start_utc: gmtIso(s.startTimeGMT),
    duration_min: sToMin(pos(s.duration), 1),
    moving_min: sToMin(pos(s.movingDuration), 1),
    elapsed_min: sToMin(pos(s.elapsedDuration), 1),
    distance_km: mToKm(pos(s.distance)),
    ...pace(s.averageMovingSpeed ?? s.averageSpeed, family),
    max_speed_kmh: rnd(pos(s.maxSpeed) !== undefined ? (s.maxSpeed as number) * 3.6 : undefined),
    grade_adjusted_pace_min_per_km: family === "run" ? pace(s.avgGradeAdjustedSpeed, family).pace_min_per_km : undefined,
    elev_gain_m: rnd(nn(s.elevationGain), 0),
    elev_loss_m: rnd(nn(s.elevationLoss), 0),
    elev_min_m: rnd(num(s.minElevation), 0),
    elev_max_m: rnd(num(s.maxElevation), 0),
    avg_hr_bpm: rnd(pos(s.averageHR), 0),
    max_hr_bpm: rnd(pos(s.maxHR), 0),
    min_hr_bpm: rnd(pos(s.minHR), 0),
    recovery_hr_bpm: rnd(pos(s.recoveryHeartRate), 0),
    ...cadence,
    stride_m: rnd(pos(s.strideLength) !== undefined ? (s.strideLength as number) / 100 : undefined, 2),
    ground_contact_ms: rnd(pos(s.groundContactTime), 0),
    ground_contact_balance_left_pct: rnd(pos(s.groundContactBalanceLeft)),
    vertical_oscillation_cm: rnd(pos(s.verticalOscillation)),
    vertical_ratio_pct: rnd(pos(s.verticalRatio)),
    avg_power_w: rnd(pos(s.averagePower), 0),
    max_power_w: rnd(pos(s.maxPower), 0),
    norm_power_w: rnd(pos(s.normalizedPower), 0),
    max_20min_power_w: rnd(pos(s.maxPowerTwentyMinutes), 0),
    ftp_w: pos(s.functionalThresholdPower),
    lr_balance_left_pct: rnd(pos(s.leftBalance)),
    tss: rnd(pos(s.trainingStressScore)),
    intensity_factor: rnd(pos(s.intensityFactor), 2),
    total_work_kj: rnd(pos(s.totalWork) !== undefined ? (s.totalWork as number) / 1000 : undefined, 0),
    training_load: rnd(nn(s.activityTrainingLoad)),
    aerobic_te: rnd(nn(s.trainingEffect)),
    anaerobic_te: rnd(nn(s.anaerobicTrainingEffect)),
    te_label: label(s.trainingEffectLabel),
    te_message: label(s.aerobicTrainingEffectMessage),
    anaerobic_te_message: label(s.anaerobicTrainingEffectMessage),
    lactate_threshold_hr_bpm: pos(s.lactateThresholdHeartRate),
    rpe: pos(s.directWorkoutRpe),
    feel: num(s.directWorkoutFeel),
    workout_compliance_pct: pos(s.directWorkoutComplianceScore),
    intensity_moderate_min: nn(s.moderateIntensityMinutes),
    intensity_vigorous_min: nn(s.vigorousIntensityMinutes),
    kcal: rnd(nn(s.calories), 0),
    kcal_resting: rnd(pos(s.bmrCalories), 0),
    water_estimated_ml: rnd(pos(s.waterEstimated), 0),
    steps: pos(s.steps),
    avg_resp_brpm: rnd(pos(s.avgRespirationRate)),
    stress_start: nn(s.startStress),
    stress_end: nn(s.endStress),
    body_battery_delta: num(s.differenceBodyBattery),
    stamina_start_pct: nn(s.beginPotentialStamina),
    stamina_end_pct: nn(s.endPotentialStamina),
    temp_avg_c: rnd(num(s.averageTemperature)),
    pool_length_m: family === "swim" ? rnd(pos(s.poolLength), 0) : undefined,
    active_lengths: pos(s.numberOfActiveLengths),
    spo2_avg_pct: rnd(pos(s.avgSpo2)),
    start_position: num(s.startLatitude) !== undefined ? [rnd(s.startLatitude as number, 5), rnd(s.startLongitude as number, 5)] : undefined,
    split_summaries: arr(d.splitSummaries).map((sp) => {
      const o = obj(sp) ?? {};
      return clean({
        type: str(o.splitType)?.toLowerCase(),
        count: pos(o.noOfSplits),
        duration_min: sToMin(pos(o.duration), 1),
        distance_km: mToKm(pos(o.distance)),
        avg_hr_bpm: rnd(pos(o.averageHR), 0),
        ...pace(o.averageSpeed, family),
      });
    }),
    multisport_parent: d.isMultiSportParent === true ? true : undefined,
    parent_id: num(d.parentId),
    child_ids: arr(meta.childIds).length ? arr(meta.childIds) : undefined,
    pr: meta.personalRecord === true ? true : undefined,
    manual: meta.manualActivity === true ? true : undefined,
    edited: meta.isOriginal === false ? true : undefined,
    elevation_corrected: meta.elevationCorrected === true ? true : undefined,
    file_format: str(g(meta, "fileFormat", "formatKey")),
    recorded_by: str(meta.manufacturer)?.toLowerCase(),
    sensors: arr(meta.sensors).map((x) => sensorView(obj(x) ?? {})),
  });
}

/** Decodes Garmin's workout-step encoding (HR = bpm + 100, power = W + 1000, else % of max/FTP). */
function stepTarget(type: string | undefined, low: number | undefined, high: number | undefined, value: number | undefined): Json | undefined {
  if (!type || type.toUpperCase() === "OPEN" || type.toUpperCase() === "NO_TARGET") return undefined;
  const t = type.toLowerCase();
  if ((low === undefined || low === 0) && (high === undefined || high === 0)) {
    return value ? { type: t, zone: value } : { type: t };
  }
  const decode = (v: number | undefined) => {
    if (v === undefined) return undefined;
    if (t.includes("heart")) return v > 100 ? `${v - 100} bpm` : `${v}% max HR`;
    if (t.includes("power")) return v > 1000 ? `${v - 1000} W` : `${v}% FTP`;
    if (t.includes("speed") || t.includes("pace")) {
      if (v <= 0) return undefined;
      const total = Math.round(1000 / v);
      return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}/km`;
    }
    return String(v);
  };
  return clean({ type: t, low: decode(low), high: decode(high) });
}

export function plannedWorkouts(workouts: unknown): Json[] {
  return arr(workouts).map((w) => {
    const o = obj(w) ?? {};
    return clean({
      name: str(o.workoutName),
      sport: str(o.sport)?.toLowerCase(),
      summary: str(o.workoutPhrase),
      steps: arr(o.steps)
        .slice(0, 60)
        .map((st) => {
          const s = obj(st) ?? {};
          const durType = str(s.durationType)?.toUpperCase();
          const dur = num(s.durationValue);
          const isRepeat = durType?.startsWith("REPEAT");
          return clean({
            step: num(s.stepIndex),
            name: str(s.name),
            intensity: str(s.intensity)?.toLowerCase(),
            ...(isRepeat
              ? { repeat_from_step: dur, repeat_times: num(s.targetValue) }
              : {
                  duration:
                    durType === "TIME" && dur !== undefined
                      ? formatDuration(dur)
                      : durType === "DISTANCE" && dur !== undefined
                        ? `${rnd(dur / 1000, 2)} km`
                        : durType === "REPS" && dur !== undefined
                          ? `${dur} reps`
                          : durType?.toLowerCase(),
                  target: stepTarget(str(s.targetType), num(s.targetValueLow), num(s.targetValueHigh), num(s.targetValue)),
                }),
            exercise: str(s.exerciseName)?.toLowerCase(),
            weight: num(s.exerciseWeightValue) !== undefined ? `${s.exerciseWeightValue} ${str(s.weightDisplayUnit)?.toLowerCase() ?? ""}`.trim() : undefined,
            notes: str(s.notes),
          });
        }),
    });
  });
}

// ------------------------------------------------------------------ profile / fitness

export function hrZones(zones: unknown): Json[] {
  return arr(zones).map((z) => {
    const o = obj(z) ?? {};
    const floors = [1, 2, 3, 4, 5].map((i) => num(o[`zone${i}Floor`]));
    return clean({
      sport: str(o.sport)?.toLowerCase() ?? "default",
      method: str(o.trainingMethod)?.toLowerCase(),
      zone_floors_bpm: floors.some((f) => f !== undefined) ? floors : undefined,
      max_hr_bpm: pos(o.maxHeartRateUsed),
      resting_hr_bpm: pos(o.restingHeartRateUsed),
      lactate_threshold_hr_bpm: pos(o.lactateThresholdHeartRateUsed),
      resting_hr_auto_update: o.restingHrAutoUpdateUsed === true ? true : undefined,
    });
  });
}

export function profileView(settings: Json | null): Json {
  const s = settings ?? {};
  const fmt = (v: unknown) => str(g(v, "formatKey"));
  return clean({
    display_name: str(s.displayName),
    locale: str(s.preferredLocale),
    time_zone: str(s.timeZone),
    measurement_system: str(s.measurementSystem)?.toLowerCase(),
    first_day_of_week: str(g(s, "firstDayOfWeek", "dayName"))?.toLowerCase(),
    time_format: fmt(s.timeFormat),
    date_format: fmt(s.dateFormat),
    hydration_unit: str(s.hydrationMeasurementUnit)?.toLowerCase(),
    glucose_unit: str(s.glucoseMeasurementUnit)?.toLowerCase(),
    wheelchair_mode: s.wheelchairModeEnabled === true ? true : undefined,
    training_days: arr(s.availableTrainingDays).map((d) => String(d).toLowerCase()),
    long_training_days: arr(s.preferredLongTrainingDays).map((d) => String(d).toLowerCase()),
  });
}

export function vo2maxRows(payload: unknown): Json[] {
  const rows = new Map<string, Json>();
  for (const item of arr(payload)) {
    const o = obj(item) ?? {};
    for (const [key, sport] of [["generic", "run_or_walk"], ["cycling", "cycling"], ["rowing", "rowing"]] as const) {
      const v = obj(o[key]);
      const date = str(v?.calendarDate)?.slice(0, 10);
      const value = pos(v?.vo2MaxPreciseValue) ?? pos(v?.vo2MaxValue);
      if (!date || value === undefined) continue;
      const row = rows.get(date) ?? { date };
      row[`vo2max_${sport}`] = rnd(value);
      rows.set(date, row);
    }
  }
  return [...rows.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

export function fitnessAgeView(payload: unknown): Json | null {
  const item = obj(arr(payload)[0]) ?? obj(payload);
  if (!item) return null;
  const components: Json = {};
  for (const [name, c] of Object.entries(obj(item.components) ?? {})) {
    const o = obj(c) ?? {};
    components[name] = clean({
      value: rnd(num(o.value)),
      target: rnd(num(o.targetValue)),
      improvement: rnd(num(o.improvementValue)),
      potential_age: rnd(num(o.potentialAge)),
      priority: num(o.priority),
      stale: o.stale === true ? true : undefined,
      last_measured: str(o.lastMeasurementDate)?.slice(0, 10),
    });
  }
  return clean({
    age: pos(item.chronologicalAge),
    fitness_age: rnd(pos(item.fitnessAge)),
    achievable_fitness_age: rnd(pos(item.achievableFitnessAge)),
    previous_fitness_age: rnd(pos(item.previousFitnessAge)),
    components,
    last_updated: str(item.lastUpdated),
    unavailable_reason: label(item.invalidReason),
  });
}

export function wellnessActivityView(w: Json): Json {
  const start = parseGmt(g(w, "startTimestampGMT", "date"));
  const end = parseGmt(g(w, "endTimestampGMT", "date"));
  const summaries: Json = {};
  for (const s of arr(w.summaryTypeDataList)) {
    const o = obj(s) ?? {};
    const type = str(o.summaryType)?.toLowerCase();
    if (!type) continue;
    summaries[type] = clean({ avg: rnd(num(o.avgValue)), min: rnd(num(o.minValue)), max: rnd(num(o.maxValue)) });
  }
  const device = obj(w.deviceMetaData);
  return clean({
    date: str(g(w, "calendarDate", "localDate")) ?? str(g(w, "calendarDate", "date"))?.slice(0, 10),
    name: str(w.activityName),
    type: label(w.wellnessActivityType)?.toLowerCase(),
    start_local: localWall(g(w, "startTimestampLocal", "date")),
    start_utc: gmtIso(start),
    duration_min: start !== undefined && end !== undefined ? rnd((end - start) / 60_000, 1) : undefined,
    metrics: summaries,
    time_in_zone: arr(w.timeInZoneList).map((z) => {
      const o = obj(z) ?? {};
      return clean({ zone: num(o.zoneNumber), minutes: msToMin(o.millisInZone, 1), from: num(o.zoneLowBoundary) });
    }),
    notes: str(w.notes),
    device: device
      ? clean({ id: num(device.deviceId), name: str(device.deviceName), firmware: str(device.deviceVersion), type_id: num(device.deviceTypeId) })
      : undefined,
  });
}

// ------------------------------------------------------------------ nutrition

function nutrients(n: unknown, full: boolean): Json | undefined {
  const o = obj(n);
  if (!o) return undefined;
  return clean({
    kcal: rnd(nn(o.calories), 0),
    carbs_g: rnd(nn(o.carbs)),
    protein_g: rnd(nn(o.protein)),
    fat_g: rnd(nn(o.fat)),
    fiber_g: full ? rnd(nn(o.fiber)) : undefined,
    sugar_g: full ? rnd(nn(o.sugar)) : undefined,
    saturated_fat_g: full ? rnd(nn(o.saturatedFat)) : undefined,
    sodium_mg: full ? rnd(nn(o.sodium), 0) : undefined,
    pct_of_goal: rnd(nn(o.caloriesPercentage), 0),
  });
}

export function nutritionView(food: Json | null, opts: { meals: boolean; foods: boolean; full: boolean }): Json {
  if (!food) return {};
  const goals = obj(food.dailyNutritionGoals) ?? {};
  return clean({
    totals: nutrients(food.dailyNutritionContent, opts.full),
    goals: clean({
      kcal: rnd(pos(goals.calories), 0),
      carbs_g: rnd(pos(goals.carbs)),
      protein_g: rnd(pos(goals.protein)),
      fat_g: rnd(pos(goals.fat)),
      kcal_adjusted: rnd(pos(goals.adjustedCalories), 0),
    }),
    meals: opts.meals
      ? arr(food.mealDetails).map((m) => {
          const o = obj(m) ?? {};
          const meal = obj(o.meal) ?? {};
          return clean({
            meal: str(meal.mealName) ?? str(meal.defaultMealName),
            ...nutrients(o.mealNutritionContent, opts.full),
            foods: opts.foods
              ? arr(o.loggedFoods).map((f) => {
                  const lf = obj(f) ?? {};
                  return clean({
                    name: str(g(lf, "foodMetaData", "foodName")),
                    brand: str(g(lf, "foodMetaData", "brandName")),
                    servings: rnd(num(lf.servingQty), 2),
                    unit: str(g(lf, "nutritionContent", "servingUnit")),
                    kcal: rnd(nn(g(lf, "nutritionContent", "calories")), 0),
                    logged_with: str(lf.logCategory)?.toLowerCase(),
                  });
                })
              : undefined,
          });
        })
      : undefined,
  });
}
