import { inflateRawSync } from "node:zlib";
import { Decoder, Profile, Stream } from "@garmin/fitsdk";
import { clean, formatDuration, pace, rnd, sportFamily, type Json } from "./transform.js";

/**
 * Activity files: Garmin's download endpoint returns the original upload as a ZIP (normally one
 * .fit file). FIT files are decoded with Garmin's official FIT SDK and reduced to compact columns
 * (one Float64Array per metric) so long activities stay small in memory on a Raspberry Pi.
 */

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const SEMICIRCLE_TO_DEG = 180 / 2 ** 31;

// ------------------------------------------------------------------ ZIP

export interface ArchiveEntry {
  name: string;
  data: Uint8Array;
}

/** Returns the activity file (FIT preferred) from Garmin's download, or what the archive holds. */
export function extractActivityFile(bytes: Uint8Array): { fit: Uint8Array | null; files: string[] } {
  if (isFitFile(bytes)) return { fit: bytes, files: ["activity.fit"] };
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return { fit: null, files: [] };
  const entries = listZip(bytes);
  const fitEntry = entries.find((e) => e.name.toLowerCase().endsWith(".fit"));
  return { fit: fitEntry ? readZipEntry(bytes, fitEntry) : null, files: entries.map((e) => e.name) };
}

function isFitFile(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && bytes[8] === 0x2e && bytes[9] === 0x46 && bytes[10] === 0x49 && bytes[11] === 0x54; // ".FIT"
}

interface ZipEntryInfo {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
}

