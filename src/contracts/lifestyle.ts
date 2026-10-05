export const mealSources = { home: "自炊", restaurant: "外食", convenience: "便利食品", other: "その他" } as const;
export const mealSlots = { breakfast: "朝食", lunch: "昼食", dinner: "夕食", snack: "間食" } as const;
export const expenseCategories = { groceries: "自炊食材", dining: "外食", convenience: "便利食品", household: "日用品", transport: "交通", housing: "住居・光熱", leisure: "趣味・娯楽", other: "その他" } as const;
export interface Nutrition { kcal: number | null; protein_g: number | null; vegetable_g: number | null; fat_g?: number | null; carbohydrate_g?: number | null; basis: string; }
export interface NutritionTargets { kcal: number | null; protein_g: number | null; vegetable_g: number | null; fat_g: number | null; carbohydrate_g: number | null; }
export const emptyNutritionTargets = (): NutritionTargets => ({ kcal: null, protein_g: null, vegetable_g: null, fat_g: null, carbohydrate_g: null });
export interface Consumption { product_id: string; quantity: number; }
export interface Meal { id: string; version: number; date: string; slot: keyof typeof mealSlots; title: string; source: keyof typeof mealSources; status: "planned" | "eaten"; nutrition: Nutrition; tags: string[]; consumption: Consumption[]; expense_id?: string | null; }
export interface Product { id: string; version: number; name: string; unit: string; quantity: number | null; expiry: string | null; threshold: number; confirmed_at: string; }
export interface StockEvent { id: string; product_id: string; at: string; kind: "adjust" | "purchase" | "consume" | "reverse" | "discard"; delta: number | null; balance: number | null; ref: string | null; quantity?: number; observation_id?: string; }
export const transactionKinds = { expense: "支出", income: "収入", refund: "返金", transfer: "口座間振替" } as const;
export const accountKinds = { cash: "現金", bank: "銀行", card: "カード", unknown: "不明" } as const;
export interface Account { id: string; version: number; name: string; kind: keyof typeof accountKinds; currency: "JPY"; opening_balance: number | null; source: string; }
export interface Allocation { category: keyof typeof expenseCategories; amount: number; }
/** Single canonical ledger; the historical Expense identity also hosts additive transaction kinds. */
export interface Expense { id: string; version: number; date: string; title: string; amount: number; category: keyof typeof expenseCategories; store: string; status: "planned" | "paid" | "cancelled"; shopping_id: string | null; meal_id?: string | null;
  kind?: keyof typeof transactionKinds; currency?: "JPY"; source?: string; confirmation?: "confirmed" | "unconfirmed"; account_id?: string | null; destination_account_id?: string | null; refund_of?: string | null; allocations?: Allocation[];
}
export interface ShoppingItem { id: string; version: number; product_id: string; quantity: number; status: "needed" | "purchased"; expense_id: string | null; }
export interface Budget { month: string; total: number | null; food: number | null; }
export interface Lifestyle { meals: Meal[]; products: Product[]; stock_events: StockEvent[]; expenses: Expense[]; shopping: ShoppingItem[]; budgets: Budget[]; nutrition_targets?: NutritionTargets; accounts?: Account[]; }
export function emptyLifestyle(): Lifestyle { return { meals: [], products: [], stock_events: [], expenses: [], shopping: [], budgets: [], nutrition_targets: emptyNutritionTargets(), accounts: [] }; }
export const isFood = (category: string) => ["groceries", "dining", "convenience"].includes(category);
export function spending(life: Lifestyle, month: string) {
  const actual = life.expenses.filter(e => isActual(e) && e.date.startsWith(`${month}-`));
  const paid = actual.filter(e => (e.kind ?? "expense") === "expense" || e.kind === "refund");
  const categories = Object.fromEntries(Object.keys(expenseCategories).map(k => [k, 0])) as Record<keyof typeof expenseCategories, number>;
  for (const e of paid) for (const line of allocations(e)) categories[line.category] += (e.kind === "refund" ? -1 : 1) * line.amount;
  const gross = actual.filter(e => (e.kind ?? "expense") === "expense").reduce((s, e) => s + e.amount, 0);
  const refunds = actual.filter(e => e.kind === "refund").reduce((s, e) => s + e.amount, 0);
  const income = actual.filter(e => e.kind === "income").reduce((s, e) => s + e.amount, 0);
  return { paid, categories, gross, refunds, income, net: income - gross + refunds, total: gross - refunds,
    food: Object.entries(categories).filter(([k]) => isFood(k)).reduce((s, [, n]) => s + n, 0),
    planned: life.expenses.filter(e => e.status === "planned" && (e.kind ?? "expense") === "expense" && e.date.startsWith(`${month}-`)).reduce((sum, e) => sum + e.amount, 0) };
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
