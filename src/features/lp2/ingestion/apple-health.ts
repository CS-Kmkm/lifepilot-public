import type { IngestionCandidate } from "@/contracts/lp2-ingestion";
import { addDays, canonicalTimezone, formatZonedMinute, localDateAt, minuteMs, offsetAt } from "@/lp2/time";

/*
 * #200: Apple Health's "Export All Health Data" (iPhone User Guide, checked 2026-11-01): all health data as XML, with no
 * choice of type or period. The guide documents neither the archive nor the XML, so these are assumptions until a real
 * export confirms them (acquisition-routes-design-20261020.md「Health/Watchの取込単位」):
 * - The export is a zip holding export.xml (apple_health_export/export.xml); the owner may also pick the XML itself.
 * - Samples are <Record type sourceName unit startDate endDate value> and <Workout workoutActivityType sourceName startDate
 *   endDate>, dates written "2026-10-21 07:05:12 +0900": an offset, no zone name. An HKTimeZone MetadataEntry may name the zone.
 *   A real export (2026-11-03) confirmed this shape, and that the offset is the exporting phone's, even for a sample whose
 *   HKTimeZone names another zone.
 * - No sample carries its HealthKit UUID, so a sample is identified by its type, source, start and end.
 * The file is read in the browser only: just the chosen types and period become rows, each keeping the samples it came from.
 */
export type HealthDataType = "sleep" | "activity" | "body_weight" | "body_temperature" | "resting_heart_rate" | "step_count";
export const healthDataTypes: readonly HealthDataType[] = ["sleep", "activity", "body_weight", "body_temperature", "resting_heart_rate", "step_count"];
export const healthDataLabels: Record<HealthDataType, string> = { sleep: "睡眠", activity: "ワークアウト", body_weight: "体重", body_temperature: "体温", resting_heart_rate: "安静時心拍数", step_count: "歩数" };
const recordTypes: Record<string, HealthDataType> = {
  HKCategoryTypeIdentifierSleepAnalysis: "sleep", HKQuantityTypeIdentifierStepCount: "step_count", HKQuantityTypeIdentifierBodyMass: "body_weight",
  HKQuantityTypeIdentifierBodyTemperature: "body_temperature", HKQuantityTypeIdentifierRestingHeartRate: "resting_heart_rate",
};
const asleepValues = new Set(["HKCategoryValueSleepAnalysisAsleepCore", "HKCategoryValueSleepAnalysisAsleepDeep", "HKCategoryValueSleepAnalysisAsleepREM", "HKCategoryValueSleepAnalysisAsleepUnspecified", "HKCategoryValueSleepAnalysisAsleep"]);
const inBed = "HKCategoryValueSleepAnalysisInBed";
/** Common workout types get a Japanese name; any other keeps its own (owner's decision, 2026-11-02). */
const workoutNames: Record<string, string> = {
  Walking: "ウォーキング", Running: "ランニング", Cycling: "サイクリング", TraditionalStrengthTraining: "筋力トレーニング", FunctionalStrengthTraining: "機能的筋力トレーニング",
  Swimming: "水泳", Yoga: "ヨガ", Hiking: "ハイキング", HighIntensityIntervalTraining: "HIIT", Elliptical: "エリプティカル", Rowing: "ローイング", StairClimbing: "階段昇降",
  Dance: "ダンス", CoreTraining: "コアトレーニング", Pilates: "ピラティス", MixedCardio: "ミックスカーディオ", Cooldown: "クールダウン", Other: "その他のワークアウト",
};
/** A night's sleep is the samples ending from 18:00 the day before to 18:00 that day (owner's decision, 2026-11-02). */
const nightBoundaryMinutes = 18 * 60;
export const maximumHealthRows = 500;
const maximumRawLength = 200000;
const maximumElementLength = 20000;

export class HealthExportError extends Error {}
const unreadable = (message: string): never => { throw new HealthExportError(message); };

