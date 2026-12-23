import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FoodContent } from "../../src/contracts/lp2-food";
import { Lp2FoodService } from "../../src/lp2/food";
import { foodPreviewInput, foodRecordInput } from "../../src/lp2/food-schema";
import { requestHash } from "../../src/lp2/kernel";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2 } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

// #231 B07 / ACC-02: a quick record from a plan states the plan's fulfilment it was shown. A plan carried out since (for
// example from 「＋」 while the food screen still listed it) is refused by preview and Command, and nothing is written.
const key = () => randomUUID();
const day = "2093-06-02";
const position = { kind: "unresolved" as const };
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, food: Lp2FoodService, inventory: Lp2InventoryService, products: Lp2ProductService;
    beforeAll(async () => { store = factory(); await store.initialize(); food = new Lp2FoodService(store); inventory = new Lp2InventoryService(store); products = new Lp2ProductService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const product = async (owner: string, kind: "material" | "prepared", name: string) => (await products.createProduct(owner, { operation_key: key(), name, unit: "食", product_kind: kind, domains: ["food"] })).product_id;
    const record = async (owner: string, content: FoodContent & { plan_fulfilled_by?: string[] }) => {
      const { plan_fulfilled_by, ...rest } = content;
      const guard = plan_fulfilled_by ? { plan_fulfilled_by } : {};
      const preview = await food.preview(owner, { ...rest, ...guard });
      return food.record(owner, { ...rest, ...guard, operation_key: key(), expected_revisions: preview.refs });
    };
    /** A plan that cooks rice into curry, and the quick cooking content derived from it. */
    const planned = async (owner: string) => {
      const rice = await product(owner, "material", "米"), curry = await product(owner, "prepared", "カレー");
      const plan = await record(owner, { kind: "plan", title: "カレー", occurred_on: day, ingredients: [{ product_id: rice, quantity: 2, position }], outputs: [{ product_id: curry, quantity: 3, position }] });
      const cooking: FoodContent = { kind: "cooking", title: "カレー", occurred_on: day, plan_id: plan.entry_id, ingredients: [{ product_id: rice, quantity: 2, position }], outputs: [{ product_id: curry, quantity: 3, position }] };
      return { rice, curry, plan, cooking };
    };

    it("refuses a second quick record of a plan carried out since it was shown, and writes nothing", async () => {
      const owner = key(), { rice, plan, cooking } = await planned(owner);
      // Both quick starts were shown while the plan was open: the same preview basis and Command content.
      const shown = await food.preview(owner, { ...cooking, plan_fulfilled_by: [] });
      const first = await food.record(owner, { ...cooking, plan_fulfilled_by: [], operation_key: key(), expected_revisions: shown.refs });
      expect((await food.get(owner, plan.entry_id)).fulfilled_by.map(f => f.id)).toEqual([first.entry_id]);
      const before = await exportLp2(store, owner);
      // The stale second start: the preview refuses it, and so does the Command sent with the refs read before.
      // The plan itself did not change (its revision is the one shown), so only the fulfilment check refuses it.
      await expect(food.preview(owner, { ...cooking, plan_fulfilled_by: [], basis_refs: [{ type: "food_entry", id: plan.entry_id, revision: 1 }] })).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(food.record(owner, { ...cooking, plan_fulfilled_by: [], operation_key: key(), expected_revisions: shown.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      const after = await exportLp2(store, owner);
      expect(after.tables.records).toEqual(before.tables.records);
      expect(after.tables.stock_movements).toEqual(before.tables.stock_movements);
      expect((await inventory.getInventory(owner, rice)).projection.recorded.known_delta).toBe("-2");
      // The same Command replayed by its operation key is the first answer, not a refusal.
      const replayKey = key(), replayed = { ...cooking, plan_fulfilled_by: [first.entry_id], operation_key: replayKey, expected_revisions: (await food.preview(owner, { ...cooking, plan_fulfilled_by: [first.entry_id] })).refs };
      const second = await food.record(owner, replayed);
      expect(await food.record(owner, replayed)).toEqual(second);
    }, 60000);
    it("accepts a record that states the current fulfilment, and follows a cancelled fulfilment", async () => {
      const owner = key(), { plan, cooking } = await planned(owner);
      const first = await record(owner, { ...cooking, plan_fulfilled_by: [] });
      // A deliberate second fulfilment (the full form) knows the first one.
      const second = await record(owner, { ...cooking, plan_fulfilled_by: [first.entry_id] });
      expect((await food.get(owner, plan.entry_id)).fulfilled_by.map(f => f.id).sort()).toEqual([first.entry_id, second.entry_id].sort());
      const cancelled = await food.preview(owner, { action: "cancel", entry_id: second.entry_id });
      await food.cancel(owner, { entry_id: second.entry_id, operation_key: key(), expected_revisions: cancelled.refs, impact_acknowledgement: cancelled.acknowledgement });
      await expect(food.preview(owner, { ...cooking, plan_fulfilled_by: [first.entry_id, second.entry_id] })).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(food.preview(owner, { ...cooking, plan_fulfilled_by: [first.entry_id] })).resolves.toMatchObject({ refs: expect.any(Array) });
    }, 60000);
    it("keeps a request without the field as before, and refuses the field without a plan", async () => {
      const owner = key(), { plan, cooking } = await planned(owner);
      await record(owner, cooking);
      // Without the field a plan may be carried out again (the full form's 調理を記録), exactly as before #231.
      await record(owner, cooking);
      expect((await food.get(owner, plan.entry_id)).fulfilled_by).toHaveLength(2);
      const plain = { ...cooking, operation_key: "same", expected_revisions: [] }, parsed = foodRecordInput.parse(plain);
      expect("plan_fulfilled_by" in parsed).toBe(false);
      expect(requestHash("food.record", parsed)).not.toBe(requestHash("food.record", foodRecordInput.parse({ ...plain, plan_fulfilled_by: [] })));
      expect(() => foodPreviewInput.parse({ ...cooking, plan_fulfilled_by: [plan.entry_id, plan.entry_id] })).toThrow();
      await expect(record(owner, { kind: "intake", title: "外食", occurred_on: day, items: [{ kind: "external", description: "定食", quantity: null, unit: null }], plan_fulfilled_by: [] })).rejects.toMatchObject({ code: "food_conflict" });
    }, 60000);
  });
}
suite("food plan fulfilment embedded", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("food plan fulfilment PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl })));
