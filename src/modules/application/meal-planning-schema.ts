import { z } from "zod";
import { dateOnly, instant, timezone, title, uuid, version, workSchedule } from "./validation";
const q = z.number().finite().min(0).max(1_000_000).refine(n => Math.abs(n * 1000 - Math.round(n * 1000)) < .000001);
const positive = q.refine(n => n > 0);
const minutes = z.number().int().min(0).max(10080);
const yen = z.number().int().min(0).max(1_000_000_000);
const groups = z.array(z.enum(["fish", "meat", "soy", "vegetables"])).max(4).refine(a => new Set(a).size === a.length);
const ids = (max: number) => z.array(uuid).max(max).refine(a => new Set(a).size === a.length);
const equipment = z.array(z.string().trim().min(1).max(80)).max(30).refine(a => new Set(a).size === a.length);
export const templateFields = {
  name: title, source: z.enum(["home", "restaurant", "convenience", "other"]), mode: z.enum(["direct", "batch", "prepared"]),
  ingredients: z.array(z.object({ product_id: uuid, unit: z.string().trim().min(1).max(20), quantity: positive.nullable() }).strict()).max(50).refine(a => new Set(a.map(i => i.product_id)).size === a.length).nullable(),
  yield_servings: positive.nullable(), preparation_minutes: minutes.nullable(),
  cost: z.object({ amount: yen, currency: z.literal("JPY"), scope: z.string().trim().min(1).max(100), servings: positive, basis: z.string().trim().min(1).max(500) }).strict().nullable(),
  food_groups: groups.nullable(), equipment: equipment.nullable(),
};
export const templateSchema = z.object({ id: uuid, version, confirmed_at: instant, ...templateFields }).strict();
export const templateSnapshotSchema = z.object({ name: title, version, food_groups: groups.nullable(), confirmed_at: instant, ingredients: templateFields.ingredients, yield_servings: templateFields.yield_servings, mode: templateFields.mode }).strict();
export const mealPlanningFields = { template_id: uuid.nullable().optional(), template_snapshot: templateSnapshotSchema.nullable().optional(), servings: positive.optional(), preparation_id: uuid.nullable().optional(), demand_id: uuid.nullable().optional() };
const demand = z.object({ id: uuid, date: dateOnly, slot: z.enum(["breakfast", "lunch", "dinner", "snack"]), servings: positive, serving_context: z.enum(["unknown", "packed", "home", "out"]), source: z.string().trim().min(1).max(200) }).strict();
export const preferenceFields = {
  recent_days: z.number().int().min(1).max(365).nullable(), maximum_minutes: minutes.nullable(), maximum_cost: yen.nullable(),
  avoided_products: ids(10000), available_equipment: equipment.nullable(), required_equipment: equipment,
  required_groups: groups, forbidden_groups: groups,
  group_intentions: z.array(z.object({ group: z.enum(["fish", "meat", "soy", "vegetables"]), intent: z.enum(["increase", "decrease", "maintain", "protect"]) }).strict()).max(4).refine(a => new Set(a.map(i => i.group)).size === a.length),
  freshness_days: z.number().int().min(0).max(365).nullable(), period_budget: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), ceiling: yen }).strict().nullable(),
  demands: z.array(demand).max(100).refine(a => new Set(a.map(i => i.id)).size === a.length),
};
export const preferencesSchema = z.object({ version, confirmed_at: instant, ...preferenceFields }).strict();
const tradeoffFields = { name: title, baseline_id: uuid, alternate_id: uuid, minimum_saved_minutes: minutes, maximum_extra_cost: yen, priority: z.number().int().min(0).max(1000), enabled: z.boolean() };
export const tradeoffSchema = z.object({ id: uuid, version, confirmed_at: instant, ...tradeoffFields }).strict();
const replenishFields = { product_id: uuid, unit: z.string().trim().min(1).max(20), reorder_point: q, target_quantity: q };
export const replenishmentRuleSchema = z.object({ id: uuid, version, confirmed_at: instant, ...replenishFields }).strict().refine(r => r.target_quantity >= r.reorder_point);
export const preparationSchema = z.object({ id: uuid, version, template_id: uuid, template_version: version, title, meal_ids: ids(100), demand_ids: ids(100),
  consumption: z.array(z.object({ product_id: uuid, quantity: positive, unit: replenishFields.unit }).strict()).max(50).refine(a => new Set(a.map(i => i.product_id)).size === a.length),
  quantity: positive, preparation_minutes: minutes, prepare_on: dateOnly, storage_basis: z.string().trim().min(1).max(500), eat_through: dateOnly,
  status: z.enum(["pending", "fulfilled"]), cooking_id: uuid.nullable(), output_id: uuid.nullable(),
}).strict();
const strings = z.array(z.string().max(1000)).max(100);
const candidate = z.object({ template_id: uuid, template_version: version, status: z.enum(["recommended", "confirm", "excluded"]), reasons: strings, unknowns: strings, closest_expiry: dateOnly.nullable(), recent_template_meals: z.number().int().min(0), recent_group_meals: z.number().int().min(0), history_unlinked: z.number().int().min(0), group_preference: z.number().int(),
  tradeoff: z.object({ rule_id: uuid, rule_version: version, baseline_minutes: minutes, alternate_minutes: minutes, baseline_cost: yen, alternate_cost: yen, saved_minutes: z.number().int(), extra_cost: z.number().int(), scope: z.string().max(100), servings: positive, baseline_basis: z.string().max(500), alternate_basis: z.string().max(500) }).strict().nullable(),
}).strict();
const replenishment = z.object({ product_id: uuid, unit: replenishFields.unit, Q: q.nullable(), D: q.nullable(), R: q.nullable(), S: q.nullable(), T: q.nullable(), quantity: q.nullable(), existing_id: uuid.nullable(), existing_quantity: q.nullable(), reasons: strings, demand_ids: ids(100000) }).strict();
export function planningCollections<M extends z.ZodType, P extends z.ZodType, E extends z.ZodType, S extends z.ZodType, C extends z.ZodType>(schemas: { meal: M; product: P; expense: E; shopping: S; cooking: C }) {
  // Runtime accepts a missing timezone only so pre-timezone snapshots hash as written; normalizeMealPlanning
  // discards them right after hash verification, so the typed contract keeps timezone required.
  const input = z.object({ timezone: timezone.optional() as unknown as typeof timezone, templates: z.array(templateSchema).max(1000), products: z.array(schemas.product).max(10000), meals: z.array(schemas.meal).max(100000), expenses: z.array(schemas.expense).max(100000), shopping: z.array(schemas.shopping).max(100000), cooking: z.array(schemas.cooking).max(100000), preferences: preferencesSchema.nullable(), tradeoffs: z.array(tradeoffSchema).max(1000), replenishment_rules: z.array(replenishmentRuleSchema).max(10000), preparations: z.array(preparationSchema).max(10000), work_schedule: workSchedule }).strict();
  return { meal_templates: z.array(templateSchema).max(1000).optional(), meal_preferences: preferencesSchema.nullable().optional(), meal_tradeoffs: z.array(tradeoffSchema).max(1000).optional(), replenishment_rules: z.array(replenishmentRuleSchema).max(10000).optional(), meal_preparations: z.array(preparationSchema).max(10000).optional(), meal_proposals: z.array(z.object({ id: uuid, version, rule_version: z.literal("meal-candidates-v1"), input_revision: version, generated_at: instant, expires_at: instant, date: dateOnly, start: dateOnly, end: dateOnly, inputs: input, candidates: z.array(candidate).max(1000), replenishment: z.array(replenishment).max(10000), status: z.enum(["pending", "adopted", "rejected"]), adopted_meal_ids: ids(100) }).strict()).max(100).optional() };
}
const cmd = <K extends string, P extends z.ZodType>(kind: K, payload: P) => z.object({ kind: z.literal(kind), operation_key: uuid, expected_version: version, payload }).strict();
const id = z.object({ id: uuid }).strict();
export const mealPlanningCommands = [
  cmd("meal.template.save", z.object({ id: uuid.optional(), ...templateFields }).strict()), cmd("meal.template.delete", id), cmd("meal.template.unlink", id),
  cmd("meal.preferences.save", z.object(preferenceFields).strict()),
  cmd("meal.tradeoff.save", z.object({ id: uuid.optional(), ...tradeoffFields }).strict().refine(r => r.baseline_id !== r.alternate_id)), cmd("meal.tradeoff.delete", id),
  cmd("meal.replenishment.save", z.object({ id: uuid.optional(), ...replenishFields }).strict().refine(r => r.target_quantity >= r.reorder_point)), cmd("meal.replenishment.delete", id),
  cmd("meal.proposal.create", z.object({ start: dateOnly, end: dateOnly }).strict()), cmd("meal.proposal.reject", id), cmd("meal.proposal.delete", id),
  cmd("meal.proposal.adopt", z.object({ id: uuid, template_id: uuid, demand_ids: ids(100), confirm_unknowns: z.boolean(), batch: z.object({ prepare_on: dateOnly, storage_basis: z.string().trim().min(1).max(500), eat_through: dateOnly }).strict().nullable() }).strict()),
  cmd("meal.replenishment.apply", z.object({ id: uuid, product_ids: ids(10000), replace_existing: ids(10000) }).strict()),
  cmd("meal.preparation.cancel", id),
  cmd("meal.preparation.confirm", z.object({ id: uuid, date: dateOnly, output: z.object({ name: title, unit: replenishFields.unit, expiry: dateOnly.nullable() }).strict() }).strict()),
] as const;
