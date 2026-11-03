import type { HealthMetric, HealthUnit, MeasurementRecord, MeasurementView, SleepView } from "@/contracts/lp2-health";
import type { CommandResult, RecordRef } from "../api";
import { buildTime, describeTime, sameTime, type Choice, type DiffRow } from "../drafts";
import { addDays, formatDate, formatMinutes, hrefWith, inclusionOf, isLocalDate, isUuid, readPageState, recordStatusLabel, safeReturn, type ViewState } from "../model";
import { canonicalZone, isLocalTime, isValidTimezone, localPartsIn, resolveLocalTime, splitZoned } from "../zoned";

// URLs, drafts, exact Command payloads and display helpers of the sleep and health slice.
// Pure: no fetch, no DOM. The read shapes are the frozen contract (type-only imports).
export type { HealthMetric, HealthUnit, MeasurementPage, MeasurementRecord, MeasurementView, SleepPage, SleepRecord, SleepSummary, SleepView } from "@/contracts/lp2-health";

export const sleepPath = "/domains/sleep";
/** The bounded page size asked of both health Queries; each list continues with its cursor. */
export const healthLimit = 30;

/** The sleep page's view: a route of its own, so no Domain filter is carried. */
export const healthState = (state: ViewState): ViewState => ({ ...state, domains: [] });
const listParams = (state: ViewState, cursor?: string) => {
  const params = new URLSearchParams({ from: state.from, to: state.to, tz: state.tz, status: state.status, limit: String(healthLimit) });
  if (cursor) params.set("cursor", cursor);
  return params;
};
export const sleepListUrl = (state: ViewState, cursor?: string) => `/api/lp2/sleep?${listParams(state, cursor)}`;
export function measurementListUrl(state: ViewState, metric: HealthMetric | null, cursor?: string): string {
  const params = listParams(state, cursor);
  if (metric) params.set("metric", metric);
  return `/api/lp2/measurements?${params}`;
}
export const sleepUrl = (id: string) => `/api/lp2/sleep?id=${encodeURIComponent(id)}`;
export const measurementUrl = (id: string) => `/api/lp2/measurements?id=${encodeURIComponent(id)}`;

export const sleepHomeHref = (state: ViewState) => hrefWith(sleepPath, healthState(state));
export const sleepHref = (id: string, state: ViewState, returnTo?: string) => hrefWith(`/records/sleep/${id}`, healthState(state), { return: returnTo });
export const measurementHref = (id: string, state: ViewState, returnTo?: string) => hrefWith(`/records/measurement/${id}`, healthState(state), { return: returnTo });

const healthDetail = /^\/records\/(sleep|measurement)\/([^/]+)$/;
/**
 * A return target of the health pages: any target the shared safeReturn accepts, or the sleep page
 * and the two health detail paths (strict UUID), with the query rebuilt from validated view state.
 */
export function healthReturn(raw: string | null | undefined, now: Date): string | null {
  const shared = safeReturn(raw, now);
  if (shared) return shared;
  if (typeof raw !== "string" || raw.length > 1000 || !raw.startsWith("/") || raw.startsWith("//") || /[\\\s]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw, "http://lp2.invalid"); } catch { return null; }
  if (url.origin !== "http://lp2.invalid") return null;
  const detail = healthDetail.exec(url.pathname);
  if (url.pathname !== sleepPath && !(detail && isUuid(detail[2]))) return null;
  const { state } = readPageState(url.pathname, key => url.searchParams.get(key), now);
  return hrefWith(url.pathname, healthState(state));
}

/** The id a health Command answers with, read structurally from the shared result; null unless a well-formed id. */
export function resultId(result: CommandResult, field: "sleep_id" | "measurement_id"): string | null {
  const value: unknown = (result as unknown as Record<string, unknown>)[field];
  return typeof value === "string" && isUuid(value) ? value : null;
}

/**
 * Appends a continuation page. The Queries hold no snapshot across pages, so a record corrected
 * between reads may come again: each id is kept once, at the revision read last.
 */
export function mergeHealthPages<T>(shown: readonly T[], next: readonly T[], identity: (item: T) => { id: string; revision: number }): T[] {
  const newest = new Map<string, T>();
  for (const item of [...shown, ...next]) {
    const kept = newest.get(identity(item).id);
    if (!kept || identity(item).revision > identity(kept).revision) newest.set(identity(item).id, item);
  }
  const emitted = new Set<string>();
  return [...shown, ...next].filter(item => {
    const { id } = identity(item);
    if (newest.get(id) !== item || emitted.has(id)) return false;
    emitted.add(id);
    return true;
  });
}
export const sleepIdentity = (view: SleepView) => ({ id: view.sleep.id, revision: view.sleep.revision });
export const measurementIdentity = (view: MeasurementView) => ({ id: view.measurement.id, revision: view.measurement.revision });

