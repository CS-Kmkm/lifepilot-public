import { z } from "zod";
import { activityInputSchema } from "../lp2/activity";
import { expectedRevisions, operationKey, recordRef, uuid } from "../lp2/kernel";
import type { Domain, RecordRef } from "../lp2/types";

export interface SessionMetadata extends RecordRef { status: string; certainty: string; source_item_id: string | null }
export type CanonicalSessionActivity = Awaited<ReturnType<import("../lp2/activity").Lp2ActivityService["getInTransaction"]>>;
export interface SessionRelated extends SessionMetadata { title: string; kind?: string; state?: string }
export interface WorkView {
  work: SessionMetadata & { activity_id: string; project_id: string | null; task_id: string | null; content: string; result_note: string | null };
  activity: CanonicalSessionActivity; project: SessionRelated | null; task: SessionRelated | null; refs: RecordRef[];
}
export const learningUnitKinds = ["page", "chapter", "session", "custom", "unknown"] as const;
export type LearningUnitKind = typeof learningUnitKinds[number];
export interface LearningMaterialView {
  material: SessionMetadata & { title: string; url: string | null; note: string | null; unit_kind: LearningUnitKind; unit_label: string | null; total_quantity: number | null };
  purchases: SessionRelated[]; refs: RecordRef[];
}
export interface LearningProgress {
  value: number | null; unit_kind: LearningUnitKind; unit_label: string | null; total_quantity: number | null;
  material_revision: number; material_title: string; percentage: number | null;
}
export interface LearningView {
  learning: SessionMetadata & { activity_id: string; material_id: string | null; context_id: string | null; task_id: string | null; goal_id: string | null; content: string; understanding_note: string | null };
  activity: CanonicalSessionActivity; material: LearningMaterialView["material"] | null; context: SessionRelated | null; task: SessionRelated | null; goal: SessionRelated | null;
  progress: LearningProgress | null; refs: RecordRef[];
}
export interface SessionPage<T> { period?: { from: string; to: string; timezone: string }; items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }
export interface WorkResult { work_id: string; activity_id: string; refs: RecordRef[] }
export interface LearningResult { learning_id: string; activity_id: string; refs: RecordRef[] }
export interface MaterialResult { material_id: string; refs: RecordRef[] }

const note = z.string().refine(value => [...value].length <= 10000 && !value.includes("\0")).nullable();
const content = z.string().trim().min(1).refine(value => [...value].length <= 10000 && !value.includes("\0"));
const title = z.string().trim().min(1).refine(value => [...value].length <= 500 && !value.includes("\0"));
const unitLabel = z.string().trim().min(1).refine(value => [...value].length <= 100 && !value.includes("\0")).nullable();
export const learningQuantity = z.number().finite().min(0).max(1_000_000_000).refine(value => {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(value.toString());
  return match !== null && (match[2]?.length ?? 0) - Number(match[3] ?? 0) <= 6;
});
const absoluteUrlFormat = z.url();
/** z.url trims even without normalization; validate its format without replacing the raw value. */
export const learningMaterialUrl = z.string().max(2000).regex(/^https?:\/\//)
  .refine(value => !/[\s\u0000-\u001f\u007f]/.test(value) && absoluteUrlFormat.safeParse(value).success);
export const sessionActivityInput = activityInputSchema.omit({ operation_key: true }).safeExtend({ activity_kind: z.literal("generic").default("generic") });
export const sessionActivityChangeInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("keep") }).strict(),
  z.object({ action: z.literal("replace"), value: sessionActivityInput }).strict(),
]);
const contextRef = recordRef.safeExtend({ type: z.literal("context") });
const taskRef = recordRef.safeExtend({ type: z.literal("task") });
const materialRef = recordRef.safeExtend({ type: z.literal("learning_material") });
const goalRef = recordRef.safeExtend({ type: z.literal("goal") });
const activityRef = recordRef.safeExtend({ type: z.literal("activity") });
const key = { operation_key: operationKey };
const expected = { expected_revisions: expectedRevisions };
const workFields = { project: contextRef.nullable(), task: taskRef.nullable(), content, result_note: note };
export const workRecordInput = z.object({ ...key, ...workFields, activity: sessionActivityInput }).strict();
export const workAttachInput = z.object({ ...key, ...workFields, activity: activityRef }).strict();
export const workCorrectInput = z.object({ ...key, ...expected, ...workFields, work_id: uuid, activity: sessionActivityChangeInput }).strict();
export const workCancelInput = z.object({ ...key, ...expected, work_id: uuid, activity_action: z.enum(["keep", "cancel"]) }).strict();
const materialFields = { title, url: learningMaterialUrl.nullable(), note,
  unit_kind: z.enum(learningUnitKinds), unit_label: unitLabel, total_quantity: learningQuantity.nullable(), purchases: z.array(recordRef.safeExtend({ type: z.literal("purchase_line") })).max(100) };
const validUnit = (value: { unit_kind: LearningUnitKind; unit_label: string | null; total_quantity: number | null }) => value.unit_kind === "unknown" ? value.unit_label === null && value.total_quantity === null : value.unit_kind === "custom" ? value.unit_label !== null : value.unit_label === null;
export const materialRecordInput = z.object({ ...key, ...materialFields }).strict().refine(validUnit);
export const materialCorrectInput = z.object({ ...key, ...expected, ...materialFields, material_id: uuid }).strict().refine(validUnit);
export const materialRetireInput = z.object({ ...key, ...expected, material_id: uuid }).strict();
const learningFields = { material: materialRef.nullable(), context: contextRef.nullable(), task: taskRef.nullable(), goal: goalRef.nullable(), content, understanding_note: note, progress_value: learningQuantity.nullable() };
export const learningRecordInput = z.object({ ...key, ...learningFields, activity: sessionActivityInput }).strict();
export const learningAttachInput = z.object({ ...key, ...learningFields, activity: activityRef }).strict();
export const learningCorrectInput = z.object({ ...key, ...expected, ...learningFields, learning_id: uuid, refresh_material_snapshot: z.boolean(), activity: sessionActivityChangeInput }).strict();
export const learningCancelInput = z.object({ ...key, ...expected, learning_id: uuid, activity_action: z.enum(["keep", "cancel"]) }).strict();
const listBase = { status: z.enum(["active", "cancelled", "all"]).default("active"), limit: z.number().int().min(1).max(100).default(30), cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional() };
const sessionList = { ...listBase, from: z.string().max(10), to: z.string().max(10), tz: z.string().max(64), context: uuid.optional(), task: uuid.optional() };
export const workListInput = z.object(sessionList).strict();
export const learningListInput = z.object({ ...sessionList, material: uuid.optional(), goal: uuid.optional() }).strict();
export const materialListInput = z.object({ ...listBase, q: title.optional(), unit_kind: z.enum(learningUnitKinds).optional() }).strict();
export type SessionDomain = Extract<Domain, "work" | "learning">;
