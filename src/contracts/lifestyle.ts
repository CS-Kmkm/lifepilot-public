import type { Subscription } from "./subscriptions";
import type { MealTemplate, PlanningPreferences, MealTradeoff, ReplenishmentRule, MealProposal, MealPreparation, TemplateSnapshot } from "./meal-planning";
export const mealSources = { home: "自炊", restaurant: "外食", convenience: "便利食品", other: "その他" } as const;
export const mealSlots = { breakfast: "朝食", lunch: "昼食", dinner: "夕食", snack: "間食" } as const;
export const expenseCategories = { groceries: "自炊食材", dining: "外食", convenience: "便利食品", household: "日用品", transport: "交通", housing: "住居・光熱", leisure: "趣味・娯楽", other: "その他" } as const;
export interface Nutrition { kcal: number | null; protein_g: number | null; vegetable_g: number | null; fat_g?: number | null; carbohydrate_g?: number | null; basis: string; }
export interface NutritionTargets { kcal: number | null; protein_g: number | null; vegetable_g: number | null; fat_g: number | null; carbohydrate_g: number | null; }
export const emptyNutritionTargets = (): NutritionTargets => ({ kcal: null, protein_g: null, vegetable_g: null, fat_g: null, carbohydrate_g: null });
export interface Consumption { product_id: string; quantity: number; }
export interface Meal { template_id?: string | null; template_snapshot?: TemplateSnapshot | null; servings?: number; preparation_id?: string | null; demand_id?: string | null; serving_context?: "unknown" | "packed" | "home" | "out"; id: string; version: number; date: string; slot: keyof typeof mealSlots; title: string; source: keyof typeof mealSources; status: "planned" | "eaten"; nutrition: Nutrition; tags: string[]; consumption: Consumption[]; expense_id?: string | null; payment_plan_id?: string | null; }
export const stockLevels = { unknown: "不明", enough: "十分", low: "少ない", none: "なし（段階）" } as const;
export type StockLevel = keyof typeof stockLevels;
export interface Product { id: string; version: number; name: string; unit: string; quantity: number | null; expiry: string | null; threshold: number; confirmed_at: string; kind?: "ingredient" | "prepared"; quantity_level?: StockLevel; expiry_uncertain?: boolean; usage_state?: "active" | "retired"; }
export interface Cooking { id: string; version: number; date: string; title: string; consumption: Consumption[]; output_id: string; quantity: number; }
export interface StockEvent { id: string; product_id: string; at: string; kind: "adjust" | "purchase" | "consume" | "produce" | "reverse" | "discard" | "discard_reverse"; delta: number | null; balance: number | null; ref: string | null; quantity?: number; observation_id?: string; quantity_level?: StockLevel; unit?: string; context?: "cooking" | "meal"; correction_origin?: "restore_deleted_cooking"; expiry_before?: string | null; expiry_uncertain_before?: boolean; expiry_after?: string | null; expiry_uncertain_after?: boolean; purchase_expiry?: string | null; purchase_expiry_replaced?: boolean; }
export const transactionKinds = { expense: "支出", income: "収入", refund: "返金", transfer: "口座間振替" } as const;
export const accountKinds = { cash: "現金", bank: "銀行", card: "カード", unknown: "不明" } as const;
export interface Account { id: string; version: number; name: string; kind: keyof typeof accountKinds; currency: "JPY"; opening_balance: number | null; source: string; }
/** `split`: the receipt was recorded as several transactions, so none of them alone is the whole purchase. */
export interface ReceiptProvenance { id: string; date: string; total: number; split?: boolean; }
export interface Allocation { category: keyof typeof expenseCategories; amount: number; }
/** Single canonical ledger; the historical Expense identity also hosts additive transaction kinds. */
export interface Expense { id: string; version: number; date: string; title: string; amount: number; category: keyof typeof expenseCategories; store: string; status: "planned" | "paid" | "cancelled"; shopping_id: string | null; meal_id?: string | null;
  /** Stable CSV source/external identifier; survives edits and portable backups. */
  csv_key?: string;
  kind?: keyof typeof transactionKinds; currency?: "JPY"; source?: string; confirmation?: "confirmed" | "unconfirmed"; account_id?: string | null; destination_account_id?: string | null; refund_of?: string | null; allocations?: Allocation[];
  /**
   * Receipt purchase this transaction was recorded from, as printed on the receipt. It is kept when the receipt is deleted
   * and does not follow later edits of the transaction, so a re-shot receipt is still recognized.
   */
  receipt?: ReceiptProvenance | null;
}
export interface ShoppingItem { id: string; version: number; product_id: string; quantity: number; status: "needed" | "purchased"; expense_id: string | null; }
export interface Budget { month: string; total: number | null; food: number | null; }
export interface ProposedPaymentTransaction { status: "unconfirmed_draft"; kind: "expense" | "transfer"; amount: number; original_confirmation: "confirmed" | "unconfirmed"; account_id: string | null; destination_account_id: string | null; allocations: Allocation[]; }
export interface PaymentPlan { id: string; version: number; title: string; due_on: string; amount: number; kind: "expense" | "transfer"; currency: "JPY"; category: keyof typeof expenseCategories; store: string; source: string; cancelled: boolean; legacy_zero?: true; proposed_transaction?: ProposedPaymentTransaction; settlement?: { reason: string; at: string; paid: number; shortfall: number }; }
export interface PaymentMatch { id: string; version: number; plan_id: string; transaction_id: string; amount: number; }
export interface Lifestyle { subscriptions?: Subscription[]; meal_templates?: MealTemplate[]; meal_preferences?: PlanningPreferences | null; meal_tradeoffs?: MealTradeoff[]; replenishment_rules?: ReplenishmentRule[]; meal_proposals?: MealProposal[]; meal_preparations?: MealPreparation[]; meals: Meal[]; products: Product[]; stock_events: StockEvent[]; expenses: Expense[]; shopping: ShoppingItem[]; budgets: Budget[]; nutrition_targets?: NutritionTargets; accounts?: Account[]; payment_plans?: PaymentPlan[]; payment_matches?: PaymentMatch[]; cooking?: Cooking[]; }
export function emptyLifestyle(): Lifestyle { return { meals: [], products: [], stock_events: [], expenses: [], shopping: [], budgets: [], nutrition_targets: emptyNutritionTargets(), accounts: [], payment_plans: [], payment_matches: [], cooking: [] }; }
export const stockDescription = (p: Product) => p.quantity === null ? stockLevels[p.quantity_level ?? "unknown"] : `${p.quantity}${p.unit}`;
export const isActiveProduct = (p: Product) => p.usage_state !== "retired";
export const needsReplenishment = (p: Product) => isActiveProduct(p) && p.kind !== "prepared" && (p.quantity !== null ? p.quantity <= p.threshold : p.quantity_level === "low" || p.quantity_level === "none");
export const hasStock = (p: Product) => p.quantity !== 0 && (p.quantity !== null || p.quantity_level !== "none");
export const needsStockCheck = (p: Product) => isActiveProduct(p) && p.quantity === null && (p.quantity_level ?? "unknown") === "unknown";
/** Typed current references only; unrelated records with similar names are independent facts. */
export function productImpacts(life: Lifestyle, productId: string): string[] {
  const shopping = life.shopping.filter(item => item.product_id === productId);
  const shoppingIds = new Set(shopping.map(item => item.id)), expenseIds = new Set(shopping.flatMap(item => item.expense_id ? [item.expense_id] : []));
  const unit = life.products.find(product => product.id === productId)?.unit ?? "";
  return [
    ...life.meals.filter(meal => meal.consumption.some(item => item.product_id === productId)).map(meal => `食事「${meal.title}」(${meal.date}・${meal.status === "eaten" ? "実績" : "予定"})`),
    ...shopping.map(item => `買い物（${item.status === "purchased" ? "購入済み" : "予定"}・${item.quantity}${unit}）`),
    ...life.expenses.filter(expense => expenseIds.has(expense.id) || expense.shopping_id !== null && shoppingIds.has(expense.shopping_id)).map(expense => `購入支出「${expense.title}」(${expense.date}・${expense.amount}円)`),
    ...(life.cooking ?? []).filter(item => item.output_id === productId || item.consumption.some(input => input.product_id === productId)).map(item => `調理「${item.title}」(${item.date}・${item.output_id === productId ? "調理済み品" : "原材料"})`),
    ...(life.meal_templates ?? []).filter(item => item.ingredients?.some(input => input.product_id === productId)).map(item => `定番「${item.name}」の材料`),
    ...life.meals.filter(meal => meal.template_snapshot?.ingredients?.some(input => input.product_id === productId)).map(meal => `食事「${meal.title}」(${meal.date})の定番記録`),
    ...(life.meal_preparations ?? []).filter(item => item.output_id === productId || item.consumption.some(input => input.product_id === productId)).map(item => `調理予定「${item.title}」(${item.prepare_on})`),
    ...(life.replenishment_rules ?? []).filter(item => item.product_id === productId).map(item => `補充規則（発注点${item.reorder_point}${item.unit}・目標${item.target_quantity}${item.unit}）`),
    ...(life.meal_preferences?.avoided_products.includes(productId) ? ["献立条件の避ける商品"] : []),
  ];
}
export const isFood = (category: string) => ["groceries", "dining", "convenience"].includes(category);
/** Per-snapshot payment facts. Callers may reuse this local index; never cache it globally. */
export function paymentIndex(life: Lifestyle) {
  const refunds = new Map<string, number>(), paidByPlan = new Map<string, number>(), paidByActual = new Map<string, number>(), matchesByPlan = new Map<string, PaymentMatch[]>();
  const actuals = new Map(life.expenses.map(e => [e.id, e]));
  for (const e of life.expenses) if (e.kind === "refund" && e.refund_of && isActual(e)) refunds.set(e.refund_of, (refunds.get(e.refund_of) ?? 0) + e.amount);
  for (const m of life.payment_matches ?? []) {
    paidByPlan.set(m.plan_id, (paidByPlan.get(m.plan_id) ?? 0) + m.amount);
    paidByActual.set(m.transaction_id, (paidByActual.get(m.transaction_id) ?? 0) + m.amount);
    const rows = matchesByPlan.get(m.plan_id) ?? []; rows.push(m); matchesByPlan.set(m.plan_id, rows);
  }
  return { refunds, paidByPlan, paidByActual, matchesByPlan, actuals, mealPlanIds: new Set(life.meals.flatMap(m => m.payment_plan_id ? [m.payment_plan_id] : [])), accounts: new Map((life.accounts ?? []).map(a => [a.id, a])) };
}
export type PaymentIndex = ReturnType<typeof paymentIndex>;
export function spending(life: Lifestyle, month: string) {
  const index = paymentIndex(life);
  const actual = life.expenses.filter(e => isActual(e) && e.date.startsWith(`${month}-`));
  const paid = actual.filter(e => (e.kind ?? "expense") === "expense" || e.kind === "refund");
  const categories = Object.fromEntries(Object.keys(expenseCategories).map(k => [k, 0])) as Record<keyof typeof expenseCategories, number>;
  for (const e of paid) for (const line of allocations(e)) categories[line.category] += (e.kind === "refund" ? -1 : 1) * line.amount;
  const gross = actual.filter(e => (e.kind ?? "expense") === "expense").reduce((s, e) => s + e.amount, 0);
  const refunds = actual.filter(e => e.kind === "refund").reduce((s, e) => s + e.amount, 0);
  const income = actual.filter(e => e.kind === "income").reduce((s, e) => s + e.amount, 0);
  return { paid, categories, gross, refunds, income, net: income - gross + refunds, total: gross - refunds,
    food: Object.entries(categories).filter(([k]) => isFood(k)).reduce((s, [, n]) => s + n, 0),
    planned: life.expenses.filter(e => e.status === "planned" && (e.kind ?? "expense") === "expense" && e.date.startsWith(`${month}-`)).reduce((sum, e) => sum + e.amount, 0) + (life.payment_plans ?? []).filter(p => !p.cancelled && !p.settlement && p.kind === "expense" && p.due_on.startsWith(`${month}-`)).reduce((sum, p) => sum + Math.max(0, p.amount - (index.paidByPlan.get(p.id) ?? 0)), 0) };
}
export const isActual = (e: Expense) => e.status === "paid" && (e.confirmation ?? "confirmed") === "confirmed";
export const allocations = (e: Expense): Allocation[] => e.allocations ?? [{ category: e.category, amount: e.amount }];
export const spendingAmount = (e: Expense) => e.kind === "refund" ? -e.amount : (e.kind ?? "expense") === "expense" ? e.amount : 0;
export function accountBalance(life: Lifestyle, account: Account) {
  let movement = 0;
  for (const e of life.expenses.filter(isActual)) {
    if (e.account_id === account.id) movement += (e.kind === "income" || e.kind === "refund" ? 1 : -1) * e.amount;
    if (e.kind === "transfer" && e.destination_account_id === account.id) movement += e.amount;
  }
  return { movement, balance: account.opening_balance === null ? null : account.opening_balance + movement };
}