// ---------- Reading the file ----------

/** A fresh text stream of export.xml each time it is called, from a zip export or the XML itself. */
export type HealthSource = () => ReadableStream<string>;
export async function openHealthExport(file: Blob, name: string): Promise<HealthSource> {
  if (/\.xml$/i.test(name)) return () => file.stream().pipeThrough(new TextDecoderStream());
  if (!/\.zip$/i.test(name)) unreadable("ヘルスケアの書き出し（zip）か、その中の export.xml を選んでください。");
  const entry = await zipEntry(file);
  return () => {
    const data = file.slice(entry.start, entry.start + entry.size).stream();
    return (entry.method === 0 ? data : data.pipeThrough(new DecompressionStream("deflate-raw"))).pipeThrough(new TextDecoderStream());
  };
}
const u16 = (v: DataView, at: number) => v.getUint16(at, true), u32 = (v: DataView, at: number) => v.getUint32(at, true);
const u64 = (v: DataView, at: number) => { const value = Number(v.getBigUint64(at, true)); if (!Number.isSafeInteger(value)) unreadable("zipのファイルを読めません。"); return value; };
const view = async (file: Blob, from: number, length: number) => new DataView(await file.slice(from, from + length).arrayBuffer());
/** export.xml in a zip: its central directory entry (ZIP64 included), then its local header to where the data starts. */
async function zipEntry(file: Blob): Promise<{ start: number; size: number; method: number }> {
  const tailLength = Math.min(file.size, 65557), tailStart = file.size - tailLength, tail = await view(file, tailStart, tailLength);
  let end = -1;
  for (let at = tailLength - 22; at >= 0; at--) if (u32(tail, at) === 0x06054b50) { end = at; break; }
  if (end < 0) unreadable("zipのファイルを読めません。ヘルスケアの書き出しを選んでください。");
  let entries = u16(tail, end + 10), size = u32(tail, end + 12), offset = u32(tail, end + 16);
  if (end >= 20 && u32(tail, end - 20) === 0x07064b50) {
    const zip64 = await view(file, u64(tail, end - 12), 56);
    if (u32(zip64, 0) !== 0x06064b50) unreadable("zipのファイルを読めません。");
    entries = u64(zip64, 32); size = u64(zip64, 40); offset = u64(zip64, 48);
  }
  const directory = await view(file, offset, size), decoder = new TextDecoder();
  let found: { local: number; size: number; method: number } | null = null;
  for (let at = 0, index = 0; index < entries; index++) {
    if (u32(directory, at) !== 0x02014b50) unreadable("zipの目次を読めません。");
    const method = u16(directory, at + 10), nameLength = u16(directory, at + 28), extraLength = u16(directory, at + 30), commentLength = u16(directory, at + 32);
    let compressed = u32(directory, at + 20), uncompressed = u32(directory, at + 24), local = u32(directory, at + 42);
    const name = decoder.decode(new Uint8Array(directory.buffer, directory.byteOffset + at + 46, nameLength));
    // ZIP64 extra field: the 8-byte values present only for the fields saturated at 0xFFFFFFFF, in this order.
    for (let extra = at + 46 + nameLength, stop = extra + extraLength; extra + 4 <= stop;) {
      const id = u16(directory, extra), length = u16(directory, extra + 2);
      if (id === 0x0001) { let field = extra + 4; if (uncompressed === 0xffffffff) { uncompressed = u64(directory, field); field += 8; } if (compressed === 0xffffffff) { compressed = u64(directory, field); field += 8; } if (local === 0xffffffff) local = u64(directory, field); }
      extra += 4 + length;
    }
    if (/(^|\/)export\.xml$/.test(name)) { if (found) unreadable("zipにexport.xmlが2つあります。"); found = { local, size: compressed, method }; }
    at += 46 + nameLength + extraLength + commentLength;
  }
  if (!found) unreadable("zipにexport.xmlがありません。ヘルスケアの書き出しを選んでください。");
  if (found!.method !== 0 && found!.method !== 8) unreadable("このzipの圧縮方式は読めません。");
  const header = await view(file, found!.local, 30);
  if (u32(header, 0) !== 0x04034b50) unreadable("zipのファイルを読めません。");
  return { start: found!.local + 30 + u16(header, 26) + u16(header, 28), size: found!.size, method: found!.method };
}

