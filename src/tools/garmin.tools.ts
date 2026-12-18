import { z, type ZodRawShape } from "zod";
import { GARMIN_KEY_SETTINGS_URL } from "../services/garmin/client.js";
import { PERIOD_PRESETS, addDays, daysBetween, isoInZone, parseDay, resolveRange, startOfWeek, type DateRange, type RangeInput } from "../services/garmin/dates.js";
import { RECORD_FIELDS, type RecordField } from "../services/garmin/fit.js";
import type { ActivityFilters, GarminQuery, GarminService } from "../services/garmin/garmin.service.js";
import { clean, compact, type Json, type SportFamily } from "../services/garmin/transform.js";
import * as views from "../services/garmin/views.js";
import { defineTool, type ToolDefinition, type ToolSpec } from "./define.js";

/**
 * garmin_* tools: Edoardo's Garmin Connect data through Garmin's official Personal API (read-only:
 * the API has no write endpoints). Exposed over MCP and the REST API, not yet to the Telegram brain.
 */

export interface GarminToolServices {
  garminService: GarminService;
}

const CONVENTIONS = "Units are in key suffixes; an absent key means Garmin recorded nothing (0 is a real zero).";

const DATE = z
  .string()
  .optional()
  .describe('Calendar date: YYYY-MM-DD, "today", "yesterday" or relative (-3d, -2w, "10 days ago"). Sleep/HRV are filed under the morning you woke up.');
const START = z.string().optional().describe("Range start, inclusive: YYYY-MM-DD or relative (-7d, -4w, -3m, -1y)");
const END = z.string().optional().describe("Range end, inclusive (default today)");
const PERIOD = z.enum(PERIOD_PRESETS).optional().describe("Preset range (weeks start on Monday); overrides start/end");
const REFRESH = z.boolean().optional().describe("Bypass Toro's short-lived cache, e.g. right after syncing a device");
const ACTIVITY_ID = z.number().int().positive().describe("Garmin activity id (from garmin_list_activities)");
const RANGE = { start: START, end: END, period: PERIOD };

type RangeArgs = RangeInput & { date?: string };

function hasRange(args: RangeArgs): boolean {
  return !!(args.start || args.end || args.period);
}

function range(args: RangeArgs, q: GarminQuery, defaultDays: number, maxDays: number): DateRange {
  const r = resolveRange(args, q.today, q.tz, { defaultDays, maxDays });
  if (r.clamped) q.notes.push("The end date was in the future and was moved to today.");
  return { from: r.from, to: r.to, days: r.days };
}

function day(value: string | undefined, q: GarminQuery): string {
  const d = parseDay(value, q.today, q.tz);
  if (d > q.today) throw new Error(`${d} is in the future: Garmin has no data yet.`);
  return d;
}

/** Runs a view and wraps it with freshness/time-zone metadata. */
async function respond(garmin: GarminService, refresh: boolean | undefined, build: (q: GarminQuery) => Promise<views.ViewResult>): Promise<Json> {
  const q = await garmin.query(refresh ?? false);
  const { range: r, date, ...data } = await build(q);
  const includesToday = date === q.today || r?.to === q.today;
  return {
    meta: clean({
      tz: q.tz,
      date,
      range: r,
      includes_today: includesToday ? true : undefined,
      data_as_of: isoInZone(q.stats.oldestDataAt ?? Date.now(), q.tz),
      from_cache: q.stats.cacheHits > 0 ? true : undefined,
      notes: q.notes.length ? [...new Set(q.notes)] : undefined,
    }),
    ...(Object.keys(data).length ? data : { no_data: "Garmin recorded nothing for this request." }),
  };
}

