import type { PlanningDeadline, PlanningPage, PlanningRecordDto, RoutineDto, TaskDto } from "@/contracts/lp2-planning";
import type { RecordRef } from "../api";
import { checkTitle, parseMinutes, type Choice, type DiffRow } from "../drafts";
import { domains, domainText, formatDate, formatMinutes, isLocalDate, maximumReturnLength, readPageState, safeReturn, type Domain, type Status } from "../model";
import { canonicalZone, isValidTimezone, resolveLocalTime, splitZoned } from "../zoned";

// Task/Routine screens: response shapes of the planning Queries, drafts and the exact Command
// payloads built from them. Pure: no fetch, no DOM. The contract module is imported for types only,
// because it also holds the server's validation schemas.

/** A Task as list rows give it: the detail adds its deadline. */
export type TaskRow = Omit<TaskDto, "deadline">;
export type Task = TaskDto;
export type Routine = RoutineDto;
export type Deadline = PlanningDeadline;
export type Page<T> = PlanningPage<T>;
export interface Dependency extends PlanningRecordDto { title: string; state: TaskRow["state"]; waived: boolean; waiver_note: string | null }
export interface LinkedContext { id: string; name: string; revision: number; status: string }
/** getTask: refs are the Task, its prerequisites and its Routine; every Task Command expects exactly them. */
export interface TaskDetail { task: Task; dependencies: Dependency[]; activities: PlanningRecordDto[]; schedules: PlanningRecordDto[]; contexts: LinkedContext[]; refs: RecordRef[] }
/** getRoutine: next_candidate is a date read as of as_of; reading never creates a Task. */
export interface RoutineDetail { routine: Routine; pending_task: TaskRow | null; last_completion: TaskRow | null; next_candidate: string | null; as_of: string; refs: RecordRef[]; schedule: RoutineSchedule | null; occurrences: RoutineOccurrence[] }
/** A weekly Routine's schedule template (2026-10-27): its occurrences of the next four weeks are real Schedules. */
export type RoutineOccupancy = "reserved" | "background" | "protected";
export interface RoutineSchedule { start_time: string; duration_minutes: number; occupancy: RoutineOccupancy }
export interface RoutineOccurrence { ref: RecordRef; occurrence_on: string; start: string | null; end: string | null; timezone: string | null }
export const routineOccupancyLabels: Record<RoutineOccupancy, string> = { reserved: "予定（時間を確保する）", background: "勤務の背景", protected: "保護枠" };
export const routineScheduleText = (schedule: RoutineSchedule | null) => schedule ? `${schedule.start_time}から${schedule.duration_minutes}分・${routineOccupancyLabels[schedule.occupancy]}` : "作らない";
/** What the planning Commands return beside the refs they leave. */
export interface PlanningResult { task_id?: string; routine_id?: string; occurrence_on?: string; refs: RecordRef[] }

export const taskStates = ["todo", "completed", "skipped"] as const;
export type TaskState = typeof taskStates[number];
export const taskStateLabels: Record<TaskState, string> = { todo: "未完了", completed: "完了", skipped: "見送り" };
export const routineStates = ["running", "paused"] as const;
export type RoutineState = typeof routineStates[number];
export const routineStateLabels: Record<RoutineState, string> = { running: "続けている", paused: "休止中" };
export const taskStatusLabels: Record<Status, string> = { active: "有効のみ", cancelled: "取消済みのみ", all: "取消済みも含める" };
export const routineStatusLabels: Record<Status, string> = { active: "使用中のみ", cancelled: "使用終了のみ", all: "使用終了も含める" };

const weekdayNames = "日月火水木金土";
/** Monday first, as a week is read; the stored numbers are 0 = Sunday … 6 = Saturday. */
export const weekdayOrder = [1, 2, 3, 4, 5, 6, 0] as const;
export const weekdayName = (day: number) => weekdayNames[day] ?? "?";

