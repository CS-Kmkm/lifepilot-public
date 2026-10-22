import type { RecordRef } from "../api";
import type { DiffRow } from "../drafts";
import { domains, domainText, type Domain } from "../model";
import { buildDeadline, describeDeadline, draftFromDeadline, emptyDeadline, sameDeadline, type DeadlineDraft } from "./deadline";
import type { TaskPick } from "./goalDrafts";
import { procedureStateLabels, stepStateLabels, taskStateLabel, uniqueRefs, type PlanningDeadline, type ProcedureDetailDto, type ProcedureState, type ProcedureStepDto, type StepState } from "./planningApi";
import { dateChoice, dateText, parsePosition, readDate, readNote, readOptionalText, readTitle, unanswered, type Built, type DateChoice, type Errors } from "./values";

// Procedure and step drafts and the exact Command payloads built from them. Pure. The external
// state (submitted, completed) and the app's own steps are separate facts: nothing here completes
// one from the other.
export interface StateDraft { state: ProcedureState; submitted: DateChoice; completed: DateChoice }
export interface StateContent { state: ProcedureState; submitted_on: string | null; completed_on: string | null }
export interface ProcedureDraft extends StateDraft { title: string; note: string; reference: string; deadline: DeadlineDraft; domains: Domain[] }
export interface ProcedureContent extends StateContent { title: string; note: string; reference: string | null; deadline: PlanningDeadline; domains: Domain[] }
type Procedure = ProcedureDetailDto["procedure"];

export const emptyProcedureDraft = (timezone?: string): ProcedureDraft => ({ title: "", note: "", reference: "", state: "preparing", submitted: unanswered(), completed: unanswered(), deadline: emptyDeadline(timezone), domains: [] });
/**
 * The dates as stored. A date that was never stated (no submission while preparing, no completion
 * before completed) starts unanswered, so a later state asks for it instead of assuming "unknown".
 */
export const stateDraftOf = (procedure: StateContent): StateDraft => ({
  state: procedure.state,
  submitted: procedure.submitted_on === null && procedure.state === "preparing" ? unanswered() : dateChoice(procedure.submitted_on),
  completed: procedure.state === "completed" ? dateChoice(procedure.completed_on) : unanswered(),
});
export const draftFromProcedure = (procedure: Procedure): ProcedureDraft => ({
  ...stateDraftOf(procedure), title: procedure.title, note: procedure.note, reference: procedure.reference ?? "", deadline: draftFromDeadline(procedure.deadline), domains: procedure.domains,
});
/** Submitted and completed dates are stated or left unknown; a completion date exists only for a completed Procedure. */
export function readState(draft: StateDraft, errors: Errors): StateContent {
  // Preparing without an answer means nothing was submitted yet; every later state states its submission date or "unknown".
  const submitted = draft.state === "preparing" && draft.submitted.mode === "" ? null : readDate(draft.submitted, "submitted", "提出日", "提出日は不明・記録しない", errors);
  const completed = draft.state === "completed" ? readDate(draft.completed, "completed", "完了日", "完了日は不明", errors) : null;
  if (submitted && completed && submitted > completed) errors.completed = "完了日は提出日と同じ日かそれより後にしてください。";
  return { state: draft.state, submitted_on: submitted, completed_on: completed };
}
export function buildState(draft: StateDraft): Built<StateContent> {
  const errors: Errors = {}, value = readState(draft, errors);
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}
const domainSet = (values: readonly Domain[]) => domains.filter(domain => values.includes(domain));
export function buildProcedure(draft: ProcedureDraft): Built<ProcedureContent> {
  const errors: Errors = {};
  const title = readTitle(draft.title, "title", errors, "手続きの名前");
  const note = readNote(draft.note, "note", errors);
  const reference = readOptionalText(draft.reference, 200, "reference", "受付番号など", errors);
  const state = readState(draft, errors);
  const deadline = buildDeadline(draft.deadline, errors);
  if (Object.keys(errors).length || !deadline) return { ok: false, errors };
  return { ok: true, value: { ...state, title, note, reference, deadline, domains: domainSet(draft.domains) } };
}
export const submittedText = (value: StateContent) => value.submitted_on !== null ? dateText(value.submitted_on, "") : value.state === "preparing" ? "記録なし" : "提出日は不明";
export const completedText = (value: StateContent) => value.state !== "completed" ? "—" : dateText(value.completed_on, "完了日は不明");
export const preparingDateNote = (before: StateContent, after: StateContent) => before.state !== "preparing" && after.state === "preparing" && after.submitted_on === null
  ? "提出日が不明なまま準備中に戻すと、提出日は「記録なし」になります。過去に提出したことは、この日付欄だけでは残せません。" : null;
