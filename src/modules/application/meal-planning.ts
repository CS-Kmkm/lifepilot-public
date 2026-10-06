import { randomUUID } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import type { Lifestyle } from "../../contracts/lifestyle";
import { spending } from "../../contracts/lifestyle";
import type { MealPreparation, MealTemplate } from "../../contracts/meal-planning";
import { localDate } from "../rules";
import { mealCandidates, mealPlanningInput, replenishmentCandidates, roundMeal, templateConsumption, productIsRetired } from "../rules/meal-planning";
import { validateCommand, type ValidatedCommand } from "./commands";
import { canonical } from "./lifecycle";
export function normalizeMealPlanning(l: Lifestyle) {
  l.meal_templates ??= []; l.meal_preferences ??= null; l.meal_tradeoffs ??= []; l.replenishment_rules ??= []; l.meal_proposals ??= []; l.meal_preparations ??= [];
  // Pre-timezone proposal snapshots cannot reproduce local-date evidence without guessing a zone.
  // They are derived and regenerable, so they are discarded rather than reinterpreted as UTC or Asia/Tokyo.
  l.meal_proposals = l.meal_proposals.filter(p => typeof p.inputs.timezone === "string");
}
const fail = (message: string, code = "meal_planning_conflict") => { throw new DomainError(code,message,409); };
function item<T extends { id: string }>(list: T[], id: string) { const found = list.find(i => i.id === id); if (!found) fail("対象の献立記録がありません","not_found"); return found!; }
/** Per-call ID index with the same first-match result as item(). */
function firstById<T extends { id: string }>(list: T[]) { const map = new Map<string, T>(); for (const i of list) if (!map.has(i.id)) map.set(i.id,i); return map; }
function indexed<T>(map: Map<string, T>, id: string) { const found = map.get(id); if (!found) fail("対象の献立記録がありません","not_found"); return found!; }
const snapshot = (t: MealTemplate) => ({ name:t.name,version:t.version,food_groups:t.food_groups,confirmed_at:t.confirmed_at,ingredients:t.ingredients,yield_servings:t.yield_servings,mode:t.mode });
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
export function applyMealPlanning(state: AppState, command: ValidatedCommand, now: Date, execute: (cmd: ValidatedCommand) => CommandResult): CommandResult | null {
  if (!/^meal\.(template|preferences|tradeoff|replenishment|proposal|preparation)\./.test(command.kind)) return null;
  normalizeMealPlanning(state.lifestyle);
  if (command.expected_version !== state.revision) fail("最新の状態を取得して献立条件を確認してください","version_conflict");
  const l = state.lifestyle, result: CommandResult = { revision:state.revision }, at = now.toISOString();
  const send = (kind: string, payload: Record<string,unknown>) => execute(validateCommand({ kind,payload,expected_version:state.revision,operation_key:command.operation_key }));
  const currentProposal = (id: string) => {
    const p = item(l.meal_proposals!,id);
    if (p.status !== "pending") fail("この候補は採用済みまたは棄却済みです","invalid_transition");
    if (p.expires_at <= at || p.input_revision + 1 !== state.revision || !same(p.inputs,mealPlanningInput(state))) fail("候補の期限または参照入力が変わりました。候補を作り直してください","stale_proposal");
    return p;
  };
  switch (command.kind) {
    case "meal.template.save": {
      const { id,...fields } = command.payload;
      if (fields.mode === "batch" && fields.source !== "home") fail("まとめて調理する定番は自炊を選んでください");
      for (const i of fields.ingredients ?? []) {
        const p = item(l.products,i.product_id);
        if (productIsRetired(p)) fail(`「${p.name}」は使用終了しています。新しい候補へ追加できません`);
        if (p.unit !== i.unit) fail(`「${p.name}」の表示単位で材料を登録してください`);
        if (fields.mode === "prepared" ? p.kind !== "prepared" : p.kind === "prepared") fail("材料と調理済み品の用途を確認してください");
      }
      const old = id ? item(l.meal_templates!,id) : null;
      const t = { ...fields,id:id ?? randomUUID(),version:(old?.version ?? 0)+1,confirmed_at:at };
      if (old) Object.assign(old,t); else l.meal_templates!.push(t);
      result.id = t.id; break;
    }
    case "meal.template.unlink": {
      const m = item(l.meals,command.payload.id);
      const prep = l.meal_preparations!.find(p => p.id === m.preparation_id);
      if (prep?.status === "pending") fail(`「${prep.title}」は調理待ちです。先に調理予定を取り消してください`);
      m.template_id = null; m.template_snapshot = null; m.preparation_id = null; m.demand_id = null; m.version++;
      if (prep) prep.meal_ids = prep.meal_ids.filter(id => id !== m.id);
      result.id = m.id; break;
    }
    case "meal.template.delete": {
      const t = item(l.meal_templates!,command.payload.id);
      const dependencies = l.meals.filter(m => m.template_id === t.id && m.status === "planned");
      if (dependencies.length || l.meal_preparations!.some(p => p.template_id === t.id && p.meal_ids.length)) fail(`「${t.name}」に関連予定があります: ${dependencies.map(m => `${m.date} ${m.title}`).join("、")}。定番リンク解除または調理予定取消を先に確認してください`);
      for (const m of l.meals) if (m.template_id === t.id) { m.template_id = null; m.template_snapshot = null; m.demand_id = null; m.version++; }
      l.meal_templates = l.meal_templates!.filter(i => i.id !== t.id);
      const removed = l.meal_tradeoffs!.filter(r => r.baseline_id === t.id || r.alternate_id === t.id); l.meal_tradeoffs = l.meal_tradeoffs!.filter(r => !removed.includes(r));
      state.deleted_ids.push(t.id,...removed.map(r => r.id),...l.meal_proposals!.map(p => p.id)); l.meal_proposals = []; result.id = t.id; break;
    }
    case "meal.preferences.save": {
      const f = command.payload;
      for (const id of f.avoided_products) item(l.products,id);
      if (f.required_groups.some(g => f.forbidden_groups.includes(g))) fail("同じ食品群の必須と禁止を同時に指定できません");
      l.meal_preferences = { ...f,version:(l.meal_preferences?.version ?? 0)+1,confirmed_at:at }; break;
    }
    case "meal.tradeoff.save": {
      const { id,...f } = command.payload; item(l.meal_templates!,f.baseline_id); item(l.meal_templates!,f.alternate_id);
      const old = id ? item(l.meal_tradeoffs!,id) : null, r = { ...f,id:id ?? randomUUID(),version:(old?.version ?? 0)+1,confirmed_at:at };
      if (old) Object.assign(old,r); else l.meal_tradeoffs!.push(r); result.id = r.id; break;
    }
    case "meal.tradeoff.delete": case "meal.replenishment.delete": {
      const list = command.kind === "meal.tradeoff.delete" ? l.meal_tradeoffs! : l.replenishment_rules!;
      const index = list.findIndex(i => i.id === command.payload.id); if (index < 0) fail("対象の規則がありません"); list.splice(index,1); state.deleted_ids.push(command.payload.id); result.id = command.payload.id; break;
    }
    case "meal.replenishment.save": {
      const { id,...f } = command.payload, product = item(l.products,f.product_id);
      if (product.kind === "prepared" || product.unit !== f.unit) fail("通常商品の現在単位で補充規則を登録してください");
      const old = id ? item(l.replenishment_rules!,id) : l.replenishment_rules!.find(r => r.product_id === f.product_id);
      if (old && old.product_id !== f.product_id) fail("補充規則の商品は変更できません");
      const r = { ...f,id:old?.id ?? randomUUID(),version:(old?.version ?? 0)+1,confirmed_at:at };
      if (old) Object.assign(old,r); else l.replenishment_rules!.push(r); result.id = r.id; break;
    }
    case "meal.proposal.create": {
      const { start,end } = command.payload;
      if (start > end || (Date.parse(`${end}T12:00:00Z`)-Date.parse(`${start}T12:00:00Z`))/86400000 > 90) fail("需要期間は順序を確認し90日以内にしてください");
      if (l.meal_proposals!.length >= 100) fail("保存した候補を削除してから新しい候補を作ってください");
      const inputs = mealPlanningInput(state), date = localDate(now,state.timezone);
      const p = { id:randomUUID(),version:1,rule_version:"meal-candidates-v1" as const,input_revision:state.revision,generated_at:at,expires_at:new Date(now.getTime()+30*60000).toISOString(),date,start,end,inputs,candidates:mealCandidates(inputs,date),replenishment:replenishmentCandidates(inputs,start,end),status:"pending" as const,adopted_meal_ids:[] };
      l.meal_proposals!.push(p); result.id = p.id; break;
    }
    case "meal.proposal.reject": {
      const p = item(l.meal_proposals!,command.payload.id); if (p.status !== "pending") fail("候補は確認済みです","invalid_transition"); p.status = "rejected"; p.version++; result.id = p.id; break;
    }
    case "meal.proposal.delete": {
      const p = item(l.meal_proposals!,command.payload.id); l.meal_proposals = l.meal_proposals!.filter(i => i.id !== p.id); state.deleted_ids.push(p.id); result.id = p.id; break;
    }
    case "meal.proposal.adopt": {
      const f = command.payload, p = currentProposal(f.id), t = item(p.inputs.templates,f.template_id), c = item(p.candidates.map(c => ({ ...c,id:c.template_id })),f.template_id);
      if (c.status === "excluded" || c.status === "confirm" && !f.confirm_unknowns) fail("除外理由・未確認事項を確認してください");
      const demands = f.demand_ids.map(id => item(p.inputs.preferences?.demands ?? [],id));
      if (!demands.length || demands.some(d => d.date < p.start || d.date > p.end || d.date < p.date)) fail("候補期間内の未来または当日の需要を明示選択してください");
      if (l.meals.some(m => m.demand_id && f.demand_ids.includes(m.demand_id))) fail("この食事需要は採用済みです","invalid_transition");
      const total = roundMeal(demands.reduce((sum,d) => sum+d.servings,0));
      if (t.ingredients?.some(i => { const product=item(l.products,i.product_id); return product.expiry===null || product.expiry_uncertain || demands.some(d=>product.expiry!<=d.date); }) && !f.confirm_unknowns) fail("選択した食事日の期限を再確認し、未確認事項を明示確認してください");
      if (t.ingredients !== null && t.yield_servings !== null && t.ingredients.every(i=>i.quantity!==null) && demands.some(d=>!templateConsumption(t,d.servings))) fail("選択食数の必要量が数量上限または精度に収まりません");
      if (t.cost && p.inputs.preferences?.period_budget) {
        const budget=p.inputs.preferences.period_budget;
        if (demands.some(d=>!d.date.startsWith(`${budget.month}-`))) fail("選択需要の月と本人の期間費用上限を確認してください");
        const cost=roundMeal(t.cost.amount*total/t.cost.servings);
        if (spending(l,budget.month).total+cost>budget.ceiling) fail(`確認済み${t.cost.servings}食の費用根拠から選択${total}食は${cost}円。記録済み支出と合わせ本人の期間上限を超えます`);
      }
      let preparation: MealPreparation | null = null;
      if (t.mode === "batch") {
        const consumption = templateConsumption(t,total), b = f.batch;
        if (!b || t.yield_servings !== total || t.preparation_minutes === null || !consumption || b.prepare_on < p.date || demands.some(d => d.serving_context === "out" || d.date < b.prepare_on || d.date > b.eat_through)) fail("作り置きは出来高と需要を同数にし、調理時間・保管・食べ切る日程を確認してください。余剰は自動採用しません");
        preparation = { id:randomUUID(),version:1,template_id:t.id,template_version:t.version,title:t.name,meal_ids:[],demand_ids:f.demand_ids,consumption:consumption!,quantity:total,preparation_minutes:t.preparation_minutes!,prepare_on:b!.prepare_on,storage_basis:b!.storage_basis,eat_through:b!.eat_through,status:"pending",cooking_id:null,output_id:null };
      } else if (f.batch !== null) fail("この定番は作り置き用ではありません");
      for (const d of demands) {
        const consumption = preparation ? [] : templateConsumption(t,d.servings)?.map(({ product_id,quantity }) => ({ product_id,quantity })) ?? [];
        const r = send("meal.save",{ date:d.date,slot:d.slot,title:t.name,source:t.source,status:"planned",nutrition:{ kcal:null,protein_g:null,vegetable_g:null,basis:"" },tags:t.food_groups ?? [],consumption,serving_context:d.serving_context });
        const m = item(l.meals,r.id!); Object.assign(m,{ template_id:t.id,template_snapshot:structuredClone(snapshot(t)),servings:d.servings,preparation_id:preparation?.id ?? null,demand_id:d.id });
        p.adopted_meal_ids.push(m.id); preparation?.meal_ids.push(m.id);
      }
      if (preparation) l.meal_preparations!.push(preparation);
      p.status = "adopted"; p.version++; result.id = p.id; break;
    }
    case "meal.replenishment.apply": {
      const f = command.payload, p = currentProposal(f.id);
      if (!f.product_ids.length || f.replace_existing.some(id => !f.product_ids.includes(id))) fail("適用する商品と置換確認を選んでください");
      // Selected product IDs are unique, so lookups indexed before the loop stay exact while new items are added.
      const candidates = firstById(p.replenishment.map(c => ({ ...c,id:c.product_id }))), products = firstById(l.products), replace = new Set(f.replace_existing);
      const open = new Map<string, Lifestyle["shopping"][number]>();
      for (const s of l.shopping) if (s.status === "needed" && !open.has(s.product_id)) open.set(s.product_id,s);
      for (const id of f.product_ids) {
        const c = indexed(candidates,id), product = indexed(products,id);
        if (c.quantity === null || c.quantity <= 0 || product.kind === "prepared") fail(`「${product.name}」は数量または調理を確認してください`);
        const existing = open.get(id);
        if (existing) { if (replace.has(id)) { existing.quantity = c.quantity!; existing.version++; } }
        else send("shopping.add",{ product_id:id,quantity:c.quantity });
      }
      p.status = "adopted"; p.version++; result.id = p.id; break;
    }
    case "meal.preparation.cancel": {
      const p = item(l.meal_preparations!,command.payload.id);
      if (p.status !== "pending") fail(`「${p.title}」は調理実績があります。食事・調理の訂正を個別に確認してください`);
      for (const id of p.meal_ids) { const m = item(l.meals,id); m.preparation_id = null; send("meal.delete",{ id }); }
      l.meal_preparations = l.meal_preparations!.filter(i => i.id !== p.id); state.deleted_ids.push(p.id); result.id = p.id; break;
    }
    case "meal.preparation.confirm": {
      const f = command.payload, p = item(l.meal_preparations!,f.id);
      if (p.status !== "pending") fail("この調理予定は確認済みです","invalid_transition");
      if (f.date !== p.prepare_on || p.meal_ids.some(id => item(l.meals,id).date < f.date)) fail("調理日と食事日を確認してください");
      for (const i of p.consumption) if (item(l.products,i.product_id).unit !== i.unit) fail("原材料の単位が変更されました");
      const r = send("cooking.save",{ date:f.date,title:p.title,consumption:p.consumption.map(({ product_id,quantity }) => ({ product_id,quantity })),quantity:p.quantity,output:f.output });
      const cooked = item(l.cooking!,r.id!); p.status = "fulfilled"; p.cooking_id = cooked.id; p.output_id = cooked.output_id; p.version++;
      for (const id of p.meal_ids) { const m = item(l.meals,id); m.consumption = [{ product_id:cooked.output_id,quantity:m.servings! }]; m.version++; }
      result.id = cooked.id; break;
    }
  }
  afterManualMealChange(l,state.deleted_ids);
  validateMealPlanning(l); return result;
}
/** Protect provenance before an existing manual command can change a linked fact. */
export function guardMealPlanning(l: Lifestyle, command: ValidatedCommand) {
  if (command.kind === "meal.save" && command.payload.id || ["meal.confirm","meal.revert","meal.delete"].includes(command.kind)) {
    const id = (command.payload as { id?: string }).id, m = l.meals.find(m => m.id === id), p = l.meal_preparations?.find(p => p.id === m?.preparation_id);
    if (p?.status === "pending") fail(`「${p.title}」は調理待ちです。調理実績の確認または調理予定の取消を先に行ってください`);
    if (m?.template_id && command.kind === "meal.save") {
      if (!same(m.consumption,command.payload.consumption) || m.date !== command.payload.date || m.status !== command.payload.status) fail(`「${m.title}」の定番リンクを明示解除してから数量・日付・状態を訂正してください`);
    }
  }
  if (command.kind === "product.save" && command.payload.id) {
    const p = l.products.find(p => p.id === command.payload.id);
    if (p && p.unit !== command.payload.unit && (l.meal_templates?.some(t => t.ingredients?.some(i => i.product_id === p.id)) || l.replenishment_rules?.some(r => r.product_id === p.id)
      || l.meal_preparations?.some(r => r.consumption.some(i => i.product_id === p.id)) || l.meals.some(m => m.template_id && m.template_snapshot?.ingredients?.some(i => i.product_id === p.id))))
      fail(`「${p.name}」は定番・補充規則・調理予定・食事の定番記録が現在単位を参照しています。先に参照を訂正してください`);
  }
  if (command.kind === "cooking.delete" || command.kind === "cooking.save" && command.payload.id) {
    const p = l.meal_preparations?.find(p => p.cooking_id === command.payload.id);
    if (p?.meal_ids.length) fail(`「${p.title}」の採用済み食事が調理実績を参照しています。食事リンクの解除または削除を先に確認してください`);
    if (command.kind === "cooking.delete") {
      const cooked = l.cooking?.find(p => p.id === command.payload.id);
      if (cooked && l.meal_templates?.some(t => t.ingredients?.some(i => i.product_id === cooked.output_id))) fail("この調理済み品は定番の材料です。先に定番の参照を訂正してください");
    }
  }
}
export function afterManualMealChange(l: Lifestyle, deletedIds: string[] = []) {
  const linked = new Set(l.meals.filter(m => m.preparation_id).map(m => `${m.id} ${m.preparation_id}`));
  for (const p of l.meal_preparations ?? []) p.meal_ids = p.meal_ids.filter(id => linked.has(`${id} ${p.id}`));
  const empty = (l.meal_preparations ?? []).filter(p => !p.meal_ids.length);
  deletedIds.push(...empty.map(p => p.id));
  l.meal_preparations = (l.meal_preparations ?? []).filter(p => p.meal_ids.length);
  const deleted = new Set(deletedIds);
  l.meal_proposals = (l.meal_proposals ?? []).filter(p => !deleted.has(p.id) && !p.adopted_meal_ids.some(id => deleted.has(id)) && ![p.inputs.templates,p.inputs.products,p.inputs.meals,p.inputs.expenses,p.inputs.shopping,p.inputs.cooking,p.inputs.tradeoffs,p.inputs.replenishment_rules,p.inputs.preparations].some(list => list.some(i => deleted.has(i.id))));
}
export function validateMealPlanning(l: Lifestyle) {
  const invalid = () => fail("献立の版・材料・需要・調理予定・候補の関連が不正です","invalid_backup");
  const templates = new Map((l.meal_templates ?? []).map(t => [t.id,t])), products = new Map(l.products.map(p => [p.id,p])), meals = new Map(l.meals.map(m => [m.id,m]));
  const collections = [...l.meals,...l.products,...l.expenses,...l.shopping,...l.stock_events,...l.cooking ?? [],...l.meal_templates ?? [],...l.meal_tradeoffs ?? [],...l.replenishment_rules ?? [],...l.meal_proposals ?? [],...l.meal_preparations ?? [],...l.accounts ?? [],...l.payment_plans ?? [],...l.payment_matches ?? []];
  if (new Set(collections.map(i => i.id)).size !== collections.length) invalid();
  for (const t of templates.values()) if (t.ingredients?.some(i => !products.has(i.product_id) || products.get(i.product_id)!.unit !== i.unit || (t.mode === "prepared" ? products.get(i.product_id)!.kind !== "prepared" : products.get(i.product_id)!.kind === "prepared"))) invalid();
  for (const r of l.meal_tradeoffs ?? []) if (!templates.has(r.baseline_id) || !templates.has(r.alternate_id) || r.baseline_id === r.alternate_id) invalid();
  const ruled = new Set<string>();
  for (const r of l.replenishment_rules ?? []) { if (ruled.has(r.product_id) || products.get(r.product_id)?.unit !== r.unit || products.get(r.product_id)?.kind === "prepared") invalid(); ruled.add(r.product_id); }
  if (l.meal_preferences?.avoided_products.some(id => !products.has(id)) || l.meal_preferences?.required_groups.some(g => l.meal_preferences!.forbidden_groups.includes(g))) invalid();
  const demands = new Set<string>(), preps = new Map((l.meal_preparations ?? []).map(p => [p.id,p])), cooking = new Map((l.cooking ?? []).map(c => [c.id,c]));
  for (const m of l.meals) {
    if (!!m.template_id !== !!m.template_snapshot || m.template_id && !templates.has(m.template_id) || m.preparation_id && !preps.has(m.preparation_id)) invalid();
    if (m.demand_id) { if (demands.has(m.demand_id) || !m.template_id) invalid(); demands.add(m.demand_id); }
    if (m.template_id && (!m.servings || m.template_snapshot!.version > templates.get(m.template_id)!.version || m.template_snapshot!.ingredients?.some(i=>products.get(i.product_id)?.unit!==i.unit))) invalid();
    if (m.preparation_id && !preps.get(m.preparation_id)!.meal_ids.includes(m.id)) invalid();
  }
  for (const p of preps.values()) {
    if (!templates.has(p.template_id) || p.template_version > templates.get(p.template_id)!.version || !p.meal_ids.length || p.meal_ids.some(id => meals.get(id)?.preparation_id !== p.id || meals.get(id)?.template_id !== p.template_id) || p.consumption.some(i => products.get(i.product_id)?.unit !== i.unit || products.get(i.product_id)?.kind === "prepared") || p.prepare_on > p.eat_through) invalid();
    if (p.status === "pending") {
      if (p.cooking_id || p.output_id || p.meal_ids.some(id => meals.get(id)!.status !== "planned" || meals.get(id)!.consumption.length || meals.get(id)!.date<p.prepare_on || meals.get(id)!.date>p.eat_through || meals.get(id)!.template_snapshot?.mode!=="batch" || !same(templateConsumption(meals.get(id)!.template_snapshot!,p.quantity),p.consumption)) || roundMeal(p.meal_ids.reduce((sum,id) => sum+meals.get(id)!.servings!,0)) !== p.quantity || !same([...p.demand_ids].sort(),p.meal_ids.map(id=>meals.get(id)!.demand_id).sort())) invalid();
    } else {
      const c = p.cooking_id ? cooking.get(p.cooking_id) : undefined;
      if (!c || c.output_id !== p.output_id || c.quantity !== p.quantity || !same(c.consumption,p.consumption.map(({ product_id,quantity }) => ({ product_id,quantity }))) || p.meal_ids.some(id => !same(meals.get(id)!.consumption,[{ product_id:p.output_id,quantity:meals.get(id)!.servings }]))) invalid();
    }
  }
  for (const p of l.meal_proposals ?? []) {
    // The stored date must be the owner-local generation date under the snapshot's own timezone.
    if (p.generated_at >= p.expires_at || p.start > p.end || p.date !== localDate(new Date(p.generated_at),p.inputs.timezone) || !same(p.candidates,mealCandidates(p.inputs,p.date)) || !same(p.replenishment,replenishmentCandidates(p.inputs,p.start,p.end)) || p.status !== "adopted" && p.adopted_meal_ids.length || p.adopted_meal_ids.some(id => !meals.has(id))) invalid();
  }
}
/** Delete provenance snapshots; preserve unrelated meal facts and existing stock arithmetic. */
export function applyMealPlanningTombstones(l: Lifestyle, deleted: Set<string>) {
  normalizeMealPlanning(l);
  const products = new Set(l.products.map(p => p.id));
  const removedTemplates = new Set(l.meal_templates!.filter(t => deleted.has(t.id) || t.ingredients?.some(i => !products.has(i.product_id))).map(t => t.id));
  l.meal_templates = l.meal_templates!.filter(t => !removedTemplates.has(t.id));
  const templates = new Set(l.meal_templates.map(t => t.id));
  l.meal_tradeoffs = l.meal_tradeoffs!.filter(r => !deleted.has(r.id) && templates.has(r.baseline_id) && templates.has(r.alternate_id));
  l.replenishment_rules = l.replenishment_rules!.filter(r => !deleted.has(r.id) && products.has(r.product_id));
  if (l.meal_preferences) l.meal_preferences.avoided_products = l.meal_preferences.avoided_products.filter(id => products.has(id));
  const removed = new Set(l.meal_preparations!.filter(p => deleted.has(p.id) || !templates.has(p.template_id) || p.cooking_id && !l.cooking!.some(c => c.id === p.cooking_id) || p.consumption.some(i => !products.has(i.product_id))).map(p => p.id));
  for (const m of l.meals) {
    if (m.template_id && (!templates.has(m.template_id) || m.template_snapshot?.ingredients?.some(i => !products.has(i.product_id)))) { m.template_id = null; m.template_snapshot = null; m.demand_id = null; m.version++; }
    if (m.preparation_id && removed.has(m.preparation_id)) { m.preparation_id = null; m.version++; }
  }
  l.meal_preparations = l.meal_preparations!.filter(p => !removed.has(p.id)); afterManualMealChange(l);
  // Historical snapshots contain copied names, so any tombstone conservatively purges them.
  if (deleted.size) l.meal_proposals = [];
}
