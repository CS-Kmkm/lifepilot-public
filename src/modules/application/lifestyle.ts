import { applySubscription, syncHistoricalSubscriptionPlan, guardSubscriptionPlan, normalizeSubscriptions, subscriptionTombstones, validateSubscriptions } from "./subscriptions";
import { normalizeMealPlanning, applyMealPlanning, guardMealPlanning, afterManualMealChange, validateMealPlanning, applyMealPlanningTombstones } from "./meal-planning";
import { randomUUID } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import { emptyLifestyle, emptyNutritionTargets, isActiveProduct, productImpacts, type Cooking, type Lifestyle, type Meal, type PaymentPlan, type Product, type StockEvent, type StockLevel } from "../../contracts/lifestyle";
import { localDate } from "../rules";
import type { ValidatedCommand } from "./commands";
import { assertNoRefunds, financeTombstones, normalizeFinance, validateFinance } from "./finance";
import { normalizePayments, paymentTombstones, proposedPayment, validatePayments } from "./payments";
import { paymentProgress } from "../../contracts/payments";

export function ensureLifestyle(state: AppState) {
  state.lifestyle ??= emptyLifestyle();
  normalizeMealExpenses(state.lifestyle);
  normalizeNutrition(state.lifestyle);
  normalizeInventory(state.lifestyle);
  normalizeFinance(state.lifestyle);
  normalizePayments(state.lifestyle);
  normalizeSubscriptions(state.lifestyle);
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
  normalizeMealPlanning(life);
  life.cooking ??= [];
  for (const p of life.products) { p.kind ??= "ingredient"; p.quantity_level ??= "unknown"; p.expiry_uncertain = p.expiry === null || (p.expiry_uncertain ?? false); p.usage_state ??= "active"; }
}
export const isLifestyleCommand = (kind: string) => /^(meal|product|expense|shopping|budget|nutrition|account|transaction|payment|cooking|subscription)\./.test(kind);
const round = (n: number) => Math.round(n * 1000) / 1000;
function find<T extends { id: string }>(list: T[], id: string): T {
  const item = list.find(i => i.id === id);
  if (!item) throw new DomainError("not_found", "対象の記録が見つかりません", 404);
  return item;
}
function requireActive(product: Product): void {
  if (!isActiveProduct(product)) throw new DomainError("product_retired", `「${product.name}」は使用終了しています。新しく使う場合は在庫画面で再開してください`, 409);
}
function checkRetiredConsumption(life: Lifestyle, consumption: Meal["consumption"], previous: Meal["consumption"] = []) {
  for (const item of consumption) {
    const product = find(life.products, item.product_id);
    if (!previous.some(prior => prior.product_id === item.product_id && prior.quantity === item.quantity)) requireActive(product);
  }
}
function actualDate(date: string, state: AppState, now: Date) {
  if (date > localDate(now, state.timezone)) throw new DomainError("invalid_input", "未来の日付は予定として保存してください");
}
function unlinkExpense(life: Lifestyle, expenseId: string) {
  for (const meal of life.meals) if (meal.expense_id === expenseId) { meal.expense_id = null; meal.version++; }
}
/** Unmatching is rejected while a plan is settled, so meal confirmation must point to reopening instead. */
const settledMealPlan = (plan: PaymentPlan) => new DomainError("payment_dependency", `「${plan.title}」は手動精算済みです。既存実績へリンクするか、支出画面で予定を再開してから確定してください`, 409);
function syncMealExpense(state: AppState, meal: Meal, now: Date, remove = false) {
  const life = state.lifestyle;
  const expense = life.expenses.find(e => e.id === meal.expense_id && e.meal_id === meal.id);
  const plan = life.payment_plans!.find(p => p.id === meal.payment_plan_id);
  if (!expense) {
    if (!remove && meal.status === "eaten" && plan) {
      if (plan.cancelled) throw new DomainError("payment_dependency", `「${plan.title}」は取り消した予定です。予定を再開するか食事の予定リンクを外してください`, 409);
      if (plan.legacy_zero) return;
      if (plan.settlement) throw settledMealPlan(plan);
      if (paymentProgress(life, plan).paid !== 0) throw new DomainError("payment_dependency", `「${plan.title}」に既存の充当があります。既存実績へリンクするか先に充当を取り消してください`, 409);
      actualDate(plan.due_on, state, now);
      const entry = { id: randomUUID(), version: 1, date: plan.due_on, title: plan.title, amount: plan.amount, category: plan.category, store: plan.store, status: "paid" as const, shopping_id: null, meal_id: meal.id };
      life.expenses.push(entry); meal.expense_id = entry.id;
      life.payment_matches!.push({ id: randomUUID(), version: 1, plan_id: plan.id, transaction_id: entry.id, amount: plan.amount });
    }
    return;
  }
  if (remove) { assertNoRefunds(life, expense.id); life.expenses = life.expenses.filter(e => e.id !== expense.id); state.deleted_ids.push(expense.id); }
  else {
    if (meal.status === "eaten") actualDate(expense.date, state, now);
    if (meal.status === "planned") {
      assertNoRefunds(life, expense.id);
      if (!meal.payment_plan_id && expense.amount > 0) {
        const id = randomUUID(); meal.payment_plan_id = id;
        life.payment_plans!.push({ id, version: 1, title: expense.title, due_on: expense.date, amount: expense.amount, kind: "expense", currency: "JPY", category: expense.category, store: expense.store, source: expense.source ?? "manual", cancelled: false });
      }
      expense.status = "cancelled"; expense.meal_id = null; meal.expense_id = null;
    } else expense.status = "paid";
    expense.version++;
  }
}
/** A movement loses coarse information; stock-neutral corrections preserve the current fact. */
export function stockLevelAfter(previous: StockLevel, event: Pick<StockEvent, "kind" | "delta" | "balance" | "quantity_level">): StockLevel {
  return event.kind === "adjust" ? event.balance === null ? event.quantity_level ?? "unknown" : "unknown" : event.delta === 0 ? previous : "unknown";
}
type PriorMovement = { event: StockEvent; levelBefore: StockLevel };
/** A reverse that exactly cancels the product's immediately preceding movement of the same record returns to the level that movement replaced; it infers nothing new. */
function levelAfter(previous: StockLevel, prior: PriorMovement | undefined, event: Pick<StockEvent, "kind" | "delta" | "balance" | "quantity_level" | "ref">): StockLevel {
  const cancelled = prior?.event;
  return event.kind === "reverse" && cancelled && event.ref !== null && cancelled.ref === event.ref && ["consume", "purchase", "produce"].includes(cancelled.kind)
    && cancelled.delta !== null && cancelled.delta !== 0 && event.delta === -cancelled.delta ? prior.levelBefore : stockLevelAfter(previous, event);
}
function priorMovement(life: Lifestyle, productId: string): PriorMovement | undefined {
  const events = life.stock_events, last = events.findLastIndex(e => e.product_id === productId);
  if (last < 0) return undefined;
  for (let i = last - 1; i >= 0; i--) if (events[i].product_id === productId) return { event: events[last], levelBefore: events[i].quantity_level ?? "unknown" };
  return { event: events[last], levelBefore: "unknown" };
}
function movement(life: Lifestyle, product: Product, delta: number | null, kind: StockEvent["kind"], ref: string | null, now: Date, balance?: number | null, evidence: Pick<StockEvent, "quantity" | "observation_id" | "quantity_level" | "context" | PurchaseExpiryField> = {}) {
  const next = balance !== undefined ? balance : product.quantity === null || delta === null ? null : round(product.quantity + delta);
  if (next !== null && (next < 0 || next > 1_000_000)) throw new DomainError("stock_conflict", `「${product.name}」の在庫量を確認してください`, 409);
  const prior = kind === "reverse" ? priorMovement(life, product.id) : undefined;
  product.quantity = next; product.version++;
  product.quantity_level = levelAfter(product.quantity_level ?? "unknown", prior, { kind, delta, balance: next, quantity_level: evidence.quantity_level, ref });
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
type PurchaseExpiryField = "expiry_before" | "expiry_uncertain_before" | "expiry_after" | "expiry_uncertain_after" | "purchase_expiry" | "purchase_expiry_replaced";
/** Replay surviving purchase expiry evidence, keeping manual edits as barriers and legacy history conservative. */
function revertPurchaseExpiry(life: Lifestyle, product: Product, ref: string, excludedRefs = new Set([ref])): boolean {
  const events = life.stock_events.filter(e => e.product_id === product.id);
  const target = events.findLast(e => e.ref === ref && e.kind === "purchase");
  if (!target || target.expiry_before === undefined || target.expiry_uncertain_before === undefined) return false;
  const active = new Map<string, string>();
  for (const event of events) { if (event.kind === "purchase") active.set(event.ref!, event.id); else if (event.kind === "reverse") active.delete(event.ref!); }
  const purchases = events.filter(e => e.kind === "purchase");
  const replay = (excluded = new Set<string>()) => {
    let expiry: string | null = purchases[0].expiry_before ?? null, uncertain = purchases[0].expiry_uncertain_before ?? true;
    let previous: StockEvent | undefined, removedQuantity = 0, manualBaseline = false;
    const omitted = new Map<string, number>();
    for (const event of events) {
      if (event.kind === "adjust") { removedQuantity = 0; omitted.clear(); }
      if (event.kind === "reverse" && event.ref && omitted.has(event.ref)) { removedQuantity -= omitted.get(event.ref)!; omitted.delete(event.ref); }
      if (event.kind === "reverse" && event.expiry_after !== undefined) {
        // Reverse snapshots distinguish automatic expiry rollback from a manual edit before the next purchase.
        if (previous && (event.expiry_before !== previous.expiry_after || event.expiry_uncertain_before !== previous.expiry_uncertain_after)) {
          expiry = event.expiry_before!; uncertain = event.expiry_uncertain_before!;
          manualBaseline = true;
        }
        previous = event;
      }
      if (event.kind !== "purchase") continue;
      // Manual expiry edits between recorded expiry transitions establish a new baseline.
      if (previous && (event.expiry_before !== previous.expiry_after || event.expiry_uncertain_before !== previous.expiry_uncertain_after)) {
        expiry = event.expiry_before!; uncertain = event.expiry_uncertain_before!;
        manualBaseline = true;
      }
      // A purchase recorded against empty stock starts a new lot baseline, even
      // when that purchase is subsequently omitted from the replay.
      if (event.purchase_expiry_replaced) manualBaseline = false;
      if (active.get(event.ref!) === event.id && !excluded.has(event.ref!)) {
        const empty = event.purchase_expiry_replaced || !manualBaseline && event.balance !== null && event.delta !== null && round(event.balance - event.delta - removedQuantity) === 0;
        if (event.purchase_expiry === undefined || event.purchase_expiry_replaced === undefined) {
          // Legacy snapshots do not reveal a lot's incoming date when older stock
          // influenced its minimum. Keep that date provisional after removing a lot;
          // later purchases with provenance can still establish their own expiry.
          expiry = event.expiry_after ?? null;
          uncertain = event.expiry_uncertain_after ?? true;
          if (removedQuantity > 0) uncertain = true;
        }
        else if (empty) { expiry = event.purchase_expiry!; uncertain = expiry === null; }
        else { expiry = [expiry, event.purchase_expiry].filter((d): d is string => d != null).sort()[0] ?? null; uncertain = uncertain || event.purchase_expiry === null; }
      } else { removedQuantity += event.delta!; omitted.set(event.ref!, event.delta!); }
      previous = event;
    }
    return { expiry, uncertain };
  };
  const expected = replay();
  if (product.expiry !== expected.expiry || product.expiry_uncertain !== expected.uncertain) return false;
  const next = replay(excludedRefs); product.expiry = next.expiry; product.expiry_uncertain = next.uncertain;
  return true;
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
  if (life.meals.some(m => m.consumption.some(c => c.product_id === preparation.output_id))) return true;
  const reversed = new Set(life.stock_events.flatMap(e => e.kind === "discard_reverse" && e.ref ? [e.ref] : []));
  return life.stock_events.some(e => e.product_id === preparation.output_id && e.kind === "discard" && !reversed.has(e.id));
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
export function applyLifestyle(state: AppState, command: ValidatedCommand, now: Date, internal = false): CommandResult | null {
  if (!isLifestyleCommand(command.kind)) return null;
  const life = ensureLifestyle(state), result: CommandResult = { revision: state.revision };
  // Edits are judged against the records the client saw. Stock balances and links span these records,
  // so any later change to them stales that view; captures, task edits and the morning job do not.
  // Independent new records tolerate ordinary updates, but never a restore or data clear.
  // Referencing a product, even in a planned meal, depends on the unit the client saw.
  const creates = (command.kind === "product.save" || command.kind === "expense.save" || command.kind === "account.save") && !command.payload.id
    || command.kind === "transaction.save" && !command.payload.id && !command.payload.account_id && !command.payload.destination_account_id && !command.payload.refund_of
    || command.kind === "meal.save" && !command.payload.id && !command.payload.consumption.length && (!command.payload.expense || command.payload.expense.mode === "none");
  if (command.expected_version === undefined || command.expected_version > state.revision
    || command.expected_version < state.data_reset_revision! || (!creates && command.expected_version < state.lifestyle_revision!))
    throw new DomainError("version_conflict", "最新の記録を取得し、変更を確認してください", 409);
  const subscription = applySubscription(state, command, now);
  if (subscription) return subscription;
  guardSubscriptionPlan(life, command);
  const planning = applyMealPlanning(state, command, now, cmd => applyLifestyle(state, cmd, now, true)!);
  if (planning) return planning;
  guardMealPlanning(life, command);
  switch (command.kind) {
    case "cooking.save": {
      const { id, output, preserve_observed_stock: preserve = false, ...fields } = command.payload;
      actualDate(fields.date, state, now);
      for (const c of fields.consumption) if (find(life.products, c.product_id).kind === "prepared")
        throw new DomainError("cooking_link", "調理の原材料は通常の在庫から選んでください");
      const previous = id ? find(life.cooking!, id) : null;
      checkRetiredConsumption(life, fields.consumption, previous?.consumption);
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
    case "payment.plan.save": {
      const { id, ...fields } = command.payload;
      const prior = id ? find(life.payment_plans!, id) : null;
      if (prior?.settlement) throw new DomainError("payment_dependency", "手動精算済みの予定は、先に再開してから訂正してください", 409);
      const plan = { ...fields, id: id ?? randomUUID(), version: (prior?.version ?? 0) + 1, cancelled: prior?.cancelled ?? false };
      if (prior) { delete prior.legacy_zero; Object.assign(prior, plan); } else life.payment_plans!.push(plan);
      result.id = plan.id; break;
    }
    case "payment.plan.settle": {
      const plan = find(life.payment_plans!, command.payload.id), progress = paymentProgress(life, plan);
      if (progress.state !== "partial") throw new DomainError("payment_dependency", "一部支払の予定だけを手動精算できます", 409);
      plan.settlement = { reason: command.payload.reason, at: now.toISOString(), paid: progress.paid, shortfall: progress.remaining };
      plan.version++; result.id = plan.id; break;
    }
    case "payment.plan.cancel": case "payment.plan.reopen": case "payment.plan.delete": {
      const plan = find(life.payment_plans!, command.payload.id);
      if (plan.settlement && command.kind !== "payment.plan.reopen") throw new DomainError("payment_dependency", "手動精算済みの予定は、先に再開してください", 409);
      if (command.kind !== "payment.plan.reopen" && life.payment_matches!.some(m => m.plan_id === plan.id)) throw new DomainError("payment_dependency", `「${plan.title}」に充当があります。先に充当を取り消してください`, 409);
      if (command.kind === "payment.plan.delete") {
        life.payment_plans = life.payment_plans!.filter(p => p.id !== plan.id); state.deleted_ids.push(plan.id);
        for (const meal of life.meals) if (meal.payment_plan_id === plan.id) { meal.payment_plan_id = null; meal.version++; }
      } else { plan.cancelled = command.kind === "payment.plan.cancel"; delete plan.settlement; plan.version++; }
      result.id = plan.id; break;
    }
    case "payment.match": {
      for (const a of command.payload.allocations) if (find(life.payment_plans!, a.plan_id).settlement) throw new DomainError("payment_dependency", "手動精算済みの予定は、先に再開してください", 409);
      for (const allocation of command.payload.allocations) life.payment_matches!.push({ ...allocation, id: randomUUID(), version: 1 });
      break;
    }
    case "payment.unmatch": {
      const match = find(life.payment_matches!, command.payload.id);
      if (find(life.payment_plans!, match.plan_id).settlement) throw new DomainError("payment_dependency", "手動精算済みの予定は、先に再開してください", 409);
      life.payment_matches = life.payment_matches!.filter(m => m.id !== match.id); state.deleted_ids.push(match.id); result.id = match.id; break;
    }
    case "payment.record": {
      if (find(life.payment_plans!, command.payload.plan_id).settlement) throw new DomainError("payment_dependency", "手動精算済みの予定は、先に再開してください", 409);
      actualDate(command.payload.actual.date, state, now);
      const entry = { ...command.payload.actual, id: randomUUID(), version: 1, shopping_id: null, meal_id: null };
      life.expenses.push(entry); life.payment_matches!.push({ id: randomUUID(), version: 1, plan_id: command.payload.plan_id, transaction_id: entry.id, amount: command.payload.amount });
      result.id = entry.id; break;
    }
    case "account.save": {
      const { id, ...fields } = command.payload;
      const prior = id ? find(life.accounts!, id) : null;
      const account = { ...fields, id: id ?? randomUUID(), version: (prior?.version ?? 0) + 1 };
      if (prior) Object.assign(prior, account); else life.accounts!.push(account);
      result.id = account.id; break;
    }
    case "account.delete": {
      const account = find(life.accounts!, command.payload.id);
      if (life.expenses.some(e => e.account_id === account.id || e.destination_account_id === account.id)) throw new DomainError("account_dependency", "この口座を参照する取引があります。先に取引の口座を変更・削除してください", 409);
      life.accounts = life.accounts!.filter(a => a.id !== account.id); state.deleted_ids.push(account.id); paymentTombstones(life, new Set(state.deleted_ids)); result.id = account.id; break;
    }
    case "transaction.save": {
      const { id, ...fields } = command.payload;
      const prior = id ? find(life.expenses, id) : null;
      if (fields.status === "planned" && (fields.kind === "expense" || fields.kind === "transfer")) {
        if (prior) throw new DomainError("payment_dependency", "実績を予定へ書き換えられません。実績の影響を確認して取り消し、支払予定を別に登録してください", 409);
        const plan = { id: randomUUID(), version: 1, title: fields.title, due_on: fields.date, amount: fields.amount, kind: fields.kind, currency: "JPY" as const, category: fields.category, store: fields.store, source: fields.source, cancelled: false, proposed_transaction: proposedPayment({ ...fields, id: "", version: 0, shopping_id: null }) };
        life.payment_plans!.push(plan); result.id = plan.id; break;
      }
      if (fields.amount === 0 && (!prior || prior.amount !== 0)) throw new DomainError("invalid_input", "取引総額は正の整数で入力してください。既存の0円記録だけは0円のまま訂正できます");
      if (fields.status === "paid") actualDate(fields.date, state, now);
      if (prior?.shopping_id && (fields.kind !== "expense" || fields.status !== "paid" || fields.confirmation !== "confirmed")) throw new DomainError("purchase_link", "買い物から作成した支出の取消は買い物画面で行ってください", 409);
      if (prior?.meal_id && (fields.kind !== "expense" || fields.status !== prior.status || fields.confirmation !== "confirmed")) throw new DomainError("meal_link", "食事と同時作成した支出の確定・取消は食事画面で行ってください", 409);
      const entry = { ...fields, id: id ?? randomUUID(), version: (prior?.version ?? 0) + 1, shopping_id: prior?.shopping_id ?? null, meal_id: prior?.meal_id ?? null };
      if (prior) Object.assign(prior, entry); else life.expenses.push(entry);
      if (fields.status === "cancelled") unlinkExpense(life, entry.id);
      result.id = entry.id; break;
    }
    case "transaction.confirm": case "transaction.cancel": case "transaction.delete": {
      const e = find(life.expenses, command.payload.id);
      if (e.shopping_id) throw new DomainError("purchase_link", "買い物画面で取消してください", 409);
      if (e.meal_id) throw new DomainError("meal_link", "食事画面で確定・取消してください", 409);
      if (command.kind === "transaction.confirm") {
        if (e.status === "paid" && e.confirmation === "confirmed") throw new DomainError("invalid_transition", "確認済みの実績です", 409);
        if (e.status === "cancelled") throw new DomainError("invalid_transition", "取り消した取引は編集して再登録してください", 409);
        actualDate(e.date, state, now); e.status = "paid"; e.confirmation = "confirmed"; e.version++;
      } else if (command.kind === "transaction.cancel") {
        if (e.status === "cancelled") throw new DomainError("invalid_transition", "取り消し済みです", 409);
        assertNoRefunds(life, e.id); unlinkExpense(life, e.id); e.status = "cancelled"; e.version++;
      } else {
        assertNoRefunds(life, e.id); unlinkExpense(life, e.id); life.expenses = life.expenses.filter(t => t.id !== e.id); state.deleted_ids.push(e.id);
      }
      result.id = e.id; break;
    }
    case "meal.save": {
      const { id, expense: payment, preserve_observed_stock: preserve = false, ...fields } = command.payload;
      const previous = id ? find(life.meals, id) : null;
      checkRetiredConsumption(life, fields.consumption, previous && !(previous.status === "planned" && fields.status === "eaten") ? previous.consumption : []);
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
      const meal: Meal = { ...(previous ? { template_id: previous.template_id, template_snapshot: previous.template_snapshot, servings: previous.servings, preparation_id: previous.preparation_id, demand_id: previous.demand_id } : {}), ...fields, ...(fields.serving_context === undefined && previous?.serving_context !== undefined ? { serving_context: previous.serving_context } : {}), nutrition: { ...fields.nutrition,
        fat_g: fields.nutrition.fat_g === undefined ? previous?.nutrition.fat_g ?? null : fields.nutrition.fat_g,
        carbohydrate_g: fields.nutrition.carbohydrate_g === undefined ? previous?.nutrition.carbohydrate_g ?? null : fields.nutrition.carbohydrate_g },
        id: id ?? randomUUID(), version: (previous?.version ?? 0) + 1, expense_id: previous?.expense_id ?? null, payment_plan_id: previous?.payment_plan_id ?? null };
      if (Object.entries(meal.nutrition).some(([key, value]) => key !== "basis" && value !== null) && !meal.nutrition.basis.trim())
        throw new DomainError("invalid_input", "記録した栄養値には出所・根拠が必要です");
      const formerExpense = life.expenses.find(e => e.id === meal.expense_id);
      if (payment?.mode === "save") {
        const { mode: _mode, ...expenseFields } = payment;
        if (meal.status === "eaten") actualDate(expenseFields.date, state, now);
        if (meal.status === "planned") {
          if (formerExpense?.meal_id === meal.id) syncMealExpense(state, meal, now);
          const priorPlan = life.payment_plans!.find(p => p.id === meal.payment_plan_id);
          if (expenseFields.amount <= 0 && !priorPlan?.legacy_zero) throw new DomainError("invalid_input", "新しい食事の支払予定は正の整数で入力してください");
          const plan = { id: priorPlan?.id ?? randomUUID(), version: (priorPlan?.version ?? 0) + 1, title: expenseFields.title, due_on: expenseFields.date, amount: expenseFields.amount, kind: "expense" as const, currency: "JPY" as const, category: expenseFields.category, store: expenseFields.store, source: priorPlan?.source ?? "manual", cancelled: priorPlan?.cancelled ?? false, ...(expenseFields.amount === 0 && priorPlan?.legacy_zero ? { legacy_zero: true as const } : {}) };
          // The meal form resubmits its plan; only an actual change to a settled plan requires reopening first.
          if (priorPlan?.settlement && (["title", "due_on", "amount", "category", "store"] as const).some(k => priorPlan[k] !== plan[k])) throw new DomainError("payment_dependency", "手動精算済みの予定は、先に再開してから訂正してください", 409);
          if (priorPlan) { if (plan.amount > 0) delete priorPlan.legacy_zero; Object.assign(priorPlan, plan); } else life.payment_plans!.push(plan);
          meal.payment_plan_id = plan.id; meal.expense_id = null;
        } else {
          const priorPlan = life.payment_plans!.find(p => p.id === meal.payment_plan_id);
          if (priorPlan?.settlement && formerExpense?.meal_id !== meal.id) throw settledMealPlan(priorPlan);
          if (priorPlan?.legacy_zero && expenseFields.amount === 0 && !formerExpense) {
            // Preserve the old no-payment-needed fact, never synthesize a zero actual or match.
            syncMealExpense(state, meal, now);
          } else {
            // Corrections update the managed actual rather than recording another charge.
            const managed = formerExpense?.meal_id === meal.id ? formerExpense : null;
            const expense = { ...expenseFields, id: managed?.id ?? randomUUID(), version: (managed?.version ?? 0) + 1, status: "paid" as const, shopping_id: null, meal_id: meal.id };
            if (managed) Object.assign(managed, expense, { allocations: managed.amount === expense.amount && managed.category === expense.category ? managed.allocations : [{ category: expense.category, amount: expense.amount }] }); else life.expenses.push(expense);
            meal.expense_id = expense.id;
            if (!managed && priorPlan) life.payment_matches!.push({ id: randomUUID(), version: 1, plan_id: priorPlan.id, transaction_id: expense.id, amount: expense.amount });
          }
        }
      } else if (payment) {
        const linked = payment.mode === "link" ? find(life.expenses, payment.id) : null;
        if (linked && (linked.kind !== "expense" || linked.status === "cancelled")) throw new DomainError("meal_link", "有効な支出だけを食事へリンクできます", 409);
        meal.expense_id = linked?.id ?? null;
        meal.payment_plan_id = null;
      }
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
        for (const item of meal.consumption) requireActive(find(life.products, item.product_id));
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
    case "product.retire": case "product.resume": {
      const product = find(life.products, command.payload.id), usage_state = command.kind === "product.retire" ? "retired" : "active";
      if (product.usage_state === usage_state) throw new DomainError("invalid_transition", "商品の使用状態は既に変更済みです", 409);
      product.usage_state = usage_state; product.version++; result.id = product.id; break;
    }
    case "product.purge": {
      const product = find(life.products, command.payload.id), impacts = productImpacts(life, product.id);
      if (impacts.length) throw new DomainError("product_dependency", `${impacts.join("、")}から参照されています。食事・買い物・定番・補充規則・献立条件の関連を外し、調理は訂正経路を確認してください。履歴を残す場合は使用終了を選べます`, 409);
      life.products = life.products.filter(item => item.id !== product.id);
      life.stock_events = life.stock_events.filter(event => event.product_id !== product.id);
      state.deleted_ids = [...new Set([...state.deleted_ids, product.id])];
      // The core journal has no lifestyle snapshots; remove any typed references nonetheless.
      state.journal = state.journal.filter(entry => !entry.refs.some(ref => ref.endsWith(`:${product.id}`)) && !Object.values(entry.before).some(item => item?.id === product.id));
      result.id = product.id; break;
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
        Object.assign(product, fields, { quantity_level, expiry_uncertain: fields.expiry === null || (fields.expiry_uncertain ?? (fields.expiry === product.expiry ? product.expiry_uncertain : false)) });
        result.id = id;
      } else {
        const product: Product = { ...fields, id: randomUUID(), version: 0, kind: "ingredient", expiry_uncertain: fields.expiry === null || (fields.expiry_uncertain ?? false), confirmed_at: now.toISOString() };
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
      if (!id && fields.status === "planned") {
        if (fields.amount <= 0) throw new DomainError("invalid_input", "新しい支払予定は正の整数で入力してください");
        const plan = { id: randomUUID(), version: 1, title: fields.title, due_on: fields.date, amount: fields.amount, kind: "expense" as const, currency: "JPY" as const, category: fields.category, store: fields.store, source: "manual", cancelled: false };
        life.payment_plans!.push(plan); result.id = plan.id; break;
      }
      if (id) {
        const expense = find(life.expenses, id);
        if (fields.amount === 0 && expense.amount !== 0) throw new DomainError("invalid_input", "取引総額は正の整数で入力してください。既存の0円記録だけは0円のまま訂正できます");
        if (expense.kind !== "expense") throw new DomainError("invalid_input", "収入・返金・振替は取引の編集を使ってください");
        if (expense.shopping_id && fields.status !== "paid") throw new DomainError("purchase_link", "購入済みの支出は買い物画面から取り消してください", 409);
        if (expense.meal_id && fields.status !== expense.status) throw new DomainError("meal_link", "食事と同時作成した支出の確定・取消は食事画面で行ってください", 409);
        if (fields.status === "planned") throw new DomainError("payment_dependency", "実績を予定へ書き換えられません。支払予定を別に登録してください", 409);
        Object.assign(expense, fields, { allocations: expense.amount === fields.amount && expense.category === fields.category ? expense.allocations : [{ category: fields.category, amount: fields.amount }] }); expense.version++; result.id = id;
      } else { const expense = { ...fields, id: randomUUID(), version: 1, shopping_id: null, meal_id: null }; life.expenses.push(expense); result.id = expense.id; }
      break;
    }
    case "expense.pay": case "expense.delete": {
      if (command.kind === "expense.pay") throw new DomainError("payment_confirmation_required", "支払予定の「実績を記録して充当」で日付・金額・口座と本人確認を入力してください", 409);
      const expense = find(life.expenses, command.payload.id);
      if (expense.kind !== "expense") throw new DomainError("invalid_input", "収入・返金・振替は取引の操作を使ってください");
      if (expense.shopping_id) throw new DomainError("purchase_link", "購入済みの支出は買い物画面から取り消してください", 409);
      if (expense.meal_id) throw new DomainError("meal_link", "食事と同時作成した支出です。食事画面で取消・削除するか、先にリンクを外してください", 409);
      assertNoRefunds(life, expense.id); unlinkExpense(life, expense.id); life.expenses = life.expenses.filter(e => e.id !== expense.id); state.deleted_ids.push(expense.id);
      result.id = expense.id; break;
    }
    case "shopping.add": {
      requireActive(find(life.products, command.payload.product_id));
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
      requireActive(product);
      const expense = { id: randomUUID(), version: 1, title: product.name, date, amount, category, store, status: "paid" as const, shopping_id: item.id, meal_id: null };
      const incomingExpiry = command.payload.expiry ?? null, expiry_before = product.expiry, expiry_uncertain_before = product.expiry_uncertain ?? product.expiry === null;
      // Confirmed-empty stock, numeric 0 or the coarse "none" level, takes the purchase's expiry instead of keeping a stale earlier date.
      if (product.quantity === 0 || product.quantity === null && product.quantity_level === "none") { product.expiry = incomingExpiry; product.expiry_uncertain = incomingExpiry === null; }
      else { product.expiry = [product.expiry, incomingExpiry].filter((d): d is string => d !== null).sort()[0] ?? null; product.expiry_uncertain = product.expiry_uncertain || incomingExpiry === null; }
      movement(life, product, item.quantity, "purchase", item.id, now, undefined, { expiry_before, expiry_uncertain_before, expiry_after: product.expiry, expiry_uncertain_after: product.expiry_uncertain, purchase_expiry: incomingExpiry, purchase_expiry_replaced: product.quantity === 0 || product.quantity === null && product.quantity_level === "none" });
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
        const expiry_before = product.expiry, expiry_uncertain_before = product.expiry_uncertain ?? product.expiry === null;
        revertPurchaseExpiry(life, product, item.id);
        movement(life, product, hasObservation ? 0 : -item.quantity, "reverse", item.id, now, undefined, { expiry_before, expiry_uncertain_before, expiry_after: product.expiry, expiry_uncertain_after: product.expiry_uncertain, ...(observation_id ? { observation_id } : {}) });
        assertNoRefunds(life, item.expense_id!); unlinkExpense(life, item.expense_id!);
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
  if (!internal) { afterManualMealChange(life, state.deleted_ids); validateMealPlanning(life); }
  syncHistoricalSubscriptionPlan(life, command, now);
  normalizeFinance(life); validateSubscriptions(life); validatePayments(life); validateFinance(life);
  return result;
}

/** Validate portable cross-domain links, including history-derived stock balances. */
export function validateLifestyle(life: Lifestyle) {
  validateMealPlanning(life);
  validateFinance(life, true);
  validatePayments(life, true);
  validateSubscriptions(life, true);
  const fail = () => { throw new DomainError("invalid_backup", "食事・在庫・支出の関連または数量が不正です"); };
  const cooking = life.cooking ?? [];
  const ids = [...life.meals, ...life.products, ...life.expenses, ...life.shopping, ...life.stock_events, ...(life.accounts ?? []), ...(life.payment_plans ?? []), ...(life.payment_matches ?? []), ...cooking].map(i => i.id);
  if (new Set(ids).size !== ids.length || new Set(life.budgets.map(b => b.month)).size !== life.budgets.length) fail();
  const products = new Map(life.products.map(p => [p.id, p]));
  const meals = new Map(life.meals.map(m => [m.id, m]));
  const expenses = new Map(life.expenses.map(e => [e.id, e]));
  const shopping = new Map(life.shopping.map(item => [item.id, item]));
  const preparations = new Map(cooking.map(p => [p.id, p]));
  const byOutput = new Map(cooking.map(p => [p.output_id, p]));
  const outputs = new Set<string>();
  for (const preparation of cooking) {
    if (outputs.has(preparation.output_id) || products.get(preparation.output_id)?.kind !== "prepared" || preparation.consumption.some(c => !products.has(c.product_id) || products.get(c.product_id)?.kind === "prepared")) fail();
    outputs.add(preparation.output_id);
  }
  for (const p of life.products) if (p.kind === "prepared" && !outputs.has(p.id)) fail();
  const linked = new Set<string>();
  for (const meal of life.meals) if (meal.expense_id) {
    if (linked.has(meal.expense_id) || !expenses.has(meal.expense_id)) fail();
    linked.add(meal.expense_id);
  }
  for (const expense of life.expenses) if (expense.meal_id) {
    const meal = meals.get(expense.meal_id);
    if (expense.shopping_id || !meal || meal.expense_id !== expense.id || expense.status !== (meal.status === "eaten" ? "paid" : "planned")) fail();
  }
  for (const meal of life.meals) {
    if (meal.consumption.some(c => !products.has(c.product_id))) fail();
    const consumed = new Set(meal.consumption.map(c => c.product_id));
    for (const c of meal.consumption) if (byOutput.get(c.product_id)?.consumption.some(input => consumed.has(input.product_id))) fail();
  }
  const needed = new Set<string>();
  for (const item of life.shopping) {
    if (!products.has(item.product_id) || products.get(item.product_id)?.kind === "prepared") fail();
    if (item.status === "needed") { if (item.expense_id || needed.has(item.product_id)) fail(); needed.add(item.product_id); }
    else { const expense = item.expense_id ? expenses.get(item.expense_id) : undefined; if (!expense || expense.shopping_id !== item.id || expense.status !== "paid") fail(); }
  }
  for (const expense of life.expenses) if (expense.shopping_id) { const item = shopping.get(expense.shopping_id); if (!item || item.expense_id !== expense.id || item.status !== "purchased") fail(); }
  const balances = new Map<string, number | null>();
  const levels = new Map<string, Product["quantity_level"]>(), priorMovements = new Map<string, PriorMovement>();
  const activeMovements = new Map<string, StockEvent>();
  const observations = new Map<string, StockEvent>();
  const eventOrder = new Map(life.stock_events.map((e, i) => [e.id, i]));
  const events = new Map(life.stock_events.map(e => [e.id, e]));
  const discardReversals = new Map<string, number>();
  for (const event of life.stock_events) if (event.kind === "discard_reverse" && event.ref) discardReversals.set(event.ref, (discardReversals.get(event.ref) ?? 0) + 1);
  for (const event of life.stock_events) {
    if (!products.has(event.product_id)) fail();
    if (event.correction_origin && (event.kind !== "reverse" || event.context !== "cooking")) fail();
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
      const prior = event.ref ? events.get(event.ref) : undefined;
      if (!prior || prior.kind !== "discard" || prior.product_id !== event.product_id || eventOrder.get(prior.id)! >= eventOrder.get(event.id)! ||
        discardReversals.get(event.ref!) !== 1 ||
        (event.observation_id ? eventOrder.get(event.observation_id)! <= eventOrder.get(prior.id)! : event.delta !== -prior.delta!)) fail();
    } else if (event.kind === "consume" || event.kind === "purchase" || event.kind === "produce") {
      if (!event.ref || event.delta === null || activeMovements.has(key)) fail();
      if (event.kind === "consume" && (event.observation_id ? !event.quantity : event.delta! >= 0 || (event.quantity !== undefined && event.quantity !== -event.delta!))) fail();
      if (event.kind === "purchase" && (event.delta! <= 0 || event.observation_id)) fail();
      if (event.kind === "produce" && (event.observation_id ? !event.quantity : event.delta! <= 0 || event.quantity !== event.delta)) fail();
      activeMovements.set(key, event);
    } else if (event.kind === "reverse") {
      const original = activeMovements.get(key);
      if (event.correction_origin && (original?.kind !== "consume" || original.context !== "cooking" || preparations.has(event.ref!))) fail();
      if (!event.ref || !original || original.delta === null || (!event.observation_id && event.delta !== -original.delta)) fail();
      if (event.expiry_before !== undefined && original?.kind !== "purchase") fail();
      if (event.observation_id && original && eventOrder.get(event.observation_id)! <= eventOrder.get(original.id)!) fail();
      activeMovements.delete(key);
    }
    if (event.kind !== "adjust") {
      if (!balances.has(event.product_id) || event.delta === null) fail();
      const previous = balances.get(event.product_id);
      if ((previous === null ? null : round(previous! + event.delta!)) !== event.balance) fail();
    }
    balances.set(event.product_id, event.balance);
    const previousLevel = levels.get(event.product_id) ?? "unknown", recorded = event.quantity_level ?? "unknown";
    // Backups written before a cancelling reverse restored the level still record the plain rule.
    const plainLevel = stockLevelAfter(previousLevel, event), expectedLevel = levelAfter(previousLevel, priorMovements.get(event.product_id), event);
    if (recorded !== expectedLevel && recorded !== plainLevel || event.balance !== null && recorded !== "unknown") fail();
    levels.set(event.product_id, recorded); priorMovements.set(event.product_id, { event, levelBefore: previousLevel });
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
    const meal = meals.get(event.ref!), preparation = preparations.get(event.ref!), item = shopping.get(event.ref!);
    // Each consumption list is schema-bounded to 50; no scan over whole record collections.
    if (event.kind === "consume" && !(meal?.status === "eaten" && meal.consumption.some(c => c.product_id === event.product_id)) && !preparation?.consumption.some(c => c.product_id === event.product_id)) fail();
    if (event.kind === "purchase" && !(item?.status === "purchased" && item.product_id === event.product_id)) fail();
    if (event.kind === "produce" && preparation?.output_id !== event.product_id) fail();
  }
}

export function applyLifestyleTombstones(life: Lifestyle, deleted: Set<string>, now: Date) {
  const removedRefs = new Set(life.meals.filter(m => deleted.has(m.id)).map(m => m.id));
  const removedCooking = new Set<string>(), removedOutputs = new Set<string>();
  for (const p of life.cooking ?? []) {
    if (!deleted.has(p.id) && (deleted.has(p.output_id) || p.consumption.some(item => deleted.has(item.product_id))))
      throw new DomainError("invalid_backup", `調理「${p.title}」に完全削除した商品の参照があります。調理の原材料・調理済み品の関連を訂正した新しいバックアップを選んでください`);
    if (deleted.has(p.id)) { removedRefs.add(p.id); removedCooking.add(p.id); removedOutputs.add(p.output_id); }
  }
  const removedProducts = new Set([...removedOutputs, ...life.products.filter(product => deleted.has(product.id)).map(product => product.id)]);
  const productShopping = new Set(life.shopping.filter(item => removedProducts.has(item.product_id)).map(item => item.id));
  for (const id of productShopping) removedRefs.add(id);
  life.cooking = (life.cooking ?? []).filter(p => !removedCooking.has(p.id));
  life.products = life.products.filter(p => !removedProducts.has(p.id));
  for (const s of life.shopping) if (deleted.has(s.id) || (s.expense_id && deleted.has(s.expense_id))) removedRefs.add(s.id);
  life.meals = life.meals.filter(m => !deleted.has(m.id));
  for (const meal of life.meals) {
    const consumption = meal.consumption.filter(c => !removedProducts.has(c.product_id));
    if (consumption.length !== meal.consumption.length) { meal.consumption = consumption; meal.version++; }
  }
  life.expenses = life.expenses.filter(e => !deleted.has(e.id));
  // Purging a product removes stock provenance, never an independent payment fact.
  for (const expense of life.expenses) if (expense.shopping_id && productShopping.has(expense.shopping_id)) { expense.shopping_id = null; expense.version++; }
  // Detach facts from deleted provenance; never resurrect a prepared output.
  for (const expense of life.expenses) if (expense.meal_id && deleted.has(expense.meal_id)) { expense.meal_id = null; expense.version++; }
  life.shopping = life.shopping.filter(s => !deleted.has(s.id) && !productShopping.has(s.id));
  const expenses = new Set(life.expenses.map(e => e.id));
  for (const item of life.shopping) if (item.expense_id && !expenses.has(item.expense_id)) { item.expense_id = null; item.status = "needed"; item.version++; }
  const shopping = new Set(life.shopping.map(item => item.id));
  life.expenses = life.expenses.filter(e => !e.shopping_id || shopping.has(e.shopping_id));
  const remainingExpenses = new Set(life.expenses.map(e => e.id));
  for (const meal of life.meals) if (meal.expense_id && !remainingExpenses.has(meal.expense_id)) { meal.expense_id = null; meal.version++; }
  financeTombstones(life, deleted);
  paymentTombstones(life, deleted);
  subscriptionTombstones(life, deleted, now);
  // Replay each affected product once while all provenance remains available.
  for (const product of life.products) {
    const purchase = life.stock_events.findLast(e => e.product_id === product.id && e.kind === "purchase" && removedRefs.has(e.ref!));
    if (purchase) revertPurchaseExpiry(life, product, purchase.ref!, removedRefs);
  }
  // Correction-deletion retains ingredient arithmetic evidence. Meal/purchase
  // tombstones remove their effects; deleted prepared outputs remove all events.
  life.stock_events = life.stock_events.filter(e => !removedProducts.has(e.product_id) && (!e.ref || !removedRefs.has(e.ref) || removedCooking.has(e.ref)));
  const balances = new Map<string, number | null>(), levels = new Map<string, StockLevel>(), priorMovements = new Map<string, PriorMovement>();
  const activeCookingInputs = new Map<string, { event: StockEvent; index: number }>();
  const observations = new Map<string, { event: StockEvent; index: number }>();
  for (const [index, event] of life.stock_events.entries()) {
    const before = balances.get(event.product_id);
    if (event.kind === "adjust") {
      event.delta = before == null || event.balance === null ? null : round(event.balance - before);
      observations.set(event.product_id, { event, index });
    } else {
      if (before === undefined || event.delta === null) throw new DomainError("invalid_backup", "取消済みの入出庫を整合させられません");
      event.balance = before === null ? null : round(before + event.delta);
      if (event.balance !== null && (event.balance < 0 || event.balance > 1_000_000))
        throw new DomainError("invalid_backup", "取消済みの入出庫に後続の消費があります。新しいバックアップを選んでください");
    }
    const previousLevel = levels.get(event.product_id) ?? "unknown";
    event.quantity_level = levelAfter(previousLevel, priorMovements.get(event.product_id), event);
    balances.set(event.product_id, event.balance); levels.set(event.product_id, event.quantity_level); priorMovements.set(event.product_id, { event, levelBefore: previousLevel });
    if (event.ref && removedCooking.has(event.ref)) {
      const key = `${event.ref}:${event.product_id}`;
      if (event.kind === "consume") activeCookingInputs.set(key, { event, index });
      else if (event.kind === "reverse") activeCookingInputs.delete(key);
    }
  }
  const products = new Map(life.products.map(p => [p.id, p]));
  for (const { event: original, index } of activeCookingInputs.values()) {
    const product = products.get(original.product_id)!;
    const observation = observations.get(product.id);
    const anchored = !!original.observation_id || !!observation && observation.index > index;
    const delta = anchored ? 0 : -original.delta!;
    const before = balances.get(product.id)!;
    const balance = before === null ? null : round(before + delta);
    if (balance !== null && (balance < 0 || balance > 1_000_000)) throw new DomainError("invalid_backup", "削除した調理の補償後の在庫を確認してください");
    const correction: StockEvent = { id: randomUUID(), product_id: product.id, at: now.toISOString(), kind: "reverse", delta, balance, ref: original.ref, context: "cooking", correction_origin: "restore_deleted_cooking", unit: product.unit,
      ...(anchored && original.delta !== 0 ? { observation_id: observation!.event.id } : {}) };
    const previousLevel = levels.get(product.id) ?? "unknown";
    correction.quantity_level = levelAfter(previousLevel, priorMovements.get(product.id), correction);
    life.stock_events.push(correction); balances.set(product.id, balance); levels.set(product.id, correction.quantity_level); priorMovements.set(product.id, { event: correction, levelBefore: previousLevel });
  }
  for (const product of life.products) {
    const balance = balances.get(product.id), level = levels.get(product.id) ?? "unknown";
    if (balance === undefined) throw new DomainError("invalid_backup", "在庫の確認履歴がありません");
    if (product.quantity !== balance || product.quantity_level !== level) { product.quantity = balance; product.quantity_level = level; product.version++; }
  }
  applyMealPlanningTombstones(life, deleted);
  validateLifestyle(life);
}