// ---------- Display ----------
export const qualityLabels: Record<number, string> = { 1: "悪い", 2: "やや悪い", 3: "ふつう", 4: "やや良い", 5: "良い" };
export const conditionLabels: Record<number, string> = { 1: "不調", 2: "やや不調", 3: "ふつう", 4: "やや好調", 5: "好調" };
/** An unrecorded value is named as such, never shown as zero. */
export const unrecorded = "未記録";
export const qualityText = (quality: number | null) => quality === null ? unrecorded : `${quality}（${qualityLabels[quality] ?? "5段階"}）`;
export const sleepMinutesText = (minutes: number | null) => minutes === null ? unrecorded : formatMinutes(minutes);

export const metrics = ["body_weight", "body_temperature", "resting_heart_rate", "condition", "step_count"] as const satisfies readonly HealthMetric[];
export const metricLabels: Record<HealthMetric, string> = { body_weight: "体重", body_temperature: "体温", resting_heart_rate: "安静時心拍数", condition: "体調（5段階）", step_count: "歩数（1日）" };
export const metricUnits: Record<HealthMetric, HealthUnit> = { body_weight: "kg", body_temperature: "celsius", resting_heart_rate: "bpm", condition: "score_1_5", step_count: "steps" };
const unitTexts: Record<HealthUnit, string> = { kg: "kg", celsius: "℃", bpm: "拍/分", score_1_5: "5段階", steps: "歩" };
export const unitText = (unit: HealthUnit) => unitTexts[unit] ?? unit;
/** A stored value as read (at most 3 decimals, so String is exact) with its unit. */
export function valueText(value: number, unit: HealthUnit): string {
  if (unit === "score_1_5") return `${value} / 5（${conditionLabels[value] ?? "5段階"}）`;
  return unit === "kg" ? `${String(value)} kg` : `${String(value)} ${unitText(unit)}`;
}
const methodLabels: Record<MeasurementRecord["method"], string> = { manual: "手入力", file: "ファイルから取り込み", synthetic: "テスト用の合成データ", device: "機器から取り込み" };
export const methodLabel = (method: string) => methodLabels[method as MeasurementRecord["method"]] ?? "記録方法不明";
/** The stored method with its stored source label, as recorded. */
export const methodText = (record: { method: string; source_label: string | null }) => record.source_label ? `${methodLabel(record.method)}（${record.source_label}）` : methodLabel(record.method);
/** Whether a source item is linked; says nothing about the method (a record without a link is not thereby manual). */
export const provenanceText = (sourceItemId: string | null) => sourceItemId ? "根拠の項目にリンクしています" : "根拠へのリンクなし";

/** Status and whether the period summaries count the record (only active and user-confirmed records count). */
export function healthInclusionText(record: { status: string; certainty: string }): string {
  switch (inclusionOf(record)) {
    case "counted": return "有効（期間の集計に含めます）";
    case "not_active": return `${recordStatusLabel(record.status)}（期間の集計に含めません）`;
    case "not_user_confirmed": return "有効・本人の確認なし（期間の集計に含めません）";
  }
}

/** The linked bed interval while it is active; a bed cancelled on its own is not part of the sleep's content. */
export const activeBed = (view: SleepView) => view.bed && view.bed.activity.status === "active" ? view.bed.activity : null;
/** A bed link kept as history: linked, but not active (cancelled on its own) or not readable. */
export const historyBed = (view: SleepView) => view.sleep.bed_activity_id !== null && !activeBed(view);
export function bedText(view: SleepView): string {
  if (view.bed) {
    const text = describeTime(view.bed.activity.time);
    return view.bed.activity.status === "active" ? text : `${text}・${recordStatusLabel(view.bed.activity.status)}`;
  }
  return view.sleep.bed_activity_id ? "記録した就床区間を読み込めませんでした" : unrecorded;
}
/** Short bed figure for a list row. */
export function bedMinutesText(view: SleepView): string {
  if (!view.bed) return view.sleep.bed_activity_id ? "確認できません" : unrecorded;
  const minutes = formatMinutes(view.bed.activity.time.minutes);
  return view.bed.activity.status === "active" ? minutes : `${minutes}（${recordStatusLabel(view.bed.activity.status)}）`;
}