/** A state with its own date: completion and skipping are dated by the person, never by the clock. */
export function taskStateText(task: Pick<TaskRow, "state" | "completed_on" | "skipped_on">) {
  if (task.state === "completed" && task.completed_on) return `完了（${formatDate(task.completed_on)}）`;
  if (task.state === "skipped" && task.skipped_on) return `見送り（${formatDate(task.skipped_on)}）`;
  return taskStateLabels[task.state];
}
export function routineStateText(routine: Pick<Routine, "state" | "paused_on" | "status">) {
  if (routine.status !== "active") return "使用終了";
  return routine.state === "paused" && routine.paused_on ? `休止中（${formatDate(routine.paused_on)}から）` : routineStateLabels[routine.state];
}
export const intendedText =(date: string | null) => date ? formatDate(date) : "日付なし";
/** No estimate is not zero minutes. */
export const estimateText = (minutes: number | null) => minutes === null ? "見積なし" : formatMinutes(minutes);
/** none is a deadline nobody set; unknown is one the person recorded as not known. */
export function deadlineText(deadline: Deadline): string {
  switch (deadline.kind) {
    case "none": return "期限は設定していません";
    case "unknown": return "期限は不明（不明として記録）";
    case "date": return `${formatDate(deadline.due_on)}まで`;
    case "instant": {
      const { date, time, offset } = splitZoned(deadline.due_at);
      return `${formatDate(date)} ${time}まで（${deadline.timezone}・UTC${offset === "Z" ? "+00:00" : offset}）`;
    }
  }
}
export function ruleText(rule: { rule_kind: "weekly" | "after_completion"; weekdays: readonly number[]; interval_days: number | null }): string {
  if (rule.rule_kind === "after_completion") return `完了した日から${rule.interval_days ?? "?"}日後`;
  const days = weekdayOrder.filter(day => rule.weekdays.includes(day));
  return days.length === 7 ? "毎日" : `毎週 ${days.map(weekdayName).join("・")}曜`;
}
const domainSet = (values: readonly Domain[]) => domains.filter(domain => values.includes(domain));

// ---------- Drafts and validation ----------

export type Built<T, E> = { ok: true; value: T } | { ok: false; errors: E };
const maximumNote = 10_000;
function checkNote(note: string): string | null {
  return [...note].length > maximumNote || note.includes("\u0000") ? "メモは10000文字以内で入力してください。" : null;
}

export interface DeadlineDraft { kind: Deadline["kind"]; date: string; time: string; timezone: string; choice: Choice }
export const emptyDeadline = (timezone: string): DeadlineDraft => ({ kind: "none", date: "", time: "", timezone, choice: "" });
/** A deadline instant from its wall time: a repeated wall time needs the person's choice, never a guessed offset. */
export function buildDeadline(draft: DeadlineDraft): { ok: true; value: Deadline } | { ok: false; error: string } {
  switch (draft.kind) {
    case "none": return { ok: true, value: { kind: "none" } };
    case "unknown": return { ok: true, value: { kind: "unknown" } };
    case "date": return isLocalDate(draft.date) ? { ok: true, value: { kind: "date", due_on: draft.date } } : { ok: false, error: "期限の日付を入力してください。" };
    case "instant": {
      if (!isValidTimezone(draft.timezone)) return { ok: false, error: "期限のタイムゾーンをAsia/Tokyoのような地域名で入力してください。" };
      if (!isLocalDate(draft.date) || !draft.time) return { ok: false, error: "期限の日付と時刻を入力してください。" };
      const resolved = resolveLocalTime(draft.date, draft.time, draft.timezone);
      if (resolved.kind === "invalid") return { ok: false, error: "期限の日付と時刻を確認してください。" };
      if (resolved.kind === "nonexistent") return { ok: false, error: "期限の時刻は、このタイムゾーンでは時刻の切替で存在しません。別の時刻を入力してください。" };
      if (resolved.kind === "ambiguous" && !draft.choice) return { ok: false, error: "期限の時刻はこのタイムゾーンで2回あります。早い方か遅い方を選んでください。" };
      const due_at = resolved.kind === "exact" ? resolved.value : draft.choice === "earlier" ? resolved.earlier : resolved.later;
      return { ok: true, value: { kind: "instant", due_at, timezone: draft.timezone } };
    }
  }
}
function deadlineDraftFrom(deadline: Deadline, fallbackZone: string): DeadlineDraft {
  if (deadline.kind === "date") return { ...emptyDeadline(fallbackZone), kind: "date", date: deadline.due_on };
  if (deadline.kind !== "instant") return { ...emptyDeadline(fallbackZone), kind: deadline.kind };
  const { date, time } = splitZoned(deadline.due_at), resolved = resolveLocalTime(date, time, deadline.timezone);
  const choice: Choice = resolved.kind !== "ambiguous" ? "" : Date.parse(deadline.due_at) === Date.parse(resolved.earlier) ? "earlier" : "later";
  return { kind: "instant", date, time, timezone: deadline.timezone, choice };
}
export function sameDeadline(a: Deadline, b: Deadline): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "date" && b.kind === "date") return a.due_on === b.due_on;
  if (a.kind === "instant" && b.kind === "instant") return Date.parse(a.due_at) === Date.parse(b.due_at) && canonicalZone(a.timezone) === canonicalZone(b.timezone);
  return true;
}

