import { diaryExtractionVersion, validateDiaryExtraction, type DiaryExtraction } from "../contracts/lp2-diary-extraction";
import { diaryAttributeVocabulary, normalizeDiaryValue } from "./diary-extraction";
import {
  addDays,
  canonicalTimezone,
  dateToMinute,
  formatZonedMinute,
  localDateAt,
  localWallMinutes,
  maximumDurationMinutes,
  maximumLocalDate,
  minimumLocalDate,
  minuteMs,
  offsetAt,
} from "./time";

/**
 * #230 C03: deterministic resolution and verification of dates, times, durations, quantities, units, and JPY amounts
 * on top of a validated C01/C02 diary extraction. Pure and synchronous: never reads wall-clock time, never performs
 * I/O, never mutates the input extraction, and never guesses through ambiguous expressions.
 */
export const diaryResolutionVersion = "lifepilot.diary-resolution/v1";
export const diaryResolverVersion = "diary-resolution/v1";

type Output = DiaryExtraction["output"];
type Event = Output["events"][number];
type Attribute = Event["attributes"][number];
type SupportedType = Exclude<Event["classification"]["type"], "unsupported">;
type ValueKind = "text" | "date" | "time" | "minutes" | "quantity" | "yen" | "number" | "meal_slot";

export interface Span {
  start: number;
  end: number;
  quote: string;
}

export type ConfirmationReason =
  | "approximate"
  | "range"
  | "vague"
  | "ambiguous_relative"
  | "unparsed_expression"
  | "yearless_date"
  | "no_anchor"
  | "anchor_weekday_mismatch"
  | "late_night_observation"
  | "conflicting_evidence"
  | "conflict_with_evidence"
  | "depends_on_unresolved"
  | "out_of_range"
  | "unit_conflict"
  | "non_jpy_currency"
  | "non_integer_amount"
  | "ambiguous_unit";

export type EventCheck =
  | "interval_conflict"
  | "duration_mismatch"
  | "zero_length_interval"
  | "long_interval"
  | "nonexistent_local_time"
  | "ambiguous_local_time";

export interface DateAnchor {
  date: string;
  kind: "written" | "observed";
  evidence: Span[];
}

export interface ResolvedAttribute {
  attribute_index: number;
  name: string;
  original: { certainty: "explicit" | "inferred" | "unknown"; value: string | number | boolean | null };
  status: "verified" | "kept" | "resolved" | "needs_confirmation" | "withheld_derived";
  value: string | number | boolean | null;
  evidence: Span[];
  rule: string | null;
  anchor: DateAnchor | null;
  reasons: ConfirmationReason[];
}

export type DerivedValue =
  | { name: "duration_minutes"; value: number; basis: "interval" | "wall_clock"; from: string[]; evidence: Span[] }
  | { name: "end_local_date"; value: string; basis: "cross_midnight" | "same_day"; from: string[]; evidence: Span[] }
  | { name: "start_at" | "end_at"; value: string; basis: "zoned"; from: string[]; evidence: Span[] }
  | {
      name: "quantity_normalized";
      value: { amount: number; unit: "g" | "ml" | "m" | "kcal" | string; dimension: "mass" | "volume" | "length" | "energy" | "count" };
      basis: "unit_table";
      from: string[];
      evidence: Span[];
    }
  | { name: "tax_basis"; value: "included" | "excluded"; basis: "yen_pattern"; from: string[]; evidence: Span[] };

export interface WrittenDate {
  date: string | null;
  evidence: Span;
  weekday_mismatch: boolean;
}

export interface DiaryEventResolution {
  event_id: string;
  anchor: DateAnchor | null;
  attributes: ResolvedAttribute[];
  derived: DerivedValue[];
  checks: EventCheck[];
  needs_confirmation: boolean;
}

export interface DiaryResolution {
  schema: typeof diaryResolutionVersion;
  resolver_version: typeof diaryResolverVersion;
  extraction: DiaryExtraction;
  written_dates: WrittenDate[];
  events: DiaryEventResolution[];
}

const LATE_NIGHT_CUTOFF_MINUTES = 4 * 60;
const WEEKDAYS = "日月火水木金土";

const cloneSpan = (span: Span): Span => ({ start: span.start, end: span.end, quote: span.quote });
const cloneSpans = (spans: readonly Span[]): Span[] => spans.map(cloneSpan);
const cloneAnchor = (anchor: DateAnchor | null): DateAnchor | null =>
  anchor ? { date: anchor.date, kind: anchor.kind, evidence: cloneSpans(anchor.evidence) } : null;
const dedupe = <T>(items: readonly T[]): T[] => [...new Set(items)];
const pad2 = (n: number) => String(n).padStart(2, "0");
const signedOffset = (n: number) => (n > 0 ? `+${n}` : `${n}`);

function isValidLocalDateInRange(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  if (iso < minimumLocalDate || iso > maximumLocalDate) return null;
  return iso;
}

function isValidCalendarDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? iso : null;
}

function safeAddDays(date: string, days: number): string | null {
  if (!Number.isSafeInteger(days) || Math.abs(days) > 100_000) return null;
  const result = addDays(date, days);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result) || result < minimumLocalDate || result > maximumLocalDate) return null;
  return result;
}

function weekdayOf(date: string): string {
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
}

// ---------------------------------------------------------------------------
// Japanese number parsing
// ---------------------------------------------------------------------------

const KANJI_DIGITS: Record<string, number> = {
  "〇": 0, "零": 0, "一": 1, "壱": 1, "二": 2, "弐": 2, "三": 3, "参": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
};
const SMALL_UNITS: Record<string, number> = { "十": 10, "拾": 10, "百": 100, "千": 1000 };
const BIG_UNITS: Record<string, number> = { "万": 10_000, "萬": 10_000, "億": 100_000_000 };

const ARABIC_NUMBER_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const ARABIC_NONNEG_RE = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const KANJI_OR_MIXED_RE = /^[0-9,.〇零一二三四五六七八九壱弐参十拾百千万萬億]+$/;

/**
 * Parses an Arabic (with optional thousand commas/decimal), kanji, or mixed Japanese number
 * (e.g. "450", "1,280", "二", "千", "1万2千", "1.5万"). Returns null on malformed or ambiguous text.
 */
export function parseJaNumber(raw: string): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.normalize("NFKC").trim();
  if (!text) return null;

  if (ARABIC_NUMBER_RE.test(text)) {
    const n = Number(text.replace(/,/g, ""));
    return Number.isFinite(n) ? n : null;
  }

  if (!KANJI_OR_MIXED_RE.test(text)) return null;

  let total = 0;
  let section = 0;
  let current: number | null = null;
  let lastSmallUnit = Infinity;
  let lastBigUnit = Infinity;
  let consumedAny = false;

  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if ((ch >= "0" && ch <= "9") || ch === "," || ch === ".") {
      let end = i;
      while (end < text.length && ((text[end] >= "0" && text[end] <= "9") || text[end] === "," || text[end] === ".")) end++;
      const slice = text.slice(i, end);
      if (!ARABIC_NONNEG_RE.test(slice) || current !== null) return null;
      const val = Number(slice.replace(/,/g, ""));
      if (!Number.isFinite(val)) return null;
      current = val;
      consumedAny = true;
      i = end;
      continue;
    }

    if (ch in KANJI_DIGITS) {
      // Adjacent bare kanji digits (e.g. "二三" for "2~3") are ambiguous ranges, not multi-digit numbers.
      if (current !== null) return null;
      current = KANJI_DIGITS[ch];
      consumedAny = true;
      i++;
      continue;
    }

    if (ch in SMALL_UNITS) {
      const unit = SMALL_UNITS[ch];
      if (unit >= lastSmallUnit) return null;
      const factor = current === null ? 1 : current;
      section += factor * unit;
      current = null;
      lastSmallUnit = Number.isInteger(factor) ? unit : 0;
      consumedAny = true;
      i++;
      continue;
    }

    if (ch in BIG_UNITS) {
      const unit = BIG_UNITS[ch];
      if (unit >= lastBigUnit) return null;
      // Bare "万" / "億" without a leading quantity is not a definite number.
      if (section === 0 && current === null) return null;
      total += (section + (current ?? 0)) * unit;
      section = 0;
      current = null;
      lastSmallUnit = Infinity;
      lastBigUnit = unit;
      consumedAny = true;
      i++;
      continue;
    }

    return null;
  }

  if (!consumedAny) return null;
  const result = total + section + (current ?? 0);
  return Number.isFinite(result) ? Number(result.toPrecision(15)) : null;
}

// ---------------------------------------------------------------------------
// Written date scanning and anchor selection
// ---------------------------------------------------------------------------

