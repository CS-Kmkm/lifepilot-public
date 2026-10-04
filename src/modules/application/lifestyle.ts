import { randomUUID } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import { emptyLifestyle, emptyNutritionTargets, type Cooking, type Lifestyle, type Meal, type Product, type StockEvent } from "../../contracts/lifestyle";
import { localDate } from "../rules";
import type { ValidatedCommand } from "./commands";

export function ensureLifestyle(state: AppState) {
  state.lifestyle ??= emptyLifestyle();
  normalizeMealExpenses(state.lifestyle);
  normalizeNutrition(state.lifestyle);
  normalizeInventory(state.lifestyle);
  state.lifestyle_revision ??= state.revision;
  state.data_reset_revision ??= state.revision;
  return state.lifestyle;
}
export function normalizeMealExpenses(life: Lifestyle) {
  for (const meal of life.meals) meal.expense_id ??= null;
  for (const expense of life.expenses) expense.meal_id ??= null;
}
export function normalizeNutrition(life: Lifestyle) {
  life.nutrition_targets ??= emptyNutritionTargets();
  for (const meal of life.meals) { meal.nutrition.fat_g ??= null; meal.nutrition.carbohydrate_g ??= null; }
}
export function normalizeInventory(life: Lifestyle) {
  life.cooking ??= [];
  for (const p of life.products) { p.kind ??= "ingredient"; p.quantity_level ??= "unknown"; p.expiry_uncertain ??= p.expiry === null; }
}
export const isLifestyleCommand = (kind: string) => /^(meal|product|expense|shopping|budget|nutrition|cooking)\./.test(kind);
const round = (n: number) => Math.round(n * 1000) / 1000;
function find<T extends { id: string }>(list: T[], id: string): T {
  const item = list.find(i => i.id === id);
  if (!item) throw new DomainError("not_found", "対象の記録が見つかりません", 404);
  return item;
}
function actualDate(date: string, state: AppState, now: Date) {
  if (date > localDate(now, state.timezone)) throw new DomainError("invalid_input", "未来の日付は予定として保存してください");
}
function unlinkExpense(life: Lifestyle, expenseId: string) {
  for (const meal of life.meals) if (meal.expense_id === expenseId) { meal.expense_id = null; meal.version++; }
}
function syncMealExpense(state: AppState, meal: Meal, now: Date, remove = false) {
  const life = state.lifestyle;
  const expense = life.expenses.find(e => e.id === meal.expense_id && e.meal_id === meal.id);
  if (!expense) return;
  if (remove) { life.expenses = life.expenses.filter(e => e.id !== expense.id); state.deleted_ids.push(expense.id); }
  else {
    if (meal.status === "eaten") actualDate(expense.date, state, now);
    expense.status = meal.status === "eaten" ? "paid" : "planned"; expense.version++;
  }
}
function movement(life: Lifestyle, product: Product, delta: number | null, kind: StockEvent["kind"], ref: string | null, now: Date, balance?: number | null, evidence: Pick<StockEvent, "quantity" | "observation_id" | "quantity_level" | "context"> = {}) {
  const next = balance !== undefined ? balance : product.quantity === null || delta === null ? null : round(product.quantity + delta);
  if (next !== null && (next < 0 || next > 1_000_000)) throw new DomainError("stock_conflict", `「${product.name}」の在庫量を確認してください`, 409);
  product.quantity = next; product.version++;
  if (kind === "adjust") product.quantity_level = next === null ? evidence.quantity_level ?? "unknown" : "unknown";
  else if (delta !== 0) product.quantity_level = "unknown";
  if (delta !== 0 || balance !== undefined) product.confirmed_at = now.toISOString();
  life.stock_events.push({ id: randomUUID(), product_id: product.id, at: now.toISOString(), kind, delta, balance: next, ref, ...evidence, quantity_level: product.quantity_level, unit: product.unit });
}
function consume(life: Lifestyle, meal: Pick<Meal, "id" | "consumption">, direction: 1 | -1, now: Date, preserve = false, anchored = new Set<string>(), allowUnknown = false) {
  for (const c of meal.consumption) {
    const product = find(life.products, c.product_id);
    let delta = -c.quantity;
    let observation_id: string | undefined;
    if (direction === 1) {
      const prior = life.stock_events.findLast(e => e.product_id === product.id && e.ref === meal.id && e.kind === "consume");
      if (!prior || prior.delta === null) throw new DomainError("stock_dependency", "食事の消費履歴がありません", 409);
      const hasObservation = laterObservation(life, product, meal.id);
      if (hasObservation && !preserve) throw stockDependency(product);
      delta = hasObservation ? 0 : -prior.delta;
      // Reversing an already stock-neutral correction is zero without claiming
      // that its older observation happened after this zero-delta movement.
      if (hasObservation && prior.delta !== 0) observation_id = life.stock_events.findLast(e => e.product_id === product.id && e.kind === "adjust")!.id;
    } else if (anchored.has(product.id)) { delta = 0; observation_id = life.stock_events.findLast(e => e.product_id === product.id && e.kind === "adjust")!.id; }
    else if (product.quantity === null && (!allowUnknown || product.quantity_level === "none")) throw new DomainError("unknown_stock", `「${product.name}」の現在量を確認してください`);
    const context = allowUnknown || life.cooking!.some(p => p.id === meal.id) ? "cooking" : "meal";
    movement(life, product, delta, direction === -1 ? "consume" : "reverse", meal.id, now, undefined, { quantity: c.quantity, context, ...(observation_id ? { observation_id } : {}) });
  }
}
function stockDependency(product: Product) { return new DomainError("stock_dependency", `「${product.name}」は後から現在量を確認しています。「確認済み在庫を保って訂正」を選ぶと現在量を変えずに訂正できます`, 409); }
function laterObservation(life: Lifestyle, product: Product, ref: string) {
  const events = life.stock_events.filter(e => e.product_id === product.id);
  const last = events.findLastIndex(e => e.ref === ref && (e.kind === "consume" || e.kind === "purchase" || e.kind === "produce"));
  if (last < 0) throw new DomainError("stock_dependency", "入出庫の履歴がありません", 409);
  return Boolean(events[last].observation_id) || (events[last].delta !== 0 && events.slice(last + 1).some(e => e.kind === "adjust"));
}
function checkMealIngredients(life: Lifestyle, consumption: Meal["consumption"]) {
  for (const c of consumption) {
    const preparation = life.cooking!.find(p => p.output_id === c.product_id);
    if (preparation?.consumption.some(input => consumption.some(other => other.product_id === input.product_id)))
      throw new DomainError("cooking_link", "調理済み品と、その調理で使った原材料は同じ食事で二重消費できません");
  }
}
function outputDependencies(life: Lifestyle, preparation: Cooking) {
  return life.meals.some(m => m.consumption.some(c => c.product_id === preparation.output_id)) ||
    life.stock_events.some(e => e.product_id === preparation.output_id && e.kind === "discard" && !life.stock_events.some(r => r.kind === "discard_reverse" && r.ref === e.id));
}
function reverseProduction(life: Lifestyle, preparation: Cooking, now: Date, preserve: boolean) {
  const product = find(life.products, preparation.output_id);
  const prior = life.stock_events.findLast(e => e.ref === preparation.id && e.product_id === product.id && e.kind === "produce")!;
  const observed = laterObservation(life, product, preparation.id);
  if (observed && !preserve) throw stockDependency(product);
  const observation_id = observed && prior.delta !== 0 ? life.stock_events.findLast(e => e.product_id === product.id && e.kind === "adjust")!.id : undefined;
  movement(life, product, observed ? 0 : -prior.delta!, "reverse", preparation.id, now, undefined, observation_id ? { observation_id } : {});
  return observed;
}
export function applyLifestyle(state: AppState, command: ValidatedCommand, now: Date): CommandResult | null {
  if (!isLifestyleCommand(command.kind)) return null;
  const life = ensureLifestyle(state), result: CommandResult = { revision: state.revision };
  // Edits are judged against the records the client saw. Stock balances and links span these records,
  // so any later change to them stales that view; captures, task edits and the morning job do not.
  // Independent new records tolerate ordinary updates, but never a restore or data clear.
  // Referencing a product, even in a planned meal, depends on the unit the client saw.
  const creates = (command.kind === "product.save" || command.kind === "expense.save") && !command.payload.id
    || command.kind === "meal.save" && !command.payload.id && !command.payload.consumption.length && (!command.payload.expense || command.payload.expense.mode === "none");
  if (command.expected_version === undefined || command.expected_version > state.revision
    || command.expected_version < state.data_reset_revision! || (!creates && command.expected_version < state.lifestyle_revision!))
    throw new DomainError("version_conflict", "最新の記録を取得し、変更を確認してください", 409);
  switch (command.kind) {
    case "cooking.save": {
      const { id, output, preserve_observed_stock: preserve = false, ...fields } = command.payload;
      actualDate(fields.date, state, now);
      for (const c of fields.consumption) if (find(life.products, c.product_id).kind === "prepared")
        throw new DomainError("cooking_link", "調理の原材料は通常の在庫から選んでください");
      const previous = id ? find(life.cooking!, id) : null;
      let product = previous ? find(life.products, previous.output_id) : null;
      const changed = previous && (previous.quantity !== fields.quantity || product!.unit !== output.unit ||
        previous.consumption.length !== fields.consumption.length || previous.consumption.some(c => !fields.consumption.some(n => n.product_id === c.product_id && n.quantity === c.quantity)));
      if (previous && changed && outputDependencies(life, previous)) throw new DomainError("cooking_dependency", "調理済み品に食事・廃棄の記録があります。先に関連記録と残量を確認してください", 409);
      const preparation: Cooking = { ...fields, id: id ?? randomUUID(), version: (previous?.version ?? 0) + 1, output_id: product?.id ?? randomUUID() };
      const anchored = new Set<string>(); let outputObserved = false;
      if (previous && changed) {
        if (product!.unit !== output.unit && laterObservation(life, product!, previous.id)) throw new DomainError("unit_conflict", "現在量を再確認した調理済み品の単位は変更できません", 409);
        for (const c of previous.consumption) if (preserve && laterObservation(life, find(life.products, c.product_id), previous.id)) anchored.add(c.product_id);
        consume(life, previous, 1, now, preserve);
        outputObserved = reverseProduction(life, previous, now, preserve);
      }
      if (!product) {
        product = { ...output, id: preparation.output_id, version: 0, quantity: 0, threshold: 0, kind: "prepared", quantity_level: "unknown", expiry_uncertain: output.expiry === null, confirmed_at: now.toISOString() };
        life.products.push(product); movement(life, product, null, "adjust", null, now, 0);
      }
      // Metadata corrections do not consume stock again or refresh observation time.
      const expiry_uncertain = product.expiry === output.expiry ? product.expiry_uncertain : output.expiry === null;
      Object.assign(product, output, { expiry_uncertain });
      if (!previous || changed) {
        consume(life, preparation, -1, now, preserve, anchored, true);
        const observation_id = outputObserved ? life.stock_events.findLast(e => e.product_id === product!.id && e.kind === "adjust")!.id : undefined;
        movement(life, product, outputObserved ? 0 : fields.quantity, "produce", preparation.id, now, undefined, { quantity: fields.quantity, ...(observation_id ? { observation_id } : {}) });
      } else product.version++;
      if (previous) Object.assign(previous, preparation); else life.cooking!.push(preparation);
      result.id = preparation.id; break;
    }
    case "cooking.delete": {
      const preparation = find(life.cooking!, command.payload.id);
      if (outputDependencies(life, preparation)) throw new DomainError("cooking_dependency", "調理済み品に食事・廃棄の記録があります。先に関連記録と残量を確認してください", 409);
      consume(life, preparation, 1, now, command.payload.preserve_observed_stock);
      reverseProduction(life, preparation, now, command.payload.preserve_observed_stock ?? false);
      life.cooking = life.cooking!.filter(p => p.id !== preparation.id);
      life.products = life.products.filter(p => p.id !== preparation.output_id);
      life.stock_events = life.stock_events.filter(e => e.product_id !== preparation.output_id);
      state.deleted_ids.push(preparation.id, preparation.output_id); result.id = preparation.id; break;
    }
    case "meal.save": {
      const { id, expense: payment, preserve_observed_stock: preserve = false, ...fields } = command.payload;
      const previous = id ? find(life.meals, id) : null;
      if (fields.status === "eaten") actualDate(fields.date, state, now);
      for (const c of fields.consumption) find(life.products, c.product_id);
      checkMealIngredients(life, fields.consumption);
      const unchangedConsumption = previous?.status === "eaten" && fields.status === "eaten" &&
        previous.consumption.length === fields.consumption.length && previous.consumption.every(c => fields.consumption.some(n => n.product_id === c.product_id && n.quantity === c.quantity));
      const anchored = new Set<string>();
      if (previous?.status === "eaten" && !unchangedConsumption) {
        for (const c of previous.consumption) if (preserve && laterObservation(life, find(life.products, c.product_id), previous.id)) anchored.add(c.product_id);
        consume(life, previous, 1, now, preserve);
      }
      const meal: Meal = { ...fields, nutrition: { ...fields.nutrition,
        fat_g: fields.nutrition.fat_g === undefined ? previous?.nutrition.fat_g ?? null : fields.nutrition.fat_g,
        carbohydrate_g: fields.nutrition.carbohydrate_g === undefined ? previous?.nutrition.carbohydrate_g ?? null : fields.nutrition.carbohydrate_g },
        id: id ?? randomUUID(), version: (previous?.version ?? 0) + 1, expense_id: previous?.expense_id ?? null };
      if (Object.entries(meal.nutrition).some(([key, value]) => key !== "basis" && value !== null) && !meal.nutrition.basis.trim())
        throw new DomainError("invalid_input", "記録した栄養値には出所・根拠が必要です");
      const formerExpense = life.expenses.find(e => e.id === meal.expense_id);
      if (payment?.mode === "save") {
        const { mode: _mode, ...expenseFields } = payment;
        if (meal.status === "eaten") actualDate(expenseFields.date, state, now);
        // Corrections update the managed expense rather than recording another charge.
        const managed = formerExpense?.meal_id === meal.id ? formerExpense : null;
        const expense = { ...expenseFields, id: managed?.id ?? randomUUID(), version: (managed?.version ?? 0) + 1,
          status: meal.status === "eaten" ? "paid" as const : "planned" as const, shopping_id: null, meal_id: meal.id };
        if (managed) Object.assign(managed, expense); else life.expenses.push(expense);
        meal.expense_id = expense.id;
      } else if (payment) meal.expense_id = payment.mode === "link" ? find(life.expenses, payment.id).id : null;
      if (meal.expense_id && life.meals.some(m => m.id !== meal.id && m.expense_id === meal.expense_id))
        throw new DomainError("meal_link", "この支出は別の食事にリンク済みです", 409);
      if (formerExpense?.meal_id === meal.id && formerExpense.id !== meal.expense_id) { formerExpense.meal_id = null; formerExpense.version++; }
      if (payment?.mode !== "save") syncMealExpense(state, meal, now);
      if (meal.status === "eaten" && !unchangedConsumption) consume(life, meal, -1, now, preserve, anchored);
      if (previous) Object.assign(previous, meal); else life.meals.push(meal);
      result.id = meal.id; break;
    }
    case "meal.confirm": case "meal.revert": case "meal.delete": {
      const meal = find(life.meals, command.payload.id);
      if (command.kind === "meal.confirm") {
        if (meal.status !== "planned") throw new DomainError("invalid_transition", "この食事は記録済みです", 409);
        actualDate(meal.date, state, now); consume(life, meal, -1, now); meal.status = "eaten";
        syncMealExpense(state, meal, now);
      } else {
        if (command.kind === "meal.revert" && meal.status !== "eaten") throw new DomainError("invalid_transition", "食事実績だけを予定に戻せます", 409);
        if (meal.status === "eaten") consume(life, meal, 1, now, command.payload.preserve_observed_stock);
        meal.status = "planned";
        syncMealExpense(state, meal, now, command.kind === "meal.delete");
        if (command.kind === "meal.delete") { life.meals = life.meals.filter(m => m.id !== meal.id); state.deleted_ids.push(meal.id); }
      }
      meal.version++; result.id = meal.id; break;
    }
    case "product.save": {
      const { id, observe_stock, ...fields } = command.payload;
      if (id) {
        const product = find(life.products, id);
        if (product.unit !== fields.unit && (product.kind === "prepared" || life.cooking!.some(p => p.consumption.some(c => c.product_id === id)) || life.meals.some(m => m.consumption.some(c => c.product_id === id)) || life.shopping.some(s => s.product_id === id)))
          throw new DomainError("unit_conflict", "食事や買い物で使った単位は変更できません。別の商品として追加してください", 409);
        const delta = product.quantity === null || fields.quantity === null ? null : round(fields.quantity - product.quantity);
        const quantity_level = fields.quantity_level ?? (fields.quantity === null ? product.quantity_level : "unknown") ?? "unknown";
        if (fields.quantity !== null && quantity_level !== "unknown") throw new DomainError("invalid_input", "数量と段階量を同時に指定できません");
        if (observe_stock || product.quantity !== fields.quantity || product.unit !== fields.unit || product.quantity_level !== quantity_level) movement(life, product, delta, "adjust", null, now, fields.quantity, { quantity_level });
        else product.version++;
        Object.assign(product, fields, { quantity_level, expiry_uncertain: fields.expiry_uncertain ?? (fields.expiry === product.expiry ? product.expiry_uncertain : fields.expiry === null) });
        result.id = id;
      } else {
        const product: Product = { ...fields, id: randomUUID(), version: 0, kind: "ingredient", expiry_uncertain: fields.expiry_uncertain ?? fields.expiry === null, confirmed_at: now.toISOString() };
        life.products.push(product); movement(life, product, null, "adjust", null, now, fields.quantity, { quantity_level: fields.quantity_level }); result.id = product.id;
      }
      break;
    }
    case "product.discard": {
      const product = find(life.products, command.payload.id);
      if (product.quantity === null) throw new DomainError("unknown_stock", "現在の在庫量を確認してください");
      movement(life, product, -command.payload.quantity, "discard", null, now); result.id = product.id; break;
    }
    case "product.discard.revert": {
      const event = find(life.stock_events, command.payload.id);
      if (event.kind !== "discard" || life.stock_events.some(e => e.kind === "discard_reverse" && e.ref === event.id)) throw new DomainError("invalid_transition", "この廃棄は取消済みか、廃棄履歴ではありません", 409);
      const product = find(life.products, event.product_id);
      const after = life.stock_events.slice(life.stock_events.indexOf(event) + 1);
      const observation = after.findLast(e => e.product_id === product.id && e.kind === "adjust");
      if (observation && !command.payload.preserve_observed_stock) throw stockDependency(product);
      movement(life, product, observation ? 0 : -event.delta!, "discard_reverse", event.id, now, undefined, observation ? { observation_id: observation.id } : {});
      result.id = product.id; break;
    }
    case "expense.save": {
      const { id, ...fields } = command.payload;
      if (fields.status === "paid") actualDate(fields.date, state, now);
      if (id) {
        const expense = find(life.expenses, id);
        if (expense.shopping_id && fields.status !== "paid") throw new DomainError("purchase_link", "購入済みの支出は買い物画面から取り消してください", 409);
        if (expense.meal_id && fields.status !== expense.status) throw new DomainError("meal_link", "食事と同時作成した支出の確定・取消は食事画面で行ってください", 409);
        Object.assign(expense, fields); expense.version++; result.id = id;
      } else { const expense = { ...fields, id: randomUUID(), version: 1, shopping_id: null, meal_id: null }; life.expenses.push(expense); result.id = expense.id; }
      break;
    }
    case "expense.pay": case "expense.delete": {
      const expense = find(life.expenses, command.payload.id);
      if (expense.shopping_id) throw new DomainError("purchase_link", "購入済みの支出は買い物画面から取り消してください", 409);
      if (expense.meal_id) throw new DomainError("meal_link", "食事と同時作成した支出です。食事画面で取消・削除するか、先にリンクを外してください", 409);
      if (command.kind === "expense.pay") {
        if (expense.status !== "planned") throw new DomainError("invalid_transition", "支払済みです", 409);
        actualDate(expense.date, state, now); expense.status = "paid"; expense.version++;
      } else { unlinkExpense(life, expense.id); life.expenses = life.expenses.filter(e => e.id !== expense.id); state.deleted_ids.push(expense.id); }
      result.id = expense.id; break;
    }
    case "shopping.add": {
      if (find(life.products, command.payload.product_id).kind === "prepared") throw new DomainError("cooking_link", "調理済み品は調理記録から追加してください");
      if (life.shopping.some(s => s.product_id === command.payload.product_id && s.status === "needed")) throw new DomainError("duplicate_item", "この商品は買い物リストにあります", 409);
      const item = { ...command.payload, id: randomUUID(), version: 1, status: "needed" as const, expense_id: null };
      life.shopping.push(item); result.id = item.id; break;
    }
    case "shopping.purchase": {
      const item = find(life.shopping, command.payload.id);
      if (item.status !== "needed") throw new DomainError("invalid_transition", "購入済みです", 409);
      actualDate(command.payload.date, state, now);
      const product = find(life.products, item.product_id), { date, amount, category, store } = command.payload;
      const expense = { id: randomUUID(), version: 1, title: product.name, date, amount, category, store, status: "paid" as const, shopping_id: item.id, meal_id: null };
      const incomingExpiry = command.payload.expiry ?? null;
      if (product.quantity === 0) { product.expiry = incomingExpiry; product.expiry_uncertain = incomingExpiry === null; }
      else { product.expiry = [product.expiry, incomingExpiry].filter((d): d is string => d !== null).sort()[0] ?? null; product.expiry_uncertain = product.expiry_uncertain || incomingExpiry === null; }
      movement(life, product, item.quantity, "purchase", item.id, now);
      life.expenses.push(expense); item.status = "purchased"; item.expense_id = expense.id; item.version++; result.id = item.id; break;
    }
    case "shopping.revert": case "shopping.delete": {
      const item = find(life.shopping, command.payload.id);
      if (command.kind === "shopping.revert") {
        if (item.status !== "purchased") throw new DomainError("invalid_transition", "購入済みだけを取り消せます", 409);
        if (life.shopping.some(s => s.product_id === item.product_id && s.status === "needed")) throw new DomainError("purchase_dependency", "同じ商品の新しい買い物予定を先に削除してください", 409);
        const product = find(life.products, item.product_id);
        const hasObservation = laterObservation(life, product, item.id);
        if (hasObservation && !command.payload.preserve_observed_stock) throw stockDependency(product);
        const observation_id = hasObservation ? life.stock_events.findLast(e => e.product_id === product.id && e.kind === "adjust")!.id : undefined;
        movement(life, product, hasObservation ? 0 : -item.quantity, "reverse", item.id, now, undefined, observation_id ? { observation_id } : {});
        unlinkExpense(life, item.expense_id!);
        life.expenses = life.expenses.filter(e => e.id !== item.expense_id); state.deleted_ids.push(item.expense_id!);
        item.expense_id = null; item.status = "needed"; item.version++;
      } else {
        if (item.status !== "needed") throw new DomainError("purchase_link", "先に購入を取り消してください", 409);
        life.shopping = life.shopping.filter(s => s.id !== item.id); state.deleted_ids.push(item.id);
      }
      result.id = item.id; break;
    }
    case "budget.save": life.budgets = [...life.budgets.filter(b => b.month !== command.payload.month), command.payload]; break;
    case "nutrition.targets.save": life.nutrition_targets = command.payload; break;
  }
  return result;
}

