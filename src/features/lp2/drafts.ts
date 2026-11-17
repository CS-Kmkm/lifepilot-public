import { addDays, domains, domainText, formatDate, formatMinutes, isLocalDate, type Domain, type PlanOccupancy } from "./model";
import { canonicalZone, isValidTimezone, resolveLocalTime, splitZoned, zonedAt } from "./zoned";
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
export const unsavedInput = <T>(draft: T, initial: T, saved: boolean, optionsChanged = false) =>
  !saved && (optionsChanged || JSON.stringify(draft) !== JSON.stringify(initial));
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

// #211: the time of the Activity and plan forms (a new record and a correction) has no mode choice. The kind of
// time follows the fields that are filled, and the result is the same TimeInput the mode choice produced for the
// same facts, so the Commands receive what they did before. The other forms keep TimeDraft and TimeFields.
/** activity: an interval, a duration or unknown. plan: an interval or a date with an optional estimate. interval: start and end only (a bed interval). */
export type EntryVariant = "activity" | "plan" | "interval";
export interface EntryOptions {
  variant: EntryVariant;
  /** A work background or protected slot has no estimate field, and a typed estimate is never read. */
  noEstimate?: boolean;
}
export interface EntryTimeDraft {
  date: string; minutes: string; startTime: string; endTime: string;
  /** 日をまたぐ is open: endDate is the end's own date. Closed: the end is on date, or on the next day when its time is before the start. */
  crossDay: boolean; endDate: string; timezone: string;
  startChoice: Choice; endChoice: Choice;
  /** 時間は分からない (activities only): saved as unknown; the other time fields are not read. */
  unknown: boolean;
}
/** What the filled fields make: start and end, start and length, end and length, length only, a plan's date, unknown, or not enough. */
export type EntryShape = "interval" | "start-length" | "end-length" | "duration" | "date" | "unknown" | "missing";
export interface RecordEntryDraft { title: string; time: EntryTimeDraft; domains: Domain[] }

export function emptyEntryDraft(date: string, timezone: string): EntryTimeDraft {
  return { date, minutes: "", startTime: "", endTime: "", crossDay: false, endDate: date, timezone, startChoice: "", endChoice: "", unknown: false };
}
/** Whether the form shows the length (an Activity) or estimate (a plan) field. */
export const hasLengthField = (options: EntryOptions) => options.variant === "activity" || (options.variant === "plan" && !options.noEstimate);
export function entryShape(draft: EntryTimeDraft, options: EntryOptions): EntryShape {
  if (options.variant === "activity" && draft.unknown) return "unknown";
  const start = !!draft.startTime, end = !!draft.endTime, length = hasLengthField(options) && draft.minutes.trim() !== "";
  if (start && end) return "interval";
  if (length && start) return "start-length";
  if (length && end) return "end-length";
  if (start || end || options.variant === "interval") return "missing";
  if (options.variant === "activity") return length ? "duration" : "missing";
  return "date";
}
/** The end time is before the start time with 日をまたぐ closed: the end is on the next day. */
export const endsNextDay = (draft: EntryTimeDraft) => !draft.crossDay && !!draft.startTime && !!draft.endTime && draft.endTime < draft.startTime;
/** The date the typed end time is on. */
export function entryEndDate(draft: EntryTimeDraft): string {
  if (draft.crossDay) return draft.endDate;
  return endsNextDay(draft) && isLocalDate(draft.date) ? addDays(draft.date, 1) : draft.date;
}
/** Time input in the shape the Command schemas accept, derived from the filled fields. */
export function buildEntryTime(draft: EntryTimeDraft, options: EntryOptions): Built<TimeInput> {
  const errors: FieldErrors = {}, ambiguities: Ambiguity[] = [];
  const fail = () => ({ ok: false as const, errors, ambiguities });
  const shape = entryShape(draft, options);
  const lengthName = options.variant === "plan" ? "見積" : "長さ";
  if (!isLocalDate(draft.date)) { errors.date = "日付を入力してください。"; return fail(); }
  switch (shape) {
    case "unknown": return { ok: true, value: { kind: "unknown", local_date: draft.date } };
    case "duration": {
      const minutes = parseMinutes(draft.minutes);
      if (minutes === null) { errors.minutes = "長さを1〜1440の分数で入力してください。"; return fail(); }
      return { ok: true, value: { kind: "duration", local_date: draft.date, duration_minutes: minutes } };
    }
    case "date": {
      if (!hasLengthField(options)) return { ok: true, value: { kind: "date", local_date: draft.date, estimated_minutes: null } };
      const minutes = parseMinutes(draft.minutes);
      if (draft.minutes.trim() && minutes === null) { errors.minutes = "見積は1〜1440の分数で入力するか、空欄にしてください。"; return fail(); }
      return { ok: true, value: { kind: "date", local_date: draft.date, estimated_minutes: minutes } };
    }
    case "missing": {
      const or = hasLengthField(options) ? `か${lengthName}` : "";
      if (options.variant === "interval" || !hasLengthField(options) && (draft.startTime || draft.endTime)) {
        if (!draft.startTime) errors.start = "開始時刻を入力してください。";
        if (!draft.endTime) errors.end = "終了時刻を入力してください。";
      } else if (draft.startTime) errors.end = `終了時刻${or}を入力してください。`;
      else if (draft.endTime) errors.start = `開始時刻${or}を入力してください。`;
      else errors.minutes = "長さか時刻を入力するか、「時間は分からない」を選んでください。";
      return fail();
    }
  }
  if (!isValidTimezone(draft.timezone)) { errors.timezone = "タイムゾーンをAsia/Tokyoのような地域名で入力してください。"; return fail(); }
  if (draft.crossDay && !isLocalDate(draft.endDate)) { errors.end = "終了日を入力してください。"; return fail(); }
  let start: string | null = null, end: string | null = null;
  if (shape === "interval") {
    start = resolveWall("start", draft.date, draft.startTime, draft.timezone, draft.startChoice, errors, ambiguities);
    end = resolveWall("end", entryEndDate(draft), draft.endTime, draft.timezone, draft.endChoice, errors, ambiguities);
  } else {
    const minutes = parseMinutes(draft.minutes);
    if (minutes === null) { errors.minutes = `${lengthName}を1〜1440の分数で入力してください。`; return fail(); }
    if (shape === "start-length") {
      start = resolveWall("start", draft.date, draft.startTime, draft.timezone, draft.startChoice, errors, ambiguities);
      end = start === null ? null : zonedAt(Date.parse(start) + minutes * 60_000, draft.timezone);
    } else {
      end = resolveWall("end", draft.crossDay ? draft.endDate : draft.date, draft.endTime, draft.timezone, draft.endChoice, errors, ambiguities);
      start = end === null ? null : zonedAt(Date.parse(end) - minutes * 60_000, draft.timezone);
    }
    if ((start === null || end === null) && !errors.start && !errors.end) errors[shape === "start-length" ? "end" : "start"] = "このタイムゾーンでは計算できない時刻です。時刻を入力してください。";
  }
  if (start === null || end === null) return fail();
  const minutes = (Date.parse(end) - Date.parse(start)) / 60_000;
  if (minutes <= 0) { errors.end = "終了は開始より後の時刻にしてください。"; return fail(); }
  if (minutes > maximumIntervalMinutes) { errors.end = "時間帯は31日以内で入力してください。"; return fail(); }
  return { ok: true, value: { kind: "interval", start, end, timezone: draft.timezone } };
}
/** Validated content of the Activity or plan form. */
export function buildEntryContent(draft: RecordEntryDraft, options: EntryOptions, titleRequired = true): Built<Content> {
  const titleError = checkTitle(draft.title, titleRequired);
  const time = buildEntryTime(draft.time, options);
  if (titleError || !time.ok) return { ok: false, errors: { ...(time.ok ? {} : time.errors), ...(titleError ? { title: titleError } : {}) }, ambiguities: time.ok ? [] : time.ambiguities };
  return { ok: true, value: { title: draft.title.trim() || null, time: time.value, domains: [...draft.domains] } };
}
const timed = (shape: EntryShape) => shape === "interval" || shape === "start-length" || shape === "end-length";
/**
 * What the form shows about a derived time once it is complete: the computed length of a start and an end, the
 * computed other end of a time and a length, and an end on the next day. Null fields when there is nothing to show.
 */
