import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { InventoryProjection } from "@/contracts/lp2-inventory";
import { emptyFood, foodCommandContent, foodProductBasis, isEatingOutStaple, quickActionLabel, quickCommandContent, quickEatingOut, quickEatingOutForm, quickFromPlan, quickFromRecent, quickFromTemplate, quickFoodHowTo, quickNeedsReview, quickRecent, quickRecentFrom, quickStockChecks, quickStockMoves, quickStockProducts, quickSummary, type FoodEntry, type IntakeInput, type StockInput } from "@/features/lp2/food/model";
import { QuickFoodShortcutList, QuickStockChecks, type QuickFoodSection } from "@/features/lp2/food/QuickFoodPanel";

// #223 B07: すばやく記録 drafts are built from their source without a browser. Stock and nutrition results stay the
// server's (food.record after /api/lp2/food-preview); these helpers only shape the content and decide when to ask.
const today = "2093-05-14";
const rice = "20000000-0000-4000-8000-000000000001", curry = "20000000-0000-4000-8000-000000000002";
const names: Record<string, string> = { [rice]: "米", [curry]: "カレー（作り置き）" };
const stock = (product_id: string, quantity: number | null): StockInput => ({ product_id, quantity, position: { kind: "before_first" } });
const eat = (product_id: string, quantity: number | null): IntakeInput => ({ ...stock(product_id, quantity), kind: "stock", cooking_id: "30000000-0000-4000-8000-000000000009" });
const outside = (description: string): IntakeInput => ({ kind: "external", description, quantity: null, unit: null });
/** A stored entry whose parts and decision refs name each stock Product, as the API returns them. */
function entry(patch: Partial<FoodEntry> & Pick<FoodEntry, "id" | "kind">): FoodEntry {
  const full: FoodEntry = { ...emptyFood("2093-05-10", patch.kind), parts: [], status: "active", ref: { type: "food_entry", id: patch.id, revision: 2 }, decision_refs: [], movement_ids: [], recipe_snapshot: null, schedule_ref: null, allocation: null, plan: null, fulfilled_by: [], allocated_intakes: [], activity: null, ...patch };
  const rows = [...full.ingredients, ...full.outputs, ...full.items.flatMap(item => item.kind === "stock" ? [item] : [])];
  const ids = [...new Set(rows.map(row => row.product_id))];
  return { ...full, decision_refs: ids.map(id => ({ type: "product", id, revision: 4 })), parts: rows.map(row => ({ role: "ingredient", product_id: row.product_id, description: names[row.product_id], quantity: row.quantity === null ? null : String(row.quantity), unit: "食", cooking_id: null, movement_id: null })) };
}
const nutrition = { basis_quantity: 1, basis_unit: "食", source: "表示", certainty: "label" as const, energy_kcal: 600, protein_g: null, fat_g: null, carbohydrate_g: null };
const plan = entry({ id: "30000000-0000-4000-8000-000000000001", kind: "plan", title: "カレー", occurred_on: today, note: "甘口", ingredients: [stock(rice, 3)], outputs: [stock(curry, 3)], items: [{ ...stock(curry, 1), kind: "stock" }, outside("サラダ")], nutrition });
const projection = (observed: boolean, current: InventoryProjection["current"]): InventoryProjection => ({
  base: observed ? { observation_id: "40000000-0000-4000-8000-000000000001", sequence: 1, covered_through_revision: 1, value: { kind: "exact", quantity: current.quantity ?? "0" }, observed_on: today } : null,
  current, reasons: observed ? [] : ["no_observation"], post_base: { count: 0, known_delta: "0", unknown_quantity_count: 0, receive_count: 0, outflow_count: 0 },
  unresolved_count: 0, covered_count: 0, historical_count: 0, recorded: { count: 0, known_delta: "0", unknown_quantity_count: 0 }, opening: observed ? "observed" : "unknown",
});
const exact = (quantity: string) => ({ status: "exact" as const, quantity, level: null, computed_quantity: null });
const unobserved = { status: "not_observed" as const, quantity: null, level: null, computed_quantity: null };
const detail = (id: string, value: InventoryProjection) => ({ product: { id, name: names[id], unit: "食" }, projection: value });

