import { subscriptionCommands, subscriptionSchema } from "./subscription-schema";
import { mealPlanningFields, mealPlanningCommands, planningCollections } from "./meal-planning-schema";
import { z } from "zod";
import { dateOnly, instant, title, uuid, version } from "./validation";

export const quantity = z.number().finite().min(0).max(1_000_000).refine(n => Math.abs(n * 1000 - Math.round(n * 1000)) < 0.000001, "Use at most three decimal places");
const positiveQuantity = quantity.refine(n => n > 0);
const stockLevel = z.enum(["unknown", "enough", "low", "none"]);
const consumption = z.array(z.object({ product_id: uuid, quantity: positiveQuantity }).strict()).max(50).refine(a => new Set(a.map(i => i.product_id)).size === a.length);
export const yen = z.number().int().min(0).max(1_000_000_000);
export const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).refine(s => s >= "0001-01");
const nutritionAmount = (max: number) => z.number().finite().min(0).max(max).nullable();
export const nutritionTargetsSchema = z.object({ kcal: nutritionAmount(100000), protein_g: nutritionAmount(10000), vegetable_g: nutritionAmount(100000), fat_g: nutritionAmount(10000), carbohydrate_g: nutritionAmount(10000) }).strict();
const nutrition = z.object({ kcal: nutritionAmount(100000), protein_g: nutritionAmount(10000), vegetable_g: nutritionAmount(100000), fat_g: nutritionAmount(10000).optional(), carbohydrate_g: nutritionAmount(10000).optional(), basis: z.string().max(500) }).strict()
  .refine(n => [n.kcal, n.protein_g, n.vegetable_g, n.fat_g, n.carbohydrate_g].every(v => v == null) || n.basis.trim().length > 0, "Nutrition requires a basis");
export const mealFields = {
  serving_context: z.enum(["unknown", "packed", "home", "out"]).optional(),
  date: dateOnly, slot: z.enum(["breakfast", "lunch", "dinner", "snack"]), title,
  source: z.enum(["home", "restaurant", "convenience", "other"]), status: z.enum(["planned", "eaten"]), nutrition,
  tags: z.array(z.enum(["fish", "meat", "soy", "vegetables"])).max(4).refine(a => new Set(a).size === a.length),
  consumption,
};
export const productFields = { name: title, unit: z.string().trim().min(1).max(20), quantity: quantity.nullable(), expiry: dateOnly.nullable(), threshold: quantity };
export const expenseFields = { date: dateOnly, title, amount: yen, category: z.enum(["groceries", "dining", "convenience", "household", "transport", "housing", "leisure", "other"]), store: z.string().max(200), status: z.enum(["planned", "paid"]) };
const allocation = z.object({ category: expenseFields.category, amount: yen }).strict();
export const financeFields = { kind: z.enum(["expense", "income", "refund", "transfer"]), currency: z.literal("JPY"), source: title,
  confirmation: z.enum(["confirmed", "unconfirmed"]), account_id: uuid.nullable(), destination_account_id: uuid.nullable(), refund_of: uuid.nullable(), allocations: z.array(allocation).max(100) };
const accountFields = { name: title, kind: z.enum(["cash", "bank", "card", "unknown"]), currency: z.literal("JPY"),
  opening_balance: z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000).nullable(), source: title };
export const accountSchema = z.object({ id: uuid, version, ...accountFields }).strict();
// Keep these optional while hashing old backups; normalization follows hash verification.
export const mealSchema = z.object({ id: uuid, version, ...mealFields, ...mealPlanningFields, expense_id: uuid.nullable().optional(), payment_plan_id: uuid.nullable().optional() }).strict();
export const productSchema = z.object({ id: uuid, version, ...productFields, confirmed_at: instant, kind: z.enum(["ingredient", "prepared"]).optional(), quantity_level: stockLevel.optional(), expiry_uncertain: z.boolean().optional(), usage_state: z.enum(["active", "retired"]).optional() }).strict()
  .refine(p => p.quantity === null || !p.quantity_level || p.quantity_level === "unknown");