// Matches YYYY年M月D日 or YYYY/M/D or YYYY-M-D or YYYY.M.D (ASCII or full-width digits) with optional weekday.
const WRITTEN_DATE_SCAN_RE =
  /(?<![0-9０-９])(?:([0-9０-９]{4})年([0-9０-９]{1,2})月([0-9０-９]{1,2})日|([0-9０-９]{4})([/／.-])([0-9０-９]{1,2})\5([0-9０-９]{1,2}))(?:[ \t]*[（(]([日月火水木金土])(?:曜日?)?[）)])?(?![0-9０-９])/gu;

function buildToCodePoint(text: string): number[] {
  const map: number[] = [];
  let unit = 0;
  let point = 0;
  for (const ch of text) {
    map[unit] = point;
    unit += ch.length;
    point++;
  }
  map[unit] = point;
  return map;
}

function scanWrittenDates(rawText: string): WrittenDate[] {
  const toCodePoint = buildToCodePoint(rawText);
  const results: WrittenDate[] = [];
  for (const match of rawText.matchAll(WRITTEN_DATE_SCAN_RE)) {
    const quote = match[0];
    const startUnit = match.index ?? 0;
    const endUnit = startUnit + quote.length;
    // Only header-shaped dates (line-initial with optional horizontal whitespace, ending at line/header boundary)
    // qualify as diary anchors; dates embedded in body prose (e.g. "2020年4月1日に入社した") must not hijack relative dates.
    const lineStart = rawText.lastIndexOf("\n", startUnit - 1) + 1;
    if (/[\p{L}\p{N}]/u.test(rawText.slice(lineStart, startUnit))) continue;
    const afterChar = endUnit < rawText.length ? rawText[endUnit] : "";
    if (afterChar !== "" && !/[\r\n \t:：】\]]/.test(afterChar)) continue;
    const start = toCodePoint[startUnit];
    const end = toCodePoint[endUnit];
    if (start === undefined || end === undefined) continue;

    const yearStr = (match[1] ?? match[4]).normalize("NFKC");
    const monthStr = (match[2] ?? match[6]).normalize("NFKC");
    const dayStr = (match[3] ?? match[7]).normalize("NFKC");
    const weekday = match[8];

    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    const iso = isValidLocalDateInRange(year, month, day);
    if (!iso) continue;

    const weekdayMismatch = weekday !== undefined && weekday !== weekdayOf(iso);
    results.push({
      date: weekdayMismatch ? null : iso,
      evidence: { start, end, quote },
      weekday_mismatch: weekdayMismatch,
    });
  }
  return results;
}

interface AnchorResolution {
  anchor: DateAnchor | null;
  failureReason: ConfirmationReason | null;
}

function selectEventAnchor(
  event: Event,
  writtenDates: readonly WrittenDate[],
  observedDate: string | null,
): AnchorResolution {
  if (writtenDates.length === 0) {
    if (!observedDate) return { anchor: null, failureReason: "out_of_range" };
    return { anchor: { date: observedDate, kind: "observed", evidence: [] }, failureReason: null };
  }

  const eventStart = Math.min(...event.evidence.map(span => span.start));
  const preceding = writtenDates.filter(w => w.evidence.end <= eventStart || w.evidence.start === eventStart);
  if (preceding.length === 0) return { anchor: null, failureReason: "no_anchor" };
  const chosen = preceding[preceding.length - 1];

  if (chosen.weekday_mismatch) return { anchor: null, failureReason: "anchor_weekday_mismatch" };
  if (!chosen.date) return { anchor: null, failureReason: "no_anchor" };
  return {
    anchor: { date: chosen.date, kind: "written", evidence: [cloneSpan(chosen.evidence)] },
    failureReason: null,
  };
}

// ---------------------------------------------------------------------------
// Date span parsing & resolution
// ---------------------------------------------------------------------------

const DEICTIC_DATES: Record<string, number> = {
  "今日": 0, "きょう": 0, "本日": 0, "今朝": 0, "けさ": 0, "今夜": 0, "今晩": 0,
  "昨日": -1, "きのう": -1, "昨夜": -1, "昨晩": -1, "ゆうべ": -1,
  "一昨日": -2, "おととい": -2, "おとつい": -2,
  "明日": 1, "あした": 1, "あす": 1, "明朝": 1, "明晩": 1,
  "明後日": 2, "あさって": 2,
};

const ANAPHORIC_DATES: Record<string, number> = {
  "翌日": 1, "次の日": 1, "翌朝": 1, "次の朝": 1, "翌晩": 1,
  "翌々日": 2,
  "前日": -1, "前の日": -1, "前夜": -1,
  "当日": 0, "同日": 0, "その日": 0,
};

const TIME_OF_DAY_SUFFIX_RE = /^(.*?)(?:の?(?:朝|昼|夕方|夕|夜|晩|午前|午後|中))$/u;
const RELATIVE_DAYS_RE = /^([0-9,〇零一二三四五六七八九壱弐参十拾百千万萬]+)\s*日(前|後)$/u;

const SPAN_WRITTEN_DATE_RE =
  /^(?:(\d{4})年(\d{1,2})月(\d{1,2})日|(\d{4})([/.-])(\d{1,2})\5(\d{1,2}))(?:[ \t]*[（(]([日月火水木金土])(?:曜日?)?[）)])?(?:の?(?:朝|昼|夕方|夕|夜|晩|午前|午後|中))?$/u;

const SPAN_YEARLESS_DATE_RE =
  /^(?:(\d{1,2})月(\d{1,2})日|(\d{1,2})\/(\d{1,2}))(?:[ \t]*[（(][日月火水木金土](?:曜日?)?[）)])?(?:の?(?:朝|昼|夕方|夕|夜|晩|午前|午後|中))?$/u;

const AMBIGUOUS_RELATIVE_WORDS = new Set([
  "今週", "来週", "再来週", "先週", "先々週",
  "今月", "来月", "先月", "今年", "来年", "去年", "昨年", "一昨年",
  "週末", "先週末", "今週末", "来週末", "平日", "連休",
  "先日", "この前", "この間", "こないだ", "最近", "近頃", "今度", "いつか", "そのうち",
  "しばらく前", "以前", "昔", "将来", "後日", "数日前", "数日後", "何日前", "何日後",
  "ちょっと前", "さっき", "先ほど",
]);

const WEEKDAY_EXPRESSION_RE = /^(?:(?:今週|来週|先週|次の|前の|今度の)の?)?[日月火水木金土](?:曜日?)?$/u;
const DATE_RANGE_RE = /(?:\d+|[一二三四五六七八九十]+)\s*[〜~～\-－–—から]\s*(?:\d+|[一二三四五六七八九十]+)\s*日(?:前|後)?/u;
const DATE_APPROX_RE = /(?:約|およそ|だいたい|くらい|ぐらい|ほど|程度|前後|頃|ごろ)/u;

function normalizeDateQuote(quote: string): string {
  return quote.normalize("NFKC").trim().replace(/[のはにもでへ、,。\s]+$/u, "");
}

type ParsedDateSpan =
  | { kind: "written"; date: string }
  | { kind: "deictic"; offset: number; rule: string }
  | { kind: "anaphoric"; offset: number; rule: string }
  | { kind: "error"; reason: ConfirmationReason }
  | { kind: "none" };

