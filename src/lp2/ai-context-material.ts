import type { AiContextGap, FoodPlanningMaterial } from "../contracts/lp2-ai-context";
import { Lp2FoodService } from "./food";
import { Lp2InventoryService } from "./inventory";
import { canonical, fail } from "./kernel";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

/** The rule set a manifest was built with; a change of what is read or withheld is a new version. */
export const foodPlanningRuleVersion = "food_planning/v1";
/** A read-only store over the caller's transaction, so every Query of one material reads the same snapshot. */
function snapshot(tx: SqlConnection): Lp2Store { return { initialize: async () => {}, close: async () => {}, transact: async () => fail("read_only", "読み取り専用です。"), read: async (_owner, work) => work(tx), query: async (_owner, sql, values) => tx.query(sql, values) }; }
const refKey = (r: RecordRef) => `${r.type}/${r.id}/${r.revision}`;

/**
 * #103 food_planning: the shopping Query of the plan period and, when asked, the nutrition Query of an earlier period,
 * with the RecordRef of every record a value came from. Only these Query values reach a responder: notes, external meal
 * descriptions, purchase amounts and shop names are never read. Unknown values stay unknown and are listed as gaps.
 */
export async function foodPlanningMaterial(tx: SqlConnection, owner: string, shopping: { from: string; to: string }, nutrition: { from: string; to: string } | null, ownPlans: ReadonlySet<string> = new Set()): Promise<FoodPlanningMaterial> {
  const read = snapshot(tx), food = new Lp2FoodService(read), inventory = new Lp2InventoryService(read);
  const summary = await food.shopping(owner, shopping);
  const refs = new Map<string, RecordRef>(), gaps: AiContextGap[] = [];
  const add = (r: RecordRef) => refs.set(refKey(r), { type: r.type, id: r.id, revision: r.revision });
  // Every active plan of the period, and every active cooking or intake that carried one out: shopping leaves carried-out
  // plans out, so a plan carried out after the manifest was made shows up as a new ref. The summary returns no revisions.
  // ownPlans are plans this Context's own applied proposals created; leaving them out lets one proposal follow another.
  const own = [...ownPlans];
  const plans = (await tx.query<{ id: string; revision: number }>(`SELECT e.id,r.revision FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
    WHERE e.owner_id=$1 AND e.kind='plan' AND r.status='active' AND v.occurred_on BETWEEN $2::date AND $3::date AND NOT (e.id=ANY($4::uuid[]))
    UNION SELECT f.id,fr.revision FROM lp2.food_entries f JOIN lp2.records fr USING(owner_id,id) JOIN lp2.food_versions fv ON fv.owner_id=f.owner_id AND fv.entry_id=f.id AND fv.revision=fr.revision
    JOIN lp2.food_entries e ON e.owner_id=fv.owner_id AND e.id=fv.plan_id JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.id JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
    WHERE f.owner_id=$1 AND fr.status='active' AND r.status='active' AND v.occurred_on BETWEEN $2::date AND $3::date AND NOT (e.id=ANY($4::uuid[])) ORDER BY 1`, [owner, shopping.from, shopping.to, own])).rows;
  for (const p of plans) add({ type: "food_entry", id: p.id, revision: Number(p.revision) });
  const lines = [];
  for (const line of summary.lines) {
    if (line.plans.length && line.plans.every(p => ownPlans.has(p.id))) continue;
    // shortage comes from the current stock, so each Product and its inventory state are evidence at their current revision.
    const own = (await inventory.getInventory(owner, line.product_id)).refs.map(r => ({ type: r.type, id: r.id, revision: r.revision }));
    for (const r of own) add(r);
    const current = { status: line.current.status, quantity: line.current.quantity, level: line.current.level === null ? null : String(line.current.level) };
    if (line.shortage === null) gaps.push({ kind: "shortage_unknown", subject_id: line.product_id, reason: line.planned_unknown_count > 0 ? "planned_unknown" : line.current.status, count: line.planned_unknown_count || null });
    lines.push({ product_id: line.product_id, name: line.name, unit: line.unit, planned_known: line.planned_known, planned_unknown_count: line.planned_unknown_count, current, shortage: line.shortage,
      plans: line.plans.map(p => ({ id: p.id, title: p.title, occurred_on: p.occurred_on })), refs: own });
  }
  let nutritionPart: FoodPlanningMaterial["nutrition"] = null;
  if (nutrition) {
    const n = await food.nutritionSummary(owner, nutrition);
    const eaten = (await tx.query<{ id: string; revision: number }>(`SELECT e.id,r.revision FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
      WHERE e.owner_id=$1 AND e.kind IN ('intake','cooking') AND r.status='active' AND v.occurred_on BETWEEN $2::date AND $3::date ORDER BY e.id`, [owner, nutrition.from, nutrition.to])).rows;
    for (const e of eaten) add({ type: "food_entry", id: e.id, revision: Number(e.revision) });
    for (const key of ["protein_g", "energy_kcal"] as const) if (n.nutrients[key].unknown_count > 0) gaps.push({ kind: "nutrient_unknown", subject_id: null, reason: key, count: n.nutrients[key].unknown_count });
    nutritionPart = { from: nutrition.from, to: nutrition.to, recorded_intakes: n.recorded_intakes, protein_g: n.nutrients.protein_g, energy_kcal: n.nutrients.energy_kcal };
  }
  // No Query returns food coverage: whether unrecorded meals exist is always unknown.
  gaps.push({ kind: "coverage_unknown", subject_id: null, reason: "food", count: null });
  return { purpose: "food_planning", shopping: { from: summary.from, to: summary.to, lines, plan_count: summary.plan_count }, nutrition: nutritionPart,
    refs: [...refs.values()].sort((a, b) => a.id.localeCompare(b.id) || a.type.localeCompare(b.type)), gaps };
}
/** Step 5 of the design: the same Queries read again must give the same values and the same RecordRefs. */
export const sameMaterial = (a: FoodPlanningMaterial, b: FoodPlanningMaterial) => canonical(a) === canonical(b);
