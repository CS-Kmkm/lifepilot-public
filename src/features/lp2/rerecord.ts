import type { ActivityTime, TimelineItem } from "./api";
import { activityCreatePayload, buildEntryTime, emptyTimeDraft, entryDraftFromTime, parseMinutes, type Built, type RecordEntryDraft, type TimeDraft, type TimeInput } from "./drafts";
import { addDays, domains, type Domain } from "./model";
import type { ResourcePurchase } from "./resources/resourceApi";
import {
  learningCreatePayload, pickMaterial, pickRelated, sessionDisplayTitle, workCreatePayload,
  type CreateDraft, type LearningFields, type LearningView, type Picked, type PickedMaterial, type WorkFields, type WorkView,
} from "./work-learning/sessions";
import { splitZoned } from "./zoned";

// Re-recording (#212): a new record with the content of an earlier one, dated today. The earlier record is never
// changed; a re-record is an ordinary create Command. Pure, so the shortest path and its payloads are unit-tested.

/** The query parameter of an entry screen that starts from an earlier record (?again=<id>). `from` is the period's start. */
export const againParam = "again";
/** How far back the 「＋」 list reads recent records. */
export const recentDays = 30;
/** How many recent records the 「＋」 list shows. */
export const recentLimit = 6;

interface Timed { id: string; title: string; time: ActivityTime; domains: Domain[]; day: string; at: string }
/** A record that can be saved again in one step: an Activity, or a work or learning session with its own Activity. */
export type AgainSource =
  | Timed & { type: "activity" }
  | Timed & { type: "work"; view: WorkView }
  | Timed & { type: "learning"; view: LearningView };
export interface RecentPurchase { type: "purchase"; id: string; title: string; day: string; at: string; lines: number; amount: number; domains: Domain[] }
export type Recent = AgainSource | RecentPurchase;

/** The local day and start time an Activity time is listed under: an interval by its start in its own zone. */
function placeOf(time: ActivityTime): { day: string; at: string } {
  if (time.kind === "interval") { const start = splitZoned(time.start); return { day: start.date, at: start.time }; }
  return { day: time.local_date, at: "" };
}
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const ordered = (values: readonly Domain[]) => domains.filter(domain => values.includes(domain));

export const againFromWork = (view: WorkView): AgainSource => ({
  type: "work", id: view.work.id, title: sessionDisplayTitle(view.activity.activity.title, view.work.content), time: view.activity.activity.time,
  domains: ordered(view.activity.activity.domains), ...placeOf(view.activity.activity.time), view,
});
export const againFromLearning = (view: LearningView): AgainSource => ({
  type: "learning", id: view.learning.id, title: sessionDisplayTitle(view.activity.activity.title, view.learning.content), time: view.activity.activity.time,
  domains: ordered(view.activity.activity.domains), ...placeOf(view.activity.activity.time), view,
});
export const againFromActivity = (activity: { id: string; title: string | null; time: ActivityTime; domains: readonly Domain[] }): AgainSource =>
  ({ type: "activity", id: activity.id, title: activity.title ?? "", time: activity.time, domains: ordered(activity.domains), ...placeOf(activity.time) });
/** Only an active generic Activity with a title can be recorded again: a bed interval is a sleep record, not an activity. */
export const canAgainActivity = (activity: { status: string; activity_kind: string | null; title: string | null }) =>
  activity.status === "active" && activity.activity_kind === "generic" && !!activity.title;

/**
 * The 「＋」 list: active Activities (not bed intervals), work and learning sessions and dated purchases of the period,
 * newest first (by day, then start time), at most limit. An Activity that is a listed session's own Activity is shown
 * as that session. Records of the same kind and title are shown once, as the newest of them.
 */