function parseDateSpan(quote: string): ParsedDateSpan {
  const norm = normalizeDateQuote(quote);
  if (!norm) return { kind: "none" };

  // 1. Written full date
  const written = SPAN_WRITTEN_DATE_RE.exec(norm);
  if (written) {
    const year = Number(written[1] ?? written[4]);
    const month = Number(written[2] ?? written[6]);
    const day = Number(written[3] ?? written[7]);
    const wd = written[8];
    const cal = isValidCalendarDate(year, month, day);
    if (!cal) return { kind: "error", reason: "unparsed_expression" };
    if (cal < minimumLocalDate || cal > maximumLocalDate) return { kind: "error", reason: "out_of_range" };
    if (wd !== undefined && wd !== weekdayOf(cal)) return { kind: "error", reason: "anchor_weekday_mismatch" };
    return { kind: "written", date: cal };
  }

  // 2. Yearless date (D3)
  const yearless = SPAN_YEARLESS_DATE_RE.exec(norm);
  if (yearless) {
    const month = Number(yearless[1] ?? yearless[3]);
    const day = Number(yearless[2] ?? yearless[4]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return { kind: "error", reason: "yearless_date" };
  }

  // 3. Exact lexicon (with optional time-of-day suffix)
  const lookupLexicon = (word: string): ParsedDateSpan | null => {
    if (word in DEICTIC_DATES) {
      const offset = DEICTIC_DATES[word];
      return { kind: "deictic", offset, rule: `relative_deictic:${signedOffset(offset)}` };
    }
    if (word in ANAPHORIC_DATES) {
      const offset = ANAPHORIC_DATES[word];
      return { kind: "anaphoric", offset, rule: `relative_anaphoric:${signedOffset(offset)}` };
    }
    return null;
  };

  const direct = lookupLexicon(norm);
  if (direct) return direct;

  const withTod = TIME_OF_DAY_SUFFIX_RE.exec(norm);
  if (withTod) {
    const base = withTod[1];
    const matched = lookupLexicon(base);
    if (matched) return matched;
  }

  // 4. N日前 / N日後 (check range/approximate first so "2〜3日前" and "約3日前" never resolve)
  if (DATE_RANGE_RE.test(norm)) return { kind: "error", reason: "range" };
  if (DATE_APPROX_RE.test(norm)) return { kind: "error", reason: "approximate" };

  const daysBase = withTod ? withTod[1] : norm;
  const relDays = RELATIVE_DAYS_RE.exec(daysBase);
  if (relDays) {
    const n = parseJaNumber(relDays[1]);
    if (n !== null && Number.isSafeInteger(n) && n > 0) {
      const offset = relDays[2] === "前" ? -n : n;
      return { kind: "deictic", offset, rule: `relative_days:${signedOffset(offset)}` };
    }
    return { kind: "error", reason: "ambiguous_relative" };
  }

  // 5. Ambiguous relative deny list & weekday expressions (D3)
  const ambCandidate = withTod ? withTod[1] : norm;
  if (AMBIGUOUS_RELATIVE_WORDS.has(norm) || AMBIGUOUS_RELATIVE_WORDS.has(ambCandidate)) {
    return { kind: "error", reason: "ambiguous_relative" };
  }
  if (WEEKDAY_EXPRESSION_RE.test(norm) || WEEKDAY_EXPRESSION_RE.test(ambCandidate)) {
    return { kind: "error", reason: "ambiguous_relative" };
  }

  // 6. Unparsed compound temporal expressions (e.g. "来月3日", "2週間前", "月末", "今年の5月3日", "3日")
  // must never silently pass through as `kept` when certainty is explicit/inferred.
  if (/[年月週日曜末初旬前後昨翌今来先]/u.test(norm)) {
    return { kind: "error", reason: "unparsed_expression" };
  }

  return { kind: "none" };
}

interface ResolvedDateSpanOutcome {
  date?: string;
  rule?: string;
  anchor?: DateAnchor | null;
  reason?: ConfirmationReason;
  none?: boolean;
}

function evaluateDateSpan(
  span: Span,
  attrName: "local_date" | "end_local_date",
  eventAnchor: AnchorResolution,
  localDateAttr: ResolvedAttribute | null,
  observedLateNight: boolean,
): ResolvedDateSpanOutcome {
  const parsed = parseDateSpan(span.quote);
  if (parsed.kind === "none") return { none: true };
  if (parsed.kind === "error") return { reason: parsed.reason };
  if (parsed.kind === "written") {
    return { date: parsed.date, rule: "written_date", anchor: null };
  }

  let baseAnchor: DateAnchor | null = null;
  let failure: ConfirmationReason | null = null;

  if (parsed.kind === "anaphoric" && attrName === "end_local_date" && localDateAttr) {
    if (localDateAttr.status === "needs_confirmation" || typeof localDateAttr.value !== "string") {
      return { reason: "depends_on_unresolved" };
    }
    baseAnchor = {
      date: localDateAttr.value,
      kind: localDateAttr.anchor?.kind ?? "written",
      evidence: cloneSpans(localDateAttr.evidence),
    };
  } else {
    baseAnchor = eventAnchor.anchor;
    failure = eventAnchor.failureReason;
  }

  if (!baseAnchor) return { reason: failure ?? "no_anchor" };

  if (parsed.kind === "deictic" && baseAnchor.kind === "observed" && observedLateNight) {
    return { reason: "late_night_observation" };
  }

  const resolved = safeAddDays(baseAnchor.date, parsed.offset);
  if (!resolved) return { reason: "out_of_range" };
  return { date: resolved, rule: parsed.rule, anchor: cloneAnchor(baseAnchor) };
}

function resolveDateAttribute(
  attribute: Attribute,
  index: number,
  eventAnchor: AnchorResolution,
  localDateAttr: ResolvedAttribute | null,
  observedLateNight: boolean,
): ResolvedAttribute {
  const name = attribute.name as "local_date" | "end_local_date";
  const evidence = cloneSpans(attribute.evidence);
  const original = { certainty: attribute.certainty, value: attribute.value };

  if (attribute.certainty === "unknown") {
    if (evidence.length === 0) {
      return {
        attribute_index: index, name, original, status: "needs_confirmation", value: null,
        evidence, rule: null, anchor: null, reasons: ["unparsed_expression"],
      };
    }
    const outcomes = evidence.map(span => evaluateDateSpan(span, name, eventAnchor, localDateAttr, observedLateNight));
    const reasons: ConfirmationReason[] = [];
    const dates: { date: string; rule: string; anchor: DateAnchor | null }[] = [];
    for (const outcome of outcomes) {
      if (outcome.reason) reasons.push(outcome.reason);
      else if (outcome.none) reasons.push("unparsed_expression");
      else if (outcome.date) dates.push({ date: outcome.date, rule: outcome.rule!, anchor: outcome.anchor ?? null });
    }
    if (reasons.length > 0) {
      return {
        attribute_index: index, name, original, status: "needs_confirmation", value: null,
        evidence, rule: null, anchor: null, reasons: dedupe(reasons),
      };
    }
    const uniqueDates = new Set(dates.map(d => d.date));
    if (uniqueDates.size > 1) {
      return {
        attribute_index: index, name, original, status: "needs_confirmation", value: null,
        evidence, rule: null, anchor: null, reasons: ["conflicting_evidence"],
      };
    }
    const first = dates[0];
    const normalized = normalizeDiaryValue("date", first.date);
    if (typeof normalized !== "string") {
      return {
        attribute_index: index, name, original, status: "needs_confirmation", value: null,
        evidence, rule: null, anchor: null, reasons: ["out_of_range"],
      };
    }
    return {
      attribute_index: index, name, original, status: "resolved", value: normalized,
      evidence, rule: first.rule, anchor: first.anchor, reasons: [],
    };
  }

  const normalizedOriginal = normalizeDiaryValue("date", attribute.value);
  if (typeof normalizedOriginal !== "string") {
    return {
      attribute_index: index, name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
    };
  }
  if (normalizedOriginal < minimumLocalDate || normalizedOriginal > maximumLocalDate) {
    return {
      attribute_index: index, name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["out_of_range"],
    };
  }

  const outcomes = evidence.map(span => evaluateDateSpan(span, name, eventAnchor, localDateAttr, observedLateNight));
  const reasons: ConfirmationReason[] = [];
  const parsedDates: { date: string; rule: string; anchor: DateAnchor | null }[] = [];
  for (const outcome of outcomes) {
    if (outcome.reason) reasons.push(outcome.reason);
    else if (outcome.date) parsedDates.push({ date: outcome.date, rule: outcome.rule!, anchor: outcome.anchor ?? null });
  }
  if (reasons.length > 0) {
    return {
      attribute_index: index, name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: dedupe(reasons),
    };
  }
  if (parsedDates.length === 0) {
    return {
      attribute_index: index, name, original, status: "kept", value: normalizedOriginal,
      evidence, rule: null, anchor: null, reasons: [],
    };
  }
  const uniqueDates = new Set(parsedDates.map(d => d.date));
  if (uniqueDates.size > 1) {
    return {
      attribute_index: index, name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflicting_evidence"],
    };
  }
  const first = parsedDates[0];
  if (first.date === normalizedOriginal) {
    return {
      attribute_index: index, name, original, status: "verified", value: normalizedOriginal,
      evidence, rule: first.rule, anchor: first.anchor, reasons: [],
    };
  }
  return {
    attribute_index: index, name, original, status: "needs_confirmation", value: null,
    evidence, rule: null, anchor: first.anchor, reasons: ["conflict_with_evidence"],
  };
}

// ---------------------------------------------------------------------------
// Time verification (`start`, `end`)
// ---------------------------------------------------------------------------

const TIME_APPROX_RE = /(?:頃|ごろ|くらい|ぐらい|前後|(?:時|分|半)\s*(?:過ぎ|すぎ)|約|およそ|だいたい|ほど|程度)/u;
const TIME_VAGUE_TOD_RE = /(?:早朝|朝|午前中?|昼前|昼過ぎ|昼|日中|午後|夕方|夕|夜中|夜|晩|深夜|未明)/u;
const KANJI_TIME_RE = /(午前|午後|朝|昼|夕方|夕|夜|深夜|晩)?\s*(\d{1,2})時(?!間)(?:(半)|(\d{1,2})分)?/gu;
const COLON_TIME_RE = /(?<![0-9])(午前|午後)?\s*(\d{1,2}):(\d{2})(?![0-9])/gu;

function extractTimeCandidates(quote: string): string[] {
  const norm = quote.normalize("NFKC");
  const candidates = new Set<string>();

  const addTime = (h: number, m: number) => {
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) candidates.add(`${pad2(h)}:${pad2(m)}`);
  };

  for (const match of norm.matchAll(KANJI_TIME_RE)) {
    const [, prefix, hourStr, half, minStr] = match;
    const h = Number(hourStr);
    const m = half ? 30 : minStr !== undefined ? Number(minStr) : 0;
    if (m > 59) continue;

    if (prefix === "午前" || prefix === "朝") {
      if (h === 12) addTime(0, m);
      else if (h >= 0 && h <= 11) addTime(h, m);
    } else if (prefix === "夜" || prefix === "晩" || prefix === "深夜") {
      if (h === 12) addTime(0, m);
      else if (h >= 0 && h <= 4) addTime(h, m);
      else if (h >= 5 && h <= 11) addTime(h + 12, m);
      else if (h <= 23) addTime(h, m);
    } else if (prefix === "午後" || prefix === "夕方" || prefix === "夕") {
      if (h < 12) addTime(h + 12, m);
      else if (h <= 23) addTime(h, m);
    } else if (prefix === "昼") {
      if (h === 12 || h === 11) addTime(h, m);
      else if (h >= 1 && h <= 5) addTime(h + 12, m);
    } else {
      addTime(h, m);
      if (h >= 1 && h <= 11) addTime(h + 12, m);
    }
  }

  for (const match of norm.matchAll(COLON_TIME_RE)) {
    const [, prefix, hourStr, minStr] = match;
    const h = Number(hourStr);
    const m = Number(minStr);
    if (m > 59) continue;

    if (prefix === "午後") {
      if (h < 12) addTime(h + 12, m);
      else if (h <= 23) addTime(h, m);
    } else if (prefix === "午前") {
      if (h === 12) addTime(0, m);
      else if (h >= 0 && h <= 11) addTime(h, m);
    } else {
      addTime(h, m);
      if (h >= 1 && h <= 11 && (hourStr.length === 1 || !hourStr.startsWith("0"))) addTime(h + 12, m);
    }
  }

  return [...candidates];
}