// ---------- Scanning the XML ----------

const fnvBasis = 0xcbf29ce484222325n;
function fnv(hash: bigint, text: string) {
  let h = hash;
  for (const unit of text) { h ^= BigInt(unit.codePointAt(0)!); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  return h;
}
interface Element { name: string; attrs: Record<string, string>; meta: Record<string, string>; raw: string }
const entity = (value: string) => value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) =>
  e === "amp" ? "&" : e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? "\"" : e === "apos" ? "'" : String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))));
function attributes(tag: string) {
  const attrs: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1]] = entity(m[2] ?? m[3]);
  return attrs;
}
const wanted = /\b(?:type="(HKCategoryTypeIdentifierSleepAnalysis|HKQuantityTypeIdentifier(?:StepCount|BodyMass|BodyTemperature|RestingHeartRate))"|workoutActivityType=)/;
/**
 * Reads the stream tag by tag and hands over each wanted Record, each Workout and the ExportDate, with the HKTimeZone and
 * HKWasUserEntered of its MetadataEntry children. Text between tags is ignored; everything else is skipped as it streams.
 */
async function scanElements(source: HealthSource, onElement: (element: Element) => boolean | void) {
  const reader = source().getReader(), broken = () => unreadable("書き出しが途中で切れているか、ヘルスケアの書き出しではありません。書き出し直したファイルを選んでください。");
  // Every open element, so a file that ends inside one, closes them out of order or goes on after </HealthData> is refused.
  const stack: string[] = [];
  let buffer = "", current: (Element & { hash: bigint; omitted: number }) | null = null, skipping: string | null = null, stop = false, root = false, ended = false;
  try {
    while (!stop) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let at = 0;
      while (!stop) {
        const open = buffer.indexOf("<", at);
        if (open < 0) { at = buffer.length; break; }
        let close: number;
        if (buffer.startsWith("<!--", open)) { close = buffer.indexOf("-->", open + 4); if (close >= 0) close += 2; }
        else if (buffer.startsWith("<!", open) || buffer.startsWith("<?", open)) close = buffer.indexOf(">", open);
        else { close = -1; let quote = ""; for (let i = open + 1; i < buffer.length; i++) { const ch = buffer[i]; if (quote) { if (ch === quote) quote = ""; } else if (ch === "\"" || ch === "'") quote = ch; else if (ch === ">") { close = i; break; } } }
        if (close < 0) { at = open; break; }
        const tag = buffer.slice(open, close + 1);
        at = close + 1;
        if (tag[1] === "!" || tag[1] === "?") continue;
        const closing = tag[1] === "/", name = /^<\/?([A-Za-z_][\w.-]*)/.exec(tag)?.[1] ?? "", self = tag.endsWith("/>");
        if (ended || !name || (!stack.length && name !== "HealthData")) broken();
        if (closing) { if (stack.pop() !== name) broken(); } else if (!self) stack.push(name);
        if (name === "HealthData") { if (closing) ended = true; else root = true; continue; }
        if (skipping) { if (closing && name === skipping) skipping = null; continue; }
        if (current) {
          current.hash = fnv(current.hash, tag);
          // The start tag and its MetadataEntry children are always kept; other children only within the length budget,
          // and when any is left out, a fingerprint of the whole element keeps a change in it visible.
          if (name === "MetadataEntry" || current.raw.length + tag.length <= maximumElementLength) current.raw += tag; else current.omitted++;
          if (!closing && name === "MetadataEntry") { const a = attributes(tag); if (a.key) current.meta[a.key] = a.value ?? ""; }
          if (closing && name === current.name) {
            const { hash, omitted, ...element } = current;
            if (omitted) element.raw += `<!-- 長さの上限のため子要素${omitted}件を省略（要素全体の指紋 ${hash.toString(16).padStart(16, "0")}） -->`;
            stop = onElement(element) === false; current = null;
          }
          continue;
        }
        if (closing) continue;
        if (name === "ExportDate") { stop = onElement({ name, attrs: attributes(tag), meta: {}, raw: tag }) === false; continue; }
        if (name !== "Record" && name !== "Workout") continue;
        if (!wanted.test(tag)) { if (!self) skipping = name; continue; }
        const element = { name, attrs: attributes(tag), meta: {}, raw: tag };
        if (self) stop = onElement(element) === false; else current = { ...element, hash: fnv(fnvBasis, tag), omitted: 0 };
      }
      buffer = buffer.slice(at);
      if (buffer.length > 4 * maximumElementLength) unreadable("XMLを読めません。ヘルスケアの書き出しを選んでください。");
    }
    if (!stop && (!root || !ended || stack.length || buffer.includes("<"))) broken();
  } finally { await reader.cancel().catch(() => {}); }
}

