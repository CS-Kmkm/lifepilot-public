import { domains, domainText, formatDate, formatMinutes, isLocalDate, type Domain, type PlanOccupancy } from "./model";
import { canonicalZone, isValidTimezone, resolveLocalTime, splitZoned } from "./zoned";
import type { ActivityTime, RecordRef, ScheduleTime } from "./api";

// Form drafts and the exact Command payloads built from them. Pure, so the shortest
// paths and the time-zone rules are unit-tested without a browser.
export type TimeMode = "duration" | "interval" | "unknown" | "date";
export type Choice = "" | "earlier" | "later";
export interface TimeDraft {
  mode: TimeMode; date: string; minutes: string;
  startDate: string; startTime: string; endDate: string; endTime: string; timezone: string;
  startChoice: Choice; endChoice: Choice;
}
export type DraftField = "title" | "date" | "minutes" | "start" | "end" | "timezone";
export type FieldErrors = Partial<Record<DraftField, string>>;
export interface Ambiguity { field: "start" | "end"; earlier: string; later: string }
export type TimeInput =
  | { kind: "interval"; start: string; end: string; timezone: string }
  | { kind: "duration"; local_date: string; duration_minutes: number }
  | { kind: "unknown"; local_date: string }
  | { kind: "date"; local_date: string; estimated_minutes: number | null };
export type Built<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors; ambiguities: Ambiguity[] };

export const maximumMinutes = 1440;
const maximumIntervalMinutes = 31 * 1440;
const maximumTitleLength = 500;

export function emptyTimeDraft(mode: TimeMode, date: string, timezone: string): TimeDraft {
  return { mode, date, minutes: "", startDate: date, startTime: "", endDate: date, endTime: "", timezone, startChoice: "", endChoice: "" };
}
/** Whole minutes 1..1440 written as plain digits; anything else is refused, not rounded. */
export function parseMinutes(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[0-9]{1,4}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= maximumMinutes ? value : null;
}
function resolveWall(field: "start" | "end", date: string, time: string, timezone: string, choice: Choice, errors: FieldErrors, ambiguities: Ambiguity[]): string | null {
  const label = field === "start" ? "開始" : "終了";
  if (!isLocalDate(date) || !time) { errors[field] = `${label}の日付と時刻を入力してください。`; return null; }
  const resolved = resolveLocalTime(date, time, timezone);
  if (resolved.kind === "invalid") { errors[field] = `${label}の日付と時刻を確認してください。`; return null; }
  if (resolved.kind === "nonexistent") { errors[field] = `${label}の時刻は、このタイムゾーンでは時刻の切替で存在しません。別の時刻を入力してください。`; return null; }
  if (resolved.kind === "exact") return resolved.value;
  if (choice) return choice === "earlier" ? resolved.earlier : resolved.later;
  ambiguities.push({ field, earlier: resolved.earlier, later: resolved.later });
  errors[field] = `${label}の時刻はこのタイムゾーンで2回あります。早い方か遅い方を選んでください。`;
  return null;
}
/** Time input in the shape the Command schemas accept. */
export function buildTime(draft: TimeDraft): Built<TimeInput> {
  const errors: FieldErrors = {}, ambiguities: Ambiguity[] = [];
  const fail = () => ({ ok: false as const, errors, ambiguities });
  if (draft.mode === "interval") {
    if (!isValidTimezone(draft.timezone)) { errors.timezone = "タイムゾーンをAsia/Tokyoのような地域名で入力してください。"; return fail(); }
    const start = resolveWall("start", draft.startDate, draft.startTime, draft.timezone, draft.startChoice, errors, ambiguities);
    const end = resolveWall("end",draft.endDate, draft.endTime, draft.timezone, draft.endChoice, errors, ambiguities);
    if (start === null || end === null) return fail();
    const minutes = (Date.parse(end) - Date.parse(start)) / 60_000;
    if (minutes <= 0) { errors.end = "終了は開始より後の時刻にしてください。"; return fail(); }
    if (minutes > maximumIntervalMinutes) { errors.end = "時間帯は31日以内で入力してください。"; return fail(); }
    return { ok: true, value: { kind: "interval", start, end, timezone: draft.timezone } };
  }
  if (!isLocalDate(draft.date)) { errors.date = "日付を入力してください。"; return fail(); }
  if (draft.mode === "unknown") return { ok: true, value: { kind: "unknown", local_date: draft.date } };
  const minutes = parseMinutes(draft.minutes);
  if (draft.mode === "date") {
    if (draft.minutes.trim() && minutes === null) { errors.minutes = "見積は1〜1440の分数で入力するか、空欄にしてください。"; return fail(); }
    return { ok: true, value: { kind: "date", local_date: draft.date, estimated_minutes: minutes } };
  }
  if (minutes === null) { errors.minutes = "時間を1〜1440の分数で入力してください。"; return fail(); }
  return { ok: true, value: { kind: "duration", local_date: draft.date, duration_minutes: minutes } };
}
export function checkTitle(title: string, required: boolean): string | null {
  const trimmed = title.trim();
  if (!trimmed) return required ? "内容を入力してください。" : null;
  if ([...trimmed].length > maximumTitleLength || trimmed.includes("\u0000")) return "内容は500文字以内で入力してください。";
  return null;
}
export interface RecordDraft { title: string; time: TimeDraft; domains: Domain[] }
export interface Content { title: string | null; time: TimeInput; domains: Domain[] }
/** Validated content of an Activity or plan form; a plan always needs a title. */
export function buildContent(draft: RecordDraft, titleRequired = true): Built<Content> {
  const titleError = checkTitle(draft.title, titleRequired);
  const time = buildTime(draft.time);
  if (titleError || !time.ok) return { ok: false, errors: { ...(time.ok ? {} : time.errors), ...(titleError ? { title: titleError } : {}) }, ambiguities: time.ok ? [] : time.ambiguities };
  return { ok: true, value: { title: draft.title.trim() || null, time: time.value, domains: [...draft.domains] } };
}

