import { DomainError, type AppState } from "../../contracts/domain";
import { emptyWorkSchedule } from "../../contracts/workdays";
import { spending } from "../../contracts/lifestyle";
import type { MealPlanningInput, MealCandidate, ReplenishmentCandidate, MealTemplate } from "../../contracts/meal-planning";
import { addDays, localDate } from "./time";
export const roundMeal = (n: number) => Math.round(n * 1000) / 1000;
export const productIsRetired = (product: object) => "usage_state" in product && product.usage_state === "retired";
export function mealPlanningInput(state: Pick<AppState,"lifestyle"|"work_schedule"|"timezone">): MealPlanningInput {
  const l = state.lifestyle;
  return structuredClone({ timezone: state.timezone, templates: l.meal_templates ?? [], products: l.products, meals: l.meals, expenses: l.expenses, shopping: l.shopping, cooking: l.cooking ?? [], preferences: l.meal_preferences ?? null, tradeoffs: l.meal_tradeoffs ?? [], replenishment_rules: l.replenishment_rules ?? [], preparations: l.meal_preparations ?? [], work_schedule: state.work_schedule ?? emptyWorkSchedule() });
}
export function templateConsumption(t: Pick<MealTemplate, "ingredients" | "yield_servings">, servings: number) {
  if (t.ingredients === null || t.yield_servings === null || t.ingredients.some(i => i.quantity === null)) return null;
  const values = t.ingredients.map(i => ({ product_id: i.product_id, unit: i.unit, quantity: roundMeal(i.quantity! * servings / t.yield_servings!) }));
  return values.some(i => i.quantity <= 0 || i.quantity > 1_000_000) ? null : values;
}
/** First item per key, matching Array.find on the same list. Built per call; nothing is cached across inputs. */
function firstBy<T>(list: T[], key: (item: T) => string) {
  const map = new Map<string, T>();
  for (const item of list) if (!map.has(key(item))) map.set(key(item), item);
  return map;
}
const groupBits = new Map([["fish", 1], ["meat", 2], ["soy", 4], ["vegetables", 8]]);
const groupMask = (groups: readonly string[] | null) => (groups ?? []).reduce((mask, g) => mask | (groupBits.get(g) ?? 0), 0);
/** Recent eaten-meal counts from one pass: linked template counts, unlinked count and meals per distinct food-group set. */
function recentHistory(input: MealPlanningInput, date: string) {
  const days = input.preferences?.recent_days, templates = new Map<string, number>(), masks = new Array<number>(16).fill(0);
  let unlinked = 0;
  if (days != null) {
    const from = addDays(date, 1 - days);
    for (const m of input.meals) if (m.status === "eaten" && m.date <= date && m.date >= from) {
      if (m.template_id) templates.set(m.template_id, (templates.get(m.template_id) ?? 0) + 1); else unlinked++;
      masks[groupMask(m.tags)]++;
    }
  }
  // A meal sharing any selected group counts once, however many matching tags it repeats.
  const groupMeals = (mask: number) => masks.reduce((sum, count, m) => m & mask ? sum + count : sum, 0);
  return { template: (id: string) => templates.get(id) ?? 0, unlinked, groupMeals };
}
export function mealCandidates(input: MealPlanningInput, date: string): MealCandidate[] {
  const pref = input.preferences, products = firstBy(input.products, p => p.id), templates = firstBy(input.templates, t => t.id), history = recentHistory(input, date);
  const avoided = new Set(pref?.avoided_products), confirmedOn = new Map<string, string>();
  const confirmationDate = (p: MealPlanningInput["products"][number]) => {
    // Never fall back to the host zone: a missing owner timezone is an invalid input, not UTC or Asia/Tokyo.
    if (typeof input.timezone !== "string") throw new DomainError("invalid_timezone", "献立候補の入力に本人のタイムゾーンがありません");
    let d = confirmedOn.get(p.id); if (d === undefined) { d = localDate(new Date(p.confirmed_at), input.timezone); confirmedOn.set(p.id, d); } return d;
  };
  const periodBudget = pref?.period_budget, paid = periodBudget ? spending({ ...input, stock_events: [], budgets: [] }, periodBudget.month).total : 0;
  const staleBefore = pref?.freshness_days == null ? null : addDays(date, -pref.freshness_days);
  const candidates = input.templates.map(t => {
    const mask = groupMask(t.food_groups);
    const c: MealCandidate = { template_id: t.id, template_version: t.version, status: "recommended", reasons: [], unknowns: [], closest_expiry: null, recent_template_meals: history.template(t.id), recent_group_meals: history.groupMeals(mask), history_unlinked: history.unlinked, group_preference: 0, tradeoff: null };
    const exclude = (s: string) => { c.status = "excluded"; c.reasons.push(s); };
    const unknown = (s: string) => c.unknowns.push(s);
    if (t.food_groups === null) unknown("食品群は未確認");
    if (t.ingredients === null) unknown("材料は未確認");
    if (t.yield_servings === null) unknown("出来上がり食数は未確認");
    if (t.preparation_minutes === null) unknown("準備込み時間は未確認");
    if (t.cost === null) unknown("原価・費用の根拠は未確認。価格を推定しません");
    if (t.equipment === null) unknown("必要設備は未確認");
    if (pref?.maximum_minutes != null && t.preparation_minutes !== null && t.preparation_minutes > pref.maximum_minutes) exclude(`時間上限${pref.maximum_minutes}分を超過`);
    if (pref?.maximum_cost != null && t.cost && t.cost.amount > pref.maximum_cost) exclude(`費用上限${pref.maximum_cost}円を超過`);
    if (pref?.required_groups.length && t.food_groups !== null && pref.required_groups.some(g => !t.food_groups!.includes(g))) exclude("必須の食品群を満たしません");
    if (pref?.forbidden_groups.some(g => t.food_groups?.includes(g))) exclude("避ける食品群を含みます");
    if (t.equipment !== null && pref?.required_equipment.some(e => !t.equipment!.includes(e))) exclude("本人の必須設備条件を満たしません");
    if (t.equipment?.length) {
      if (pref?.available_equipment == null) unknown("利用可能設備は未確認");
      else if (t.equipment.some(e => !pref.available_equipment!.includes(e))) exclude("必要設備を利用できません");
    }
    if (periodBudget && t.cost) {
      c.reasons.push(`本人上限${periodBudget.ceiling}円・記録済み支出${paid}円・候補費用${t.cost.amount}円（家計記録の完全性は未確認）`);
      if (paid + t.cost.amount > periodBudget.ceiling) exclude("本人の期間費用上限を超過");
    }
    for (const ingredient of t.ingredients ?? []) {
      const p = products.get(ingredient.product_id);
      if (!p) { exclude("材料の商品がありません"); continue; }
      if (productIsRetired(p)) exclude(`${p.name}は使用終了した商品です`);
      c.reasons.push(`${p.name}: ${p.quantity === null ? p.quantity_level ?? "unknown" : `${p.quantity}${p.unit}`}・期限${p.expiry ?? "不明"}・確認${p.confirmed_at}・本人の在庫記録`);
      if (ingredient.unit !== p.unit) exclude(`${p.name}の単位が一致しません`);
      if (t.mode === "prepared" ? p.kind !== "prepared" : p.kind === "prepared") exclude("調理済み品と原材料の用途が一致しません");
      if (avoided.has(p.id)) exclude(`${p.name}は避ける食品です`);
      if (ingredient.quantity === null) unknown(`${p.name}の必要量は未確認`);
      if (p.quantity === null) unknown(`${p.name}の現在量を確認してください。段階から数値に換算しません`);
      if (!p.expiry || p.expiry_uncertain || p.expiry <= date) unknown(`${p.name}の期限を再確認してください。自動利用可能量へ算入しません`);
      else if (p.quantity !== null && p.quantity > 0) c.closest_expiry = c.closest_expiry === null || p.expiry < c.closest_expiry ? p.expiry : c.closest_expiry;
      // Confirmation instants are judged on the owner's local calendar, the same calendar as the proposal date.
      if (staleBefore !== null && confirmationDate(p) < staleBefore) unknown(`${p.name}の在庫確認が古いため再確認が必要`);
    }
    if (pref?.recent_days != null) c.reasons.push(`直近${pref.recent_days}日: 同一定番${c.recent_template_meals}食・食品群重複${c.recent_group_meals}食・定番リンクなし${c.history_unlinked}食。記録上の比較であり未記録は不明`);
    else c.reasons.push("重複回避の期間は未設定");
    for (const intention of pref?.group_intentions ?? []) if (t.food_groups?.includes(intention.group)) {
      const count = history.groupMeals(groupBits.get(intention.group)!);
      if (intention.intent === "increase") c.group_preference--;
      if (intention.intent === "decrease") c.group_preference++;
      if (intention.intent === "maintain") c.group_preference += count;
      if (intention.intent === "protect") c.group_preference -= 2;
      c.reasons.push(`${intention.group}: 本人の${intention.intent}意図・記録食事${count}食。栄養の必須条件ではありません`);
    }
    if (t.mode === "batch") unknown("複数食調理は需要食数・保管根拠・食べ切る日程の確認が必要");
    if (c.status !== "excluded" && c.unknowns.length) c.status = "confirm";
    return c;
  });
  const byId = new Map(candidates.map(c => [c.template_id, c]));
  // First satisfied owner rule wins; hard exclusions and incomplete comparisons never disappear.
  for (const r of input.tradeoffs.filter(r => r.enabled).sort((a,b) => a.priority - b.priority || a.id.localeCompare(b.id))) {
    const a = templates.get(r.baseline_id), b = templates.get(r.alternate_id);
    const bc = byId.get(r.alternate_id), ac = byId.get(r.baseline_id);
    if (!a || !b || !bc || !ac || bc.tradeoff || bc.status !== "recommended" || ac.status !== "recommended" || a.preparation_minutes === null || b.preparation_minutes === null || !a.cost || !b.cost || !a.yield_servings || a.yield_servings !== b.yield_servings || !templateConsumption(a,a.yield_servings) || !templateConsumption(b,b.yield_servings) || a.cost.servings !== b.cost.servings || a.cost.servings !== a.yield_servings || a.cost.scope !== b.cost.scope) continue;
    const saved = a.preparation_minutes - b.preparation_minutes, extra = b.cost.amount - a.cost.amount;
    if (saved >= r.minimum_saved_minutes && extra <= r.maximum_extra_cost) {
      bc.tradeoff = { rule_id: r.id, rule_version: r.version, baseline_minutes: a.preparation_minutes, alternate_minutes: b.preparation_minutes, baseline_cost: a.cost.amount, alternate_cost: b.cost.amount, saved_minutes: saved, extra_cost: extra, scope: a.cost.scope, servings: a.cost.servings, baseline_basis: a.cost.basis, alternate_basis: b.cost.basis };
      bc.reasons.push(`${r.name} v${r.version}: ${saved}分短縮・${extra}円追加（${a.cost.scope}・${a.cost.servings}食）。根拠: ${a.cost.basis} / ${b.cost.basis}`);
      break;
    }
  }
  const order = { recommended: 0, confirm: 1, excluded: 2 }, minutes = (c: MealCandidate) => templates.get(c.template_id)!.preparation_minutes ?? Infinity;
  return candidates.sort((a,b) => order[a.status]-order[b.status] || Number(!!b.tradeoff)-Number(!!a.tradeoff) || (a.closest_expiry ?? "9999").localeCompare(b.closest_expiry ?? "9999") || a.recent_template_meals-b.recent_template_meals || a.group_preference-b.group_preference || a.recent_group_meals-b.recent_group_meals || minutes(a)-minutes(b) || a.template_id.localeCompare(b.template_id));
}
export function replenishmentCandidates(input: MealPlanningInput, start: string, end: string): ReplenishmentCandidate[] {
  const products = firstBy(input.products, p => p.id), rules = firstBy(input.replenishment_rules, r => r.product_id), open = firstBy(input.shopping.filter(s => s.status === "needed"), s => s.product_id);
  const demands = new Map<string, { amount: number; unknown: boolean; ids: Set<string> }>();
  let unassignedUnknown = false;
  const add = (product: string, unit: string, quantity: number | null, id: string) => {
    const p = products.get(product), d = demands.get(product) ?? { amount: 0, unknown: false, ids: new Set<string>() };
    if (!d.ids.has(id)) { d.ids.add(id); if (quantity === null || p?.unit !== unit) d.unknown = true; else d.amount = roundMeal(d.amount + quantity); }
    demands.set(product,d);
  };
  const meals = input.meals.filter(m => m.status === "planned" && m.date >= start && m.date <= end);
  const pending = new Map(input.preparations.filter(p => p.status === "pending").map(p => [p.id,p]));
  const seenPrep = new Set<string>();
  for (const m of meals) {
    if (m.preparation_id && pending.has(m.preparation_id)) {
      const p = pending.get(m.preparation_id)!;
      if (!seenPrep.has(p.id)) { seenPrep.add(p.id); for (const i of p.consumption) add(i.product_id,i.unit,i.quantity,p.id); }
      continue;
    }
    if (m.consumption.length) for (const i of m.consumption) add(i.product_id,products.get(i.product_id)?.unit ?? "",i.quantity,m.demand_id ?? m.id);
    else if (m.template_snapshot) {
      const t = m.template_snapshot, known = templateConsumption(t,m.servings ?? 1);
      if (known) for (const i of known) add(i.product_id,i.unit,i.quantity,m.demand_id ?? m.id);
      else if (t.ingredients === null) unassignedUnknown = true;
      else for (const i of t.ingredients) add(i.product_id,i.unit,null,m.demand_id ?? m.id);
    }
  }
  return input.products.filter(p => !productIsRetired(p) && (p.kind !== "prepared" || demands.has(p.id))).map(p => {
    const d = demands.get(p.id), r = rules.get(p.id), existing = open.get(p.id);
    const D = unassignedUnknown || d?.unknown ? null : d?.amount ?? 0;
    const Q = p.quantity, invalidUnit = r && r.unit !== p.unit;
    const T = Q === null || D === null || invalidUnit ? null : r && Q-D <= r.reorder_point ? r.target_quantity : 0;
    const quantity = Q === null || D === null || T === null ? null : roundMeal(Math.max(0,Math.max(D,T)-Q));
    const reasons = [`Q=${Q ?? "不明"}, D=${D ?? "不明"}, R=${r?.reorder_point ?? "未設定"}, S=${r?.target_quantity ?? "未設定"}, T=${T ?? "不明"}`, "候補=max(0,max(D,T)-Q)。買い物予定は実在庫に加えません", `確認${p.confirmed_at}・期限${p.expiry ?? "不明"}・本人の記録`];
    if (quantity === null) reasons.push("数量・必要量・単位を確認してください。段階量から数値を作りません");
    if (existing) reasons.push(`既存の本人入力${existing.quantity}${p.unit}を維持。差分は採用前に確認`);
    if (p.kind === "prepared") reasons.push("調理済み品は買い物へ追加できません。調理と残量を確認");
    return { product_id:p.id, unit:p.unit, Q,D,R:r?.reorder_point ?? null,S:r?.target_quantity ?? null,T,quantity,existing_id:existing?.id ?? null,existing_quantity:existing?.quantity ?? null,reasons,demand_ids:[...(d?.ids ?? [])] };
  });
}
