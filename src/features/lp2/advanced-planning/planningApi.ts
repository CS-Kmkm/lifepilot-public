import type { GoalDetailDto, GoalDto, GoalMilestoneDto, GoalProgressDto } from "@/contracts/lp2-goals";
import type { PlanningDeadline, PlanningPage, PlanningRecordDto, TaskDetailDto, TaskListItem } from "@/contracts/lp2-planning";
import type { ProcedureDetailDto, ProcedureListItem, ProcedureStepDto } from "@/contracts/lp2-procedures";
import type { RecordRef } from "../api";
import { domains, safeReturn, type Domain } from "../model";

// Read DTOs, Query URLs and labels of the Goal and Procedure screens. Pure: no fetch, no DOM.
// Server contracts are imported type-only, so no server module reaches the browser bundle.
export type { GoalDetailDto, GoalDto, GoalMilestoneDto, GoalProgressDto, PlanningDeadline, PlanningPage, PlanningRecordDto, ProcedureDetailDto, ProcedureListItem, ProcedureStepDto, TaskDetailDto, TaskListItem };
export type GoalKind = GoalDto["goal_kind"];
export type GoalState = GoalDto["state"];
export type MilestoneState = GoalMilestoneDto["state"];
export type ProcedureState = ProcedureListItem["state"];
export type StepState = ProcedureStepDto["state"];
export type LinkedTask = GoalDetailDto["tasks"]["items"][number];
/** The child detail Queries: the child, its parent, and the exact refs a child Command must send. */
export interface ProgressDetail { progress: GoalProgressDto; goal: GoalDto; refs: RecordRef[] }
export interface MilestoneDetail { milestone: GoalMilestoneDto; goal: GoalDto; refs: RecordRef[] }
export interface StepDetail { step: ProcedureStepDto; procedure: ProcedureDetailDto["procedure"]; refs: RecordRef[] }

export const goalKinds = ["achievement", "maintenance", "protection"] as const satisfies readonly GoalKind[];
export const goalStates = ["active", "paused", "achieved"] as const satisfies readonly GoalState[];
export const milestoneStates = ["open", "reached"] as const satisfies readonly MilestoneState[];
export const procedureStates = ["preparing", "submitted", "waiting", "completed"] as const satisfies readonly ProcedureState[];
export const stepStates = ["pending", "done"] as const satisfies readonly StepState[];
export const goalKindLabels: Record<GoalKind, string> = { achievement: "達成（到達したい量や状態）", maintenance: "維持（続けたい状態）", protection: "保護（守りたい状態）" };
export const goalKindShort: Record<GoalKind, string> = { achievement: "達成", maintenance: "維持", protection: "保護" };
export const goalStateLabels: Record<GoalState, string> = { active: "取り組み中", paused: "一時停止", achieved: "達成" };
export const milestoneStateLabels: Record<MilestoneState, string> = { open: "未到達", reached: "到達" };
export const procedureStateLabels: Record<ProcedureState, string> = { preparing: "準備中", submitted: "提出済み", waiting: "結果待ち", completed: "完了" };
export const stepStateLabels: Record<StepState, string> = { pending: "未確認", done: "確認済み" };
const taskStates: Record<string, string> = { todo: "未完了", completed: "完了", skipped: "見送り" };
export const taskStateLabel = (state: string) => taskStates[state] ?? "状態不明";

export const listStatuses = ["active", "cancelled", "all"] as const;
export type ListStatus = typeof listStatuses[number];
export const goalStatusLabels: Record<ListStatus, string> = { active: "使用中", cancelled: "使用終了", all: "すべて" };
export const childStatusLabels: Record<ListStatus, string> = { active: "有効", cancelled: "取消済み", all: "すべて" };
export const procedureStatusLabels: Record<ListStatus, string> = { active: "有効", cancelled: "取消済み", all: "すべて" };

/** Rows per Query page. Totals always come from the Query, which counts every match. */
export const pageSize = 30;
const query = (entries: Record<string, string | number | undefined | null>) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(entries)) if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  return params.toString();
};
const id = (value: string) => encodeURIComponent(value);
export interface GoalFilter { status: ListStatus; state: GoalState | null; kind: GoalKind | null; domain: Domain | null }
export interface ProcedureFilter { status: ListStatus; state: ProcedureState | null; domain: Domain | null }
export const goalsUrl = (filter: GoalFilter) => `/api/lp2/goals?${query({ status: filter.status, state: filter.state, goal_kind: filter.kind, domain: filter.domain, limit: pageSize })}`;
export const goalUrl = (goalId: string) => `/api/lp2/goals?id=${id(goalId)}`;
export const progressListUrl = (goalId: string, status: ListStatus, unit: string | null) => `/api/lp2/goal-progress?${query({ goal_id: goalId, status, unit, limit: pageSize })}`;
export const progressUrl = (progressId: string) => `/api/lp2/goal-progress?id=${id(progressId)}`;
export const milestoneListUrl = (goalId: string, status: ListStatus, state: MilestoneState | null) => `/api/lp2/goal-milestones?${query({ goal_id: goalId, status, state, limit: pageSize })}`;
export const milestoneUrl = (milestoneId: string) => `/api/lp2/goal-milestones?id=${id(milestoneId)}`;
export const goalTasksUrl = (goalId: string, status: ListStatus, limit = pageSize) => `/api/lp2/goal-tasks?${query({ goal_id: goalId, status, limit })}`;
export const proceduresUrl = (filter: ProcedureFilter) => `/api/lp2/procedures?${query({ status: filter.status, state: filter.state, domain: filter.domain, limit: pageSize })}`;
export const procedureUrl = (procedureId: string) => `/api/lp2/procedures?id=${id(procedureId)}`;
export const stepListUrl = (procedureId: string, status: ListStatus, state: StepState | null, limit = pageSize) => `/api/lp2/procedure-steps?${query({ procedure_id: procedureId, status, state, limit })}`;
export const stepUrl = (stepId: string) => `/api/lp2/procedure-steps?id=${id(stepId)}`;
export const activeTasksUrl = `/api/lp2/tasks?${query({ status: "active", limit: 50 })}`;
export const taskUrl = (taskId: string) => `/api/lp2/tasks?id=${id(taskId)}`;
/** A continuation of a first-page URL. Cursors are bound to that URL's conditions by the Query. */
export const withCursor = (url: string, cursor: string) => `${url}&cursor=${encodeURIComponent(cursor)}`;