export function stateDiffRows(before: StateContent, after: StateContent): DiffRow[] {
  return [
    { label: "状態", before: procedureStateLabels[before.state], after: procedureStateLabels[after.state], changed: before.state !== after.state },
    { label: "提出日", before: submittedText(before), after: submittedText(after), changed: before.submitted_on !== after.submitted_on || submittedText(before) !== submittedText(after) },
    { label: "完了日", before: completedText(before), after: completedText(after), changed: before.completed_on !== after.completed_on || completedText(before) !== completedText(after) },
  ];
}
export function procedureDiffRows(before: Procedure, after: ProcedureContent): DiffRow[] {
  const row = (label: string, a: string, b: string, changed = a !== b): DiffRow => ({ label, before: a, after: b, changed });
  return [
    row("名前", before.title, after.title),
    row("受付番号など", before.reference ?? "（なし）", after.reference ?? "（なし）", before.reference !== after.reference),
    ...stateDiffRows(before, after),
    row("期限", describeDeadline(before.deadline), describeDeadline(after.deadline), !sameDeadline(before.deadline, after.deadline)),
    row("領域", domainText(domainSet(before.domains)), domainText(domainSet(after.domains))),
    row("メモ", before.note || "（なし）", after.note || "（なし）", before.note !== after.note),
  ];
}
export const procedureCreatePayload = (key: string, content: ProcedureContent) => ({ operation_key: key, ...content });
export const procedureCorrectPayload = (key: string, content: ProcedureContent, procedureId: string, refs: RecordRef[]) => ({ operation_key: key, ...content, procedure_id: procedureId, expected_revisions: refs });
export const procedureStatePayload = (key: string, procedureId: string, content: StateContent, refs: RecordRef[]) => ({ operation_key: key, procedure_id: procedureId, ...content, expected_revisions: refs });
export const procedureCancelPayload = (key: string, procedureId: string, refs: RecordRef[]) => ({ operation_key: key, procedure_id: procedureId, expected_revisions: refs });

