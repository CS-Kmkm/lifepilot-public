import { z } from "zod";
import { dateOnly, instant, title, uuid, version } from "./validation";
const duration = z.number().finite().min(0).max(1440).nullable();
export const healthRecordFields = { date: dateOnly, kind: z.enum(["sleep", "activity", "weight", "condition"]), source: title,
  confirmed: z.boolean(), note: z.string().max(2000), interval_start: instant.nullable(), interval_end: instant.nullable(),
  value: z.number().finite().min(0).max(1000000).nullable(), unit: z.enum(["minutes", "steps", "kg", "score"]) };
export function validHealthRecord(r: z.infer<z.ZodObject<typeof healthRecordFields>>) {
  const units = { sleep: ["minutes"], activity: ["minutes", "steps"], weight: ["kg"], condition: ["score"] };
  if (!units[r.kind].includes(r.unit)) return false;
  if ((r.interval_start === null) !== (r.interval_end === null)) return false;
  if (r.kind !== "sleep" && r.interval_start !== null) return false;
  if (r.interval_start !== null) {
    const minutes = (Date.parse(r.interval_end!) - Date.parse(r.interval_start)) / 60000;
    if (minutes <= 0 || minutes > 1440 || r.value !== null && r.value > minutes) return false;
  }
  return r.value === null || r.value <= (r.kind === "condition" ? 5 : r.kind === "weight" ? 1000 : r.unit === "minutes" ? 1440 : 1000000);
}
export const healthRecordSchema = z.object({ id: uuid, version, ...healthRecordFields }).strict().refine(validHealthRecord, "Invalid health unit, value or interval");
export const exerciseFields = { date: dateOnly, title, minutes: duration };
export const exerciseResultFields = { ...exerciseFields, source: title, confirmed: z.boolean() };
export const exercisePlanSchema = z.object({ id: uuid, version, ...exerciseFields, state: z.enum(["planned", "skipped"]), result_id: uuid.nullable() }).strict().refine(p => p.state !== "skipped" || p.result_id === null);
export const exerciseResultSchema = z.object({ id: uuid, version, ...exerciseResultFields }).strict();
export const healthSchema = z.object({ records: z.array(healthRecordSchema).max(100000), plans: z.array(exercisePlanSchema).max(100000), results: z.array(exerciseResultSchema).max(100000), sleep_target_minutes: duration }).strict();
const cmd = <K extends string, P extends z.ZodType>(kind: K, payload: P, expected = false) => z.object({ kind: z.literal(kind), operation_key: uuid, payload, expected_version: version.optional() }).strict().superRefine((v, c) => {
  if (expected !== (v.expected_version !== undefined)) c.addIssue({ code: "custom", path: ["expected_version"], message: "Invalid expected version" });
});
const entity = z.object({ id: uuid }).strict();
export const healthCommands = [
  cmd("health.record.add", z.object(healthRecordFields).strict().refine(validHealthRecord)),
  cmd("health.record.edit", z.object({ id: uuid, ...healthRecordFields }).strict().refine(validHealthRecord), true),
  cmd("health.record.delete", entity, true),
  cmd("health.settings", z.object({ sleep_target_minutes: duration }).strict(), true),
  cmd("exercise.plan.add", z.object(exerciseFields).strict()),
  cmd("exercise.plan.edit", z.object({ id: uuid, ...exerciseFields }).strict(), true),
  cmd("exercise.plan.delete", entity, true),
  cmd("exercise.plan.postpone", z.object({ id: uuid, date: dateOnly }).strict(), true),
  cmd("exercise.plan.shorten", z.object({ id: uuid, minutes: z.number().finite().min(0).max(1440) }).strict(), true),
  cmd("exercise.plan.skip", entity, true),
  cmd("exercise.plan.reopen", entity, true),
  cmd("exercise.result.add", z.object(exerciseResultFields).strict()),
  cmd("exercise.result.edit", z.object({ id: uuid, ...exerciseResultFields }).strict(), true),
  cmd("exercise.result.delete", entity, true),
  cmd("exercise.plan.execute", z.object({ id: uuid, date: dateOnly, minutes: duration, source: title }).strict(), true),
  cmd("exercise.plan.match", z.object({ id: uuid, result_id: uuid, result_version: version }).strict(), true),
  cmd("exercise.plan.unmatch", entity, true),
] as const;