export function recentRecords(input: { activities: readonly TimelineItem[]; work: readonly WorkView[]; learning: readonly LearningView[]; purchases: readonly ResourcePurchase[] }, limit = recentLimit): Recent[] {
  const sessions = [...input.work.filter(view => view.work.status === "active").map(againFromWork), ...input.learning.filter(view => view.learning.status === "active").map(againFromLearning)];
  const owned = new Set([...input.work.map(view => view.work.activity_id), ...input.learning.map(view => view.learning.activity_id)]);
  const activities = input.activities
    .filter(item => item.type === "activity" && !owned.has(item.id) && canAgainActivity(item) && item.time.kind !== "date")
    .map(item => againFromActivity({ id: item.id, title: item.title, time: item.time as ActivityTime, domains: item.domains }));
  const purchases: RecentPurchase[] = input.purchases.filter(item => item.purchased_on !== null).map(item => ({
    type: "purchase", id: item.id, title: item.title, day: item.purchased_on!, at: "", lines: item.line_count, amount: item.net_amount, domains: ordered(item.domains),
  }));
  const all: Recent[] = [...activities, ...sessions, ...purchases];
  // Stable: records of the same day and time keep the order above.
  all.sort((a, b) => a.day !== b.day ? (a.day < b.day ? 1 : -1) : a.at !== b.at ? (a.at < b.at ? 1 : -1) : 0);
  const seen = new Set<string>(), shown: Recent[] = [];
  for (const item of all) {
    const key = `${item.type}\u0000${item.title}`;
    if (seen.has(key)) continue;
    seen.add(key); shown.push(item);
    if (shown.length >= limit) break;
  }
  return shown;
}

/** The first day of the recent period ending today. */
export const recentFrom = (today: string) => addDays(today, -(recentDays - 1));

/**
 * The earlier time moved to today: the same minutes (minutesText, the one field that can be changed), the same local
 * times of the same zone (an end on a later day keeps its distance), or an unknown time. A wall time that does not
 * exist today or occurs twice is refused rather than guessed; the entry screen then lets the person choose.
 */
export function againTime(time: ActivityTime, today: string, minutesText: string): Built<TimeInput> {
  if (time.kind === "unknown") return { ok: true, value: { kind: "unknown", local_date: today } };
  if (time.kind === "duration") {
    const minutes = parseMinutes(minutesText);
    return minutes === null ? { ok: false, errors: { minutes: "長さを1〜1440の分数で入力してください。" }, ambiguities: [] } : { ok: true, value: { kind: "duration", local_date: today, duration_minutes: minutes } };
  }
  const draft = againEntryTime(time, today, time.timezone);
  const built = buildEntryTime(draft, { variant: "activity" });
  if (built.ok) return built;
  return { ok: false, errors: { start: "今日のこの時刻はタイムゾーンの切替で決められません。「変えて記録」で時刻を選んでください。" }, ambiguities: [] };
}
/** The entry form's time of the earlier time on today: same minutes, same wall times (choices of a repeated time are chosen again). */
function againEntryTime(time: ActivityTime, today: string, timezone: string) {
  const draft = entryDraftFromTime(time, timezone);
  return { ...draft, date: today, endDate: addDays(today, daysBetween(draft.date, draft.endDate)), startChoice: "" as const, endChoice: "" as const };
}

/** The entry screen's draft for 「変えて記録」: title, time on today and Domains of the earlier Activity. */
export function againEntryDraft(source: { title: string | null; time: ActivityTime; domains: readonly Domain[] }, today: string, fallbackZone: string): RecordEntryDraft {
  return { title: source.title ?? "", time: againEntryTime(source.time, today, source.time.kind === "interval" ? source.time.timezone : fallbackZone), domains: ordered(source.domains) };
}

// A session's shown title may be derived from its content; the new Activity gets the earlier Activity's own title (null stays null).
const content = (source: AgainSource, time: TimeInput) =>
  ({ title: source.type === "activity" ? source.title : source.view.activity.activity.title, time, domains: [...source.domains] });