/** Every Personal API GET path (Garmin's OpenAPI document), for the raw escape hatch. */
const API_PATHS = [
  "/activity-service/activity/activityTypes/simple",
  "/activity-service/activity/{id}",
  "/activity-service/activity/{id}/workouts",
  "/activitylist-service/activities/search/activities",
  "/biometric-service/heartRateZones/v2",
  "/fitnessage-service/fitnessage/v2/{date}",
  "/goal-service/goal/user/effective/weightgoal/{date}/{date}",
  "/hrv-service/hrv/{date}",
  "/hrv-service/hrv/daily/{date}/{date}",
  "/metrics-service/metrics/maxmet/daily/{date}/{date}",
  "/nutrition-service/food/logs/{date}",
  "/periodichealth-service/menstrualcycle/dayview/{date}",
  "/periodichealth-service/menstrualcycle/summary/{date}",
  "/sleep-service/sleep/dailySleep",
  "/sleep-service/sleep/dailySleepSummariesByDate",
  "/userprofile-service/userprofile/settings",
  "/usersummary-service/stats/hydration/daily/{date}/{date}",
  "/usersummary-service/stats/steps/daily/{date}/{date}",
  "/usersummary-service/stats/stress/daily/{date}/{date}",
  "/usersummary-service/usersummary/daily",
  "/usersummary-service/v2/dailysummaries",
  "/weight-service/weight/all/{date}/{date}",
  "/weight-service/weight/range/{date}/{date}",
  "/wellness-service/wellness/bodyBattery/reports/daily",
  "/wellness-service/wellness/dailyHeartRate",
  "/wellness-service/wellness/daily/spo2acclimation/{date}",
  "/wellnessactivity-service/activity/summary/range/{date}/{date}",
];
const API_PATH_RES = API_PATHS.map(
  (p) => new RegExp(`^${p.replace(/\{id\}/g, "\\d+").replace(/\{date\}/g, "\\d{4}-\\d{2}-\\d{2}").replace(/\//g, "\\/")}$`)
);

const NOT_AVAILABLE = [
  "device list and battery status (devices are inferred from recorded data: garmin_list_devices)",
  "training status, training readiness, recovery time, race predictions, Garmin's acute/chronic load (garmin_get_training_summary computes a load balance)",
  "per-minute stress, respiration and steps (daily values only; heart rate, Body Battery and SpO2 have intraday data)",
  "scheduled/planned workouts, courses and the training calendar (only the workout attached to a completed activity)",
  "writing data: the Personal API is read-only (no uploads, edits, workouts or logging)",
  "blood pressure, skin temperature and hydration/weight logging",
];

