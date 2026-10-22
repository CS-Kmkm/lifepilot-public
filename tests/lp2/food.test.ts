import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FoodContent } from "../../src/contracts/lp2-food";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

const key = () => randomUUID();
const position = { kind: "before_first" as const };
const base = { title: "夕食", occurred_on: "2026-10-20" };
const external: FoodContent = { kind: "intake", ...base, items: [{ kind: "external", description: "定食", quantity: 1, unit: "食" }] };
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, food: Lp2FoodService, inventory: Lp2InventoryService, products: Lp2ProductService;
    beforeAll(async () => { store = factory(); await store.initialize(); food = new Lp2FoodService(store); inventory = new Lp2InventoryService(store); products = new Lp2ProductService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const product = async (owner: string, kind: "material" | "prepared") => (await products.createProduct(owner, { operation_key: key(), name: kind === "material" ? "米" : "ご飯", unit: "食", product_kind: kind, domains: ["food"] })).product_id;
    const record = async (owner: string, content: FoodContent) => food.record(owner, { ...content, operation_key: key(), expected_revisions: (await food.preview(owner, content)).refs });
    const cooking = async (owner: string) => { const material = await product(owner, "material"), prepared = await product(owner, "prepared"); const content: FoodContent = { kind: "cooking", ...base, ingredients: [{ product_id: material, quantity: 2, position }], outputs: [{ product_id: prepared, quantity: 3, position }] }; return { material, prepared, content, result: await record(owner, content) }; };

    it("cooks 3, allocates intake 1 and preserves shared stock and ingredient consumption", async () => {
      const owner = key(), c = await cooking(owner);
      await record(owner, { kind: "intake", ...base, items: [{ kind: "stock", product_id: c.prepared, quantity: 1, position, cooking_id: c.result.entry_id }] });
      expect((await inventory.getInventory(owner, c.material)).projection.recorded.known_delta).toBe("-2");
      expect((await inventory.getInventory(owner, c.prepared)).projection.recorded.known_delta).toBe("2");
      expect((await food.get(owner, c.result.entry_id)).allocation).toEqual({ produced: "3", consumed: "1", remaining: "2" });
      const before = await exportLp2(store, owner);
      const preview = await food.preview(owner, { action: "cancel", entry_id: c.result.entry_id });
      expect(preview.consequences.requires_reconciliation).toBe(true);
      await expect(food.cancel(owner, { entry_id: c.result.entry_id, operation_key: key(), expected_revisions: preview.refs })).rejects.toMatchObject({ code: "food_conflict" });
      expect((await exportLp2(store, owner)).tables.stock_movements).toEqual(before.tables.stock_movements);
    });
    it("records cooking and immediate intake atomically and rejects over-allocation without partial rows", async () => {
      const owner = key(), prepared = await product(owner, "prepared");
      const content: FoodContent = { kind: "cooking", ...base, outputs: [{ product_id: prepared, quantity: 3, position }], items: [{ kind: "stock", product_id: prepared, quantity: 1, position }] };
      const result = await record(owner, content);
      expect((await food.get(owner, result.entry_id)).allocation?.remaining).toBe("2");
      const before = (await exportLp2(store, owner)).tables.records.length;
      await expect(record(owner, { ...content, outputs: [{ product_id: prepared, quantity: 1, position }], items: [{ kind: "stock", product_id: prepared, quantity: 2, position }] })).rejects.toMatchObject({ code: "food_conflict" });
      expect((await exportLp2(store, owner)).tables.records).toHaveLength(before);
    });
    it("external meals create no inventory or financial facts; unknowns remain unknown", async () => {
      const owner = key(); await record(owner, external);
      const t = (await exportLp2(store, owner)).tables;
      expect(t.products).toHaveLength(0); expect(t.purchases).toHaveLength(0); expect(t.transactions).toHaveLength(0); expect(t.stock_movements).toHaveLength(0);
      expect((await food.nutritionSummary(owner, {})).nutrients.energy_kcal).toEqual({ known_sum: "0", known_count: 0, unknown_count: 1 });
    });
    it("scales explicit compatible nutrition and excludes unknown or incompatible nutrients", async () => {
      const owner = key(), nutrition = { basis_quantity: 2, basis_unit: "食", source: "ラベル", certainty: "label" as const, energy_kcal: 600, protein_g: null, fat_g: 0, carbohydrate_g: 50 };
      await record(owner, { ...external, nutrition });
      await record(owner, { ...external, nutrition: { ...nutrition, basis_unit: "g" } });
      const summary = await food.nutritionSummary(owner, {});
      expect(summary.nutrients.energy_kcal).toEqual({ known_sum: "300", known_count: 1, unknown_count: 1 });
      expect(summary.nutrients.protein_g.unknown_count).toBe(2);
      expect(summary.nutrients.fat_g).toEqual({ known_sum: "0", known_count: 1, unknown_count: 1 });
    });
    it("preserves recipe version snapshots through revisions, retirement and cancellation", async () => {
      const owner = key(), recipe = await record(owner, { kind: "recipe", ...base });
      const meal = await record(owner, { ...external, recipe_id: recipe.entry_id });
      const update = { kind: "recipe" as const, ...base, title: "新版", entry_id: recipe.entry_id, action: "correct" as const };
      const { action: _action, ...correction } = update; void _action;
      await food.correct(owner, { ...correction, operation_key: key(), expected_revisions: (await food.preview(owner, update)).refs });
      expect((await food.get(owner, meal.entry_id)).recipe_snapshot).toMatchObject({ title: base.title, revision: 1 });
      const preview = await food.preview(owner, { action: "cancel", entry_id: recipe.entry_id });
      await food.cancel(owner, { entry_id: recipe.entry_id, operation_key: key(), expected_revisions: preview.refs });
      expect((await food.get(owner, meal.entry_id)).recipe_snapshot?.title).toBe(base.title);
    });
    it("protects owned stock against generic service and direct SQL mutation", async () => {
      const owner = key(), c = await cooking(owner), entry = await food.get(owner, c.result.entry_id), movement = entry.movement_ids[0];
      await expect(inventory.previewImpact(owner, { action: "movement.cancel", movement_id: movement })).rejects.toMatchObject({ code: "food_conflict" });
      await expect(store.transact(owner, async tx => { await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, movement]); })).rejects.toThrow(/food invariant/);
      expect((await inventory.getMovement(owner, movement)).movement.status).toBe("active");
    });
    it("checks stale refs, owner isolation and immutable operation replay after cancellation", async () => {
      const owner = key(), input = { ...external, operation_key: key(), expected_revisions: [] }, result = await food.record(owner, input);
      await expect(food.get(key(), result.entry_id)).rejects.toMatchObject({ code: "not_found" });
      await expect(food.correct(owner, { ...external, entry_id: result.entry_id, operation_key: key(), expected_revisions: [] })).rejects.toMatchObject({ code: "revision_conflict" });
      const preview = await food.preview(owner, { action: "cancel", entry_id: result.entry_id });
      await food.cancel(owner, { operation_key: key(), entry_id: result.entry_id, expected_revisions: preview.refs });
      expect(await food.record(owner, input)).toEqual(result);
      expect((await food.get(owner, result.entry_id)).status).toBe("cancelled");
      expect((await food.get(owner, result.entry_id)).items).toHaveLength(1);
    });
    it("corrects/cancels unobserved cooking and, after an observation, only with the exact acknowledged impact", async () => {
      const owner = key(), c = await cooking(owner), update = { ...c.content, entry_id: c.result.entry_id, action: "correct" };
      const preview = await food.preview(owner, update);
      expect(preview.acknowledgement).toBeNull();
      await food.correct(owner, { ...c.content, entry_id: c.result.entry_id, title: "訂正", operation_key: key(), expected_revisions: preview.refs });
      expect((await inventory.getInventory(owner, c.prepared)).projection.recorded.known_delta).toBe("3");
      const observation = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: c.prepared, value: { kind: "exact", quantity: 3 } });
      await inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: c.prepared, value: { kind: "exact", quantity: 3 }, covers_all_recorded_actuals: true, expected_revisions: observation.refs, impact_acknowledgement: observation.acknowledgement });
      // A covered cooking keeps its cohort: correcting its yield leaves the observed current amount unchanged.
      const correction = { ...c.content, outputs: [{ product_id: c.prepared, quantity: 4, position }], entry_id: c.result.entry_id };
      const reviewed = await food.preview(owner, { ...correction, action: "correct" });
      expect(reviewed.consequences.requires_reconciliation).toBe(true);
      expect(reviewed.acknowledgement).toMatch(/^[0-9a-f]{32}$/);
      const prepared = reviewed.impacts.find(i => i.product_id === c.prepared)!;
      expect(prepared.before.current).toMatchObject({ status: "exact", quantity: "3" });
      expect(prepared.after.current).toMatchObject({ status: "exact", quantity: "3" });
      expect(prepared.after.recorded.known_delta).toBe("4");
      const before = await exportLp2(store, owner);
      await expect(food.correct(owner, { ...correction, title: "訂正", operation_key: key(), expected_revisions: reviewed.refs })).rejects.toMatchObject({ code: "impact_changed" });
      await expect(food.correct(owner, { ...correction, title: "訂正", operation_key: key(), expected_revisions: reviewed.refs, impact_acknowledgement: "0".repeat(32) })).rejects.toMatchObject({ code: "impact_changed" });
      expect((await exportLp2(store, owner)).tables.stock_movements).toEqual(before.tables.stock_movements);
      await food.correct(owner, { ...correction, title: "訂正", operation_key: key(), expected_revisions: reviewed.refs, impact_acknowledgement: reviewed.acknowledgement });
      expect((await inventory.getInventory(owner, c.prepared)).projection).toMatchObject({ current: { status: "exact", quantity: "3" }, recorded: { known_delta: "4" } });
      // An acknowledgement is bound to the facts it was computed from.
      const stale = await food.preview(owner, { action: "cancel", entry_id: c.result.entry_id });
      await expect(food.cancel(owner, { operation_key: key(), entry_id: c.result.entry_id, expected_revisions: stale.refs, impact_acknowledgement: reviewed.acknowledgement })).rejects.toMatchObject({ code: "impact_changed" });
      expect(stale.impacts.find(i => i.product_id === c.prepared)!.after.recorded.known_delta).toBe("0");
      await food.cancel(owner, { operation_key: key(), entry_id: c.result.entry_id, expected_revisions: stale.refs, impact_acknowledgement: stale.acknowledgement });
      expect((await inventory.getInventory(owner, c.prepared)).projection.recorded.known_delta).toBe("0");
      expect((await inventory.getInventory(owner, c.material)).projection.recorded.known_delta).toBe("0");
      const history = await food.history(owner, c.result.entry_id);
      expect(history.versions.map(v => [v.revision, v.title, v.parts.filter(p => p.movement_id).length])).toEqual([[4, "訂正", 0], [3, "訂正", 2], [2, "訂正", 2], [1, "夕食", 2]]);
    });
    it("names the allocated intakes that block a cooking cancellation", async () => {
      const owner = key(), c = await cooking(owner);
      const intake = await record(owner, { kind: "intake", ...base, title: "昼食", items: [{ kind: "stock", product_id: c.prepared, quantity: 1, position, cooking_id: c.result.entry_id }] });
      expect((await food.get(owner, c.result.entry_id)).allocated_intakes.map(i => i.id)).toEqual([intake.entry_id]);
      const preview = await food.preview(owner, { action: "cancel", entry_id: c.result.entry_id });
      expect(preview.blocking?.records.map(r => r.title)).toEqual(["昼食"]);
      expect(preview.acknowledgement).toBeNull();
      await expect(food.cancel(owner, { operation_key: key(), entry_id: c.result.entry_id, expected_revisions: preview.refs })).rejects.toMatchObject({ code: "food_conflict" });
      const freed = await food.preview(owner, { action: "cancel", entry_id: intake.entry_id });
      await food.cancel(owner, { operation_key: key(), entry_id: intake.entry_id, expected_revisions: freed.refs, impact_acknowledgement: freed.acknowledgement });
      const now = await food.preview(owner, { action: "cancel", entry_id: c.result.entry_id });
      expect(now.blocking).toBeNull();
      await food.cancel(owner, { operation_key: key(), entry_id: c.result.entry_id, expected_revisions: now.refs, impact_acknowledgement: now.acknowledgement });
      expect((await food.get(owner, c.result.entry_id)).status).toBe("cancelled");
    });
    it("links a weekly plan to the cooking that carried it out and proposes only exact shortages", async () => {
      const owner = key(), material = await product(owner, "material"), prepared = await product(owner, "prepared");
      const plan = await record(owner, { kind: "plan", title: "カレー", occurred_on: "2026-10-21", ingredients: [{ product_id: material, quantity: 5, position }] });
      await record(owner, { kind: "plan", title: "未定量", occurred_on: "2026-10-22", ingredients: [{ product_id: material, quantity: null, position }] });
      const shopping = await food.shopping(owner, { from: "2026-10-19", to: "2026-10-25" });
      expect(shopping.plan_count).toBe(2);
      expect(shopping.lines).toMatchObject([{ product_id: material, planned_known: "5", planned_unknown_count: 1, shortage: null, current: { status: "not_observed" } }]);
      const observation = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: material, value: { kind: "exact", quantity: 2 } });
      await inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: material, value: { kind: "exact", quantity: 2 }, covers_all_recorded_actuals: true, expected_revisions: observation.refs, impact_acknowledgement: observation.acknowledgement });
      expect((await food.shopping(owner, { from: "2026-10-21", to: "2026-10-21" })).lines).toMatchObject([{ planned_known: "5", shortage: "3", current: { status: "exact", quantity: "2" } }]);
      await expect(record(owner, { kind: "recipe", title: "誤り", occurred_on: null, plan_id: plan.entry_id })).rejects.toMatchObject({ code: "food_conflict" });
      const cooked = await record(owner, { kind: "cooking", title: "カレー", occurred_on: "2026-10-21", plan_id: plan.entry_id, ingredients: [{ product_id: material, quantity: 2, position: { kind: "after_observation", observation_id: (await inventory.getInventory(owner, material)).projection.base!.observation_id! } }], outputs: [{ product_id: prepared, quantity: 4, position }] });
      expect((await food.get(owner, cooked.entry_id)).plan).toMatchObject({ id: plan.entry_id, kind: "plan", title: "カレー" });
      expect((await food.get(owner, plan.entry_id)).fulfilled_by.map(f => f.id)).toEqual([cooked.entry_id]);
      expect((await food.shopping(owner, { from: "2026-10-21", to: "2026-10-21" })).lines).toEqual([]);
      const bundle = await exportLp2(store, owner), tampered = structuredClone(bundle);
      tampered.tables.food_versions.find(v => v.plan_id)!.plan_id = cooked.entry_id;
      await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      const destination = key(); await restoreLp2(store, destination, bundle, owner);
      expect((await food.get(destination, plan.entry_id)).fulfilled_by.map(f => f.id)).toEqual([cooked.entry_id]);
    });
    it("creates date Schedules for weekly meal plans without consuming stock and pages cancelled/undated rows", async () => {
      const owner = key();
      await record(owner, { kind: "plan", ...base });
      await record(owner, { kind: "preset", title: "定番", occurred_on: null });
      const plans = await food.list(owner, { limit: 1 });
      expect(plans.total_count).toBe(2); expect(plans.has_more).toBe(true);
      expect((await food.list(owner, { limit: 1, cursor: plans.next_cursor })).items).toHaveLength(1);
      await expect(async () => food.list(key(), { cursor: plans.next_cursor })).rejects.toMatchObject({ code: "invalid_input" });
      const t = (await exportLp2(store, owner)).tables;
      expect(t.schedules).toHaveLength(1); expect(t.stock_movements).toHaveLength(0);
      await expect(record(owner, { kind: "plan", title: "日付なし", occurred_on: null })).rejects.toMatchObject({ code: "food_conflict" });
    });
    it("roundtrips all food families and movement ownership into an independent fresh owner", async () => {
      const owner = key(), c = await cooking(owner);
      await record(owner, { ...external, nutrition: { basis_quantity: 1, basis_unit: "食", source: "ラベル", certainty: "label", energy_kcal: 500, protein_g: null, fat_g: null, carbohydrate_g: null }, items: [{ kind: "stock", product_id: c.prepared, quantity: 1, position, cooking_id: c.result.entry_id }] });
      await record(owner, { kind: "recipe", ...base }); await record(owner, { kind: "preset", ...base }); await record(owner, { kind: "plan", ...base });
      const bundle = await exportLp2(store, owner), destination = key();
      await restoreLp2(store, destination, bundle, owner);
      expect((await food.list(destination, {})).total_count).toBe(5);
      expect((await food.get(destination, c.result.entry_id)).allocation?.remaining).toBe("2");
      for (const mutate of [
        (b: typeof bundle) => { b.tables.food_parts.find(p => p.movement_id)!.movement_id = null; },
        (b: typeof bundle) => { b.tables.food_entries[0].schedule_id = key(); },
        (b: typeof bundle) => { b.tables.food_versions[0].recipe_title = "forged snapshot"; },
        (b: typeof bundle) => { b.tables.food_nutrition[0].entry_revision = 999; },
      ]) {
        const tampered = structuredClone(bundle); mutate(tampered);
        await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      }
    });
  });
}
suite("food embedded", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("food PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl })));