/** "2026-10-21 07:05:12 +0900" as epoch milliseconds and its offset in minutes. */
export function parseAppleDate(text: string): { ms: number; offset: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(text);
  if (!m) return unreadable(`日時を読めません：${text.slice(0, 40)}`);
  const offset = (m[7] === "-" ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]));
  const local = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19).replace("T", " ") !== text.slice(0, 19)) unreadable(`日時を読めません：${text.slice(0, 40)}`);
  return { ms: local - offset * minuteMs, offset };
}

/** The date the export was made, read from its ExportDate before any sample. Null when the file has none. */
export async function healthExportDate(source: HealthSource): Promise<{ at: string; offset: number; ms: number } | null> {
  let found: { at: string; offset: number; ms: number } | null = null;
  await scanElements(source, element => { if (element.name === "ExportDate" && element.attrs.value) { const d = parseAppleDate(element.attrs.value); found = { at: element.attrs.value, ...d }; } return false; });
  return found;
}

// ---------- Choosing and summarizing samples ----------

/** startText/endText: the instants as UTC ISO strings, so the identity does not change with the exporting phone's offset. */
interface Sample { type: HealthDataType; rawType: string; source: string; startText: string; endText: string; start: number; end: number; startOffset: number; endOffset: number; value: string | null; unit: string | null; zone: string | null; created: number | null; raw: string }
export interface HealthScanOptions { types: readonly HealthDataType[]; from: string; to: string; timezone: string }
/** nearbySleep: resolved sleep samples dated within 2 days outside the period, read only to find zones that disagree. */
export interface HealthScan { options: HealthScanOptions; exportDate: string | null; samples: Sample[]; nearbySleep: Sample[]; outOfPeriod: number }

const minuteOf = (ms: number) => Math.floor(ms / minuteMs);
/**
 * The local day a sample counts for: a step sample's day in the chosen timezone (steps are summed in it), a sleep sample's
 * night and any other sample's day in the zone it is read in (zoneFor), so the period and the stored date agree.
 */