/** Local wall time of a stored instant in the record's own zone. */
const wallIn = (text: string, timezone: string) => localPartsIn(Date.parse(text), timezone);
export function measuredText(record: MeasurementRecord): string {
  if (!record.measured_at) return `${formatDate(record.measured_on)}（時刻なし）`;
  return `${formatDate(record.measured_on)} ${wallIn(record.measured_at, record.timezone).time}`;
}

// ---------- Sleep drafts and payloads ----------
export type Quality = "" | "1" | "2" | "3" | "4" | "5";
/**
 * keepBed (corrections only): the sleep's link to a bed interval that is no longer active stays as
 * history. While it is kept, the sleep date and zone stay the stored ones, which agree with that bed.
 */
export interface SleepDraft {
  date: string; timezone: string; hours: string; minutes: string; quality: Quality; note: string;
  withBed: boolean; startDate: string; startTime: string; endDate: string; endTime: string; startChoice: Choice; endChoice: Choice;
  keepBed: boolean; unchangedBed: boolean;
}
export type SleepField = "date" | "timezone" | "sleep" | "start" | "end" | "content";
export type SleepErrors = Partial<Record<SleepField, string>>;
export interface BedInput { kind: "interval"; start: string; end: string; timezone: string }
export interface BedKeep { kind: "keep" }
export interface SleepContent { sleep_date: string; timezone: string; sleep_minutes: number | null; quality: number | null; note: string | null; bed: BedInput | null }
/** A correction that leaves the linked bed as it is; never a create. */
export type KeptSleep = Omit<SleepContent, "bed"> & { bed: BedKeep };
export type SleepEntry = SleepContent | KeptSleep;
export const keepsBed = (content: SleepEntry): content is KeptSleep => content.bed !== null && content.bed.kind === "keep";
export type Built<T, E> = { ok: true; value: T } | { ok: false; errors: E };

export function emptySleepDraft(today: string, timezone: string): SleepDraft {
  return { date: today, timezone, hours: "", minutes: "", quality: "", note: "", withBed: false,
    startDate: addDays(today, -1), startTime: "", endDate: today, endTime: "", startChoice: "", endChoice: "", keepBed: false, unchangedBed: false };
}
/** A stored repeated wall time keeps the occurrence its own instant already chose. */
function choiceOf(text: string, timezone: string): Choice {
  const { date, time } = wallIn(text, timezone);
  const resolved = resolveLocalTime(date, time, timezone);
  if (resolved.kind !== "ambiguous") return "";
  const instant = Date.parse(text);
  return instant === Date.parse(resolved.earlier) ? "earlier" : instant === Date.parse(resolved.later) ? "later" : "";
}
/**
 * Draft prefilled from the stored sleep, so a correction starts from the current values. A bed link
 * kept as history is retained by default; dropping it is the person's explicit choice.
 */
export function sleepDraftFrom(view: SleepView): SleepDraft {
  const sleep = view.sleep, bed = activeBed(view);
  const draft = emptySleepDraft(sleep.sleep_date, sleep.timezone);
  draft.keepBed = historyBed(view);
  if (sleep.sleep_minutes !== null) { draft.hours = String(Math.floor(sleep.sleep_minutes / 60)); draft.minutes = String(sleep.sleep_minutes % 60); }
  if (sleep.quality !== null) draft.quality = String(sleep.quality) as Quality;
  draft.note = sleep.note ?? "";
  if (bed) {
    const start = wallIn(bed.time.start, bed.time.timezone), end = wallIn(bed.time.end, bed.time.timezone);
    Object.assign(draft, { withBed: true, startDate: start.date, startTime: start.time, endDate: end.date, endTime: end.time,
      startChoice: choiceOf(bed.time.start, bed.time.timezone), endChoice: choiceOf(bed.time.end, bed.time.timezone), unchangedBed: true });
  }
  return draft;
}
const wholeNumber = /^[0-9]{1,2}$/;
/** Hours and minutes as typed; both empty is unknown (null), never zero. */
function parseSleepMinutes(hours: string, minutes: string): { value: number | null } | { error: string } {
  const h = hours.trim(), m = minutes.trim();
  if (!h && !m) return { value: null };
  if ((h && !wholeNumber.test(h)) || (m && !wholeNumber.test(m))) return { error: "眠った時間は、時間と分を整数で入力してください。" };
  if (Number(m || 0) > 59) return { error: "分は0〜59で入力してください。" };
  const total = Number(h || 0) * 60 + Number(m || 0);
  return total > 1440 ? { error: "眠った時間は24時間以内で入力してください。" } : { value: total };
}
/** The shared interval messages (drafts.ts buildTime) in the words of the bed fields. */
const bedWords = (text: string) => text.replace("終了は開始より後の時刻", "布団を出た時刻は、布団に入った時刻より後の時刻")
  .replace("開始の", "布団に入った").replace("終了の", "布団を出た").replace(/^時間帯は/, "布団にいた時間帯は");
