import type { RecordRef } from "../api";
import type { DiffRow } from "../drafts";
import { domains, domainText, isLocalDate, type Domain } from "../model";
import { amountText, goalKindShort, goalStateLabels, milestoneStateLabels, uniqueRefs, type GoalDto, type GoalKind, type GoalMilestoneDto, type GoalProgressDto, type GoalState, type LinkedTask, type MilestoneState } from "./planningApi";
import { dateChoice, dateText, parseQuantity, readDate, readNote, readOptionalText, readTitle, unanswered, type Built, type DateChoice, type Errors } from "./values";

// Goal, progress and milestone drafts and the exact Command payloads built from them. Pure.
export interface GoalDraft { title: string; note: string; kind: GoalKind | ""; state: GoalState; achieved: DateChoice; target: DateChoice; unit: string; quantity: string; domains: Domain[] }
export interface GoalContent { title: string; note: string; goal_kind: GoalKind; state: GoalState; achieved_on: string | null; target_on: string | null; measure_unit: string | null; target_quantity: number | null; domains: Domain[] }

export const emptyGoalDraft = (): GoalDraft => ({ title: "", note: "", kind: "", state: "active", achieved: unanswered(), target: dateChoice(null), unit: "", quantity: "", domains: [] });
/** The achievement date of a Goal not yet achieved is unanswered: choosing "achieved" then asks for it. */
export const achievedChoice = (goal: { state: GoalState; achieved_on: string | null }) => goal.state === "achieved" ? dateChoice(goal.achieved_on) : unanswered();
export const draftFromGoal = (goal: GoalDto): GoalDraft => ({
  title: goal.title, note: goal.note, kind: goal.goal_kind, state: goal.state, achieved: achievedChoice(goal), target: dateChoice(goal.target_on),
  unit: goal.measure_unit ?? "", quantity: goal.target_quantity === null ? "" : String(goal.target_quantity), domains: goal.domains,
});
const domainSet = (values: readonly Domain[]) => domains.filter(domain => values.includes(domain));
export function buildGoal(draft: GoalDraft): Built<GoalContent> {
  const errors: Errors = {};
  const title = readTitle(draft.title, "title", errors, "目標の名前");
  const note = readNote(draft.note, "note", errors);
  if (!draft.kind) errors.kind = "目標の種類を選んでください。";
  const achieved = draft.state === "achieved" ? readDate(draft.achieved, "achieved", "達成日", "達成日は不明", errors) : null;
  const target = readDate(draft.target, "target", "目標日", "目標日なし", errors);
  const unit = readOptionalText(draft.unit, 40, "unit", "単位", errors);
  const quantity = parseQuantity(draft.quantity);
  if (quantity === "invalid" || quantity === 0) errors.quantity = "目標量は0より大きい数（小数は6桁まで、10億まで）で入力するか、空欄にしてください。";
  else if (quantity !== null && unit === null) errors.unit = "目標量を入れるときは単位も入力してください。";
  if (Object.keys(errors).length || !draft.kind) return { ok: false, errors };
  return { ok: true, value: { title, note, goal_kind: draft.kind, state: draft.state, achieved_on: achieved, target_on: target, measure_unit: unit, target_quantity: quantity as number | null, domains: domainSet(draft.domains) } };
}
export const goalTargetText = (goal: { measure_unit: string | null; target_quantity: number | null }) =>
  goal.target_quantity !== null && goal.measure_unit !== null ? amountText(goal.target_quantity, goal.measure_unit)
    : goal.measure_unit !== null ? `目標量は未設定（単位: ${goal.measure_unit}）` : "目標量・単位は未設定";