function resolveTimeAttribute(attribute: Attribute, index: number): ResolvedAttribute {
  const evidence = cloneSpans(attribute.evidence);
  const original = { certainty: attribute.certainty, value: attribute.value };

  const approx = evidence.some(span => TIME_APPROX_RE.test(span.quote.normalize("NFKC")));
  const candidates = dedupe(evidence.flatMap(span => extractTimeCandidates(span.quote)));
  const vague =
    candidates.length === 0 &&
    evidence.some(span => {
      const norm = span.quote.normalize("NFKC");
      return !/\d/.test(norm) && TIME_VAGUE_TOD_RE.test(norm);
    });

  if (attribute.certainty === "unknown") {
    const reasons: ConfirmationReason[] = [];
    if (approx) reasons.push("approximate");
    if (vague) reasons.push("vague");
    if (reasons.length === 0) reasons.push("unparsed_expression");
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons,
    };
  }

  const normalizedOriginal = normalizeDiaryValue("time", attribute.value);
  if (typeof normalizedOriginal !== "string") {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
    };
  }

  if (approx) {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["approximate"],
    };
  }

  if (candidates.length > 0) {
    if (candidates.includes(normalizedOriginal)) {
      return {
        attribute_index: index, name: attribute.name, original, status: "verified", value: normalizedOriginal,
        evidence, rule: "time_pattern", anchor: null, reasons: [],
      };
    }
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
    };
  }

  if (vague) {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["vague"],
    };
  }

  return {
    attribute_index: index, name: attribute.name, original, status: "kept", value: normalizedOriginal,
    evidence, rule: null, anchor: null, reasons: [],
  };
}

// ---------------------------------------------------------------------------
// Duration verification & withholding (`duration_minutes`)
// ---------------------------------------------------------------------------

const DURATION_RANGE_RE =
  /(?:(?:\d+(?:\.\d+)?|[一二三四五六七八九十百]+)\s*(?:時間|分)?\s*[〜~～\-－–—から]\s*(?:\d+(?:\.\d+)?|[一二三四五六七八九十百]+)\s*(?:時間|分)|(?:一二|二三|三四|四五|五六|六七|七八|八九)(?:時間|分))/u;
const DURATION_APPROX_RE =
  /(?:約|およそ|だいたい|くらい|ぐらい|ほど|程度|前後|(?<=[0-9〇零一二三四五六七八九十百千万時間分半])\s*(?:弱|強|超)|余り|あまり|以上|以下|未満|ばかり|(?:時間|分)\s*(?:過ぎ|すぎ))/u;
const DURATION_VAGUE_RE = /(?:数(?:時間|分)|何(?:時間|分)|少し|ちょっと|しばらく|長め|短め|たっぷり)/u;
const DURATION_TOKEN_RE =
  /(?:(\d+(?:\.\d+)?|[一二三四五六七八九十百]+)\s*時間(?:(半)|(\d+|[一二三四五六七八九十百]+)\s*分)?間?|(\d+(?:\.\d+)?|[一二三四五六七八九十百]+)\s*分間?)/gu;

function stripClockTimes(norm: string): string {
  return norm.replace(KANJI_TIME_RE, " ").replace(COLON_TIME_RE, " ");
}

function extractDurationCandidates(quote: string): { minutes: number[]; hasRange: boolean; hasApprox: boolean; hasVague: boolean; hasClockTimes: boolean } {
  const norm = quote.normalize("NFKC");
  const hasClockTimes = extractTimeCandidates(norm).length > 0;
  const cleaned = stripClockTimes(norm);
  const hasRange = DURATION_RANGE_RE.test(cleaned);
  const hasApprox = DURATION_APPROX_RE.test(cleaned);
  const hasVague = DURATION_VAGUE_RE.test(cleaned);

  const minutes = new Set<number>();
  for (const match of cleaned.matchAll(DURATION_TOKEN_RE)) {
    const [, hourRaw, half, minWithHourRaw, soloMinRaw] = match;
    if (hourRaw !== undefined) {
      const h = parseJaNumber(hourRaw);
      if (h === null || h < 0) continue;
      let total = h * 60;
      if (half) {
        if (!Number.isInteger(h)) continue;
        total += 30;
      } else if (minWithHourRaw !== undefined) {
        const m = parseJaNumber(minWithHourRaw);
        if (m === null || m < 0) continue;
        total += m;
      }
      const rounded = Math.round(total);
      if (Math.abs(total - rounded) > 1e-9) continue;
      const valid = normalizeDiaryValue("minutes", rounded);
      if (typeof valid === "number") minutes.add(valid);
    } else if (soloMinRaw !== undefined) {
      const m = parseJaNumber(soloMinRaw);
      if (m === null) continue;
      const valid = normalizeDiaryValue("minutes", m);
      if (typeof valid === "number") minutes.add(valid);
    }
  }

  return { minutes: [...minutes], hasRange, hasApprox, hasVague, hasClockTimes };
}

function resolveDurationAttribute(attribute: Attribute, index: number, hasStartAndEnd: boolean): ResolvedAttribute {
  const evidence = cloneSpans(attribute.evidence);
  const original = { certainty: attribute.certainty, value: attribute.value };

  const perSpan = evidence.map(span => extractDurationCandidates(span.quote));
  const hasRange = perSpan.some(p => p.hasRange);
  const hasApprox = perSpan.some(p => p.hasApprox);
  const hasVague = perSpan.some(p => p.hasVague);
  const hasClockTimes = perSpan.some(p => p.hasClockTimes);
  const allCandidates = dedupe(perSpan.flatMap(p => p.minutes));

  const ambiguityReasons = (): ConfirmationReason[] => {
    const reasons: ConfirmationReason[] = [];
    if (hasRange) reasons.push("range");
    if (hasApprox) reasons.push("approximate");
    if (hasVague) reasons.push("vague");
    return reasons;
  };

  if (attribute.certainty === "unknown") {
    const reasons = ambiguityReasons();
    if (reasons.length === 0) reasons.push("unparsed_expression");
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons,
    };
  }

  const normalizedOriginal = normalizeDiaryValue("minutes", attribute.value);
  if (typeof normalizedOriginal !== "number") {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
    };
  }

  // Withhold model-computed duration when start+end exist and the text states no duration.
  if (allCandidates.length === 0 && !hasRange && !hasApprox && !hasVague && hasStartAndEnd && (attribute.certainty === "inferred" || hasClockTimes)) {
    return {
      attribute_index: index, name: attribute.name, original, status: "withheld_derived", value: null,
      evidence, rule: null, anchor: null, reasons: [],
    };
  }

  const reasons = ambiguityReasons();
  if (reasons.length > 0) {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons,
    };
  }

  if (allCandidates.length === 0) {
    return {
      attribute_index: index, name: attribute.name, original, status: "kept", value: normalizedOriginal,
      evidence, rule: null, anchor: null, reasons: [],
    };
  }

  // If multiple spans each yield duration candidates and disagree, flag conflicting_evidence.
  const spansWithDurations = perSpan.filter(p => p.minutes.length > 0);
  if (spansWithDurations.length > 1) {
    const shared = spansWithDurations.reduce((acc, item) => acc.filter(v => item.minutes.includes(v)), spansWithDurations[0].minutes);
    if (shared.length === 0) {
      return {
        attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
        evidence, rule: null, anchor: null, reasons: ["conflicting_evidence"],
      };
    }
  }

  if (allCandidates.includes(normalizedOriginal)) {
    return {
      attribute_index: index, name: attribute.name, original, status: "verified", value: normalizedOriginal,
      evidence, rule: "duration_pattern", anchor: null, reasons: [],
    };
  }

  return {
    attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
    evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
  };
}

