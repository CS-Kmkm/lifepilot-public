import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FoodContent } from "../../src/contracts/lp2-food";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2FoodService } from "../../src/lp2/food";
import { foodCancelInput, foodContentInput, foodCorrectInput, foodRecordInput } from "../../src/lp2/food-schema";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { expectedRevisions, operationKey, requestHash } from "../../src/lp2/kernel";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, RecordRef, SqlConnection } from "../../src/lp2/types";

const key = () => randomUUID();
const position = { kind: "before_first" as const };
const base = { title: "夕食", occurred_on: "2026-10-20" };
const external: FoodContent = { kind: "intake", ...base, items: [{ kind: "external", description: "定食", quantity: 1, unit: "食" }] };
// #92: far-future synthetic dates, so nothing lands on a real day of the shared database.
const day = "2093-05-14", nextDay = "2093-05-15";
const duration = (duration_minutes: number, local_date = day) => ({ kind: "duration" as const, local_date, duration_minutes });
const create = (title: string, minutes = 30, domains: string[] = []) => ({ action: "create" as const, value: { title, time: duration(minutes), domains } });
const existing = (activity: RecordRef) => ({ action: "existing" as const, activity });
const meal = (title: string): FoodContent => ({ kind: "intake", title, occurred_on: day, items: [{ kind: "external", description: title, quantity: 1, unit: "食" }] });
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, food: Lp2FoodService, inventory: Lp2InventoryService, products: Lp2ProductService, activities: Lp2ActivityService;
    beforeAll(async () => { store = factory(); await store.initialize(); food = new Lp2FoodService(store); inventory = new Lp2InventoryService(store); products = new Lp2ProductService(store); activities = new Lp2ActivityService(store); }, 120000);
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

    /** #92: record or correct with an Activity choice, against exactly the refs a preview of the same request returns. */
    const linked = async (owner: string, content: FoodContent, activity?: object, entryId?: string) => {
      const request = { ...content, ...(activity ? { activity } : {}) };
      const refs = (await food.preview(owner, { ...request, ...(entryId ? { action: "correct", entry_id: entryId } : {}) })).refs;
      return entryId ? food.correct(owner, { ...request, entry_id: entryId, operation_key: key(), expected_revisions: refs }) : food.record(owner, { ...request, operation_key: key(), expected_revisions: refs });
    };
    const cancel = async (owner: string, id: string, activity_action?: "keep" | "cancel") => {
      const p = await food.preview(owner, { action: "cancel", entry_id: id });
      return food.cancel(owner, { operation_key: key(), entry_id: id, expected_revisions: p.refs, impact_acknowledgement: p.acknowledgement, ...(activity_action ? { activity_action } : {}) });
    };
    const summary = (owner: string) => activities.timeSummary(owner, { from: day, to: day, tz: "Asia/Tokyo" });

    it("#92 records a cooking with a new Activity for its time, links both ways and counts the minutes once under food", async () => {
      const owner = key(), prepared = await product(owner, "prepared");
      const cooking: FoodContent = { kind: "cooking", title: "カレーを作る", occurred_on: day, outputs: [{ product_id: prepared, quantity: 2, position }] };
      const result = await linked(owner, cooking, create("カレーを作る"));
      expect(result.activity_id).toEqual(expect.any(String));
      const view = await activities.getActivity(owner, result.activity_id!);
      expect(view.activity).toMatchObject({ title: "カレーを作る", activity_kind: "generic", status: "active", revision: 1, certainty: "user_confirmed", domains: ["food"], time: duration(30) });
      expect(view.refs).toEqual([{ type: "activity", id: result.activity_id, revision: 1 }]);
      expect(view.foods).toEqual([{ id: result.entry_id, kind: "cooking", title: "カレーを作る", occurred_on: day, status: "active" }]);
      const entry = await food.get(owner, result.entry_id);
      expect(entry.activity).toEqual({ ref: view.refs[0], status: "active", title: "カレーを作る", time: duration(30), domains: ["food"] });
      expect(entry.decision_refs).toContainEqual(view.refs[0]);
      expect((await food.preview(owner, { ...cooking, action: "correct", entry_id: result.entry_id })).refs).toContainEqual(view.refs[0]);
      expect((await food.preview(owner, { action: "cancel", entry_id: result.entry_id })).refs).toContainEqual(view.refs[0]);
      expect((await summary(owner)).totals).toMatchObject({ recorded_count: 1, duration_only_minutes: 30, duration_only_domain_minutes: { food: 30 } });
      // The food record copies no time: its version holds only the reference.
      expect((await exportLp2(store, owner)).tables.food_versions).toMatchObject([{ entry_id: result.entry_id, activity_id: result.activity_id }]);
    });
    it("#92 attaches an intake to a recorded Activity, adding food once, and refuses stale, inactive, foreign and non-actual targets", async () => {
      const owner = key();
      const lunch = await activities.createActivity(owner, { operation_key: key(), title: "昼休み", time: duration(40), domains: ["household"] });
      const first = await linked(owner, meal("昼食"), existing(lunch.refs[0]));
      expect(first.activity_id).toBe(lunch.activity_id);
      const added = await activities.getActivity(owner, lunch.activity_id);
      // Only the missing food Domain is added, through the canonical correction; the title and time stay.
      expect(added.activity).toMatchObject({ title: "昼休み", time: duration(40), domains: ["food", "household"], revision: 2 });
      const second = await linked(owner, meal("おやつ"), existing(added.refs[0]));
      const kept = await activities.getActivity(owner, lunch.activity_id);
      expect(kept.activity.revision).toBe(2);
      expect(kept.foods.map(f => f.id).sort()).toEqual([first.entry_id, second.entry_id].sort());
      // Several food entries may share one Activity; its minutes still count once.
      expect((await summary(owner)).totals).toMatchObject({ recorded_count: 1, duration_only_minutes: 40, duration_only_domain_minutes: { food: 40, household: 40 } });
      const refused = (activity: RecordRef, expected: RecordRef[], code: string, status: number) =>
        expect(food.record(owner, { ...meal("拒否"), activity: existing(activity), operation_key: key(), expected_revisions: expected })).rejects.toMatchObject({ code, status });
      await refused(lunch.refs[0], lunch.refs, "revision_conflict", 409);
      await expect(food.preview(owner, { ...meal("拒否"), activity: existing(added.refs[0]), basis_refs: lunch.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      const gone = await activities.createActivity(owner, { operation_key: key(), title: "取消済み", time: duration(10), domains: [] });
      await activities.cancelActivity(owner, { operation_key: key(), activity_id: gone.activity_id, expected_revisions: gone.refs });
      const goneRef = (await activities.getActivity(owner, gone.activity_id)).refs[0];
      await refused(goneRef, [goneRef], "food_conflict", 409);
      const bed = await activities.createActivity(owner, { operation_key: key(), title: null, activity_kind: "bed_interval", time: { kind: "interval", start: `${day}T23:00:00+09:00`, end: `${nextDay}T07:00:00+09:00`, timezone: "Asia/Tokyo" }, domains: ["sleep"] });
      await refused(bed.refs[0], bed.refs, "food_conflict", 409);
      const foreign = await activities.createActivity(key(), { operation_key: key(), title: "別の所有者", time: duration(15), domains: [] });
      await refused(foreign.refs[0], foreign.refs, "not_found", 404);
      await expect(food.preview(owner, { ...meal("拒否"), activity: existing(foreign.refs[0]) })).rejects.toMatchObject({ code: "not_found", status: 404 });
      // Only an actual cooking or intake has a time: a recipe, preset or plan refuses any choice but none.
      await expect(food.preview(owner, { kind: "recipe", title: "レシピ", occurred_on: null, activity: existing(added.refs[0]) })).rejects.toMatchObject({ code: "food_conflict", status: 422 });
      await expect(food.record(owner, { kind: "plan", title: "献立", occurred_on: day, activity: create("献立"), operation_key: key(), expected_revisions: [] })).rejects.toMatchObject({ code: "food_conflict", status: 422 });
      await expect(food.record(owner, { kind: "preset", title: "定番", occurred_on: null, activity: create("定番"), operation_key: key(), expected_revisions: [] })).rejects.toMatchObject({ code: "food_conflict", status: 422 });
      expect((await linked(owner, { kind: "recipe", title: "時間なし", occurred_on: null }, { action: "none" })).activity_id).toBeNull();
      // No refusal left an entry or changed the shared Activity.
      expect((await food.list(owner, { status: "all", limit: 100 })).total_count).toBe(3);
      expect((await activities.getActivity(owner, lunch.activity_id)).refs).toEqual(kept.refs);
    });
    it("#92 keeps the link on a correction unless told otherwise, unlinks without cancelling, and switches to a new or recorded Activity", async () => {
      const owner = key(), prepared = await product(owner, "prepared");
      const cooking: FoodContent = { kind: "cooking", title: "炊飯", occurred_on: day, outputs: [{ product_id: prepared, quantity: 1, position }] };
      const recorded = await linked(owner, cooking, create("炊飯", 20));
      const kept = await linked(owner, { ...cooking, title: "炊飯（訂正）" }, undefined, recorded.entry_id);
      expect(kept.activity_id).toBe(recorded.activity_id);
      expect((await food.history(owner, recorded.entry_id)).versions.map(v => [v.revision, v.activity_id])).toEqual([[2, recorded.activity_id], [1, recorded.activity_id]]);
      // The Activity's own title and time stay; only activity.correct changes them.
      expect((await activities.getActivity(owner, recorded.activity_id!)).activity).toMatchObject({ title: "炊飯", revision: 1, time: duration(20) });
      expect((await linked(owner, cooking, { action: "none" }, recorded.entry_id)).activity_id).toBeNull();
      expect((await food.get(owner, recorded.entry_id)).activity).toBeNull();
      const left = await activities.getActivity(owner, recorded.activity_id!);
      expect(left.activity.status).toBe("active"); expect(left.foods).toEqual([]);
      const created = await linked(owner, cooking, create("炊き直し", 25), recorded.entry_id);
      expect(created.activity_id).not.toBe(recorded.activity_id);
      expect((await food.get(owner, recorded.entry_id)).activity).toMatchObject({ title: "炊き直し", time: duration(25), domains: ["food"] });
      const other = await activities.createActivity(owner, { operation_key: key(), title: "台所", time: duration(15), domains: ["food"] });
      expect((await linked(owner, cooking, existing(other.refs[0]), recorded.entry_id)).activity_id).toBe(other.activity_id);
      expect((await activities.getActivity(owner, other.activity_id)).activity.revision).toBe(1);
      expect((await activities.getActivity(owner, created.activity_id!)).foods).toEqual([]);
      expect((await activities.getActivity(owner, other.activity_id)).foods.map(f => f.id)).toEqual([recorded.entry_id]);
      expect((await food.history(owner, recorded.entry_id)).versions.map(v => v.activity_id)).toEqual([other.activity_id, created.activity_id, null, recorded.activity_id, recorded.activity_id]);
      // A correction is decided against the linked Activity as it stands now.
      const seen = (await food.get(owner, recorded.entry_id)).decision_refs;
      await activities.correctActivity(owner, { operation_key: key(), activity_id: other.activity_id, expected_revisions: other.refs, title: "台所（訂正）", activity_kind: "generic", time: duration(16), domains: ["food"] });
      await expect(food.correct(owner, { ...cooking, entry_id: recorded.entry_id, operation_key: key(), expected_revisions: seen })).rejects.toMatchObject({ code: "revision_conflict" });
    });
    it("#92 cancels a food entry keeping its Activity by default, cancels the Activity on request and never the time of another active entry", async () => {
      const owner = key();
      const breakfast = await linked(owner, meal("朝食"), create("朝食", 15));
      expect((await cancel(owner, breakfast.entry_id)).activity_id).toBe(breakfast.activity_id);
      const stays = await activities.getActivity(owner, breakfast.activity_id!);
      expect(stays.activity.status).toBe("active"); expect(stays.foods).toEqual([]);
      expect(await food.get(owner, breakfast.entry_id)).toMatchObject({ status: "cancelled", activity: { ref: stays.refs[0], status: "active" } });
      expect((await food.history(owner, breakfast.entry_id)).versions.map(v => v.activity_id)).toEqual([breakfast.activity_id, breakfast.activity_id]);
      const snack = await linked(owner, meal("間食"), existing(stays.refs[0]));
      await cancel(owner, snack.entry_id, "keep");
      expect((await activities.getActivity(owner, breakfast.activity_id!)).activity.status).toBe("active");
      // On request the same Command cancels the time, and the summary no longer counts it.
      const dinner = await linked(owner, meal("夕食"), create("夕食", 45));
      expect((await summary(owner)).totals.duration_only_minutes).toBe(60);
      await cancel(owner, dinner.entry_id, "cancel");
      expect((await activities.getActivity(owner, dinner.activity_id!)).activity.status).toBe("cancelled");
      const after = await summary(owner);
      expect(after.totals.duration_only_minutes).toBe(15); expect(after.excluded.cancelled).toBe(1);
      const shared = await linked(owner, meal("共有する食事"), create("共有", 20));
      const sharing = await linked(owner, meal("同じ時間の食事"), existing((await activities.getActivity(owner, shared.activity_id!)).refs[0]));
      await expect(cancel(owner, shared.entry_id, "cancel")).rejects.toMatchObject({ code: "food_conflict", status: 409 });
      expect((await food.get(owner, shared.entry_id)).status).toBe("active");
      expect((await activities.getActivity(owner, shared.activity_id!)).activity.status).toBe("active");
      await cancel(owner, sharing.entry_id);
      await cancel(owner, shared.entry_id, "cancel");
      expect((await activities.getActivity(owner, shared.activity_id!)).activity.status).toBe("cancelled");
    });
    it("#92 replays a linked record by its operation key and keeps the parse and hash of a request without the new fields", async () => {
      const owner = key(), content = { ...meal("再送"), activity: create("再送") };
      const input = { ...content, operation_key: key(), expected_revisions: (await food.preview(owner, content)).refs };
      const first = await food.record(owner, input);
      expect(await food.record(owner, input)).toEqual(first);
      expect((await exportLp2(store, owner)).tables.activities).toHaveLength(1);
      await expect(food.record(owner, { ...input, activity: create("別の内容") })).rejects.toMatchObject({ code: "operation_conflict" });
      const before92 = foodContentInput.extend({ operation_key: operationKey, expected_revisions: expectedRevisions });
      const plain = { ...external, operation_key: "same", expected_revisions: [] }, parsed = foodRecordInput.parse(plain);
      expect("activity" in parsed).toBe(false);
      expect(parsed).toEqual(before92.parse(plain));
      expect(requestHash("food.record", parsed)).toBe(requestHash("food.record", before92.parse(plain)));
      expect("activity" in foodCorrectInput.parse({ ...plain, entry_id: key() })).toBe(false);
      expect("activity_action" in foodCancelInput.parse({ operation_key: "same", expected_revisions: [], entry_id: key() })).toBe(false);
    });
    it("#92 the database refuses an Activity on a plan version and an Activity of another owner", async () => {
      const owner = key(), plan = await record(owner, { kind: "plan", title: "献立", occurred_on: day });
      const own = await activities.createActivity(owner, { operation_key: key(), title: "調理", time: duration(10), domains: [] });
      const version = (entry: string, title: string, activity: string) => async (tx: SqlConnection) => {
        await tx.query("INSERT INTO lp2.food_versions(owner_id,entry_id,revision,title,note,occurred_on,activity_id) VALUES($1,$2,2,$3,'',$4,$5)", [owner, entry, title, day, activity]);
        await tx.query("UPDATE lp2.records SET revision=2 WHERE owner_id=$1 AND id=$2", [owner, entry]);
      };
      await expect(store.transact(owner, version(plan.entry_id, "献立", own.activity_id))).rejects.toThrow(/food invariant: activity time/);
      const intake = await record(owner, meal("外食"));
      const foreign = await activities.createActivity(key(), { operation_key: key(), title: "別の所有者", time: duration(10), domains: [] });
      const withPart = (activity: string) => async (tx: SqlConnection) => {
        await version(intake.entry_id, "外食", activity)(tx);
        await tx.query("INSERT INTO lp2.food_parts(owner_id,entry_id,entry_revision,ordinal,role,quantity,unit,description) VALUES($1,$2,2,0,'external',1,'食','外食')", [owner, intake.entry_id]);
      };
      await expect(store.transact(owner, withPart(foreign.activity_id))).rejects.toThrow(/foreign key/);
      // The same rows with the owner's own Activity are accepted: only the reference was refused.
      await store.transact(owner, withPart(own.activity_id));
      expect((await food.get(owner, intake.entry_id)).activity?.ref.id).toBe(own.activity_id);
    });
    it("#92 restores linked cooking and intake with their Activity and refuses a link to anything but an Activity of an actual", async () => {
      const owner = key(), prepared = await product(owner, "prepared");
      const cooked = await linked(owner, { kind: "cooking", title: "煮物", occurred_on: day, outputs: [{ product_id: prepared, quantity: 2, position }] }, create("煮物", 50));
      const eaten = await linked(owner, { kind: "intake", title: "煮物を食べる", occurred_on: day, items: [{ kind: "stock", product_id: prepared, quantity: 1, position, cooking_id: cooked.entry_id }] }, existing((await activities.getActivity(owner, cooked.activity_id!)).refs[0]));
      const recipe = await record(owner, { kind: "recipe", title: "煮物", occurred_on: null });
      const bundle = await exportLp2(store, owner), destination = key();
      expect(bundle.schema_version).toBe(27);
      await restoreLp2(store, destination, bundle, owner);
      for (const id of [cooked.entry_id, eaten.entry_id]) expect(await food.get(destination, id)).toEqual(await food.get(owner, id));
      expect(await activities.getActivity(destination, cooked.activity_id!)).toEqual(await activities.getActivity(owner, cooked.activity_id!));
      expect((await food.history(destination, eaten.entry_id)).versions[0].activity_id).toBe(cooked.activity_id);
      for (const mutate of [
        (b: typeof bundle) => { b.tables.food_versions.find(v => v.entry_id === eaten.entry_id)!.activity_id = prepared; },
        (b: typeof bundle) => { b.tables.food_versions.find(v => v.entry_id === recipe.entry_id)!.activity_id = cooked.activity_id; },
      ]) {
        const tampered = structuredClone(bundle); mutate(tampered);
        await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      }
      // Only the current export format is read: a format 21 bundle, or a version row without the column, is refused, never converted.
      await expect(restoreLp2(store, key(), { ...bundle, schema_version: 21 }, owner)).rejects.toMatchObject({ code: "invalid_recovery_bundle", status: 422 });
      const { activity_id: _column, ...format21Row } = bundle.tables.food_versions[0]; void _column;
      await expect(restoreLp2(store, key(), { ...bundle, tables: { ...bundle.tables, food_versions: [format21Row, ...bundle.tables.food_versions.slice(1)] } }, owner)).rejects.toMatchObject({ code: "invalid_recovery_bundle", status: 422 });
    });

    /** #159: the Schedules an Activity is linked to. */
    const linkedTo = async (owner: string, activity: string) => (await activities.getActivity(owner, activity)).activity.schedules.map(s => s.id);
    const planOf = async (owner: string, title = "献立") => { const plan = await record(owner, { kind: "plan", title, occurred_on: day }); return { id: plan.entry_id, schedule: (await food.get(owner, plan.entry_id)).schedule_ref!.id }; };
    const carried = (plan: string, title = "献立どおり"): FoodContent => ({ ...meal(title), plan_id: plan });
    it("#159 links a carried-out plan's new or existing Activity to the plan's Schedule once, and the plan's Schedule shows it", async () => {
      const owner = key(), plan = await planOf(owner);
      const made = await linked(owner, carried(plan.id, "昼食"), create("昼食", 20));
      expect(await linkedTo(owner, made.activity_id!)).toEqual([plan.schedule]);
      // A new Activity is linked in the Command that creates it: still its first revision.
      expect((await activities.getActivity(owner, made.activity_id!)).activity.revision).toBe(1);
      expect(JSON.stringify(await new Lp2ScheduleService(store).getSchedule(owner, plan.schedule))).toContain(made.activity_id!);
      // An existing Activity gains the link as a new revision; a second entry of the same plan and time adds nothing.
      const other = await planOf(owner, "夕食の献立"), dinner = await activities.createActivity(owner, { operation_key: key(), title: "夕食", time: duration(30), domains: ["food"] });
      await linked(owner, carried(other.id, "夕食"), existing(dinner.refs[0]));
      expect(await linkedTo(owner, dinner.activity_id)).toEqual([other.schedule]);
      expect((await activities.getActivity(owner, dinner.activity_id)).activity.revision).toBe(2);
      await linked(owner, carried(other.id, "夕食のおかわり"), existing((await activities.getActivity(owner, dinner.activity_id)).refs[0]));
      expect(await linkedTo(owner, dinner.activity_id)).toEqual([other.schedule]);
      expect((await activities.getActivity(owner, dinner.activity_id)).activity.revision).toBe(2);
      // Without a plan or without a time, nothing is linked.
      const free = await linked(owner, meal("献立なし"), create("献立なし"));
      expect(await linkedTo(owner, free.activity_id!)).toEqual([]);
      expect((await linked(owner, carried(plan.id, "時間なし"), { action: "none" })).activity_id).toBeNull();
    });
    it("#159 keeps the link in step with corrections and cancellations, and only the last entry implying it takes it away", async () => {
      const owner = key(), plan = await planOf(owner);
      const first = await linked(owner, carried(plan.id, "一皿目"), create("食事", 30)), time = first.activity_id!;
      const second = await linked(owner, carried(plan.id, "二皿目"), existing((await activities.getActivity(owner, time)).refs[0]));
      expect((await activities.getActivity(owner, time)).activity.revision).toBe(1);
      // Another entry still implies the link, so unlinking the first keeps it.
      await linked(owner, carried(plan.id, "一皿目"), { action: "none" }, first.entry_id);
      expect(await linkedTo(owner, time)).toEqual([plan.schedule]);
      // Moving the second to another Activity takes the link from the old one and gives it to the new one.
      const moved = await linked(owner, carried(plan.id, "二皿目"), create("食事のやり直し", 25), second.entry_id);
      expect(await linkedTo(owner, time)).toEqual([]);
      expect((await activities.getActivity(owner, time)).activity.revision).toBe(2);
      expect(await linkedTo(owner, moved.activity_id!)).toEqual([plan.schedule]);
      // Correcting to another plan moves the link too.
      const later = await planOf(owner, "別の献立");
      await linked(owner, carried(later.id, "二皿目"), undefined, second.entry_id);
      expect(await linkedTo(owner, moved.activity_id!)).toEqual([later.schedule]);
      // Cancelling and keeping the Activity takes the link away; cancelling the Activity keeps it as history.
      await cancel(owner, second.entry_id, "keep");
      expect(await linkedTo(owner, moved.activity_id!)).toEqual([]);
      expect((await activities.getActivity(owner, moved.activity_id!)).activity.status).toBe("active");
      const third = await linked(owner, carried(plan.id, "三皿目"), create("三皿目", 15));
      await cancel(owner, third.entry_id, "cancel");
      expect((await activities.getActivity(owner, third.activity_id!)).activity.status).toBe("cancelled");
      expect(await linkedTo(owner, third.activity_id!)).toEqual([plan.schedule]);
      // A cancelled plan gains no new link: a correction that keeps it records the time without one.
      const done = await linked(owner, carried(later.id, "四皿目"), { action: "none" });
      await cancel(owner, later.id);
      const after = await linked(owner, carried(later.id, "四皿目"), create("四皿目", 10), done.entry_id);
      expect(await linkedTo(owner, after.activity_id!)).toEqual([]);
    });
    it("#159 refuses to remove a link a carried-out plan implies, through activity.set_schedules or directly", async () => {
      const owner = key(), plan = await planOf(owner);
      const made = await linked(owner, carried(plan.id), create("献立どおり"));
      const refs = (await activities.getActivity(owner, made.activity_id!)).refs;
      await expect(activities.setSchedules(owner, { operation_key: key(), activity_id: made.activity_id, expected_revisions: refs, schedule_ids: [] })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      expect(await linkedTo(owner, made.activity_id!)).toEqual([plan.schedule]);
      // Keeping the plan's Schedule in the set is accepted.
      const walk = await new Lp2ScheduleService(store).createSchedule(owner, { operation_key: key(), title: "散歩", time: { kind: "date", local_date: day }, domains: [] });
      await activities.setSchedules(owner, { operation_key: key(), activity_id: made.activity_id, expected_revisions: refs, schedule_ids: [plan.schedule, walk.schedule_id] });
      expect((await linkedTo(owner, made.activity_id!)).sort()).toEqual([plan.schedule, walk.schedule_id].sort());
      await expect(store.transact(owner, tx => tx.query("DELETE FROM lp2.schedule_activity_links WHERE owner_id=$1 AND activity_id=$2 AND schedule_id=$3", [owner, made.activity_id, plan.schedule]))).rejects.toThrow(/plan activity link/);
      expect(await linkedTo(owner, made.activity_id!)).toContain(plan.schedule);
      // The automatic link keeps the 20-Schedule cap of activity.set_schedules and the restore check.
      const full = await activities.createActivity(owner, { operation_key: key(), title: "長い一日", time: duration(60), domains: ["food"] }), schedules = new Lp2ScheduleService(store);
      const ids = []; for (let i = 0; i < 20; i++) ids.push((await schedules.createSchedule(owner, { operation_key: key(), title: `予定${i}`, time: { kind: "date", local_date: day }, domains: [] })).schedule_id);
      await activities.setSchedules(owner, { operation_key: key(), activity_id: full.activity_id, expected_revisions: full.refs, schedule_ids: ids });
      const fullRefs = (await activities.getActivity(owner, full.activity_id)).refs;
      await expect(linked(owner, carried(plan.id, "21件目"), existing(fullRefs[0]))).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      expect(await linkedTo(owner, full.activity_id)).toHaveLength(20);
    });
    it("#159 restores the link and refuses a bundle without it", async () => {
      const owner = key(), plan = await planOf(owner);
      const made = await linked(owner, carried(plan.id), create("献立どおり"));
      const bundle = await exportLp2(store, owner);
      expect(bundle.schema_version).toBe(27);
      const destination = key();
      await restoreLp2(store, destination, bundle, owner);
      expect(await linkedTo(destination, made.activity_id!)).toEqual([plan.schedule]);
      const tampered = structuredClone(bundle);
      tampered.tables.schedule_activity_links = tampered.tables.schedule_activity_links.filter(l => l.activity_id !== made.activity_id);
      await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      await expect(restoreLp2(store, key(), { ...bundle, schema_version: 23 }, owner)).rejects.toMatchObject({ code: "invalid_recovery_bundle", status: 422 });
    });
  });
}
suite("food embedded", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("food PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl })));