/** Validate portable cross-domain links, including history-derived stock balances. */
export function validateLifestyle(life: Lifestyle) {
  const fail = () => { throw new DomainError("invalid_backup", "食事・在庫・支出の関連または数量が不正です"); };
  const cooking = life.cooking ?? [];
  const ids = [...life.meals, ...life.products, ...life.expenses, ...life.shopping, ...life.stock_events, ...cooking].map(i => i.id);
  if (new Set(ids).size !== ids.length || new Set(life.budgets.map(b => b.month)).size !== life.budgets.length) fail();
  const products = new Map(life.products.map(p => [p.id, p]));
  const outputs = new Set<string>();
  for (const preparation of cooking) {
    if (outputs.has(preparation.output_id) || products.get(preparation.output_id)?.kind !== "prepared" || preparation.consumption.some(c => !products.has(c.product_id) || products.get(c.product_id)?.kind === "prepared")) fail();
    outputs.add(preparation.output_id);
  }
  for (const p of life.products) if (p.kind === "prepared" && !outputs.has(p.id)) fail();
  const linked = new Set<string>();
  for (const meal of life.meals) if (meal.expense_id) {
    if (linked.has(meal.expense_id) || !life.expenses.some(e => e.id === meal.expense_id)) fail();
    linked.add(meal.expense_id);
  }
  for (const expense of life.expenses) if (expense.meal_id) {
    const meal = life.meals.find(m => m.id === expense.meal_id);
    if (expense.shopping_id || !meal || meal.expense_id !== expense.id || expense.status !== (meal.status === "eaten" ? "paid" : "planned")) fail();
  }
  for (const meal of life.meals) {
    if (meal.consumption.some(c => !products.has(c.product_id))) fail();
    for (const p of cooking) if (meal.consumption.some(c => c.product_id === p.output_id) && p.consumption.some(c => meal.consumption.some(n => n.product_id === c.product_id))) fail();
  }
  const needed = new Set<string>();
  for (const item of life.shopping) {
    if (!products.has(item.product_id) || products.get(item.product_id)?.kind === "prepared") fail();
    if (item.status === "needed") { if (item.expense_id || needed.has(item.product_id)) fail(); needed.add(item.product_id); }
    else if (!life.expenses.some(e => e.id === item.expense_id && e.shopping_id === item.id && e.status === "paid")) fail();
  }
  for (const expense of life.expenses) if (expense.shopping_id && !life.shopping.some(s => s.id === expense.shopping_id && s.expense_id === expense.id && s.status === "purchased")) fail();
  const balances = new Map<string, number | null>();
  const levels = new Map<string, Product["quantity_level"]>();
  const activeMovements = new Map<string, StockEvent>();
  const observations = new Map<string, StockEvent>();
  const eventOrder = new Map(life.stock_events.map((e, i) => [e.id, i]));
  for (const event of life.stock_events) {
    if (!products.has(event.product_id)) fail();
    if (event.observation_id) {
      const anchor = observations.get(event.observation_id);
      if (!anchor || anchor.product_id !== event.product_id || event.delta !== 0 || !["consume", "produce", "reverse", "discard_reverse"].includes(event.kind)) fail();
    }
    const key = `${event.ref}:${event.product_id}`;
    if (event.kind === "adjust") {
      if (event.ref || event.observation_id) fail();
      observations.set(event.id, event);
    } else if (event.kind === "discard") {
      if (event.ref || event.delta === null || event.delta >= 0 || event.observation_id) fail();
    } else if (event.kind === "discard_reverse") {
      const prior = life.stock_events.find(e => e.id === event.ref);
      if (!prior || prior.kind !== "discard" || prior.product_id !== event.product_id || eventOrder.get(prior.id)! >= eventOrder.get(event.id)! ||
        life.stock_events.filter(e => e.kind === "discard_reverse" && e.ref === event.ref).length !== 1 ||
        (event.observation_id ? eventOrder.get(event.observation_id)! <= eventOrder.get(prior.id)! : event.delta !== -prior.delta!)) fail();
    } else if (event.kind === "consume" || event.kind === "purchase" || event.kind === "produce") {
      if (!event.ref || event.delta === null || activeMovements.has(key)) fail();
      if (event.kind === "consume" && (event.observation_id ? !event.quantity : event.delta! >= 0 || (event.quantity !== undefined && event.quantity !== -event.delta!))) fail();
      if (event.kind === "purchase" && (event.delta! <= 0 || event.observation_id)) fail();
      if (event.kind === "produce" && (event.observation_id ? !event.quantity : event.delta! <= 0 || event.quantity !== event.delta)) fail();
      activeMovements.set(key, event);
    } else if (event.kind === "reverse") {
      const original = activeMovements.get(key);
      if (!event.ref || !original || original.delta === null || (!event.observation_id && event.delta !== -original.delta)) fail();
      if (event.observation_id && original && eventOrder.get(event.observation_id)! <= eventOrder.get(original.id)!) fail();
      activeMovements.delete(key);
    }
    if (event.kind !== "adjust") {
      if (!balances.has(event.product_id) || event.delta === null) fail();
      const previous = balances.get(event.product_id);
      if ((previous === null ? null : round(previous! + event.delta!)) !== event.balance) fail();
    }
    balances.set(event.product_id, event.balance);
    const previousLevel = levels.get(event.product_id) ?? "unknown";
    const expectedLevel = event.kind === "adjust" ? event.quantity_level ?? "unknown" : event.delta === 0 ? previousLevel : "unknown";
    if ((event.quantity_level ?? "unknown") !== expectedLevel || event.balance !== null && expectedLevel !== "unknown") fail();
    levels.set(event.product_id, expectedLevel);
  }
  for (const product of life.products) if (!balances.has(product.id) || balances.get(product.id) !== product.quantity || levels.get(product.id) !== (product.quantity_level ?? "unknown")) fail();
  for (const meal of life.meals) if (meal.status === "eaten") for (const c of meal.consumption) {
    const event = activeMovements.get(`${meal.id}:${c.product_id}`);
    if (!event || event.kind !== "consume" || (event.quantity ?? -event.delta!) !== c.quantity) fail();
  }
  for (const item of life.shopping) if (item.status === "purchased") {
    const event = activeMovements.get(`${item.id}:${item.product_id}`);
    if (!event || event.kind !== "purchase" || event.delta !== item.quantity) fail();
  }
  for (const preparation of cooking) {
    for (const c of preparation.consumption) {
      const event = activeMovements.get(`${preparation.id}:${c.product_id}`);
      if (!event || event.kind !== "consume" || (event.quantity ?? -event.delta!) !== c.quantity) fail();
    }
    const output = activeMovements.get(`${preparation.id}:${preparation.output_id}`);
    if (!output || output.kind !== "produce" || output.quantity !== preparation.quantity) fail();
  }
  for (const event of activeMovements.values()) {
    if (event.kind === "consume" && !life.meals.some(m => m.id === event.ref && m.status === "eaten" && m.consumption.some(c => c.product_id === event.product_id)) && !cooking.some(p => p.id === event.ref && p.consumption.some(c => c.product_id === event.product_id))) fail();
    if (event.kind === "purchase" && !life.shopping.some(s => s.id === event.ref && s.status === "purchased" && s.product_id === event.product_id)) fail();
    if (event.kind === "produce" && !cooking.some(p => p.id === event.ref && p.output_id === event.product_id)) fail();
  }
}