function dayOf(sample: Sample, timezone: string) {
  const zone = sample.type === "step_count" ? timezone : zoneFor(sample, timezone) ?? timezone;
  if (sample.type !== "sleep") return localDateAt(minuteOf(sample.start), zone);
  const end = minuteOf(sample.end), day = localDateAt(end, zone), wall = end + offsetAt(end, zone);
  return ((wall % 1440) + 1440) % 1440 >= nightBoundaryMinutes ? addDays(day, 1) : day;
}
/** Reads the export once, keeping only samples of the chosen types whose day is in the period. */
export async function scanHealthExport(source: HealthSource, options: HealthScanOptions, progress?: (count: number) => void): Promise<HealthScan> {
  const timezone = canonicalTimezone(options.timezone), types = new Set(options.types), samples: Sample[] = [];
  let exportDate: string | null = null, outOfPeriod = 0, seen = 0;
  await scanElements(source, element => {
    if (element.name === "ExportDate") { exportDate = element.attrs.value ?? null; return; }
    const a = element.attrs, type = element.name === "Workout" ? "activity" : recordTypes[a.type ?? ""];
    if (!type || !types.has(type)) return;
    if (++seen % 5000 === 0) progress?.(seen);
    if (!a.startDate || !a.endDate || !a.sourceName) unreadable("開始・終了・作成元のないサンプルがあります。");
    const start = parseAppleDate(a.startDate), end = parseAppleDate(a.endDate);
    if (end.ms < start.ms) unreadable("終了が開始より前のサンプルがあります。");
    const sample: Sample = { type, rawType: element.name === "Workout" ? a.workoutActivityType ?? "" : a.type!, source: a.sourceName, startText: new Date(start.ms).toISOString(), endText: new Date(end.ms).toISOString(), start: start.ms, end: end.ms,
      startOffset: start.offset, endOffset: end.offset, value: a.value ?? null, unit: a.unit ?? null, zone: element.meta.HKTimeZone ?? null, created: a.creationDate ? parseAppleDate(a.creationDate).ms : null, raw: element.raw };
    // Repeats of one interval can be dated a day apart in their zones: keep a margin, resolve them, then apply the period.
    const day = dayOf(sample, timezone);
    if (day < addDays(options.from, -2) || day > addDays(options.to, 2)) { outOfPeriod++; return; }
    samples.push(sample);
  });
  const inPeriod = (s: Sample) => { const day = dayOf(s, timezone); return day >= options.from && day <= options.to; };
  const resolved = distinct(samples, inPeriod), kept = resolved.filter(inPeriod);
  return { options: { ...options, timezone }, exportDate, samples: kept, nearbySleep: resolved.filter(s => s.type === "sleep" && !inPeriod(s)), outOfPeriod: outOfPeriod + samples.length - kept.length };
}

export interface HealthRow { data_type: HealthDataType; external_id: string; raw: string; observed_on: string; candidate: IngestionCandidate | null; note: string | null }
export interface HealthCoverage { data_type: HealthDataType; from_date: string; to_date: string; state: "success" | "partial"; timezone: string; source_label: string | null; sample_count: number }
export interface HealthRows {
  rows: HealthRow[]; coverage: HealthCoverage[];
  /** Per type: samples read, rows with a candidate, rows left waiting for the owner. */
  counts: Record<HealthDataType, { samples: number; candidates: number; waiting: number }>;
  /** Each step source with its days and total, to choose the one whose daily totals become measurements. */
  stepSources: { source: string; days: number; total: number }[];
}

/**
 * The zone a sample is read in. With its own HKTimeZone, that zone, keeping the instant written: a real export (2026-11-03)
 * wrote samples recorded in Europe/Madrid with the exporting phone's offset (+0900), so the written offset is the export's,
 * not the sample's (owner's decision, 2026-11-03). Without one, the chosen zone, only when the written offsets agree with it
 * at those instants. Null (the sample waits for the owner) when they disagree or the zone is not a known one.
 */
