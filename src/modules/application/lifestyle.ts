import { randomUUID } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import { emptyLifestyle, emptyNutritionTargets, type Lifestyle, type Meal, type Product, type StockEvent } from "../../contracts/lifestyle";
import { localDate } from "../rules";
import type { ValidatedCommand } from "./commands";
import { assertNoRefunds, financeTombstones, normalizeFinance, validateFinance } from "./finance";
import { normalizePayments, paymentTombstones, proposedPayment, validatePayments } from "./payments";
import { paymentProgress } from "../../contracts/payments";

export function ensureLifestyle(state: AppState) {
  state.lifestyle ??= emptyLifestyle();
  normalizeMealExpenses(state.lifestyle);
  normalizeNutrition(state.lifestyle);
  normalizeFinance(state.lifestyle);
  normalizePayments(state.lifestyle);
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
export const isLifestyleCommand = (kind: string) => /^(meal|product|expense|shopping|budget|nutrition|account|transaction|payment)\./.test(kind);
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
  const plan = life.payment_plans!.find(p => p.id === meal.payment_plan_id);
  if (!expense) {
    if (!remove && meal.status === "eaten" && plan) {
      if (plan.cancelled) throw new DomainError("payment_dependency", `「${plan.title}」は取り消した予定です。予定を再開するか食事の予定リンクを外してください`, 409);
      if (plan.legacy_zero) return;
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
function movement(life: Lifestyle, product: Product, delta: number | null, kind: StockEvent["kind"], ref: string | null, now: Date, balance?: number | null, evidence: Pick<StockEvent, "quantity" | "observation_id"> = {}) {
  const next = balance !== undefined ? balance : product.quantity === null || delta === null ? null : round(product.quantity + delta);
  if (next !== null && (next < 0 || next > 1_000_000)) throw new DomainError("stock_conflict", `「${product.name}」の在庫量を確認してください`, 409);
  product.quantity = next; product.version++;
  if (delta !== 0 || balance !== undefined) product.confirmed_at = now.toISOString();
  life.stock_events.push({ id: randomUUID(), product_id: product.id, at: now.toISOString(), kind, delta, balance: next, ref, ...evidence });
}
function consume(life: Lifestyle, meal: Meal, direction: 1 | -1, now: Date, preserve = false, anchored = new Set<string>()) {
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
    else if (product.quantity === null) throw new DomainError("unknown_stock", `「${product.name}」の現在量を確認してから食事を確定してください`);
    movement(life, product, delta, direction === -1 ? "consume" : "reverse", meal.id, now, undefined, { quantity: c.quantity, ...(observation_id ? { observation_id } : {}) });
  }
}
function stockDependency(product: Product) { return new DomainError("stock_dependency", `「${product.name}」は後から現在量を確認しています。「確認済み在庫を保って訂正」を選ぶと現在量を変えずに訂正できます`, 409); }
function laterObservation(life: Lifestyle, product: Product, ref: string) {
  const events = life.stock_events.filter(e => e.product_id === product.id);
  const last = events.findLastIndex(e => e.ref === ref && (e.kind === "consume" || e.kind === "purchase"));
  if (last < 0) throw new DomainError("stock_dependency", "入出庫の履歴がありません", 409);
  return Boolean(events[last].observation_id) || (events[last].delta !== 0 && events.slice(last + 1).some(e => e.kind === "adjust"));
}
export function applyLifestyle(state: AppState, command: ValidatedCommand, now: Date): CommandResult | null {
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
  switch (command.kind) {
    case "payment.plan.save": {
      const { id, ...fields } = command.payload;
      const prior = id ? find(life.payment_plans!, id) : null;
      const plan = { ...fields, id: id ?? randomUUID(), version: (prior?.version ?? 0) + 1, cancelled: prior?.cancelled ?? false };
      if (prior) { delete prior.legacy_zero; Object.assign(prior, plan); } else life.payment_plans!.push(plan);
      result.id = plan.id; break;
    }
    case "payment.plan.cancel": case "payment.plan.reopen": case "payment.plan.delete": {
      const plan = find(life.payment_plans!, command.payload.id);
      if (command.kind !== "payment.plan.reopen" && life.payment_matches!.some(m => m.plan_id === plan.id)) throw new DomainError("payment_dependency", `「${plan.title}」に充当があります。先に充当を取り消してください`, 409);
      if (command.kind === "payment.plan.delete") {
        life.payment_plans = life.payment_plans!.filter(p => p.id !== plan.id); state.deleted_ids.push(plan.id);
        for (const meal of life.meals) if (meal.payment_plan_id === plan.id) { meal.payment_plan_id = null; meal.version++; }
      } else { plan.cancelled = command.kind === "payment.plan.cancel"; plan.version++; }
      result.id = plan.id; break;
    }
    case "payment.match": {
      for (const allocation of command.payload.allocations) life.payment_matches!.push({ ...allocation, id: randomUUID(), version: 1 });
      break;
    }
    case "payment.unmatch": {
      const match = find(life.payment_matches!, command.payload.id);
      life.payment_matches = life.payment_matches!.filter(m => m.id !== match.id); state.deleted_ids.push(match.id); result.id = match.id; break;
    }
    case "payment.record": {
      find(life.payment_plans!, command.payload.plan_id);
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
      if (fields.status === "eaten") actualDate(fields.date, state, now);
      for (const c of fields.consumption) find(life.products, c.product_id);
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
          if (priorPlan) { if (plan.amount > 0) delete priorPlan.legacy_zero; Object.assign(priorPlan, plan); } else life.payment_plans!.push(plan);
          meal.payment_plan_id = plan.id; meal.expense_id = null;
        } else {
          const priorPlan = life.payment_plans!.find(p => p.id === meal.payment_plan_id);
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
        if (product.unit !== fields.unit && (life.meals.some(m => m.consumption.some(c => c.product_id === id)) || life.shopping.some(s => s.product_id === id)))
          throw new DomainError("unit_conflict", "食事や買い物で使った単位は変更できません。別の商品として追加してください", 409);
        const delta = product.quantity === null || fields.quantity === null ? null : round(fields.quantity - product.quantity);
        if (observe_stock || product.quantity !== fields.quantity || product.unit !== fields.unit) movement(life, product, delta, "adjust", null, now, fields.quantity);
        else product.version++;
        Object.assign(product, fields);
        result.id = id;
      } else {
        const product: Product = { ...fields, id: randomUUID(), version: 0, confirmed_at: now.toISOString() };
        life.products.push(product); movement(life, product, null, "adjust", null, now, fields.quantity); result.id = product.id;
      }
      break;
    }
    case "product.discard": {
      const product = find(life.products, command.payload.id);
      if (product.quantity === null) throw new DomainError("unknown_stock", "現在の在庫量を確認してください");
      movement(life, product, -command.payload.quantity, "discard", null, now); result.id = product.id; break;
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
      find(life.products, command.payload.product_id);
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
  normalizeFinance(life); validatePayments(life); validateFinance(life);
  return result;
}

/** Validate portable cross-domain links, including history-derived stock balances. */
export function validateLifestyle(life: Lifestyle) {
  validateFinance(life, true);
  validatePayments(life, true);
  const fail = () => { throw new DomainError("invalid_backup", "食事・在庫・支出の関連または数量が不正です"); };
  const ids = [...life.meals, ...life.products, ...life.expenses, ...life.shopping, ...life.stock_events, ...(life.accounts ?? []), ...(life.payment_plans ?? []), ...(life.payment_matches ?? [])].map(i => i.id);
  if (new Set(ids).size !== ids.length || new Set(life.budgets.map(b => b.month)).size !== life.budgets.length) fail();
  const products = new Map(life.products.map(p => [p.id, p]));
  const linked = new Set<string>();
  for (const meal of life.meals) if (meal.expense_id) {
    if (linked.has(meal.expense_id) || !life.expenses.some(e => e.id === meal.expense_id)) fail();
    linked.add(meal.expense_id);
  }
  for (const expense of life.expenses) if (expense.meal_id) {
    const meal = life.meals.find(m => m.id === expense.meal_id);
    if (expense.shopping_id || !meal || meal.expense_id !== expense.id || expense.status !== (meal.status === "eaten" ? "paid" : "planned")) fail();
  }
  for (const meal of life.meals) if (meal.consumption.some(c => !products.has(c.product_id))) fail();
  const needed = new Set<string>();
  for (const item of life.shopping) {
    if (!products.has(item.product_id)) fail();
    if (item.status === "needed") { if (item.expense_id || needed.has(item.product_id)) fail(); needed.add(item.product_id); }
    else if (!life.expenses.some(e => e.id === item.expense_id && e.shopping_id === item.id && e.status === "paid")) fail();
  }
  for (const expense of life.expenses) if (expense.shopping_id && !life.shopping.some(s => s.id === expense.shopping_id && s.expense_id === expense.id && s.status === "purchased")) fail();
  const balances = new Map<string, number | null>();
  const activeMovements = new Map<string, StockEvent>();
  const observations = new Map<string, StockEvent>();
  const eventOrder = new Map(life.stock_events.map((e, i) => [e.id, i]));
  for (const event of life.stock_events) {
    if (!products.has(event.product_id)) fail();
    if (event.observation_id) {
      const anchor = observations.get(event.observation_id);
      if (!anchor || anchor.product_id !== event.product_id || event.delta !== 0 || !["consume", "reverse"].includes(event.kind)) fail();
    }
    const key = `${event.ref}:${event.product_id}`;
    if (event.kind === "adjust") {
      if (event.ref || event.observation_id) fail();
      observations.set(event.id, event);
    } else if (event.kind === "discard") {
      if (event.ref || event.delta === null || event.delta >= 0 || event.observation_id) fail();
    } else if (event.kind === "consume" || event.kind === "purchase") {
      if (!event.ref || event.delta === null || activeMovements.has(key)) fail();
      if (event.kind === "consume" && (event.observation_id ? !event.quantity : event.delta! >= 0 || (event.quantity !== undefined && event.quantity !== -event.delta!))) fail();
      if (event.kind === "purchase" && (event.delta! <= 0 || event.observation_id)) fail();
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
  }
  for (const product of life.products) if (!balances.has(product.id) || balances.get(product.id) !== product.quantity) fail();
  for (const meal of life.meals) if (meal.status === "eaten") for (const c of meal.consumption) {
    const event = activeMovements.get(`${meal.id}:${c.product_id}`);
    if (!event || event.kind !== "consume" || (event.quantity ?? -event.delta!) !== c.quantity) fail();
  }
  for (const item of life.shopping) if (item.status === "purchased") {
    const event = activeMovements.get(`${item.id}:${item.product_id}`);
    if (!event || event.kind !== "purchase" || event.delta !== item.quantity) fail();
  }
  for (const event of activeMovements.values()) {
    if (event.kind === "consume" && !life.meals.some(m => m.id === event.ref && m.status === "eaten" && m.consumption.some(c => c.product_id === event.product_id))) fail();
    if (event.kind === "purchase" && !life.shopping.some(s => s.id === event.ref && s.status === "purchased" && s.product_id === event.product_id)) fail();
  }
}

export function applyLifestyleTombstones(life: Lifestyle, deleted: Set<string>) {
  const removedRefs = new Set(life.meals.filter(m => deleted.has(m.id)).map(m => m.id));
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
  financeTombstones(life, deleted);
  paymentTombstones(life, deleted);
  // A tombstoned actual must not leave its inventory effect behind. Replay the
  // remaining movements, respecting later absolute observations as new anchors.
  life.stock_events = life.stock_events.filter(e => !e.ref || !removedRefs.has(e.ref));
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
  }
  validateLifestyle(life);
}