export function buildGarminTools({ garminService: garmin }: GarminToolServices): ToolDefinition[] {
  const tool = <S extends ZodRawShape>(spec: Omit<ToolSpec<S>, "category" | "hideFromBrain" | "compactOutput">) =>
    defineTool({ ...spec, category: "garmin", hideFromBrain: true, compactOutput: true });

  return [
    // ------------------------------------------------------------------ account & devices
    tool({
      name: "garmin_status",
      kind: "read",
      description:
        "Garmin integration status: connection and token state, API key expiry when known, cache, rate limiting, what the Personal API can and cannot provide, and the response conventions. check=true makes a live request.",
      shape: { check: z.boolean().optional().describe("Verify the key and connection with a live request") },
      execute: async (args) => {
        let connection: Json | undefined;
        if (args.check) {
          try {
            const token = await garmin.client.ensureToken();
            const q = await garmin.query(true);
            connection = clean({ ok: true, token_expires_at: token.expiresAt, api_key_expires_at: token.keyExpiresAt ?? undefined, time_zone: q.tz, today: q.today });
          } catch (err) {
            connection = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        }
        return clean({
          configured: true,
          connection,
          client: garmin.client.status(),
          api_key_settings: GARMIN_KEY_SETTINGS_URL,
          conventions: [
            CONVENTIONS,
            "Times ending in _local are the user's wall clock; _utc end in Z; meta.tz is the time zone used for 'today' and intraday series.",
            "meta.data_as_of is when the oldest part of the answer was fetched from Garmin; recent days are cached ~3 min, older days up to 6 h.",
            "Daily metrics come from Garmin's merged daily summary: with several devices (e.g. Forerunner 255 + CIRQA band) Garmin de-duplicates them, so totals are not double counted.",
          ],
          not_available_from_garmin_personal_api: NOT_AVAILABLE,
        });
      },
    }),

    tool({
      name: "garmin_get_profile",
      kind: "read",
      description: "Garmin user profile and preferences (units, time zone, locale, training days) plus heart-rate zones per sport.",
      shape: { refresh: REFRESH },
      execute: (args) => respond(garmin, args.refresh, (q) => views.profileViewFull(garmin, q)),
    }),

    tool({
      name: "garmin_list_devices",
      kind: "read",
      description:
        "Garmin devices on the account (e.g. Forerunner 255, CIRQA Smart Band) inferred from recent data, with what each recorded, last-seen date, firmware and the preferred tracker; external sensors from activity files; last sync time. Garmin's API has no device list.",
      shape: {
        days: z.number().int().min(1).max(90).optional().describe("How many recent days to scan (default 30)"),
        inspect_activities: z.number().int().min(0).max(5).optional().describe("Recent activity files to open for device names/firmware (default 2)"),
        refresh: REFRESH,
      },
      execute: (args) => respond(garmin, args.refresh, (q) => garmin.devices(q, args.days ?? 30, args.inspect_activities ?? 2)),
    }),

    tool({
      name: "garmin_list_activity_types",
      kind: "read",
      description: "Garmin activity type keys (parent types with their subtypes), for the activity_type / activity_subtype filters.",
      shape: { parent: z.string().optional().describe("Only this parent type, e.g. running") },
      execute: (args) => respond(garmin, false, (q) => views.activityTypesView(garmin, q, args.parent)),
    }),

    // ------------------------------------------------------------------ daily health & wellness
    tool({
      name: "garmin_get_day",
      kind: "read",
      description: `Everything about one day: full daily summary (steps, calories, heart rate, stress, Body Battery with its events, intensity minutes, hydration, respiration, SpO2), last night's sleep with scores, overnight HRV, activities, last sync. Best first call for "how was my day/night". ${CONVENTIONS}`,
      shape: {
        date: DATE,
        include: z.array(z.enum(["nutrition", "heart_rate", "spo2"])).optional().describe("Extra sections: food log totals, 30-min heart-rate series, SpO2"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) =>
          views.dayView(garmin, q, day(args.date, q), {
            nutrition: args.include?.includes("nutrition"),
            heartRate: args.include?.includes("heart_rate"),
            spo2: args.include?.includes("spo2"),
          })
        ),
    }),

    tool({
      name: "garmin_get_daily_summary",
      kind: "read",
      description: `Daily wellness rows over a range (default last 7 days, max 366): steps, distance, floors, calories (total/active/consumed), resting/max heart rate, intensity minutes, stress level and qualifier, Body Battery (max/min/charged/drained/before sleep), hydration, respiration, SpO2, plus range averages and totals. detail=full adds goals, stress durations, Body Battery events. ${CONVENTIONS}`,
      shape: { ...RANGE, detail: z.enum(["compact", "full"]).optional(), refresh: REFRESH },
      execute: (args) => respond(garmin, args.refresh, (q) => views.dailySummaryView(garmin, q, range(args, q, 7, 366), args.detail === "full")),
    }),

    tool({
      name: "garmin_get_recovery",
      kind: "read",
      description: `Recovery/readiness picture per day (default last 7 days, max 92): sleep duration, score and stages, overnight HRV with weekly average and status, resting HR, stress, Body Battery, steps and training load, with averages, HRV baseline and acute/chronic training-load balance. ${CONVENTIONS}`,
      shape: { ...RANGE, include_training: z.boolean().optional().describe("Add per-day training load and load balance (default true)"), refresh: REFRESH },
      execute: (args) => respond(garmin, args.refresh, (q) => views.recoveryView(garmin, q, range(args, q, 7, 92), args.include_training !== false)),
    }),

    tool({
      name: "garmin_get_sleep",
      kind: "read",
      description: `Sleep from Garmin. With date (or nothing = last night): duration, score and sub-scores, stages (deep/light/REM/awake), bed/wake times, awakenings, heart rate, stress, respiration, SpO2, sleep need and recommended bedtime, naps, insights. With a range (max 366): one row per night plus averages. ${CONVENTIONS}`,
      shape: { date: DATE, ...RANGE, detail: z.enum(["compact", "full"]).optional().describe("For ranges: full adds sub-scores, naps and sleep need"), refresh: REFRESH },
      execute: (args) =>
        respond(garmin, args.refresh, (q) =>
          hasRange(args) ? views.sleepView(garmin, q, null, range(args, q, 7, 366), args.detail === "full") : views.sleepView(garmin, q, day(args.date, q), range({}, q, 1, 1), true)
        ),
    }),

    tool({
      name: "garmin_get_hrv",
      kind: "read",
      description: `Heart-rate variability. With date (or nothing = last night): overnight average, 5-min high, 7-day average, status vs baseline, feedback and optionally every reading. With a range (max 1095): nightly values and averages. ${CONVENTIONS}`,
      shape: { date: DATE, ...RANGE, include_readings: z.boolean().optional().describe("Single night: list each ~5-minute reading"), refresh: REFRESH },
      execute: (args) =>
        respond(garmin, args.refresh, (q) =>
          hasRange(args) ? views.hrvView(garmin, q, null, range(args, q, 28, 1095), false) : views.hrvView(garmin, q, day(args.date, q), range({}, q, 1, 1), !!args.include_readings)
        ),
    }),

    tool({
      name: "garmin_get_heart_rate",
      kind: "read",
      description: `Heart rate. With date (or nothing = today): resting/min/max, 7-day resting average, abnormal-HR alerts and an intraday series bucketed by resolution_min (avg/min/max bpm). With a range (max 366): daily resting/min/max. ${CONVENTIONS}`,
      shape: {
        date: DATE,
        ...RANGE,
        resolution_min: z.number().int().min(0).max(240).optional().describe("Intraday bucket size in minutes (default 15; 0 = no series)"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) =>
          hasRange(args)
            ? views.heartRateView(garmin, q, null, range(args, q, 7, 366), 0)
            : views.heartRateView(garmin, q, day(args.date, q), range({}, q, 1, 1), args.resolution_min ?? 15)
        ),
    }),

    tool({
      name: "garmin_get_body_battery",
      kind: "read",
      description: `Body Battery per day (default today, max 92 days): charged/drained, start/end level, daily high/low with times, what charged or drained it (sleep, activities, stress, naps) and Garmin's feedback, optionally an intraday series. ${CONVENTIONS}`,
      shape: {
        ...RANGE,
        resolution_min: z.number().int().min(0).max(240).optional().describe("Intraday bucket size in minutes (default 30 for one day, 0 for longer ranges)"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) => {
          const r = range(args, q, 1, 92);
          return views.bodyBatteryView(garmin, q, r, args.resolution_min ?? (r.days === 1 ? 30 : 0));
        }),
    }),

    tool({
      name: "garmin_get_spo2",
      kind: "read",
      description: `Blood oxygen (Pulse Ox). With date (or nothing = today): average, lowest, latest, 7-day and sleep averages, hourly averages with altitude acclimation. With a range (max 366): daily and overnight averages/lows. ${CONVENTIONS}`,
      shape: { date: DATE, ...RANGE, hourly: z.boolean().optional().describe("Single day: include hourly averages (default true)"), refresh: REFRESH },
      execute: (args) =>
        respond(garmin, args.refresh, (q) =>
          hasRange(args) ? views.spo2View(garmin, q, null, range(args, q, 7, 366), false) : views.spo2View(garmin, q, day(args.date, q), range({}, q, 1, 1), args.hourly !== false)
        ),
    }),

    tool({
      name: "garmin_get_body_composition",
      kind: "read",
      description: `Weight and body composition (default last 90 days, max 3650): per-day weigh-ins (kg, BMI, body fat %, body water %, muscle and bone mass, visceral fat, metabolic age, source), range average, change, and weight goals. ${CONVENTIONS}`,
      shape: {
        ...RANGE,
        include_all_weigh_ins: z.boolean().optional().describe("List every weigh-in, not only each day's latest"),
        include_goals: z.boolean().optional().describe("Include weight goals (default true)"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) => views.bodyCompositionView(garmin, q, range(args, q, 90, 3650), !!args.include_all_weigh_ins, args.include_goals !== false)),
    }),

    tool({
      name: "garmin_get_nutrition",
      kind: "read",
      description: `Garmin Connect nutrition for a day (default today): calories and macros consumed vs goals, per meal, optionally each logged food, plus hydration intake/goal and calories burned. ${CONVENTIONS}`,
      shape: {
        date: DATE,
        meals: z.boolean().optional().describe("Per-meal totals (default true)"),
        foods: z.boolean().optional().describe("List logged foods within meals (default false)"),
        detail: z.enum(["compact", "full"]).optional().describe("full adds fiber, sugar, saturated fat, sodium"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) =>
          views.nutritionDayView(garmin, q, day(args.date, q), { meals: args.meals !== false || !!args.foods, foods: !!args.foods, full: args.detail === "full" })
        ),
    }),

    tool({
      name: "garmin_get_fitness_metrics",
      kind: "read",
      description: `Fitness level: VO2 max (running/walking, cycling) over a range (default last 180 days, max 3650) with trend, and Fitness Age with the components to improve it. ${CONVENTIONS}`,
      shape: {
        ...RANGE,
        sport: z.array(z.string()).optional().describe("VO2 max sport filter (FIT sport names, e.g. RUNNING, CYCLING)"),
        refresh: REFRESH,
      },
      execute: (args) => respond(garmin, args.refresh, (q) => views.fitnessView(garmin, q, range(args, q, 180, 3650), args.sport)),
    }),

    tool({
      name: "garmin_get_wellness_activities",
      kind: "read",
      description: `Health-monitoring sessions (e.g. Health Snapshot) over a range (default last 30 days, max 366): heart rate, stress, respiration, SpO2 and HRV (RMSSD/SDRR) summaries, time in zones and the recording device. ${CONVENTIONS}`,
      shape: { ...RANGE, refresh: REFRESH },
      execute: (args) => respond(garmin, args.refresh, (q) => views.wellnessActivitiesView(garmin, q, range(args, q, 30, 366))),
    }),

    tool({
      name: "garmin_get_menstrual_cycle",
      kind: "read",
      description: "Menstrual cycle / pregnancy tracking for a date (default today): cycle day, phase, predictions; detail=true adds the logged day view (symptoms, flow, mood) and analysis.",
      shape: { date: DATE, detail: z.boolean().optional(), refresh: REFRESH },
      execute: (args) => respond(garmin, args.refresh, (q) => views.menstrualView(garmin, q, day(args.date, q), !!args.detail)),
    }),

    // ------------------------------------------------------------------ activities & training
    tool({
      name: "garmin_list_activities",
      kind: "read",
      description: `Activities newest first (no range = all time) with filters and pagination: one compact row each (start, type, duration, distance, pace/speed, elevation, HR, cadence, power, training load and effect, HR-zone minutes, kcal, PR flag). Use pagination.next_offset for more. ${CONVENTIONS}`,
      shape: {
        ...RANGE,
        activity_type: z.string().optional().describe("Parent type key, e.g. running, cycling, swimming, walking, hiking, strength_training (see garmin_list_activity_types)"),
        activity_subtype: z.string().optional().describe("Subtype key, e.g. trail_running, treadmill_running, road_cycling"),
        event_type: z.enum(["race", "training", "recreation", "fitness", "specialEvent", "uncategorized"]).optional(),
        search: z.string().optional().describe("Text in activity name/description"),
        min_distance_km: z.number().min(0).optional(),
        max_distance_km: z.number().min(0).optional(),
        min_duration_min: z.number().min(0).optional(),
        max_duration_min: z.number().min(0).optional(),
        min_elev_gain_m: z.number().min(0).optional(),
        favorites_only: z.boolean().optional(),
        include_multisport_legs: z.boolean().optional().describe("Also list the legs of multisport activities (default false)"),
        sort_by: z.enum(["startLocal", "distance", "duration", "elevationGain", "name"]).optional().describe("Default startLocal"),
        sort_order: z.enum(["asc", "desc"]).optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
        detail: z.enum(["compact", "full"]).optional(),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) => {
          const r = hasRange(args) ? range(args, q, 30, 20000) : null;
          const f: ActivityFilters = {
            activityType: args.activity_type,
            activitySubType: args.activity_subtype,
            eventType: args.event_type,
            search: args.search,
            minDistance: args.min_distance_km !== undefined ? Math.round(args.min_distance_km * 1000) : undefined,
            maxDistance: args.max_distance_km !== undefined ? Math.round(args.max_distance_km * 1000) : undefined,
            minDuration: args.min_duration_min !== undefined ? Math.round(args.min_duration_min * 60) : undefined,
            maxDuration: args.max_duration_min !== undefined ? Math.round(args.max_duration_min * 60) : undefined,
            minElevation: args.min_elev_gain_m,
            favorite: args.favorites_only ? 1 : undefined,
            sortBy: args.sort_by,
            sortOrder: args.sort_order,
            excludeChildren: args.include_multisport_legs ? false : undefined,
          };
          return views.listActivitiesView(garmin, q, r, f, args.offset ?? 0, args.limit ?? 20, args.detail === "full");
        }),
    }),

    tool({
      name: "garmin_get_activity",
      kind: "read",
      description: `One activity in detail: full metrics (pace, HR, cadence, running dynamics, power, training effect and load, stamina, Body Battery impact, sensors, splits), the planned workout it followed, and from its FIT file: laps, distance splits, multisport legs, HR-zone minutes from records and the recording device. ${CONVENTIONS}`,
      shape: {
        activity_id: ACTIVITY_ID,
        include_file: z.boolean().optional().describe("Download and parse the FIT file for laps, splits, zones and devices (default true)"),
        max_laps: z.number().int().min(0).max(500).optional().describe("Default 40"),
        split_km: z.number().min(0).max(100).optional().describe("Distance split size in km (default 1 for foot sports, 5 for cycling; 0 = none)"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) =>
          views.activityView(garmin, q, args.activity_id, { file: args.include_file !== false, maxLaps: args.max_laps ?? 40, splitKm: args.split_km, workout: true })
        ),
    }),

    tool({
      name: "garmin_get_activity_track",
      kind: "read",
      description:
        "GPS track of an activity from its FIT file, simplified to max_points with a shape-preserving algorithm: encoded polyline (compact, map-ready) with an elevation profile, or explicit points [lat, lon, alt_m, elapsed_s, dist_km, hr_bpm]. Also bounds, start/end.",
      shape: {
        activity_id: ACTIVITY_ID,
        max_points: z.number().int().min(10).max(2000).optional().describe("Default 300"),
        format: z.enum(["polyline", "points"]).optional().describe("Default polyline"),
        refresh: REFRESH,
      },
      execute: (args) => respond(garmin, args.refresh, (q) => views.trackView(garmin, q, args.activity_id, args.max_points ?? 300, args.format ?? "polyline")),
    }),

    tool({
      name: "garmin_get_activity_series",
      kind: "read",
      description:
        "Second-by-second records of an activity (from its FIT file) downsampled to `points` rows: elapsed time plus chosen fields (heart rate, speed or pace, altitude, power, cadence, distance, temperature, running dynamics, respiration).",
      shape: {
        activity_id: ACTIVITY_ID,
        fields: z.array(z.enum(RECORD_FIELDS)).optional().describe("Default hr_bpm, speed_mps (pace for foot sports), alt_m, power_w, cadence, dist_m"),
        points: z.number().int().min(10).max(1000).optional().describe("Rows to return (default 150)"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) =>
          views.seriesView(garmin, q, args.activity_id, (args.fields as RecordField[] | undefined) ?? ["hr_bpm", "speed_mps", "alt_m", "power_w", "cadence", "dist_m"], args.points ?? 150)
        ),
    }),

    tool({
      name: "garmin_export_activity_file",
      kind: "safe_write",
      description: "Download an activity's original file (ZIP) and its FIT file into Toro's data folder (data/garmin-exports) for local analysis; returns the paths. Overwrites a previous export of the same activity.",
      shape: { activity_id: ACTIVITY_ID },
      execute: (args) => respond(garmin, false, async (q) => garmin.exportActivityFile(q, args.activity_id)),
    }),

    tool({
      name: "garmin_get_training_summary",
      kind: "read",
      description: `Training volume per day/week/month/year (default this week + 7 previous, max 10 years): activities, hours, km, elevation, kcal, training load, TSS, avg HR and HR-zone minutes, split by sport or activity type, plus acute (7-day) vs chronic (28-day) load balance. ${CONVENTIONS}`,
      shape: {
        ...RANGE,
        group_by: z.enum(["day", "week", "month", "year", "total"]).optional().describe("Default week"),
        split_by: z.enum(["sport", "type", "none"]).optional().describe("Default sport"),
        activity_type: z.string().optional().describe("Only this parent activity type"),
        include_load: z.boolean().optional().describe("Acute/chronic training-load balance as of the range end (default true)"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) => {
          const weeksFrom = addDays(startOfWeek(q.today), -49);
          const r = hasRange(args) ? range(args, q, 56, 3660) : { from: weeksFrom, to: q.today, days: daysBetween(weeksFrom, q.today) };
          return views.trainingSummaryView(garmin, q, r, args.group_by ?? "week", args.split_by ?? "sport", { activityType: args.activity_type }, args.include_load !== false);
        }),
    }),

    tool({
      name: "garmin_get_personal_records",
      kind: "read",
      description:
        "Personal bests (default all time): fastest 1k/mile/5k/10k/half/marathon for running, swim distances, 40k and power curve (1 s to 1 h) for cycling, longest distance/duration, most climbing, highest VO2 max, each with its activity; plus activities Garmin flagged as PRs.",
      shape: {
        sport: z.enum(["run", "bike", "swim", "walk", "hike", "all"]).optional().describe("Default run"),
        ...RANGE,
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) => {
          const r = hasRange(args) ? range(args, q, 365, 20000) : range({ start: "2000-01-01" }, q, 1, 20000);
          return views.personalRecordsView(garmin, q, r, (args.sport ?? "run") as SportFamily | "all");
        }),
    }),

    // ------------------------------------------------------------------ history & trends
    tool({
      name: "garmin_get_metric_series",
      kind: "read",
      description: `Time series of up to 8 daily metrics aggregated per day/week/month/year (default last 90 days, max 1095), with per-metric average, total, min/max dates, coverage and linear trend per week. Metrics: ${views.METRIC_NAMES.join(", ")}.`,
      shape: {
        metrics: z.array(z.enum(views.METRIC_NAMES)).min(1).max(8),
        ...RANGE,
        granularity: z.enum(["day", "week", "month", "year"]).optional().describe("Default: day up to 31 days, week up to 180, else month"),
        agg: z.enum(["auto", "mean", "sum", "min", "max"]).optional().describe("auto = sum for additive metrics (steps, kcal, load...), mean otherwise"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) => {
          const r = range(args, q, 90, 1095);
          const granularity = args.granularity ?? (r.days <= 31 ? "day" : r.days <= 180 ? "week" : "month");
          if (granularity === "day" && r.days > 400) throw new Error("Daily granularity is limited to 400 days: use week or month.");
          return views.metricSeriesView(garmin, q, r, [...new Set(args.metrics)], granularity, args.agg ?? "auto");
        }),
    }),

    tool({
      name: "garmin_compare_periods",
      kind: "read",
      description: `Compare two periods (each max 366 days) on daily metrics: averages/totals of each and the difference (a - b, and %). Period b defaults to the same days of the previous week/month/year for this_week/this_month/this_year (so far vs same span), else the equally long period right before a. Default metrics: ${views.DEFAULT_COMPARE_METRICS.join(", ")}.`,
      shape: {
        a_start: START,
        a_end: END,
        a_period: PERIOD.describe("Period a preset (default last_7_days)"),
        b_start: START,
        b_end: END,
        b_period: PERIOD.describe("Period b preset"),
        metrics: z.array(z.enum(views.METRIC_NAMES)).max(16).optional(),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, (q) => {
          const aPeriod = args.a_period ?? (args.a_start || args.a_end ? undefined : "last_7_days");
          const a = range({ start: args.a_start, end: args.a_end, period: aPeriod }, q, 7, 366);
          const b =
            args.b_start || args.b_end || args.b_period
              ? range({ start: args.b_start, end: args.b_end, period: args.b_period }, q, a.days, 366)
              : views.defaultPreviousRange(a, aPeriod);
          return views.compareView(garmin, q, a, b, args.metrics?.length ? [...new Set(args.metrics)] : views.DEFAULT_COMPARE_METRICS);
        }),
    }),

    tool({
      name: "garmin_api_get",
      kind: "read",
      description:
        "Escape hatch: GET any Garmin Personal API path and return its JSON, squeezed (nulls/images/ids removed, long lists cut). Use only when no garmin_ tool covers the need, e.g. /usersummary-service/stats/stress/daily/{start}/{end} (≤28 days) or /weight-service/weight/all/{start}/{end}. Dates YYYY-MM-DD.",
      shape: {
        path: z.string().min(1).describe("Absolute Personal API path, e.g. /hrv-service/hrv/2026-12-17"),
        params: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe("Query parameters"),
        max_chars: z.number().int().min(1000).max(60000).optional().describe("Truncate the JSON beyond this size (default 20000)"),
        refresh: REFRESH,
      },
      execute: (args) =>
        respond(garmin, args.refresh, async (q) => {
          const pathname = args.path.trim();
          if (!API_PATH_RES.some((re) => re.test(pathname))) {
            throw new Error(`Unknown or disallowed path. Allowed: ${API_PATHS.join(", ")} ({id} = number, {date} = YYYY-MM-DD).`);
          }
          const data = compact(await garmin.raw(q, pathname, args.params));
          const text = JSON.stringify(data) ?? "null";
          const max = args.max_chars ?? 20000;
          return text.length > max
            ? { path: pathname, truncated: true, total_chars: text.length, json_prefix: text.slice(0, max) }
            : { path: pathname, data: data as Json };
        }),
    }),
  ];
}
