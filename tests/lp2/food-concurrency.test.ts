import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Lp2FoodService } from "../../src/lp2/food";
import { EmbeddedLp2Store } from "../../src/lp2/store";

const store = new EmbeddedLp2Store(), food = new Lp2FoodService(store), owner = randomUUID();
beforeAll(() => store.initialize(), 30000);
afterAll(() => store.close());
const content = (title: string) => ({ kind: "recipe" as const, title, occurred_on: null, note: "", ingredients: [], outputs: [], items: [], recipe_id: null, nutrition: null });
async function create(title: string) {
  const value = content(title), preview = await food.preview(owner, value);
  return food.record(owner, { ...value, operation_key: randomUUID(), expected_revisions: preview.refs });
}
it("refuses to refresh a stale edit or cancellation into current revisions silently", async () => {
  const saved = await create("表示時の内容"), seen = await food.get(owner, saved.entry_id);
  const changed = { ...content("別画面の訂正"), entry_id: saved.entry_id, action: "correct" };
  const preview = await food.preview(owner, changed);
  await food.correct(owner, { ...content("別画面の訂正"), entry_id: saved.entry_id, operation_key: randomUUID(), expected_revisions: preview.refs });
  await expect(food.preview(owner, { ...content("古い画面からの入力"), entry_id: saved.entry_id, action: "correct", basis_refs: [seen.ref] })).rejects.toMatchObject({ code: "revision_conflict" });
  await expect(food.preview(owner, { action: "cancel", entry_id: saved.entry_id, basis_refs: [seen.ref] })).rejects.toMatchObject({ code: "revision_conflict" });
  expect((await food.get(owner, saved.entry_id)).title).toBe("別画面の訂正");
});
it("binds adopted recipe contents to their reviewed revision", async () => {
  const recipe = await create("採用した版1"), seen = await food.get(owner, recipe.entry_id);
  const update = { ...content("後から版2"), action: "correct", entry_id: recipe.entry_id };
  const preview = await food.preview(owner, update);
  await food.correct(owner, { ...content("後から版2"), entry_id: recipe.entry_id, operation_key: randomUUID(), expected_revisions: preview.refs });
  await expect(food.preview(owner, { ...content("定番"), kind: "preset", recipe_id: recipe.entry_id, recipe_revision: seen.ref.revision })).rejects.toMatchObject({ code: "revision_conflict" });
  const current = await food.get(owner, recipe.entry_id), fresh = { ...content("定番"), kind: "preset", recipe_id: recipe.entry_id, recipe_revision: current.ref.revision };
  const reviewed = await food.preview(owner, fresh), adopted = await food.record(owner, { ...fresh, operation_key: randomUUID(), expected_revisions: reviewed.refs });
  expect((await food.get(owner, adopted.entry_id)).recipe_snapshot).toMatchObject({ revision: 2, title: "後から版2" });
});