function listZip(bytes: Uint8Array): ZipEntryInfo[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: scan back over a possible comment (max 64 KiB)
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("The activity download is not a valid ZIP archive.");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries: ZipEntryInfo[] = [];
  for (let n = 0; n < count && offset + 46 <= bytes.length; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    if (offset + 46 + nameLength + extraLength + commentLength > bytes.length) {
      throw new Error("Corrupt ZIP archive (truncated central directory).");
    }
    entries.push({
      method: view.getUint16(offset + 10, true),
      compressedSize: view.getUint32(offset + 20, true),
      size: view.getUint32(offset + 24, true),
      localHeaderOffset: view.getUint32(offset + 42, true),
      name: new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength)),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipEntry(bytes: Uint8Array, entry: ZipEntryInfo): Uint8Array {
  if (entry.size > MAX_FILE_BYTES || entry.compressedSize > MAX_FILE_BYTES) {
    throw new Error(`The activity file ${entry.name} is too large to process.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = entry.localHeaderOffset;
  if (at + 30 > bytes.length || view.getUint32(at, true) !== 0x04034b50) {
    throw new Error("Corrupt ZIP archive (bad local header).");
  }
  const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
  if (start + entry.compressedSize > bytes.length) {
    throw new Error("Corrupt ZIP archive (truncated entry data).");
  }
  const raw = bytes.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return new Uint8Array(inflateRawSync(raw, { maxOutputLength: MAX_FILE_BYTES }));
  throw new Error(`Unsupported ZIP compression method ${entry.method}.`);
}

// ------------------------------------------------------------------ FIT decoding

export const RECORD_FIELDS = [
  "dist_m",
  "lat",
  "lon",
  "alt_m",
  "hr_bpm",
  "speed_mps",
  "power_w",
  "cadence",
  "temp_c",
  "vertical_osc_mm",
  "ground_contact_ms",
  "step_length_mm",
  "resp_brpm",
] as const;
export type RecordField = (typeof RECORD_FIELDS)[number];

export interface FitRecords {
  /** epoch ms (UTC) */
  t: Float64Array;
  cols: Partial<Record<RecordField, Float64Array>>;
  length: number;
}

export interface FitDevice {
  index?: string | number;
  manufacturer?: string;
  product?: string;
  product_key?: string;
  serial?: number;
  firmware?: number | string;
  battery?: string;
  battery_pct?: number;
  type?: string;
  connection?: string;
}

export interface FitActivity {
  fileType?: string;
  createdAt?: string;
  creator?: FitDevice;
  devices: FitDevice[];
  sessions: Json[];
  laps: Json[];
  lapCount: number;
  records: FitRecords;
  sport?: string;
  errors: string[];
}

const PRODUCT_NAMES: Record<string, string> = {
  fr255: "Forerunner 255",
  fr255Music: "Forerunner 255 Music",
  fr255Small: "Forerunner 255S",
  fr255SmallMusic: "Forerunner 255S Music",
  cirqaSmartBand: "CIRQA Smart Band",
};

/** Garmin product id or FIT SDK key ("fr255") as a readable name ("Forerunner 255"). */
export function productName(product: unknown): { name?: string; key?: string } {
  let key: string | undefined;
  if (typeof product === "string") key = product;
  else if (typeof product === "number") key = (Profile.types.garminProduct as Record<number, string>)[product];
  if (!key) return typeof product === "number" ? { name: `product ${product}` } : {};
  if (PRODUCT_NAMES[key]) return { name: PRODUCT_NAMES[key], key };
  const pretty = key
    .replace(/^fr(\d)/, "Forerunner $1")
    .replace(/^fenix/, "fēnix ")
    .replace(/([a-z])([A-Z0-9])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase())
    .replace(/\s+/g, " ")
    .trim();
  return { name: pretty, key };
}

type Mesg = Record<string, unknown>;

const n = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const iso = (v: unknown): string | undefined => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().replace(/\.\d{3}Z$/, "Z") : undefined);
const lower = (v: unknown): string | undefined => (typeof v === "string" && v ? v.toLowerCase() : typeof v === "number" ? String(v) : undefined);

function deviceView(d: Mesg): FitDevice {
  const manufacturer = lower(d.manufacturer);
  // Product numbers are per manufacturer: only Garmin's map to Garmin's product table
  const product =
    d.garminProduct !== undefined ? productName(d.garminProduct) : manufacturer === "garmin" ? productName(d.product) : {};
  const explicitName = typeof d.productName === "string" && d.productName.trim() ? d.productName.trim() : undefined;
  return clean({
    index: typeof d.deviceIndex === "number" || typeof d.deviceIndex === "string" ? d.deviceIndex : undefined,
    manufacturer,
    product: explicitName ?? product.name ?? (n(d.product) !== undefined ? `product ${d.product}` : undefined),
    product_key: product.key,
    serial: n(d.serialNumber),
    firmware: n(d.softwareVersion),
    battery: lower(d.batteryStatus),
    battery_pct: n(d.batteryLevel),
    type: lower(d.antplusDeviceType ?? d.bleDeviceType ?? d.localDeviceType ?? d.deviceType),
    connection: lower(d.sourceType),
  } as Json) as FitDevice;
}

function lapView(l: Mesg, index: number, family: string): Json {
  const speed = n(l.enhancedAvgSpeed) ?? n(l.avgSpeed);
  const cadence = n(l.avgCadence);
  return clean({
    lap: index + 1,
    start_utc: iso(l.startTime),
    duration_s: rnd(n(l.totalTimerTime), 0),
    distance_m: rnd(n(l.totalDistance), 0),
    ...pace(speed, family),
    avg_hr_bpm: n(l.avgHeartRate),
    max_hr_bpm: n(l.maxHeartRate),
    avg_power_w: n(l.avgPower),
    norm_power_w: n(l.normalizedPower),
    avg_cadence: cadence !== undefined ? rnd(cadence + (n(l.avgFractionalCadence) ?? 0), 0) : undefined,
    elev_gain_m: n(l.totalAscent),
    elev_loss_m: n(l.totalDescent),
    kcal: n(l.totalCalories),
    intensity: lower(l.intensity) !== "active" ? lower(l.intensity) : undefined,
    trigger: lower(l.lapTrigger),
    workout_step: n(l.wktStepIndex),
    sport: family === "multisport" ? lower(l.sport) : undefined,
    swim_stroke: lower(l.swimStroke),
    lengths: n(l.numActiveLengths) || undefined,
    temp_avg_c: n(l.avgTemperature),
  });
}

function sessionView(s: Mesg): Json {
  const family = sportFamily(lower(s.sport));
  return clean({
    sport: lower(s.sport),
    sub_sport: lower(s.subSport) !== "generic" ? lower(s.subSport) : undefined,
    start_utc: iso(s.startTime),
    duration_min: rnd((n(s.totalTimerTime) ?? NaN) / 60, 1),
    elapsed_min: rnd((n(s.totalElapsedTime) ?? NaN) / 60, 1),
    distance_km: rnd((n(s.totalDistance) ?? NaN) / 1000, 2),
    ...pace(n(s.enhancedAvgSpeed) ?? n(s.avgSpeed), family),
    elev_gain_m: n(s.totalAscent),
    elev_loss_m: n(s.totalDescent),
    avg_hr_bpm: n(s.avgHeartRate),
    max_hr_bpm: n(s.maxHeartRate),
    avg_power_w: n(s.avgPower),
    norm_power_w: n(s.normalizedPower),
    tss: rnd(n(s.trainingStressScore)),
    aerobic_te: rnd(n(s.totalTrainingEffect)),
    anaerobic_te: rnd(n(s.totalAnaerobicTrainingEffect)),
    kcal: n(s.totalCalories),
    laps: n(s.numLaps),
    pool_length_m: family === "swim" ? n(s.poolLength) : undefined,
    lengths: n(s.numActiveLengths),
  });
}

export function decodeFit(fit: Uint8Array): FitActivity {
  const stream = Stream.fromByteArray(fit);
  if (!Decoder.isFIT(stream)) throw new Error("The activity file is not a FIT file.");
  const decoder = new Decoder(stream);
  const { messages, errors } = decoder.read({
    applyScaleAndOffset: true,
    expandComponents: true,
    expandSubFields: true,
    convertTypesToStrings: true,
    convertDateTimesToDates: true,
    mergeHeartRates: true,
    includeUnknownData: false,
  });
  const m = messages as unknown as Record<string, Mesg[] | undefined>;

  // Records -> columns
  const recs = (m.recordMesgs ?? []).filter((r) => r.timestamp instanceof Date);
  const len = recs.length;
  const t = new Float64Array(len);
  const cols: Partial<Record<RecordField, Float64Array>> = {};
  const col = (field: RecordField) => (cols[field] ??= new Float64Array(len).fill(NaN));
  for (let i = 0; i < len; i++) {
    const r = recs[i];
    t[i] = (r.timestamp as Date).getTime();
    const set = (field: RecordField, value: number | undefined) => {
      if (value !== undefined) col(field)[i] = value;
    };
    const lat = n(r.positionLat);
    const lon = n(r.positionLong);
    if (lat !== undefined && lon !== undefined && !(lat === 0 && lon === 0)) {
      set("lat", lat * SEMICIRCLE_TO_DEG);
      set("lon", lon * SEMICIRCLE_TO_DEG);
    }
    set("dist_m", n(r.distance));
    set("alt_m", n(r.enhancedAltitude) ?? n(r.altitude));
    const hr = n(r.heartRate);
    set("hr_bpm", hr && hr > 0 ? hr : undefined);
    set("speed_mps", n(r.enhancedSpeed) ?? n(r.speed));
    set("power_w", n(r.power));
    const cad = n(r.cadence);
    set("cadence", cad !== undefined ? cad + (n(r.fractionalCadence) ?? 0) : undefined);
    set("temp_c", n(r.temperature));
    set("vertical_osc_mm", n(r.verticalOscillation));
    set("ground_contact_ms", n(r.stanceTime));
    set("step_length_mm", n(r.stepLength));
    set("resp_brpm", n(r.enhancedRespirationRate) ?? n(r.respirationRate));
  }

  const fileId = (m.fileIdMesgs ?? [])[0];
  const creator = fileId ? deviceView({ ...fileId, deviceIndex: "creator" }) : undefined;

  // device_info repeats (start/end of the file): keep the last state of each physical device
  const devices = new Map<string, FitDevice>();
  for (const d of m.deviceInfoMesgs ?? []) {
    const view = deviceView(d);
    if (!view.product && !view.manufacturer && view.serial === undefined) continue;
    const key = `${view.serial ?? ""}|${view.product_key ?? view.product ?? ""}|${view.index ?? ""}`;
    devices.set(key, { ...devices.get(key), ...view });
  }

  const sessions = (m.sessionMesgs ?? []).map(sessionView);
  const families = new Set(sessions.map((s) => sportFamily(s.sport)));
  const family = families.size === 1 ? [...families][0] : families.size > 1 ? "multisport" : "other";
  const allLaps = m.lapMesgs ?? [];

  return {
    fileType: lower(fileId?.type),
    createdAt: iso(fileId?.timeCreated),
    creator,
    devices: [...devices.values()],
    sessions,
    laps: allLaps.map((l, i) => lapView(l, i, family)),
    lapCount: allLaps.length,
    records: { t, cols, length: len },
    sport: sessions.length === 1 ? String(sessions[0].sport ?? "") : family,
    errors: errors.map((e) => e.message),
  };
}

/** Rough in-memory size, used to bound the parsed-file cache. */
export function fitSizeBytes(fit: FitActivity): number {
  const columns = Object.keys(fit.records.cols).length + 1;
  return fit.records.length * 8 * columns + (fit.laps.length + fit.sessions.length) * 600 + 4096;
}

// ------------------------------------------------------------------ analytics on records

const MAX_GAP_MS = 10_000; // gaps longer than this are pauses

/** Minutes in HR zones 1..5 from per-second records and Garmin's zone floors. */
export function hrZoneMinutes(records: FitRecords, floors: number[] | undefined): number[] | undefined {
  const hr = records.cols.hr_bpm;
  if (!hr || !floors || floors.length !== 5 || floors.some((f) => !Number.isFinite(f)) || records.length < 2) return undefined;
  const totals = [0, 0, 0, 0, 0];
  for (let i = 0; i < records.length - 1; i++) {
    const v = hr[i];
    const gap = records.t[i + 1] - records.t[i];
    if (!Number.isFinite(v) || gap <= 0 || gap > MAX_GAP_MS || v < floors[0]) continue;
    let zone = 0;
    for (let z = 4; z >= 0; z--) if (v >= floors[z]) { zone = z; break; }
    totals[zone] += gap;
  }
  return totals.map((ms) => rnd(ms / 60_000, 1)!);
}

/** Splits every `splitM` meters (last partial split included), from cumulative record distance. */
export function distanceSplits(records: FitRecords, splitM: number, family: string): Json[] {
  const dist = records.cols.dist_m;
  if (!dist || splitM <= 0) return [];
  const hr = records.cols.hr_bpm;
  const alt = records.cols.alt_m;
  const power = records.cols.power_w;
  const cad = records.cols.cadence;
  const out: Json[] = [];
  let startIdx = -1;
  let startDist = 0;
  let startT = 0;
  let lastValidDist = 0;
  let lastValidT = 0;
  let movingMs = 0;
  let hrSum = 0, hrMs = 0, pSum = 0, pMs = 0, cSum = 0, cMs = 0, gain = 0, loss = 0;
  let lastAlt = NaN;
  const flush = (endT: number, endDist: number, partial: boolean) => {
    const meters = endDist - startDist;
    if (meters <= 1) return;
    const seconds = movingMs > 0 ? movingMs / 1000 : (endT - startT) / 1000;
    out.push(
      clean({
        split: out.length + 1,
        distance_km: rnd(meters / 1000, 2),
        partial: partial ? true : undefined,
        time: formatDuration(seconds),
        ...pace(meters / seconds, family),
        avg_hr_bpm: hrMs ? rnd(hrSum / hrMs, 0) : undefined,
        avg_power_w: pMs ? rnd(pSum / pMs, 0) : undefined,
        avg_cadence: cMs ? rnd(cSum / cMs, 0) : undefined,
        elev_gain_m: alt ? rnd(gain, 0) : undefined,
        elev_loss_m: alt ? rnd(loss, 0) : undefined,
      })
    );
  };
  for (let i = 0; i < records.length; i++) {
    const d = dist[i];
    if (!Number.isFinite(d)) continue;
    lastValidDist = d;
    lastValidT = records.t[i];
    if (startIdx < 0) {
      startIdx = i;
      startDist = d;
      startT = records.t[i];
      lastAlt = alt ? alt[i] : NaN;
      continue;
    }
    const gap = records.t[i] - records.t[i - 1];
    if (gap > 0 && gap <= MAX_GAP_MS) {
      movingMs += gap;
      if (hr && Number.isFinite(hr[i])) { hrSum += hr[i] * gap; hrMs += gap; }
      if (power && Number.isFinite(power[i])) { pSum += power[i] * gap; pMs += gap; }
      if (cad && Number.isFinite(cad[i]) && cad[i] > 0) { cSum += cad[i] * gap; cMs += gap; }
    }
    if (alt && Number.isFinite(alt[i])) {
      if (Number.isFinite(lastAlt)) {
        const delta = alt[i] - lastAlt;
        // Ignore barometric noise below 1 m
        if (Math.abs(delta) >= 1) {
          if (delta > 0) gain += delta;
          else loss -= delta;
          lastAlt = alt[i];
        }
      } else lastAlt = alt[i];
    }
    while (d - startDist >= splitM) {
      const boundary = startDist + splitM;
      flush(records.t[i], boundary, false);
      startDist = boundary;
      startT = records.t[i];
      movingMs = 0;
      hrSum = hrMs = pSum = pMs = cSum = cMs = gain = loss = 0;
    }
  }
  if (startIdx >= 0) {
    flush(lastValidT, lastValidDist, true);
  }
  return out;
}

/** Time series downsampled into `points` buckets of equal elapsed time; NaN-aware averages. */
export function downsample(records: FitRecords, fields: RecordField[], points: number): { columns: string[]; rows: Array<Array<number | null>> } {
  const present = fields.filter((f) => records.cols[f]);
  const columns = ["elapsed_s", ...present];
  if (records.length === 0) return { columns, rows: [] };
  const t0 = records.t[0];
  const span = Math.max(1, records.t[records.length - 1] - t0);
  const buckets = Math.max(1, Math.min(points, records.length));
  const size = span / buckets;
  const rows: Array<Array<number | null>> = [];
  let i = 0;
  for (let b = 0; b < buckets; b++) {
    const end = b === buckets - 1 ? Infinity : t0 + (b + 1) * size;
    const sums = new Array(present.length).fill(0);
    const counts = new Array(present.length).fill(0);
    let firstT = NaN;
    for (; i < records.length && records.t[i] < end; i++) {
      if (Number.isNaN(firstT)) firstT = records.t[i];
      present.forEach((f, k) => {
        const v = records.cols[f]![i];
        if (!Number.isFinite(v)) return;
        // Cumulative distance is sampled at the row's time; everything else is averaged
        if (f === "dist_m") {
          if (!counts[k]) sums[k] = v;
        } else sums[k] += v;
        counts[k]++;
      });
    }
    if (Number.isNaN(firstT)) continue;
    rows.push([
      Math.round((firstT - t0) / 1000),
      ...present.map((f, k) => (counts[k] ? round(f, f === "dist_m" ? sums[k] : sums[k] / counts[k]) : null)),
    ]);
  }
  return { columns, rows };
}

function round(field: RecordField, v: number): number {
  if (field === "lat" || field === "lon") return rnd(v, 5)!;
  if (field === "speed_mps" || field === "temp_c") return rnd(v, 2)!;
  if (field === "dist_m" || field === "alt_m") return rnd(v, 1)!;
  return rnd(v, 0)!;
}

// ------------------------------------------------------------------ GPS track

export interface TrackPoint {
  lat: number;
  lon: number;
  alt?: number;
  t: number;
  dist?: number;
  hr?: number;
}

export function trackPoints(records: FitRecords): TrackPoint[] {
  const { lat, lon, alt_m: alt, dist_m: dist, hr_bpm: hr } = records.cols;
  if (!lat || !lon) return [];
  const out: TrackPoint[] = [];
  for (let i = 0; i < records.length; i++) {
    if (!Number.isFinite(lat[i]) || !Number.isFinite(lon[i])) continue;
    out.push({
      lat: lat[i],
      lon: lon[i],
      t: records.t[i],
      alt: alt && Number.isFinite(alt[i]) ? alt[i] : undefined,
      dist: dist && Number.isFinite(dist[i]) ? dist[i] : undefined,
      hr: hr && Number.isFinite(hr[i]) ? hr[i] : undefined,
    });
  }
  return out;
}

/**
 * Douglas-Peucker down to a number of points: the stretch furthest from its straight line is split first,
 * so the points go where the shape needs them, also when a run repeats the same lap.
 */
export function simplifyTrack(points: TrackPoint[], maxPoints: number): TrackPoint[] {
  if (points.length <= maxPoints || maxPoints < 2) return points;
  const lat0 = (points[0].lat * Math.PI) / 180;
  const kx = 111_320 * Math.cos(lat0);
  const ky = 110_540;
  const xs = points.map((p) => p.lon * kx);
  const ys = points.map((p) => p.lat * ky);
  /** The point of a stretch furthest from the line between its ends (or its middle, on a straight one) */
  const stretch = (a: number, b: number) => {
    let split = (a + b) >> 1;
    let distance = 0;
    const dx = xs[b] - xs[a];
    const dy = ys[b] - ys[a];
    const len = Math.hypot(dx, dy);
    for (let i = a + 1; i < b; i++) {
      const d = len === 0 ? Math.hypot(xs[i] - xs[a], ys[i] - ys[a]) : Math.abs(dy * xs[i] - dx * ys[i] + xs[b] * ys[a] - ys[b] * xs[a]) / len;
      if (d > distance) {
        distance = d;
        split = i;
      }
    }
    // Whole metres: equal laps tie, and the longest stretch without a point goes first
    return { a, b, split, distance: Math.round(distance) };
  };
  const kept = [0, points.length - 1];
  const stretches = [stretch(0, points.length - 1)];
  while (kept.length < maxPoints) {
    let next = -1;
    for (let i = 0; i < stretches.length; i++) {
      const s = stretches[i];
      if (s.b - s.a < 2) continue;
      const best = stretches[next];
      if (!best || s.distance > best.distance || (s.distance === best.distance && s.b - s.a > best.b - best.a)) next = i;
    }
    const { a, b, split } = stretches[next];
    kept.push(split);
    stretches[next] = stretch(a, split);
    stretches.push(stretch(split, b));
  }
  return kept.sort((a, b) => a - b).map((i) => points[i]);
}

/** Google encoded polyline (precision 5): the most compact way to hand a route to a map. */
export function encodePolyline(points: Array<{ lat: number; lon: number }>): string {
  let out = "";
  let prevLat = 0;
  let prevLon = 0;
  const enc = (value: number) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    let s = "";
    while (v >= 0x20) {
      s += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    return s + String.fromCharCode(v + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * 1e5);
    const lon = Math.round(p.lon * 1e5);
    out += enc(lat - prevLat) + enc(lon - prevLon);
    prevLat = lat;
    prevLon = lon;
  }
  return out;
}