const cookingFields = { date: dateOnly, title, consumption, quantity: positiveQuantity };
const cookingSchema = z.object({ id: uuid, version, ...cookingFields, output_id: uuid }).strict();
export const expenseSchema = z.object({ id: uuid, version, ...expenseFields, status: z.enum(["planned", "paid", "cancelled"]), shopping_id: uuid.nullable(), meal_id: uuid.nullable().optional(),
  csv_key: z.string().max(450).refine(value => {
    try {
      const parts: unknown = JSON.parse(value);
      return Array.isArray(parts) && parts.length === 2 && parts.every(part => typeof part === "string" && part === part.trim() && part.length > 0 && part.length <= 100 && !/[\u0000-\u001f\u007f]/u.test(part)) && JSON.stringify(parts) === value;
    } catch { return false; }
  }, "Invalid CSV provenance key").optional(),
  kind: financeFields.kind.optional(), currency: financeFields.currency.optional(), source: financeFields.source.optional(), confirmation: financeFields.confirmation.optional(),
  account_id: financeFields.account_id.optional(), destination_account_id: financeFields.destination_account_id.optional(), refund_of: financeFields.refund_of.optional(), allocations: financeFields.allocations.optional(),
  receipt: z.object({ id: uuid, date: dateOnly, total: yen, split: z.boolean().optional() }).strict().nullable().optional() }).strict()
  .refine(e => Object.keys(financeFields).every(k => e[k as keyof typeof e] === undefined) || Object.keys(financeFields).every(k => e[k as keyof typeof e] !== undefined), "Finance metadata must be complete or absent in a legacy record");
