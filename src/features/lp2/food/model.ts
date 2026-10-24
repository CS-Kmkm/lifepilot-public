import type { ActivityTime, RecordRef } from "../api";
import type { Domain } from "../model";
import { buildContent, describeTime, emptyTimeDraft, type DiffRow, type FieldErrors, type TimeDraft, type TimeInput } from "../drafts";
import type { ActivityChoice } from "../household/model";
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

// ---------- 時間の記録（#92） ----------
/** Only a cooking or intake holds its time, in one generic Activity. */
export const timedFood = (kind: FoodKind) => kind === "cooking" || kind === "intake";
/** keep: the correction leaves the current link (sent as omitted); unlink: the Activity stays recorded, only the link goes. */
export type FoodTimeAction = "keep" | "none" | "unlink" | "create" | "existing";
export interface FoodTimeDraft { action: FoodTimeAction; title: string; time: TimeDraft; existing: ActivityChoice | null }
/** The default leaves the time as it is: nothing for a new or unlinked entry, the current Activity for a linked one. */
export const foodTimeDraft = (date: string | null, linked: boolean, tz: string): FoodTimeDraft => ({ action: linked ? "keep" : "none", title: "", time: emptyTimeDraft("duration", date ?? "", tz), existing: null });
/** A new time's date follows the entry's date until the person sets it apart. */
export function followDate(draft: FoodTimeDraft, before: string | null, after: string | null): FoodTimeDraft {
  const time = draft.time;
  if (time.date !== (before ?? "") || after === null) return draft;
  return { ...draft, time: { ...time, date: after, ...(time.startDate === time.date ? { startDate: after } : {}), ...(time.endDate === time.date ? { endDate: after } : {}) } };
}
export type FoodActivityPayload = { action: "none" } | { action: "create"; value: { title: string | null; time: TimeInput; domains: ["food"]; activity_kind: "generic" } } | { action: "existing"; activity: RecordRef };
const createdContent = (draft: FoodTimeDraft, foodTitle: string) => buildContent({ title: draft.title.trim() || foodTitle, time: draft.time, domains: ["food"] }, false);
/**
 * The optional activity field of food.record/food.correct. Omitted (undefined) whenever the choice leaves the time as
 * it is, so a request without a time choice is the same request as before #92.
 */
export function foodActivityPayload(kind: FoodKind, draft: FoodTimeDraft, foodTitle: string): { ok: true; value: FoodActivityPayload | undefined } | { ok: false; errors: FieldErrors; message: string } {
  if (!timedFood(kind) || draft.action === "keep" || draft.action === "none") return { ok: true, value: undefined };
  if (draft.action === "unlink") return { ok: true, value: { action: "none" } };
  if (draft.action === "existing") return draft.existing ? { ok: true, value: { action: "existing", activity: { type: "activity", id: draft.existing.id, revision: draft.existing.revision } } } : { ok: false, errors: {}, message: "時間を付ける記録済みの活動を選んでください。" };
  const built = createdContent(draft, foodTitle);
  if (!built.ok) return { ok: false, errors: built.errors, message: "時間の記録（活動）の入力を確認してください。" };
  return { ok: true, value: { action: "create", value: { title: built.value.title, time: built.value.time, domains: ["food"], activity_kind: "generic" } } };
}
const linkedText = (activity: FoodActivity) => `活動「${activity.title ?? "（題名なし）"}」 ${describeTime(activity.time)}${activity.status === "active" ? "" : "（取消済み）"}`;
/** The 時間（活動） row of the confirmation: what the entry holds its time in before and after the change. */
export function foodTimeRow(entry: FoodEntry | undefined, draft: FoodTimeDraft, foodTitle: string): DiffRow {
  const before = entry ? entry.activity ? linkedText(entry.activity) : "記録していません" : "（新しい記録）";
  const built = draft.action === "create" ? createdContent(draft, foodTitle) : null;
  const after = draft.action === "keep" ? entry?.activity ? linkedText(entry.activity) : "記録していません"
    : draft.action === "none" ? "記録していません" : draft.action === "unlink" ? "関連を外します（活動は記録として残ります）"
    : draft.action === "existing" ? draft.existing ? `記録済みの活動「${draft.existing.title}」（${draft.existing.detail}）に付けます。題名・時間・ほかの領域は変えません` : "未選択"
    : built?.ok ? `新しい活動「${built.value.title}」として記録します: ${describeTime(built.value.time)}` : "入力を確認してください";
  return { label: "時間（活動）", before, after, changed: before !== after };
}
/** The Activity's ref joins the preview basis: a linked or chosen Activity changed since it was shown is refused. */
export const foodActivityBasis = (entry: FoodEntry | undefined, payload: FoodActivityPayload | undefined): RecordRef[] => [...(entry?.activity ? [entry.activity.ref] : []), ...(payload?.action === "existing" && payload.activity.id !== entry?.activity?.ref.id ? [payload.activity] : [])];
export const foodTimeText = linkedText;
