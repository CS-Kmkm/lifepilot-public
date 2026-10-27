import { z } from "zod";
import { expectedRevisions, operationKey, recordRef, text, uuid } from "../lp2/kernel";
import { domainList, title } from "../lp2/fields";
import { canonicalTimezone, checkLocalDate, maximumDurationMinutes, parseZonedMinute } from "../lp2/time";
import type { Domain, RecordRef } from "../lp2/types";

/** A weekly Routine's schedule template (2026-10-27): a local start time, a length and the kind of Schedule it creates. */
export const routineScheduleOccupancies = ["reserved", "background", "protected"] as const;
export const routineScheduleInput = z.strictObject({ start_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), duration_minutes: z.number().int().min(1).max(1440), occupancy: z.enum(routineScheduleOccupancies) });

export interface PlanningRecordDto extends RecordRef { status: string; certainty: string; source_item_id: string | null }
export interface ContextMemberDto extends PlanningRecordDto { added_link: boolean }
export interface ContextDto extends PlanningRecordDto { name: string; context_kind: "project" | "topic" | "exam" | "other"; note: string; domains: Domain[] }
export interface TaskListItem extends PlanningRecordDto { title: string; note: string; state: "todo" | "completed" | "skipped"; intended_on: string | null; estimated_minutes: number | null; completed_on: string | null; skipped_on: string | null; routine_id: string | null; occurrence_on: string | null; domains: Domain[] }
export type TaskDto = TaskListItem & { deadline: PlanningDeadline };
export interface TaskRelatedSession { session: PlanningRecordDto & { content: string }; activity: PlanningRecordDto & { title: string | null } }
export interface TaskDetailDto { task: TaskDto; dependencies: (PlanningRecordDto & { title: string; state: TaskListItem["state"]; waived: boolean; waiver_note: string | null })[]; activities: PlanningRecordDto[]; schedules: PlanningRecordDto[]; contexts: { id: string; name: string; revision: number; status: string }[]; related_sessions: PlanningPage<TaskRelatedSession>; refs: RecordRef[] }
export interface RoutineDto extends PlanningRecordDto { title: string; note: string; state: "running" | "paused"; rule_kind: "weekly" | "after_completion"; timezone: string; interval_days: number | null; anchor_on: string; resume_from: string; paused_on: string | null; domains: Domain[]; weekdays: number[] }
export interface PlanningPage<T> { items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }

export const planningKinds = ["context", "task", "routine"] as const;
export const contextKinds = ["project", "topic", "exam", "other"] as const;
export const contextTargetTypes = ["activity", "schedule", "purchase", "purchase_line", "transaction", "task", "routine", "goal", "procedure", "work_session", "learning_material", "learning_session"] as const;
export const planningDate = z.string().max(10).transform(value => checkLocalDate(value));
export const planningZone = z.string().max(64).transform(value => canonicalTimezone(value));
export const planningNote = z.string().max(10000).refine(value => !value.includes("\0"));
const key = { operation_key: operationKey };
const expected = { expected_revisions: expectedRevisions };
export const deadlineInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("unknown") }).strict(),
  z.object({ kind: z.literal("date"), due_on: planningDate }).strict(),
  z.object({ kind: z.literal("instant"), due_at: z.string().max(40), timezone: planningZone }).strict()
    .transform(value => ({ ...value, due_at: new Date(parseZonedMinute(value.due_at, value.timezone) * 60000).toISOString() })),
]);
export type PlanningDeadline = z.infer<typeof deadlineInput>;
const contextFields = { name: title, context_kind: z.enum(contextKinds), note: planningNote.default(""), domains: domainList.default([]) };
export const createContextInput = z.object({ ...key, ...contextFields }).strict();
export const correctContextInput = z.object({ ...key, ...contextFields, note: planningNote, domains: domainList, context_id: uuid, ...expected }).strict();
export const contextActionInput = z.object({ ...key, context_id: uuid, ...expected }).strict();
export const contextRecordsInput = z.object({ ...key, context_id: uuid, records: z.array(recordRef.extend({ type: z.enum(contextTargetTypes) })).max(200), ...expected }).strict();
const taskFields = { title, note: planningNote.default(""), intended_on: planningDate.nullable().default(null), estimated_minutes: z.number().int().min(1).max(maximumDurationMinutes).nullable().default(null), deadline: deadlineInput.default({ kind: "none" }), domains: domainList.default([]) };
export const createTaskInput = z.object({ ...key, ...taskFields }).strict();
export const correctTaskInput = z.object({ ...key, ...taskFields, note: planningNote, domains: domainList, intended_on: planningDate.nullable(), estimated_minutes: z.number().int().min(1).max(maximumDurationMinutes).nullable(), deadline: deadlineInput, task_id: uuid, completed_on: planningDate.optional(), skipped_on: planningDate.optional(), ...expected }).strict();
export const taskActionInput = z.object({ ...key, task_id: uuid, ...expected }).strict();
export const completeTaskInput = taskActionInput.extend({ completed_on: planningDate }).strict();
export const skipTaskInput = taskActionInput.extend({ skipped_on: planningDate }).strict();
export const postponeTaskInput = taskActionInput.extend({ intended_on: planningDate.nullable() }).strict();
export const dependencyInput = z.object({ task: recordRef.extend({ type: z.literal("task") }), waived: z.boolean().default(false), waiver_note: planningNote.nullable().default(null) }).strict()
  .refine(value => !value.waived || !!value.waiver_note?.trim(), "A waiver needs an explicit explanation");
