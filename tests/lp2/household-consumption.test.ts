import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { Lp2HouseholdConsumptionService } from "../../src/lp2/household-consumption";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2ProductService } from "../../src/lp2/products";
import { Lp2Service } from "../../src/lp2/service";
import { Lp2TaskService } from "../../src/lp2/tasks";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";
const key = () => randomUUID(), date = "2026-10-20", position = { kind: "unresolved" as const };
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, household: Lp2HouseholdService, consumption: Lp2HouseholdConsumptionService, inventory: Lp2InventoryService, products: Lp2ProductService, tasks: Lp2TaskService;
    beforeAll(async () => { store = factory(); await store.initialize(); household = new Lp2HouseholdService(store); consumption = new Lp2HouseholdConsumptionService(store); inventory = new Lp2InventoryService(store); products = new Lp2ProductService(store); tasks = new Lp2TaskService(store); }, 120000);
    afterAll(() => store?.close());
    const fixture = async () => {
      const owner = key(), chore = await household.createChore(owner, { operation_key: key(), name: "掃除" });
      const product = await products.createProduct(owner, { operation_key: key(), name: "洗剤", unit: "ml", product_kind: "material", domains: ["household"] });
      const productRef = (await inventory.getInventory(owner, product.product_id)).product.ref as RecordRef & { type: "product" };
      const content = { chore_id: chore.chore_id, completed_on: date, target: { kind: "ad_hoc" as const, task: { title: "掃除" } }, activity: { action: "create" as const, value: { title: "掃除した", time: { kind: "duration", local_date: date, duration_minutes: 20 }, domains: [] } }, products: [productRef], consumptions: [{ product_id: product.product_id, quantity: 2 as number | null, position }] };
      return { owner, chore, product, productRef, content };
    };
    const record = async (f: Awaited<ReturnType<typeof fixture>>) => consumption.record(f.owner, { ...f.content, operation_key: key(), expected_revisions: (await consumption.preview(f.owner, f.content)).refs });
    it("writes one Task, Activity and actual use, replays atomically without duplicate time or stock", async () => {
      const f = await fixture(), preview = await consumption.preview(f.owner, f.content), input = { ...f.content, operation_key: key(), expected_revisions: preview.refs };
      expect(preview.movement_count).toBe(1);
      const result = await consumption.record(f.owner, input); expect(await consumption.record(f.owner, input)).toEqual(result);
      const t = (await exportLp2(store, f.owner)).tables;
      expect(t.tasks).toHaveLength(1); expect(t.activities).toHaveLength(1); expect(t.activities[0].duration_minutes).toBe(20); expect(t.household_consumptions).toHaveLength(1); expect(t.stock_movements).toHaveLength(1); expect(t.purchases).toHaveLength(0); expect(t.transactions).toHaveLength(0);
      expect((await inventory.getInventory(f.owner, f.product.product_id)).projection.recorded.known_delta).toBe("-2");
      expect(result.consumptions[0]).toMatchObject({ task_id: result.task_id, activity_id: result.activity_id, quantity: "2", sources: { task: { state: "completed" } } });
    });
    it("related products alone never consume and explicit unknown usage stays unknown", async () => {
      const f = await fixture(), { consumptions: _consumptions, ...plain } = f.content; void _consumptions;
      const before = (await household.getChore(f.owner, f.chore.chore_id, date)).action_refs.record_standalone;
      await household.record(f.owner, { ...plain, operation_key: key(), expected_revisions: [...before, f.productRef] });
      expect((await exportLp2(store, f.owner)).tables.stock_movements).toHaveLength(0);
      f.content.consumptions[0].quantity = null;
      const result = await record(f);
      expect(result.consumptions[0].quantity).toBe(null);
      expect((await inventory.getInventory(f.owner, f.product.product_id)).projection.recorded.unknown_quantity_count).toBe(1);
    });
    it("stock rejection rolls the canonical Task and Activity back; duplicate/nonselected consumption is rejected", async () => {
      const f = await fixture(), before = (await exportLp2(store, f.owner)).tables.records.length;
      await expect(consumption.record(f.owner, { ...f.content, operation_key: key(), expected_revisions: [] })).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(consumption.preview(f.owner, { ...f.content, products: [] })).rejects.toMatchObject({ code: "household_consumption_conflict" });
      await expect(consumption.preview(f.owner, { ...f.content, consumptions: [...f.content.consumptions, ...f.content.consumptions] })).rejects.toMatchObject({ code: "invalid_input" });
      expect((await exportLp2(store, f.owner)).tables.records).toHaveLength(before);
    });
    it("rolls back Task, Activity, inventory revision and journal after a failure following all writes", async () => {
      const f = await fixture(), before = (await exportLp2(store, f.owner)).tables;
      const failingStore: Lp2Store = { initialize: store.initialize.bind(store), read: store.read.bind(store), query: store.query.bind(store), close: async () => {}, transact: (owner, work) => store.transact(owner, async tx => { await work(tx); throw new Error("synthetic failure after journal insert"); }) };
      const input = { ...f.content, operation_key: key(), expected_revisions: (await consumption.preview(f.owner, f.content)).refs };
      await expect(new Lp2HouseholdConsumptionService(failingStore).record(f.owner, input)).rejects.toThrow("synthetic failure after journal insert");
      expect((await exportLp2(store, f.owner)).tables).toEqual(before);
      const made = await consumption.record(f.owner, input);
      expect(made.consumptions).toHaveLength(1);
    });
    it("refuses stale inventory decisions and foreign anchors without changing stock or Task", async () => {
      const f = await fixture(), preview = await consumption.preview(f.owner, f.content);
      const observed = await inventory.previewImpact(f.owner, { action: "observation.record_current", product_id: f.product.product_id, value: { kind: "exact", quantity: 10 } });
      await inventory.recordCurrentObservation(f.owner, { operation_key: key(), product_id: f.product.product_id, value: { kind: "exact", quantity: 10 }, covers_all_recorded_actuals: true, expected_revisions: observed.refs, impact_acknowledgement: observed.acknowledgement });
      await expect(consumption.record(f.owner, { ...f.content, operation_key: key(), expected_revisions: preview.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      const foreign = await fixture(), otherImpact = await inventory.previewImpact(foreign.owner, { action: "observation.record_current", product_id: foreign.product.product_id, value: { kind: "exact", quantity: 1 } });
      const other = await inventory.recordCurrentObservation(foreign.owner, { operation_key: key(), product_id: foreign.product.product_id, value: { kind: "exact", quantity: 1 }, covers_all_recorded_actuals: true, expected_revisions: otherImpact.refs, impact_acknowledgement: otherImpact.acknowledgement });
      const anchor = other.refs.find(r => r.type === "stock_observation")!;
      await expect(consumption.preview(f.owner, { ...f.content, consumptions: [{ ...f.content.consumptions[0], position: { kind: "after_observation", observation_id: anchor.id } }] })).rejects.toMatchObject({ code: "not_found" });
      expect((await exportLp2(store, f.owner)).tables.tasks).toHaveLength(0);
    });
    it("Task reopening and cancellation leave physical consumption active and source states visible", async () => {
      const f = await fixture(), result = await record(f), id = result.consumptions[0].id;
      await tasks.reopenTask(f.owner, { operation_key: key(), task_id: result.task_id, expected_revisions: (await tasks.getTask(f.owner, result.task_id)).refs });
      expect((await consumption.get(f.owner, id)).sources.task.state).toBe("todo");
      await tasks.cancelTask(f.owner, { operation_key: key(), task_id: result.task_id, expected_revisions: (await tasks.getTask(f.owner, result.task_id)).refs });
      expect((await consumption.get(f.owner, id))).toMatchObject({ status: "active", sources: { task: { status: "cancelled" } } });
      expect((await inventory.getInventory(f.owner, f.product.product_id)).projection.recorded.known_delta).toBe("-2");
      await expect(consumption.get(key(), id)).rejects.toMatchObject({ code: "not_found" });
    });
    it("cancels only through a source-specific acknowledged impact and never reopens its Task", async () => {
      const f = await fixture(), result = await record(f), c = result.consumptions[0];
      await expect(inventory.previewImpact(f.owner, { action: "movement.cancel", movement_id: c.movement_id })).rejects.toMatchObject({ code: "household_consumption_conflict" });
      await expect(store.transact(f.owner, async tx => { await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1 WHERE owner_id=$1 AND id=$2", [f.owner, c.movement_id]); })).rejects.toThrow(/household consumption invariant/);
      const impact = await consumption.previewCancel(f.owner, c.id), input = { operation_key: key(), consumption_id: c.id, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement };
      await expect(consumption.cancel(f.owner, { ...input, impact_acknowledgement: "0".repeat(32) })).rejects.toMatchObject({ code: "impact_changed" });
      const cancelled = await consumption.cancel(f.owner, input); expect(await consumption.cancel(f.owner, input)).toEqual(cancelled);
      expect((await tasks.getTask(f.owner, result.task_id)).task.state).toBe("completed");
      expect((await inventory.getInventory(f.owner, f.product.product_id)).projection.recorded.known_delta).toBe("0");
      expect((await consumption.get(f.owner, c.id)).status).toBe("cancelled");
    });
    it("cancels a covered use without editing observation or resurrecting stock", async () => {
      const f = await fixture(), result = await record(f), observed = await inventory.previewImpact(f.owner, { action: "observation.record_current", product_id: f.product.product_id, value: { kind: "exact", quantity: 8 } });
      await inventory.recordCurrentObservation(f.owner, { operation_key: key(), product_id: f.product.product_id, value: { kind: "exact", quantity: 8 }, covers_all_recorded_actuals: true, expected_revisions: observed.refs, impact_acknowledgement: observed.acknowledgement });
      const impact = await consumption.previewCancel(f.owner, result.consumptions[0].id);
      expect(impact.before.current.quantity).toBe("8"); expect(impact.after.current.quantity).toBe("8");
      await consumption.cancel(f.owner, { operation_key: key(), consumption_id: result.consumptions[0].id, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
      expect((await inventory.getInventory(f.owner, f.product.product_id)).projection.current.quantity).toBe("8");
    });
    it("restores historical source ownership including cancelled Tasks and detects forged ownership", async () => {
      const f = await fixture(), result = await record(f);
      await tasks.cancelTask(f.owner, { operation_key: key(), task_id: result.task_id, expected_revisions: (await tasks.getTask(f.owner, result.task_id)).refs });
      const bundle = await exportLp2(store, f.owner), destination = key();
      await restoreLp2(store, destination, bundle, f.owner);
      expect((await consumption.get(destination, result.consumptions[0].id)).sources.task.status).toBe("cancelled");
      for (const mutate of [(b: typeof bundle) => { b.tables.household_consumptions[0].product_id = key(); }, (b: typeof bundle) => { b.tables.household_consumptions[0].task_id = key(); }, (b: typeof bundle) => { b.tables.household_consumptions[0].occurred_on = "2026-10-19"; }]) {
        const tampered = structuredClone(bundle); mutate(tampered); await expect(restoreLp2(store, key(), tampered, f.owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      }
    });
    it("pages complete active/cancelled facts and binds cursors to owner and filters", async () => {
      const f = await fixture(); await record(f); await record(f);
      const page = await consumption.list(f.owner, { chore_id: f.chore.chore_id, limit: 1 }); expect(page.total_count).toBe(2); expect(page.has_more).toBe(true);
      expect((await consumption.list(f.owner, { chore_id: f.chore.chore_id, limit: 1, cursor: page.next_cursor })).items).toHaveLength(1);
      await expect(consumption.list(key(), { chore_id: f.chore.chore_id, cursor: page.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    });
    it("follows one purchased consumable through its spending, stock and household use by the same Product", async () => {
      const f = await fixture(), purchases = new Lp2Service(store);
      const bought = await purchases.createPurchase(f.owner, { operation_key: key(), title: "ドラッグストア", purchased_on: date, lines: [{ product_id: f.product.product_id, name: "洗剤", unit: "ml", product_kind: "material", quantity: 500, amount: 300, domains: ["household"], stock_effect: "receive" }] });
      const facts = await purchases.getPurchase(f.owner, bought.purchase_id), line = facts.lines[0];
      expect(line).toMatchObject({ product_id: f.product.product_id, domains: ["household"] });
      expect(facts.allocations.filter(a => a.purchase_line_id === line.id).map(a => Number(a.amount))).toEqual([300]);
      const used = await record(f);
      const t = (await exportLp2(store, f.owner)).tables;
      // One expense, one receipt into stock and one actual use, all on the same Product; the use adds no money.
      expect(t.transactions).toHaveLength(1);
      const moves = t.stock_movements.map(m => ({ product_id: m.product_id, from_line: m.purchase_line_id ?? null }));
      expect(moves).toHaveLength(2);
      expect(moves).toEqual(expect.arrayContaining([{ product_id: f.product.product_id, from_line: line.id }, { product_id: f.product.product_id, from_line: null }]));
      expect(used.consumptions[0]).toMatchObject({ quantity: "2" });
      expect((await inventory.getInventory(f.owner, f.product.product_id)).projection.recorded.known_delta).toBe("498");
      expect(await purchases.summary(f.owner)).toMatchObject({ total: 300, by_domain: { household: 300 } });
    });
  });
}
suite("household consumptions embedded", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("household consumptions PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl })));