/** A step's Task: the one it has, another chosen one, or none. */
export interface StepDraft { title: string; note: string; position: string; state: StepState; done: DateChoice; task: TaskPick | null }
export interface StepContent { title: string; note: string; position: number; state: StepState; done_on: string | null; task: TaskPick | null }
export const emptyStepDraft = (position: string): StepDraft => ({ title: "", note: "", position, state: "pending", done: unanswered(), task: null });
export const doneChoice = (step: { state: StepState; done_on: string | null }) => step.state === "done" ? dateChoice(step.done_on) : unanswered();
export const draftFromStep = (step: ProcedureStepDto): StepDraft => ({ title: step.title, note: step.note, position: String(step.position), state: step.state, done: doneChoice(step), task: step.task ? { id: step.task.id, title: step.task.title, state: step.task.state, status: step.task.status, revision: step.task.revision } : null });
export function buildStep(draft: StepDraft, previousTaskId: string | null): Built<StepContent> {
  const errors: Errors = {};
  const title = readTitle(draft.title, "title", errors, "ステップの名前");
  const note = readNote(draft.note, "note", errors);
  const position = parsePosition(draft.position);
  if (position === null) errors.position = "表示順を0〜1000000の整数で入力してください。";
  const done = draft.state === "done" ? readDate(draft.done, "done", "確認した日", "確認した日は不明", errors) : null;
  // A cancelled Task may stay on the step that already had it, but cannot be newly chosen.
  if (draft.task && draft.task.status !== "active" && draft.task.id !== previousTaskId) errors.task = "取消済みのタスクは新しく関連付けられません。別のタスクを選ぶか、関連付けを外してください。";
  if (Object.keys(errors).length || position === null) return { ok: false, errors };
  return { ok: true, value: { title, note, position, state: draft.state, done_on: done, task: draft.task } };
}
export const doneText = (value: { state: StepState; done_on: string | null }) => value.state === "done" ? `${stepStateLabels.done}（${dateText(value.done_on, "確認した日は不明")}）` : stepStateLabels.pending;
export const stepTaskText = (task: TaskPick | null) => task ? `${task.title}（${taskStateLabel(task.state)}${task.status === "active" ? "" : "・取消済み"}）` : "関連付けなし";
export function stepDiffRows(before: StepContent | null, after: StepContent): DiffRow[] {
  const none = "（なし）";
  return [
    { label: "名前", before: before?.title ?? none, after: after.title, changed: before?.title !== after.title },
    { label: "表示順", before: before ? String(before.position) : none, after: String(after.position), changed: before?.position !== after.position },
    { label: "状態", before: before ? doneText(before) : none, after: doneText(after), changed: !before || before.state !== after.state || before.done_on !== after.done_on },
    { label: "関連するタスク", before: before ? stepTaskText(before.task) : none, after: stepTaskText(after.task), changed: (before?.task?.id ?? null) !== (after.task?.id ?? null) },
    { label: "メモ", before: before ? before.note || none : none, after: after.note || none, changed: (before?.note ?? null) !== after.note },
  ];
}
export const stepContentOf = (step: ProcedureStepDto): StepContent => ({ title: step.title, note: step.note, position: step.position, state: step.state, done_on: step.done_on, task: draftFromStep(step).task });
const taskRef = (task: TaskPick | null): RecordRef | null => task ? { type: "task", id: task.id, revision: task.revision } : null;
export const stepCreatePayload = (key: string, procedureId: string, procedureRef: RecordRef, content: StepContent) => {
  const task = taskRef(content.task);
  return { operation_key: key, procedure_id: procedureId, expected_revisions: uniqueRefs([procedureRef, ...(task ? [task] : [])]), title: content.title, note: content.note, position: content.position, state: content.state, done_on: content.done_on, task };
};
/**
 * stepRefs: the step detail refs (Procedure, step, and its current Task). Keeping the current Task
 * sends it at the revision those refs name; a newly chosen Task adds its own ref as last read.
 */
export const stepCorrectPayload = (key: string, stepId: string, stepRefs: RecordRef[], content: StepContent) => {
  const chosen = taskRef(content.task), current = chosen && stepRefs.find(ref => ref.id === chosen.id);
  const task = current ? { type: "task", id: current.id, revision: current.revision } : chosen;
  return { operation_key: key, step_id: stepId, expected_revisions: uniqueRefs([...stepRefs, ...(task ? [task] : [])]), title: content.title, note: content.note, position: content.position, state: content.state, done_on: content.done_on, task };
};
export const stepStatePayload = (key: string, stepId: string, stepRefs: RecordRef[], state: StepState, doneOn: string | null) =>
  ({ operation_key: key, step_id: stepId, expected_revisions: uniqueRefs(stepRefs), state, done_on: state === "done" ? doneOn : null });
export const stepCancelPayload = (key: string, stepId: string, stepRefs: RecordRef[]) => ({ operation_key: key, step_id: stepId, expected_revisions: uniqueRefs(stepRefs) });