describe("quick food drafts (#223)", () => {
  it("cooks a known plan today with its own contents, quantities and stock rows, and pins the plan version", () => {
    const draft = quickFromPlan(plan, today);
    expect(draft).toMatchObject({ source: "plan", key: `plan/${plan.id}/2`, basis: [plan.ref], blocked: null, plan_fulfilled_by: [] });
    expect(draft.content).toMatchObject({ kind: "cooking", title: "カレー", occurred_on: today, note: "甘口", plan_id: plan.id, nutrition });
    expect(draft.content.ingredients.map(row => [row.product_id, row.quantity, row.position.kind])).toEqual([[rice, 3, "unresolved"]]);
    expect(draft.content.outputs.map(row => [row.product_id, row.quantity, row.position.kind])).toEqual([[curry, 3, "unresolved"]]);
    // The same-time serving is eaten from this cooking (no other allocation), so the cooked dish is not consumed twice.
    expect(draft.content.items).toEqual([expect.objectContaining({ kind: "stock", product_id: curry, quantity: 1, cooking_id: null }), outside("サラダ")]);
    expect(foodProductBasis(draft.content)).toEqual([{ type: "product", id: rice, revision: 4 }, { type: "product", id: curry, revision: 4 }]);
    expect(quickActionLabel(draft)).toBe("「カレー」を調理として記録");
    expect(quickSummary(draft.content)).toBe("調理 · 材料1件 · 出来上がり1件 · 在庫から1件 · 外食・惣菜1件 · 栄養あり");
    // No time is sent: food.record content carries no activity field.
    expect(foodCommandContent(draft.content)).not.toHaveProperty("activity");
    // #231 B07-02: the record states the plan's fulfilment it was shown, so a plan carried out since is refused.
    expect(quickCommandContent(draft)).toEqual({ ...foodCommandContent(draft.content), plan_fulfilled_by: [] });
    const shownDone = quickFromPlan({ ...plan, fulfilled_by: [{ id: "30000000-0000-4000-8000-00000000000a", kind: "cooking", title: "カレー", occurred_on: today, status: "active" }] }, today);
    expect(quickCommandContent(shownDone).plan_fulfilled_by).toEqual(["30000000-0000-4000-8000-00000000000a"]);
    // Other sources send no such field.
    expect(quickCommandContent(quickEatingOut("定食", today))).not.toHaveProperty("plan_fulfilled_by");
  });
  it("#231 B07-01: never drops a plan's eaten stock that is not one of its outputs; it asks for the full form instead", () => {
    const yogurt = "20000000-0000-4000-8000-000000000003";
    names[yogurt] = "ヨーグルト";
    const mixed = entry({ id: "30000000-0000-4000-8000-00000000000b", kind: "plan", title: "カレーとヨーグルト", occurred_on: today, ingredients: [stock(rice, 3)], outputs: [stock(curry, 3)], items: [{ ...stock(curry, 1), kind: "stock" }, { ...stock(yogurt, 1), kind: "stock" }] });
    const draft = quickFromPlan(mixed, today);
    expect(draft.blocked).toContain("ヨーグルト");
    expect(draft.blocked).toContain("変えて記録");
    // The one-click start is disabled; 変えて記録 still opens the cooking with its plan.
    expect(draft.content).toMatchObject({ kind: "cooking", plan_id: mixed.id });
    // A plan that only eats (no outputs) keeps every eaten row and is recorded in one click.
    const eatOnly = entry({ id: "30000000-0000-4000-8000-00000000000c", kind: "plan", title: "朝", occurred_on: today, items: [{ ...stock(curry, 1), kind: "stock" }, { ...stock(yogurt, 1), kind: "stock" }] });
    expect(quickFromPlan(eatOnly, today)).toMatchObject({ blocked: null, content: { kind: "intake" } });
    expect(quickFromPlan(eatOnly, today).content.items).toHaveLength(2);
  });
  it("eats a plan that makes nothing, and asks for the full form when a plan has nothing to record", () => {
    const meal = entry({ id: "30000000-0000-4000-8000-000000000002", kind: "plan", title: "残りのカレー", occurred_on: today, items: [{ ...stock(curry, 1), kind: "stock" }] });
    expect(quickFromPlan(meal, today).content).toMatchObject({ kind: "intake", ingredients: [], outputs: [], items: [expect.objectContaining({ product_id: curry, quantity: 1 })] });
    const vague = entry({ id: "30000000-0000-4000-8000-000000000003", kind: "plan", title: "何か", occurred_on: today });
    expect(quickFromPlan(vague, today).blocked).toContain("変えて記録");
    const cookOnly = entry({ id: "30000000-0000-4000-8000-000000000004", kind: "recipe", title: "下ごしらえ", ingredients: [stock(rice, 1)] });
    expect(quickFromTemplate(cookOnly, today).blocked).toContain("出来上がり品");
  });
  it("eats a preset and cooks a recipe, pinning the template version and keeping only this cooking's servings", () => {
    const preset = entry({ id: "30000000-0000-4000-8000-000000000005", kind: "preset", title: "朝ごはん", items: [{ ...stock(curry, 1), kind: "stock" }], nutrition });
    const eaten = quickFromTemplate(preset, today);
    expect(eaten.content).toMatchObject({ kind: "intake", occurred_on: today, recipe_id: preset.id, recipe_revision: 2, plan_id: null, nutrition });
    expect(eaten.basis).toEqual([preset.ref]);
    const recipe = entry({ id: "30000000-0000-4000-8000-000000000006", kind: "recipe", title: "カレーを作る", ingredients: [stock(rice, 3)], outputs: [stock(curry, 3)], items: [{ ...stock(curry, 1), kind: "stock" }, { ...stock(rice, 1), kind: "stock" }] });
    const cooked = quickFromTemplate(recipe, today);
    expect(cooked.content.kind).toBe("cooking");
    expect(cooked.content.items.map(item => item.kind === "stock" ? item.product_id : item.description)).toEqual([curry]);
    // #231 B07-01: the eaten 米 is not an output, so the one click would drop it: the recipe asks for the full form.
    expect(cooked.blocked).toContain("米");
    const cleanRecipe = entry({ ...recipe, items: [{ ...stock(curry, 1), kind: "stock" }] });
    expect(quickFromTemplate(cleanRecipe, today).blocked).toBeNull();
  });
  it("records a recent intake again today without its old placement, allocation or plan", () => {
    const lunch = entry({ id: "30000000-0000-4000-8000-000000000007", kind: "intake", title: "昼食", occurred_on: "2093-05-12", plan_id: plan.id, items: [eat(curry, 1), outside("みそ汁")], nutrition });
    const again = quickFromRecent(lunch, today);
    expect(again).toMatchObject({ source: "recent", basis: [], blocked: null });
    expect(again.content).toMatchObject({ kind: "intake", occurred_on: today, plan_id: null, nutrition });
    expect(again.content.items[0]).toMatchObject({ kind: "stock", product_id: curry, quantity: 1, cooking_id: null, position: { kind: "unresolved" } });
    expect(quickActionLabel(again)).toBe("「昼食」をもう一度記録");
  });
  it("records a meal eaten out by its name only: no stock, no quantity and unknown nutrition, never 0", () => {
    const draft = quickEatingOut("  駅前の定食  ", today);
    expect(draft.content).toMatchObject({ kind: "intake", title: "駅前の定食", occurred_on: today, nutrition: null, ingredients: [], outputs: [], items: [outside("駅前の定食")] });
    expect(quickStockMoves(draft.content)).toEqual([]);
    expect(quickSummary(draft.content)).toBe("摂取 · 外食・惣菜1件 · 栄養は不明");
    expect(quickEatingOutForm("駅前の定食", today)).toEqual(draft.content);
    expect(quickEatingOutForm("  ", today)).toEqual(emptyFood(today, "intake"));
    const staple = entry({ id: "30000000-0000-4000-8000-000000000008", kind: "preset", title: "社食", items: [outside("社食の日替わり")] });
    expect(isEatingOutStaple(staple)).toBe(true);
    expect(quickFromTemplate(staple, today).content).toMatchObject({ kind: "intake", nutrition: null, items: [outside("社食の日替わり")] });
    expect(isEatingOutStaple(entry({ id: staple.id, kind: "preset", title: "朝", items: [{ ...stock(curry, 1), kind: "stock" }] }))).toBe(false);
    expect(isEatingOutStaple(entry({ id: staple.id, kind: "recipe", title: "外", items: [outside("外")] }))).toBe(false);
  });
  it("lists recent active intakes up to today, newest first and one per title", () => {
    const intake = (id: string, title: string, occurred_on: string | null, status = "active") => entry({ id, kind: "intake", title, occurred_on, status, items: [outside(title)] });
    const rows = [intake("a1", "昼食", "2093-05-10"), intake("a2", "昼食", "2093-05-13"), intake("a3", "夕食", "2093-05-12"), intake("a4", "未来", "2093-05-20"), intake("a5", "取消", "2093-05-13", "cancelled"), intake("a6", "日付なし", null), intake("a7", "朝食", "2093-05-11")];
    expect(quickRecent(rows, today, 5).map(row => row.id)).toEqual(["a2", "a3", "a7"]);
    expect(quickRecent(rows, today, 2).map(row => row.id)).toEqual(["a2", "a3"]);
    expect(quickRecentFrom(today)).toBe("2093-04-30");
    expect(quickRecentFrom("2093-03-01", 1)).toBe("2093-02-28");
  });
});

