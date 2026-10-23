import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

const input = (key = randomUUID()) => ({ operation_key: key, title: "Mixed purchase", purchased_on: "2026-10-14", lines: [
  { name: "Rice", unit: "bag", product_kind: "material" as const, quantity: 1, amount: 800, domains: ["food" as const] },
  { name: "Soap", unit: "bottle", product_kind: "prepared" as const, quantity: 1, amount: 200, domains: ["household" as const] },
] });
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store; let service: Lp2Service;
    beforeAll(async () => { store = factory(); await store.initialize(); service = new Lp2Service(store); }, 60000);
    afterAll(async () => { await store?.close(); });
    it("atomically records mixed purchase, preserves owner isolation and replays simultaneous requests", async () => {
      const owner = randomUUID(); const request = input(); const [first, second] = await Promise.all([service.createPurchase(owner, request), service.createPurchase(owner, request)]);
      expect(first).toEqual(second); expect(await service.operationResult(owner, request.operation_key)).toEqual(first);
      const facts = await service.getPurchase(owner, first.purchase_id);
      expect(facts.lines).toHaveLength(2); expect(facts.stock_movements).toHaveLength(2); expect(facts.transactions).toHaveLength(1); expect(facts.allocations.map(a => a.amount).sort((a,b) => a-b)).toEqual([200,800]);
      expect(await service.summary(owner)).toMatchObject({ total: 1000, unknown_account_amount: 1000, by_domain: { food: 800, household: 200 } });
      await expect(service.createPurchase(owner, { ...request, title: "changed" })).rejects.toMatchObject({ status: 409 });
      await expect(service.getPurchase(randomUUID(), first.purchase_id)).rejects.toMatchObject({ status: 404 });
      await expect(service.operationResult(randomUUID(), request.operation_key)).rejects.toMatchObject({ status: 404 });
    });
    it("counts money by confirmed Allocation domains, not by the line, and keeps a candidate-only Allocation unclassified", async () => {
      const owner = randomUUID(); const created = await service.createPurchase(owner, input());
      const facts = await service.getPurchase(owner, created.purchase_id); const soap = facts.allocations.find(a => a.amount === 200)!;
      // The Soap line keeps its confirmed household Domain; only its Allocation is turned into an unconfirmed candidate.
      await store.transact(owner, tx => tx.query("UPDATE lp2.domain_assignments SET basis='rule_candidate',confirmed=false WHERE owner_id=$1 AND record_id=$2", [owner, soap.id]));
      expect((await service.getPurchase(owner, created.purchase_id)).lines.find(l => l.id === soap.purchase_line_id)!.domains).toEqual(["household"]);
      expect(await service.summary(owner)).toMatchObject({ total: 1000, buckets: { single_domain: 800, unclassified_assigned: 200, multi_domain_unallocated: 0, amount_unallocated: 0 }, by_domain: { food: 800 } });
      expect((await service.summary(owner)).by_domain).not.toHaveProperty("household");
    });
    it("records a paid total above the lines as unallocated tax and below them as a discount shared in proportion", async () => {
      const owner = randomUUID();
      // Tax or fees: the lines keep their full allocations and the difference stays unallocated.
      const taxed = await service.createPurchase(owner, { ...input(), paid_total: 1080 });
      const taxedFacts = await service.getPurchase(owner, taxed.purchase_id);
      expect(taxedFacts.transactions[0].amount).toBe(1080);
      expect(taxedFacts.allocations.map(a => a.amount).sort((a, b) => a - b)).toEqual([200, 800]);
      expect(taxedFacts.lines.map(l => l.amount).sort((a, b) => a - b)).toEqual([200, 800]);
      expect(await service.summary(owner)).toMatchObject({ total: 1080, buckets: { single_domain: 1000, amount_unallocated: 80 }, by_domain: { food: 800, household: 200 } });
      // A full refund returns each line's allocation and the 80 outside the lines; more than 80 outside is refused.
      const [rice, soap] = [...taxedFacts.allocations].sort((a, b) => b.amount - a.amount);
      await expect(service.refund(owner, { operation_key: randomUUID(), transaction_id: taxed.transaction_id, amount: 1081, allocations: [{ allocation_id: rice.id, amount: 800 }, { allocation_id: soap.id, amount: 200 }], expected_revisions: taxed.refs })).rejects.toMatchObject({ status: 409 });
      await expect(service.refund(owner, { operation_key: randomUUID(), transaction_id: taxed.transaction_id, amount: 300, allocations: [{ allocation_id: rice.id, amount: 100 }], expected_revisions: taxed.refs })).rejects.toMatchObject({ code: "invalid_refund_allocation" });
      await service.refund(owner, { operation_key: randomUUID(), transaction_id: taxed.transaction_id, amount: 1080, allocations: [{ allocation_id: rice.id, amount: 800 }, { allocation_id: soap.id, amount: 200 }], expected_revisions: taxed.refs });
      expect(await service.summary(owner)).toMatchObject({ total: 0, buckets: { single_domain: 0, amount_unallocated: 0 } });
      // A discount: 1000 of lines paid as 500 are shared 166/166/167; the one yen that cannot be split stays unallocated.
      const other = randomUUID(), base = input();
      const discounted = await service.createPurchase(other, { ...base, paid_total: 500, lines: [{ ...base.lines[0], amount: 333 }, { ...base.lines[0], name: "Beans", amount: 333 }, { ...base.lines[1], amount: 334 }] });
      const discountedFacts = await service.getPurchase(other, discounted.purchase_id);
      expect(discountedFacts.transactions[0].amount).toBe(500);
      expect(discountedFacts.allocations.map(a => a.amount).sort((a, b) => a - b)).toEqual([166, 166, 167]);
      expect(await service.summary(other)).toMatchObject({ total: 500, buckets: { single_domain: 499, amount_unallocated: 1 } });
      // A correction without a paid total goes back to the line sum; with one, it takes the new total.
      const corrected = await service.correctPurchase(other, { ...base, operation_key: randomUUID(), purchase_id: discounted.purchase_id, expected_revisions: discounted.refs, paid_total: 900 });
      expect((await service.getPurchase(other, corrected.purchase_id)).allocations.filter(a => a.status === "active").map(a => a.amount).sort((a, b) => a - b)).toEqual([180, 720]);
      await service.correctPurchase(other, { ...base, operation_key: randomUUID(), purchase_id: discounted.purchase_id, expected_revisions: corrected.refs });
      expect(await service.summary(other)).toMatchObject({ total: 1000, buckets: { single_domain: 1000, amount_unallocated: 0 } });
    });
    it("rolls back all earlier inserts when a later foreign product is rejected", async () => {
      const other = randomUUID(); const foreign = await service.createPurchase(other, input()); const product = (await service.getPurchase(other, foreign.purchase_id)).lines[1].product_id;
      const owner = randomUUID(); const base = input(); const request = { ...base, lines: [base.lines[0], { ...base.lines[1], product_id: product }] };
      await expect(service.createPurchase(owner, request)).rejects.toMatchObject({ status: 404 });
      expect(Number((await store.query<{ count: string | number }>(owner, "SELECT count(*) FROM lp2.records WHERE owner_id=$1", [owner])).rows[0].count)).toBe(0);
      expect((await service.summary(owner)).total).toBe(0);
      await expect(service.operationResult(owner, request.operation_key)).rejects.toMatchObject({ status: 404 });
    });
    it("keeps unknown quantity unknown and divides expense into four exclusive buckets", async () => {
      const owner = randomUUID(); const request = input(); const result = await service.createPurchase(owner, { ...request, lines: [
        { ...request.lines[0], quantity: null, amount: 100, domains: [] },
        { ...request.lines[1], amount: 200, domains: ["food","household"] },
        { ...request.lines[0], amount: 300 },
      ] });
      // A receive line with unknown quantity still has its one owned receipt, of explicitly unknown magnitude.
      const facts = await service.getPurchase(owner, result.purchase_id); expect(facts.stock_movements).toHaveLength(3); expect(facts.lines.find(l => l.amount === 100)?.quantity).toBeNull();
      expect(facts.stock_movements.find(m => m.purchase_line_id === facts.lines.find(l => l.amount === 100)!.id)?.quantity).toBeNull();
      expect(facts.lines.every(l => l.stock_effect === "receive")).toBe(true);
      const summary = await service.summary(owner); expect(summary.buckets).toEqual({ single_domain: 300, unclassified_assigned: 100, multi_domain_unallocated: 200, amount_unallocated: 0 }); expect(Object.values(summary.buckets).reduce((a,b) => a+b,0)).toBe(summary.total);
    });
    it("requires every related revision and protects later corrections", async () => {
      const owner = randomUUID(); const request = input(); const original = await service.createPurchase(owner, request);
      const correction = { ...request, operation_key: randomUUID(), purchase_id: original.purchase_id, expected_revisions: original.refs, title: "Corrected", lines: [request.lines[0]] };
      await expect(service.correctPurchase(owner, { ...correction, expected_revisions: original.refs.slice(1) })).rejects.toMatchObject({ status: 409 });
      const stale = original.refs.map((r,i) => ({ ...r, revision: r.revision + (i === 1 ? 1 : 0) })); await expect(service.correctPurchase(owner, { ...correction, expected_revisions: stale })).rejects.toMatchObject({ status: 409 });
      const changed = await service.correctPurchase(owner, correction); expect((await service.summary(owner)).total).toBe(800);
      await expect(service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: original.purchase_id, expected_revisions: original.refs })).rejects.toMatchObject({ status: 409 });
      await service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: original.purchase_id, expected_revisions: changed.refs }); expect((await service.summary(owner)).total).toBe(0);
    });
    it("cancels only its owned receipts on an unobserved Product, keeping a recorded external use and a negative recorded change", async () => {
      const owner = randomUUID(); const original = await service.createPurchase(owner, input()); const facts = await service.getPurchase(owner, original.purchase_id);
      const product = facts.lines[0].product_id, inventory = new Lp2InventoryService(store), before = await inventory.getInventory(owner, product);
      const used = await inventory.recordMovements(owner, { operation_key: randomUUID(), expected_revisions: before.refs, movements: [{ product_id: product, movement_kind: "use", quantity: 3, position: { kind: "unresolved" } }] });
      // The legacy outside-movement and lifetime-nonnegative refusals are gone: the actual use stays, the net may go negative.
      const cancelled = await service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: original.purchase_id, expected_revisions: original.refs });
      expect(cancelled.inventory_refs.map(ref => ref.type)).toEqual(["inventory_state", "inventory_state"]);
      const after = await inventory.getInventory(owner, product);
      expect(after.projection).toMatchObject({ current: { status: "not_observed", quantity: null }, recorded: { count: 1, known_delta: "-3", unknown_quantity_count: 0 }, opening: "unknown" });
      expect(after.state.revision).toBe(before.state.revision + 2);
      const history = await inventory.listMovements(owner, { product_id: product });
      expect(history.items.find(item => item.id === used.movement_ids[0])).toMatchObject({ status: "active", movement_kind: "use", signed_quantity: "-3" });
      expect(history.items.find(item => item.receipt !== null)).toMatchObject({ status: "cancelled", receipt: { purchase_id: original.purchase_id, status: "cancelled" } });
      expect((await service.summary(owner)).total).toBe(0);
    });
    it("serializes refunds, limits cumulative amount and references original allocations without inventory changes", async () => {
      const owner = randomUUID(); const original = await service.createPurchase(owner, input()); const before = await service.getPurchase(owner, original.purchase_id);
      await expect(service.refund(owner, { operation_key: randomUUID(), transaction_id: original.transaction_id, amount: 1001, expected_revisions: original.refs })).rejects.toMatchObject({ code: "refund_exceeds_original" });
      const request = { operation_key: randomUUID(), transaction_id: original.transaction_id, amount: 200, expected_revisions: original.refs, allocations: [{ allocation_id: before.allocations.find(a => a.amount === 200)!.id, amount: 200 }] }; const refunded = await service.refund(owner, request); expect(await service.refund(owner, request)).toEqual(refunded);
      const after = await service.getPurchase(owner, original.purchase_id); expect(after.stock_movements).toEqual(before.stock_movements); expect(after.allocations.filter(a => a.transaction_id === refunded.transaction_id).every(a => before.allocations.some(b => b.id === a.refund_of_allocation_id))).toBe(true);
      expect(await service.summary(owner)).toMatchObject({ total: 800, by_domain: { food: 800, household: 0 } });
      const competing = await Promise.allSettled([service.refund(owner, { operation_key: randomUUID(), transaction_id: original.transaction_id, amount: 800, expected_revisions: after.refs }), service.refund(owner, { operation_key: randomUUID(), transaction_id: original.transaction_id, amount: 800, expected_revisions: after.refs })]); expect(competing.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect((await service.summary(owner)).total).toBe(0);
      const current = await service.getPurchase(owner, original.purchase_id); await expect(service.refund(owner, { operation_key: randomUUID(), transaction_id: original.transaction_id, amount: 1, expected_revisions: current.refs })).rejects.toMatchObject({ code: "refund_exceeds_original" });
      await expect(service.correctPurchase(owner, { ...input(), purchase_id: original.purchase_id, expected_revisions: current.refs })).rejects.toMatchObject({ code: "purchase_conflict" });
    });
    it("allows shared product inflows, preserves correction date and exposes cancelled facts without owner", async () => {
      const owner = randomUUID(); const base = input(); const first = await service.createPurchase(owner, { ...base, lines: [base.lines[0]] });
      const initial = await service.getPurchase(owner, first.purchase_id); const product = initial.lines[0].product_id;
      const second = await service.createPurchase(owner, { ...input(), lines: [{ ...base.lines[0], product_id: product }] });
      const corrected = await service.correctPurchase(owner, { ...base, operation_key: randomUUID(), purchase_id: first.purchase_id.toUpperCase(), expected_revisions: first.refs.map(r => ({ ...r, id: r.id.toUpperCase() })), lines: [{ ...base.lines[0], product_id: product, quantity: 2 }], purchased_on: initial.purchase.purchased_on });
      const roundtrip = await service.getPurchase(owner, corrected.purchase_id); expect(roundtrip.purchase.purchased_on).toBe("2026-10-14");
      expect(JSON.stringify(roundtrip)).not.toContain("owner_id"); expect(roundtrip.lines.some(l => l.status === "cancelled")).toBe(true);
      await service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: second.purchase_id, expected_revisions: (await service.getPurchase(owner, second.purchase_id)).refs });
      const cancelled = await service.getPurchase(owner, second.purchase_id); expect(cancelled.purchase.status).toBe("cancelled"); expect(cancelled.lines).toHaveLength(1); expect(cancelled.lines[0].status).toBe("cancelled"); expect(cancelled.transactions[0].status).toBe("cancelled");
      expect((await service.summary(owner)).total).toBe(800);
    });
    it("returns only current aggregate refs after replacing products across successive corrections", async () => {
      const owner = randomUUID(); const base = input(); const original = await service.createPurchase(owner, { ...base, lines: [base.lines[0]] });
      const before = await service.getPurchase(owner, original.purchase_id); const oldProduct = before.lines[0].product_id;
      await service.correctPurchase(owner, { ...base, operation_key: randomUUID(), purchase_id: original.purchase_id, expected_revisions: before.refs, lines: [{ ...base.lines[0], name: "Replacement" }] });
      const current = await service.getPurchase(owner, original.purchase_id);
      expect(current.lines.some(l => l.product_id === oldProduct && l.status === "cancelled")).toBe(true);
      expect(current.refs.some(r => r.id === oldProduct)).toBe(false);
      const next = await service.correctPurchase(owner, { ...base, operation_key: randomUUID(), purchase_id: original.purchase_id, expected_revisions: current.refs, lines: [{ ...base.lines[0], name: "Second replacement" }] });
      const latest = await service.getPurchase(owner, next.purchase_id); expect(latest.lines.filter(l => l.status === "active")[0].name).toBe("Second replacement");
      await service.cancelPurchase(owner, { operation_key: randomUUID(), purchase_id: latest.purchase.id, expected_revisions: latest.refs });
      expect((await service.getPurchase(owner, latest.purchase.id)).refs).toEqual([{ type: "purchase", id: latest.purchase.id, revision: 4 }]);
    });
    it("keeps omitted refund allocations unallocated and rejects explicit over-allocation atomically", async () => {
      const owner = randomUUID(); const original = await service.createPurchase(owner, input());
      const before = await service.getPurchase(owner, original.purchase_id);
      await expect(service.refund(owner, { operation_key: randomUUID(), transaction_id: original.transaction_id, amount: 300, expected_revisions: before.refs, allocations: [{ allocation_id: before.allocations.find(a => a.amount === 200)!.id, amount: 300 }] })).rejects.toMatchObject({ code: "refund_allocation_exceeded" });
      expect((await service.summary(owner)).total).toBe(1000);
      const refunded = await service.refund(owner, { operation_key: randomUUID(), transaction_id: original.transaction_id, amount: 200, expected_revisions: before.refs });
      const after = await service.getPurchase(owner, original.purchase_id); expect(after.allocations.filter(a => a.transaction_id === refunded.transaction_id)).toHaveLength(0);
      expect(await service.summary(owner)).toMatchObject({ total: 800, by_domain: { food: 800, household: 200 }, buckets: { single_domain: 1000, amount_unallocated: -200 } });
    });
    it("replays concurrent operations for an already established owner", async () => {
      const owner = randomUUID(); await service.createPurchase(owner, input()); const request = input();
      const results = await Promise.all(Array.from({ length: 8 }, () => service.createPurchase(owner, request))); expect(results.every(r => r.purchase_id === results[0].purchase_id)).toBe(true); expect((await service.summary(owner)).total).toBe(2000);
    });
    it("rejects monetary summary overflow without losing integer precision", async () => {
      const owner = randomUUID(); const request = input();
      await service.createPurchase(owner, { ...request, lines: [{ ...request.lines[0], amount: Number.MAX_SAFE_INTEGER, quantity: null }] });
      await service.createPurchase(owner, { ...input(), lines: [{ ...request.lines[0], amount: 1, quantity: null }] });
      await expect(service.summary(owner)).rejects.toMatchObject({ code: "summary_overflow", status: 422 });
    });
    it("rejects unrecognized fields, invalid dates, noninteger money and owner spoofing", async () => {
      const owner = randomUUID(); await expect(service.createPurchase(owner, { ...input(), owner_id: "other" })).rejects.toMatchObject({ status: 422 }); await expect(service.createPurchase(owner, { ...input(), purchased_on: "2026-02-30" })).rejects.toMatchObject({ status: 422 }); const request = input(); request.lines[0].amount = 0.5; await expect(service.createPurchase(owner, request)).rejects.toMatchObject({ status: 422 });
    });
  });
}
suite("LP2 embedded purchase", () => new EmbeddedLp2Store());
if (process.env.LIFEPILOT_LP2_TEST_DATABASE_URL) suite("LP2 PostgreSQL purchase", () => new PgLp2Store(new Pool({ connectionString: process.env.LIFEPILOT_LP2_TEST_DATABASE_URL, options: "-c timezone=Asia/Tokyo" })));
