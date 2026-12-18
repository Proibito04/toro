import { deflateRawSync } from "node:zlib";
import { Encoder, Profile } from "@garmin/fitsdk";

/** Test doubles for the Garmin Personal API: a JWT, a synthetic FIT activity and a routing fake fetch. */

export const FR255_SERIAL = 3_412_345_678;
export const CIRQA_ID = 3_500_000_001;
export const HRM_SERIAL = 7_654_321;
export const RUN_ID = 18_000_000_001;
export const RIDE_ID = 18_000_000_002;

export function makeJwt(claims: Record<string, unknown>): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}.c2lnbmF0dXJl`;
}

const SEMI = 2 ** 31 / 180;

/**
 * A 2.5 km run recorded by a Forerunner 255 with an external HRM: 1 Hz records heading north-east,
 * heart rate climbing 120 -> 170 bpm, two laps.
 */
export function buildRunFit(opts: { startMs?: number; seconds?: number; product?: number; manufacturer?: string } = {}): Uint8Array {
  const start = opts.startMs ?? Date.parse("2026-12-16T06:30:00Z");
  const seconds = opts.seconds ?? 750;
  const speed = 2500 / seconds;
  const enc = new Encoder();
  const product = opts.product ?? 3992;
  const manufacturer = opts.manufacturer ?? "garmin";
  enc.onMesg(Profile.MesgNum.FILE_ID, { type: "activity", manufacturer, product, serialNumber: FR255_SERIAL, timeCreated: new Date(start) });
  enc.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: new Date(start),
    deviceIndex: "creator",
    manufacturer,
    product,
    serialNumber: FR255_SERIAL,
    softwareVersion: 21.19,
  });
  enc.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: new Date(start),
    deviceIndex: 1,
    manufacturer: "garmin",
    antplusDeviceType: "heartRate",
    serialNumber: HRM_SERIAL,
    batteryStatus: "good",
  });
  for (let i = 0; i <= seconds; i++) {
    const dist = i * speed;
    enc.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(start + i * 1000),
      positionLat: Math.round((45.0 + dist / 111_000 / Math.SQRT2) * SEMI),
      positionLong: Math.round((9.0 + dist / 78_700 / Math.SQRT2) * SEMI),
      distance: dist,
      enhancedAltitude: 120 + 10 * Math.sin(i / 60),
      heartRate: Math.round(120 + (50 * i) / seconds),
      enhancedSpeed: speed,
      cadence: 85,
    });
  }
  const half = Math.floor(seconds / 2);
  for (const [i, from, to] of [
    [0, 0, half],
    [1, half, seconds],
  ] as const) {
    enc.onMesg(Profile.MesgNum.LAP, {
      timestamp: new Date(start + to * 1000),
      startTime: new Date(start + from * 1000),
      totalElapsedTime: to - from,
      totalTimerTime: to - from,
      totalDistance: (to - from) * speed,
      avgHeartRate: 130 + i * 25,
      maxHeartRate: 150 + i * 20,
      avgSpeed: speed,
      enhancedAvgSpeed: speed,
      sport: "running",
    });
  }
  enc.onMesg(Profile.MesgNum.SESSION, {
    timestamp: new Date(start + seconds * 1000),
    startTime: new Date(start),
    totalElapsedTime: seconds,
    totalTimerTime: seconds,
    totalDistance: 2500,
    sport: "running",
    subSport: "generic",
    avgHeartRate: 145,
    maxHeartRate: 170,
    enhancedAvgSpeed: speed,
    numLaps: 2,
  });
  enc.onMesg(Profile.MesgNum.ACTIVITY, { timestamp: new Date(start + seconds * 1000), numSessions: 1, type: "manual", event: "activity", eventType: "stop" });
  return enc.close();
}

/** Minimal ZIP (one deflated entry), shaped like Garmin's original-file download. */
export function zipOf(name: string, data: Uint8Array): Uint8Array {
  const body = deflateRawSync(data);
  const nameBytes = Buffer.from(name);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = local.length + nameBytes.length + body.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return new Uint8Array(Buffer.concat([local, nameBytes, body, central, nameBytes, end]));
}

function crc32(data: Uint8Array): number {
  let c = ~0;
  for (const byte of data) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

// ------------------------------------------------------------------ fake API

export interface FakeRequest {
  method: string;
  path: string;
  params: URLSearchParams;
  auth: string | null;
}

export type Route = (req: FakeRequest) => unknown;

/** A fetch that serves the token endpoint and the given routes, recording every request. */
export function fakeGarmin(routes: Record<string, Route>, opts: { tokenLifetimeS?: number; now?: () => number } = {}) {
  const requests: FakeRequest[] = [];
  let tokens = 0;
  const now = opts.now ?? (() => Date.now());
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const req: FakeRequest = { method: init?.method ?? "GET", path: url.pathname, params: url.searchParams, auth: headers.get("authorization") };
    requests.push(req);
    if (url.pathname === "/personalapitoken-service/personal-api/personal-api-key/token") {
      if (req.auth !== "ApiKey test-key") return new Response("invalid key", { status: 401 });
      tokens++;
      const iat = Math.floor(now() / 1000);
      return new Response(makeJwt({ iat, exp: iat + (opts.tokenLifetimeS ?? 86_400), n: tokens }), { status: 200 });
    }
    if (!req.auth?.startsWith("Bearer ")) return new Response("no token", { status: 401 });
    const handler = Object.entries(routes).find(([pattern]) => matches(pattern, url.pathname))?.[1];
    if (!handler) return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    const out = await handler(req);
    if (out instanceof Response) return out;
    if (out instanceof Uint8Array) return new Response(out, { status: 200, headers: { "content-type": "application/octet-stream" } });
    if (out === undefined) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, requests, tokenCount: () => tokens, dataRequests: () => requests.filter((r) => !r.path.startsWith("/personalapitoken")) };
}

function matches(pattern: string, pathname: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.]/g, "\\.").replace(/\*/g, "[^/]+")}$`);
  return re.test(pathname);
}

