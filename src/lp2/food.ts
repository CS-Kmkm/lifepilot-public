import { createHash } from "node:crypto";
import { z } from "zod";
import type { FoodActivity, FoodEntry, FoodEntryHistory, FoodKind, FoodLink, FoodNutritionSummary, FoodPage, FoodPreview, FoodResult, FoodShoppingProposal, FoodStockImpact } from "../contracts/lp2-food";
import { foodKinds } from "../contracts/lp2-food";
import { DomainError } from "../contracts/domain";
import { Lp2ActivityService } from "./activity";
import { assertRevisable } from "./fields";
import { foodCancelInput, foodContentInput, foodCorrectInput, foodNutritionInput, foodPreviewInput, foodRecordInput, type FoodActivityChoice } from "./food-schema";
import { project, type ProjectionMovement } from "./inventory-projection";
import { anchorRows, bumpStates, checkedAnchor, confirmDomains, insertMovement, observationRefOf, productRefOf, projectionFacts, stateRefOf, stateRows, stockTarget, type AnchorRow, type StateRow } from "./inventory-store";
import { assertRevisions, canonical, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { decimalToScaled, quantityToScaled, scaledToDecimal } from "./quantities";
import { checkLocalDate } from "./time";
import { maximumLinkedSchedules, type Domain, type Lp2Store, type RecordRef, type SqlConnection } from "./types";

type Content = z.infer<typeof foodContentInput>;
type ActivityRead = Awaited<ReturnType<Lp2ActivityService["getInTransaction"]>>;
type Part = { entry_id: string; entry_revision: number; ordinal: number; role: "ingredient" | "output" | "stock_intake" | "external"; product_id: string | null; quantity: string | null; unit: string | null; description: string; position_kind: "before_first" | "after_observation" | "unresolved" | null; anchor_observation_id: string | null; cooking_id: string | null; movement_id: string | null; coverage_revision: number | null; introduction_revision: number | null };
type EntryRow = { id: string; kind: FoodKind; schedule_id: string | null; schedule_revision: number | null; status: "active" | "cancelled"; revision: number; title: string; note: string; occurred_on: string | null; recipe_id: string | null; recipe_revision: number | null; recipe_title: string | null; plan_id: string | null; activity_id: string | null };
type PlannedPart = { role: Part["role"]; product_id: string | null; quantity: number | null; unit: string | null; description: string; position_kind: Part["position_kind"]; anchor_observation_id: string | null; cooking_id: string | null };
const uniqueRefs = (refs: RecordRef[]) => [...new Map(refs.map(r => [r.id, r])).values()].sort((a, b) => a.id.localeCompare(b.id));
const ref = (row: { id: string; revision: number }): RecordRef => ({ type: "food_entry", id: row.id, revision: row.revision });
const link = (row: EntryRow): FoodLink => ({ id: row.id, kind: row.kind, title: row.title, occurred_on: row.occurred_on, status: row.status });
const entrySql = `SELECT e.id,e.kind,e.schedule_id,sr.revision AS schedule_revision,r.status,r.revision,v.title,v.note,v.occurred_on::text,v.recipe_id,v.recipe_revision,v.recipe_title,v.plan_id,v.activity_id FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision LEFT JOIN lp2.records sr ON sr.owner_id=e.owner_id AND sr.id=e.schedule_id`;
/** Active entries whose current version carries this relation; the source of plan fulfilment and allocation links. */
const currentPartsOf = (column: "cooking_id") => `${entrySql} WHERE e.owner_id=$1 AND r.status='active' AND e.id<>$2 AND EXISTS(SELECT 1 FROM lp2.food_parts p WHERE p.owner_id=e.owner_id AND p.entry_id=e.id AND p.entry_revision=r.revision AND p.${column}=$2) ORDER BY v.occurred_on NULLS LAST,e.id`;
const partsSql = `SELECT p.*,p.quantity::text AS quantity,m.coverage_revision,m.introduction_revision FROM lp2.food_parts p LEFT JOIN lp2.stock_movements m ON m.owner_id=p.owner_id AND m.id=p.movement_id WHERE p.owner_id=$1 AND p.entry_id=$2 AND p.entry_revision=$3 ORDER BY p.ordinal`;
async function rowOf(tx: SqlConnection, owner: string, id: string) { const row = (await tx.query<EntryRow>(`${entrySql} WHERE e.owner_id=$1 AND e.id=$2`, [owner, id])).rows[0]; if (!row) fail("not_found", "食事の記録が見つかりません。", 404); return row; }
async function partsOf(tx: SqlConnection, owner: string, row: EntryRow) { return (await tx.query<Part>(partsSql, [owner, row.id, row.status === "cancelled" ? row.revision - 1 : row.revision])).rows; }
const partKey = (p: { role: string; product_id: string | null; cooking_id: string | null }) => `${p.role}/${p.product_id}/${p.role === "stock_intake" ? p.cooking_id ?? "" : ""}`;
/**
 * The owned movement each planned part supersedes, shared by preview and writer. Parts are matched by role, Product and
 * (for eaten stock) cooking, never by list position, so removing or reordering a line keeps every other line's lineage
 * and covered cohort. Several lines of one Product are paired in order only while no observation could cover them;
 * otherwise the pairing would decide which covered event moves, so the correction is refused.
 */
function predecessors(oldParts: Part[], planned: PlannedPart[], states: Map<string, StateRow>): (Part | null)[] {
  const result: (Part | null)[] = planned.map(() => null), groups = new Map<string, { old: Part[]; next: number[] }>();
  for (const p of oldParts) if (p.movement_id && p.product_id) { const g = groups.get(partKey(p)) ?? { old: [], next: [] }; g.old.push(p); groups.set(partKey(p), g); }
  planned.forEach((p, index) => { if (p.product_id) groups.get(partKey(p))?.next.push(index); });
  for (const g of groups.values()) {
    if (!g.next.length) continue;
    if ((g.old.length > 1 || g.next.length > 1) && Number(states.get(g.old[0].product_id!)?.observation_rows ?? 0) > 0) fail("food_conflict", "同じ品目の行が複数あり、残量確認に含まれた出来事との対応を決められません。行を1つにまとめるか、記録を取り消して記録し直してください。");
    g.old.sort((a, b) => a.ordinal - b.ordinal).slice(0, g.next.length).forEach((p, i) => { result[g.next[i]] = p; });
  }
  return result;
}
const pos = (p: Part) => p.position_kind === "after_observation" ? { kind: "after_observation" as const, observation_id: p.anchor_observation_id! } : { kind: p.position_kind ?? "unresolved" } as { kind: "before_first" | "unresolved" };
const stockInput = (p: Part) => ({ product_id: p.product_id!, quantity: p.quantity === null ? null : Number(p.quantity), position: pos(p) });
// A cancelled entry's content is its final active version, for nutrition exactly as for parts.
const contentRevision = (row: EntryRow) => row.status === "cancelled" ? row.revision - 1 : row.revision;
async function nutritionOf(tx: SqlConnection, owner: string, row: EntryRow) { const values = (await tx.query<Record<string, unknown>>("SELECT basis_quantity::float8,basis_unit,source,certainty,energy_kcal::float8,protein_g::float8,fat_g::float8,carbohydrate_g::float8 FROM lp2.food_nutrition WHERE owner_id=$1 AND entry_id=$2 AND entry_revision=$3", [owner, row.id, contentRevision(row)])).rows[0]; return values ? parse(foodNutritionInput, values) : null; }
async function contentOf(tx: SqlConnection, owner: string, row: EntryRow): Promise<Content> {
  const parts = await partsOf(tx, owner, row);
  return { kind: row.kind, title: row.title, occurred_on: row.occurred_on, note: row.note, recipe_id: row.recipe_id, recipe_revision: row.recipe_revision, plan_id: row.plan_id, nutrition: await nutritionOf(tx, owner, row),
    ingredients: parts.filter(p => p.role === "ingredient").map(stockInput), outputs: parts.filter(p => p.role === "output").map(stockInput), items: parts.filter(p => ["external", "stock_intake"].includes(p.role)).map(p => p.role === "external" ? { kind: "external" as const, description: p.description, quantity: p.quantity === null ? null : Number(p.quantity), unit: p.unit } : { kind: "stock" as const, ...stockInput(p), cooking_id: p.cooking_id }) };
}
function validateContent(c: Content) {
  if (c.kind === "plan" && c.occurred_on === null) fail("food_conflict", "献立の予定日を指定してください。", 422);
  if (!["cooking", "intake"].includes(c.kind) && c.items.some(i => i.kind === "stock" && i.cooking_id)) fail("food_conflict", "予定・定番には実際の調理の割当を指定できません。", 422);
  if (c.kind === "intake" && (c.ingredients.length || c.outputs.length)) fail("food_conflict", "摂取には材料の使用や出来上がり入庫を指定できません。", 422);
  if (c.kind === "cooking" && !c.outputs.length) fail("food_conflict", "調理の出来上がり品目を指定してください。", 422);
  if (c.kind === "intake" && !c.items.length) fail("food_conflict", "食べた内容を指定してください。", 422);
  if (c.outputs.length !== new Set(c.outputs.map(p => p.product_id)).size) fail("food_conflict", "出来上がりは品目ごとにまとめて指定してください。", 422);
  if ([...c.ingredients, ...c.outputs, ...c.items.filter(i => i.kind === "stock")].length > 100) fail("food_conflict", "一度の品目指定は100件までです。", 422);
  if (c.plan_id && !["cooking", "intake"].includes(c.kind)) fail("food_conflict", "献立の実施として記録できるのは調理と摂取だけです。", 422);
}
async function plannedParts(tx: SqlConnection, owner: string, c: Content, sameCookingId: string | null) {
  const stock = [...c.ingredients, ...c.outputs, ...c.items.filter(i => i.kind === "stock")];
  const states = await stateRows(tx, owner, stock.map(p => p.product_id));
  const anchors = await anchorRows(tx, owner, stock.flatMap(p => p.position.kind === "after_observation" ? [p.position.observation_id] : []));
  const parts: PlannedPart[] = [];
  const add = (p: Content["ingredients"][number], role: Part["role"], cooking: string | null = null) => {
    const s = stockTarget(states, p.product_id); checkedAnchor(anchors, p.position, p.product_id);
    if (role === "output" && s.product_kind !== "prepared") fail("food_conflict", "出来上がりには調理済み品目を選んでください。", 422);
    parts.push({ role, product_id: p.product_id, quantity: p.quantity, unit: s.unit, description: s.name, position_kind: p.position.kind, anchor_observation_id: p.position.kind === "after_observation" ? p.position.observation_id : null, cooking_id: cooking });
  };
  c.ingredients.forEach(p => add(p, "ingredient")); c.outputs.forEach(p => add(p, "output"));
  for (const p of c.items) if (p.kind === "external") parts.push({ role: "external", product_id: null, quantity: p.quantity, unit: p.unit, description: p.description, position_kind: null, anchor_observation_id: null, cooking_id: null });
  else add(p, "stock_intake", p.cooking_id ?? (c.kind === "cooking" ? sameCookingId : null));
  return { parts, states, anchors };
}
async function dependents(tx: SqlConnection, owner: string, row: EntryRow, parts: Part[]) {
  if (row.kind !== "cooking") return [];
  const outputs = parts.filter(p => p.role === "output");
  const ids = new Set<string>();
  for (const p of outputs) {
    const rows = (await tx.query<{ id: string }>(`SELECT m.id FROM lp2.stock_movements m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=$1 AND m.product_id=$2 AND m.movement_kind<>'receive' AND r.status='active' AND m.introduction_revision>=$3 AND NOT EXISTS(SELECT 1 FROM lp2.food_parts q WHERE q.owner_id=m.owner_id AND q.movement_id=m.id AND q.entry_id=$4)`, [owner, p.product_id, p.introduction_revision ?? 0, row.id])).rows;
    rows.forEach(r => ids.add(r.id));
  }
  return [...ids].sort();
}
/** linked: the Activity the entry's current version references; target: the recorded Activity an existing choice names. */
type Preparation = { refs: RecordRef[]; parts: PlannedPart[]; states: Map<string, StateRow>; recipe: RecipeSnapshot | null; old: EntryRow | null; oldParts: Part[]; dependentIds: string[]; reconciliation: boolean; impacts: FoodStockImpact[]; acknowledgement: string | null; blocking: FoodPreview["blocking"]; linked: ActivityRead | null; target: ActivityRead | null };
const movementKindOf = (role: Part["role"]) => role === "output" ? "receive" as const : "use" as const;
/**
 * The exact stock consequence of replacing (or, without content, cancelling) the entry's owned movements: the
 * same supersession the writer performs, projected before and after for every affected Product. Replacements keep
 * the covered event's cohort, so a covered movement can never be moved after the observation that covered it.
 */
async function stockImpacts(tx: SqlConnection, owner: string, oldParts: Part[], planned: PlannedPart[], anchors: Map<string, AnchorRow>, states: Map<string, StateRow>): Promise<FoodStockImpact[]> {
  const products = [...new Set([...oldParts.flatMap(p => p.movement_id && p.product_id ? [p.product_id] : []), ...planned.flatMap(p => p.product_id ? [p.product_id] : [])])].sort();
  if (!products.length) return [];
  const facts = await projectionFacts(tx, owner, products), owned = new Set(oldParts.flatMap(p => p.movement_id ? [p.movement_id] : []));
  const added = new Map<string, ProjectionMovement[]>(), mapped = predecessors(oldParts, planned, states);
  for (const [index, part] of planned.entries()) {
    if (!part.product_id) continue;
    const previous = mapped[index];
    const anchor = part.anchor_observation_id ? anchors.get(part.anchor_observation_id) ?? null : null;
    if (previous && anchor && Number(anchor.introduction_revision) >= Number(previous.coverage_revision)) fail("food_conflict", "この出来事は既に残量確認に含まれています。確認より後の出来事への変更はできません。");
    const state = states.get(part.product_id)!;
    added.set(part.product_id, [...added.get(part.product_id) ?? [], { kind: movementKindOf(part.role), quantity: part.quantity === null ? null : quantityToScaled(part.quantity)!, position_kind: part.position_kind!, anchor_sequence: anchor ? Number(anchor.sequence) : null, coverage_revision: previous ? Number(previous.coverage_revision) : Number(state.state_revision) + 1 }]);
  }
  return products.map(productId => {
    const f = facts.get(productId)!, state = states.get(productId)!;
    const before = project(f.observations, f.movements), after = project(f.observations, [...f.movements.filter(m => !owned.has(m.id)), ...added.get(productId) ?? []]);
    return { product_id: productId, name: state.name, unit: state.unit, before, after, changes: { base: canonical(before.base) !== canonical(after.base), current: canonical(before.current) !== canonical(after.current), unresolved_count: after.unresolved_count - before.unresolved_count, post_base_count: after.post_base.count - before.post_base.count } };
  });
}
/** choice: the requested Activity for the time of a cooking or intake; omitted keeps the current link (none for a new entry). */
async function prepare(tx: SqlConnection, owner: string, activities: Lp2ActivityService, content: Content | null, entryId?: string, withImpacts = true, choice?: FoodActivityChoice): Promise<Preparation> {
  if (content) validateContent(content);
  if (content && choice && choice.action !== "none" && !["cooking", "intake"].includes(content.kind)) fail("food_conflict", "時間（活動）を記録できるのは調理と摂取だけです。", 422);
  const old = entryId ? await rowOf(tx, owner, entryId) : null;
  if (old && old.status !== "active") fail("food_conflict", "取消済みの記録は変更できません。");
  if (old && content && old.kind !== content.kind) fail("food_conflict", "記録の種類は変更できません。");
  // The Activity the entry holds its time in, as it stands now, and a recorded one to attach: both are decided against.
  const linked = old?.activity_id ? await activities.getInTransaction(tx, owner, old.activity_id) : null;
  const target = choice?.action === "existing" ? await activities.getInTransaction(tx, owner, choice.activity.id) : null;
  if (target && (target.activity.status !== "active" || target.activity.activity_kind !== "generic")) fail("food_conflict", "時間を記録済みの有効な汎用の活動を選んでください。");
  const oldParts = old ? await partsOf(tx, owner, old) : [];
  const planned = content ? await plannedParts(tx, owner, content, old?.kind === "cooking" ? old.id : null) : { parts: [], states: new Map<string, StateRow>(), anchors: new Map() };
  const oldStates = await stateRows(tx, owner, oldParts.flatMap(p => p.product_id ? [p.product_id] : []));
  const states = new Map([...oldStates, ...planned.states]);
  const refs: RecordRef[] = [...states.values()].flatMap(s => [productRefOf(s), stateRefOf(s)]);
  for (const a of planned.anchors.values()) refs.push(observationRefOf(a));
  const oldAnchors = await anchorRows(tx, owner, oldParts.flatMap(p => p.anchor_observation_id ? [p.anchor_observation_id] : []));
  oldAnchors.forEach(a => refs.push(observationRefOf(a)));
  if (old) { refs.push(ref(old)); if (old.schedule_id) refs.push({ type: "schedule", id: old.schedule_id, revision: old.schedule_revision! }); }
  refs.push(...linked?.refs ?? [], ...target?.refs ?? []);
  const keepRecipe = content?.recipe_id === old?.recipe_id && (content?.recipe_revision === null || content?.recipe_revision === old?.recipe_revision);
  // Carrying out a plan keeps the recipe version the plan adopted; the plan ref, not the recipe's latest revision, is the basis.
  const planRow = content?.plan_id && content.recipe_id && !keepRecipe ? await rowOf(tx, owner, content.plan_id) : null;
  const fromPlan = planRow && planRow.recipe_id === content!.recipe_id && planRow.recipe_revision === content!.recipe_revision ? { id: planRow.recipe_id!, revision: planRow.recipe_revision!, title: planRow.recipe_title! } : null;
  const recipeRow = content?.recipe_id && !keepRecipe && !fromPlan ? await rowOf(tx, owner, content.recipe_id) : null;
  if (recipeRow && content?.recipe_revision !== null && content?.recipe_revision !== recipeRow.revision) fail("revision_conflict", "採用したレシピが更新されています。内容を読み直して選び直してください。");
  if (recipeRow) { if (!["recipe", "preset"].includes(recipeRow.kind) || recipeRow.status !== "active") fail("food_conflict", "採用できるレシピ・定番が見つかりません。"); refs.push(ref(recipeRow)); }
  if (fromPlan) refs.push(ref(planRow!));
  const recipe: RecipeSnapshot | null = fromPlan ?? (recipeRow ? { id: recipeRow.id, revision: recipeRow.revision, title: recipeRow.title } : null);
  const cookingIds = new Set(planned.parts.flatMap(p => p.cooking_id && p.cooking_id !== old?.id ? [p.cooking_id] : []));
  for (const id of cookingIds) {
    const cooking = await rowOf(tx, owner, id);
    if (cooking.kind !== "cooking" || cooking.status !== "active") fail("food_conflict", "取消済み・別種類の記録を調理元にはできません。");
    refs.push(ref(cooking));
    const outputs = (await partsOf(tx, owner, cooking)).filter(p => p.role === "output");
    for (const p of planned.parts.filter(p => p.cooking_id === id)) if (!outputs.some(o => o.product_id === p.product_id)) fail("food_conflict", "調理元にない出来上がり品目は割り当てできません。");
  }
  if (content?.plan_id && content.plan_id !== old?.plan_id) {
    const plan = await rowOf(tx, owner, content.plan_id);
    if (plan.kind !== "plan" || plan.status !== "active" || plan.id === old?.id) fail("food_conflict", "実施する献立が見つからないか、取消済みです。");
    refs.push(ref(plan));
  }
  const dependentIds = old ? await dependents(tx, owner, old, oldParts) : [];
  const actual = !!content && ["cooking", "intake"].includes(content.kind);
  const hasStock = oldParts.some(p => p.movement_id) || actual && planned.parts.some(p => p.product_id);
  const reconciliation = !!old && hasStock && [...states.values()].some(s => s.observation_rows > 0);
  // Intakes that ate from this cooking must change first: an allocation never outlives its cooking or exceeds its output.
  let blocking: Preparation["blocking"] = null;
  if (old?.kind === "cooking") {
    const allocated = (await tx.query<EntryRow>(currentPartsOf("cooking_id"), [owner, old.id])).rows;
    const keptOutputs = content ? planned.parts.filter(p => p.role === "output") : [];
    const orphaned = allocated.length && (!content || (await Promise.all(allocated.map(async row => (await partsOf(tx, owner, row)).some(p => p.cooking_id === old.id && !keptOutputs.some(o => o.product_id === p.product_id))))).some(Boolean));
    if (orphaned) blocking = { message: content ? "この調理から食べた記録が、外す出来上がり品目を使っています。先にその摂取を訂正・取消してください。" : "この調理から食べた記録があります。先にその摂取を訂正・取消してください。", records: allocated.map(link) };
  }
  const impacts = withImpacts && old && hasStock ? await stockImpacts(tx, owner, oldParts, actual ? planned.parts : [], planned.anchors, states) : [];
  const unique = uniqueRefs(refs);
  const acknowledgement = (reconciliation || dependentIds.length > 0) && !blocking ? createHash("sha256").update(canonical({ action: content ? "food.correct" : "food.cancel", entry_id: old!.id, refs: unique, dependent_ids: dependentIds, impacts })).digest("hex").slice(0, 32) : null;
  return { refs: unique, parts: planned.parts, states, recipe, old, oldParts, dependentIds, reconciliation, impacts, acknowledgement, blocking, linked, target };
}
/**
 * #231 B07: a record that states which active records carried out its plan when the person chose it is refused when
 * that set changed (another record carried the plan out since, or one was cancelled). Checked by preview and Command
 * alike, so a stale quick start from a plan is never saved silently and never uses the plan's materials twice.
 */
async function checkPlanFulfilment(tx: SqlConnection, owner: string, planId: string | null, shown: string[] | undefined, self?: string) {
  if (shown === undefined) return;
  if (!planId) fail("food_conflict", "実施を確かめる献立が指定されていません。", 422);
  const current = (await tx.query<{ id: string }>(`SELECT e.id FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
    WHERE e.owner_id=$1 AND r.status='active' AND v.plan_id=$2 AND ($3::uuid IS NULL OR e.id<>$3::uuid)`, [owner, planId, self ?? null])).rows.map(row => row.id);
  if (current.length !== shown.length || current.some(id => !shown.includes(id))) fail("revision_conflict", current.length ? "この献立は、表示した後にほかの記録で実施済みになっています。同じ材料を二重に使わないよう、最新の内容を読み込んでから選び直してください。" : "この献立の実施の記録が、表示した後に変わっています。最新の内容を読み込んでから選び直してください。");
}
/** The reviewed consequence is recomputed under the same refs: refusal first, then the exact acknowledged impact. */
function checkImpact(p: Preparation, acknowledged: string | null) {
  if (p.blocking) fail("food_conflict", p.blocking.message);
  if (p.acknowledgement !== null && p.acknowledgement !== acknowledged) fail("impact_changed", "在庫への影響が確認した内容と異なります。影響を確認し直してください。");
}
async function allocation(tx: SqlConnection, owner: string, row: EntryRow, parts: Part[]) {
  if (row.kind !== "cooking" || row.status !== "active") return null;
  const outputs = parts.filter(p => p.role === "output");
  // A single quantity cannot combine different Product units.
  if (outputs.length !== 1) return { produced: null, consumed: null, remaining: null };
  const output = outputs[0];
  const used = (await tx.query<{ quantity: string | null }>(`SELECT p.quantity::text FROM lp2.food_parts p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.entry_id WHERE p.owner_id=$1 AND p.cooking_id=$2 AND p.product_id=$3 AND p.entry_revision=r.revision AND r.status='active'`, [owner, row.id, output.product_id])).rows;
  const consumed = used.some(p => p.quantity === null) ? null : used.reduce((sum, p) => sum + decimalToScaled(p.quantity!), 0n);
  const produced = output.quantity === null ? null : decimalToScaled(output.quantity);
  return { produced: output.quantity, consumed: consumed === null ? null : scaledToDecimal(consumed), remaining: produced === null || consumed === null ? null : scaledToDecimal(produced - consumed) };
}
const partView = ({ role, product_id, description, quantity, unit, cooking_id, movement_id }: Part) => ({ role, product_id, description, quantity, unit, cooking_id, movement_id });
const activityView = ({ activity, refs }: ActivityRead): FoodActivity => ({ ref: refs[0], status: activity.status, title: activity.title, time: activity.time, domains: activity.domains });
async function detail(tx: SqlConnection, owner: string, activities: Lp2ActivityService, row: EntryRow): Promise<FoodEntry> {
  const content = await contentOf(tx, owner, row), parts = await partsOf(tx, owner, row);
  // The current decision basis; a since-retired Product leaves only the entry's own ref, never a failed read.
  const decision = row.status === "active" ? await prepare(tx, owner, activities, content, row.id, false).catch(error => { if (error instanceof DomainError) return null; throw error; }) : null;
  const linked = row.activity_id ? decision?.linked ?? await activities.getInTransaction(tx, owner, row.activity_id) : null;
  const plan =row.plan_id ? link(await rowOf(tx, owner, row.plan_id)) : null;
  const fulfilled = row.kind === "plan" ? (await tx.query<EntryRow>(`${entrySql} WHERE e.owner_id=$1 AND r.status='active' AND v.plan_id=$2 ORDER BY v.occurred_on NULLS LAST,e.id LIMIT 50`, [owner, row.id])).rows : [];
  const allocated = row.kind === "cooking" && row.status === "active" ? (await tx.query<EntryRow>(currentPartsOf("cooking_id"), [owner, row.id])).rows : [];
  return { ...content, parts: parts.map(partView), id: row.id, recipe_snapshot: row.recipe_id ? { id: row.recipe_id, revision: row.recipe_revision!, title: row.recipe_title! } : null,
    schedule_ref: row.schedule_id ? { type: "schedule", id: row.schedule_id, revision: row.schedule_revision! } : null, status: row.status, ref: ref(row), decision_refs: decision?.refs ?? [ref(row)], movement_ids: parts.flatMap(p => p.movement_id ? [p.movement_id] : []), allocation: await allocation(tx, owner, row, parts),
    plan, fulfilled_by: fulfilled.map(link), allocated_intakes: allocated.map(link), activity: linked ? activityView(linked) : null };
}
type RecipeSnapshot = { id: string; revision: number; title: string };
/** The adopted recipe snapshot: a newly resolved one, else the old version's only while the content still names that recipe. */
async function saveVersion(tx: SqlConnection, owner: string, id: string, revision: number, c: Content, recipe: RecipeSnapshot | null, activityId: string | null, old?: EntryRow | null) {
  const kept = !recipe && c.recipe_id !== null && old?.recipe_id === c.recipe_id ? { id: old.recipe_id, revision: old.recipe_revision!, title: old.recipe_title! } : null;
  const snapshot = recipe ?? kept;
  await tx.query("INSERT INTO lp2.food_versions(owner_id,entry_id,revision,title,note,occurred_on,recipe_id,recipe_revision,recipe_title,plan_id,activity_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [owner, id, revision, c.title, c.note, c.occurred_on, snapshot?.id ?? null, snapshot?.revision ?? null, snapshot?.title ?? null, c.plan_id, activityId]);
  if (c.nutrition) { const n = c.nutrition; await tx.query("INSERT INTO lp2.food_nutrition(owner_id,entry_id,entry_revision,basis_quantity,basis_unit,source,certainty,energy_kcal,protein_g,fat_g,carbohydrate_g) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [owner, id, revision, n.basis_quantity, n.basis_unit, n.source, n.certainty, n.energy_kcal, n.protein_g, n.fat_g, n.carbohydrate_g]); }
}
type PlanTime = { plan_id: string | null; activity_id: string | null };
/**
 * #159: while a plan is active, a cooking or intake carrying it out links its Activity to the plan's Schedule. A pair
 * leaves only with the last active entry implying it, and stays as history on a cancelled Activity or plan. A changed
 * link set is a new revision of an Activity this Command did not create, as with activity.set_schedules.
 */
async function syncPlanLink(tx: SqlConnection, owner: string, entryId: string, before: PlanTime | null, after: PlanTime | null, created: string | null) {
  const pair = async (p: PlanTime | null) => {
    if (!p?.plan_id || !p.activity_id) return null;
    const plan = (await tx.query<{ schedule_id: string; status: string }>("SELECT e.schedule_id,r.status FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) WHERE e.owner_id=$1 AND e.id=$2", [owner, p.plan_id])).rows[0];
    return plan?.status === "active" ? { plan_id: p.plan_id, schedule_id: plan.schedule_id, activity_id: p.activity_id } : null;
  };
  const from = await pair(before), to = await pair(after), changed = new Set<string>();
  if (from && to && from.schedule_id === to.schedule_id && from.activity_id === to.activity_id) return;
  if (from) {
    const kept = (await tx.query(`SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
      WHERE e.owner_id=$1 AND e.id<>$2 AND r.status='active' AND v.plan_id=$3 AND v.activity_id=$4 UNION ALL SELECT 1 FROM lp2.records WHERE owner_id=$1 AND id=$4 AND status<>'active' LIMIT 1`, [owner, entryId, from.plan_id, from.activity_id])).rows.length > 0;
    if (!kept && (await tx.query("DELETE FROM lp2.schedule_activity_links WHERE owner_id=$1 AND activity_id=$2 AND schedule_id=$3 RETURNING 1", [owner, from.activity_id, from.schedule_id])).rows.length) changed.add(from.activity_id);
  }
  if (to) {
    // The same cap as activity.set_schedules and the restore check, so every export stays restorable.
    const { linked, count } = (await tx.query<{ linked: boolean; count: number }>("SELECT bool_or(schedule_id=$3) IS TRUE AS linked,count(*)::int AS count FROM lp2.schedule_activity_links WHERE owner_id=$1 AND activity_id=$2", [owner, to.activity_id, to.schedule_id])).rows[0];
    if (!linked && count >= maximumLinkedSchedules) fail("schedule_conflict", `この活動にはすでに${maximumLinkedSchedules}件の予定が関連付いているため、献立の予定に関連付けられません。新しい活動として記録するか、活動の予定を減らしてください。`);
    if ((await tx.query("INSERT INTO lp2.schedule_activity_links(owner_id,activity_id,schedule_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1", [owner, to.activity_id, to.schedule_id])).rows.length) changed.add(to.activity_id);
  }
  for (const id of changed) {
    if (id === created) continue;
    const { revision } = (await tx.query<{ revision: number }>("SELECT revision FROM lp2.records WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
    assertRevisable(revision);
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, id]);
  }
}
export class Lp2FoodService {
  private readonly activities: Lp2ActivityService;
  constructor(private readonly store: Lp2Store) { this.activities = new Lp2ActivityService(store); }
  preview(owner: string, input: unknown): Promise<FoodPreview> {
    const p = parse(foodPreviewInput, input);
    if (p.action === "correct" && !p.entry_id) fail("food_conflict", "訂正する記録を指定してください。", 422);
    return this.store.read(owner, async tx => { const plan = await prepare(tx, owner, this.activities, p.action === "cancel" ? null : p, "entry_id" in p ? p.entry_id : undefined, true, p.action === "cancel" ? undefined : p.activity);
      if (p.action !== "cancel") await checkPlanFulfilment(tx, owner, p.plan_id, p.plan_fulfilled_by, p.entry_id);
      if (new Set(p.basis_refs.map(r => r.id)).size !== p.basis_refs.length || p.basis_refs.some(b => !plan.refs.some(r => r.id === b.id && r.type === b.type && r.revision === b.revision))) fail("revision_conflict", "表示していた記録が更新されています。入力は残したまま最新の内容と比べてください。");
      return { refs: plan.refs, consequences: { movement_count: p.action === "cancel" ? plan.oldParts.filter(p => p.movement_id).length : p.kind === "cooking" || p.kind === "intake" ? plan.parts.filter(p => p.product_id).length : 0, dependent_ids: plan.dependentIds, requires_reconciliation: plan.reconciliation || plan.dependentIds.length > 0 },
        impacts: plan.impacts, acknowledgement: plan.acknowledgement, blocking: plan.blocking }; });
  }
  /** Exact decision refs in the caller's snapshot, for a source owner that records or cancels inside its own transaction. */
  async cancelRefsInTransaction(tx: SqlConnection, owner: string, id: string) { return (await prepare(tx, owner, this.activities, null, id)).refs; }
  async refsInTransaction(tx: SqlConnection, owner: string, input: unknown) { const c = parse(foodContentInput, input); return (await prepare(tx, owner, this.activities, c)).refs; }
  /** Caller owns the outer owner transaction and operation; no nested Command or commit. */
  recordInTransaction(tx: SqlConnection, owner: string, input: unknown) { const c = parse(foodRecordInput.omit({ operation_key: true }), input); return this.write(tx, owner, c); }
  record(owner: string, input: unknown) { const c = parse(foodRecordInput, input); return runCommand(this.store, owner, "food.record", c, tx => this.write(tx, owner, c)); }
  correct(owner: string, input: unknown) { const c = parse(foodCorrectInput, input); return runCommand(this.store, owner, "food.correct", c, tx => this.write(tx, owner, c, c.entry_id, c.impact_acknowledgement)); }
  /**
   * The Activity the new version references. create records a generic Activity with a confirmed food Domain in this
   * Command; existing adds a missing food Domain through the canonical correction, keeping its title, time and other
   * Domains. Omitted keeps the current link; nothing here edits an Activity's time or title.
   */
  private async linkActivity(tx: SqlConnection, owner: string, p: Preparation, choice: FoodActivityChoice | undefined): Promise<string | null> {
    if (!choice) return p.old?.activity_id ?? null;
    if (choice.action === "none") return null;
    if (choice.action === "create") return (await this.activities.createInTransaction(tx, owner, { ...choice.value, activity_kind: "generic", domains: [...new Set<Domain>([...choice.value.domains, "food"])] })).activity_id;
    const shared = p.target!.activity, time = shared.time.kind === "interval" ? { kind: "interval", start: shared.time.start, end: shared.time.end, timezone: shared.time.timezone } : shared.time;
    if (!shared.domains.includes("food")) await this.activities.correctInTransaction(tx, owner, { activity_id: shared.id, expected_revisions: p.target!.refs, title: shared.title, activity_kind: "generic", time, domains: [...shared.domains, "food"] });
    return shared.id;
  }
  private async write(tx: SqlConnection, owner: string, c: Content & { expected_revisions: RecordRef[]; activity?: FoodActivityChoice; plan_fulfilled_by?: string[] }, entryId?: string, acknowledged: string | null = null): Promise<FoodResult> {
    const p = await prepare(tx, owner, this.activities, c, entryId, true, c.activity); assertRevisions(p.refs, c.expected_revisions);
    await checkPlanFulfilment(tx, owner, c.plan_id, c.plan_fulfilled_by, entryId);
    checkImpact(p, acknowledged);
    const id = p.old?.id ?? await registerRecord(tx, owner, "food_entry"), revision = p.old ? p.old.revision + 1 : 1;
    if (p.old) { assertRevisable(p.old.revision); await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, id]); }
    let scheduleId = p.old?.schedule_id ?? null;
    if (c.kind === "plan") {
      if (!scheduleId) { scheduleId = await registerRecord(tx, owner, "schedule"); await tx.query("INSERT INTO lp2.schedules(owner_id,id,title,time_kind,local_date) VALUES($1,$2,$3,'date',$4)", [owner, scheduleId, c.title, c.occurred_on]); await confirmDomains(tx, owner, scheduleId, ["food"]); }
      else { assertRevisable(p.old!.schedule_revision!); await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, scheduleId]); await tx.query("UPDATE lp2.schedules SET title=$3,local_date=$4 WHERE owner_id=$1 AND id=$2", [owner, scheduleId, c.title, c.occurred_on]); }
    }
    if (!p.old) { await tx.query("INSERT INTO lp2.food_entries(owner_id,id,kind,schedule_id) VALUES($1,$2,$3,$4)", [owner, id, c.kind, scheduleId]); await confirmDomains(tx, owner, id, ["food"]); }
    const activityId = await this.linkActivity(tx, owner, p, c.activity);
    await saveVersion(tx, owner, id, revision, c, p.recipe, activityId, p.old);
    const actual = ["cooking", "intake"].includes(c.kind);
    await syncPlanLink(tx, owner, id, p.old?.status === "active" ? p.old : null, actual ? { plan_id: c.plan_id, activity_id: activityId } : null, c.activity?.action === "create" ? activityId : null);
    const changedStates = actual ? [...p.states.values()] : [];
    const bumped = await bumpStates(tx, owner, changedStates);
    for (const old of p.oldParts.filter(v => v.movement_id)) { await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, old.movement_id]); }
    const mapped = actual ? predecessors(p.oldParts, p.parts, p.states) : [];
    for (const [ordinal, part] of p.parts.entries()) {
      // A same-command cooked intake explicitly selects an output of this cooking.
      if (c.kind === "cooking" && part.role === "stock_intake" && !part.cooking_id) { if (!p.parts.some(o => o.role === "output" && o.product_id === part.product_id)) fail("food_conflict", "すぐ食べる品目は今回の出来上がりから選んでください。"); part.cooking_id = id; }
      let movement: string | null = null;
      if (actual && part.product_id) {
        const previous = mapped[ordinal];
        movement = await insertMovement(tx, owner, { product_id: part.product_id, kind: part.role === "output" ? "receive" : "use", quantity: part.quantity,
          position: part.position_kind === "after_observation" ? { kind: "after_observation", observation_id: part.anchor_observation_id! } : { kind: part.position_kind! as "before_first" | "unresolved" },
          introduction_revision: bumped.get(part.product_id)!, coverage_revision: previous?.coverage_revision ?? bumped.get(part.product_id)!, supersedes_id: previous?.movement_id, occurred_on: c.occurred_on, domains: ["food"] });
      }
      await tx.query("INSERT INTO lp2.food_parts(owner_id,entry_id,entry_revision,ordinal,role,product_id,quantity,unit,description,position_kind,anchor_observation_id,cooking_id,movement_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)", [owner, id, revision, ordinal, part.role, part.product_id, part.quantity, part.unit, part.description, part.position_kind, part.anchor_observation_id, part.cooking_id, movement]);
    }
    const refs = [ref({ id, revision }), ...(scheduleId ? [{ type: "schedule", id: scheduleId, revision: p.old ? p.old.schedule_revision! + 1 : 1 }] : [])];
    return { entry_id: id, activity_id: activityId, refs, inventory_refs: changedStates.map(s => ({ type: "inventory_state", id: s.state_id!, revision: bumped.get(s.product_id)! })) };
  }
  cancel(owner: string, input: unknown): Promise<FoodResult> {
    const c = parse(foodCancelInput, input);
    return runCommand(this.store, owner, "food.cancel", c, tx => this.cancelInTransaction(tx, owner, c));
  }
  /** Caller owns the outer owner transaction and operation; the same refs and impact checks as the public cancellation. */
  async cancelInTransaction(tx: SqlConnection, owner: string, raw: unknown): Promise<FoodResult> {
    const c = parse(foodCancelInput, { ...raw as object, operation_key: "internal" });
    const p = await prepare(tx, owner, this.activities, null, c.entry_id); assertRevisions(p.refs, c.expected_revisions);
    checkImpact(p, c.impact_acknowledgement);
    const row = p.old!; assertRevisable(row.revision);
    // By default the time stays recorded. Cancelling it never takes the time from another active food entry.
    if (c.activity_action === "cancel" && p.linked?.activity.status === "active") {
      const sharing = (await tx.query<{ id: string }>("SELECT e.id FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision WHERE e.owner_id=$1 AND r.status='active' AND v.activity_id=$2 AND e.id<>$3 LIMIT 1", [owner, row.activity_id, row.id])).rows;
      if (sharing.length) fail("food_conflict", "この活動はほかの食事の記録からも時間として参照されています。活動は残して取り消すか、先にほかの記録との関連を外してください。");
      await this.activities.cancelInTransaction(tx, owner, { activity_id: row.activity_id, expected_revisions: p.linked.refs });
    }
    const content = await contentOf(tx, owner, row);
    const bumped = await bumpStates(tx, owner, p.oldParts.some(p => p.movement_id) ? [...p.states.values()] : []);
    for (const old of p.oldParts.filter(p => p.movement_id)) await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, old.movement_id]);
    // Cancellation adds a content version; the previous immutable version retains all owned movements.
    await saveVersion(tx, owner, row.id, row.revision + 1, content, null, row.activity_id, row);
    await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, row.id]);
    if (row.schedule_id) { assertRevisable(row.schedule_revision!); await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, row.schedule_id]); }
    await syncPlanLink(tx, owner, row.id, row, null, null);
    return { entry_id: row.id, activity_id: row.activity_id, refs: [ref({ id: row.id, revision: row.revision + 1 })], inventory_refs: [...p.states.values()].filter(s => bumped.has(s.product_id)).map(s => ({ type: "inventory_state", id: s.state_id!, revision: bumped.get(s.product_id)! })) };
  }
  get(owner: string, id: string) { parse(uuid, id); return this.store.read(owner, async tx => detail(tx, owner, this.activities, await rowOf(tx, owner, id))); }
  /** Every immutable version with its own parts, newest first: what each correction and the cancellation kept. */
  history(owner: string, id: string): Promise<FoodEntryHistory> {
    parse(uuid, id);
    return this.store.read(owner, async tx => {
      await rowOf(tx, owner, id);
      const versions = (await tx.query<{ revision: number; title: string; occurred_on: string | null; note: string; recipe_id: string | null; recipe_revision: number | null; recipe_title: string | null; plan_id: string | null; activity_id: string | null; nutrition: boolean }>(
        "SELECT v.revision,v.title,v.occurred_on::text,v.note,v.recipe_id,v.recipe_revision,v.recipe_title,v.plan_id,v.activity_id,EXISTS(SELECT 1 FROM lp2.food_nutrition n WHERE n.owner_id=v.owner_id AND n.entry_id=v.entry_id AND n.entry_revision=v.revision) AS nutrition FROM lp2.food_versions v WHERE v.owner_id=$1 AND v.entry_id=$2 ORDER BY v.revision DESC", [owner, id])).rows;
      const parts = (await tx.query<Part>("SELECT p.*,p.quantity::text AS quantity FROM lp2.food_parts p WHERE p.owner_id=$1 AND p.entry_id=$2 ORDER BY p.entry_revision,p.ordinal", [owner, id])).rows;
      return { entry_id: id, versions: versions.map(v => ({ revision: Number(v.revision), title: v.title, occurred_on: v.occurred_on, note: v.note, recipe: v.recipe_id ? { id: v.recipe_id, revision: Number(v.recipe_revision), title: v.recipe_title! } : null, plan_id: v.plan_id, activity_id: v.activity_id, nutrition: v.nutrition, parts: parts.filter(p => Number(p.entry_revision) === Number(v.revision)).map(partView) })) };
    });
  }
  /**
   * Ingredients of active plans in the period that no active cooking or intake has carried out yet, against the one
   * canonical inventory projection. A shortage is stated only when the current stock and every planned quantity are exact.
   */
  shopping(owner: string, input: unknown): Promise<FoodShoppingProposal> {
    const q = parse(z.strictObject({ from: z.iso.date(), to: z.iso.date() }), input);
    checkLocalDate(q.from); checkLocalDate(q.to);
    if (q.from > q.to) fail("invalid_input", "期間の順序を確認してください。", 422);
    return this.store.read(owner, async tx => {
      const plans = (await tx.query<EntryRow>(`${entrySql} WHERE e.owner_id=$1 AND e.kind='plan' AND r.status='active' AND v.occurred_on BETWEEN $2::date AND $3::date
        AND NOT EXISTS(SELECT 1 FROM lp2.food_entries f JOIN lp2.records fr ON fr.owner_id=f.owner_id AND fr.id=f.id JOIN lp2.food_versions fv ON fv.owner_id=f.owner_id AND fv.entry_id=f.id AND fv.revision=fr.revision WHERE f.owner_id=e.owner_id AND fr.status='active' AND fv.plan_id=e.id)
        ORDER BY v.occurred_on,e.id`, [owner, q.from, q.to])).rows;
      // Fetch the current ingredients once for the entire matching set. Presentation page limits must not
      // truncate a shopping total, and loading each plan separately makes long periods needlessly expensive.
      const ingredients = plans.length ? (await tx.query<{ entry_id: string; product_id: string; quantity: string | null }>(
        `SELECT p.entry_id,p.product_id,p.quantity::text AS quantity FROM lp2.food_parts p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.entry_id
         WHERE p.owner_id=$1 AND p.entry_id=ANY($2::uuid[]) AND p.entry_revision=r.revision AND p.role='ingredient' AND p.product_id IS NOT NULL ORDER BY p.entry_id,p.ordinal`, [owner, plans.map(plan => plan.id)])).rows : [];
      const byPlan = new Map<string, typeof ingredients>();
      for (const part of ingredients) { const rows = byPlan.get(part.entry_id) ?? []; rows.push(part); byPlan.set(part.entry_id, rows); }
      const lines = new Map<string, { known: bigint; unknown: number; plans: Map<string, FoodLink> }>();
      let without = 0;
      for (const plan of plans) {
        const plannedIngredients = byPlan.get(plan.id) ?? [];
        if (!plannedIngredients.length) without++;
        for (const part of plannedIngredients) {
          const line = lines.get(part.product_id!) ?? { known: 0n, unknown: 0, plans: new Map() };
          if (part.quantity === null) line.unknown++; else line.known += decimalToScaled(part.quantity);
          line.plans.set(plan.id, link(plan)); lines.set(part.product_id!, line);
        }
      }
      const ids = [...lines.keys()].sort(), states = await stateRows(tx, owner, ids), facts = await projectionFacts(tx, owner, ids);
      return { from: q.from, to: q.to, plan_count: plans.length, unplanned_ingredient_plans: without, lines: ids.map(id => {
        const line = lines.get(id)!, state = states.get(id)!, f = facts.get(id)!, current = project(f.observations, f.movements).current;
        const shortage = current.status === "exact" && line.unknown === 0 ? scaledToDecimal(line.known > decimalToScaled(current.quantity!) ? line.known - decimalToScaled(current.quantity!) : 0n) : null;
        return { product_id: id, name: state.name, unit: state.unit, planned_known: scaledToDecimal(line.known), planned_unknown_count: line.unknown, current, shortage, plans: [...line.plans.values()] };
      }) };
    });
  }
  list(owner: string, input: unknown): Promise<FoodPage> {
    const q = parse(z.strictObject({ kind: z.enum(foodKinds).optional(), status: z.enum(["active", "cancelled", "all"]).default("all"), from: z.iso.date().optional(), to: z.iso.date().optional(), limit: z.coerce.number().int().min(1).max(100).default(30), cursor: z.string().max(2000).optional() }), input);
    const scope = createHash("sha256").update(canonical({ owner, kind: q.kind ?? null, status: q.status, from: q.from ?? null, to: q.to ?? null })).digest("hex");
    let cursor: string | null = null;
    if (q.cursor) { try { const parsed = JSON.parse(Buffer.from(q.cursor, "base64url").toString()); if (parsed.scope !== scope || !z.uuid().safeParse(parsed.id).success) throw new Error(); cursor = parsed.id; } catch { fail("invalid_input", "一覧の続きを読み直してください。", 422); } }
    return this.store.read(owner, async tx => {
      const values = [owner, q.kind ?? null, q.status, q.from ?? null, q.to ?? null];
      const where = "e.owner_id=$1 AND ($2::text IS NULL OR e.kind=$2) AND ($3='all' OR r.status=$3) AND ($4::date IS NULL OR v.occurred_on>=$4) AND ($5::date IS NULL OR v.occurred_on<=$5)";
      const total = Number((await tx.query<{ count: string }>(`SELECT count(*) FROM (${entrySql} WHERE ${where}) x`, values)).rows[0].count);
      const rows = (await tx.query<EntryRow>(`${entrySql} WHERE ${where} AND ($6::uuid IS NULL OR e.id>$6) ORDER BY e.id LIMIT $7`, [...values, cursor, q.limit + 1])).rows;
      const has_more = rows.length > q.limit, selected = rows.slice(0, q.limit), items = [];
      for (const row of selected) items.push(await detail(tx, owner, this.activities, row));
      return { items, total_count: total, has_more, next_cursor: has_more ? Buffer.from(JSON.stringify({ scope, id: selected.at(-1)!.id })).toString("base64url") : null };
    });
  }
  nutritionSummary(owner: string, input: unknown): Promise<FoodNutritionSummary & { intake_count: number }> {
    const q = parse(z.strictObject({ from: z.iso.date().optional(), to: z.iso.date().optional() }), input);
    return this.store.read(owner, async tx => {
      const rows = (await tx.query<EntryRow>(`${entrySql} WHERE e.owner_id=$1 AND e.kind IN ('intake','cooking') AND r.status='active' AND ($2::date IS NULL OR v.occurred_on>=$2) AND ($3::date IS NULL OR v.occurred_on<=$3)`, [owner, q.from ?? null, q.to ?? null])).rows;
      const keys = ["energy_kcal", "protein_g", "fat_g", "carbohydrate_g"] as const;
      const sums = Object.fromEntries(keys.map(k => [k, { value: 0n, known_count: 0, unknown_count: 0 }])) as Record<typeof keys[number], { value: bigint; known_count: number; unknown_count: number }>;
      let count = 0;
      for (const row of rows) {
        const parts = (await partsOf(tx, owner, row)).filter(p => ["stock_intake", "external"].includes(p.role));
        if (!parts.length) continue; count++;
        const n = await nutritionOf(tx, owner, row);
        const compatible = !!n && parts.every(p => p.quantity !== null && p.unit === n.basis_unit);
        const amount = compatible ? parts.reduce((s, p) => s + decimalToScaled(p.quantity!), 0n) : 0n;
        for (const k of keys) {
          if (!compatible || n![k] === null) { sums[k].unknown_count++; continue; }
          const numerator = quantityToScaled(n![k]!)! * amount, denominator = quantityToScaled(n!.basis_quantity)!;
          // Exact six-place aggregation; non-representable conversions stay unknown rather than rounding.
          if (numerator % denominator) { sums[k].unknown_count++; continue; }
          sums[k].value += numerator / denominator; sums[k].known_count++;
        }
      }
      return { recorded_intakes: count, intake_count: count, nutrients: Object.fromEntries(keys.map(k => [k, { known_sum: scaledToDecimal(sums[k].value), known_count: sums[k].known_count, unknown_count: sums[k].unknown_count }])) as FoodNutritionSummary["nutrients"] };
    });
  }
}