export const activityCreatePayload = (key: string, content: Content) => ({ operation_key: key, title: content.title, time: content.time, domains: content.domains });
export const activityCorrectPayload = (key: string, content: Content, id: string, kind: string, refs: RecordRef[]) =>
  ({ operation_key: key, title: content.title, activity_kind: kind, time: content.time, domains: content.domains, activity_id: id, expected_revisions: refs });
export const activityCancelPayload = (key: string, id: string, refs: RecordRef[]) => ({ operation_key: key, activity_id: id, expected_revisions: refs });
/** Input is unsaved once the draft differs from where it started or a choice outside it was changed, until it is saved. */
export const unsavedInput = (draft: RecordDraft, initial: RecordDraft, saved: boolean, optionsChanged = false) =>
  !saved && (optionsChanged || JSON.stringify(draft) !== JSON.stringify(initial));
/** The new-record notes for a plan; a work background or protected slot (#97) is never recorded as an actual, so it offers no 予定どおり. */
export const newPlanNotes = (occupancy: PlanOccupancy) => occupancy === "background"
  ? { about: "勤務の背景は、勤務時間のようにほかの予定や実績と重ねて置く枠です。日付か時間帯だけで作れます。", after: "保存すると予定の詳細を開きます。この予定は予定の時間に数えず、ここから実績は記録しません。" }
  : occupancy === "protected"
    ? { about: "保護枠は、休息を守る時間のように空けておきたい枠です。時間帯で作ると、重なる予定に「保護枠と重なります」と示します。", after: "保存すると予定の詳細を開きます。この予定は予定の時間に数えず、ここから実績は記録しません。" }
    : { about: "予定は実績とは別に残ります。日付と見積だけでも作れます。", after: "保存すると予定の詳細を開きます。そこから「予定どおり記録」できます。" };
/** A plan that occupies no time names its occupancy and never sends an estimate; a reserved plan omits the key, as before #97. */
export const scheduleCreatePayload = (key: string, content: Content, occupancy: PlanOccupancy = "reserved") => occupancy !== "reserved"
  ? { operation_key: key, title: content.title, time: content.time.kind === "date" ? { ...content.time, estimated_minutes: null } : content.time, domains: content.domains, occupancy }
  : { operation_key: key, title: content.title, time: content.time, domains: content.domains };
/**
 * The protected-slot read (#97) for a draft that is a complete, valid interval; null otherwise, since a
 * date has no time window. exclude leaves out the plan being corrected.
 */
export function protectedOverlapUrl(draft: TimeDraft, exclude?: string): string | null {
  if (draft.mode !== "interval") return null;
  const built = buildTime(draft);
  return built.ok ? protectedOverlapUrlOf(built.value, exclude) : null;
}
/** The same read for a validated time, such as the one a correction is about to send. */
export function protectedOverlapUrlOf(time: TimeInput, exclude?: string): string | null {
  if (time.kind !== "interval") return null;
  const params = new URLSearchParams({ protected_overlaps: "1", start: time.start, end: time.end, timezone: time.timezone });
  if (exclude) params.set("exclude", exclude);
  return `/api/lp2/schedules?${params}`;
}
export const scheduleCorrectPayload = (key: string, content: Content, id: string, refs: RecordRef[]) =>
  ({ operation_key: key, title: content.title, time: content.time, domains: content.domains, schedule_id: id, expected_revisions: refs });
export const scheduleCancelPayload = (key: string, id: string, refs: RecordRef[]) => ({ operation_key: key, schedule_id: id, expected_revisions: refs });
/** As planned sends no changes; a changed duration sends only that one field. */
export const recordFromPlanPayload = (key: string, plan: RecordRef, durationMinutes?: number) =>
  ({ operation_key: key, schedule: plan, ...(durationMinutes === undefined ? {} : { changes: { duration_minutes: durationMinutes } }) });