// ------------------------------------------------------------------ realistic payloads

export function dailySummary(date: string, overrides: Record<string, unknown> = {}) {
  return {
    calendarDate: date,
    source: "garmin",
    includesWellnessData: true,
    movement: { steps: { value: 10_000, goal: 8000, distanceInMeters: 7800 }, floorsAscended: { value: 12 }, floorsDescended: { value: 11 } },
    calories: { burnedTotal: 2600, burnedActive: 700, burnedResting: 1900, consumedValue: 2100, consumedGoal: 2400 },
    heartRate: { restingValue: 48, minValue: 44, maxValue: 165 },
    intensityMinutes: { moderate: 20, vigorous: 15, goal: 150 },
    stress: { avgLevel: 28, maxLevel: 90, qualifier: "BALANCED", highStressDurationInMillis: 1_800_000, lowStressDurationInMillis: 7_200_000 },
    bodyBattery: {
      maxValue: 90,
      minValue: 25,
      chargedValue: 60,
      drainedValue: 55,
      endOfDayValue: 30,
      activityEvents: [
        { eventType: "SLEEP", eventStartTimeLocal: `${date}T00:10:00.0`, durationInMillis: 25_200_000, bodyBatteryImpact: 55, deviceId: CIRQA_ID },
        { eventType: "ACTIVITY", eventStartTimeLocal: `${date}T07:30:00.0`, durationInMillis: 2_700_000, bodyBatteryImpact: -12, activityId: RUN_ID, deviceId: FR255_SERIAL },
      ],
    },
    hydration: { consumedInFractionalMl: 1500.4, goalInFractionalMl: 2500 },
    respiration: { avgValue: 14, minValue: 10, maxValue: 22 },
    pulseOx: { avgValue: 95, minValue: 88 },
    wellnessChronology: { startTimestampLocal: `${date}T00:00:00.0`, endTimestampLocal: `${date}T21:15:00.0` },
    ...overrides,
  };
}

export function sleepSummary(date: string, overrides: Record<string, unknown> = {}) {
  return {
    calendarDate: date,
    sleepTimeSeconds: 27_000,
    sleepStartTimestampLocal: `${date.slice(0, 8)}${String(Number(date.slice(8)) - 1).padStart(2, "0")}T23:40:00.0`,
    sleepEndTimestampLocal: `${date}T07:10:00.0`,
    deepSleepSeconds: 5400,
    lightSleepSeconds: 14_400,
    remSleepSeconds: 6000,
    awakeSleepSeconds: 1200,
    awakeCount: 2,
    avgHeartRate: 50.4,
    avgSleepStress: 14.2,
    sleepScores: { overall: { value: 82, qualifierKey: "GOOD" }, deepPercentage: { value: 20, qualifierKey: "EXCELLENT" } },
    sleepNeed: { actual: 480, baseline: 470, deviceId: CIRQA_ID, feedback: "NO_CHANGE_NO_ADJUSTMENTS" },
    sleepAlignment: { deviceId: CIRQA_ID, isPreferredActivityTracker: true },
    ...overrides,
  };
}

export function activitySummary(id: number, startLocal: string, overrides: Record<string, unknown> = {}) {
  return {
    activityId: id,
    activityName: "Corsa mattutina",
    startTimeLocal: startLocal.replace("T", " "),
    startTimeGMT: startLocal.replace("T", " "),
    activityType: { typeKey: "running", parentTypeId: 17 },
    eventType: { typeKey: "training" },
    distance: 10_000,
    duration: 3000,
    movingDuration: 2950,
    elevationGain: 85,
    averageSpeed: 3.333,
    averageHR: 148,
    maxHR: 172,
    calories: 650,
    activityTrainingLoad: 120,
    aerobicTrainingEffect: 3.4,
    hrTimeInZone_1: 300,
    hrTimeInZone_2: 900,
    hrTimeInZone_3: 1200,
    hrTimeInZone_4: 600,
    hrTimeInZone_5: 0,
    fastestSplit_1000: 290,
    fastestSplit_5000: 1520,
    fastestSplit_10000: 3000,
    vO2MaxValue: 53,
    manufacturer: "GARMIN",
    hasPolyline: true,
    ...overrides,
  };
}