export const taskDependenciesInput = taskActionInput.extend({ dependencies: z.array(dependencyInput).max(100) }).strict();
export const taskActivitiesInput = taskActionInput.extend({ activities: z.array(recordRef.extend({ type: z.literal("activity") })).max(200) }).strict();
export const taskSchedulesInput = taskActionInput.extend({ schedules: z.array(recordRef.extend({ type: z.literal("schedule") })).max(200) }).strict();
export const routineRule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("weekly"), timezone: planningZone, anchor_on: planningDate, weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).transform(value => [...new Set(value)].sort()) }).strict(),
  z.object({ kind: z.literal("after_completion"), timezone: planningZone, anchor_on: planningDate, interval_days: z.number().int().min(1).max(3660) }).strict(),
]);
const routineFields = { title, note: planningNote.default(""), rule: routineRule, domains: domainList.default([]) };
// #2026-10-27: an optional schedule template (weekly only). No default: a payload without it parses and hashes as before;
// on a correction, omitted keeps the template and null removes it.
const routineSchedule = { schedule: routineScheduleInput.nullable().optional() };
export const createRoutineInput = z.object({ ...key, ...routineFields, ...routineSchedule }).strict();
export const correctRoutineInput = z.object({ ...key, ...routineFields, ...routineSchedule, note: planningNote, domains: domainList, routine_id: uuid, ...expected }).strict();
export const extendRoutineSchedulesInput = z.object({ ...key }).strict();
export const routineActionInput = z.object({ ...key, routine_id: uuid, ...expected }).strict();
export const pauseRoutineInput = routineActionInput.extend({ paused_on: planningDate }).strict();
export const resumeRoutineInput = routineActionInput.extend({ resume_from: planningDate }).strict();
export const materializeRoutineInput = routineActionInput.extend({ as_of: planningDate }).strict();
export const planningCursorInput = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/);
export const planningListInput = z.object({ status: z.enum(["active", "cancelled", "all"]).default("active"), state: z.enum(["todo", "completed", "skipped", "running", "paused"]).optional(), domain: z.enum(["food", "sleep", "exercise", "household", "wardrobe", "work", "learning"]).optional(), context: uuid.optional(), from: planningDate.optional(), to: planningDate.optional(), undated: z.boolean().optional(), cursor: planningCursorInput.optional(), limit: z.number().int().min(1).max(100).default(50) }).strict().refine(value => (!value.from || !value.to || value.from <= value.to) && !(value.undated === true && (value.from || value.to)));
export const contextListInput = z.object({ status: z.enum(["active", "cancelled", "all"]).default("active"), domain: z.enum(["food", "sleep", "exercise", "household", "wardrobe", "work", "learning"]).optional(), cursor: planningCursorInput.optional(), limit: z.number().int().min(1).max(100).default(50), kind: z.enum(contextKinds).optional(), q: text(100).optional() }).strict();
export const contextRecordsListInput = z.object({ context_id: uuid, cursor: planningCursorInput.optional(), limit: z.number().int().min(1).max(100).default(50) }).strict();
export const planningCommandKinds = ["context.create", "context.correct", "context.retire", "context.set_records", "task.create", "task.correct", "task.complete", "task.reopen", "task.skip", "task.cancel", "task.postpone", "task.set_dependencies", "task.set_activities", "task.set_schedules", "routine.create", "routine.correct", "routine.pause", "routine.resume", "routine.retire", "routine.materialize_next"] as const;
export type PlanningCommandKind = typeof planningCommandKinds[number];