export function applyLifestyleTombstones(life: Lifestyle, deleted: Set<string>) {
  const removedRefs = new Set(life.meals.filter(m => deleted.has(m.id)).map(m => m.id));
  const removedOutputs = new Set<string>();
  for (const p of life.cooking ?? []) if (deleted.has(p.id) || deleted.has(p.output_id)) { removedRefs.add(p.id); removedOutputs.add(p.output_id); }
  life.cooking = (life.cooking ?? []).filter(p => !removedRefs.has(p.id));
  life.products = life.products.filter(p => !removedOutputs.has(p.id));
  for (const s of life.shopping) if (deleted.has(s.id) || (s.expense_id && deleted.has(s.expense_id))) removedRefs.add(s.id);
  life.meals = life.meals.filter(m => !deleted.has(m.id));
  life.expenses = life.expenses.filter(e => !deleted.has(e.id));
  // A managed deletion tombstones both IDs. A detached expense has no tombstone
  // and must survive an older backup that still refers to its now-deleted meal.
  for (const expense of life.expenses) if (expense.meal_id && deleted.has(expense.meal_id)) { expense.meal_id = null; expense.version++; }
  life.shopping = life.shopping.filter(s => !deleted.has(s.id));
  for (const s of life.shopping) if (s.expense_id && !life.expenses.some(e => e.id === s.expense_id)) { s.expense_id = null; s.status = "needed"; s.version++; }
  life.expenses = life.expenses.filter(e => !e.shopping_id || life.shopping.some(s => s.id === e.shopping_id));
  for (const meal of life.meals) if (meal.expense_id && !life.expenses.some(e => e.id === meal.expense_id)) { meal.expense_id = null; meal.version++; }
  // A tombstoned actual must not leave its inventory effect behind. Replay the
  // remaining movements, respecting later absolute observations as new anchors.
  life.stock_events = life.stock_events.filter(e => !removedOutputs.has(e.product_id) && (!e.ref || !removedRefs.has(e.ref)));
  const balances = new Map<string, number | null>();
  for (const event of life.stock_events) {
    const before = balances.get(event.product_id);
    if (event.kind === "adjust") {
      event.delta = before == null || event.balance === null ? null : round(event.balance - before);
    } else {
      if (before === undefined || event.delta === null) throw new DomainError("invalid_backup", "取消済みの入出庫を整合させられません");
      event.balance = before === null ? null : round(before + event.delta);
      if (event.balance !== null && (event.balance < 0 || event.balance > 1_000_000))
        throw new DomainError("invalid_backup", "取消済みの入出庫に後続の消費があります。新しいバックアップを選んでください");
    }
    balances.set(event.product_id, event.balance);
  }
  for (const product of life.products) {
    const balance = balances.get(product.id);
    if (balance === undefined) throw new DomainError("invalid_backup", "在庫の確認履歴がありません");
    if (product.quantity !== balance) { product.quantity = balance; product.version++; }
    product.quantity_level = life.stock_events.findLast(e => e.product_id === product.id)?.quantity_level ?? "unknown";
  }
  validateLifestyle(life);
}
