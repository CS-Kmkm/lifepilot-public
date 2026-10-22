import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InventoryItemDto, InventoryMovementDto } from "../../src/contracts/lp2-inventory";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2ProductService } from "../../src/lp2/products";
import { Lp2ResourceService } from "../../src/lp2/resources";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, RecordRef, SqlConnection } from "../../src/lp2/types";

const key = () => randomUUID();
const period = { from: "2026-10-01", to: "2026-10-31", tz: "Asia/Tokyo" };
const pad = (n: number) => String(n).padStart(3, "0");

/** A pass-through spy that counts the statements a Query issues; counts are round trips, not timings on any hardware. */
function counted(store: Lp2Store) {
  const log: string[] = [];
  const wrap = (tx: SqlConnection): SqlConnection => ({ query: <T extends object>(sql: string, values?: unknown[]) => { log.push(sql); return tx.query<T>(sql, values); } });
  const spy: Lp2Store = {
    initialize: () => store.initialize(), close: async () => undefined,
    transact: (owner, work) => store.transact(owner, tx => work(wrap(tx))),
    read: (owner, work) => store.read(owner, tx => work(wrap(tx))),
    query: <T extends object>(owner: string, sql: string, values?: unknown[]) => store.read(owner, tx => wrap(tx).query<T>(sql, values)),
  };
  const statements = async <T>(work: () => Promise<T>) => { log.length = 0; const result = await work(); return { result, count: log.length }; };
  return { spy, statements };
}

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, inventory: Lp2InventoryService, spied: Lp2InventoryService, spiedResources: Lp2ResourceService, statements: ReturnType<typeof counted>["statements"];
    let products: Lp2ProductService, purchases: Lp2Service;
    beforeAll(async () => {
      store = factory(); await store.initialize();
      const counter = counted(store);
      inventory = new Lp2InventoryService(store); spied = new Lp2InventoryService(counter.spy); spiedResources = new Lp2ResourceService(counter.spy); statements = counter.statements;
      products = new Lp2ProductService(store); purchases = new Lp2Service(store);
    }, 120000);
    afterAll(async () => { await store?.close(); });

    it("lists 1 or 100 Products, and the resource overview, in the same constant statements with complete continuation", async () => {
      const owner = key(), ids: string[] = [];
      for (let i = 0; i < 103; i++) ids.push((await products.createProduct(owner, { operation_key: key(), name: `品目${pad(i)}`, unit: "個", product_kind: i % 2 ? "material" : "prepared", domains: i % 7 ? [] : ["food"] })).product_id);
      // One Command for 100 Products: each state bumps once, every projection uses set reads afterwards.
      const refs: RecordRef[] = [];
      for (const id of ids.slice(0, 100)) refs.push(...(await inventory.getInventory(owner, id)).refs);
      await inventory.recordMovements(owner, { operation_key: key(), expected_revisions: refs, movements: ids.slice(0, 100).map((id, i) => ({ product_id: id, movement_kind: i % 4 ? "use" : "receive", quantity: i % 9 ? (i + 1) / 10 : null, position: { kind: "unresolved" } })) });
      // Only Products that will not be received by the Purchase below are observed, so the Purchase needs no placement.
      for (const [i, id] of ids.entries()) if (i % 10 === 0 && i < 100) {
        const impact = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: id, value: { kind: "exact", quantity: i } });
        await inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: id, covers_all_recorded_actuals: true, value: { kind: "exact", quantity: i }, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
      }
      await purchases.createPurchase(owner, { operation_key: key(), title: "まとめ買い", purchased_on: "2026-10-15", lines: ids.slice(100).map((id, i) => ({ product_id: id, name: `品目${pad(100 + i)}`, unit: "個", product_kind: (100 + i) % 2 ? "material" : "prepared", quantity: 1, amount: 10, domains: ["household"] })) });
      const small = await statements(() => spied.listInventory(owner, { limit: 1 }));
      const large = await statements(() => spied.listInventory(owner, { limit: 100 }));
      expect(small.result.items).toHaveLength(1); expect(large.result.items).toHaveLength(100);
      expect(small.count).toBe(large.count);
      expect(large.count).toBeLessThanOrEqual(4);
      expect(large.result).toStrictEqual(await inventory.listInventory(owner, { limit: 100 }));
      const overviewSmall = await statements(() => spiedResources.overview(owner, { ...period, limit: 1 }));
      const overviewLarge = await statements(() => spiedResources.overview(owner, { ...period, limit: 100 }));
      expect(overviewSmall.count).toBe(overviewLarge.count);
      expect(overviewLarge.result.inventory).toMatchObject({ total: 103, has_more: true });
      expect(overviewLarge.result.inventory.items.map(item => item.stock)).toStrictEqual(large.result.items.map(item => item.projection));
      // Continuation reaches every Product exactly once in byte order of the name, then id.
      const items: InventoryItemDto[] = [];
      let cursor: string | null = null, guard = 0;
      do {
        const page: Awaited<ReturnType<Lp2InventoryService["listInventory"]>> = await inventory.listInventory(owner, { limit: 7, ...(cursor ? { cursor } : {}) });
        expect(page.total_count).toBe(103); expect(page.has_more).toBe(page.next_cursor !== null);
        items.push(...page.items); cursor = page.next_cursor;
      } while (cursor && ++guard < 30);
      expect(items.map(item => item.product.id)).toEqual(ids);
      for (const [i, item] of items.entries()) {
        const detail = await inventory.getInventory(owner, item.product.id);
        expect(item.projection).toStrictEqual(detail.projection);
        // Movements recorded before an observation are covered by it, unknown magnitudes included.
        expect(item.projection.current.status).toBe(i % 10 === 0 && i < 100 ? "exact" : "not_observed");
      }
      expect((await inventory.listInventory(owner, { domains: ["food"], limit: 100 })).total_count).toBe(ids.filter((_, i) => i % 7 === 0).length);
      expect((await inventory.listInventory(owner, { domains: ["household"], limit: 100 })).total_count).toBe(3);
    }, 240000);

    it("pages 6 or 100 movements of one Product in the same constant statements and reaches all of them", async () => {
      const owner = key(), id = (await products.createProduct(owner, { operation_key: key(), name: "米", unit: "kg", product_kind: "material" })).product_id;
      for (let batch = 0; batch < 3; batch++) {
        const detail = await inventory.getInventory(owner, id);
        await inventory.recordMovements(owner, { operation_key: key(), expected_revisions: detail.refs, movements: Array.from({ length: 40 }, (_, i) => ({ product_id: id, movement_kind: "receive" as const, quantity: i % 5 ? 0.000001 : null, position: { kind: "before_first" as const }, occurred_on: i % 3 ? null : "2026-10-01" })) });
      }
      expect((await inventory.getInventory(owner, id)).projection.recorded).toEqual({ count: 120, known_delta: "0.000096", unknown_quantity_count: 24 });
      const small = await statements(() => spied.listMovements(owner, { product_id: id, limit: 6 }));
      const large = await statements(() => spied.listMovements(owner, { product_id: id, limit: 100 }));
      expect(small.count).toBe(large.count);
      expect(large.count).toBeLessThanOrEqual(4);
      const all: InventoryMovementDto[] = [];
      let cursor: string | null = null, guard = 0;
      do {
        const page: Awaited<ReturnType<Lp2InventoryService["listMovements"]>> = await inventory.listMovements(owner, { product_id: id, limit: 100, ...(cursor ? { cursor } : {}) });
        expect(page.total_count).toBe(120); all.push(...page.items); cursor = page.next_cursor;
      } while (cursor && ++guard < 10);
      expect(new Set(all.map(item => item.id)).size).toBe(120);
      expect(all.map(item => item.introduction_revision)).toEqual([...all.map(item => item.introduction_revision)].sort((a, b) => b - a));
    }, 240000);
  });
}

suite("inventory query scaling embedded store", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("inventory query scaling real PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: url, max: 4 })));