export interface TaskDraft { title: string; note: string; intendedOn: string; estimate: string; deadline: DeadlineDraft; domains: Domain[] }
export interface TaskContent { title: string; note: string; intended_on: string | null; estimated_minutes: number | null; deadline: Deadline; domains: Domain[] }
export type TaskErrors = Partial<Record<"title" | "note" | "intendedOn" | "estimate" | "deadline", string>>;
export const emptyTaskDraft = (timezone: string, domainsPreset: Domain[] = []): TaskDraft =>
  ({ title: "", note: "", intendedOn: "", estimate: "", deadline: emptyDeadline(timezone), domains: [...domainsPreset] });
export function taskDraftFrom(task: Task, fallbackZone: string): TaskDraft {
  return { title: task.title, note: task.note, intendedOn: task.intended_on ?? "", estimate: task.estimated_minutes === null ? "" : String(task.estimated_minutes),
    deadline: deadlineDraftFrom(task.deadline, fallbackZone), domains: domainSet(task.domains) };
}
/** Only a title is needed; every other field left empty is sent as "not set", never as zero or today. */
export function buildTask(draft: TaskDraft): Built<TaskContent, TaskErrors> {
  const errors: TaskErrors = {};
  const title = checkTitle(draft.title, true), note = checkNote(draft.note);
  if (title) errors.title = title.replace("内容", "タスク名");
  if (note) errors.note = note;
  if (draft.intendedOn && !isLocalDate(draft.intendedOn)) errors.intendedOn = "予定日を確認するか、空欄にしてください。";
  const minutes = draft.estimate.trim() ? parseMinutes(draft.estimate) : null;
  if (draft.estimate.trim() && minutes === null) errors.estimate = "見積は1〜1440の分数で入力するか、空欄にしてください。";
  const deadline = buildDeadline(draft.deadline);
  if (!deadline.ok) errors.deadline = deadline.error;
  if (Object.keys(errors).length || !deadline.ok) return { ok: false, errors };
  return { ok: true, value: { title: draft.title.trim(), note: draft.note, intended_on: draft.intendedOn || null, estimated_minutes: minutes, deadline: deadline.value, domains: domainSet(draft.domains) } };
}
export function taskDiffRows(before: Task, after: TaskContent): DiffRow[] {
  const a = domainSet(before.domains), b = domainSet(after.domains);
  return [
    { label: "タスク名", before: before.title, after: after.title, changed: before.title !== after.title },
    { label: "メモ", before: before.note || "（なし）", after: after.note || "（なし）", changed: before.note !== after.note },
    { label: "予定日", before: intendedText(before.intended_on), after: intendedText(after.intended_on), changed: before.intended_on !== after.intended_on },
    { label: "見積", before: estimateText(before.estimated_minutes), after: estimateText(after.estimated_minutes), changed: before.estimated_minutes !== after.estimated_minutes },
    { label: "期限", before: deadlineText(before.deadline), after: deadlineText(after.deadline), changed: !sameDeadline(before.deadline, after.deadline) },
    { label: "領域", before: domainText(a), after: domainText(b), changed: a.join() !== b.join() },
  ];
}