// ---------------------------------------------------------------------------
// Quantity / measurement value verification (`quantity`, `value`)
// ---------------------------------------------------------------------------

const QTY_RANGE_RE =
  /(?:(?:\d+(?:\.\d+)?|[一二三四五六七八九十]+)\s*[〜~～]\s*(?:\d+(?:\.\d+)?|[一二三四五六七八九十]+)|(?:\d+(?:\.\d+)?)\s*[-－–—]\s*(?:\d+(?:\.\d+)?)\s*(?:[a-zA-Z%％℃]|[^\s0-9.,、。\-－–—])|(?:\d+(?:\.\d+)?)\s*から\s*(?:\d+(?:\.\d+)?)|(?:一二|二三|三四|四五|五六|六七|七八|八九)(?![十百千万]))/u;
const QTY_APPROX_RE =
  /(?:約|およそ|だいたい|くらい|ぐらい|ほど|程度|前後|(?<=[0-9〇零一二三四五六七八九十百千万gGmMlL本個枚袋箱])\s*(?:弱|強|超)|以上|以下|未満|余り|あまり|ばかり)/u;
const QTY_VAGUE_RE =
  /(?:(?:数|何)(?:本|個|枚|袋|パック|箱|丁|房|束|缶|瓶|杯|皿|切れ|粒|玉|冊|点|錠|包|回|件|人|百|千|万|g|kg|ml|mL|L|cm|m|km|kcal)|いくつか|少し|少々|ちょっと|たっぷり|多め|少なめ|たくさん|ほんの|若干)/u;
const NUMBER_RUN_RE = /[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[万萬千百十億][0-9,〇零一二三四五六七八九壱弐参十拾百千万萬億]*)*|[〇零一二三四五六七八九壱弐参十拾百千万萬億]+/gu;

function extractNumbers(quote: string, kind: "quantity" | "number"): number[] {
  const norm = quote.normalize("NFKC");
  const out = new Set<number>();
  for (const match of norm.matchAll(NUMBER_RUN_RE)) {
    const parsed = parseJaNumber(match[0]);
    if (parsed === null) continue;
    const valid = normalizeDiaryValue(kind, parsed);
    if (typeof valid === "number") out.add(valid);
  }
  return [...out];
}

function resolveNumberAttribute(attribute: Attribute, index: number, kind: "quantity" | "number"): ResolvedAttribute {
  const evidence = cloneSpans(attribute.evidence);
  const original = { certainty: attribute.certainty, value: attribute.value };

  const norms = evidence.map(s => s.quote.normalize("NFKC"));
  const reasons: ConfirmationReason[] = [];
  if (norms.some(n => QTY_RANGE_RE.test(n))) reasons.push("range");
  if (norms.some(n => QTY_APPROX_RE.test(n))) reasons.push("approximate");
  if (norms.some(n => QTY_VAGUE_RE.test(n))) reasons.push("vague");

  if (attribute.certainty === "unknown") {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: reasons.length > 0 ? reasons : ["unparsed_expression"],
    };
  }

  const normalizedOriginal = normalizeDiaryValue(kind, attribute.value);
  if (typeof normalizedOriginal !== "number") {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
    };
  }

  if (reasons.length > 0) {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons,
    };
  }

  const candidates = dedupe(evidence.flatMap(s => extractNumbers(s.quote, kind)));
  if (candidates.length === 0) {
    return {
      attribute_index: index, name: attribute.name, original, status: "kept", value: normalizedOriginal,
      evidence, rule: null, anchor: null, reasons: [],
    };
  }

  if (candidates.some(c => Math.abs(c - normalizedOriginal) <= 1e-9)) {
    return {
      attribute_index: index, name: attribute.name, original, status: "verified", value: normalizedOriginal,
      evidence, rule: "number_pattern", anchor: null, reasons: [],
    };
  }

  return {
    attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
    evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
  };
}

// ---------------------------------------------------------------------------
// Unit verification & canonical table (`unit`)
// ---------------------------------------------------------------------------

type UnitDimension = "mass" | "volume" | "length" | "energy" | "count";
interface UnitSpec {
  unit: string;
  factor: number;
  dimension: UnitDimension;
  ascii: boolean;
}

const COUNT_UNITS = [
  "パック", "セット", "ケース", "ボトル", "カップ", "ピース", "人前", "切れ",
  "本", "個", "枚", "袋", "箱", "丁", "房", "束", "缶", "瓶", "杯", "皿",
  "粒", "玉", "冊", "点", "錠", "包", "食", "尾", "匹", "株", "片", "合",
  "斤", "組", "足", "着", "台", "件", "回", "通",
] as const;

const UNIT_ENTRIES: [string, UnitSpec][] = [
  // Mass -> g
  ["ミリグラム", { unit: "g", factor: 0.001, dimension: "mass", ascii: false }],
  ["キログラム", { unit: "g", factor: 1000, dimension: "mass", ascii: false }],
  ["グラム", { unit: "g", factor: 1, dimension: "mass", ascii: false }],
  ["mg", { unit: "g", factor: 0.001, dimension: "mass", ascii: true }],
  ["kg", { unit: "g", factor: 1000, dimension: "mass", ascii: true }],
  ["g", { unit: "g", factor: 1, dimension: "mass", ascii: true }],
  // Volume -> ml
  ["ミリリットル", { unit: "ml", factor: 1, dimension: "volume", ascii: false }],
  ["デシリットル", { unit: "ml", factor: 100, dimension: "volume", ascii: false }],
  ["リットル", { unit: "ml", factor: 1000, dimension: "volume", ascii: false }],
  ["ml", { unit: "ml", factor: 1, dimension: "volume", ascii: true }],
  ["cc", { unit: "ml", factor: 1, dimension: "volume", ascii: true }],
  ["dl", { unit: "ml", factor: 100, dimension: "volume", ascii: true }],
  ["l", { unit: "ml", factor: 1000, dimension: "volume", ascii: true }],
  // Length -> m
  ["ミリメートル", { unit: "m", factor: 0.001, dimension: "length", ascii: false }],
  ["センチメートル", { unit: "m", factor: 0.01, dimension: "length", ascii: false }],
  ["キロメートル", { unit: "m", factor: 1000, dimension: "length", ascii: false }],
  ["センチ", { unit: "m", factor: 0.01, dimension: "length", ascii: false }],
  ["メートル", { unit: "m", factor: 1, dimension: "length", ascii: false }],
  ["mm", { unit: "m", factor: 0.001, dimension: "length", ascii: true }],
  ["cm", { unit: "m", factor: 0.01, dimension: "length", ascii: true }],
  ["km", { unit: "m", factor: 1000, dimension: "length", ascii: true }],
  ["m", { unit: "m", factor: 1, dimension: "length", ascii: true }],
  // Energy -> kcal
  ["キロカロリー", { unit: "kcal", factor: 1, dimension: "energy", ascii: false }],
  ["kcal", { unit: "kcal", factor: 1, dimension: "energy", ascii: true }],
  // Count units (unchanged)
  ...COUNT_UNITS.map((u): [string, UnitSpec] => [u, { unit: u, factor: 1, dimension: "count", ascii: false }]),
];

const UNIT_MAP = new Map<string, UnitSpec>(UNIT_ENTRIES);
const KNOWN_UNITS_BY_LENGTH = [...UNIT_ENTRIES].sort((a, b) => b[0].length - a[0].length);
const BARE_KIRO_RE = /キロ(?!(?:グラム|メートル|カロリー))/u;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lookupUnit(unit: string): UnitSpec | null {
  const norm = unit.normalize("NFKC").trim();
  if (!norm) return null;
  const direct = UNIT_MAP.get(norm);
  if (direct) return direct;
  if (/^[A-Za-z]+$/.test(norm)) return UNIT_MAP.get(norm.toLowerCase()) ?? null;
  return null;
}