describe("quick food stock review (#223)", () => {
  const cooking = quickFromPlan(plan, today).content;
  it("reads each moved Product once with its signed rows exactly as the content lists them", () => {
    expect(quickStockMoves(cooking)).toEqual([{ product_id: rice, sign: -1, quantity: 3 }, { product_id: curry, sign: 1, quantity: 3 }, { product_id: curry, sign: -1, quantity: 1 }]);
    expect(quickStockProducts(cooking)).toEqual([rice, curry]);
    expect(quickStockMoves({ ...plan, kind: "plan" })).toEqual([]);
  });
  it("saves on one click only when no Product has a stock check and the preview needs no acknowledgement", () => {
    const quiet = quickStockChecks(cooking, [detail(rice, projection(false, unobserved)), detail(curry, projection(false, unobserved))]);
    expect(quiet.map(check => [check.name, check.use, check.receive, check.state])).toEqual([["米", "3食", null, "unobserved"], ["カレー（作り置き）", "1食", "3食", "unobserved"]]);
    const clean = { acknowledgement: null, blocking: null };
    expect(quickNeedsReview(clean, quiet)).toBe(false);
    expect(quickNeedsReview({ ...clean, acknowledgement: "digest" }, quiet)).toBe(true);
    expect(quickNeedsReview({ ...clean, blocking: { message: "先に摂取を訂正してください。", records: [] } }, quiet)).toBe(true);
    // A Product the server did not return is not guessed.
    expect(quickStockChecks(cooking, [detail(rice, projection(false, unobserved))]).map(check => check.product_id)).toEqual([rice]);
  });
  it("asks before using more than the exact current stock, and before adding a row an existing stock check must explain", () => {
    const short = quickStockChecks(cooking, [detail(rice, projection(true, exact("1"))), detail(curry, projection(true, exact("0")))]);
    // 米: 1 − 3 < 0 is short. カレー: 0 + 3 − 1 = 2 received by this same cooking, so only observed.
    expect(short.map(check => check.state)).toEqual(["short", "observed"]);
    expect(quickNeedsReview({ acknowledgement: null, blocking: null }, short)).toBe(true);
    const enough = quickStockChecks(cooking, [detail(rice, projection(true, exact("5")))]);
    expect(enough[0].state).toBe("observed");
    // An unknown quantity is never treated as zero: the shortage cannot be known, the amount says so.
    const unknown = { ...cooking, ingredients: [stock(rice, null), stock(rice, 2)] };
    const check = quickStockChecks(unknown, [detail(rice, projection(true, exact("1")))])[0];
    expect(check).toMatchObject({ use: "2食＋量が不明な行1件", state: "observed" });
    expect(quickStockChecks({ ...cooking, ingredients: [stock(rice, null)] }, [detail(rice, projection(false, unobserved))])[0].use).toBe("量は不明");
  });
});