function zoneFor(sample: Sample, timezone: string): string | null {
  if (sample.zone !== null) { try { return canonicalTimezone(sample.zone); } catch { return null; } }
  return offsetAt(minuteOf(sample.start), timezone) === sample.startOffset && offsetAt(minuteOf(sample.end), timezone) === sample.endOffset ? timezone : null;
}
/** FNV-1a (64-bit) of every sample, so a shortened raw text still differs when any sample, kept or left out, differs. */
const fingerprint = (texts: string[]) => texts.reduce((h, text) => fnv(h, `${text}\n`), fnvBasis).toString(16).padStart(16, "0");
const byTime = (a: Sample, b: Sample) => a.start - b.start || a.end - b.end || (a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0);
const joinRaw = (unordered: Sample[]) => {
  const samples = [...unordered].sort(byTime);
  let raw = "";
  for (const [i, s] of samples.entries()) { if (raw.length + s.raw.length + 1 > maximumRawLength - 200) return `${raw}\n…ほか${samples.length - i}件のサンプルは長さの上限のため省略（全${samples.length}件の指紋 ${fingerprint(samples.map(x => x.raw))}）`; raw += (raw ? "\n" : "") + s.raw; }
  return raw;
};
const decimals3 = (value: number) => Math.round(value * 1000) / 1000;
/** A quantity in the unit LP2 stores, or null when its unit is not one we convert. */
function measured(sample: Sample): { metric: "body_weight" | "body_temperature" | "resting_heart_rate"; value: number; unit: "kg" | "celsius" | "bpm" } | null {
  const value = Number(sample.value);
  if (!sample.value || !Number.isFinite(value) || value <= 0) return null;
  if (sample.type === "body_weight") { const kg = sample.unit === "kg" ? value : sample.unit === "lb" ? value * 0.45359237 : sample.unit === "g" ? value / 1000 : null; return kg === null || decimals3(kg) <= 0 || kg > 1000 ? null : { metric: "body_weight", value: decimals3(kg), unit: "kg" }; }
  if (sample.type === "body_temperature") { const c = sample.unit === "degC" ? value : sample.unit === "degF" ? (value - 32) * 5 / 9 : null; return c === null || decimals3(c) <= 0 || c > 100 ? null : { metric: "body_temperature", value: decimals3(c), unit: "celsius" }; }
  if (sample.type === "resting_heart_rate") { const bpm = sample.unit === "count/min" ? Math.round(value) : null; return bpm === null || bpm < 1 || bpm > 500 ? null : { metric: "resting_heart_rate", value: bpm, unit: "bpm" }; }
  return null;
}
const union = (segments: [number, number][]) => {
  let total = 0, until = -Infinity;
  for (const [start, end] of [...segments].sort((a, b) => a[0] - b[0])) { if (end <= until) continue; total += end - Math.max(start, until); until = end; }
  return total;
};

/**
 * One sample per identity (type, source, start, end). A repeat counts once. When repeats differ, the one written last (its
 * creationDate) is used and the others are kept in its raw text (owner's decision, 2026-11-03: a real export had step
 * samples written twice for one interval); repeats that differ with no later one cannot be told apart and refuse the file.
 */
function distinct(samples: Sample[], matters: (s: Sample) => boolean = () => true): Sample[] {
  const seen = new Map<string, Sample[]>();
  for (const s of samples) { const id = JSON.stringify([s.rawType, s.source, s.startText, s.endText]); seen.set(id, [...seen.get(id) ?? [], s]); }
  return [...seen.values()].flatMap(group => {
    const kinds = [...new Map(group.map(s => [s.raw, s])).values()];
    if (kinds.length === 1) return [kinds[0]];
    const ordered = [...kinds].sort((a, b) => (b.created ?? -Infinity) - (a.created ?? -Infinity) || (a.raw < b.raw ? -1 : 1)), [latest, next] = ordered;
    if (latest.created === null || latest.created === next.created) {
      // Repeats that cannot be told apart refuse the file only when one of them could be dated in the period read.
      if (group.some(matters)) unreadable("種類・作成元・開始・終了が同じで内容の違うサンプルがあり、見分けられません。");
      return [];
    }
    return [{ ...latest, raw: [latest.raw, "<!-- 同じ区間の先に書かれたサンプル（使っていない） -->", ...ordered.slice(1).map(s => s.raw)].join("\n") }];
  });
}
/** Each step source with its days and total, to choose the one whose daily totals become measurements. */
export function healthStepSources(scan: HealthScan): HealthRows["stepSources"] {
  const timezone = scan.options.timezone, steps = distinct(scan.samples.filter(s => s.type === "step_count")), sources = new Map<string, Sample[]>();
  for (const s of steps) sources.set(s.source, [...sources.get(s.source) ?? [], s]);
  return [...sources.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([source, list]) => ({ source, days: new Set(list.map(s => dayOf(s, timezone))).size, total: Math.round(list.reduce((sum, s) => sum + (Number(s.value) || 0), 0)) }));
}
/**
 * The rows to receive: one per night of sleep, per day of the chosen step source, per measurement and per workout. A sample
 * with no zone it can be read in leaves its row without a candidate, waiting for the owner; nothing is recorded as 0.
 */