export type RoutineRule =
  | { kind: "weekly"; timezone: string; anchor_on: string; weekdays: number[] }
  | { kind: "after_completion"; timezone: string; anchor_on: string; interval_days: number };
export interface ScheduleDraft { on: boolean; startTime: string; duration: string; occupancy: RoutineOccupancy }
export interface RoutineDraft { title: string; note: string; kind: RoutineRule["kind"]; weekdays: number[]; interval: string; anchorOn: string; timezone: string; domains: Domain[]; schedule: ScheduleDraft }
export interface RoutineContent { title: string; note: string; rule: RoutineRule; domains: Domain[]; schedule: RoutineSchedule | null }
export type RoutineErrors = Partial<Record<"title" | "note" | "weekdays" | "interval" | "anchorOn" | "timezone" | "scheduleTime" | "scheduleDuration", string>>;
const scheduleDraftFrom = (schedule: RoutineSchedule | null): ScheduleDraft =>
  schedule ? { on: true, startTime: schedule.start_time, duration: String(schedule.duration_minutes), occupancy: schedule.occupancy } : { on: false, startTime: "07:00", duration: "30", occupancy: "reserved" };
export const emptyRoutineDraft = (anchorOn: string, timezone: string): RoutineDraft =>
  ({ title: "", note: "", kind: "weekly", weekdays: [], interval: "", anchorOn, timezone, domains: [], schedule: scheduleDraftFrom(null) });