function unitAppearsInQuote(unit: string, quote: string): boolean {
  const normUnit = unit.normalize("NFKC").trim();
  const normQuote = quote.normalize("NFKC");
  if (!normUnit) return false;
  if (/^[A-Za-z]+$/.test(normUnit)) {
    const re = new RegExp(`(?<![A-Za-z])${escapeRegex(normUnit)}(?![A-Za-z])`, "i");
    return re.test(normQuote);
  }
  return normQuote.includes(normUnit);
}

function findKnownUnitsInQuote(quote: string): { units: string[]; hasBareKiro: boolean } {
  const norm = quote.normalize("NFKC").trim();
  const hasBareKiro = BARE_KIRO_RE.test(norm);
  const found: string[] = [];
  // Track character indices already matched by longer units so "kg" does not also emit "g".
  const claimed = new Uint8Array(norm.length);
  const isFree = (start: number, end: number) => {
    for (let i = start; i < end; i++) if (claimed[i]) return false;
    return true;
  };
  const claim = (start: number, end: number) => {
    for (let i = start; i < end; i++) claimed[i] = 1;
  };

  for (const [token, spec] of KNOWN_UNITS_BY_LENGTH) {
    if (spec.ascii) {
      const re = new RegExp(`(?<![A-Za-z])${escapeRegex(token)}(?![A-Za-z])`, "gi");
      for (const m of norm.matchAll(re)) {
        const s = m.index ?? 0;
        const e = s + m[0].length;
        // Require ASCII unit to appear as whole quote or after a number/space.
        const before = s > 0 ? norm[s - 1] : "";
        if ((norm === m[0] || /[0-9\s〇零一二三四五六七八九十百千万]/.test(before)) && isFree(s, e)) {
          claim(s, e);
          found.push(token);
        }
      }
    } else {
      const re = new RegExp(escapeRegex(token), "gu");
      for (const m of norm.matchAll(re)) {
        const s = m.index ?? 0;
        const e = s + m[0].length;
        const before = s > 0 ? norm[s - 1] : "";
        // Non-ASCII units must either be the whole quote or immediately follow a digit/kanji number.
        if ((norm === m[0] || /[0-9〇零一二三四五六七八九壱弐参十拾百千万萬\s]/.test(before)) && isFree(s, e)) {
          claim(s, e);
          found.push(token);
        }
      }
    }
  }

  return { units: dedupe(found), hasBareKiro };
}

function resolveUnitAttribute(attribute: Attribute, index: number): ResolvedAttribute {
  const evidence = cloneSpans(attribute.evidence);
  const original = { certainty: attribute.certainty, value: attribute.value };

  if (attribute.certainty === "unknown") {
    const bareKiro = evidence.some(s => BARE_KIRO_RE.test(s.quote.normalize("NFKC")));
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: [bareKiro ? "ambiguous_unit" : "unparsed_expression"],
    };
  }

  const normalizedOriginal = normalizeDiaryValue("text", attribute.value);
  if (typeof normalizedOriginal !== "string") {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
    };
  }

  if (normalizedOriginal === "キロ") {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["ambiguous_unit"],
    };
  }

  const perSpan = evidence.map(s => findKnownUnitsInQuote(s.quote));
  if (perSpan.some(p => p.hasBareKiro)) {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["ambiguous_unit"],
    };
  }
  const foundUnits = dedupe(perSpan.flatMap(p => p.units));
  const origSpec = lookupUnit(normalizedOriginal);
  if (foundUnits.length > 0) {
    const sameUnit = origSpec !== null && foundUnits.some(u => {
      const s = lookupUnit(u);
      return s !== null && s.dimension === origSpec.dimension && s.unit === origSpec.unit && s.factor === origSpec.factor;
    });
    if (sameUnit) {
      return {
        attribute_index: index, name: attribute.name, original, status: "verified", value: normalizedOriginal,
        evidence, rule: "unit_in_evidence", anchor: null, reasons: [],
      };
    }
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["unit_conflict"],
    };
  }

  // Exact whole-quote match (or unknown custom unit appearing in evidence when no known unit was found).
  if (evidence.some(s => s.quote.normalize("NFKC").trim() === normalizedOriginal || (origSpec === null && unitAppearsInQuote(normalizedOriginal, s.quote)))) {
    return {
      attribute_index: index, name: attribute.name, original, status: "verified", value: normalizedOriginal,
      evidence, rule: "unit_in_evidence", anchor: null, reasons: [],
    };
  }

  return {
    attribute_index: index, name: attribute.name, original, status: "kept", value: normalizedOriginal,
    evidence, rule: null, anchor: null, reasons: [],
  };
}

// ---------------------------------------------------------------------------
// JPY amount verification (`amount`) & tax_basis
// ---------------------------------------------------------------------------

const NON_JPY_CURRENCY_RE =
  /(?:\$|US\$|€|£|₩|人民元|(?<![A-Za-z])(?:USD|EUR|GBP|KRW|RMB|CNY|CHF|AUD|CAD|HKD|TWD|THB|VND)(?![A-Za-z])|(?:[0-9〇零一二三四五六七八九十百千万]|米|豪|カナダ|香港|台湾)\s*(?:ドル|ユーロ|ポンド|ウォン)|(?:\d|[一二三四五六七八九十百千万])\s*元)/iu;
const NON_INTEGER_YEN_RE = /(?:[¥￥]\s*\d+\.\d+(?![万萬億])|\d+\.\d+\s*円)/u;
const YEN_RANGE_RE =
  /(?:(?:\d[\d,]*|[一二三四五六七八九十百千万]+)\s*円?\s*[〜~～]\s*(?:\d[\d,]*|[一二三四五六七八九十百千万]+)|(?:\d[\d,]*)\s*[-－–—]\s*(?:\d[\d,]*)\s*円|[¥￥]\s*(?:\d[\d,]*)\s*[-－–—]\s*[¥￥]?\s*(?:\d[\d,]*)|(?:\d[\d,]*|[一二三四五六七八九十百千万]+)\s*円?\s*から\s*(?:\d[\d,]*|[一二三四五六七八九十百千万]+)\s*円)/u;
const YEN_APPROX_RE =
  /(?:約|およそ|だいたい|くらい|ぐらい|ほど|程度|前後|(?<=[0-9〇零一二三四五六七八九十百千万円])\s*(?:弱|強|超)|以上|以下|未満|余り|あまり|ばかり|円台)/u;
const YEN_VAGUE_RE = /(?:(?:数|何)(?:十|百|千|万)?円|いくら|少し|ちょっと|高め|安め|そこそこ)/u;
const YEN_PREFIX_RE = /[¥￥]\s*([0-9,〇零一二三四五六七八九壱弐参十拾百千万萬億]+(?:\.[0-9]+)?(?:[万萬千百十億][0-9,〇零一二三四五六七八九壱弐参十拾百千万萬億]*)*)/gu;
const YEN_SUFFIX_RE = /([0-9,〇零一二三四五六七八九壱弐参十拾百千万萬億]+(?:\.[0-9]+)?(?:[万萬千百十億][0-9,〇零一二三四五六七八九壱弐参十拾百千万萬億]*)*)\s*円/gu;

function extractYenFromQuote(quote: string): {
  candidates: number[];
  hasNonJpy: boolean;
  hasNonInteger: boolean;
  hasRange: boolean;
  hasApprox: boolean;
  hasVague: boolean;
  taxIncluded: boolean;
  taxExcluded: boolean;
} {
  const norm = quote.normalize("NFKC");
  const hasNonJpy = NON_JPY_CURRENCY_RE.test(norm);
  let hasNonInteger = NON_INTEGER_YEN_RE.test(norm);
  const hasRange = YEN_RANGE_RE.test(norm);
  const hasApprox = YEN_APPROX_RE.test(norm);
  const hasVague = YEN_VAGUE_RE.test(norm);
  const taxIncluded = /税込/u.test(norm);
  const taxExcluded = /(?:税抜|税別)/u.test(norm);

  const candidates = new Set<number>();
  const hasMarker = /[¥￥円]/u.test(norm);

  const collect = (rawNum: string) => {
    const n = parseJaNumber(rawNum);
    if (n === null) return;
    if (!Number.isInteger(n)) {
      hasNonInteger = true;
      return;
    }
    const valid = normalizeDiaryValue("yen", n);
    if (typeof valid === "number") candidates.add(valid);
  };

  if (hasMarker) {
    for (const m of norm.matchAll(YEN_PREFIX_RE)) collect(m[1]);
    for (const m of norm.matchAll(YEN_SUFFIX_RE)) collect(m[1]);
  } else {
    for (const m of norm.matchAll(NUMBER_RUN_RE)) collect(m[0]);
  }

  return { candidates: [...candidates], hasNonJpy, hasNonInteger, hasRange, hasApprox, hasVague, taxIncluded, taxExcluded };
}

