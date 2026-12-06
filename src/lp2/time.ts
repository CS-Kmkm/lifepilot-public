import { DomainError } from "../contracts/domain";
import type { ActivityKind, Domain, RecordRef } from "./types";

// All instants are whole UTC epoch minutes. The bounds keep every IANA offset a
// whole number of minutes (some zones used second offsets until 1972).
export const minuteMs = 60_000;
export const minimumInstant = Date.UTC(1980, 0, 1) / minuteMs;
export const maximumInstant = Date.UTC(2200, 0, 1) / minuteMs;
export const minimumLocalDate = "1980-01-01";
export const maximumLocalDate = "2199-12-31";
export const maximumIntervalMinutes = 31 * 1440;
export const maximumDurationMinutes = 1440;
export const maximumPeriodDays = 366;

const invalid = (code: string, message: string): never => { throw new DomainError(code, message, 422); };
const unsupported = () => invalid("unsupported_timezone", "このタイムゾーンの暦日境界を確定できません。別のタイムゾーンか期間を指定してください。");
export const zoneNamePattern = "^[A-Za-z][A-Za-z0-9_+/-]{0,63}$";
const zoneName = new RegExp(zoneNamePattern);
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Resolve an IANA name to the runtime's canonical spelling; offset-only names are not time zones. */
export function canonicalTimezone(value: string): string {
  if (typeof value !== "string" || !zoneName.test(value)) invalid("invalid_timezone", "有効なIANAタイムゾーン名を指定してください。");
  let resolved = "";
  try { resolved = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone; }
  catch { invalid("invalid_timezone", "有効なIANAタイムゾーン名を指定してください。"); }
  if (!zoneName.test(resolved)) invalid("invalid_timezone", "有効なIANAタイムゾーン名を指定してください。");
  return resolved;
}
function formatter(timezone: string) {
  let value = formatters.get(timezone);
  if (!value) {
    // A stored zone this runtime cannot resolve is refused explicitly, never surfaced as a retryable 503.
    try { value = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }); }
    catch { return unsupported(); }
    formatters.set(timezone, value);
  }
  return value;
}
function wall(minute: number, timezone: string) {
  const p = Object.fromEntries(formatter(timezone).formatToParts(new Date(minute * minuteMs)).filter(x => x.type !== "literal").map(x => [x.type, Number(x.value)]));
  return { year: p.year, month: p.month, day: p.day, epochMs: Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) };
}
const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/** UTC offset in minutes at an instant; second offsets are refused rather than rounded. */
export function offsetAt(minute: number, timezone: string): number {
  const offset = wall(minute, timezone).epochMs - minute * minuteMs;
  if (offset % minuteMs !== 0) unsupported();
  return offset / minuteMs;
}
export function localDateAt(minute: number, timezone: string): string {
  const p = wall(minute, timezone);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}
export function dateToMinute(date: string): number {
  const epoch = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(epoch) || new Date(epoch).toISOString().slice(0, 10) !== date) invalid("invalid_date", "有効な日付を指定してください。");
  return epoch / minuteMs;
}
export function addDays(date: string, days: number): string { return new Date((dateToMinute(date) + days * 1440) * minuteMs).toISOString().slice(0, 10); }
export function checkLocalDate(date: string): string {
  dateToMinute(date);
  if (date < minimumLocalDate || date > maximumLocalDate) invalid("invalid_time_range", "日付は1980-01-01から2199-12-31の範囲で指定してください。");
  return date;
}

/**
 * Parse a local wall time carrying an explicit offset. The offset must be the
 * zone's actual offset at that instant: it selects between repeated fall-back
 * times and rejects nonexistent spring-forward times or mistaken offsets.
 */