export function healthRows(scan: HealthScan, stepSource: string | null): HealthRows {
  const { timezone, from, to, types } = scan.options, rows: HealthRow[] = [], samples = distinct(scan.samples);
  const counts = Object.fromEntries(healthDataTypes.map(t => [t, { samples: 0, candidates: 0, waiting: 0 }])) as HealthRows["counts"];
  const push = (row: HealthRow) => { rows.push(row); counts[row.data_type][row.candidate ? "candidates" : "waiting"]++; };
  for (const s of samples) counts[s.type].samples++;
  const byType = (type: HealthDataType) => samples.filter(s => s.type === type);
  const group = (samples: Sample[], key: (s: Sample) => string) => { const map = new Map<string, Sample[]>(); for (const s of samples) map.set(key(s), [...map.get(key(s)) ?? [], s]); return [...map.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1); };

  // Overlapping sleep read in different zones can be dated on different nights, one of them just outside the period.
  const sleeps = byType("sleep").sort(byTime), around = [...sleeps, ...scan.nearbySleep ?? []].sort(byTime), conflicted = new Set<string>();
  for (const [i, a] of around.entries()) for (let j = i + 1; j < around.length && around[j].start < a.end; j++)
    if (zoneFor(a, timezone) !== zoneFor(around[j], timezone)) { conflicted.add(dayOf(a, timezone)); conflicted.add(dayOf(around[j], timezone)); }
  for (const [night, nightly] of group(sleeps, s => dayOf(s, timezone))) {
    const asleep = nightly.filter(s => asleepValues.has(s.value ?? "")), beds = nightly.filter(s => s.value === inBed);
    if (!asleep.length && !beds.length) continue;
    // A night is read in its samples' zone (Europe/Madrid on a trip); one with samples of different or unknown zones waits.
    const raw = joinRaw(nightly), id = JSON.stringify(["sleep", night]), zones = new Set(nightly.map(s => zoneFor(s, timezone))), zone = zones.size === 1 && !conflicted.has(night) ? [...zones][0] : null;
    const minutes = asleep.length ? Math.round(union(asleep.map(s => [s.start, s.end])) / minuteMs) : null;
    let bed: Extract<IngestionCandidate, { kind: "sleep" }>["content"]["bed"] = null, bedNote: string | null = null;
    if (beds.length) {
      const start = minuteOf(Math.min(...beds.map(s => s.start))), end = Math.max(start + 1, minuteOf(Math.max(...beds.map(s => s.end))));
      // A sleep date is the day its bed interval ends (the owner's rule); an evening's in-bed time ends the day before.
      if (zone && localDateAt(end, zone) !== night) bedNote = "就床区間が睡眠日（起きた日）に終わらないため、確認してください。";
      else if (end - start > 1440) bedNote = "就床区間が24時間を超えます。";
      else if (zone) bed = { kind: "interval", start: formatZonedMinute(start, zone), end: formatZonedMinute(end, zone), timezone: zone };
    }
    const note = zones.has(null) ? "時差が選んだタイムゾーンと合わないサンプルがあります。" : !zone ? "1つの夜に、またはその夜と重なるサンプルに、タイムゾーンの違うものがあります。" : bedNote ?? (minutes !== null && minutes > 1440 ? "睡眠時間が24時間を超えます。" : minutes === 0 && !bed ? "睡眠時間が0分です。" : null);
    push({ data_type: "sleep", external_id: id, raw, observed_on: night, note,
      candidate: note || !zone ? null : { kind: "sleep", content: { sleep_date: night, timezone: zone, sleep_minutes: minutes, quality: null, note: null, bed } } });
  }

  const steps = byType("step_count"), stepSources = healthStepSources(scan);
  for (const [day, daily] of group(steps.filter(s => s.source === stepSource), s => dayOf(s, timezone))) {
    const total = Math.round(daily.reduce((sum, s) => sum + (Number(s.value) || 0), 0)), off = daily.some(s => zoneFor(s, timezone) === null);
    if (total < 1) continue;
    const note = off ? "時差が選んだタイムゾーンと合わないサンプルがあります。" : daily.some(s => s.unit !== "count") ? "歩数の単位を読めません。" : total > 1000000 ? "歩数が多すぎます。" : null;
    push({ data_type: "step_count", external_id: JSON.stringify(["steps", stepSource, day]), raw: joinRaw(daily), observed_on: day, note,
      candidate: note ? null : { kind: "measurement", content: { measured_on: day, measured_at: null, timezone, metric: "step_count", value: total, unit: "steps", method: "device", source_label: stepSource!.slice(0, 200), note: null } } });
  }

  const single = new Map<string, HealthRow>();
  for (const s of samples.filter(s => s.type === "body_weight" || s.type === "body_temperature" || s.type === "resting_heart_rate" || s.type === "activity")) {
    const id = JSON.stringify(s.type === "activity" ? ["workout", s.rawType, s.source, s.startText, s.endText] : [s.rawType, s.source, s.startText, s.endText]);
    const zone = zoneFor(s, timezone), startMinute = minuteOf(s.start), day = localDateAt(startMinute, zone ?? timezone);
    let candidate: IngestionCandidate | null = null, note: string | null = zone ? null : "時差が選んだタイムゾーンと合わないサンプルです。";
    if (zone && s.type === "activity") {
      const end = Math.max(startMinute + 1, minuteOf(s.end)), name = s.rawType.replace(/^HKWorkoutActivityType/, "");
      if (end - startMinute > 31 * 1440) note = "ワークアウトが31日を超えます。";
      else candidate = { kind: "activity", content: { title: workoutNames[name] ?? `ワークアウト（${name || "種類不明"}）`, activity_kind: "generic", time: { kind: "interval", start: formatZonedMinute(startMinute, zone), end: formatZonedMinute(end, zone), timezone: zone }, domains: ["exercise"] } };
    } else if (zone) {
      const m = measured(s);
      if (!m) note = "値または単位を読めません。";
      else candidate = { kind: "measurement", content: { measured_on: day, measured_at: formatZonedMinute(startMinute, zone), timezone: zone, ...m, method: "device", source_label: s.source.slice(0, 200), note: null } };
    }
    single.set(id, { data_type: s.type, external_id: id, raw: s.raw, observed_on: day, candidate, note });
  }
  for (const row of [...single.values()].sort((a, b) => a.observed_on < b.observed_on ? -1 : a.observed_on > b.observed_on ? 1 : 0)) push(row);

  const exportDay = scan.exportDate ? localDateAt(minuteOf(parseAppleDate(scan.exportDate).ms), timezone) : null;
  const coverage = types.map(type => ({ data_type: type, from_date: from, to_date: to, state: exportDay !== null && to >= exportDay ? "partial" as const : "success" as const, timezone,
    source_label: type === "step_count" ? stepSource : null, sample_count: type === "step_count" ? steps.filter(s => s.source === stepSource).length : counts[type].samples }));
  return { rows, coverage, counts, stepSources };
}
