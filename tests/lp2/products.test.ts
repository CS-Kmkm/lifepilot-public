import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2OwnedItemService } from "../../src/lp2/owned-items";
import { Lp2ProductService } from "../../src/lp2/products";
import { registerRecord } from "../../src/lp2/kernel";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2ResourceService } from "../../src/lp2/resources";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

const key = () => randomUUID(), period = { from: "2026-10-01", to: "2026-10-31", tz: "Asia/Tokyo" };
const line = (name: string, product_kind: "material" | "prepared" | "durable", quantity: number | null = 1) => ({ name, product_kind, quantity, unit: "個", amount: 100, domains: [] });
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, purchases: Lp2Service, products: Lp2ProductService;
    beforeAll(async () => { store = factory(); await store.initialize(); purchases = new Lp2Service(store); products = new Lp2ProductService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const buy = (owner: string, lines: ReturnType<typeof line>[]) => purchases.createPurchase(owner, { operation_key: key(), title: "購入", purchased_on: "2026-10-17", lines });
    it("reuses all product kinds beyond page one without treating durable acquisition as consumable stock", async () => {
      const owner = key();
      await buy(owner, Array.from({ length: 35 }, (_, index) => line(`品目${index}`, index % 3 === 0 ? "durable" : index % 3 === 1 ? "material" : "prepared", index % 2 === 0 ? null : 1)));
      const first = await products.listProducts(owner, { limit: 30 }), second = await products.listProducts(owner, { limit: 30, cursor: first.next_cursor });
      expect(first).toMatchObject({ total: 35, has_more: true }); expect(second).toMatchObject({ total: 35, has_more: false, next_cursor: null });
      expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(35);
      const durable = (await products.listProducts(owner, { kind: "durable" })).items[0];
      await purchases.createPurchase(owner, { operation_key: key(), title: "同じ品目", purchased_on: "2026-10-17", lines: [{ ...line(durable.name, "durable"), product_id: durable.id }] });
      expect((await products.listProducts(owner, { limit: 100 })).total).toBe(35);
      const resources = await new Lp2ResourceService(store).overview(owner, { ...period, limit: 100 });
      expect(resources.inventory.total).toBe(23);
      expect(resources.inventory.items.every(item => item.product_kind !== ("durable" as string))).toBe(true);
      expect(resources.money.dated.totals.total).toBe(3600);
      expect((await exportLp2(store, owner)).tables.stock_movements.every(movement => movement.product_id !== durable.id)).toBe(true);
      await expect(products.listProducts(key(), { limit: 30, cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(products.listProducts(owner, { limit: 30, q: "別条件", cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(products.getProduct(key(), durable.id)).rejects.toMatchObject({ code: "not_found" });
    });
    it("rejects direct durable movements and incompatible product reclassification atomically", async () => {
      const owner = key(), created = await buy(owner, [line("コート", "durable"), line("石けん", "material")]);
      const catalog = await products.listProducts(owner, {}), durable = catalog.items.find(item => item.product_kind === "durable")!, material = catalog.items.find(item => item.product_kind === "material")!;
      const before = await exportLp2(store, owner);
      await expect(store.transact(owner, async tx => {
        const id = await registerRecord(tx, owner, "stock_movement");
        await tx.query("INSERT INTO lp2.stock_movements(owner_id,id,product_id,movement_kind,quantity,position_kind,introduction_revision,coverage_revision) VALUES($1,$2,$3,'receive',1,'before_first',1,1)", [owner, id, durable.id]);
      })).rejects.toThrow(/durable products/);
      expect((await exportLp2(store, owner)).tables.records).toEqual(before.tables.records);
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.products SET product_kind='durable' WHERE owner_id=$1 AND id=$2", [owner, material.id]))).rejects.toThrow(/durable products/);
      const proof = (await purchases.getPurchase(owner, created.purchase_id)).lines.find(item => item.product_id === durable.id)!;
      const proofRef = created.refs.find(item => item.id === proof.id)!;
      await new Lp2OwnedItemService(store).createOwnedItem(owner, { operation_key: key(), name: "コート", purchase_line: proofRef, expected_revisions: [proofRef] });
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.products SET product_kind='material' WHERE owner_id=$1 AND id=$2", [owner, durable.id]))).rejects.toThrow(/proof must be durable/);
      expect((await products.getProduct(owner, durable.id)).product_kind).toBe("durable");
    });
    it("refuses purchase correction before writes while an owned item uses its proof, then allows explicit unlink", async () => {
      const owner = key(), source = line("コート", "durable"), created = await buy(owner, [source]), owned = new Lp2OwnedItemService(store);
      const proof = created.refs.find(ref => ref.type === "purchase_line")!;
      const item = await owned.createOwnedItem(owner, { operation_key: key(), name: "コート", purchase_line: proof, expected_revisions: [proof] });
      const beforeItem = await owned.getOwnedItem(owner, item.owned_item_id, { as_of: "2026-10-18" });
      expect((await owned.listOwnedItems(owner, { purchase_line_id: proof.id })).items.map(row => row.id)).toEqual([item.owned_item_id]);
      expect((await owned.listOwnedItems(key(), { purchase_line_id: proof.id })).total_count).toBe(0);
      const before = await exportLp2(store, owner);
      const correction = { operation_key: key(), purchase_id: created.purchase_id, title: "購入名の訂正", purchased_on: "2026-10-01", lines: [source], expected_revisions: (await purchases.getPurchase(owner, created.purchase_id)).refs };
      await expect(purchases.correctPurchase(owner, correction)).rejects.toMatchObject({ code: "acquisition_proof_conflict", status: 409 });
      expect((await exportLp2(store, owner)).tables).toEqual(before.tables);
      expect(await owned.getOwnedItem(owner, item.owned_item_id, { as_of: "2026-10-18" })).toEqual(beforeItem);
      const view = await owned.getOwnedItem(owner, item.owned_item_id), value = view.item;
      await owned.correctOwnedItem(owner, { operation_key: key(), owned_item_id: value.id, name: value.name, note: value.note, item_kind: value.item_kind, possession: value.possession, disposed_on: value.disposed_on, acquired_on: value.acquired_on, location: value.location, purchase_line: null, clothing: value.clothing, images: value.images, domains: value.domains, expected_revisions: view.refs });
      await purchases.correctPurchase(owner, correction);
      expect((await purchases.getPurchase(owner, created.purchase_id)).purchase.purchased_on).toBe("2026-10-01");
      expect((await owned.getOwnedItem(owner, item.owned_item_id)).item.purchase_proof).toBeNull();
      const replacement = (await purchases.getPurchase(owner, created.purchase_id)).refs.find(row => row.type === "purchase_line")!;
      const detached = await owned.getOwnedItem(owner, item.owned_item_id);
      await owned.correctOwnedItem(owner, { operation_key: key(), owned_item_id: value.id, name: value.name, note: value.note, item_kind: value.item_kind, possession: value.possession, disposed_on: value.disposed_on, acquired_on: value.acquired_on, location: value.location, purchase_line: replacement, clothing: value.clothing, images: value.images, domains: value.domains, expected_revisions: [...detached.refs, replacement] });
      expect((await owned.getOwnedItem(owner, item.owned_item_id)).item.purchase_line_id).toBe(replacement.id);
      const linked = await owned.getOwnedItem(owner, item.owned_item_id);
      await owned.cancelOwnedItem(owner, { operation_key: key(), owned_item_id: item.owned_item_id, expected_revisions: linked.refs });
      await purchases.correctPurchase(owner, { ...correction, operation_key: key(), title: "取消した所有物は訂正を妨げない", expected_revisions: (await purchases.getPurchase(owner, created.purchase_id)).refs });
      const history = await owned.getOwnedItem(owner, item.owned_item_id);
      expect(history.item.status).toBe("cancelled");
      expect(history.item.purchase_proof?.line).toMatchObject({ id: replacement.id, status: "cancelled" });
    });
    it("rejects durable stock in recovery before creating any target facts", async () => {
      const owner = key(), target = key(); await buy(owner, [line("机", "durable")]);
      const bundle = await exportLp2(store, owner), id = key();
      bundle.tables.records.push({ ...bundle.tables.records[0], id, record_type: "stock_movement", source_item_id: null });
      bundle.tables.stock_movements.push({ owner_id: owner, id, product_id: bundle.tables.products[0].id, purchase_line_id: null, movement_kind: "receive", quantity: 1, position_kind: "before_first", anchor_observation_id: null, introduction_revision: 1, coverage_revision: 1, supersedes_id: null, return_proof_line_id: null, occurred_on: null });
      await expect(restoreLp2(store, target, bundle, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      expect((await exportLp2(store, target)).tables.records).toHaveLength(0);
    });
  });
}
suite("Product catalog embedded", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("Product catalog PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: url, max: 5 })));