export function parseZonedMinute(text: string, timezone: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(text);
  if (!match) return invalid("invalid_time", "日時は2026-10-14T20:00:00+09:00の形式で、時差を付けて指定してください。");
  const [, year, month, day, hour, minute, second, fraction, zone, sign, offsetHour, offsetMinute] = match;
  if ((second !== undefined && second !== "00") || (fraction !== undefined && /[1-9]/.test(fraction))) invalid("invalid_time", "時刻は分単位で指定してください。");
  dateToMinute(`${year}-${month}-${day}`);
  if (Number(hour) > 23 || Number(minute) > 59 || (zone !== "Z" && (Number(offsetHour) > 23 || Number(offsetMinute) > 59))) invalid("invalid_time", "時刻または時差を確認してください。");
  const offset = zone === "Z" ? 0 : (sign === "-" ? -1 : 1) * (Number(offsetHour) * 60 + Number(offsetMinute));
  const instant = dateToMinute(`${year}-${month}-${day}`) + Number(hour) * 60 + Number(minute) - offset;
  if (instant < minimumInstant || instant > maximumInstant) invalid("invalid_time_range", "日時は1980年から2199年の範囲で指定してください。");
  if (offsetAt(instant, timezone) !== offset) invalid("inconsistent_offset", "時差が指定したタイムゾーンと一致しないか、存在しない現地時刻です。");
  return instant;
}
/**
 * The instants whose local wall time in the zone is `date` `time` (HH:MM), ascending: none for a time skipped by a
 * spring-forward change, two for a time repeated by a fall-back change. Every offset in effect within a day of the
 * wall time is tried, so any transition that can affect it is seen.
 */