export const achievedText = (goal: { state: GoalState; achieved_on: string | null }) => goal.state !== "achieved" ? "—" : dateText(goal.achieved_on, "達成日は不明");
export function goalDiffRows(before: GoalContent | GoalDto, after: GoalContent): DiffRow[] {
  const row = (label: string, a: string, b: string, changed = a !== b): DiffRow => ({ label, before: a, after: b, changed });
  return [
    row("名前", before.title, after.title),
    row("種類", goalKindShort[before.goal_kind], goalKindShort[after.goal_kind]),
    row("状態", goalStateLabels[before.state], goalStateLabels[after.state]),
    row("達成日", achievedText(before), achievedText(after), before.achieved_on !== after.achieved_on || achievedText(before) !== achievedText(after)),
    row("目標日", dateText(before.target_on, "目標日なし"), dateText(after.target_on, "目標日なし"), before.target_on !== after.target_on),
    row("目標量", goalTargetText(before), goalTargetText(after), before.measure_unit !== after.measure_unit || before.target_quantity !== after.target_quantity),
    row("領域", domainText(domainSet(before.domains)), domainText(domainSet(after.domains))),
    row("メモ", before.note || "（なし）", after.note || "（なし）", before.note !== after.note),
  ];
}
export const goalCreatePayload = (key: string, content: GoalContent) => ({ operation_key: key, ...content });
export const goalCorrectPayload = (key: string, content: GoalContent, goalId: string, refs: RecordRef[]) => ({ operation_key: key, ...content, goal_id: goalId, expected_revisions: refs });
export const goalStatePayload = (key: string, goalId: string, state: GoalState, achievedOn: string | null, refs: RecordRef[]) =>
  ({ operation_key: key, goal_id: goalId, state, achieved_on: state === "achieved" ? achievedOn : null, expected_revisions: refs });
export const goalRetirePayload = (key: string, goalId: string, refs: RecordRef[]) => ({ operation_key: key, goal_id: goalId, expected_revisions: refs });

/**
 * Full replacement of a Goal's Task set. tasks is the requested set; expected_revisions is the Goal
 * and the union of every Task linked before (seen in the list or not, cancelled or not) and every
 * requested Task, each at its latest read revision.
 */
export function goalTasksPayload(key: string, goalId: string, goalRef: RecordRef, previous: readonly RecordRef[], requested: readonly RecordRef[]) {
  return { operation_key: key, goal_id: goalId, tasks: uniqueRefs(requested), expected_revisions: uniqueRefs([goalRef, ...previous, ...requested]) };
}
/** One Task chosen in the picker, at the revision it was read. */
export interface TaskPick { id: string; title: string; state: string; status: string; revision: number }
export const pickRef = (task: TaskPick): RecordRef => ({ type: "task", id: task.id, revision: task.revision });
export const pickOf = (task: LinkedTask | TaskPick): TaskPick => ({ id: task.id, title: task.title, state: task.state, status: task.status, revision: task.revision });

export interface ProgressDraft { recordedOn: string; value: string; unit: string; note: string }
export interface ProgressContent { recorded_on: string; value: number; unit: string; note: string }
export const draftFromProgress = (progress: GoalProgressDto): ProgressDraft => ({ recordedOn: progress.recorded_on, value: String(progress.value), unit: progress.unit, note: progress.note });
/**
 * A progress observation is an explicit amount reached, never a delta. A new or changed unit must be
 * the Goal's current unit when the Goal has one; an older observation may keep its own unit.
 */
export function buildProgress(draft: ProgressDraft, goalUnit: string | null, originalUnit: string | null): Built<ProgressContent> {
  const errors: Errors = {};
  if (!isLocalDate(draft.recordedOn)) errors.recordedOn = "観測した日を1980-01-01〜2199-12-31の日付で入力してください。";
  const value = parseQuantity(draft.value);
  if (value === null) errors.value = "到達した量を入力してください。分からないときは記録しないでください（0にはしません）。";
  else if (value === "invalid") errors.value = "量は0以上の数（小数は6桁まで、10億まで）で入力してください。";
  const unit = readOptionalText(draft.unit, 40, "unit", "単位", errors);
  if (unit === null && !errors.unit) errors.unit = "単位を入力してください。";
  else if (unit !== null && goalUnit !== null && unit !== originalUnit && unit !== goalUnit) errors.unit = `目標の単位「${goalUnit}」と一致させてください。${originalUnit ? `元の単位「${originalUnit}」のままにすることもできます。` : ""}`;
  const note = readNote(draft.note, "note", errors);
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { recorded_on: draft.recordedOn, value: value as number, unit: unit!, note } };
}
export function progressDiffRows(before: ProgressContent | null, after: ProgressContent): DiffRow[] {
  const none = "（なし）";
  return [
    { label: "観測日", before: before ? before.recorded_on : none, after: after.recorded_on, changed: before?.recorded_on !== after.recorded_on },
    { label: "到達した量", before: before ? amountText(before.value, before.unit) : none, after: amountText(after.value, after.unit), changed: before?.value !== after.value || before?.unit !== after.unit },
    { label: "メモ", before: before ? before.note || none : none, after: after.note || none, changed: (before?.note ?? null) !== after.note },
  ];
}
export const progressCreatePayload = (key: string, goalId: string, refs: RecordRef[], content: ProgressContent) => ({ operation_key: key, goal_id: goalId, expected_revisions: refs, ...content });
export const progressCorrectPayload = (key: string, progressId: string, refs: RecordRef[], content: ProgressContent) => ({ operation_key: key, progress_id: progressId, expected_revisions: refs, ...content });
export const progressCancelPayload = (key: string, progressId: string, refs: RecordRef[]) => ({ operation_key: key, progress_id: progressId, expected_revisions: refs });

