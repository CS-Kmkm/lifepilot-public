import type { ActivityTime, RecordRef } from "../api";
import type { Domain } from "../model";
import type { StockPosition } from "@/contracts/lp2-inventory";
import type { FoodEntryHistory, FoodLink, FoodPreview, FoodShoppingProposal, FoodStockImpact } from "@/contracts/lp2-food";
import type { ProductDto } from "@/contracts/lp2-products";

export type { FoodEntryHistory, FoodLink, FoodPreview, FoodShoppingProposal, FoodStockImpact };
export const foodKinds = ["intake", "cooking", "recipe", "preset", "plan"] as const;
export type FoodKind = typeof foodKinds[number];
export const foodLabels: Record<FoodKind, string> = { intake: "摂取", cooking: "調理", recipe: "レシピ", preset: "定番", plan: "献立" };
/** UI-only selection evidence. Never sent as mutable Food content. */
export interface StockInput { product_id: string; quantity: number | null; position: StockPosition; product_basis?: { ref: RecordRef; name: string; unit: string } }
export type IntakeInput = StockInput & { kind: "stock"; cooking_id?: string | null } | { kind: "external"; description: string; quantity: number | null; unit: string | null };
export interface Nutrition { basis_quantity: number; basis_unit: string; source: string; certainty: "label" | "estimated" | "measured"; energy_kcal: number | null; protein_g: number | null; fat_g: number | null; carbohydrate_g: number | null }
export interface FoodContent { kind: FoodKind; title: string; occurred_on: string | null; note: string; ingredients: StockInput[]; outputs: StockInput[]; items: IntakeInput[]; recipe_id: string | null; recipe_revision: number | null; plan_id: string | null; nutrition: Nutrition | null }
export interface FoodEntry extends FoodContent {
  parts: { role: "ingredient" | "output" | "stock_intake" | "external"; product_id: string | null; description: string; quantity: string | null; unit: string | null; cooking_id: string | null; movement_id: string | null }[];
  id: string; status: string; ref: RecordRef; decision_refs: RecordRef[]; movement_ids: string[];
  recipe_snapshot: { id: string; revision: number; title: string } | null;
  schedule_ref: RecordRef | null; allocation: { produced: string | null; consumed: string | null; remaining: string | null } | null;
  plan: FoodLink | null; fulfilled_by: FoodLink[]; allocated_intakes: FoodLink[];
  /** The Activity holding a cooking's or intake's time, as it stands now. */
  activity: FoodActivity | null;
}
export interface FoodActivity { ref: RecordRef; status: string; title: string | null; time: ActivityTime; domains: Domain[] }
export interface FoodPage { items: FoodEntry[]; total_count: number; has_more: boolean; next_cursor: string | null }
export const emptyFood = (date: string, kind: FoodKind = "intake"): FoodContent => ({ kind, title: "", occurred_on: date, note: "", ingredients: [], outputs: [], items: [], recipe_id: null, recipe_revision: null, plan_id: null, nutrition: null });
export const selectStockProduct = (row: StockInput, product: ProductDto): StockInput => ({ ...row, product_id: product.id, product_basis: { ref: product.ref, name: product.name, unit: product.unit } });
const entryStock = (entry: FoodEntry, row: StockInput): StockInput => {
  const ref = entry.decision_refs.find(ref => ref.type === "product" && ref.id === row.product_id);
  const part = entry.parts.find(part => part.product_id === row.product_id);
  return ref && part?.unit ? { ...row, product_basis: { ref, name: part.description, unit: part.unit } } : row;
};
export const contentOf = (entry: FoodEntry): FoodContent => ({ kind: entry.kind, title: entry.title, occurred_on: entry.occurred_on, note: entry.note, ingredients: entry.ingredients.map(row => entryStock(entry, row)), outputs: entry.outputs.map(row => entryStock(entry, row)), items: entry.items.map(item => item.kind === "stock" ? { ...item, ...entryStock(entry, item) } : item), recipe_id: entry.recipe_snapshot?.id ?? null, recipe_revision: entry.recipe_snapshot?.revision ?? null, plan_id: entry.plan_id, nutrition: entry.nutrition });
const stockRows = (content: FoodContent) => [...content.ingredients, ...content.outputs, ...content.items.filter((item): item is StockInput & { kind: "stock"; cooking_id?: string | null } => item.kind === "stock")];
/** Identical selections share a ref; conflicting versions remain distinct and are refused by preview. */
export const foodProductBasis = (content: FoodContent): RecordRef[] => {
  const rows = stockRows(content);
  if (rows.some(row => row.product_id && !row.product_basis)) throw new Error("品目の選択時点の情報を確認できません。各行の「最新の品目と比べる」から、入力した数量と単位を確認してください。");
  return [...new Map(rows.flatMap(row => row.product_basis ? [[`${row.product_basis.ref.id}/${row.product_basis.ref.revision}`, row.product_basis.ref] as const] : [])).values()];
};
const stockContent = ({ product_id, quantity, position }: StockInput) => ({ product_id, quantity, position });
export const foodCommandContent = (content: FoodContent) => ({ ...content, ingredients: content.ingredients.map(stockContent), outputs: content.outputs.map(stockContent), items: content.items.map(item => item.kind === "stock" ? { ...stockContent(item), kind: "stock" as const, cooking_id: item.cooking_id ?? null } : item) });
/** Stock rows of a template or plan, re-placed as unresolved: a new actual never inherits an old observation order. */
const fresh = (rows: StockInput[]): StockInput[] => rows.map(row => ({ ...row, position: { kind: "unresolved" } }));
/** A cooking or intake that carries out a plan, starting from the plan's own content and date. */
export const fromPlan = (plan: FoodEntry, kind: "cooking" | "intake"): FoodContent => ({ ...emptyFood(plan.occurred_on ?? "", kind), title: plan.title, note: plan.note, plan_id: plan.id,
  ingredients: kind === "cooking" ? fresh(contentOf(plan).ingredients) : [], outputs: kind === "cooking" ? fresh(contentOf(plan).outputs) : [],
  items: contentOf(plan).items.filter(item => item.kind === "external" || kind === "intake" || plan.outputs.some(o => o.product_id === item.product_id)).map(item => item.kind === "stock" ? { ...item, position: { kind: "unresolved" }, cooking_id: null } : item),
  recipe_id: plan.recipe_snapshot?.id ?? null, recipe_revision: plan.recipe_snapshot?.revision ?? null, nutrition: plan.nutrition });
