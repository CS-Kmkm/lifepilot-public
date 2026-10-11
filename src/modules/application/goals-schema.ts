import { z } from "zod";
import { dateOnly, instant, title, uuid, version } from "./validation";
const text = z.string().max(4000);
const ids = z.array(uuid).max(1000).refine(v => new Set(v).size === v.length);
export const goalInput = z.object({ title, intention: z.enum(["increase", "decrease", "maintain", "protect"]), constraints: text, target_on: dateOnly.nullable(), task_ids: ids }).strict();
export const milestoneInput = z.object({ title, target_on: dateOnly.nullable(), task_ids: ids }).strict();
const attainment = { attained_at: instant.nullable(), attainment_note: text.nullable() };
const coherent = (v: { attained_at: string | null; attainment_note: string | null }) => (v.attained_at === null) === (v.attainment_note === null);
export const milestoneSchema = milestoneInput.extend({ id: uuid, ...attainment }).refine(coherent);
export const goalSchema = goalInput.extend({ id: uuid, version, milestones: z.array(milestoneSchema).max(1000), ...attainment }).refine(coherent);
export const managementSettings = z.object({ mode: z.enum(["active", "reduced", "paused", "ended"]), from_on: dateOnly, review_on: dateOnly.nullable(), minimum_action: text, protected_obligations: text }).strict().refine(v => (!v.review_on || v.review_on > v.from_on) && (!["reduced", "paused"].includes(v.mode) || v.review_on !== null), "Reduction and pause need a future review date");
export const managementScope = z.enum(["tasks", "routines", "meals", "inventory", "finance", "health", "goals"]);
export const managementSchema = z.object({ id: uuid, scope: managementScope, ...managementSettings.shape, version, events: z.array(z.object({ at: instant, before: managementSettings.nullable(), after: managementSettings, reason: title }).strict()).min(1).max(1000) }).strict().refine(v => managementSettings.safeParse(Object.fromEntries(Object.entries(v).filter(([k]) => !["id", "scope", "version", "events"].includes(k)))).success);
export const goalsSchema = z.object({ goals: z.array(goalSchema).max(10000), management: z.array(managementSchema).max(7) }).strict();
const command = <K extends string, P extends z.ZodType>(kind: K, payload: P, needsVersion = false) => z.object({ kind: z.literal(kind), operation_key: uuid, payload, expected_version: version.optional() }).strict().superRefine((v, ctx) => { if (needsVersion !== (v.expected_version !== undefined)) ctx.addIssue({ code: "custom", path: ["expected_version"], message: "Invalid version boundary" }); });
const entity = z.object({ id: uuid }).strict();
const confirmAttainment = z.object({ id: uuid, milestone_id: uuid.nullable(), attained: z.boolean(), note: title, confirmation: z.literal("CONFIRM") }).strict();
export const goalCommands = [
  command("goal.add", goalInput), command("goal.edit", goalInput.extend({ id: uuid }), true), command("goal.delete", entity, true),
  command("goal.milestone.add", milestoneInput.extend({ id: uuid }), true), command("goal.milestone.edit", milestoneInput.extend({ id: uuid, milestone_id: uuid }), true), command("goal.milestone.delete", z.object({ id: uuid, milestone_id: uuid }).strict(), true),
  command("goal.attainment", confirmAttainment, true),
  command("management.enroll", z.object({ scope: managementScope, settings: managementSettings, reason: title, confirmation: z.literal("CONFIRM") }).strict()),
  command("management.change", z.object({ id: uuid, before: managementSettings, after: managementSettings, reason: title, confirmation: z.literal("CONFIRM") }).strict(), true),
  command("management.delete", z.object({ id: uuid, confirmation: z.literal("CONFIRM") }).strict(), true),
] as const;


