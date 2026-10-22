import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InventoryProjection } from "../../src/contracts/lp2-inventory";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { operationResult } from "../../src/lp2/kernel";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2 } from "../../src/lp2/recovery";
import { Lp2ResourceService } from "../../src/lp2/resources";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Domain, Lp2Store, RecordRef } from "../../src/lp2/types";

const key = () => randomUUID();
const period = { from: "2026-10-01", to: "2026-10-31", tz: "Asia/Tokyo" };
type Value = { kind: "exact"; quantity: number } | { kind: "level"; level: "plenty" | "enough" | "low" | "none" } | { kind: "unknown" };
type Position = { kind: "before_first" } | { kind: "after_observation"; observation_id: string } | { kind: "unresolved" };
interface Move { movement_kind: "receive" | "use" | "discard" | "return"; quantity: number | null; position: Position; domains?: Domain[]; occurred_on?: string | null; return_proof?: { purchase_line_id: string } | null }
const unresolved: Position = { kind: "unresolved" };
const after = (observation_id: string): Position => ({ kind: "after_observation", observation_id });

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, inventory: Lp2InventoryService, products: Lp2ProductService, purchases: Lp2Service, resources: Lp2ResourceService;
    beforeAll(async () => {
      store = factory(); await store.initialize();
      inventory = new Lp2InventoryService(store); products = new Lp2ProductService(store); purchases = new Lp2Service(store); resources = new Lp2ResourceService(store);
    }, 120000);
    afterAll(async () => { await store?.close(); });

    const tables = async (owner: string) => (await exportLp2(store, owner)).tables;
    const product = async (owner: string, productName = "米", extra: Record<string, unknown> = {}) =>
      (await products.createProduct(owner, { operation_key: key(), name: productName, unit: "個", product_kind: "material", ...extra })).product_id;
    const detail = (owner: string, id: string) => inventory.getInventory(owner, id);
    const projection = async (owner: string, id: string): Promise<InventoryProjection> => (await detail(owner, id)).projection;
    const recordRevision = async (owner: string, id: string) => Number((await store.query<{ revision: number }>(owner, "SELECT revision FROM lp2.records WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0].revision);
    const lineRef = async (owner: string, id: string): Promise<RecordRef> => ({ type: "purchase_line", id, revision: await recordRevision(owner, id) });
    /** Exact decision refs of a movement batch: each Product and state, each anchor and each return proof. */
    const decision = async (owner: string, moves: (Move & { product_id: string })[]) => {
      const refs: RecordRef[] = [];
      for (const id of new Set(moves.map(move => move.product_id))) refs.push(...(await detail(owner, id)).refs);
      for (const id of new Set(moves.flatMap(move => move.position.kind === "after_observation" ? [move.position.observation_id] : []))) refs.push((await inventory.getObservation(owner, id)).observation.ref);
      for (const id of new Set(moves.flatMap(move => move.return_proof ? [move.return_proof.purchase_line_id] : []))) refs.push(await lineRef(owner, id));
      return refs;
    };
    const record = async (owner: string, productId: string, moves: Move[]) => {
      const batch = moves.map(move => ({ product_id: productId, ...move }));
      return inventory.recordMovements(owner, { operation_key: key(), expected_revisions: await decision(owner, batch), movements: batch });
    };
    const observe = async (owner: string, productId: string, value: Value, extra: Record<string, unknown> = {}) => {
      const impact = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: productId, value });
      return inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: productId, covers_all_recorded_actuals: true, value, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement, ...extra });
    };
    const correctObservation = async (owner: string, observationId: string, value: Value, observedOn: string | null = null) => {
      const impact = await inventory.previewImpact(owner, { action: "observation.correct", observation_id: observationId, value });
      return inventory.correctObservation(owner, { operation_key: key(), observation_id: observationId, value, observed_on: observedOn, domains: (await inventory.getObservation(owner, observationId)).observation.domains, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    };
    const cancelObservation = async (owner: string, observationId: string) => {
      const impact = await inventory.previewImpact(owner, { action: "observation.cancel", observation_id: observationId });
      return inventory.cancelObservation(owner, { operation_key: key(), observation_id: observationId, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    };
    const cancelMovement = async (owner: string, movementId: string) => {
      const impact = await inventory.previewImpact(owner, { action: "movement.cancel", movement_id: movementId });
      return inventory.cancelMovement(owner, { operation_key: key(), movement_id: movementId, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    };
    const replaceMovement = async (owner: string, movementId: string, replacement: Pick<Move, "movement_kind" | "quantity" | "position">) => {
      const impact = await inventory.previewImpact(owner, { action: "movement.replace", movement_id: movementId, replacement: { ...replacement, return_proof_line_id: null } });
      return inventory.replaceMovement(owner, { operation_key: key(), movement_id: movementId, replacement, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    };
    const refusedWithout = async (owner: string, work: () => Promise<unknown>, expected: Record<string, unknown>) => {
      const before = await tables(owner);
      await expect(work()).rejects.toMatchObject(expected);
      expect(await tables(owner)).toEqual(before);
    };
    const line = (lineName: string, quantity: number | null, extra: Record<string, unknown> = {}) => ({ name: lineName, unit: "個", product_kind: "material" as const, quantity, amount: 100, domains: [] as Domain[], ...extra });
    const buy = (owner: string, lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}) => purchases.createPurchase(owner, { operation_key: key(), title: "購入", purchased_on: "2026-10-15", lines, ...extra });

    it("creates standalone tracked and catalog-only Products with exact state refs and no invented money or stock", async () => {
      const owner = key(), payload = { operation_key: key(), name: "米", unit: "kg", product_kind: "material", domains: ["food"] };
      const created = await products.createProduct(owner, payload);
      expect(await products.createProduct(owner, payload)).toEqual(created);
      expect(await operationResult(store, owner, payload.operation_key)).toEqual(created);
      expect(created.refs).toEqual([{ type: "product", id: created.product_id, revision: 1 }, { type: "inventory_state", id: created.inventory_state_id, revision: 1 }]);
      const stored = await tables(owner);
      for (const table of ["purchases", "purchase_lines", "transactions", "allocations", "stock_movements", "stock_observations"] as const) expect(stored[table]).toEqual([]);
      expect(stored.inventory_states).toEqual([expect.objectContaining({ id: created.inventory_state_id, product_id: created.product_id, tracking: "tracked" })]);
      const read = await detail(owner, created.product_id);
      expect(read).toMatchObject({ state: { tracking: "tracked", revision: 1 }, domains: ["food"], product: { domains: ["food"], name: "米" }, movement_count: 0, observation_count: 0 });
      expect(read.projection).toMatchObject({ base: null, current: { status: "not_observed", quantity: null }, recorded: { count: 0, known_delta: "0", unknown_quantity_count: 0 }, opening: "unknown", reasons: ["no_observation"] });
      const catalog = await product(owner, "外食の定食", { tracking: "catalog_only" });
      expect((await detail(owner, catalog)).state.tracking).toBe("catalog_only");
      expect((await inventory.listInventory(owner, {})).items.map(item => item.product.id)).toEqual([created.product_id]);
      expect((await inventory.listInventory(owner, { tracking: "all" })).total_count).toBe(2);
      expect((await inventory.listInventory(owner, { tracking: "catalog_only" })).items.map(item => item.product.id)).toEqual([catalog]);
      expect((await resources.overview(owner, period)).inventory.items.map(item => item.product_id)).toEqual([created.product_id]);
      const durable = await products.createProduct(owner, { operation_key: key(), name: "机", unit: "台", product_kind: "durable" });
      expect(durable.inventory_state_id).toBeNull();
      await expect(detail(owner, durable.product_id)).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(products.createProduct(owner, { operation_key: key(), name: "椅子", unit: "台", product_kind: "durable", tracking: "tracked" })).rejects.toMatchObject({ status: 422 });
      // A movement makes a catalog-only Product tracked; tracking is never silently disabled afterwards.
      await record(owner, catalog, [{ movement_kind: "use", quantity: 1, position: unresolved }]);
      expect((await detail(owner, catalog)).state).toMatchObject({ tracking: "tracked", revision: 2 });
    });

    it("keeps receive with unknown quantity distinct from no stock effect, and refuses a durable receipt", async () => {
      const owner = key();
      const created = await buy(owner, [line("卵", null), line("外食の定食", 1, { stock_effect: "none" }), line("机", 1, { product_kind: "durable", unit: "台" })]);
      const facts = await purchases.getPurchase(owner, created.purchase_id);
      const egg = facts.lines.find(item => item.name === "卵")!, meal = facts.lines.find(item => item.name === "外食の定食")!, desk = facts.lines.find(item => item.name === "机")!;
      expect([egg.stock_effect, meal.stock_effect, desk.stock_effect]).toEqual(["receive", "none", "none"]);
      expect(facts.stock_movements).toEqual([expect.objectContaining({ purchase_line_id: egg.id, product_id: egg.product_id, quantity: null, status: "active" })]);
      expect((await detail(owner, egg.product_id)).state.tracking).toBe("tracked");
      expect((await detail(owner, meal.product_id)).state.tracking).toBe("catalog_only");
      await expect(detail(owner, desk.product_id)).rejects.toMatchObject({ code: "not_found" });
      expect(created.inventory_refs.map(ref => ref.id).sort()).toEqual([(await detail(owner, egg.product_id)).state.id, (await detail(owner, meal.product_id)).state.id].sort());
      expect((await inventory.listInventory(owner, {})).items.map(item => item.product.name)).toEqual(["卵"]);
      expect((await projection(owner, egg.product_id)).recorded).toEqual({ count: 1, known_delta: "0", unknown_quantity_count: 1 });
      await refusedWithout(owner, () => buy(owner, [line("コート", 1, { product_kind: "durable", stock_effect: "receive" })]), { code: "invalid_stock_effect", status: 422 });
      await refusedWithout(owner, () => buy(owner, [line("水", 1, { stock_effect: "none", stock_position: { kind: "before_first" } })]), { code: "invalid_stock_effect", status: 422 });
    });

    it("projects exact, level and unknown observations with exact post-base arithmetic and never a manufactured quantity", async () => {
      const owner = key(), rice = await product(owner);
      const first = await observe(owner, rice, { kind: "exact", quantity: 10 });
      expect((await projection(owner, rice)).current).toEqual({ status: "exact", quantity: "10", level: null, computed_quantity: null });
      await record(owner, rice, [{ movement_kind: "use", quantity: 2, position: after(first.observation_id) }]);
      expect((await projection(owner, rice))).toMatchObject({ current: { status: "exact", quantity: "8" }, post_base: { count: 1, known_delta: "-2", unknown_quantity_count: 0 }, reasons: [] });
      await record(owner, rice, [{ movement_kind: "use", quantity: null, position: after(first.observation_id) }]);
      expect(await projection(owner, rice)).toMatchObject({ current: { status: "unknown", quantity: null }, reasons: ["post_base_unknown_quantity"], post_base: { count: 2, known_delta: "-2", unknown_quantity_count: 1 }, recorded: { unknown_quantity_count: 1 } });

      const low = await product(owner, "砂糖"), lowObservation = await observe(owner, low, { kind: "level", level: "low" });
      expect((await projection(owner, low)).current).toEqual({ status: "level", quantity: null, level: "low", computed_quantity: null });
      await record(owner, low, [{ movement_kind: "receive", quantity: 3, position: after(lowObservation.observation_id) }]);
      expect(await projection(owner, low)).toMatchObject({ current: { status: "stale_level", level: "low", quantity: null }, reasons: ["post_base_change"] });

      const none = await product(owner, "塩"), noneObservation = await observe(owner, none, { kind: "level", level: "none" });
      expect((await projection(owner, none)).current.quantity).toBeNull();
      await record(owner, none, [{ movement_kind: "use", quantity: 1, position: after(noneObservation.observation_id) }]);
      expect((await projection(owner, none))).toMatchObject({ current: { status: "stale_level", level: "none", quantity: null }, reasons: ["post_base_change", "absence_conflict"] });
      // Any post-base receipt, of any magnitude, removes the absence conflict without inferring order.
      await record(owner, none, [{ movement_kind: "receive", quantity: null, position: after(noneObservation.observation_id) }]);
      expect((await projection(owner, none)).reasons).toEqual(["post_base_unknown_quantity", "post_base_change"]);

      const unknown = await product(owner, "油");
      await observe(owner, unknown, { kind: "unknown" });
      expect(await projection(owner, unknown)).toMatchObject({ current: { status: "unknown", quantity: null }, reasons: ["unknown_observation"], opening: "observed" });
      const zero = await product(owner, "酢");
      await observe(owner, zero, { kind: "exact", quantity: 0 });
      expect((await projection(owner, zero)).current).toMatchObject({ status: "exact", quantity: "0" });
    });

    it("records actual use without an observation or despite an insufficient balance, and aggregates exactly beyond one input's bound", async () => {
      const owner = key(), unobserved = await product(owner);
      await record(owner, unobserved, [{ movement_kind: "use", quantity: 2, position: unresolved }]);
      expect(await projection(owner, unobserved)).toMatchObject({ current: { status: "not_observed", quantity: null }, recorded: { count: 1, known_delta: "-2" }, opening: "unknown", reasons: ["no_observation"] });
      const short = await product(owner, "牛乳"), base = await observe(owner, short, { kind: "exact", quantity: 1 });
      await record(owner, short, [{ movement_kind: "use", quantity: 2, position: after(base.observation_id) }]);
      expect(await projection(owner, short)).toMatchObject({ current: { status: "inconsistent", quantity: null, computed_quantity: "-1" }, reasons: ["negative_result"] });
      expect((await detail(owner, short)).active_movement_count).toBe(1);
      const large = await product(owner, "大量");
      await record(owner, large, [999999999.999999, 999999999.999999, 999999999.999999, 0.000001].map(quantity => ({ movement_kind: "receive" as const, quantity, position: { kind: "before_first" as const } })));
      expect((await projection(owner, large)).recorded).toEqual({ count: 4, known_delta: "2999999999.999998", unknown_quantity_count: 0 });
      for (const quantity of [0, -1, 1_000_000_000.5, 0.0000001, 1.1234567]) {
        await refusedWithout(owner, () => record(owner, large, [{ movement_kind: "receive", quantity, position: unresolved }]), { code: "invalid_input", status: 422 });
      }
      await refusedWithout(owner, () => observe(owner, large, { kind: "exact", quantity: -0.5 }), { code: "invalid_input", status: 422 });
    });

    it("computes one stock from every Domain and selects Products by the confirmed eligibility union", async () => {
      const owner = key(), shared = await product(owner, "洗剤"), classified = await product(owner, "米", { domains: ["food"] });
      const before = (await detail(owner, shared)).state.revision;
      const batch = await record(owner, shared, [{ movement_kind: "use", quantity: 1, position: unresolved, domains: ["food"] }, { movement_kind: "use", quantity: 2, position: unresolved, domains: ["household"] }]);
      const after = await detail(owner, shared);
      // Two movements of one Product in one Command share a single state bump and introduction revision.
      expect(after.state.revision).toBe(before + 1);
      expect((await inventory.listMovements(owner, { product_id: shared })).items.map(item => item.introduction_revision)).toEqual([before + 1, before + 1]);
      expect(batch.refs.filter(ref => ref.type === "inventory_state")).toEqual([after.state.ref]);
      expect(after).toMatchObject({ domains: ["food", "household"], product: { domains: [] }, projection: { recorded: { count: 2, known_delta: "-3" } } });
      const household = await resources.overview(owner, { ...period, domains: ["household"] });
      expect(household.inventory.items.map(item => [item.product_id, item.stock.recorded.known_delta])).toEqual([[shared, "-3"]]);
      expect((await inventory.listInventory(owner, { domains: ["food"] })).items.map(item => item.product.id).sort()).toEqual([shared, classified].sort());
      expect((await inventory.listInventory(owner, { domains: ["learning"] })).total_count).toBe(0);
      const defaulted = await record(owner, classified, [{ movement_kind: "receive", quantity: 1, position: unresolved }]);
      expect((await inventory.getMovement(owner, defaulted.movement_ids[0])).movement.domains).toEqual(["food"]);
      // Cancelled facts alone add no eligibility; explicit Product classification persists.
      const loner = await product(owner, "一時");
      const only = await record(owner, loner, [{ movement_kind: "use", quantity: 1, position: unresolved, domains: ["work"] }]);
      await cancelMovement(owner, only.movement_ids[0]);
      expect((await inventory.listInventory(owner, { domains: ["work"] })).total_count).toBe(0);
    });

    it("follows the cancellation example: a cancelled base falls back without reassigning any movement", async () => {
      const owner = key(), rice = await product(owner);
      const o1 = await observe(owner, rice, { kind: "exact", quantity: 10 });
      const use3 = await record(owner, rice, [{ movement_kind: "use", quantity: 3, position: unresolved }]);
      const o2 = await observe(owner, rice, { kind: "exact", quantity: 5 });
      const use1 = await record(owner, rice, [{ movement_kind: "use", quantity: 1, position: after(o2.observation_id) }]);
      expect(await projection(owner, rice)).toMatchObject({ current: { status: "exact", quantity: "4" }, covered_count: 1, post_base: { count: 1 }, unresolved_count: 0, base: { observation_id: o2.observation_id, sequence: 2 } });
      const preview = await inventory.previewImpact(owner, { action: "observation.cancel", observation_id: o2.observation_id });
      expect(preview).toMatchObject({ before: { current: { status: "exact", quantity: "4" } }, after: { current: { status: "unknown" }, unresolved_count: 1, base: { observation_id: o1.observation_id } }, changes: { base: true, current: true, unresolved_count: 1 } });
      const cancelled = await cancelObservation(owner, o2.observation_id);
      expect(cancelled.impact).toEqual(preview);
      const current = await projection(owner, rice);
      expect(current).toMatchObject({ current: { status: "unknown", quantity: null }, base: { observation_id: o1.observation_id, sequence: 1 }, unresolved_count: 1, post_base: { count: 1, known_delta: "-1" } });
      expect(current.reasons).toContain("unresolved_placement");
      const history = await inventory.listMovements(owner, { product_id: rice });
      expect(history.items.find(item => item.id === use1.movement_ids[0])).toMatchObject({ position: { kind: "after_observation", observation_id: o2.observation_id, observation_sequence: 2, observation_status: "cancelled" }, placement: "post_base" });
      expect(history.items.find(item => item.id === use3.movement_ids[0])).toMatchObject({ position: { kind: "unresolved" }, placement: "unresolved" });
      expect((await inventory.getObservation(owner, o2.observation_id)).observation).toMatchObject({ status: "cancelled", sequence: 2, is_base: false });

      // A later active observation that already covered these facts is not changed by cancelling O2.
      const other = await product(owner, "麦");
      await observe(owner, other, { kind: "exact", quantity: 10 });
      await record(owner, other, [{ movement_kind: "use", quantity: 3, position: unresolved }]);
      const p2 = await observe(owner, other, { kind: "exact", quantity: 5 });
      await record(owner, other, [{ movement_kind: "use", quantity: 1, position: after(p2.observation_id) }]);
      await observe(owner, other, { kind: "exact", quantity: 4 });
      expect((await projection(owner, other)).current).toMatchObject({ status: "exact", quantity: "4" });
      await cancelObservation(owner, p2.observation_id);
      expect(await projection(owner, other)).toMatchObject({ current: { status: "exact", quantity: "4" }, base: { sequence: 3 }, covered_count: 2, unresolved_count: 0 });
    });

    it("never rewrites an observation when a covered movement is cancelled, and recomputes a post-base cancellation", async () => {
      const owner = key(), rice = await product(owner);
      await observe(owner, rice, { kind: "exact", quantity: 10 });
      const covered = await record(owner, rice, [{ movement_kind: "use", quantity: 3, position: unresolved }]);
      const o2 = await observe(owner, rice, { kind: "exact", quantity: 5 });
      const post = await record(owner, rice, [{ movement_kind: "use", quantity: 1, position: after(o2.observation_id) }]);
      const observationBefore = (await inventory.getObservation(owner, o2.observation_id)).observation;
      const impact = await inventory.previewImpact(owner, { action: "movement.cancel", movement_id: covered.movement_ids[0] });
      expect(impact.changes).toEqual({ base: false, current: false, unresolved_count: 0, post_base_count: 0 });
      await cancelMovement(owner, covered.movement_ids[0]);
      expect((await projection(owner, rice)).current.quantity).toBe("4");
      expect({ ...(await inventory.getObservation(owner, o2.observation_id)).observation }).toEqual(observationBefore);
      await cancelMovement(owner, post.movement_ids[0]);
      expect((await projection(owner, rice)).current.quantity).toBe("5");
      await refusedWithout(owner, () => cancelMovement(owner, post.movement_ids[0]), { code: "inventory_conflict" });
    });

    it("corrects an observation's value and date under the same ID, sequence and frontier without absorbing later movements", async () => {
      const owner = key(), rice = await product(owner);
      const o1 = await observe(owner, rice, { kind: "exact", quantity: 10 }, { observed_on: "2026-10-10", domains: ["food"] });
      const original = (await inventory.getObservation(owner, o1.observation_id)).observation;
      await record(owner, rice, [{ movement_kind: "use", quantity: 2, position: after(o1.observation_id) }]);
      const corrected = await correctObservation(owner, o1.observation_id, { kind: "exact", quantity: 12 }, "2026-10-09");
      expect(corrected.impact).toMatchObject({ before: { current: { quantity: "8" } }, after: { current: { quantity: "10" } } });
      const now = (await inventory.getObservation(owner, o1.observation_id)).observation;
      expect(now).toMatchObject({ id: original.id, sequence: 1, covered_through_revision: original.covered_through_revision, introduction_revision: original.introduction_revision, revision: 2, observed_on: "2026-10-09", domains: ["food"], value: { kind: "exact", quantity: "12" } });
      expect((await projection(owner, rice)).current.quantity).toBe("10");
      // The stored outer result of the original operation stays as it was after later correction and cancellation.
      const stored = await operationResult(store, owner, (await tables(owner)).operations.find(row => (row.result as { observation_id?: string }).observation_id === o1.observation_id && (row.result as { impact: { action: string } }).impact.action === "observation.record_current")!.operation_key);
      await cancelObservation(owner, o1.observation_id);
      expect(await operationResult(store, owner, (await tables(owner)).operations.find(row => (row.result as { observation_id?: string }).observation_id === o1.observation_id && (row.result as { impact: { action: string } }).impact.action === "observation.record_current")!.operation_key)).toEqual(stored);
      expect(stored).toEqual(o1);
      await refusedWithout(owner, () => correctObservation(owner, o1.observation_id, { kind: "exact", quantity: 1 }), { code: "inventory_conflict" });
    });

    it("places late input by its explicit relation, never by its date", async () => {
      const owner = key(), rice = await product(owner);
      const o1 = await observe(owner, rice, { kind: "exact", quantity: 10 }, { observed_on: "2026-10-10" });
      await record(owner, rice, [{ movement_kind: "receive", quantity: 5, position: { kind: "before_first" }, occurred_on: "2026-10-15" }]);
      expect(await projection(owner, rice)).toMatchObject({ current: { status: "exact", quantity: "10" }, historical_count: 1 });
      await record(owner, rice, [{ movement_kind: "receive", quantity: 5, position: after(o1.observation_id), occurred_on: "2026-09-01" }]);
      expect((await projection(owner, rice)).current.quantity).toBe("15");
      await record(owner, rice, [{ movement_kind: "use", quantity: 1, position: unresolved, occurred_on: "2026-10-12" }]);
      expect(await projection(owner, rice)).toMatchObject({ current: { status: "unknown" }, reasons: ["unresolved_placement"], unresolved_count: 1 });
      const dates = await product(owner, "麦");
      await observe(owner, dates, { kind: "exact", quantity: 10 }, { observed_on: "2026-10-10" });
      const later = await observe(owner, dates, { kind: "exact", quantity: 4 }, { observed_on: "2026-10-01" });
      expect(await projection(owner, dates)).toMatchObject({ base: { observation_id: later.observation_id, sequence: 2, observed_on: "2026-10-01" }, current: { quantity: "4" } });
    });

    it("keeps covered unknown receipts and late included receipts from poisoning or staling a fresh observation", async () => {
      const owner = key(), created = await buy(owner, [line("卵", null)]);
      const egg = (await purchases.getPurchase(owner, created.purchase_id)).lines[0].product_id;
      const base = await observe(owner, egg, { kind: "exact", quantity: 6 });
      expect(await projection(owner, egg)).toMatchObject({ current: { status: "exact", quantity: "6" }, reasons: [], covered_count: 1, recorded: { unknown_quantity_count: 1 } });
      const state = (await detail(owner, egg)).state.ref;
      await buy(owner, [line("卵", 3, { product_id: egg, stock_position: { kind: "before_first" } })], { inventory_states: [state] });
      expect(await projection(owner, egg)).toMatchObject({ current: { status: "exact", quantity: "6" }, historical_count: 1 });
      await buy(owner, [line("卵", 2, { product_id: egg, stock_position: after(base.observation_id) })], { inventory_states: [(await detail(owner, egg)).state.ref] });
      expect((await projection(owner, egg)).current.quantity).toBe("8");
      const level = await product(owner, "パン"), seen = await observe(owner, level, { kind: "level", level: "enough" });
      await buy(owner, [line("パン", null, { product_id: level, stock_position: { kind: "before_first" } })], { inventory_states: [(await detail(owner, level)).state.ref] });
      expect((await projection(owner, level)).current).toMatchObject({ status: "level", level: "enough" });
      await buy(owner, [line("パン", null, { product_id: level, stock_position: after(seen.observation_id) })], { inventory_states: [(await detail(owner, level)).state.ref] });
      expect((await projection(owner, level)).current.status).toBe("stale_level");
    });

    it("keeps a replaced covered movement covered by inheriting its cohort and refuses moving it after its covering observation", async () => {
      const owner = key(), rice = await product(owner);
      const o1 = await observe(owner, rice, { kind: "exact", quantity: 10 });
      const use3 = await record(owner, rice, [{ movement_kind: "use", quantity: 3, position: unresolved }]);
      const o2 = await observe(owner, rice, { kind: "exact", quantity: 5 });
      const original = (await inventory.getMovement(owner, use3.movement_ids[0])).movement;
      const replaced = await replaceMovement(owner, use3.movement_ids[0], { movement_kind: "use", quantity: 2.5, position: unresolved });
      const replacement = (await inventory.getMovement(owner, replaced.movement_id)).movement;
      expect(replacement).toMatchObject({ supersedes_id: original.id, coverage_revision: original.coverage_revision, quantity: "2.5", placement: "covered", status: "active" });
      expect(replacement.introduction_revision).toBeGreaterThan(original.introduction_revision);
      expect((await inventory.getMovement(owner, original.id)).movement).toMatchObject({ status: "cancelled", superseded_by_id: replacement.id, placement: null });
      expect(await projection(owner, rice)).toMatchObject({ current: { status: "exact", quantity: "5" }, covered_count: 1, unresolved_count: 0 });
      await refusedWithout(owner, () => replaceMovement(owner, replacement.id, { movement_kind: "use", quantity: 2.5, position: after(o2.observation_id) }), { code: "inventory_conflict" });
      // An anchor that predates the cohort keeps the event inside the frontier.
      await replaceMovement(owner, replacement.id, { movement_kind: "use", quantity: 2, position: after(o1.observation_id) });
      expect((await projection(owner, rice)).current.quantity).toBe("5");
      // Product-changing correction is not a shape this phase accepts.
      const latest = (await inventory.listMovements(owner, { product_id: rice, status: "active" })).items[0];
      await refusedWithout(owner, () => inventory.replaceMovement(owner, { operation_key: key(), movement_id: latest.id, replacement: { product_id: rice, movement_kind: "use", quantity: 1, position: unresolved }, expected_revisions: [], impact_acknowledgement: "0".repeat(32) }), { code: "invalid_input", status: 422 });
    });

    it("changes a purchase-owned receipt only through its Purchase, keeps return proof separate, and preserves external facts on cancellation", async () => {
      const owner = key(), created = await buy(owner, [line("牛乳", 4)]);
      const facts = await purchases.getPurchase(owner, created.purchase_id), milk = facts.lines[0].product_id, receipt = facts.stock_movements[0].id;
      await expect(inventory.previewImpact(owner, { action: "movement.cancel", movement_id: receipt })).rejects.toMatchObject({ code: "inventory_conflict" });
      await refusedWithout(owner, () => inventory.cancelMovement(owner, { operation_key: key(), movement_id: receipt, expected_revisions: [], impact_acknowledgement: "0".repeat(32) }), { code: "inventory_conflict" });
      await refusedWithout(owner, () => inventory.replaceMovement(owner, { operation_key: key(), movement_id: receipt, replacement: { movement_kind: "receive", quantity: 5, position: unresolved }, expected_revisions: [], impact_acknowledgement: "0".repeat(32) }), { code: "inventory_conflict" });
      const returned = await record(owner, milk, [{ movement_kind: "return", quantity: 1, position: unresolved, return_proof: { purchase_line_id: facts.lines[0].id } }]);
      await record(owner, milk, [{ movement_kind: "use", quantity: 2, position: unresolved }]);
      await refusedWithout(owner, () => record(owner, milk, [{ movement_kind: "use", quantity: 1, position: unresolved, return_proof: { purchase_line_id: facts.lines[0].id } }]), { code: "invalid_input", status: 422 });
      const other = await buy(owner, [line("水", 1)]), otherLine = (await purchases.getPurchase(owner, other.purchase_id)).lines[0].id;
      await refusedWithout(owner, () => record(owner, milk, [{ movement_kind: "return", quantity: 1, position: unresolved, return_proof: { purchase_line_id: otherLine } }]), { code: "inventory_conflict" });
      expect((await purchases.getPurchase(owner, created.purchase_id)).stock_movements.map(item => item.id)).toEqual([receipt]);
      await purchases.cancelPurchase(owner, { operation_key: key(), purchase_id: created.purchase_id, expected_revisions: (await purchases.getPurchase(owner, created.purchase_id)).refs });
      const history = await inventory.listMovements(owner, { product_id: milk });
      expect(history.items.find(item => item.id === returned.movement_ids[0])).toMatchObject({ status: "active", receipt: null, return_proof: { purchase_line_id: facts.lines[0].id, purchase_id: created.purchase_id, status: "cancelled" } });
      expect(history.items.find(item => item.id === receipt)).toMatchObject({ status: "cancelled", receipt: { status: "cancelled" } });
      expect((await projection(owner, milk)).recorded).toEqual({ count: 2, known_delta: "-3", unknown_quantity_count: 0 });
    });

    it("applies the Purchase-wide staged refusal across old and proposed receipt Products, cancelled observations included", async () => {
      const owner = key(), observed = await product(owner, "牛乳");
      await observe(owner, observed, { kind: "exact", quantity: 3 });
      const context = async () => ({ inventory_states: [(await detail(owner, observed)).state.ref] });
      const receiveObserved = (amount = 100) => line("牛乳", 1, { product_id: observed, amount, stock_position: { kind: "unresolved" } });
      const correct = async (purchaseId: string, lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}) =>
        purchases.correctPurchase(owner, { operation_key: key(), purchase_id: purchaseId, title: "購入", purchased_on: "2026-10-15", lines, expected_revisions: (await purchases.getPurchase(owner, purchaseId)).refs, ...extra });
      // receive A -> receive observed B
      const a = await buy(owner, [line("A", 1)]);
      await refusedWithout(owner, async () => correct(a.purchase_id, [receiveObserved()], await context()), { code: "inventory_reconciliation_required" });
      // none B -> receive B
      const noneOnly = await buy(owner, [line("牛乳", 1, { product_id: observed, stock_effect: "none" })]);
      await refusedWithout(owner, async () => correct(noneOnly.purchase_id, [receiveObserved()], await context()), { code: "inventory_reconciliation_required" });
      // none B -> none B with a new price: money only, allowed, and no inventory change
      const stateBefore = (await detail(owner, observed)).state.revision, before = await projection(owner, observed);
      const priced = await correct(noneOnly.purchase_id, [line("牛乳", 1, { product_id: observed, stock_effect: "none", amount: 150 })]);
      expect(priced.inventory_refs).toEqual([]);
      expect((await detail(owner, observed)).state.revision).toBe(stateBefore);
      expect(await projection(owner, observed)).toEqual(before);
      // An unchanged observed receipt next to a price-only change still refuses the whole Purchase.
      const mixed = await buy(owner, [receiveObserved(), line("袋", 1, { stock_effect: "none" })], await context());
      const facts = await purchases.getPurchase(owner, mixed.purchase_id);
      await refusedWithout(owner, () => correct(mixed.purchase_id, [receiveObserved(), line("袋", 1, { product_id: facts.lines.find(item => item.name === "袋")!.product_id, stock_effect: "none", amount: 300 })], {}), { code: "inventory_reconciliation_required" });
      await refusedWithout(owner, async () => purchases.cancelPurchase(owner, { operation_key: key(), purchase_id: mixed.purchase_id, expected_revisions: (await purchases.getPurchase(owner, mixed.purchase_id)).refs }), { code: "inventory_reconciliation_required" });
      // A cancelled observation is still an observation row.
      const once = await product(owner, "一度だけ確認"), o = await observe(owner, once, { kind: "exact", quantity: 1 });
      await cancelObservation(owner, o.observation_id);
      const late = await buy(owner, [line("一度だけ確認", 1, { product_id: once, stock_position: { kind: "unresolved" } })], { inventory_states: [(await detail(owner, once)).state.ref] });
      await refusedWithout(owner, async () => purchases.cancelPurchase(owner, { operation_key: key(), purchase_id: late.purchase_id, expected_revisions: (await purchases.getPurchase(owner, late.purchase_id)).refs }), { code: "inventory_reconciliation_required" });
    });

    it("requires explicit placement and the exact original state for observed receipts, bumping each state once per Purchase", async () => {
      const owner = key(), milk = await product(owner, "牛乳"), base = await observe(owner, milk, { kind: "exact", quantity: 1 });
      const stale = (await detail(owner, milk)).state.ref;
      await refusedWithout(owner, () => buy(owner, [line("牛乳", 1, { product_id: milk })]), { code: "inventory_context_required" });
      await refusedWithout(owner, () => buy(owner, [line("牛乳", 1, { product_id: milk, stock_position: after(base.observation_id) })]), { code: "inventory_context_required" });
      const otherProduct = await product(owner, "別"), foreignAnchor = await observe(owner, otherProduct, { kind: "unknown" });
      await refusedWithout(owner, () => buy(owner, [line("牛乳", 1, { product_id: milk, stock_position: after(foreignAnchor.observation_id) })], { inventory_states: [stale] }), { code: "inventory_conflict" });
      await record(owner, milk, [{ movement_kind: "use", quantity: 1, position: after(base.observation_id) }]);
      await refusedWithout(owner, () => buy(owner, [line("牛乳", 1, { product_id: milk, stock_position: after(base.observation_id) })], { inventory_states: [stale] }), { code: "revision_conflict" });
      const fresh = (await detail(owner, milk)).state;
      const created = await buy(owner, [line("牛乳", 2, { product_id: milk, stock_position: after(base.observation_id) }), line("牛乳", 3, { product_id: milk, stock_position: after(base.observation_id) })], { inventory_states: [fresh.ref] });
      expect(created.inventory_refs).toEqual([{ ...fresh.ref, revision: fresh.revision + 1 }]);
      const receipts = (await inventory.listMovements(owner, { product_id: milk })).items.filter(item => item.receipt);
      expect(receipts.map(item => item.introduction_revision)).toEqual([fresh.revision + 1, fresh.revision + 1]);
      expect((await projection(owner, milk)).current.quantity).toBe("5");
      // Never observed: before_first is the ordinary default; a concurrent observation turns the same request into a refusal.
      const unseen = await product(owner, "未確認");
      const request = { operation_key: key(), title: "購入", purchased_on: "2026-10-15", lines: [line("未確認", 1, { product_id: unseen })] };
      await observe(owner, unseen, { kind: "exact", quantity: 0 });
      await refusedWithout(owner, () => purchases.createPurchase(owner, request), { code: "inventory_context_required" });
      const plain = await product(owner, "通常");
      const ordinary = await buy(owner, [line("通常", 1, { product_id: plain })]);
      expect((await inventory.getMovement(owner, (await purchases.getPurchase(owner, ordinary.purchase_id)).stock_movements[0].id)).movement.position.kind).toBe("before_first");
    });

    it("guards every decision with exact refs and the acknowledged impact, settles competing writers and replays the stored result", async () => {
      const owner = key(), rice = await product(owner), base = await observe(owner, rice, { kind: "exact", quantity: 10 });
      const proposal = { action: "observation.record_current" as const, product_id: rice, value: { kind: "exact" as const, quantity: 7 } };
      const before = await tables(owner);
      const preview = await inventory.previewImpact(owner, proposal);
      expect(await tables(owner)).toEqual(before);
      const payload = { operation_key: key(), product_id: rice, covers_all_recorded_actuals: true, value: proposal.value, expected_revisions: preview.refs, impact_acknowledgement: preview.acknowledgement };
      // A late stale decision: another movement changed the state after the preview.
      await record(owner, rice, [{ movement_kind: "use", quantity: 1, position: after(base.observation_id) }]);
      await refusedWithout(owner, () => inventory.recordCurrentObservation(owner, payload), { code: "revision_conflict" });
      await refusedWithout(owner, async () => inventory.recordCurrentObservation(owner, { ...payload, operation_key: key(), expected_revisions: (await detail(owner, rice)).refs }), { code: "impact_changed" });
      await refusedWithout(owner, () => inventory.recordCurrentObservation(owner, { ...payload, operation_key: key(), covers_all_recorded_actuals: false }), { code: "invalid_input", status: 422 });
      const fresh = await inventory.previewImpact(owner, proposal);
      const competing = await Promise.allSettled([1, 2].map(() => inventory.recordCurrentObservation(owner, { ...payload, operation_key: key(), expected_revisions: fresh.refs, impact_acknowledgement: fresh.acknowledgement })));
      expect(competing.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(competing.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "revision_conflict" } });
      const replayKey = key(), replayed = await inventory.previewImpact(owner, proposal);
      const replayPayload = { ...payload, operation_key: replayKey, expected_revisions: replayed.refs, impact_acknowledgement: replayed.acknowledgement };
      const [first, second] = await Promise.all([inventory.recordCurrentObservation(owner, replayPayload), inventory.recordCurrentObservation(owner, replayPayload)]);
      expect(second).toEqual(first);
      expect(await inventory.recordCurrentObservation(owner, replayPayload)).toEqual(first);
      await expect(inventory.recordCurrentObservation(owner, { ...replayPayload, value: { kind: "exact", quantity: 8 } })).rejects.toMatchObject({ code: "operation_conflict" });
      expect((await inventory.listObservations(owner, { product_id: rice })).items.map(item => item.sequence)).toEqual([3, 2, 1]);
      // Owner isolation: another owner sees nothing and cannot write through the ids.
      const stranger = key();
      await expect(detail(stranger, rice)).rejects.toMatchObject({ code: "not_found" });
      await expect(inventory.previewImpact(stranger, proposal)).rejects.toMatchObject({ code: "not_found" });
      await refusedWithout(stranger, () => record(stranger, rice, [{ movement_kind: "use", quantity: 1, position: unresolved }]), { code: "not_found" });
    });

    it("refuses durable, foreign-anchor and stale-ref movements atomically, and pages complete history", async () => {
      const owner = key(), rice = await product(owner), wheat = await product(owner, "麦");
      const desk = (await products.createProduct(owner, { operation_key: key(), name: "机", unit: "台", product_kind: "durable" })).product_id;
      const wheatBase = await observe(owner, wheat, { kind: "exact", quantity: 1 });
      await refusedWithout(owner, () => inventory.recordMovements(owner, { operation_key: key(), expected_revisions: [], movements: [{ product_id: desk, movement_kind: "use", quantity: 1, position: unresolved }] }), { code: "inventory_conflict" });
      await refusedWithout(owner, async () => inventory.recordMovements(owner, { operation_key: key(), expected_revisions: [...(await detail(owner, rice)).refs, (await inventory.getObservation(owner, wheatBase.observation_id)).observation.ref], movements: [{ product_id: rice, movement_kind: "use", quantity: 1, position: after(wheatBase.observation_id) }] }), { code: "inventory_conflict" });
      await refusedWithout(owner, async () => inventory.recordMovements(owner, { operation_key: key(), expected_revisions: (await detail(owner, rice)).refs.map(ref => ({ ...ref, revision: ref.revision + 1 })), movements: [{ product_id: rice, movement_kind: "use", quantity: 1, position: unresolved }] }), { code: "revision_conflict" });
      // A batch with one invalid movement writes nothing for the valid one.
      await refusedWithout(owner, async () => inventory.recordMovements(owner, { operation_key: key(), expected_revisions: [...(await detail(owner, rice)).refs, ...(await detail(owner, wheat)).refs], movements: [{ product_id: rice, movement_kind: "use", quantity: 1, position: unresolved }, { product_id: wheat, movement_kind: "use", quantity: 1, position: after(key()) }] }), { code: "not_found" });
      for (let index = 0; index < 7; index++) await record(owner, rice, [{ movement_kind: "receive", quantity: 1, position: unresolved, occurred_on: index % 2 ? null : "2026-10-01", domains: index % 3 ? [] : ["food"] }]);
      await cancelMovement(owner, (await inventory.listMovements(owner, { product_id: rice })).items[0].id);
      const pages = async (filters: Record<string, unknown>) => {
        const ids: string[] = []; let cursor: string | null = null, guard = 0, total = -1;
        do {
          const page: Awaited<ReturnType<Lp2InventoryService["listMovements"]>> = await inventory.listMovements(owner, { product_id: rice, limit: 2, ...filters, ...(cursor ? { cursor } : {}) });
          total = page.total_count; ids.push(...page.items.map(item => item.id)); cursor = page.next_cursor;
        } while (cursor && ++guard < 20);
        expect(ids).toHaveLength(total); return ids;
      };
      expect(await pages({})).toHaveLength(7);
      expect(await pages({ status: "cancelled" })).toHaveLength(1);
      expect(await pages({ status: "active" })).toHaveLength(6);
      expect(await pages({ undated: true })).toHaveLength(3);
      expect(await pages({ classified: "unclassified" })).toHaveLength(4);
      const first = await inventory.listMovements(owner, { product_id: rice, limit: 2 });
      await expect(inventory.listMovements(owner, { product_id: rice, limit: 2, status: "active", cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(inventory.listMovements(key(), { product_id: rice })).rejects.toMatchObject({ code: "not_found" });
    });
  });
}

suite("LP2 embedded inventory", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL inventory", () => new PgLp2Store(new Pool({ connectionString: url, max: 5, options: "-c timezone=Asia/Tokyo" })));
