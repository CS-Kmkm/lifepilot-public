import type { CommandResult, RecordRef } from "../api";
import { describeTime, sameTime, type DiffRow, type TimeInput } from "../drafts";
import { addDays, domains, domainText, formatMinutes, formatQuantity, hrefWith, isUuid, todayIn, type Domain, type Status, type ViewState } from "../model";
import { localDateOf, splitZoned } from "../zoned";
import type { ExerciseActualSeries, ExerciseEntry, ExerciseItem, ExerciseMenu, ExerciseTime } from "@/contracts/lp2-exercise";

// Read DTOs, URLs, item validation and the exact Command payloads of the Exercise specialist screens.
// Pure: no fetch, no DOM. The contract types are type-only imports, so no server module reaches the browser.
export type { ExerciseActual, ExerciseActualSeries, ExerciseEntry, ExerciseEntryList, ExerciseItem, ExerciseList, ExerciseMenu, ExerciseTime } from "@/contracts/lp2-exercise";

/** Page size asked of both list Queries; the next page continues with the cursor bound to these exact conditions. */
export const pageLimit = 30;
export const maximumItems = 50;
const maximumNameLength = 500, maximumNoteLength = 1000;

export const entryKinds = ["plan", "session"] as const;
export type EntryKind = typeof entryKinds[number];
export const outcomes = ["pending", "skipped", "performed"] as const;
export type EntryOutcome = typeof outcomes[number];
export const menuStatuses = ["active", "cancelled", "all"] as const;
export type MenuStatus = typeof menuStatuses[number];
export const kindLabels: Record<EntryKind, string> = { plan: "予定", session: "実績" };
export const outcomeLabels: Record<EntryOutcome, string> = { pending: "未実施", skipped: "見送り", performed: "実施済み" };
export const outcomeFilterLabels: Record<EntryOutcome, string> = { pending: "未実施の予定（と未確認の実績）", skipped: "見送りの予定", performed: "実施済み（実績と、実績のある予定）" };
export const menuStatusLabels: Record<MenuStatus, string> = { active: "使えるメニュー", cancelled: "引退したメニュー", all: "すべてのメニュー" };

// ---------- URLs ----------

export interface EntryFilter { kind: EntryKind | null; outcome: EntryOutcome | null }
const isOneOf = <T extends string>(values: readonly T[], value: string | null): value is T => value !== null && (values as readonly string[]).includes(value);
/** Optional kind/outcome of the workspace URL; anything else falls back to "all" and is reported. */
export function readEntryFilter(get: (key: string) => string | null): { filter: EntryFilter; notices: string[] } {
  const kind = get("kind"), outcome = get("outcome"), notices: string[] = [];
  if (kind !== null && !isOneOf(entryKinds, kind)) notices.push("種類の指定を確認できないため、予定と実績の両方を表示しています。");
  if (outcome !== null && !isOneOf(outcomes, outcome)) notices.push("実施状況の指定を確認できないため、すべての実施状況を表示しています。");
  return { filter: { kind: isOneOf(entryKinds, kind) ? kind : null, outcome: isOneOf(outcomes, outcome) ? outcome : null }, notices };
}
/**
 * GET /api/lp2/exercise for the shown conditions: from/to/tz/status always, kind/outcome only when chosen, and the
 * page size. The route refuses any other key; a continuation appends &cursor= to exactly this URL.
 */
export function entriesUrl(view: { from: string; to: string; tz: string; status: Status }, filter: EntryFilter): string {
  const params = new URLSearchParams({ from: view.from, to: view.to, tz: view.tz, status: view.status });
  if (filter.kind) params.set("kind", filter.kind);
  if (filter.outcome) params.set("outcome", filter.outcome);
  params.set("limit", String(pageLimit));
  return `/api/lp2/exercise?${params}`;
}
export const entryUrl = (id: string) => `/api/lp2/exercise?id=${encodeURIComponent(id)}`;
/** GET /api/lp2/exercise-menus: the menu Query takes status, limit and cursor only. */
export const menusUrl = (status: MenuStatus) => `/api/lp2/exercise-menus?${new URLSearchParams({ status, limit: String(pageLimit) })}`;
export const menuUrl = (id: string) => `/api/lp2/exercise-menus?id=${encodeURIComponent(id)}`;

// ---------- Pages and links ----------

