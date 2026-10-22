import { z } from "zod";
import { activityInputSchema } from "../lp2/activity";
import { expectedRevisions, operationKey, recordRef, text, uuid } from "../lp2/kernel";
import type { RecordRef } from "../lp2/types";
import { createRoutineInput, createTaskInput, planningDate, planningNote, type PlanningPage, type PlanningRecordDto, type RoutineDto, type TaskDetailDto, type TaskListItem } from "./lp2-planning";
import type { ProductKind } from "./lp2-products";

/** Per chore default consumables, per performance consumables and per chore Routine associations. */
export const maximumHouseholdLinks = 100;
const choreName = z.string().trim().min(1).refine(value => [...value].length <= 500 && !value.includes("\0"));
/** Optional free text; no room registration is required. Counted in code points like PostgreSQL length(). */
export const householdLocation = z.string().trim().min(1).refine(value => [...value].length <= 100 && !value.includes("\0"));
// A consumable reference is only an id at a revision: quantities, levels or usage are refused by the strict shape.
const productRef = recordRef.safeExtend({ type: z.literal("product") });
const productRefs = z.array(productRef).max(maximumHouseholdLinks).transform(value => [...value].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const key = { operation_key: operationKey };
const expected = { expected_revisions: expectedRevisions };

/** Full canonical Routine and Task create content; the caller's operation key never reaches a helper. */
export const householdRoutineContent = createRoutineInput.omit({ operation_key: true });
export const householdTaskContent = createTaskInput.omit({ operation_key: true });
export const householdActivityContent = activityInputSchema.omit({ operation_key: true }).safeExtend({ activity_kind: z.literal("generic").default("generic") });

export const createChoreInput = z.object({ ...key, expected_revisions: expectedRevisions.default([]), name: choreName, note: planningNote.default(""), location: householdLocation.nullable().default(null), products: productRefs.default([]), routine: householdRoutineContent.nullable().default(null) }).strict();
/** keep: current identity, title and rule unchanged. none: detach. replace: a new Routine. Old associations are always retained. */
export const choreSchedulingChange = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("keep") }).strict(),
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("replace"), routine: householdRoutineContent }).strict(),
]);
export const correctChoreInput = z.object({ ...key, ...expected, chore_id: uuid, name: choreName, note: planningNote, location: householdLocation.nullable(), products: productRefs, scheduling: choreSchedulingChange }).strict();
export const retireChoreInput = z.object({ ...key, ...expected, chore_id: uuid }).strict();
export const householdRecordTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ad_hoc"), task: householdTaskContent }).strict(),
  z.object({ kind: z.literal("extra"), task: householdTaskContent }).strict(),
  z.object({ kind: z.literal("occurrence"), task_id: uuid }).strict(),
  z.object({ kind: z.literal("materialize"), as_of: planningDate }).strict(),
]);
export const householdActivityChoice = z.discriminatedUnion("action", [
  z.object({ action: z.literal("none") }).strict(),
  z.object({ action: z.literal("create"), value: householdActivityContent }).strict(),
  z.object({ action: z.literal("existing"), activity: recordRef.safeExtend({ type: z.literal("activity") }) }).strict(),
]);
export const recordChoreInput = z.object({ ...key, ...expected, chore_id: uuid, completed_on: planningDate, target: householdRecordTarget, activity: householdActivityChoice.default({ action: "none" }), products: productRefs.default([]) }).strict();

const statusFilter = z.enum(["active", "cancelled", "all"]).default("active");
const limit = z.number().int().min(1).max(100).default(50);
// Text keyset cursors carry the visible sort values, so they are longer than id-only cursors.
const cursor = z.string().min(1).max(8192).regex(/^[A-Za-z0-9_-]+$/);
export const householdSchedulingFilters = ["none", "running", "paused", "retired"] as const;
export const householdChoreListInput = z.object({ as_of: planningDate, status: statusFilter, q: text(100).optional(), location: householdLocation.optional(), scheduling: z.enum(householdSchedulingFilters).optional(), limit, cursor: cursor.optional() }).strict();
export const householdHistoryInput = z.object({ chore_id: uuid, status: statusFilter, state: z.enum(["todo", "completed", "skipped"]).optional(), membership: z.enum(["standalone", "scheduled"]).optional(), from: planningDate.optional(), to: planningDate.optional(), limit, cursor: cursor.optional() }).strict()
  .refine(value => !value.from || !value.to || value.from <= value.to);