/** Links that still accept new records: a retired project, task, material or goal is not carried over. */
const active = <T extends { status: string }>(pick: T | null) => pick !== null && pick.status === "active" ? pick : null;
const ref = (pick: Picked | null) => pick === null ? null : { type: pick.ref.type, id: pick.ref.id, revision: pick.ref.revision };
/** What a session carries over: its links as read, never its result or understanding note or progress. */
export function againLinks(source: AgainSource): { label: string; pick: Picked }[] {
  if (source.type === "work") return [["プロジェクト", pickRelated(source.view.project, "context")], ["タスク", pickRelated(source.view.task, "task")]]
    .flatMap(([label, pick]) => active(pick as Picked | null) ? [{ label: label as string, pick: pick as Picked }] : []);
  if (source.type === "learning") return [["教材", source.view.material ? pickMaterial(source.view.material) : null], ["文脈", pickRelated(source.view.context, "context")], ["タスク", pickRelated(source.view.task, "task")], ["目標", pickRelated(source.view.goal, "goal")]]
    .flatMap(([label, pick]) => active(pick as Picked | null) ? [{ label: label as string, pick: pick as Picked }] : []);
  return [];
}
const linkOf = (source: AgainSource, label: string) => againLinks(source).find(link => link.label === label)?.pick ?? null;
/** The create Command of a re-record and its payload. */
export function againCommand(source: AgainSource, time: TimeInput): { kind: string; build(key: string): object } {
  if (source.type === "work") {
    const fields = { content: source.view.work.content, result_note: null, project: ref(linkOf(source, "プロジェクト")), task: ref(linkOf(source, "タスク")) };
    return { kind: "work.record", build: key => workCreatePayload(key, fields, { mode: "new", content: content(source, time) }) };
  }
  if (source.type === "learning") {
    const fields = { content: source.view.learning.content, understanding_note: null, material: ref(linkOf(source, "教材")), context: ref(linkOf(source, "文脈")), task: ref(linkOf(source, "タスク")), goal: ref(linkOf(source, "目標")), progress_value: null };
    return { kind: "learning.record", build: key => learningCreatePayload(key, fields, { mode: "new", content: content(source, time) }) };
  }
  return { kind: "activity.create", build: key => activityCreatePayload(key, content(source, time)) };
}

/** A work or learning form's time (the older mode form) of the earlier time on today. */
function againTimeDraft(time: ActivityTime, today: string, fallbackZone: string): TimeDraft {
  if (time.kind === "interval") {
    const start = splitZoned(time.start), end = splitZoned(time.end);
    return { ...emptyTimeDraft("interval", today, time.timezone), startTime: start.time, endDate: addDays(today, daysBetween(start.date, end.date)), endTime: end.time };
  }
  const draft = emptyTimeDraft(time.kind, today, fallbackZone);
  return time.kind === "duration" ? { ...draft, minutes: String(time.duration_minutes) } : draft;
}
/** The work form of 「変えて記録」: content and active links as before, no result note, the Activity's title, time on today and Domains. */
export function againWorkDraft(view: WorkView, today: string, tz: string): CreateDraft<WorkFields> {
  const source = againFromWork(view);
  return { mode: "new", record: sessionRecordOf(view.activity.activity.title, source, today, tz), attach: null,
    fields: { content: view.work.content, resultNote: "", project: active(pickRelated(view.project, "context")), task: active(pickRelated(view.task, "task")) } };
}
/** The learning form of 「変えて記録」: content and active links as before, no understanding note or progress. */
export function againLearningDraft(view: LearningView, today: string, tz: string): CreateDraft<LearningFields> {
  const source = againFromLearning(view);
  const material: PickedMaterial | null = view.material ? active(pickMaterial(view.material)) : null;
  return { mode: "new", record: sessionRecordOf(view.activity.activity.title, source, today, tz), attach: null,
    fields: { content: view.learning.content, understandingNote: "", material, context: active(pickRelated(view.context, "context")), task: active(pickRelated(view.task, "task")), goal: active(pickRelated(view.goal, "goal")), progress: "" } };
}
function sessionRecordOf(title: string | null, source: AgainSource, today: string, tz: string) {
  return { title: title ?? "", time: againTimeDraft(source.time, today, tz), domains: [...source.domains] };
}