export const workspacePath = "/domains/exercise";
/** Exercise pages carry period, zone and status; the Domain is the route's own. */
const carried = (state: ViewState): ViewState => ({ ...state, domains: [] });
/** A bare workspace URL shows the calendar month of today: recent sessions and the plans ahead of them. */
export function exerciseState(state: ViewState, params: { has(key: string): boolean }, now: Date): ViewState {
  if (params.has("from") || params.has("to")) return carried(state);
  const today = todayIn(state.tz, now);
  const [year, month] = today.split("-").map(Number);
  return { ...carried(state), from: `${today.slice(0, 8)}01`, to: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) };
}
export const workspaceHref = (state: ViewState, filter?: EntryFilter, extra: Record<string, string | undefined> = {}) =>
  hrefWith(workspacePath, carried(state), { kind: filter?.kind ?? undefined, outcome: filter?.outcome ?? undefined, ...extra });
export const entryHref = (id: string, state: ViewState, returnTo: string) => hrefWith(`/records/exercise/${id}`, carried(state), { return: returnTo });
export const menuHref = (id: string, state: ViewState, returnTo: string) => hrefWith(`/records/exercise-menu/${id}`, carried(state), { return: returnTo });
export type CreatePanel = "plan" | "session" | "menu";
export const readCreatePanel = (value: string | null): CreatePanel | null => value === "plan" || value === "session" || value === "menu" ? value : null;

// ---------- Items ----------

