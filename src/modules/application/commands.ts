import { receiptMappingCommands } from "./receipt-mappings-schema";
import { goalCommands } from "./goals-schema";
import { budgetSchema, lifestyleCommands } from "./lifestyle-schema";
import { csvImportPayload } from "../../contracts/csv";
import { healthCommands } from "./health-schema";
import { receiptCommands } from "../../contracts/receipts";
import { assistantCommands } from "../../contracts/assistant";
import { procedureInput, taskIds } from "./dependency-schema";
import { z } from "zod";
import { DomainError } from "../../contracts/domain";

import { uuid, dateOnly, instant, title, rawText, version, minutes, deadline, weeklyTemplate, dayOverride, workSchedule, workdayCondition, calendarBlock, timezone, notificationSettings } from "./validation";
export * from "./validation";
const taskFields = { title, workday_condition: workdayCondition.nullable(), intended_on: dateOnly.nullable(), deadline, duration_minutes: minutes,
  preparation_minutes: minutes, priority: z.number().int().min(0).max(5) };
const taskCreate = z.object({ title, workday_condition: workdayCondition.nullable().optional(), intended_on: taskFields.intended_on.default(null), deadline: deadline.default({ kind: "unknown" }),
  duration_minutes: minutes.default(null), preparation_minutes: minutes.default(null), priority: taskFields.priority.default(0) }).strict();
// A review-added task keeps its deadline unknown and default priority, with no workday condition (#14).
const reviewTaskAdd = z.object({ title, intended_on: taskFields.intended_on.default(null), deadline: z.object({ kind: z.literal("unknown") }).strict().default({ kind: "unknown" }),
  duration_minutes: minutes.default(null), preparation_minutes: minutes.default(null), priority: z.literal(0).default(0) }).strict();