export function routineDraftFrom(routine: Routine, schedule: RoutineSchedule | null = null): RoutineDraft {
  return { title: routine.title, note: routine.note, kind: routine.rule_kind, weekdays: [...routine.weekdays], interval: routine.interval_days === null ? "" : String(routine.interval_days),
    anchorOn: routine.anchor_on, timezone: routine.timezone, domains: domainSet(routine.domains), schedule: scheduleDraftFrom(schedule) };
}
export function buildRoutine(draft: RoutineDraft): Built<RoutineContent, RoutineErrors> {
  const errors: RoutineErrors = {};
  const title = checkTitle(draft.title, true), note = checkNote(draft.note);
  if (title) errors.title = title.replace("内容", "名前");
  if (note) errors.note = note;
  if (!isLocalDate(draft.anchorOn)) errors.anchorOn = "開始日を入力してください。";
  if (!isValidTimezone(draft.timezone)) errors.timezone = "タイムゾーンをAsia/Tokyoのような地域名で入力してください。";
  const weekdays = [...new Set(draft.weekdays)].filter(day => day >= 0 && day <= 6).sort();
  const interval = /^[0-9]{1,4}$/.test(draft.interval.trim()) ? Number(draft.interval.trim()) : NaN;
  if (draft.kind === "weekly" && !weekdays.length) errors.weekdays = "曜日を1つ以上選んでください。";
  if (draft.kind === "after_completion" && !(interval >= 1 && interval <= 3660)) errors.interval = "間隔は1〜3660の日数で入力してください。";
  // Only a weekly Routine has fixed future dates to create Schedules for.
  const wantsSchedule = draft.kind === "weekly" && draft.schedule.on, duration = /^[0-9]{1,4}$/.test(draft.schedule.duration.trim()) ? Number(draft.schedule.duration.trim()) : NaN;
  if (wantsSchedule && !/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.schedule.startTime)) errors.scheduleTime = "開始時刻を入力してください。";
  if (wantsSchedule && !(duration >= 1 && duration <= 1440)) errors.scheduleDuration = "長さは1〜1440分で入力してください。";
  if (Object.keys(errors).length) return { ok: false, errors };
  const base = { timezone: draft.timezone, anchor_on: draft.anchorOn };
  const rule: RoutineRule = draft.kind === "weekly" ? { kind: "weekly", ...base, weekdays } : { kind: "after_completion", ...base, interval_days: interval };
  const schedule: RoutineSchedule | null = wantsSchedule ? { start_time: draft.schedule.startTime, duration_minutes: duration, occupancy: draft.schedule.occupancy } : null;
  return { ok: true, value: { title: draft.title.trim(), note: draft.note, rule, domains: domainSet(draft.domains), schedule } };
}
const contentRule = (rule: RoutineRule) => ({ rule_kind: rule.kind, weekdays: rule.kind === "weekly" ? rule.weekdays : [], interval_days: rule.kind === "after_completion" ? rule.interval_days : null });
export function routineDiffRows(before: Routine, after: RoutineContent, beforeSchedule: RoutineSchedule | null = null): DiffRow[] {
  const a = domainSet(before.domains), b = domainSet(after.domains);
  const ruleBefore = ruleText(before), ruleAfter = ruleText(contentRule(after.rule));
  return [
    { label: "名前", before: before.title, after: after.title, changed: before.title !== after.title },
    { label: "メモ", before: before.note || "（なし）", after: after.note || "（なし）", changed: before.note !== after.note },
    { label: "繰返し", before: ruleBefore, after: ruleAfter, changed: ruleBefore !== ruleAfter },
    { label: "開始日", before: formatDate(before.anchor_on), after: formatDate(after.rule.anchor_on), changed: before.anchor_on !== after.rule.anchor_on },
    { label: "タイムゾーン", before: before.timezone, after: after.rule.timezone, changed: canonicalZone(before.timezone) !== canonicalZone(after.rule.timezone) },
    { label: "領域", before: domainText(a), after: domainText(b), changed: a.join() !== b.join() },
    { label: "予定", before: routineScheduleText(beforeSchedule), after: routineScheduleText(after.schedule), changed: routineScheduleText(beforeSchedule) !== routineScheduleText(after.schedule) },
  ];
}

// ---------- Command payloads (exactly the frozen planning schemas) ----------

const plainRef = (ref: RecordRef): RecordRef => ({ type: ref.type, id: ref.id, revision: ref.revision });
/** Each record once, at the revision listed last: the base refs of a Task plus the targets a set Command names. */
export function mergeRefs(...lists: readonly (readonly RecordRef[])[]): RecordRef[] {
  return [...new Map(lists.flat().map(ref => [ref.id, plainRef(ref)])).values()];
}
const taskFields = (content: TaskContent) => ({ title: content.title, note: content.note, intended_on: content.intended_on, estimated_minutes: content.estimated_minutes, deadline: content.deadline, domains: content.domains });
export const taskCreatePayload = (key: string, content: TaskContent) => ({ operation_key: key, ...taskFields(content) });
/** completed_on / skipped_on are sent only for a Task in that state; the server refuses them otherwise. */
export const taskCorrectPayload = (key: string, content: TaskContent, taskId: string, refs: RecordRef[], doneOn: { completed_on?: string; skipped_on?: string } = {}) =>
  ({ operation_key: key, ...taskFields(content), task_id: taskId, ...doneOn, expected_revisions: refs.map(plainRef) });