/**
 * Validated sleep content. With a bed interval, the sleep date is the day it ends in the record's zone.
 * A kept bed link (corrections only) sends keep with the stored date and zone; it never builds a new interval.
 */
export function buildSleep(draft: SleepDraft): Built<SleepEntry, SleepErrors> {
  const errors: SleepErrors = {};
  const zoneOk = isValidTimezone(draft.timezone);
  if (!zoneOk) errors.timezone = "タイムゾーンをAsia/Tokyoのような地域名で入力してください。";
  const minutes = parseSleepMinutes(draft.hours, draft.minutes);
  if ("error" in minutes) errors.sleep = minutes.error;
  const quality = draft.quality ? Number(draft.quality) : null;
  if (draft.keepBed) {
    if (!isLocalDate(draft.date)) errors.date = "睡眠の日付（起きた日）を入力してください。";
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, value: { sleep_date: draft.date, timezone: draft.timezone, sleep_minutes: "value" in minutes ? minutes.value : null, quality, note: draft.note.trim() || null, bed: { kind: "keep" } } };
  }
  let bed: BedInput | null = null, sleepDate = draft.date;
  if (draft.withBed && draft.unchangedBed) {
    // No wall-time fields changed: keep the exact canonical Activity, including its original zone.
    if (!isLocalDate(draft.date)) errors.date = "睡眠の日付（起きた日）を入力してください。";
    if (Object.keys(errors).length) return { ok: false, errors };
    return { ok: true, value: { sleep_date: draft.date, timezone: draft.timezone, sleep_minutes: "value" in minutes ? minutes.value : null,
      quality, note: draft.note.trim() || null, bed: { kind: "keep" } } };
  }
  if (draft.withBed) {
    if (zoneOk) {
      const built = buildTime({ mode: "interval", date: "", minutes: "", startDate: draft.startDate, startTime: draft.startTime, endDate: draft.endDate, endTime: draft.endTime,
        timezone: draft.timezone, startChoice: draft.startChoice, endChoice: draft.endChoice });
      if (built.ok && built.value.kind === "interval") { bed = built.value; sleepDate = splitZoned(bed.end).date; }
      else if (!built.ok) {
        if (built.errors.start) errors.start = bedWords(built.errors.start);
        if (built.errors.end) errors.end = bedWords(built.errors.end);
      }
    }
  } else if (!isLocalDate(draft.date)) errors.date = "睡眠の日付（起きた日）を入力してください。";
  if (Object.keys(errors).length) return { ok: false, errors };
  const sleepMinutes = "value" in minutes ? minutes.value : null;
  if (sleepMinutes === null && quality === null && bed === null) return { ok: false, errors: { content: "眠った時間・睡眠の質・布団にいた時間帯のうち、1つ以上を入力してください。" } };
  return { ok: true, value: { sleep_date: sleepDate, timezone: draft.timezone, sleep_minutes: sleepMinutes, quality, note: draft.note.trim() || null, bed } };
}
export const sleepCreatePayload = (key: string, content: SleepContent) => ({
  operation_key: key, sleep_date: content.sleep_date, timezone: content.timezone, sleep_minutes: content.sleep_minutes, quality: content.quality, note: content.note, bed: content.bed,
});
/**
 * bed: keep leaves the linked bed as it is (active or cancelled); null removes the link and cancels
 * an active bed; an interval updates the active bed. expected_revisions is the whole set of refs read.
 */
export const sleepCorrectPayload = (key: string, content: SleepEntry, id: string, refs: RecordRef[]) => ({
  operation_key: key, sleep_date: content.sleep_date, timezone: content.timezone, sleep_minutes: content.sleep_minutes, quality: content.quality, note: content.note, bed: content.bed,
  sleep_id: id, expected_revisions: refs,
});
export const sleepCancelPayload = (key: string, id: string, refs: RecordRef[]) => ({ operation_key: key, sleep_id: id, expected_revisions: refs });