function resolveAmountAttribute(attribute: Attribute, index: number): { attr: ResolvedAttribute; taxBasis: "included" | "excluded" | null } {
  const evidence = cloneSpans(attribute.evidence);
  const original = { certainty: attribute.certainty, value: attribute.value };

  const perSpan = evidence.map(s => extractYenFromQuote(s.quote));
  const reasons: ConfirmationReason[] = [];
  if (perSpan.some(p => p.hasNonJpy)) reasons.push("non_jpy_currency");
  if (perSpan.some(p => p.hasNonInteger)) reasons.push("non_integer_amount");
  if (perSpan.some(p => p.hasRange)) reasons.push("range");
  if (perSpan.some(p => p.hasApprox)) reasons.push("approximate");
  if (perSpan.some(p => p.hasVague)) reasons.push("vague");

  const taxInc = perSpan.some(p => p.taxIncluded);
  const taxExc = perSpan.some(p => p.taxExcluded);
  const taxBasis: "included" | "excluded" | null = taxInc && !taxExc ? "included" : taxExc && !taxInc ? "excluded" : null;

  if (attribute.certainty === "unknown") {
    return {
      attr: {
        attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
        evidence, rule: null, anchor: null, reasons: reasons.length > 0 ? reasons : ["unparsed_expression"],
      },
      taxBasis: null,
    };
  }

  const normalizedOriginal = normalizeDiaryValue("yen", attribute.value);
  if (typeof normalizedOriginal !== "number") {
    return {
      attr: {
        attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
        evidence, rule: null, anchor: null, reasons: [typeof attribute.value === "number" && !Number.isInteger(attribute.value) ? "non_integer_amount" : "conflict_with_evidence"],
      },
      taxBasis: null,
    };
  }

  if (reasons.length > 0) {
    return {
      attr: {
        attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
        evidence, rule: null, anchor: null, reasons,
      },
      taxBasis: null,
    };
  }

  const candidates = dedupe(perSpan.flatMap(p => p.candidates));
  if (candidates.length === 0) {
    return {
      attr: {
        attribute_index: index, name: attribute.name, original, status: "kept", value: normalizedOriginal,
        evidence, rule: null, anchor: null, reasons: [],
      },
      taxBasis,
    };
  }

  if (candidates.includes(normalizedOriginal)) {
    return {
      attr: {
        attribute_index: index, name: attribute.name, original, status: "verified", value: normalizedOriginal,
        evidence, rule: "yen_pattern", anchor: null, reasons: [],
      },
      taxBasis,
    };
  }

  return {
    attr: {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
    },
    taxBasis: null,
  };
}

// ---------------------------------------------------------------------------
// Generic text / meal_slot / unsupported attribute handling
// ---------------------------------------------------------------------------

function resolveGenericAttribute(attribute: Attribute, index: number, kind: ValueKind | null): ResolvedAttribute {
  const evidence = cloneSpans(attribute.evidence);
  const original = { certainty: attribute.certainty, value: attribute.value };

  if (attribute.certainty === "unknown") {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["unparsed_expression"],
    };
  }

  if (kind === null) {
    return {
      attribute_index: index, name: attribute.name, original, status: "kept", value: attribute.value,
      evidence, rule: null, anchor: null, reasons: [],
    };
  }

  const normalized = normalizeDiaryValue(kind, attribute.value);
  if (normalized === null) {
    return {
      attribute_index: index, name: attribute.name, original, status: "needs_confirmation", value: null,
      evidence, rule: null, anchor: null, reasons: ["conflict_with_evidence"],
    };
  }

  return {
    attribute_index: index, name: attribute.name, original, status: "kept", value: normalized,
    evidence, rule: null, anchor: null, reasons: [],
  };
}

// ---------------------------------------------------------------------------
// Interval, DST, and cross-midnight derivations
// ---------------------------------------------------------------------------

function hhmmToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