export const taskActionPayload = (key: string, taskId: string, refs: RecordRef[]) => ({ operation_key: key, task_id: taskId, expected_revisions: refs.map(plainRef) });
export const taskCompletePayload = (key: string, taskId: string, refs: RecordRef[], completedOn: string) => ({ ...taskActionPayload(key, taskId, refs), completed_on: completedOn });
export const taskSkipPayload = (key: string, taskId: string, refs: RecordRef[], skippedOn: string) => ({ ...taskActionPayload(key, taskId, refs), skipped_on: skippedOn });
export const taskPostponePayload = (key: string, taskId: string, refs: RecordRef[], intendedOn: string | null) => ({ ...taskActionPayload(key, taskId, refs), intended_on: intendedOn });
export interface DependencyChoice { task: RecordRef; title: string; state: TaskState; status: string; waived: boolean; waiverNote: string }
export const taskDependenciesPayload = (key: string, taskId: string, baseRefs: RecordRef[], chosen: readonly DependencyChoice[]) => {
  const dependencies = chosen.map(dep => ({ task: { type: "task" as const, id: dep.task.id, revision: dep.task.revision }, waived: dep.waived, waiver_note: dep.waived ? dep.waiverNote.trim() : null }));
  return { operation_key: key, task_id: taskId, dependencies, expected_revisions: mergeRefs(baseRefs, dependencies.map(dep => dep.task)) };
};
/** The full replacement set: every kept link and every added target, with the base refs plus each of them expected. */
export const taskLinksPayload = (kind: "activity" | "schedule", key: string, taskId: string, baseRefs: RecordRef[], targets: readonly RecordRef[]) => {
  const refs = mergeRefs(targets.map(ref => ({ ...ref, type: kind })));
  return { operation_key: key, task_id: taskId, [kind === "activity" ? "activities" : "schedules"]: refs, expected_revisions: mergeRefs(baseRefs, refs) };
};
const routineFields = (content: RoutineContent) => ({ title: content.title, note: content.note, rule: content.rule, domains: content.domains });
// The schedule key is sent only when it says something: a template to set, or null to remove one that exists.
export const routineCreatePayload = (key: string, content: RoutineContent) => ({ operation_key: key, ...routineFields(content), ...(content.schedule ? { schedule: content.schedule } : {}) });
export const routineCorrectPayload = (key: string, content: RoutineContent, routineId: string, refs: RecordRef[], previous: RoutineSchedule | null = null) =>
  ({ operation_key: key, ...routineFields(content), ...(content.schedule ? { schedule: content.schedule } : previous ? { schedule: null } : {}), routine_id: routineId, expected_revisions: refs.map(plainRef) });
export const routineActionPayload = (key: string, routineId: string, refs: RecordRef[]) => ({ operation_key: key, routine_id: routineId, expected_revisions: refs.map(plainRef) });
export const routinePausePayload = (key: string, routineId: string, refs: RecordRef[], pausedOn: string) => ({ ...routineActionPayload(key, routineId, refs), paused_on: pausedOn });
export const routineResumePayload = (key: string, routineId: string, refs: RecordRef[], resumeFrom: string) => ({ ...routineActionPayload(key, routineId, refs), resume_from: resumeFrom });
export const routineMaterializePayload = (key: string, routineId: string, refs: RecordRef[], asOf: string) => ({ ...routineActionPayload(key, routineId, refs), as_of: asOf });

// ---------- Query URLs ----------