/** A stored repeated wall time keeps the candidate its own offset already chose. */
function storedChoice(stored: string, timezone: string): Choice {
  const { date, time } = splitZoned(stored), resolved = resolveLocalTime(date, time, timezone);
  return resolved.kind !== "ambiguous" ? "" : stored === resolved.earlier ? "earlier" : stored === resolved.later ? "later" : "";
}
/** Draft prefilled from a stored Activity or plan time, so a correction starts from the current values. */
export function draftFromTime(time: ActivityTime | ScheduleTime, fallbackZone: string): TimeDraft {
  if (time.kind === "interval") {
    const start = splitZoned(time.start), end = splitZoned(time.end);
    return { ...emptyTimeDraft("interval", start.date, time.timezone), startDate: start.date, startTime: start.time, endDate: end.date, endTime: end.time,
      startChoice: storedChoice(time.start, time.timezone), endChoice: storedChoice(time.end, time.timezone) };
  }
  const draft = emptyTimeDraft(time.kind, time.local_date, fallbackZone);
  if (time.kind === "duration") draft.minutes = String(time.duration_minutes);
  if (time.kind === "date" && time.estimated_minutes !== null) draft.minutes = String(time.estimated_minutes);
  return draft;
}

/** A wall time that occurs twice in its zone names which occurrence it is and its offset; other times add nothing. */
function occurrence(text: string, timezone: string): string {
  const { date, time, offset } = splitZoned(text), resolved = resolveLocalTime(date, time, timezone);
  if (resolved.kind !== "ambiguous") return "";
  const instant = Date.parse(text);
  const which = instant === Date.parse(resolved.earlier) ? "1回目・" : instant === Date.parse(resolved.later) ? "2回目・" : "";
  return `（${which}UTC${offset === "Z" ? "+00:00" : offset}）`;
}
export function describeTime(time: TimeInput | ActivityTime | ScheduleTime): string {
  switch (time.kind) {
    case "interval": {
      const start = splitZoned(time.start), end = splitZoned(time.end);
      const minutes = Math.round((Date.parse(time.end) - Date.parse(time.start)) / 60_000);
      return `${formatDate(start.date)} ${start.time}${occurrence(time.start, time.timezone)}〜${end.date === start.date ? "" : `${formatDate(end.date)} `}${end.time}${occurrence(time.end, time.timezone)}（${time.timezone}、${formatMinutes(minutes)}）`;
    }
    case "duration": return `${formatDate(time.local_date)} 時間だけ ${formatMinutes(time.duration_minutes)}（時刻なし）`;
    case "unknown": return `${formatDate(time.local_date)} 時間不明`;
    case "date": return `${formatDate(time.local_date)} ${time.estimated_minutes === null ? "見積なし" : `見積 ${formatMinutes(time.estimated_minutes)}`}`;
  }
}
type AnyTime = TimeInput | ActivityTime | ScheduleTime;
/**
 * Whether two times state the same facts: an interval's start and end instants and its canonical
 * record zone; a dated time's date and minutes. Display text and derived minutes are not compared,
 * so a repeated wall time moved to its other occurrence is a change even though it reads the same.
 */
export function sameTime(a: AnyTime, b: AnyTime): boolean {
  if (a.kind === "interval" || b.kind === "interval") {
    return a.kind === "interval" && b.kind === "interval" && Date.parse(a.start) === Date.parse(b.start) && Date.parse(a.end) === Date.parse(b.end)
      && canonicalZone(a.timezone) === canonicalZone(b.timezone);
  }
  if (a.kind !== b.kind || a.local_date !== b.local_date) return false;
  if (a.kind === "duration" && b.kind === "duration") return a.duration_minutes === b.duration_minutes;
  if (a.kind === "date" && b.kind === "date") return a.estimated_minutes === b.estimated_minutes;
  return true;
}
/** A Domain set in the fixed Domain order: the order a list was written in is not a fact. */
const domainSet = (values: readonly Domain[]) => domains.filter(domain => values.includes(domain));
export interface DiffRow { label: string; before: string; after: string; changed: boolean }
/** Before/after rows shown before a correction is sent; changed compares the values, not their display. */
export function diffRows(before: { title: string | null; time: AnyTime; domains: readonly Domain[] }, after: Content): DiffRow[] {
  const beforeDomains = domainSet(before.domains), afterDomains = domainSet(after.domains);
  return [
    { label: "内容", before: before.title ?? "（なし）", after: after.title ?? "（なし）", changed: (before.title ?? null) !== (after.title ?? null) },
    { label: "時間", before: describeTime(before.time), after: describeTime(after.time), changed: !sameTime(before.time, after.time) },
    { label: "領域", before: domainText(beforeDomains), after: domainText(afterDomains), changed: beforeDomains.join() !== afterDomains.join() },
  ];
}