export const shoppingSchema = z.object({ id: uuid, version, product_id: uuid, quantity: positiveQuantity, status: z.enum(["needed", "purchased"]), expense_id: uuid.nullable() }).strict();
export const budgetSchema = z.object({ month, total: yen.nullable(), food: yen.nullable() }).strict();
export const paymentPlanFields = { title, due_on: dateOnly, amount: yen.refine(n => n > 0), kind: z.enum(["expense", "transfer"]), currency: z.literal("JPY"), category: expenseFields.category, store: expenseFields.store, source: title };
const proposedTransactionSchema = z.object({ status: z.literal("unconfirmed_draft"), kind: z.enum(["expense", "transfer"]), amount: yen, original_confirmation: financeFields.confirmation, account_id: financeFields.account_id, destination_account_id: financeFields.destination_account_id, allocations: financeFields.allocations }).strict();
export const paymentPlanSchema = z.object({ id: uuid, version, ...paymentPlanFields, amount: yen, cancelled: z.boolean(), legacy_zero: z.literal(true).optional(), proposed_transaction: proposedTransactionSchema.optional(), settlement: z.object({ reason: title, at: instant, paid: yen.refine(n => n > 0), shortfall: yen.refine(n => n > 0) }).strict().optional() }).strict().refine(p => p.amount === 0 ? p.legacy_zero === true : p.legacy_zero === undefined);
export const paymentMatchSchema = z.object({ id: uuid, version, plan_id: uuid, transaction_id: uuid, amount: yen.refine(n => n > 0) }).strict();
const confirmedActual = z.object({ ...expenseFields, status: z.literal("paid"), ...financeFields, confirmation: z.literal("confirmed") }).strict().refine(e => e.amount > 0);
export const lifestyleSchema = z.object({
  subscriptions: z.array(subscriptionSchema).max(100000).optional(),
  ...planningCollections({ meal: mealSchema, product: productSchema, expense: expenseSchema, shopping: shoppingSchema, cooking: cookingSchema }),
  nutrition_targets: nutritionTargetsSchema.optional(),
  cooking: z.array(cookingSchema).max(100000).optional(),
  accounts: z.array(accountSchema).max(10000).optional(),
  payment_plans: z.array(paymentPlanSchema).max(100000).optional(), payment_matches: z.array(paymentMatchSchema).max(100000).optional(),
  meals: z.array(mealSchema).max(100000), products: z.array(productSchema).max(10000), expenses: z.array(expenseSchema).max(100000),
  shopping: z.array(shoppingSchema).max(100000), budgets: z.array(budgetSchema).max(12000),
  stock_events: z.array(z.object({ id: uuid, product_id: uuid, at: instant, kind: z.enum(["adjust", "purchase", "consume", "produce", "reverse", "discard", "discard_reverse"]),
    delta: z.number().finite().min(-1_000_000).max(1_000_000).nullable(), balance: quantity.nullable(), ref: uuid.nullable(), quantity: positiveQuantity.optional(), observation_id: uuid.optional(), quantity_level: stockLevel.optional(), unit: productFields.unit.optional(), context: z.enum(["cooking", "meal"]).optional(), correction_origin: z.literal("restore_deleted_cooking").optional(),
    expiry_before: dateOnly.nullable().optional(), expiry_uncertain_before: z.boolean().optional(), expiry_after: dateOnly.nullable().optional(), expiry_uncertain_after: z.boolean().optional(), purchase_expiry: dateOnly.nullable().optional(), purchase_expiry_replaced: z.boolean().optional() }).strict()
    // Purchase/reversal expiry snapshots are all-or-none, and an unknown date is always uncertain.
    .refine(e => { const v = [e.expiry_before, e.expiry_uncertain_before, e.expiry_after, e.expiry_uncertain_after]; return v.every(x => x === undefined) || (e.kind === "purchase" || e.kind === "reverse") && v.every(x => x !== undefined) && (e.expiry_before !== null || e.expiry_uncertain_before === true) && (e.expiry_after !== null || e.expiry_uncertain_after === true); })
    .refine(e => e.purchase_expiry === undefined && e.purchase_expiry_replaced === undefined || e.kind === "purchase" && e.purchase_expiry !== undefined && e.purchase_expiry_replaced !== undefined && e.expiry_before !== undefined)).max(1000000),
}).strict();
const cmd = <K extends string, P extends z.ZodType>(kind: K, payload: P) => z.object({ kind: z.literal(kind), operation_key: uuid, expected_version: version, payload }).strict();
const id = z.object({ id: uuid }).strict();
const correction = z.object({ id: uuid, preserve_observed_stock: z.boolean().optional() }).strict();
const mealExpense = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("link"), id: uuid }).strict(),
  z.object({ mode: z.literal("save"), date: expenseFields.date, title: expenseFields.title, amount: yen, category: expenseFields.category, store: expenseFields.store }).strict(),
]);
export const lifestyleCommands = [
  ...mealPlanningCommands,
  ...subscriptionCommands,
  cmd("payment.plan.save", z.object({ id: uuid.optional(), ...paymentPlanFields }).strict()),
  cmd("payment.plan.cancel", id), cmd("payment.plan.reopen", id), cmd("payment.plan.delete", id),
  cmd("payment.plan.settle", z.object({ id: uuid, reason: title, confirmed: z.literal(true) }).strict()),
  cmd("payment.match", z.object({ allocations: z.array(z.object({ plan_id: uuid, transaction_id: uuid, amount: yen.refine(n => n > 0) }).strict()).min(1).max(100) }).strict()),
  cmd("payment.unmatch", id),
  cmd("payment.record", z.object({ plan_id: uuid, amount: yen.refine(n => n > 0), actual: confirmedActual }).strict().refine(p => p.amount === p.actual.amount, { message: "充当額と新しい支払実績の金額を同額にしてください", path: ["amount"] })),
  cmd("account.save", z.object({ id: uuid.optional(), ...accountFields }).strict()), cmd("account.delete", id),
  cmd("transaction.save", z.object({ id: uuid.optional(), ...expenseFields, status: z.enum(["planned", "paid", "cancelled"]), ...financeFields }).strict()
    .refine(e => e.amount > 0 || (!!e.id && e.kind === "expense"), "New transactions require positive integer yen")),
  cmd("transaction.confirm", id), cmd("transaction.cancel", id), cmd("transaction.delete", id),
  cmd("nutrition.targets.save", nutritionTargetsSchema),
  cmd("cooking.save", z.object({ id: uuid.optional(), preserve_observed_stock: z.boolean().optional(), ...cookingFields,
    output: z.object({ name: title, unit: productFields.unit, expiry: dateOnly.nullable() }).strict() }).strict()),
  cmd("cooking.delete", correction),
  cmd("meal.save", z.object({ id: uuid.optional(), preserve_observed_stock: z.boolean().optional(), expense: mealExpense.optional(), ...mealFields }).strict()),
  cmd("meal.confirm", id), cmd("meal.revert", correction), cmd("meal.delete", correction),
  cmd("product.save", z.object({ id: uuid.optional(), observe_stock: z.boolean().optional(), quantity_level: stockLevel.optional(), expiry_uncertain: z.boolean().optional(), ...productFields }).strict()
    .refine(p => p.quantity === null || !p.quantity_level || p.quantity_level === "unknown")),
  cmd("product.discard", z.object({ id: uuid, quantity: positiveQuantity }).strict()),
  cmd("product.retire", id), cmd("product.resume", id),
  cmd("product.purge", z.object({ id: uuid, confirmation: z.literal("PURGE") }).strict()),
  cmd("product.discard.revert", correction),
  cmd("expense.save", z.object({ id: uuid.optional(), ...expenseFields }).strict()),
  cmd("expense.pay", id), cmd("expense.delete", id),
  cmd("shopping.add", z.object({ product_id: uuid, quantity: positiveQuantity }).strict()),
  cmd("shopping.delete", id),
  cmd("shopping.purchase", z.object({ id: uuid, date: dateOnly, amount: yen, category: expenseFields.category, store: expenseFields.store, expiry: dateOnly.nullable().optional() }).strict()),
  cmd("shopping.revert", correction), cmd("budget.save", budgetSchema),
] as const;
