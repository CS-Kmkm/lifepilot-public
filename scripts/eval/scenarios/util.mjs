// Shared helpers of the scenario generator (#229 A03): seeded random streams, deterministic ids and local dates.
import { createHash } from "node:crypto";

export const ZONE = "Asia/Tokyo";
export const DEFAULT_SEED = 229;

const digest = text => createHash("sha256").update(text).digest();
export const sha256 = text => createHash("sha256").update(text).digest("hex");

/**
 * A seeded PRNG (mulberry32) for one named stream. Every scenario and persona draws from its own stream, so adding one
 * does not change what the others generate.
 */
export function stream(seed, name) {
  let state = digest(`${seed}/${name}`).readUInt32LE(0);
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  const pick = list => list[Math.floor(next() * list.length)];
  /** Fisher-Yates on a copy; the first `count` items. */
  const sample = (list, count) => {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [copy[i], copy[j]] = [copy[j], copy[i]]; }
    return copy.slice(0, count);
  };
  return { next, int, pick, sample };
}

/** A UUID (version-4 layout) derived from the parts: the same plan step always sends the same operation_key. */
export function stableUuid(...parts) {
  const hex = digest(parts.join("/")).toString("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** ISO local date plus `days` (calendar arithmetic in UTC, so no timezone shifts). */
export function addDays(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** "HH:MM" -> minutes after midnight. */
export const minutesOf = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
export const timeOf = minutes => `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
/** A wall-clock time in Asia/Tokyo as the offset form the commands accept. */
export const at = (date, time) => `${date}T${time}:00+09:00`;
export const interval = (startDate, startTime, endDate, endTime) => ({ kind: "interval", start: at(startDate, startTime), end: at(endDate, endTime), timezone: ZONE });

/** Canonical JSON (sorted keys) for hashing and byte-identical output. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