export const householdLocationsInput = z.object({ q: text(100).optional(), limit, cursor: cursor.optional() }).strict();
export const householdCommandKinds = ["household.chore.create", "household.chore.correct", "household.chore.retire", "household.record"] as const;

export type HouseholdMembership = "standalone" | "scheduled";
export interface HouseholdChoreDto extends PlanningRecordDto { name: string; note: string; location: string | null; current_routine_id: string | null }
/** A referenced Product; it asserts neither actual use nor any remaining quantity. */
export interface HouseholdProductDto extends PlanningRecordDto { name: string; unit: string; product_kind: ProductKind }
export interface HouseholdRoutineProjection { routine: RoutineDto; pending_task: TaskListItem | null; last_completion: TaskListItem | null; next_candidate: string | null; as_of: string; refs: RecordRef[] }
export interface HouseholdRoutineAssociationDto { routine: RoutineDto; current: boolean; pending_task_id: string | null; last_completed_on: string | null }
export interface HouseholdPerformanceDto { task_id: string; title: string; completed_on: string; membership: HouseholdMembership; routine_id: string | null }
export interface HouseholdPendingAction { task_id: string; refs: RecordRef[]; activity_refs: RecordRef[] }
export interface HouseholdActionRefs {
  /** chore, current Routine and current default Products; add every newly requested Product ref. */
  correct: RecordRef[];
  retire: RecordRef[];
  /** ad_hoc or extra; add a selected existing Activity and requested Product refs. */
  record_standalone: RecordRef[];
  /** Present only while the current Routine is active, running and has no pending occurrence. */
  record_materialize: RecordRef[] | null;
  /** The current Routine's pending occurrence; activity_refs are its retained links, required when attaching an Activity. */
  record_pending: HouseholdPendingAction | null;
}
export interface HouseholdChoreDetail {
  chore: HouseholdChoreDto; as_of: string;
  current_routine: HouseholdRoutineProjection | null;
  routines: HouseholdRoutineAssociationDto[]; routines_total_count: number;
  last_performed: HouseholdPerformanceDto | null; last_scheduled_completion: HouseholdPerformanceDto | null;
  products: HouseholdProductDto[]; products_total_count: number;
  /** Every membership Task of any status; the rows are read through the paginated history Query. */
  history_total_count: number;
  refs: RecordRef[]; action_refs: HouseholdActionRefs;
}
export interface HouseholdCurrentRoutineSummary { id: string; title: string; state: RoutineDto["state"]; status: string; revision: number; rule_kind: RoutineDto["rule_kind"]; next_candidate: string | null; pending_task_id: string | null }
export interface HouseholdChoreListItem { chore: HouseholdChoreDto; current_routine: HouseholdCurrentRoutineSummary | null; last_performed_on: string | null; product_count: number }
export interface HouseholdHistoryItem extends TaskListItem { membership: HouseholdMembership; history_on: string | null; activities: PlanningRecordDto[]; products: HouseholdProductDto[] }
export interface HouseholdLocationDto { location: string; chore_count: number }
export type HouseholdPage<T> = PlanningPage<T>;
export interface HouseholdChoreResult { chore_id: string; routine_id: string | null; refs: RecordRef[] }
export interface HouseholdRecordResult { chore_id: string; task_id: string; activity_id: string | null; routine_id: string | null; task: TaskDetailDto; routine: HouseholdRoutineProjection | null; refs: RecordRef[] }