export function localWallMinutes(date: string, time: string, timezone: string): number[] {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return invalid("invalid_time", "時刻はHH:MMの形式で指定してください。");
  const local = dateToMinute(date) + Number(match[1]) * 60 + Number(match[2]);
  const offsets = new Set([offsetAt(local - 1440, timezone), offsetAt(local, timezone), offsetAt(local + 1440, timezone)]);
  const found = new Set<number>();
  for (const offset of offsets) {
    const instant = local - offset;
    if (instant >= minimumInstant && instant <= maximumInstant && offsetAt(instant, timezone) === offset) found.add(instant);
  }
  return [...found].sort((a, b) => a - b);
}
/** Local wall time of an instant with the zone's actual offset at that instant. */
export function formatZonedMinute(minute: number, timezone: string): string {
  const offset = offsetAt(minute, timezone);
  const local = new Date((minute + offset) * minuteMs).toISOString().slice(0, 16);
  const absolute = Math.abs(offset);
  return `${local}:00${offset < 0 ? "-" : "+"}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

/**
 * Refuse spans where the local date runs backwards, e.g. America/St_Johns
 * 2010-11-07 00:01 NDT -> 2010-11-06 23:01 NST. A date can only go back when the
 * offset decreases, so each decrease found by sampling is bisected and checked.
 */
function assertMonotonicDates(from: number, to: number, timezone: string) {
  const step = 30;
  let previous = from, previousOffset = offsetAt(from, timezone);
  while (previous < to) {
    const minute = Math.min(previous + step, to), offset = offsetAt(minute, timezone);
    if (offset < previousOffset) {
      let low = previous, high = minute;
      while (high - low > 1) { const middle = Math.floor((low + high) / 2); if (offsetAt(middle, timezone) === previousOffset) low = middle; else high = middle; }
      if (localDateAt(high, timezone) < localDateAt(low, timezone)) unsupported();
    }
    previous = minute; previousOffset = offset;
  }
}
/** First whole minute whose local date is on or after the given date; callers ensure dates are monotonic. */
export function startOfLocalDay(date: string, timezone: string): number {
  const base = dateToMinute(date);
  let low = base - 26 * 60, high = base + 26 * 60;
  if (!(localDateAt(low, timezone) < date && localDateAt(high, timezone) >= date)) unsupported();
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (localDateAt(middle, timezone) >= date) high = middle; else low = middle;
  }
  return high;
}
export interface DayWindow { date: string; start: number; end: number }
/** Calendar-day windows [start,end) in the display zone; a skipped date has an empty window. */
export function dayWindows(from: string, to: string, timezone: string): DayWindow[] {
  assertMonotonicDates(dateToMinute(from) - 26 * 60, dateToMinute(addDays(to, 1)) + 26 * 60, timezone);
  const dates: string[] = [];
  for (let date = from; date <= addDays(to, 1); date = addDays(date, 1)) dates.push(date);
  const starts = dates.map(date => startOfLocalDay(date, timezone));
  const windows = dates.slice(0, -1).map((date, index) => ({ date, start: starts[index], end: starts[index + 1] }));
  for (const window of windows) {
    if (window.start > window.end) unsupported();
    if (window.start < window.end) {
      offsetAt(window.start, timezone); offsetAt(window.end - 1, timezone);
      if (localDateAt(window.start, timezone) !== window.date || localDateAt(window.end - 1, timezone) !== window.date) unsupported();
    }
  }
  return windows;
}

type Segment = readonly [number, number];
/** Length of the union of half-open minute segments. */
export function unionMinutes(segments: readonly Segment[]): number {
  const sorted = [...segments].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0, start = 0, end = Number.NEGATIVE_INFINITY;
  for (const [s, e] of sorted) {
    if (s > end) { if (end > start) total += end - start; start = s; end = e; }
    else if (e > end) end = e;
  }
  if (end > start) total += end - start;
  return total;
}

export interface TimeExclusions { cancelled: number; not_user_confirmed: number }
/**
 * The one inclusion rule for time totals: only active, user-confirmed records count; others are
 * tallied by reason. Estimated or observed time is never presented as confirmed time.
 */
export function countsAsConfirmed(row: { status: string; certainty: string }, excluded: TimeExclusions): boolean {
  if (row.status !== "active") { excluded.cancelled++; return false; }
  if (row.certainty !== "user_confirmed") { excluded.not_user_confirmed++; return false; }
  return true;
}
export interface TimedActivity {
  id: string; revision: number; status: string; certainty: string; activity_kind: ActivityKind; time_kind: "interval" | "duration" | "unknown";
  start: number | null; end: number | null; local_date: string | null; duration_minutes: number | null; domains: Domain[];
}
type DomainMinutes = Partial<Record<Domain, number>>;
export interface TimeTotals {
  recorded_count: number; interval_union_minutes: number; interval_domain_minutes: DomainMinutes; interval_unclassified_minutes: number;
  bed_interval_minutes: number; duration_only_minutes: number; duration_only_domain_minutes: DomainMinutes; duration_only_unclassified_minutes: number;
  unknown_time_count: number; unknown_time_domain_counts: DomainMinutes; unknown_time_unclassified_count: number;
}
export interface OverlapGroup { activity_ids: string[]; start: string; end: string; overlap_minutes: number }
/** Minutes covered by at least two of the intervals; ends sort before starts so touching intervals add nothing. */
function coveredTwice(intervals: readonly { start: number; end: number }[]): number {
  const events = intervals.flatMap(i => [[i.start, 1], [i.end, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let depth = 0, previous = 0, covered = 0;
  for (const [minute, change] of events) { if (depth >= 2) covered += minute - previous; depth += change; previous = minute; }
  return covered;
}
const add = (target: DomainMinutes, domain: Domain, value: number) => { target[domain] = (target[domain] ?? 0) + value; };
const emptyTotals = (): TimeTotals => ({ recorded_count: 0, interval_union_minutes: 0, interval_domain_minutes: {}, interval_unclassified_minutes: 0, bed_interval_minutes: 0, duration_only_minutes: 0, duration_only_domain_minutes: {}, duration_only_unclassified_minutes: 0, unknown_time_count: 0, unknown_time_domain_counts: {}, unknown_time_unclassified_count: 0 });

/**
 * Pure time aggregation over Activities already narrowed to a period. Overall
 * time is the union of intervals, each Domain is its own union (involvement,
 * not additive), duration-only minutes and unknown-time counts stay separate.
 * Only active, user-confirmed records count; the rest are reported as excluded.
 */
export function summarizeTime(rows: readonly TimedActivity[], windows: readonly DayWindow[], timezone: string, filter: readonly Domain[] | null, recordType: "activity" | "schedule" = "activity") {
  if (!windows.length) throw new Error("LP2 summary requires at least one day window");
  const periodStart = windows[0].start, periodEnd = windows[windows.length - 1].end;
  const index = new Map(windows.map((window, position) => [window.date, position]));
  const days = windows.map(() => ({ all: [] as Segment[], unclassified: [] as Segment[], bed: [] as Segment[], domains: new Map<Domain, Segment[]>(), records: new Set<string>(), totals: emptyTotals() }));
  const included: TimedActivity[] = [], intervals: { id: string; start: number; end: number }[] = [];
  const excluded: TimeExclusions = { cancelled: 0, not_user_confirmed: 0 };
  const counted = (row: TimedActivity) => countsAsConfirmed(row, excluded);
  for (const row of rows) {
    const domains = filter ? row.domains.filter(domain => filter.includes(domain)) : row.domains;
    if (filter && !domains.length) continue;
    let touched = false;
    if (row.time_kind === "interval" && row.start !== null && row.end !== null) {
      const start = Math.max(row.start, periodStart), end = Math.min(row.end, periodEnd);
      if (start >= end || !counted(row)) continue;
      intervals.push({ id: row.id, start, end });
      let low = 0, high = windows.length - 1;
      while (low < high) { const middle = (low + high) >> 1; if (windows[middle].end > start) high = middle; else low = middle + 1; }
      for (let position = low; position < windows.length && windows[position].start < end; position++) {
        const segment: Segment = [Math.max(start, windows[position].start), Math.min(end, windows[position].end)];
        if (segment[0] >= segment[1]) continue;
        const day = days[position]; touched = true; day.records.add(row.id); day.all.push(segment);
        if (row.activity_kind === "bed_interval") day.bed.push(segment);
        if (!domains.length) day.unclassified.push(segment);
        for (const domain of domains) { const list = day.domains.get(domain); if (list) list.push(segment); else day.domains.set(domain, [segment]); }
      }
    } else if (row.local_date !== null && index.has(row.local_date)) {
      if (!counted(row)) continue;
      const day = days[index.get(row.local_date)!]; touched = true; day.records.add(row.id);
      if (row.time_kind === "duration") {
        const minutes = row.duration_minutes ?? 0;
        day.totals.duration_only_minutes += minutes;
        if (!domains.length) day.totals.duration_only_unclassified_minutes += minutes;
        for (const domain of domains) add(day.totals.duration_only_domain_minutes, domain, minutes);
      } else if (row.time_kind === "unknown") {
        day.totals.unknown_time_count++;
        if (!domains.length) day.totals.unknown_time_unclassified_count++;
        for (const domain of domains) add(day.totals.unknown_time_domain_counts, domain, 1);
      }
    }
    if (touched) included.push(row);
  }
  const totals = emptyTotals();
  totals.recorded_count = included.length;
  const output = windows.map((window, position) => {
    const day = days[position], result = day.totals;
    result.recorded_count = day.records.size;
    result.interval_union_minutes = unionMinutes(day.all);
    result.interval_unclassified_minutes = unionMinutes(day.unclassified);
    result.bed_interval_minutes = unionMinutes(day.bed);
    for (const [domain, segments] of [...day.domains].sort(([a], [b]) => a < b ? -1 : 1)) result.interval_domain_minutes[domain] = unionMinutes(segments);
    // Day windows are disjoint, so every daily series sums to the period; recorded_count is per record instead.
    for (const [key, value] of Object.entries(result) as [keyof TimeTotals, number | DomainMinutes][]) {
      if (key === "recorded_count") continue;
      if (typeof value === "number") (totals[key] as number) += value;
      else for (const [domain, minutes] of Object.entries(value) as [Domain, number][]) add(totals[key] as DomainMinutes, domain, minutes);
    }
    return { date: window.date, ...result };
  });
  // Overlapping interval records are reported, never merged: reconciliation decides adoption.
  const overlaps: OverlapGroup[] = [];
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end || (a.id < b.id ? -1 : 1));
  for (let position = 0; position < sorted.length;) {
    const group = [sorted[position]]; let end = sorted[position].end;
    while (++position < sorted.length && sorted[position].start < end) { group.push(sorted[position]); end = Math.max(end, sorted[position].end); }
    if (group.length > 1) overlaps.push({ activity_ids: group.map(item => item.id), start: formatZonedMinute(group[0].start, timezone), end: formatZonedMinute(end, timezone), overlap_minutes: coveredTwice(group) });
  }
  const records: RecordRef[] = included.map(row => ({ type: recordType, id: row.id, revision: row.revision })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { totals, days: output, overlaps, excluded, records };
}