describe("quick food markup (#223)", () => {
  const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
  const noop = () => {};
  const ready = (source: QuickFoodSection["source"], drafts: QuickFoodSection["drafts"], note?: string): QuickFoodSection => ({ source, state: "ready", drafts, note });
  const many = Array.from({ length: 3 }, (_, i) => quickEatingOut(`弁当${i + 1}`, today));
  it("shows the four sources with one-click starts, 変えて記録 entries and the name-only eating out field", () => {
    const vague = quickFromPlan(entry({ id: "30000000-0000-4000-8000-000000000003", kind: "plan", title: "何か", occurred_on: today }), today);
    const markup = html(createElement(QuickFoodShortcutList, { today, limit: 2, onPick: noop, onCustomize: noop, sections: [
      ready("plan", [quickFromPlan(plan, today), vague], "実施を記録済みの献立 1件は除いています。"), ready("template", []), ready("recent", many), ready("eating_out", []),
    ] }));
    for (const heading of ["今日の献立", "定番・レシピ", "最近の摂取", "外食・惣菜（名称のみ）"]) expect(markup).toContain(`<h3>${heading}</h3>`);
    expect(markup).toMatch(/<button type="button" class="lp2-button lp2-primary lp2-button-sm">「カレー」を調理として記録<\/button>/);
    expect(markup).toMatch(/<button disabled="" type="button"[^>]*>「何か」を摂取として記録<\/button>/);
    expect(markup).toContain('aria-label="「カレー」を変えて記録"');
    expect(markup).toContain("実施を記録済みの献立 1件は除いています。");
    expect(markup).toContain("定番・レシピはまだありません。");
    // Beyond the limit the rest folds away; no source is dropped.
    expect(markup).toContain("<summary>ほかに1件</summary>");
    expect(markup).toContain("「弁当3」を摂取として記録");
    expect(markup).toMatch(/<label for="[^"]+">外食・惣菜の名前<\/label>/);
    expect(markup).toMatch(/<input[^>]*required=""/);
    expect(markup).toContain(">名前だけで記録</button>");
    expect(markup).toContain(">詳しく入力</button>");
    // Loaded and nothing failed: no live region besides the content, no alert.
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain('role="status"');
  });
  it("marks loading and failed sources and makes every start aria-disabled (not natively disabled) while busy", () => {
    const markup = html(createElement(QuickFoodShortcutList, { today, disabled: true, onPick: noop, onCustomize: noop, onReload: noop, sections: [
      { source: "plan", state: "loading", drafts: [] }, { source: "template", state: "failed", drafts: [] }, ready("recent", many.slice(0, 1)), ready("eating_out", []),
    ] }));
    expect(markup).toContain('<p role="status" class="lp2-hint">候補を読み込んでいます…</p>');
    expect(markup).toContain("すばやく記録の候補の一部を読み込めませんでした。");
    expect(markup).toContain(">候補を再読込</button>");
    // #231 B05/B06: the start just pressed keeps focus, so busy is aria-disabled; the Button ignores its presses.
    expect(markup).toMatch(/<button aria-disabled="true" type="button"[^>]*>「弁当1」を摂取として記録<\/button>/);
    expect(markup).toMatch(/<button aria-disabled="true" type="submit"[^>]*>名前だけで記録<\/button>/);
    expect(markup).toMatch(/<button aria-disabled="true" type="button"[^>]*>詳しく入力<\/button>/);
    expect(markup).toMatch(/<button aria-disabled="true" aria-label="「弁当1」を変えて記録"/);
    expect(markup).not.toContain('disabled=""');
  });
  it("explains a quick record in one text that does not promise to record a source one click refuses", () => {
    const text = quickFoodHowTo(today);
    expect(text).toContain(`今日（${today}）の日付で`);
    expect(text).not.toContain("そのまま記録");
    expect(text).toContain("ワンクリックで記録できない候補");
    expect(text).toContain("「変えて記録」から入力してください");
  });
  it("states each moved Product's stock in words, with the shortage announced as a warning", () => {
    const checks = quickStockChecks(quickFromPlan(plan, today).content, [detail(rice, projection(true, exact("1"))), detail(curry, projection(false, unobserved))]);
    const markup = html(createElement(QuickStockChecks, { checks }));
    expect(markup).toContain("<strong>米</strong>");
    expect(markup).toContain("在庫が足りません");
    expect(markup).toContain('<span class="lp2-visually-hidden">注意：</span>');
    expect(markup).toContain("使う量 3食 ／ 今の在庫 ");
    expect(markup).toContain("残量確認なし");
    expect(markup).toContain("使う量 1食 ／ 入る量 3食");
    expect(html(createElement(QuickStockChecks, { checks: [] }))).toBe("");
  });
});
