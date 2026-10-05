export const mealSources = { home: "自炊", restaurant: "外食", convenience: "便利食品", other: "その他" } as const;
export const mealSlots = { breakfast: "朝食", lunch: "昼食", dinner: "夕食", snack: "間食" } as const;
export const expenseCategories = { groceries: "自炊食材", dining: "外食", convenience: "便利食品", household: "日用品", transport: "交通", housing: "住居・光熱", leisure: "趣味・娯楽", other: "その他" } as const;
export interface Nutrition { kcal: number | null; protein_g: number | null; vegetable_g: number | null; fat_g?: number | null; carbohydrate_g?: number | null; basis: string; }
export interface NutritionTargets { kcal: number | null; protein_g: number | null; vegetable_g: number | null; fat_g: number | null; carbohydrate_g: number | null; }
export const emptyNutritionTargets = (): NutritionTargets => ({ kcal: null, protein_g: null, vegetable_g: null, fat_g: null, carbohydrate_g: null });
export interface Consumption { product_id: string; quantity: number; }
export interface Meal { serving_context?: "unknown" | "packed" | "home" | "out"; id: string; version: number; date: string; slot: keyof typeof mealSlots; title: string; source: keyof typeof mealSources; status: "planned" | "eaten"; nutrition: Nutrition; tags: string[]; consumption: Consumption[]; expense_id?: string | null; }
export interface Product { id: string; version: number; name: string; unit: string; quantity: number | null; expiry: string | null; threshold: number; confirmed_at: string; }
export interface StockEvent { id: string; product_id: string; at: string; kind: "adjust" | "purchase" | "consume" | "reverse" | "discard"; delta: number | null; balance: number | null; ref: string | null; quantity?: number; observation_id?: string; }
export interface Expense { id: string; version: number; date: string; title: string; amount: number; category: keyof typeof expenseCategories; store: string; status: "planned" | "paid"; shopping_id: string | null; meal_id?: string | null; }
export interface ShoppingItem { id: string; version: number; product_id: string; quantity: number; status: "needed" | "purchased"; expense_id: string | null; }
export interface Budget { month: string; total: number | null; food: number | null; }
export interface Lifestyle { meals: Meal[]; products: Product[]; stock_events: StockEvent[]; expenses: Expense[]; shopping: ShoppingItem[]; budgets: Budget[]; nutrition_targets?: NutritionTargets; }
export function emptyLifestyle(): Lifestyle { return { meals: [], products: [], stock_events: [], expenses: [], shopping: [], budgets: [], nutrition_targets: emptyNutritionTargets() }; }
export const isFood = (category: string) => ["groceries", "dining", "convenience"].includes(category);
export function spending(life: Lifestyle, month: string) {
  const paid = life.expenses.filter(e => e.status === "paid" && e.date.startsWith(`${month}-`));
  return { paid, total: paid.reduce((sum, e) => sum + e.amount, 0), food: paid.filter(e => isFood(e.category)).reduce((sum, e) => sum + e.amount, 0),
    planned: life.expenses.filter(e => e.status === "planned" && e.date.startsWith(`${month}-`)).reduce((sum, e) => sum + e.amount, 0) };
}