// Screen routes. The Task detail route arrives with the Task screens; links go through GuardedLink.
export const goalsPath = "/manage/goals";
export const proceduresPath = "/manage/procedures";
export const taskHref = (taskId: string) => `/records/task/${taskId}`;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isRecordId = (value: unknown): value is string => typeof value === "string" && uuidPattern.test(value);
/** The id a create Command answers with under its own key, when it is a well-formed id. */
export function createdId(result: unknown, key: "goal_id" | "procedure_id"): string | null {
  const value = result && typeof result === "object" ? (result as Record<string, unknown>)[key] : null;
  return isRecordId(value) ? value : null;
}

const pick = <T extends string>(values: readonly T[], raw: string | null): T | null => raw !== null && (values as readonly string[]).includes(raw) ? raw as T : null;
type Get = (key: string) => string | null;
/** Workspace filters from the URL. Unknown values fall back to "all" for that condition and are reported. */
export function readGoalFilter(get: Get): { filter: GoalFilter; notices: string[] } {
  const notices: string[] = [];
  const read = <T extends string>(key: string, values: readonly T[]) => { const raw = get(key), value = pick(values, raw); if (raw !== null && value === null) notices.push("分からない条件の指定は外しました。"); return value; };
  const filter: GoalFilter = { status: read("show", listStatuses) ?? "active", state: read("state", goalStates), kind: read("kind", goalKinds), domain: read("domain", domains) };
  return { filter, notices: [...new Set(notices)] };
}
export function readProcedureFilter(get: Get): { filter: ProcedureFilter; notices: string[] } {
  const notices: string[] = [];
  const read = <T extends string>(key: string, values: readonly T[]) => { const raw = get(key), value = pick(values, raw); if (raw !== null && value === null) notices.push("分からない条件の指定は外しました。"); return value; };
  const filter: ProcedureFilter = { status: read("show", listStatuses) ?? "active", state: read("state", procedureStates), domain: read("domain", domains) };
  return { filter, notices: [...new Set(notices)] };
}
export const goalsHref = (filter: GoalFilter) => { const text = query({ show: filter.status === "active" ? null : filter.status, state: filter.state, kind: filter.kind, domain: filter.domain }); return text ? `${goalsPath}?${text}` : goalsPath; };
export const proceduresHref = (filter: ProcedureFilter) => { const text = query({ show: filter.status === "active" ? null : filter.status, state: filter.state, domain: filter.domain }); return text ? `${proceduresPath}?${text}` : proceduresPath; };
/** A list return target is accepted only as its own workspace path, rebuilt from validated filters. */
export function workspaceReturn(raw: string | null, path: typeof goalsPath | typeof proceduresPath): string {
  if (!raw || raw.length > 500 || !raw.startsWith("/") || raw.startsWith("//") || /[\\\s]/.test(raw)) return path;
  let url: URL;
  try { url = new URL(raw, "http://lp2.invalid"); } catch { return path; }
  if (url.origin !== "http://lp2.invalid" || url.pathname !== path) return path;
  const get = (key: string) => url.searchParams.get(key);
  return path === goalsPath ? goalsHref(readGoalFilter(get).filter) : proceduresHref(readProcedureFilter(get).filter);
}
const relatedSources: Record<typeof goalsPath | typeof proceduresPath, readonly string[]> = {
  [goalsPath]: ["learning", "context"], [proceduresPath]: ["context"],
};
/** Keep the own-list filter codec; actual related detail producers carry only their validated zone. */
export function detailReturn(raw: string | null, path: typeof goalsPath | typeof proceduresPath, now: Date = new Date()): string {
  const workspace = workspaceReturn(raw, path);
  if (workspace !== path) return workspace;
  const accepted = safeReturn(raw, now);
  if (!accepted) return workspace;
  const url = new URL(accepted, "http://lp2.invalid");
  const parts = url.pathname.split("/");
  if (parts.length !== 4 || parts[1] !== "records" || !relatedSources[path].includes(parts[2]) || !isRecordId(parts[3])) return workspace;
  return `${url.pathname}?${query({ tz: url.searchParams.get("tz") })}`;
}
export const goalHref = (goalId: string, returnTo: string) => `/records/goal/${goalId}?${query({ return: returnTo })}`;
export const procedureHref = (procedureId: string, returnTo: string) => `/records/procedure/${procedureId}?${query({ return: returnTo })}`;

const numbers = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 6 });
/** A quantity as read; Queries return at most 6 decimals, so no rounding is visible. */
export const formatAmount = (value: number) => numbers.format(value);
export const amountText = (value: number, unit: string) => `${formatAmount(value)}${unit}`;
export const refOf = (record: RecordRef): RecordRef => ({ type: record.type, id: record.id, revision: record.revision });
/** Refs in id order, as the server compares them; duplicates by id keep the last. */
export const uniqueRefs = (refs: readonly RecordRef[]) => [...new Map(refs.map(ref => [ref.id, refOf(ref)])).values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