/** A bed link kept as history, as a correction describes it. */
export const historyBedText = (view: SleepView) => view.bed
  ? `${recordStatusLabel(view.bed.activity.status)}の就床区間（${describeTime(view.bed.activity.time)}）` : "読み込めなかった就床区間";

/** Before/after rows of a sleep correction; changed compares values, not their display. */
export function sleepDiffRows(before: SleepView, after: SleepEntry): DiffRow[] {
  const sleep = before.sleep, bed = activeBed(before), history = historyBed(before);
  const bedBefore = bed ? describeTime(bed.time) : history ? `なし（${historyBedText(before)}との関連があります）` : "なし";
  const keep = keepsBed(after), interval = after.bed && after.bed.kind === "interval" ? after.bed : null;
  const bedAfter = keep ? (bed ? describeTime(bed.time) : `なし（${historyBedText(before)}との関連を残します）`)
    : interval ? describeTime(interval) : bed ? "なし（今の就床区間を取消します）" : history ? "なし（取消済みの就床区間との関連を外します）" : "なし";
  const bedChanged = keep ? false : bed ? !interval || !sameTime(bed.time, interval) : history || interval !== null;
  return [
    { label: "睡眠の日付", before: formatDate(sleep.sleep_date), after: formatDate(after.sleep_date), changed: sleep.sleep_date !== after.sleep_date },
    { label: "眠った時間", before: sleepMinutesText(sleep.sleep_minutes), after: sleepMinutesText(after.sleep_minutes), changed: sleep.sleep_minutes !== after.sleep_minutes },
    { label: "睡眠の質", before: qualityText(sleep.quality), after: qualityText(after.quality), changed: sleep.quality !== after.quality },
    { label: "布団にいた時間帯", before: bedBefore, after: bedAfter, changed: bedChanged },
    { label: "メモ", before: sleep.note ?? "なし", after: after.note ?? "なし", changed: (sleep.note ?? null) !== after.note },
    { label: "タイムゾーン", before: sleep.timezone, after: after.timezone, changed: canonicalZone(sleep.timezone) !== canonicalZone(after.timezone) },
  ];
}

// ---------- Measurement drafts and payloads ----------
export interface MeasurementDraft { metric: HealthMetric; value: string; date: string; time: string; timezone: string; choice: Choice; note: string }
export type MeasurementField = "value" | "date" | "time" | "timezone";
export type MeasurementErrors = Partial<Record<MeasurementField, string>>;
export interface MeasurementContent { measured_on: string; measured_at: string | null; timezone: string; metric: HealthMetric; value: number; unit: HealthUnit; note: string | null }