/** Adopting a recipe or preset keeps the person's kind and date and pins the exact template version. */
export const fromTemplate = (template: FoodEntry, kind: FoodKind, date: string | null): FoodContent => ({ ...emptyFood(date ?? "", kind), occurred_on: date, title: template.title, note: template.note,
  ingredients: kind === "intake" ? [] : fresh(contentOf(template).ingredients), outputs: kind === "intake" ? [] : fresh(contentOf(template).outputs),
  items: ["intake", "cooking", "preset"].includes(kind) ? contentOf(template).items.map(item => item.kind === "stock" ? { ...item, position: { kind: "unresolved" }, cooking_id: null } : item) : [],
  recipe_id: template.id, recipe_revision: template.ref.revision, plan_id: null, nutrition: template.nutrition });
/**
 * A new record copied from an existing one for another date. The recipe adoption and content are kept, but stock rows
 * return to an unresolved position and eaten stock loses its cooking allocation: both must be chosen again deliberately.
 */
export const duplicateOf = (entry: FoodEntry, date: string | null): FoodContent => ({ ...contentOf(entry), plan_id: null, occurred_on: date,
  ingredients: fresh(contentOf(entry).ingredients), outputs: fresh(contentOf(entry).outputs),
  items: contentOf(entry).items.map(item => item.kind === "stock" ? { ...item, position: { kind: "unresolved" }, cooking_id: null } : item) });
export const blankStock =(): StockInput => ({ product_id: "", quantity: null, position: { kind: "unresolved" } });
export const foodHref = (id?: string) => `/domains/food${id ? `?entry=${encodeURIComponent(id)}` : ""}`;