export interface MilestoneDraft { title: string; note: string; target: DateChoice; state: MilestoneState; reached: DateChoice }
export interface MilestoneContent { title: string; note: string; target_on: string | null; state: MilestoneState; reached_on: string | null }
export const emptyMilestoneDraft = (): MilestoneDraft => ({ title: "", note: "", target: dateChoice(null), state: "open", reached: unanswered() });
export const reachedChoice = (milestone: { state: MilestoneState; reached_on: string | null }) => milestone.state === "reached" ? dateChoice(milestone.reached_on) : unanswered();
export const draftFromMilestone = (milestone: GoalMilestoneDto): MilestoneDraft => ({ title: milestone.title, note: milestone.note, target: dateChoice(milestone.target_on), state: milestone.state, reached: reachedChoice(milestone) });
export function buildMilestone(draft: MilestoneDraft): Built<MilestoneContent> {
  const errors: Errors = {};
  const title = readTitle(draft.title, "title", errors, "節目の名前");
  const note = readNote(draft.note, "note", errors);
  const target = readDate(draft.target, "target", "目安の日", "目安の日なし", errors);
  const reached = draft.state === "reached" ? readDate(draft.reached, "reached", "到達日", "到達日は不明", errors) : null;
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { title, note, target_on: target, state: draft.state, reached_on: reached } };
}
export const reachedText = (value: { state: MilestoneState; reached_on: string | null }) => value.state === "reached" ? `到達（${dateText(value.reached_on, "到達日は不明")}）` : milestoneStateLabels.open;
export function milestoneDiffRows(before: MilestoneContent | null, after: MilestoneContent): DiffRow[] {
  const none = "（なし）";
  return [
    { label: "名前", before: before?.title ?? none, after: after.title, changed: before?.title !== after.title },
    { label: "目安の日", before: before ? dateText(before.target_on, "目安の日なし") : none, after: dateText(after.target_on, "目安の日なし"), changed: !before || before.target_on !== after.target_on },
    { label: "状態", before: before ? reachedText(before) : none, after: reachedText(after), changed: !before || before.state !== after.state || before.reached_on !== after.reached_on },
    { label: "メモ", before: before ? before.note || none : none, after: after.note || none, changed: (before?.note ?? null) !== after.note },
  ];
}
export const milestoneCreatePayload = (key: string, goalId: string, refs: RecordRef[], content: MilestoneContent) => ({ operation_key: key, goal_id: goalId, expected_revisions: refs, ...content });
export const milestoneCorrectPayload = (key: string, milestoneId: string, refs: RecordRef[], content: MilestoneContent) => ({ operation_key: key, milestone_id: milestoneId, expected_revisions: refs, ...content });
export const milestoneStatePayload = (key: string, milestoneId: string, refs: RecordRef[], state: MilestoneState, reachedOn: string | null) =>
  ({ operation_key: key, milestone_id: milestoneId, expected_revisions: refs, state, reached_on: state === "reached" ? reachedOn : null });
export const milestoneCancelPayload = (key: string, milestoneId: string, refs: RecordRef[]) => ({ operation_key: key, milestone_id: milestoneId, expected_revisions: refs });
