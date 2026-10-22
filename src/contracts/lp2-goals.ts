import { z } from "zod";
import { expectedRevisions, operationKey, recordRef, text, uuid } from "../lp2/kernel";
import { domainList, title } from "../lp2/fields";
import { planningCursorInput, planningDate, planningNote, type PlanningPage, type PlanningRecordDto } from "./lp2-planning";
import type { Domain, RecordRef } from "../lp2/types";

/** Same fixed decimal contract as quantities: exact nonnegative 6dp, at most 1e9. */
export function exactGoalQuantity(value: number) {
  if (!Number.isFinite(value) || value < 0 || value > 1_000_000_000) return false;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(value));
  if (!match) return false;
  const exponent = Number(match[3] ?? 0) - (match[2]?.length ?? 0) + 6;
  return exponent >= 0 || BigInt(match[1] + (match[2] ?? "")) % (10n ** BigInt(-exponent)) === 0n;
}
export const goalQuantity = z.number().refine(exactGoalQuantity);
export const goalUnit = text(40);
export const goalKinds = ["achievement", "maintenance", "protection"] as const;
export const goalStates = ["active", "paused", "achieved"] as const;
const key = { operation_key: operationKey }, expected = { expected_revisions: expectedRevisions };
const fields = { title, note: planningNote, goal_kind: z.enum(goalKinds), state: z.enum(goalStates), achieved_on: planningDate.nullable(), target_on: planningDate.nullable(), measure_unit: goalUnit.nullable(), target_quantity: goalQuantity.refine(value => value > 0).nullable(), domains: domainList };
export const validGoalShape = (value: { state: string; achieved_on: string | null; measure_unit: string | null; target_quantity: number | null }) => (value.state === "achieved" || value.achieved_on === null) && (value.target_quantity === null || value.measure_unit !== null);
export const createGoalInput = z.object({ ...key, ...fields, note: planningNote.default(""), state: fields.state.default("active"), achieved_on: fields.achieved_on.default(null), target_on: fields.target_on.default(null), measure_unit: fields.measure_unit.default(null), target_quantity: fields.target_quantity.default(null), domains: domainList.default([]) }).strict().refine(validGoalShape);
export const correctGoalInput = z.object({ ...key, ...fields, goal_id: uuid, ...expected }).strict().refine(validGoalShape);
export const goalActionInput = z.object({ ...key, goal_id: uuid, ...expected }).strict();
export const setGoalStateInput = goalActionInput.extend({ state: fields.state, achieved_on: fields.achieved_on }).strict().refine(value => value.state === "achieved" || value.achieved_on === null);
export const setGoalTasksInput = goalActionInput.extend({ tasks: z.array(recordRef.extend({ type: z.literal("task") })).max(200) }).strict();
const progressFields = { recorded_on: planningDate, value: goalQuantity, unit: goalUnit, note: planningNote };
export const createGoalProgressInput = z.object({ ...key, goal_id: uuid, ...expected, ...progressFields, note: planningNote.default("") }).strict();
export const correctGoalProgressInput = z.object({ ...key, progress_id: uuid, ...expected, ...progressFields }).strict();
export const cancelGoalProgressInput = z.object({ ...key, progress_id: uuid, ...expected }).strict();
const milestoneFields = { title, note: planningNote, target_on: planningDate.nullable(), state: z.enum(["open", "reached"]), reached_on: planningDate.nullable() };
export const validMilestoneShape = (value: { state: string; reached_on: string | null }) => value.state === "reached" || value.reached_on === null;
export const createGoalMilestoneInput = z.object({ ...key, goal_id: uuid, ...expected, ...milestoneFields, note: planningNote.default(""), target_on: milestoneFields.target_on.default(null), state: milestoneFields.state.default("open"), reached_on: milestoneFields.reached_on.default(null) }).strict().refine(validMilestoneShape);
export const correctGoalMilestoneInput = z.object({ ...key, milestone_id: uuid, ...expected, ...milestoneFields }).strict().refine(validMilestoneShape);
export const goalMilestoneActionInput = z.object({ ...key, milestone_id: uuid, ...expected }).strict();
export const setGoalMilestoneStateInput = goalMilestoneActionInput.extend({ state: milestoneFields.state, reached_on: milestoneFields.reached_on }).strict().refine(validMilestoneShape);
const listFields = { status: z.enum(["active", "cancelled", "all"]).default("active"), cursor: planningCursorInput.optional(), limit: z.number().int().min(1).max(100).default(30) };
export const goalListInput = z.object({ ...listFields, state: z.enum(goalStates).optional(), goal_kind: z.enum(goalKinds).optional(), domain: z.enum(["food", "sleep", "exercise", "household", "wardrobe", "work", "learning"]).optional() }).strict();
export const goalProgressListInput = z.object({ ...listFields, goal_id: uuid, from: planningDate.optional(), to: planningDate.optional(), unit: goalUnit.optional() }).strict().refine(value => !value.from || !value.to || value.from <= value.to);
export const goalMilestoneListInput = z.object({ ...listFields, goal_id: uuid, state: milestoneFields.state.optional() }).strict();
export const goalTasksListInput = z.object({ ...listFields, goal_id: uuid }).strict();
export interface GoalDto extends PlanningRecordDto { title: string; note: string; goal_kind: typeof goalKinds[number]; state: typeof goalStates[number]; achieved_on: string | null; target_on: string | null; measure_unit: string | null; target_quantity: number | null; domains: Domain[] }
export interface GoalProgressDto extends PlanningRecordDto { goal_id: string; recorded_on: string; value: number; unit: string; note: string }
export interface GoalMilestoneDto extends PlanningRecordDto { goal_id: string; title: string; note: string; target_on: string | null; state: "open" | "reached"; reached_on: string | null }
export interface GoalDetailDto { goal: GoalDto; progress: PlanningPage<GoalProgressDto>; milestones: PlanningPage<GoalMilestoneDto>; tasks: PlanningPage<PlanningRecordDto & { title: string; state: string }>; task_link_refs: RecordRef[]; comparison: { unit: string | null; target_quantity: number | null; latest: GoalProgressDto | null; percentage: number | null }; refs: RecordRef[] }
export const goalCommandKinds = ["goal.create", "goal.correct", "goal.set_state", "goal.retire", "goal.set_tasks", "goal.progress.create", "goal.progress.correct", "goal.progress.cancel", "goal.milestone.create", "goal.milestone.correct", "goal.milestone.set_state", "goal.milestone.cancel"] as const;