export function entryPreview(draft: EntryTimeDraft, options: EntryOptions): { minutes: number | null; note: string | null } {
  const shape = entryShape(draft, options);
  if (!timed(shape)) return { minutes: null, note: null };
  const nextDay = shape === "interval" && endsNextDay(draft);
  const built = buildEntryTime(draft, options);
  if (!built.ok || built.value.kind !== "interval") return { minutes: null, note: nextDay ? "終了が開始より前なので、終了は翌日として記録します。" : null };
  const start = splitZoned(built.value.start), end = splitZoned(built.value.end);
  const minutes = Math.round((Date.parse(built.value.end) - Date.parse(built.value.start)) / 60_000);
  const at = (part: { date: string; time: string }) => `${part.date === draft.date ? "" : `${formatDate(part.date)} `}${part.time}`;
  if (shape === "start-length") return { minutes, note: `終了は${at(end)}になります（開始＋${formatMinutes(minutes)}）。` };
  if (shape === "end-length") return { minutes, note: `開始は${at(start)}になります（終了−${formatMinutes(minutes)}）。` };
  return { minutes, note: nextDay ? `終了が開始より前なので、${formatDate(end.date)} ${end.time}（翌日）として記録します。` : null };
}
/** Draft prefilled from a stored Activity or plan time: a correction starts from the current values, and left unchanged it is the same time. */
export function entryDraftFromTime(time: ActivityTime | ScheduleTime, fallbackZone: string): EntryTimeDraft {
  if (time.kind === "interval") {
    const start = splitZoned(time.start), end = splitZoned(time.end);
    const draft = { ...emptyEntryDraft(start.date, time.timezone), startTime: start.time, endTime: end.time, startChoice: storedChoice(time.start, time.timezone), endChoice: storedChoice(time.end, time.timezone) };
    return entryEndDate(draft) === end.date ? draft : { ...draft, crossDay: true, endDate: end.date };
  }
  const draft = emptyEntryDraft(time.local_date, fallbackZone);
  if (time.kind === "duration") return { ...draft, minutes: String(time.duration_minutes) };
  if (time.kind === "unknown") return { ...draft, unknown: true };
  return { ...draft, minutes: time.estimated_minutes === null ? "" : String(time.estimated_minutes) };
}
/** The protected-slot read (#97) for a complete interval of the form; null otherwise, since a date has no time window. */
export function entryProtectedOverlapUrl(draft: EntryTimeDraft, options: EntryOptions, exclude?: string): string | null {
  if (!timed(entryShape(draft, options))) return null;
  const built = buildEntryTime(draft, options);
  return built.ok ? protectedOverlapUrlOf(built.value, exclude) : null;
}