export const taskUrl = (id: string) => `/api/lp2/tasks?id=${encodeURIComponent(id)}`;
export const routineUrl = (id: string, asOf: string) => `/api/lp2/routines?id=${encodeURIComponent(id)}&as_of=${encodeURIComponent(asOf)}`;
export const listLimit = 20;
/** dated: only Tasks with a date, optionally within from–to. undated: only Tasks without one (never combined with a period). */
export interface TaskFilter { status: Status; state: "" | TaskState; domain: "" | Domain; dates: "any" | "dated" | "undated"; from: string; to: string }
export const defaultTaskFilter: TaskFilter = { status: "active", state: "", domain: "", dates: "any", from: "", to: "" };
export function checkTaskFilter(filter: TaskFilter): string | null {
  if (filter.dates !== "dated") return null;
  if ((filter.from && !isLocalDate(filter.from)) || (filter.to && !isLocalDate(filter.to))) return "期間の日付を確認してください。";
  if (filter.from && filter.to && filter.from > filter.to) return "期間の終わりは始まり以降の日付にしてください。";
  return null;
}
export function taskListUrl(filter: TaskFilter, limit = listLimit): string {
  const params = new URLSearchParams({ status: filter.status });
  if (filter.state) params.set("state", filter.state);
  if (filter.domain) params.set("domain", filter.domain);
  if (filter.dates === "undated") params.set("undated", "true");
  if (filter.dates === "dated") {
    params.set("undated", "false");
    if (filter.from) params.set("from", filter.from);
    if (filter.to) params.set("to", filter.to);
  }
  params.set("limit", String(limit));
  return `/api/lp2/tasks?${params}`;
}
/** The Routine list takes no Task date conditions. */
export interface RoutineFilter { status: Status; state: "" | RoutineState; domain: "" | Domain }
export const defaultRoutineFilter: RoutineFilter = { status: "active", state: "", domain: "" };
export function routineListUrl(filter: RoutineFilter, limit = listLimit): string {
  const params = new URLSearchParams({ status: filter.status });
  if (filter.state) params.set("state", filter.state);
  if (filter.domain) params.set("domain", filter.domain);
  params.set("limit", String(limit));
  return `/api/lp2/routines?${params}`;
}
export function taskFilterText(filter: TaskFilter): string {
  const parts = [taskStatusLabels[filter.status], filter.state ? taskStateLabels[filter.state] : "すべての実行状態"];
  if (filter.domain) parts.push(domainText([filter.domain]));
  if (filter.dates === "undated") parts.push("日付なしのみ");
  if (filter.dates === "dated") parts.push(filter.from || filter.to ? `予定日 ${filter.from ? formatDate(filter.from) : ""}〜${filter.to ? formatDate(filter.to) : ""}` : "日付ありのみ");
  return parts.join("・");
}
export function routineFilterText(filter: RoutineFilter): string {
  const parts = [routineStatusLabels[filter.status], filter.state ? routineStateLabels[filter.state] : "続けている・休止中"];
  if (filter.domain) parts.push(domainText([filter.domain]));
  return parts.join("・");
}

// ---------- Links and return targets ----------

const uuidPattern = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const planningPath = new RegExp(`^(/manage/tasks|/records/task/${uuidPattern}|/records/routine/${uuidPattern})$`);
export type WorkspaceTab = "tasks" | "routines";
export const workspaceHref = (tz: string, tab: WorkspaceTab = "tasks") =>
  `/manage/tasks?${new URLSearchParams(tab === "routines" ? { tz, tab } : { tz })}`;
export const taskHref = (id: string, tz: string, returnTo: string) => `/records/task/${id}?${new URLSearchParams({ tz, return: returnTo })}`;
export const routineHref = (id: string, tz: string, returnTo: string) => `/records/routine/${id}?${new URLSearchParams({ tz, return: returnTo })}`;
/** A planning page itself, without its own return target, for the return of a page opened from it. */
export const planningSelf = (kind: "task" | "routine", id: string, tz: string) => `/records/${kind}/${id}?${new URLSearchParams({ tz })}`;
/**
 * Return targets of the planning pages: one of them, rebuilt from its validated zone (and the
 * Routine tab), or whatever the shared safeReturn accepts. Anything else is refused.
 */
export function planningReturn(raw: string | null | undefined, now: Date = new Date()): string | null {
  if (typeof raw !== "string" || raw.length > maximumReturnLength || !raw.startsWith("/") || raw.startsWith("//") || /[\\\s]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw, "http://lp2.invalid"); } catch { return null; }
  if (url.origin !== "http://lp2.invalid") return null;
  if (!planningPath.test(url.pathname)) return safeReturn(raw, now);
  const { state } = readPageState(url.pathname, key => url.searchParams.get(key), now);
  if (url.pathname === "/manage/tasks") return workspaceHref(state.tz, url.searchParams.get("tab") === "routines" ? "routines" : "tasks");
  return `${url.pathname}?${new URLSearchParams({ tz: state.tz })}`;
}