export interface ItemDraft { key: string; name: string; note: string; sets: string; reps: string; distance: string; load: string }
export type ItemField = "name" | "note" | "sets" | "reps" | "distance" | "load";
/** Field errors by the row's screen key, so reordering or removing rows keeps each error on its own row. */
export type ItemErrors = Record<string, Partial<Record<ItemField, string>>>;
let itemSerial = 0;
/** key only identifies the row on screen; it is never sent. */
export const emptyItem = (): ItemDraft => ({ key: `item-${++itemSerial}`, name: "", note: "", sets: "", reps: "", distance: "", load: "" });
const decimalDraft = (value: string | null) => value === null ? "" : formatQuantity(value);
/** Drafts prefilled from stored items: an unknown value stays empty, a recorded 0kg stays 0. */
export const draftItems = (items: readonly ExerciseItem[]): ItemDraft[] => items.map(item => ({
  ...emptyItem(), name: item.name, note: item.note ?? "", sets: item.sets === null ? "" : String(item.sets), reps: item.reps === null ? "" : String(item.reps),
  distance: decimalDraft(item.distance_m), load: decimalDraft(item.load_kg),
}));
/** The typed content of item drafts without their screen keys, to tell an edit from the prefilled values. */
export const itemsSignature = (items: readonly ItemDraft[]) => JSON.stringify(items.map(({ key: _key, ...rest }) => rest));
const length = (text: string) => [...text].length;
/** Whole number 1..maximum, null when empty (not recorded), undefined when unreadable. Full-width digits are read as digits. */
function wholeNumber(text: string, maximum: number): number | null | undefined {
  const trimmed = text.normalize("NFKC").trim();
  if (!trimmed) return null;
  if (!/^\d{1,8}$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= 1 && value <= maximum ? value : undefined;
}
/** Exact decimal with at most three fractional digits as the canonical three-digit text; never rounded. */
function decimalText(text: string, maximum: number, positive: boolean): string | null | undefined {
  const trimmed = text.normalize("NFKC").trim();
  if (!trimmed) return null;
  const match = /^(\d{1,9})(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (!match) return undefined;
  const whole = String(Number(match[1])), fraction = (match[2] ?? "").padEnd(3, "0");
  const scaled = Number(whole) * 1000 + Number(fraction);
  if (scaled > maximum * 1000 || (positive && scaled === 0)) return undefined;
  return `${whole}.${fraction}`;
}
export const itemMessages = {
  name: "種目名を入力してください（500文字以内）。",
  note: "種目のメモは1000文字以内で入力してください。",
  sets: "セット数は1〜10000の整数で入力するか、空欄（記録なし）にしてください。",
  reps: "回数は1〜1000000の整数で入力するか、空欄（記録なし）にしてください。",
  distance: "距離は0より大きいメートルの数（小数第3位まで・10000000以下）で入力するか、空欄（記録なし）にしてください。",
  load: "負荷は0以上のキログラムの数（小数第3位まで・10000以下）で入力するか、空欄（記録なし）にしてください。",
} as const;
export type ParsedItems = { ok: true; items: ExerciseItem[] } | { ok: false; errors: ItemErrors; message: string | null };
/** Items in the order shown, as the Command schema accepts them. Empty numbers are unknown (null), never 0. */
export function parseItems(drafts: readonly ItemDraft[]): ParsedItems {
  const errors: ItemErrors = Object.fromEntries(drafts.map(draft => [draft.key, {}]));
  const message = !drafts.length ? "種目を1件以上入力してください。" : drafts.length > maximumItems ? `種目は${maximumItems}件までです。` : null;
  const items = drafts.map((draft): ExerciseItem => {
    const error = errors[draft.key];
    const name = draft.name.trim(), note = draft.note.trim();
    if (!name || length(name) > maximumNameLength || name.includes("\0")) error.name = itemMessages.name;
    if (length(note) > maximumNoteLength || note.includes("\0")) error.note = itemMessages.note;
    const sets = wholeNumber(draft.sets, 10_000), reps = wholeNumber(draft.reps, 1_000_000);
    const distance = decimalText(draft.distance, 10_000_000, true), load = decimalText(draft.load, 10_000, false);
    if (sets === undefined) error.sets = itemMessages.sets;
    if (reps === undefined) error.reps = itemMessages.reps;
    if (distance === undefined) error.distance = itemMessages.distance;
    if (load === undefined) error.load = itemMessages.load;
    return { name, note: note || null, sets: sets ?? null, reps: reps ?? null, distance_m: distance ?? null, load_kg: load ?? null };
  });
  if (message || Object.values(errors).some(error => Object.keys(error).length > 0)) return { ok: false, errors, message };
  return { ok: true, items };
}
export function checkNote(text: string): string | null {
  const trimmed = text.trim();
  return length(trimmed) > maximumNoteLength || trimmed.includes("\0") ? "メモは1000文字以内で入力してください。" : null;
}
export const noteValue = (text: string) => text.trim() || null;
export function checkName(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return "メニュー名を入力してください。";
  return length(trimmed) > maximumNameLength || trimmed.includes("\0") ? "メニュー名は500文字以内で入力してください。" : null;
}

/** The recorded figures of one item, and the ones left unrecorded (unknown, not zero). */
export function itemFigures(item: ExerciseItem): { text: string; missing: string[] } {
  const parts: string[] = [], missing: string[] = [];
  if (item.sets === null) missing.push("セット数"); else parts.push(`${item.sets}セット`);
  if (item.reps === null) missing.push("回数"); else parts.push(`${item.reps}回`);
  if (item.distance_m === null) missing.push("距離"); else parts.push(`距離 ${formatQuantity(item.distance_m)}m`);
  if (item.load_kg === null) missing.push("負荷"); else parts.push(`負荷 ${formatQuantity(item.load_kg)}kg`);
  return { text: parts.join("・"), missing };
}
export function itemText(item: ExerciseItem): string {
  const { text } = itemFigures(item);
  return `${item.name}${text ? `（${text}）` : "（数値の記録なし）"}${item.note ? `・メモ: ${item.note}` : ""}`;
}
export const sameItems = (a: readonly ExerciseItem[], b: readonly ExerciseItem[]) => a.length === b.length && a.every((item, index) => {
  const other = b[index];
  return item.name === other.name && item.note === other.note && item.sets === other.sets && item.reps === other.reps
    && item.distance_m === other.distance_m && item.load_kg === other.load_kg;
});
/** One comparison row per position, so a reordered, added or removed item is visible as such. */
export function itemRows(before: readonly ExerciseItem[], after: readonly ExerciseItem[]): DiffRow[] {
  return Array.from({ length: Math.max(before.length, after.length) }, (_, index) => {
    const was = before[index], now = after[index];
    return { label: `種目${index + 1}`, before: was ? itemText(was) : "（なし）", after: now ? itemText(now) : "（なし）", changed: !was || !now || !sameItems([was], [now]) };
  });
}

// ---------- Time ----------

/** The Command time of a stored time exactly as read: an interval keeps its offset-qualified text and zone; derived minutes are dropped. */
export function timeInputOf(time: ExerciseTime): TimeInput {
  switch (time.kind) {
    case "interval": return { kind: "interval", start: time.start, end: time.end, timezone: time.timezone };
    case "date": return { kind: "date", local_date: time.local_date, estimated_minutes: time.estimated_minutes };
    case "duration": return { kind: "duration", local_date: time.local_date, duration_minutes: time.duration_minutes };
    case "unknown": return { kind: "unknown", local_date: time.local_date };
  }
}
/** The calendar day an entry is listed on: its date, or the written local date of an interval's start. */
export const entryDate = (time: ExerciseTime | TimeInput) => time.kind === "interval" ? splitZoned(time.start).date : time.local_date;
/** What recording a plan "as planned" stores, derived the same way as activity.record_from_schedule. */
export function asPlannedTime(time: ExerciseTime): TimeInput {
  if (time.kind !== "date") return timeInputOf(time);
  return time.estimated_minutes === null ? { kind: "unknown", local_date: time.local_date } : { kind: "duration", local_date: time.local_date, duration_minutes: time.estimated_minutes };
}
/** Planned minutes are the reserved length or the estimate; without an estimate they are unknown, never 0. */
export const plannedText = (minutes: number | null) => minutes === null ? "見積なし（分からない）" : formatMinutes(minutes);
/** A session's own time as recorded; unknown time is a count, never 0 minutes. */
export function sessionTimeText(time: ExerciseTime): string {
  switch (time.kind) {
    case "interval": return `時刻あり ${formatMinutes(time.minutes)}`;
    case "duration": return `時間だけ ${formatMinutes(time.duration_minutes)}`;
    default: return "時間不明（0分とはみなしません）";
  }
}
/** A plan's actual series in one line; interval and duration-only minutes are never added together. */
export function seriesText(series: ExerciseActualSeries): string {
  if (series.recorded_count === 0) return series.activities.length ? `確認済みの実績なし（集計外の関連する記録${series.activities.length}件）` : "実績なし";
  const parts = [`確認済みの実績${series.recorded_count}件`];
  if (series.interval_union_minutes > 0) parts.push(`時刻あり ${formatMinutes(series.interval_union_minutes)}`);
  if (series.duration_only_minutes > 0) parts.push(`時間だけ ${formatMinutes(series.duration_only_minutes)}`);
  if (series.unknown_time_count > 0) parts.push(`時間不明 ${series.unknown_time_count}件`);
  return parts.join("・");
}

// ---------- Status text ----------

export function outcomeText(entry: ExerciseEntry): string {
  if (entry.kind === "session") return entry.outcome === "pending" ? "未確認（時間の記録が本人確認済みでないため、実績に数えていません）" : entry.from_plan_ref ? "実施（予定から記録した実績）" : "実施（記録した実績）";
  switch (entry.outcome) {
    case "performed": return "実施済み（確認済みの実績が1件以上あります）";
    case "skipped": return "見送り";
    case "pending": return entry.actual && entry.actual.activities.length > 0 ? "未実施（関連する記録はありますが、確認済みの有効な実績はありません）" : "未実施";
  }
}
export const menuStatusText = (status: string) => status === "active" ? "有効（新しい予定・実績に使えます）" : "引退済み（履歴として読めます。新しい予定・実績には使えません）";
export const sourceText = (sourceItemId: string | null) => sourceItemId === null ? "取込元なし（LifePilotで入力した記録）" : "外部から取り込んだ記録";

// ---------- Refs and payloads ----------

const plainRef = (ref: RecordRef): RecordRef => ({ type: ref.type, id: ref.id, revision: ref.revision });
const refSetKey = (refs: readonly RecordRef[]) => refs.map(ref => `${ref.type}:${ref.id}:${ref.revision}`).sort().join(",");
/**
 * The versions one action on the entry is decided by: for correction, recording and outcome the entry, its
 * Schedule or Activity and every linked actual of a plan; for cancellation also a source plan's own set. A
 * change there is another operation's, even when the entry's own version did not move.
 */
export const actionRefsKey = (entry: ExerciseEntry, cancelling: boolean) => refSetKey(cancelling ? entry.cancel_refs : entry.decision_refs);
export const linkedActivityRefs = (plan: ExerciseEntry) => plan.decision_refs.filter(ref => ref.type === "activity").map(plainRef);

export interface MenuContent { name: string; note: string | null; items: ExerciseItem[] }
export const menuCreatePayload = (key: string, content: MenuContent) => ({ operation_key: key, name: content.name, note: content.note, items: content.items });
export const menuCorrectPayload = (key: string, content: MenuContent, menu: ExerciseMenu) =>
  ({ ...menuCreatePayload(key, content), menu_id: menu.id, expected_revisions: [plainRef(menu.ref)] });
export const menuRetirePayload = (key: string, menu: ExerciseMenu) => ({ operation_key: key, menu_id: menu.id, expected_revisions: [plainRef(menu.ref)] });

/** A new entry snapshots either the chosen menu at the version read, or the typed items; never both. */
export type ItemSource = { kind: "menu"; menu: ExerciseMenu } | { kind: "items"; items: ExerciseItem[] };
export interface EntryContent { title: string; note: string | null; source: ItemSource; time: TimeInput; domains: Domain[] }
export const entryCreatePayload = (key: string, content: EntryContent) => ({
  operation_key: key, title: content.title, note: content.note,
  menu_ref: content.source.kind === "menu" ? plainRef(content.source.menu.ref) : null,
  ...(content.source.kind === "items" ? { items: content.source.items } : {}),
  time: content.time, domains: content.domains,
});
export const contentItems = (content: EntryContent) => content.source.kind === "items" ? content.source.items : content.source.menu.items;
/** Full replacement of the entry and its Schedule or Activity, decided by every ref of its decision set. */
export const entryCorrectPayload = (key: string, content: EntryContent, entry: ExerciseEntry) => ({
  operation_key: key, entry_id: entry.id, expected_revisions: entry.decision_refs.map(plainRef),
  title: content.title, note: content.note, items: contentItems(content), time: content.time, domains: content.domains,
});
/** The exact cancellation set the read returned, including a source plan's decision refs. */
/** #161: keep is sent only when chosen; the default request is unchanged and still cancels the Activity. */
export const entryCancelPayload = (key: string, entry: ExerciseEntry, keepActivity = false) => ({ operation_key: key, entry_id: entry.id, expected_revisions: entry.cancel_refs.map(plainRef), ...(keepActivity ? { activity_action: "keep" as const } : {}) });
/** #161: the exercise detail of an existing Activity: a pending plan, a menu, or entered items. */
export interface AttachDetail { plan: { plan: RecordRef; schedule: RecordRef; linked_activities: RecordRef[] } | null; menu_ref: RecordRef | null; items?: ExerciseItem[]; note: string | null }
export const planAttachment = (plan: ExerciseEntry): AttachDetail["plan"] => ({ plan: plainRef(plan.decision_refs[0]), schedule: plainRef(plan.decision_refs[1]), linked_activities: linkedActivityRefs(plan) });
export const attachPayload = (key: string, activity: RecordRef, detail: AttachDetail) => ({ operation_key: key, activity: plainRef(activity), ...detail });
/**
 * 2026-10-27 「記録Xと同じ」: past confirmed sessions are read in windows of this many days, newest window first. The list
 * Query orders by id, so every page of a window is read before it is shown and ordered by date here, on the same day
 * the Query placed it in (listedDate, in the view's zone); an older window never holds a newer day.
 */
export const pastWindowDays = 90;
const pastLimit = 100;
/** The index-th window ending today: 0 is the last 90 days including today, 1 the 90 days before it, and so on. */
export function pastWindow(today: string, index: number): { from: string; to: string } {
  const to = addDays(today, -pastWindowDays * index);
  return { from: addDays(to, -(pastWindowDays - 1)), to };
}
export const pastSessionsUrl = (period: { from: string; to: string }, tz: string) =>
  `/api/lp2/exercise?${new URLSearchParams({ from: period.from, to: period.to, tz, status: "active", kind: "session", outcome: "performed", limit: String(pastLimit) })}`;
/** The day the list Query places an entry on in zone tz: its date, or the day of an interval's start seen in tz. */
export const listedDate = (time: ExerciseTime, tz: string) => time.kind === "interval" ? localDateOf(Date.parse(time.start), tz) : time.local_date;
const startOf = (entry: ExerciseEntry) => entry.time.kind === "interval" ? Date.parse(entry.time.start) : 0;
/** Newest listed day in tz first; on one day a timed session by its start, latest first, then the untimed ones. */
export const newestFirst = (entries: readonly ExerciseEntry[], tz: string) =>
  [...entries].sort((a, b) => listedDate(b.time, tz).localeCompare(listedDate(a.time, tz)) || startOf(b) - startOf(a) || a.id.localeCompare(b.id));
/** What 「記録Xと同じ」 copies: the title and the items. Time, Domains and the entry's note stay as the person enters them. */
export const copiedContent = (entry: ExerciseEntry) => ({ title: entry.title ?? "", items: draftItems(entry.items) });
export const pendingPlansUrl = (date: string, tz: string) => `/api/lp2/exercise?${new URLSearchParams({ from: date, to: date, tz, status: "active", kind: "plan", outcome: "pending", limit: String(pageLimit) })}`;
export const outcomePayload = (key: string, plan: ExerciseEntry, outcome: "pending" | "skipped") =>
  ({ operation_key: key, plan_id: plan.id, outcome, expected_revisions: plan.decision_refs.map(plainRef) });
/** Only what differs from the plan is sent; unchanged title, note, items and time come from the plan itself. */
export interface RecordChanges { title?: string; note?: string | null; items?: ExerciseItem[]; time?: TimeInput; duration_minutes?: number }
export const recordPayload = (key: string, plan: ExerciseEntry, changes: RecordChanges) =>
  ({ operation_key: key, plan: plainRef(plan.ref), schedule: plainRef(plan.time_ref), linked_activities: linkedActivityRefs(plan), changes });

const idField = (result: CommandResult, field: "entry_id" | "menu_id") => {
  const value = (result as CommandResult & Record<string, unknown>)[field];
  return typeof value === "string" && isUuid(value) ? value : null;
};
export const entryIdOf = (result: CommandResult) => idField(result, "entry_id");
export const menuIdOf = (result: CommandResult) => idField(result, "menu_id");
export const activityIdOf = (result: CommandResult) => result.refs.find(ref => ref.type === "activity" && isUuid(ref.id))?.id ?? null;

// ---------- Comparison ----------

/** Domains in the fixed Domain order; exercise is always one of them. */
export const exerciseDomains = (values: readonly Domain[]): Domain[] => domains.filter(domain => domain === "exercise" || values.includes(domain));
/** Before/after rows of a full correction, compared by value, not by display. */
export function correctionRows(before: ExerciseEntry, after: EntryContent): DiffRow[] {
  const beforeDomains = exerciseDomains(before.domains), afterDomains = exerciseDomains(after.domains);
  return [
    { label: "内容", before: before.title ?? "（なし）", after: after.title, changed: (before.title ?? "") !== after.title },
    { label: "時間", before: describeTime(before.time), after: describeTime(after.time), changed: !sameTime(before.time, after.time) },
    { label: "領域", before: domainText(beforeDomains), after: domainText(afterDomains), changed: beforeDomains.join() !== afterDomains.join() },
    { label: "メモ", before: before.note ?? "（なし）", after: after.note ?? "（なし）", changed: before.note !== after.note },
    ...itemRows(before.items, contentItems(after)),
  ];
}

/** Re-comparison keeps concurrent facts for every field the person left as initially read. */
export function mergeUntouched(proposed: EntryContent, first: ExerciseEntry, base: ExerciseEntry): EntryContent {
  return {
    title: proposed.title === (first.title ?? "") ? base.title ?? "" : proposed.title,
    note: proposed.note === first.note ? base.note : proposed.note,
    source: { kind: "items", items: sameItems(contentItems(proposed), first.items) ? base.items : contentItems(proposed) },
    time: sameTime(proposed.time, timeInputOf(first.time)) ? timeInputOf(base.time) : proposed.time,
    domains: exerciseDomains(proposed.domains).join() === exerciseDomains(first.domains).join() ? exerciseDomains(base.domains) : proposed.domains,
  };
}
export function mergeUntouchedMenu(proposed: MenuContent, first: ExerciseMenu, base: ExerciseMenu): MenuContent {
  return {
    name: proposed.name === first.name ? base.name : proposed.name,
    note: proposed.note === first.note ? base.note : proposed.note,
    items: sameItems(proposed.items, first.items) ? base.items : proposed.items,
  };
}