const reflection = z.object({ helpful: z.string().refine(value => [...value].length <= 10000), burden: z.number().int().min(1).max(5).nullable().default(null) }).strict();
const reviewChange = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("task.add"), payload: reviewTaskAdd }).strict(),
  z.object({ kind: z.literal("task.edit"), expected_version: version, payload: z.object({ id: uuid, intended_on: taskFields.intended_on.optional(),
    planned_start: instant.nullable().optional(), planned_end: instant.nullable().optional(), duration_minutes: minutes.optional(), preparation_minutes: minutes.optional() }).strict().refine(p => Object.keys(p).length > 1, "Provide a plan/date change") }).strict(),
  z.object({ kind: z.literal("budget.save"), payload: budgetSchema }).strict(),
]);
const base = { operation_key: uuid };
const cmd = <K extends string, P extends z.ZodType>(kind: K, payload: P, hasVersion = false) => z.object({
  ...base, kind: z.literal(kind), payload, expected_version: version.optional(),
}).strict().superRefine((value, context) => {
  if (hasVersion !== (value.expected_version !== undefined)) context.addIssue({ code: "custom", path: ["expected_version"], message: hasVersion ? "Expected version is required" : "Expected version is not supported" });
});
const entity = z.object({ id: uuid }).strict();
export const commandSchema = z.discriminatedUnion("kind", [
  ...healthCommands,
  ...goalCommands,
  ...lifestyleCommands,
  ...receiptCommands,
  ...receiptMappingCommands,
  ...assistantCommands,
  cmd("csv.import", csvImportPayload, true),
  cmd("task.dependencies", z.object({ id: uuid, prerequisite_ids: taskIds, input_revision: version }).strict(), true),
  cmd("procedure.add", procedureInput),
  cmd("procedure.edit", z.object({ id: uuid, ...procedureInput.shape, event_note: rawText.nullable().default(null) }).strict().refine(value => procedureInput.safeParse(Object.fromEntries(Object.entries(value).filter(([key]) => key !== "id" && key !== "event_note"))).success, "Invalid procedure"), true),
  cmd("procedure.delete", entity, true), cmd("procedure.restore", entity, true), cmd("procedure.purge", entity, true),
  cmd("review.apply", z.object({ changes: z.array(reviewChange).max(3), reflection: reflection.optional() }).strict()
    .refine(p => new Set(p.changes.filter(c => c.kind === "task.edit").map(c => c.payload.id)).size === p.changes.filter(c => c.kind === "task.edit").length
      && new Set(p.changes.filter(c => c.kind === "budget.save").map(c => c.payload.month)).size === p.changes.filter(c => c.kind === "budget.save").length, "Choose each target only once"), true),
  cmd("capture.add", z.object({ raw_text: rawText }).strict()),
  cmd("inbox.edit", z.object({ id: uuid, raw_text: rawText }).strict(), true),
  cmd("inbox.archive", entity, true),
  cmd("inbox.organize", z.object({ id: uuid, title, intended_on: dateOnly.nullable().default(null), deadline: deadline.default({ kind: "unknown" }) }).strict(), true),
  cmd("inbox.link", z.object({id:uuid,task_id:uuid,task_version:version}).strict(),true),
  cmd("inbox.unlink", entity, true), cmd("inbox.delete", entity, true),
  cmd("inbox.restore", entity, true), cmd("inbox.purge", entity, true),
  cmd("task.add", taskCreate),
  cmd("task.edit", z.object({ id: uuid, ...Object.fromEntries(Object.entries(taskFields).map(([key, value]) => [key, value.optional()])) as { [K in keyof typeof taskFields]: z.ZodOptional<(typeof taskFields)[K]> },
    planned_start: instant.nullable().optional(), planned_end: instant.nullable().optional() }).strict()
    .refine((value) => Object.keys(value).length > 1, "Provide a task change"), true),
  cmd("task.reopen", entity, true), cmd("task.complete", entity, true), cmd("task.postpone", z.object({ id: uuid, intended_on: dateOnly }).strict(), true),
  cmd("task.skip", z.object({ id: uuid, next_confirmation_on: dateOnly.optional(), pause_routine: z.literal(true).optional() }).strict()
    .refine((value) => !(value.next_confirmation_on && value.pause_routine), "Choose next date or pause"), true), cmd("task.delete", entity, true),
  cmd("task.restore", entity, true), cmd("task.purge", entity, true),
  cmd("routine.add", z.object({ title, kind: z.enum(["weekly", "after_completion"]), weekdays: z.array(z.number().int().min(0).max(6)).max(7),
    interval_days: z.number().int().min(1).max(3650), anchor_on: dateOnly }).strict().refine((value) =>
      new Set(value.weekdays).size === value.weekdays.length && (value.kind !== "weekly" || value.weekdays.length > 0), "Weekly routine requires distinct weekdays")),
  cmd("routine.toggle", z.object({ id: uuid, active: z.boolean() }).strict(), true),
  cmd("planning.settings", z.object({ weekly_template: weeklyTemplate, day_overrides: z.array(dayOverride).max(3660), calendar_blocks: z.array(calendarBlock).max(10000) }).strict()
    .refine((value) => new Set(value.day_overrides.map((item) => item.date)).size === value.day_overrides.length && new Set(value.calendar_blocks.map((item) => item.id)).size === value.calendar_blocks.length, "Duplicate override date or calendar ID"), true),
  cmd("workday.lunch.plan", z.object({ date: dateOnly, title }).strict(), true),
  cmd("workday.settings", z.object({ work_schedule: workSchedule }).strict(), true),
  cmd("planning.propose", z.object({ date: dateOnly }).strict()),
  cmd("planning.apply", z.object({ id: uuid, input_revision: version }).strict()),
  cmd("planning.reject", entity),
  cmd("settings.update", z.object({ timezone, notification_settings: notificationSettings }).strict(), true),
  cmd("credential.create", z.object({ label: title }).strict()), cmd("credential.revoke", entity, true),
  cmd("action.undo", entity, true), cmd("reflection.add", reflection),
  cmd("data.clear", z.object({ confirmation: z.literal("DELETE") }).strict(), true),
]);
export type ValidatedCommand = z.infer<typeof commandSchema>;
export function validateCommand(value: unknown): ValidatedCommand {
  const parsed = commandSchema.safeParse(value);
  if (!parsed.success) throw new DomainError("invalid_input", `入力内容を確認してください: ${[...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))].join("、")}`);
  return parsed.data;
}