export function emptyMeasurementDraft(today: string, timezone: string, metric: HealthMetric = "body_weight"): MeasurementDraft {
  return { metric, value: "", date: today, time: "", timezone, choice: "", note: "" };
}
export function measurementDraftFrom(record: MeasurementRecord): MeasurementDraft {
  const draft = emptyMeasurementDraft(record.measured_on, record.timezone, record.metric);
  draft.value = String(record.value);
  draft.note = record.note ?? "";
  if (record.measured_at) { draft.time = wallIn(record.measured_at, record.timezone).time; draft.choice = choiceOf(record.measured_at, record.timezone); }
  return draft;
}
const exactDecimal = /^(0|[1-9][0-9]{0,5})(\.[0-9]{1,3})?$/;
/** The typed value, exact with at most 3 decimals and inside the metric's range; empty is not zero. */
export function parseHealthValue(text: string, metric: HealthMetric): { value: number } | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { error: metric === "condition" ? "体調を1〜5から選んでください。" : "値を入力してください。" };
  if (!exactDecimal.test(trimmed)) return { error: "値は半角の数字で、小数は3桁までで入力してください。" };
  const value = Number(trimmed);
  switch (metric) {
    case "body_weight": return value > 0 && value <= 1000 ? { value } : { error: "体重は0より大きく1000以下のkgで入力してください。" };
    case "body_temperature": return value > 0 && value <= 100 ? { value } : { error: "体温は0より大きく100以下の℃で入力してください。" };
    case "resting_heart_rate": return Number.isInteger(value) && value >= 1 && value <= 500 ? { value } : { error: "安静時心拍数は1〜500の整数で入力してください。" };
    case "condition": return Number.isInteger(value) && value >= 1 && value <= 5 ? { value } : { error: "体調を1〜5から選んでください。" };
    case "step_count": return Number.isInteger(value) && value >= 1 && value <= 1000000 ? { value } : { error: "歩数は1〜1000000の整数で入力してください。" };
  }
}
export function buildMeasurement(draft: MeasurementDraft): Built<MeasurementContent, MeasurementErrors> {
  const errors: MeasurementErrors = {};
  const parsed = parseHealthValue(draft.value, draft.metric);
  if ("error" in parsed) errors.value = parsed.error;
  const zoneOk = isValidTimezone(draft.timezone);
  if (!zoneOk) errors.timezone = "タイムゾーンをAsia/Tokyoのような地域名で入力してください。";
  if (!isLocalDate(draft.date)) errors.date = "測った日を入力してください。";
  let measuredAt: string | null = null;
  const time = draft.time.trim();
  if (time && zoneOk && !errors.date) {
    const resolved = isLocalTime(time) ? resolveLocalTime(draft.date, time, draft.timezone) : { kind: "invalid" as const };
    if (resolved.kind === "exact") measuredAt = resolved.value;
    else if (resolved.kind === "ambiguous" && draft.choice) measuredAt = draft.choice === "earlier" ? resolved.earlier : resolved.later;
    else errors.time = resolved.kind === "ambiguous" ? "この時刻はこのタイムゾーンで2回あります。早い方か遅い方を選んでください。"
      : resolved.kind === "nonexistent" ? "この時刻は、このタイムゾーンでは時刻の切替で存在しません。" : "時刻を確認してください。";
  }
  if (Object.keys(errors).length || "error" in parsed) return { ok: false, errors };
  return { ok: true, value: { measured_on: draft.date, measured_at: measuredAt, timezone: draft.timezone, metric: draft.metric, value: parsed.value, unit: metricUnits[draft.metric], note: draft.note.trim() || null } };
}
const measurementFields = (key: string, content: MeasurementContent) => ({
  operation_key: key, measured_on: content.measured_on, measured_at: content.measured_at, timezone: content.timezone, metric: content.metric,
  value: content.value, unit: content.unit, note: content.note,
});
/** A new entry here is recorded by hand: method is manual and no source label is sent. */
export const measurementCreatePayload = (key: string, content: MeasurementContent) => ({ ...measurementFields(key, content), method: "manual" as const, source_label: null });
/**
 * A correction rewrites the typed content only: the original record's method and source label are
 * carried as stored (its source item link is kept by the backend), so provenance is never erased.
 */
export const measurementCorrectPayload = (key: string, content: MeasurementContent, original: MeasurementRecord, refs: RecordRef[]) => ({
  ...measurementFields(key, content), method: original.method, source_label: original.source_label, measurement_id: original.id, expected_revisions: refs,
});
export const measurementCancelPayload = (key: string, id: string, refs: RecordRef[]) => ({ operation_key: key, measurement_id: id, expected_revisions: refs });

const atText = (date: string, at: string | null, timezone: string) => at ? `${formatDate(date)} ${wallIn(at, timezone).time}` : `${formatDate(date)}（時刻なし）`;
export function measurementDiffRows(before: MeasurementRecord, after: MeasurementContent): DiffRow[] {
  const sameAt = before.measured_at === null || after.measured_at === null ? before.measured_at === after.measured_at : Date.parse(before.measured_at) === Date.parse(after.measured_at);
  return [
    { label: "種類", before: metricLabels[before.metric] ?? before.metric, after: metricLabels[after.metric], changed: before.metric !== after.metric },
    { label: "値", before: valueText(before.value, before.unit), after: valueText(after.value, after.unit), changed: before.value !== after.value || before.unit !== after.unit },
    { label: "測った日時", before: atText(before.measured_on, before.measured_at, before.timezone), after: atText(after.measured_on, after.measured_at, after.timezone),
      changed: before.measured_on !== after.measured_on || !sameAt },
    { label: "メモ", before: before.note ?? "なし", after: after.note ?? "なし", changed: (before.note ?? null) !== after.note },
    { label: "タイムゾーン", before: before.timezone, after: after.timezone, changed: canonicalZone(before.timezone) !== canonicalZone(after.timezone) },
    { label: "記録方法", before: methodText(before), after: `${methodText(before)}（元のまま）`, changed: false },
    { label: "根拠へのリンク", before: provenanceText(before.source_item_id), after: `${provenanceText(before.source_item_id)}（元のまま）`, changed: false },
  ];
}
