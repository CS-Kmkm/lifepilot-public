import type { ActivityTime, RecordRef } from "../api";
import type { Domain } from "../model";
import { buildContent, describeTime, emptyTimeDraft, type DiffRow, type FieldErrors, type TimeDraft, type TimeInput } from "../drafts";
import type { ActivityChoice } from "../household/model";
import type { InventoryProjection, StockPosition } from "@/contracts/lp2-inventory";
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

// ---------- すばやく記録（#223 B07） ----------
/** The four quick-start sources. Each only builds food.record content; the stock and nutrition results stay the server's. */
export type QuickFoodSource = "plan" | "template" | "recent" | "eating_out";
export const quickFoodSourceLabels: Record<QuickFoodSource, string> = { plan: "今日の献立", template: "定番・レシピ", recent: "最近の摂取", eating_out: "外食・惣菜（名称のみ）" };
/**
 * How a quick record is made, behind the 「？」 of すばやく記録 on the food screen and of 食事をすばやく記録 in 「＋」 (#231):
 * one text, so both say it the same way. A source that one click cannot record (a draft with `blocked`) says why under it.
 */
export const quickFoodHowTo = (today: string) => `今日（${today}）の日付で、元の内容・数量・在庫の扱いのまま記録します。時間は記録しません。ワンクリックで記録できない候補は、その理由を候補の下に表示します。日付や量、時間、栄養を変えるときや、ワンクリックで記録できない候補は「変えて記録」から入力してください。`;
/**
 * One quick record: the full content derived from its source (contents, quantities and stock rows as the source has
 * them, dated today, no time), the refs it was derived from for the preview basis, and why it needs the full form first.
 */
export interface QuickFoodDraft {
  key: string; source: QuickFoodSource; content: FoodContent; basis: RecordRef[]; blocked: string | null;
  /** For a plan: the active records that had carried it out when shown. Sent with the record, so a plan carried out since is refused (#231). */
  plan_fulfilled_by: string[] | null;
}
const quickBlocked = (content: FoodContent) => content.kind === "intake" && !content.items.length ? "食べた内容が決まっていないため、「変えて記録」から入力してください。"
  : content.kind === "cooking" && !content.outputs.length ? "出来上がり品が決まっていないため、「変えて記録」から入力してください。" : null;
/**
 * #231 B07-01: a cooking records only what it eats from its own outputs (food.record refuses other eaten stock in a
 * cooking). A source that also eats other stock is not recorded by one click, so nothing it lists is dropped silently.
 */
function leftOutStock(source: FoodEntry, content: FoodContent): string | null {
  if (content.kind !== "cooking") return null;
  const left = contentOf(source).items.filter(item => item.kind === "stock" && !source.outputs.some(o => o.product_id === item.product_id));
  if (!left.length) return null;
  const names = [...new Set(left.map(item => item.kind === "stock" ? item.product_basis?.name ?? "品目" : item.description))].join("、");
  return `出来上がり以外に在庫から食べる品目（${names}）は調理の記録に含められないため、ワンクリックでは記録しません。「変えて記録」で調理を記録し、残りは摂取として記録してください。`;
}
const quickDraft = (key: string, source: QuickFoodSource, content: FoodContent, basis: RecordRef[], extra: { blocked?: string | null; plan_fulfilled_by?: string[] } = {}): QuickFoodDraft =>
  ({ key, source, content, basis, blocked: quickBlocked(content) ?? extra.blocked ?? null, plan_fulfilled_by: extra.plan_fulfilled_by ?? null });