function deriveIntervalAndChecks(
  byName: Map<string, ResolvedAttribute>,
  timezone: string,
  derived: DerivedValue[],
  checks: EventCheck[],
): void {
  const addCheck = (check: EventCheck) => {
    if (!checks.includes(check)) checks.push(check);
  };

  const localDateAttr = byName.get("local_date");
  const endDateAttr = byName.get("end_local_date");
  const startAttr = byName.get("start");
  const endAttr = byName.get("end");
  const durationAttr = byName.get("duration_minutes");

  const localDate = localDateAttr && typeof localDateAttr.value === "string" ? localDateAttr.value : null;
  const endDateExplicit = endDateAttr && typeof endDateAttr.value === "string" ? endDateAttr.value : null;
  const endDateUnresolved = endDateAttr !== undefined && endDateAttr.status === "needs_confirmation";
  const startTime = startAttr && typeof startAttr.value === "string" ? startAttr.value : null;
  const endTime = endAttr && typeof endAttr.value === "string" ? endAttr.value : null;
  const assertedDuration = durationAttr && typeof durationAttr.value === "number" ? durationAttr.value : null;

  // Case 1: local_date + start (and optionally end)
  if (localDate && startTime) {
    // Check zero-length before emitting derived values when start and end are on the same day.
    if (endTime && (!endDateExplicit || endDateExplicit === localDate) && !endDateUnresolved && startTime === endTime) {
      addCheck("zero_length_interval");
      return;
    }

    const startCandidates = localWallMinutes(localDate, startTime, timezone);
    let startInstant: number | null = null;
    if (startCandidates.length === 0) addCheck("nonexistent_local_time");
    else if (startCandidates.length > 1) addCheck("ambiguous_local_time");
    else {
      startInstant = startCandidates[0];
      derived.push({
        name: "start_at",
        value: formatZonedMinute(startInstant, timezone),
        basis: "zoned",
        from: ["local_date", "start"],
        evidence: [...cloneSpans(localDateAttr!.evidence), ...cloneSpans(startAttr!.evidence)],
      });
    }

    if (!endTime || endDateUnresolved) return;

    let effectiveEndDate: string | null = endDateExplicit;
    let endDateFrom: string[] = ["end_local_date"];
    let endDateEvidence: Span[] = endDateAttr ? cloneSpans(endDateAttr.evidence) : [];

    if (!effectiveEndDate) {
      if (endTime > startTime) {
        effectiveEndDate = localDate;
        endDateFrom = ["local_date", "start", "end"];
        endDateEvidence = [...cloneSpans(localDateAttr!.evidence), ...cloneSpans(startAttr!.evidence), ...cloneSpans(endAttr!.evidence)];
        derived.push({
          name: "end_local_date",
          value: effectiveEndDate,
          basis: "same_day",
          from: endDateFrom,
          evidence: cloneSpans(endDateEvidence),
        });
      } else {
        const nextDay = safeAddDays(localDate, 1);
        if (!nextDay) return;
        effectiveEndDate = nextDay;
        endDateFrom = ["local_date", "start", "end"];
        endDateEvidence = [...cloneSpans(localDateAttr!.evidence), ...cloneSpans(startAttr!.evidence), ...cloneSpans(endAttr!.evidence)];
        derived.push({
          name: "end_local_date",
          value: effectiveEndDate,
          basis: "cross_midnight",
          from: endDateFrom,
          evidence: cloneSpans(endDateEvidence),
        });
      }
    }

    const endCandidates = localWallMinutes(effectiveEndDate, endTime, timezone);
    let endInstant: number | null = null;
    if (endCandidates.length === 0) addCheck("nonexistent_local_time");
    else if (endCandidates.length > 1) addCheck("ambiguous_local_time");
    else {
      endInstant = endCandidates[0];
      derived.push({
        name: "end_at",
        value: formatZonedMinute(endInstant, timezone),
        basis: "zoned",
        from: dedupe([...endDateFrom, "end"]),
        evidence: [...cloneSpans(endDateEvidence), ...cloneSpans(endAttr!.evidence)],
      });
    }

    if (startInstant === null || endInstant === null) return;

    const diff = endInstant - startInstant;
    if (diff < 0) {
      addCheck("interval_conflict");
      return;
    }
    if (diff === 0) {
      addCheck("zero_length_interval");
      return;
    }
    if (diff > maximumDurationMinutes) addCheck("long_interval");

    derived.push({
      name: "duration_minutes",
      value: diff,
      basis: "interval",
      from: dedupe(["local_date", "start", ...(endDateExplicit ? ["end_local_date"] : []), "end"]),
      evidence: [
        ...cloneSpans(localDateAttr!.evidence),
        ...cloneSpans(startAttr!.evidence),
        ...(endDateExplicit && endDateAttr ? cloneSpans(endDateAttr.evidence) : []),
        ...cloneSpans(endAttr!.evidence),
      ],
    });

    if (assertedDuration !== null && assertedDuration !== diff) addCheck("duration_mismatch");
    return;
  }

  // Case 2: Time-only (start and end, no resolved local_date and no end_local_date attribute)
  if (startTime && endTime && !endDateAttr) {
    const startMin = hhmmToMinutes(startTime);
    const endMin = hhmmToMinutes(endTime);
    if (startMin === endMin) {
      addCheck("zero_length_interval");
      return;
    }
    const diff = (endMin - startMin + 1440) % 1440;
    derived.push({
      name: "duration_minutes",
      value: diff,
      basis: "wall_clock",
      from: ["start", "end"],
      evidence: [...cloneSpans(startAttr!.evidence), ...cloneSpans(endAttr!.evidence)],
    });
    if (assertedDuration !== null && assertedDuration !== diff) addCheck("duration_mismatch");
  }
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Deterministically resolves relative dates, verifies extracted values against their evidence spans,
 * withholds LLM-computed durations, and computes non-destructive derived values (zoned instants,
 * cross-midnight end dates, durations, normalized quantities, tax basis).
 */
export function resolveDiaryExtraction(extraction: DiaryExtraction, rawText: string): DiaryResolution {
  if (!extraction || extraction.schema !== diaryExtractionVersion) {
    throw new Error(`Expected extraction schema ${diaryExtractionVersion}`);
  }
  const validated = validateDiaryExtraction(extraction.output, { source: extraction.source, rawText }, extraction.inference);
  if (!validated.success) {
    const summary = validated.error.issues.slice(0, 5).map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new Error(`Invalid diary extraction: ${summary}`);
  }

  const timezone = canonicalTimezone(extraction.source.timezone);
  const observedMs = Date.parse(extraction.source.observed_at);
  const observedMinute = Math.floor(observedMs / minuteMs);
  const rawObservedDate = localDateAt(observedMinute, timezone);
  const observedDate =
    rawObservedDate >= minimumLocalDate && rawObservedDate <= maximumLocalDate ? rawObservedDate : null;
  const observedOffset = offsetAt(observedMinute, timezone);
  const localMinuteOfDay = (((observedMinute + observedOffset) % 1440) + 1440) % 1440;
  const observedLateNight = localMinuteOfDay < LATE_NIGHT_CUTOFF_MINUTES;

  // Also ensure observedDate is a valid calendar date via dateToMinute when present.
  if (observedDate) dateToMinute(observedDate);

  const writtenDates = scanWrittenDates(rawText);

  const events: DiaryEventResolution[] = extraction.output.events.map(event => {
    const eventAnchor = selectEventAnchor(event, writtenDates, observedDate);
    const eventType = event.classification.type;

    if (eventType === "unsupported") {
      const attrs = event.attributes.map((attr, idx) => resolveGenericAttribute(attr, idx, null));
      return {
        event_id: event.id,
        anchor: cloneAnchor(eventAnchor.anchor),
        attributes: attrs,
        derived: [],
        checks: [],
        needs_confirmation: attrs.some(a => a.status === "needs_confirmation"),
      };
    }

    const vocabulary = diaryAttributeVocabulary[eventType as SupportedType];
    const hasStartAndEnd =
      event.attributes.some(a => a.name === "start" && a.certainty !== "unknown") &&
      event.attributes.some(a => a.name === "end" && a.certainty !== "unknown");

    const resolvedAttrs: (ResolvedAttribute | undefined)[] = new Array(event.attributes.length);
    const derived: DerivedValue[] = [];
    const checks: EventCheck[] = [];

    // Pass 1: resolve local_date first so end_local_date can anchor on it.
    let localDateResolved: ResolvedAttribute | null = null;
    for (let idx = 0; idx < event.attributes.length; idx++) {
      const attr = event.attributes[idx];
      if (attr.name === "local_date" && vocabulary[attr.name] === "date") {
        localDateResolved = resolveDateAttribute(attr, idx, eventAnchor, null, observedLateNight);
        resolvedAttrs[idx] = localDateResolved;
      }
    }

    // Pass 2: resolve all remaining attributes in original order.
    let taxBasisInfo: { basis: "included" | "excluded"; evidence: Span[] } | null = null;
    for (let idx = 0; idx < event.attributes.length; idx++) {
      if (resolvedAttrs[idx]) continue;
      const attr = event.attributes[idx];
      const kind: ValueKind | null = vocabulary[attr.name] ?? null;

      if (attr.name === "end_local_date" && kind === "date") {
        resolvedAttrs[idx] = resolveDateAttribute(attr, idx, eventAnchor, localDateResolved, observedLateNight);
      } else if (kind === "time") {
        resolvedAttrs[idx] = resolveTimeAttribute(attr, idx);
      } else if (kind === "minutes") {
        resolvedAttrs[idx] = resolveDurationAttribute(attr, idx, hasStartAndEnd);
      } else if (kind === "quantity" || kind === "number") {
        resolvedAttrs[idx] = resolveNumberAttribute(attr, idx, kind);
      } else if (attr.name === "unit" && kind === "text") {
        resolvedAttrs[idx] = resolveUnitAttribute(attr, idx);
      } else if (kind === "yen") {
        const res = resolveAmountAttribute(attr, idx);
        resolvedAttrs[idx] = res.attr;
        if (res.taxBasis && res.attr.status !== "needs_confirmation") {
          taxBasisInfo = { basis: res.taxBasis, evidence: cloneSpans(res.attr.evidence) };
        }
      } else {
        resolvedAttrs[idx] = resolveGenericAttribute(attr, idx, kind);
      }
    }

    const attributes = resolvedAttrs as ResolvedAttribute[];
    const byName = new Map(attributes.map(a => [a.name, a]));

    // Interval & DST derived values and consistency checks.
    deriveIntervalAndChecks(byName, timezone, derived, checks);

    // Quantity/value + unit -> derived quantity_normalized.
    const qtyAttr = byName.get("quantity") ?? byName.get("value");
    const unitAttr = byName.get("unit");
    if (qtyAttr && typeof qtyAttr.value === "number" && unitAttr && typeof unitAttr.value === "string") {
      const spec = lookupUnit(unitAttr.value);
      if (spec) {
        derived.push({
          name: "quantity_normalized",
          value: {
            amount: Number((qtyAttr.value * spec.factor).toPrecision(12)),
            unit: spec.unit,
            dimension: spec.dimension,
          },
          basis: "unit_table",
          from: [qtyAttr.name, "unit"],
          evidence: [...cloneSpans(qtyAttr.evidence), ...cloneSpans(unitAttr.evidence)],
        });
      }
    }

    // Derived tax_basis.
    if (taxBasisInfo) {
      derived.push({
        name: "tax_basis",
        value: taxBasisInfo.basis,
        basis: "yen_pattern",
        from: ["amount"],
        evidence: taxBasisInfo.evidence,
      });
    }

    const needsConfirmation = attributes.some(a => a.status === "needs_confirmation") || checks.length > 0;

    return {
      event_id: event.id,
      anchor: cloneAnchor(eventAnchor.anchor),
      attributes,
      derived,
      checks,
      needs_confirmation: needsConfirmation,
    };
  });

  return {
    schema: diaryResolutionVersion,
    resolver_version: diaryResolverVersion,
    extraction,
    written_dates: writtenDates,
    events,
  };
}

/**
 * Projects a DiaryResolution back to the C01 output shape:
 * - verified/kept -> original certainty and resolved value
 * - resolved -> certainty "inferred" and resolved value
 * - needs_confirmation -> certainty "unknown" and value null
 * - withheld_derived -> omitted
 * Derived values are never included.
 */
export function resolvedOutput(resolution: DiaryResolution): DiaryExtraction["output"] {
  const byId = new Map(resolution.events.map(e => [e.event_id, e]));
  return {
    events: resolution.extraction.output.events.map(event => {
      const res = byId.get(event.id);
      if (!res) throw new Error(`Missing event resolution for ${event.id}`);
      const attributes: Attribute[] = [];
      for (const attr of res.attributes) {
        if (attr.status === "withheld_derived") continue;
        if (attr.status === "needs_confirmation") {
          attributes.push({ name: attr.name, certainty: "unknown", value: null, evidence: cloneSpans(attr.evidence) });
        } else if (attr.status === "resolved") {
          attributes.push({ name: attr.name, certainty: "inferred", value: attr.value as string | number, evidence: cloneSpans(attr.evidence) });
        } else {
          const certainty = attr.original.certainty === "inferred" ? "inferred" : "explicit";
          attributes.push({ name: attr.name, certainty, value: attr.value as string | number | boolean, evidence: cloneSpans(attr.evidence) });
        }
      }
      return {
        id: event.id,
        classification: { ...event.classification },
        factuality: event.factuality,
        actor: event.actor,
        qualifiers: [...event.qualifiers],
        evidence: cloneSpans(event.evidence),
        attributes,
        relations: event.relations.map(rel => ({ type: rel.type, target_id: rel.target_id, evidence: cloneSpans(rel.evidence) })),
      };
    }),
  };
}
