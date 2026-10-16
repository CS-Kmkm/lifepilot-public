import { z } from "zod";
import { expectedRevisions, operationKey, recordRef, text, uuid } from "../lp2/kernel";
import { domainList, title } from "../lp2/fields";
import { deadlineInput, planningCursorInput, planningDate, planningNote, type PlanningDeadline, type PlanningPage, type PlanningRecordDto } from "./lp2-planning";
import type { Domain, RecordRef } from "../lp2/types";

export const procedureStates = ["preparing", "submitted", "waiting", "completed"] as const;
const key = { operation_key: operationKey }, expected = { expected_revisions: expectedRevisions };
const stateFields = { state: z.enum(procedureStates), submitted_on: planningDate.nullable(), completed_on: planningDate.nullable() };
export const validProcedureShape = (value: { state: string; submitted_on: string | null; completed_on: string | null }) => (value.state === "completed" || value.completed_on === null) && (!value.submitted_on || !value.completed_on || value.submitted_on <= value.completed_on);
const fields = { title, note: planningNote, reference: text(200).nullable(), ...stateFields, deadline: deadlineInput, domains: domainList };
export const createProcedureInput = z.object({ ...key, ...fields, note: planningNote.default(""), reference: fields.reference.default(null), state: stateFields.state.default("preparing"), submitted_on: stateFields.submitted_on.default(null), completed_on: stateFields.completed_on.default(null), deadline: deadlineInput.default({ kind: "none" }), domains: domainList.default([]) }).strict().refine(validProcedureShape);
export const correctProcedureInput = z.object({ ...key, ...fields, procedure_id: uuid, ...expected }).strict().refine(validProcedureShape);
export const procedureActionInput = z.object({ ...key, procedure_id: uuid, ...expected }).strict();
export const setProcedureStateInput = procedureActionInput.extend(stateFields).strict().refine(validProcedureShape);
const stepFields = { title, note: planningNote, position: z.number().int().min(0).max(1_000_000), state: z.enum(["pending", "done"]), done_on: planningDate.nullable(), task: recordRef.extend({ type: z.literal("task") }).nullable() };
export const validStepShape = (value: { state: string; done_on: string | null }) => value.state === "done" || value.done_on === null;
export const createProcedureStepInput = z.object({ ...key, procedure_id: uuid, ...expected, ...stepFields, note: planningNote.default(""), state: stepFields.state.default("pending"), done_on: stepFields.done_on.default(null), task: stepFields.task.default(null) }).strict().refine(validStepShape);
export const correctProcedureStepInput = z.object({ ...key, step_id: uuid, ...expected, ...stepFields }).strict().refine(validStepShape);
export const procedureStepActionInput = z.object({ ...key, step_id: uuid, ...expected }).strict();
export const setProcedureStepStateInput = procedureStepActionInput.extend({ state: stepFields.state, done_on: stepFields.done_on }).strict().refine(validStepShape);
const listFields = { status: z.enum(["active", "cancelled", "all"]).default("active"), cursor: planningCursorInput.optional(), limit: z.number().int().min(1).max(100).default(30) };
export const procedureListInput = z.object({ ...listFields, state: z.enum(procedureStates).optional(), domain: z.enum(["food", "sleep", "exercise", "household", "wardrobe", "work", "learning"]).optional() }).strict();
export const procedureStepListInput = z.object({ ...listFields, procedure_id: uuid, state: stepFields.state.optional() }).strict();
export interface ProcedureListItem extends PlanningRecordDto { title: string; note: string; reference: string | null; state: typeof procedureStates[number]; submitted_on: string | null; completed_on: string | null; domains: Domain[] }
export interface ProcedureStepDto extends PlanningRecordDto { procedure_id: string; title: string; note: string; position: number; state: "pending" | "done"; done_on: string | null; task: (PlanningRecordDto & { title: string; state: string }) | null }
export interface ProcedureDetailDto { procedure: ProcedureListItem & { deadline: PlanningDeadline }; steps: PlanningPage<ProcedureStepDto>; refs: RecordRef[] }
export const procedureCommandKinds = ["procedure.create", "procedure.correct", "procedure.set_state", "procedure.cancel", "procedure.step.create", "procedure.step.correct", "procedure.step.set_state", "procedure.step.cancel"] as const;