/** Cooks a plan that makes something (its same-time servings are eaten from this cooking), else eats it; never both. */
export function quickFromPlan(plan: FoodEntry, today: string): QuickFoodDraft {
  const content = { ...fromPlan(plan, plan.outputs.length ? "cooking" : "intake"), occurred_on: today };
  return quickDraft(`plan/${plan.id}/${plan.ref.revision}`, "plan", content, [plan.ref], { blocked: leftOutStock(plan, content), plan_fulfilled_by: plan.fulfilled_by.filter(link => link.status === "active").map(link => link.id) });
}
/** A preset with eaten contents is eaten; a recipe (or a preset without them) is cooked. The template version is pinned. */
export function quickFromTemplate(template: FoodEntry, today: string): QuickFoodDraft {
  const kind = template.kind === "preset" && !template.outputs.length && template.items.length ? "intake" : "cooking";
  const content = fromTemplate(template, kind, today);
  const items = kind === "cooking" ? content.items.filter(item => item.kind === "external" || template.outputs.some(o => o.product_id === item.product_id)) : content.items;
  const cooked = { ...content, items };
  return quickDraft(`template/${template.id}/${template.ref.revision}`, "template", cooked, [template.ref], { blocked: leftOutStock(template, cooked) });
}
/** The food.record (and preview) content of a quick draft; a plan's draft also states the fulfilment it was shown. */
export const quickCommandContent = (draft: QuickFoodDraft) => ({ ...foodCommandContent(draft.content), ...(draft.plan_fulfilled_by && draft.content.plan_id ? { plan_fulfilled_by: draft.plan_fulfilled_by } : {}) });
/** The same meal again today: contents and nutrition kept, stock rows unresolved and without a cooking allocation. */
export const quickFromRecent = (entry: FoodEntry, today: string): QuickFoodDraft => quickDraft(`recent/${entry.id}/${entry.ref.revision}`, "recent", duplicateOf(entry, today), []);
/** A meal eaten out or a prepared dish by its name only: no stock, no quantity, nutrition unknown (null, never 0). */
export function quickEatingOut(name: string, today: string): QuickFoodDraft {
  const title = name.trim();
  return quickDraft(`eating-out/${title}`, "eating_out", { ...emptyFood(today, "intake"), title, items: [{ kind: "external", description: title, quantity: null, unit: null }] }, []);
}
/** The full intake form for an eating-out name, for nutrition, memo or time. */
export const quickEatingOutForm = (name: string, today: string): FoodContent => name.trim() ? quickEatingOut(name, today).content : emptyFood(today, "intake");
/** A preset that only names meals eaten out or prepared dishes: listed with eating out, not with the stock templates. */
export const isEatingOutStaple = (entry: FoodEntry) => entry.kind === "preset" && entry.items.length > 0 && entry.items.every(item => item.kind === "external") && !entry.ingredients.length && !entry.outputs.length;
/** Active dated intakes up to today, newest first, one per title. */
export const quickRecent = (entries: FoodEntry[], today: string, limit: number): FoodEntry[] => {
  const seen = new Set<string>();
  return entries.filter(entry => entry.kind === "intake" && entry.status === "active" && entry.occurred_on !== null && entry.occurred_on <= today)
    .sort((a, b) => b.occurred_on!.localeCompare(a.occurred_on!) || a.id.localeCompare(b.id))
    .filter(entry => !seen.has(entry.title) && !!seen.add(entry.title)).slice(0, limit);
};
/** The first day of the 最近の摂取 window ending today. */
export const quickRecentFrom = (today: string, days = 14) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
export const quickActionLabel = (draft: QuickFoodDraft) => draft.source === "recent" ? `「${draft.content.title}」をもう一度記録` : `「${draft.content.title}」を${foodLabels[draft.content.kind]}として記録`;
export function quickSummary(content: FoodContent): string {
  const stock = content.items.filter(item => item.kind === "stock").length, external = content.items.length - stock;
  return [foodLabels[content.kind], content.ingredients.length && `材料${content.ingredients.length}件`, content.outputs.length && `出来上がり${content.outputs.length}件`, stock && `在庫から${stock}件`, external && `外食・惣菜${external}件`, content.nutrition ? "栄養あり" : "栄養は不明"].filter(Boolean).join(" · ");
}
/** Signed stock rows exactly as the content lists them; food.record alone turns them into movements. */
export function quickStockMoves(content: FoodContent): { product_id: string; sign: 1 | -1; quantity: number | null }[] {
  if (!timedFood(content.kind)) return [];
  const row = (sign: 1 | -1) => (r: StockInput) => ({ product_id: r.product_id, sign, quantity: r.quantity });
  return [...content.ingredients.map(row(-1)), ...content.outputs.map(row(1)), ...stockRows({ ...content, ingredients: [], outputs: [] }).map(row(-1))];
}
export const quickStockProducts = (content: FoodContent) => [...new Set(quickStockMoves(content).map(move => move.product_id))];
/**
 * unobserved: no stock check exists, so the amount stays unknown either way. observed: a stock check exists, so a new row
 * with an unresolved placement changes what it explains. short: the exact current stock is less than the known use.
 */
export type QuickStockState = "unobserved" | "observed" | "short";
export interface QuickStockCheck { product_id: string; name: string; unit: string; use: string | null; receive: string | null; projection: InventoryProjection; state: QuickStockState }
const micro = (value: number | string) => Math.round(Number(value) * 1e6);
const amountText = (moves: { quantity: number | null }[], unit: string) => {
  if (!moves.length) return null;
  const known = moves.filter(move => move.quantity !== null), unknown = moves.length - known.length;
  const sum = `${known.reduce((total, move) => total + micro(move.quantity!), 0) / 1e6}${unit}`;
  return !unknown ? sum : known.length ? `${sum}＋量が不明な行${unknown}件` : "量は不明";
};
/** Each Product the content moves, against its canonical current projection (read, never recomputed here). */
export function quickStockChecks(content: FoodContent, details: { product: { id: string; name: string; unit: string }; projection: InventoryProjection }[]): QuickStockCheck[] {
  const moves = quickStockMoves(content);
  return quickStockProducts(content).flatMap(id => {
    const detail = details.find(d => d.product.id === id);
    if (!detail) return [];
    const own = moves.filter(move => move.product_id === id), uses = own.filter(move => move.sign < 0), receives = own.filter(move => move.sign > 0);
    const { current, base } = detail.projection;
    const known = (list: typeof own) => list.every(move => move.quantity !== null);
    const net = (list: typeof own) => list.reduce((total, move) => total + micro(move.quantity!), 0);
    const short = current.status === "exact" && known(uses) && known(receives) && micro(current.quantity!) + net(receives) - net(uses) < 0;
    return [{ product_id: id, name: detail.product.name, unit: detail.product.unit, use: amountText(uses, detail.product.unit), receive: amountText(receives, detail.product.unit), projection: detail.projection, state: base === null ? "unobserved" : short ? "short" : "observed" }];
  });
}
/** A quick record saves on its one click only when nothing needs the person's review. */
export const quickNeedsReview = (preview: Pick<FoodPreview, "acknowledgement" | "blocking">, checks: QuickStockCheck[]) => !!preview.acknowledgement || !!preview.blocking || checks.some(check => check.state !== "unobserved");
