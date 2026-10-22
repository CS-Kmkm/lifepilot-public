import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ReferenceService } from "../../src/lp2/references";
import { Lp2Service } from "../../src/lp2/service";
import { Lp2OwnedItemService } from "../../src/lp2/owned-items";
import { Lp2WardrobeService } from "../../src/lp2/wardrobe";
import { exportLp2 } from "../../src/lp2/recovery";
import { registerRecord } from "../../src/lp2/kernel";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";
const key = () => randomUUID(), day = "2026-10-19";
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, references: Lp2ReferenceService, service: Lp2Service;
    beforeAll(async () => { store = factory(); await store.initialize(); references = new Lp2ReferenceService(store); service = new Lp2Service(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const buy = (owner: string, title: string, purchased_on: string | null) => service.createPurchase(owner, { operation_key: key(), title, purchased_on, lines: [{ name: "証拠の衣服", product_kind: "durable", unit: "点", quantity: null, amount: 100, domains: ["wardrobe"] }] });
    it("continues dated and undated canonical purchases and transactions with full totals and owner/filter/family-bound cursors", async () => {
      const owner = key(), q = `参照${key()}`;
      for (let n = 0; n < 35; n++) { await buy(owner, `${q}日付あり${n}`, day); await buy(owner, `${q}不明${n}`, null); }
      const before = (await exportLp2(store, owner)).tables;
      for (const undated of [false, true]) {
        const first = await references.purchases(owner, { q, undated, limit: 30 });
        const second = await references.purchases(owner, { q, undated, cursor: first.next_cursor, limit: 30 });
        expect(first).toMatchObject({ total_count: 35, has_more: true }); expect(second).toMatchObject({ total_count: 35, has_more: false, next_cursor: null });
        expect(new Set([...first.items, ...second.items].map(row => row.id)).size).toBe(35);
        expect((await references.purchases(owner, { q, undated, cursor: first.next_cursor, limit: 5 })).items).toEqual(second.items);
        expect([...first.items, ...second.items].every(row => row.purchased_on === (undated ? null : day))).toBe(true);
        await expect(references.purchases(key(), { q, undated, cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
        await expect(references.purchases(owner, { q, undated: !undated, cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
        await expect(references.transactions(owner, { q, undated, cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
        const payments = await references.transactions(owner, { q, undated, limit: 30 }), more = await references.transactions(owner, { q, undated, cursor: payments.next_cursor, limit: 30 });
        expect(payments.total_count).toBe(35); expect(more.items).toHaveLength(5); expect(new Set([...payments.items, ...more.items].map(row => row.id)).size).toBe(35);
      }
      expect((await references.purchases(owner, { from: day, to: day, limit: 100 })).total_count).toBe(35);
      await expect(references.transactions(owner, { undated: true, from: day })).rejects.toMatchObject({ status: 422 });
      await expect(references.purchases(owner, { from: "2026-02-30" })).rejects.toMatchObject({ status: 422 });
      await expect(references.purchases(owner, { from: "2026-10-20", to: day })).rejects.toMatchObject({ status: 422 });
      expect((await references.purchases(owner, { to: day })).total_count).toBe(35);
      expect((await exportLp2(store, owner)).tables).toEqual(before);
    }, 120000);
    it("reads cancelled proof, refunds and unassociated transactions by id without inventing dates or changing facts", async () => {
      const owner = key(), cancelled = await buy(owner, "取消の購入", day);
      await service.cancelPurchase(owner, { operation_key: key(), purchase_id: cancelled.purchase_id, expected_revisions: (await service.getPurchase(owner, cancelled.purchase_id)).refs });
      const view = await references.transaction(owner, cancelled.transaction_id);
      expect(view).toMatchObject({ transaction: { id: cancelled.transaction_id, status: "cancelled", title: "取消の購入", purchased_on: day }, purchase: { id: cancelled.purchase_id, status: "cancelled" } });
      expect(view.refs).toEqual([{ type: "transaction", id: cancelled.transaction_id, revision: view.transaction.revision }]);
      const purchase = await buy(owner, "返金の購入", null), refund = await service.refund(owner, { operation_key: key(), transaction_id: purchase.transaction_id, amount: 10, expected_revisions: (await service.getPurchase(owner, purchase.purchase_id)).refs });
      expect((await references.transaction(owner, refund.transaction_id)).transaction).toMatchObject({ kind: "refund", amount: 10, refund_of: purchase.transaction_id, purchased_on: null });
      // No public income Command exists yet: this typed fixture only probes a read of actual stored facts.
      const income = await store.transact(owner, async tx => { const id = await registerRecord(tx, owner, "transaction"); await tx.query("INSERT INTO lp2.transactions(owner_id,id,kind,amount) VALUES($1,$2,'income',900)", [owner, id]); return id; });
      expect(await references.transaction(owner, income)).toMatchObject({ transaction: { id: income, kind: "income", amount: 900, title: null, purchase_id: null, purchased_on: null }, purchase: null });
      expect((await references.transactions(owner, { kind: "income", undated: true })).total_count).toBe(1);
      expect((await references.transactions(owner, { purchase_id: purchase.purchase_id })).total_count).toBe(2);
      await expect(references.transaction(key(), income)).rejects.toMatchObject({ code: "not_found" });
      const owned = new Lp2OwnedItemService(store), wardrobe = new Lp2WardrobeService(store), item = await owned.createOwnedItem(owner, { operation_key: key(), name: "服" });
      const ir = (await owned.getOwnedItem(owner, item.owned_item_id)).refs[0];
      for (let n = 0; n < 3; n++) await wardrobe.createOutfit(owner, { operation_key: key(), name: `服の組合せ${n}`, items: [ir], expected_revisions: [ir] });
      await wardrobe.createOutfit(owner, { operation_key: key(), name: "別の組合せ" });
      const before = (await exportLp2(store, owner)).tables, first = await wardrobe.listOutfits(owner, { owned_item_id: item.owned_item_id, limit: 2 });
      expect(first).toMatchObject({ total_count: 3, has_more: true });
      expect((await wardrobe.listOutfits(owner, { owned_item_id: item.owned_item_id, limit: 2, cursor: first.next_cursor })).items).toHaveLength(1);
      await expect(wardrobe.listOutfits(owner, { cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      expect((await wardrobe.listOutfits(key(), { owned_item_id: item.owned_item_id })).total_count).toBe(0);
      expect((await exportLp2(store, owner)).tables).toEqual(before);
    }, 60000);
    it("filters current Outfit membership and explicitly includes cancelled canonical evidence", async () => {
      const owner = key(), q = `取消参照${key()}`;
      const cancelled = await buy(owner, q, day), active = await buy(owner, q, day);
      await service.cancelPurchase(owner, { operation_key: key(), purchase_id: cancelled.purchase_id, expected_revisions: (await service.getPurchase(owner, cancelled.purchase_id)).refs });
      const refund = await service.refund(owner, { operation_key: key(), transaction_id: active.transaction_id, amount: 10, expected_revisions: (await service.getPurchase(owner, active.purchase_id)).refs });
      const owned = new Lp2OwnedItemService(store), wardrobe = new Lp2WardrobeService(store), item = await owned.createOwnedItem(owner, { operation_key: key(), name: "今の構成だけ" });
      const ir = (await owned.getOwnedItem(owner, item.owned_item_id)).refs[0];
      const removed = await wardrobe.createOutfit(owner, { operation_key: key(), name: "外した構成", items: [ir], expected_revisions: [ir] });
      const retained = await wardrobe.createOutfit(owner, { operation_key: key(), name: "取消した構成", items: [ir], expected_revisions: [ir] });
      await wardrobe.setOutfitItems(owner, { operation_key: key(), outfit_id: removed.outfit_id, items: [], expected_revisions: (await wardrobe.getOutfit(owner, removed.outfit_id)).refs });
      await wardrobe.cancelOutfit(owner, { operation_key: key(), outfit_id: retained.outfit_id, expected_revisions: (await wardrobe.getOutfit(owner, retained.outfit_id)).refs });
      const before = (await exportLp2(store, owner)).tables;
      expect((await references.purchases(owner, { q })).total_count).toBe(1);
      expect((await references.purchases(owner, { q, status: "cancelled" })).items.map(row => row.id)).toEqual([cancelled.purchase_id]);
      const all = await references.purchases(owner, { q, status: "all", limit: 1 });
      expect(all.total_count).toBe(2);
      await expect(references.purchases(owner, { q, status: "active", cursor: all.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      expect((await references.transactions(owner, { q, status: "cancelled" })).items.map(row => row.id)).toEqual([cancelled.transaction_id]);
      expect((await references.transactions(owner, { q, status: "all" })).total_count).toBe(3);
      expect((await references.transactions(owner, { kind: "refund", from: day, to: day })).items).toMatchObject([{ id: refund.transaction_id, purchased_on: day }]);
      expect((await wardrobe.listOutfits(owner, { owned_item_id: item.owned_item_id })).total_count).toBe(0);
      expect((await wardrobe.listOutfits(owner, { owned_item_id: item.owned_item_id, status: "all" })).items.map(row => row.id)).toEqual([retained.outfit_id]);
      expect((await exportLp2(store, owner)).tables).toEqual(before);
    }, 60000);
  });
}
suite("canonical reference reads embedded", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("canonical reference reads PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: url, max: 4 })));
