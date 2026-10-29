import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { operationResult } from "../../src/lp2/kernel";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2, restoreLp2, type Lp2Export } from "../../src/lp2/recovery";
import { physicalSchemaVersion, schemaSql } from "../../src/lp2/schema";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";

const key = () => randomUUID();
type Position = { kind: "before_first" } | { kind: "after_observation"; observation_id: string } | { kind: "unresolved" };

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, inventory: Lp2InventoryService, products: Lp2ProductService, purchases: Lp2Service;
    beforeAll(async () => { store = factory(); await store.initialize(); inventory = new Lp2InventoryService(store); products = new Lp2ProductService(store); purchases = new Lp2Service(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const tables = async (owner: string) => (await exportLp2(store, owner)).tables;
    const product = async (owner: string, productName: string, extra: Record<string, unknown> = {}) => (await products.createProduct(owner, { operation_key: key(), name: productName, unit: "個", product_kind: "material", ...extra })).product_id;
    const refs = async (owner: string, productId: string, anchors: string[] = []) => [...(await inventory.getInventory(owner, productId)).refs, ...await Promise.all(anchors.map(async id => (await inventory.getObservation(owner, id)).observation.ref))];
    const move = async (owner: string, productId: string, kind: "receive" | "use" | "discard" | "return", quantity: number | null, position: Position, extra: Record<string, unknown> = {}) =>
      (await inventory.recordMovements(owner, { operation_key: key(), expected_revisions: [...await refs(owner, productId, position.kind === "after_observation" ? [position.observation_id] : []), ...((extra.expected as never[]) ?? [])], movements: [{ product_id: productId, movement_kind: kind, quantity, position, ...(extra.movement as object ?? {}) }] })).movement_ids[0];
    const observe = async (owner: string, productId: string, value: unknown, observedOn: string | null = null) => {
      const impact = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: productId, value });
      return inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: productId, covers_all_recorded_actuals: true, value, observed_on: observedOn, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    };
    const decided = async (owner: string, proposal: Record<string, unknown>) => { const impact = await inventory.previewImpact(owner, proposal); return { expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement }; };
    /** Raises a state record by one, or to an exact higher revision, as a direct SQL writer would. */
    const bump = (tx: SqlConnection, owner: string, stateId: string, revision?: number) => revision === undefined
      ? tx.query("UPDATE lp2.records SET revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, stateId])
      : tx.query("UPDATE lp2.records SET revision=$3 WHERE owner_id=$1 AND id=$2", [owner, stateId, revision]);
    /** A direct root unresolved use, or an unknown observation when a sequence is given, introduced at the given revision. */
    const directFact = async (tx: SqlConnection, owner: string, productId: string, introduction: number, sequence?: number) => {
      const id = key();
      await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [owner, id, sequence === undefined ? "stock_movement" : "stock_observation"]);
      if (sequence === undefined) await tx.query("INSERT INTO lp2.stock_movements(owner_id,id,product_id,movement_kind,quantity,position_kind,introduction_revision,coverage_revision) VALUES($1,$2,$3,'use',1,'unresolved',$4,$4)", [owner, id, productId, introduction]);
      else await tx.query("INSERT INTO lp2.stock_observations(owner_id,id,product_id,sequence,introduction_revision,covered_through_revision,value_kind) VALUES($1,$2,$3,$4,$5,$6,'unknown')", [owner, id, productId, sequence, introduction, introduction - 1]);
      return id;
    };
    /** A direct unresolved use superseding a predecessor, introduced at the given revision with the given cohort. */
    const directReplacement = async (tx: SqlConnection, owner: string, productId: string, predecessor: string, introduction: number, coverage: number) => {
      const id = key();
      await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'stock_movement')", [owner, id]);
      await tx.query("INSERT INTO lp2.stock_movements(owner_id,id,product_id,movement_kind,quantity,position_kind,introduction_revision,coverage_revision,supersedes_id) VALUES($1,$2,$3,'use',1,'unresolved',$4,$5,$6)", [owner, id, productId, introduction, coverage, predecessor]);
      return id;
    };
    const cancelDirect = (tx: SqlConnection, owner: string, id: string) => tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, id]);
    const refused = async (owner: string, label: string, reason: RegExp, work: (tx: SqlConnection) => Promise<unknown>) => {
      const before = await tables(owner);
      await expect(store.transact(owner, async tx => { await work(tx); }), label).rejects.toThrow(reason);
      expect(await tables(owner), label).toEqual(before);
    };
    const refusedContext = (owner: string, label: string, work: (tx: SqlConnection) => Promise<unknown>) => refused(owner, label, /LP2 inventory invariant: write context/, work);

    /** Every inventory shape: lineage, cancelled and corrected observations, cancelled anchors, receipts of both statuses, ended return proof, catalog-only state. */
    async function fixture(owner: string) {
      const rice = await product(owner, "米", { domains: ["food"] }), catalog = await product(owner, "外食", { tracking: "catalog_only" });
      const purchase = await purchases.createPurchase(owner, { operation_key: key(), title: "購入", purchased_on: null, lines: [{ product_id: rice, name: "米", unit: "個", product_kind: "material", quantity: 2.5, amount: 300, domains: ["food"] }, { name: "卵", unit: "個", product_kind: "material", quantity: null, amount: 200, domains: [] }] });
      const proofLine = (await purchases.getPurchase(owner, purchase.purchase_id)).lines.find(line => line.product_id === rice)!.id;
      const returned = await move(owner, rice, "return", 0.5, { kind: "unresolved" }, { movement: { return_proof: { purchase_line_id: proofLine } }, expected: [{ type: "purchase_line", id: proofLine, revision: 1 }] });
      // Cancelled while the Product was never observed: the return proof line ends with its Purchase; the return stays.
      await purchases.cancelPurchase(owner, { operation_key: key(), purchase_id: purchase.purchase_id, expected_revisions: (await purchases.getPurchase(owner, purchase.purchase_id)).refs });
      const o1 = await observe(owner, rice, { kind: "exact", quantity: 10.25 }, "2026-10-10");
      const covered = await move(owner, rice, "use", 3, { kind: "unresolved" }, { movement: { domains: ["household"], occurred_on: "2026-10-11" } });
      const o2 = await observe(owner, rice, { kind: "level", level: "low" });
      const corrected = await inventory.correctObservation(owner, { operation_key: key(), observation_id: o2.observation_id, value: { kind: "exact", quantity: 5 }, observed_on: "2026-10-12", domains: ["food", "household"], ...await decided(owner, { action: "observation.correct", observation_id: o2.observation_id, value: { kind: "exact", quantity: 5 } }) });
      const replaced = await inventory.replaceMovement(owner, { operation_key: key(), movement_id: covered, replacement: { movement_kind: "use", quantity: 2.75, position: { kind: "unresolved" } }, ...await decided(owner, { action: "movement.replace", movement_id: covered, replacement: { movement_kind: "use", quantity: 2.75, position: { kind: "unresolved" }, return_proof_line_id: null } }) });
      const post = await move(owner, rice, "use", 1, { kind: "after_observation", observation_id: o2.observation_id });
      await inventory.cancelObservation(owner, { operation_key: key(), observation_id: o2.observation_id, ...await decided(owner, { action: "observation.cancel", observation_id: o2.observation_id }) });
      const o3 = await observe(owner, rice, { kind: "unknown" });
      const again = await purchases.createPurchase(owner, { operation_key: key(), title: "再購入", purchased_on: "2026-10-16", lines: [{ product_id: rice, name: "米", unit: "個", product_kind: "material", quantity: 1, amount: 100, domains: [], stock_position: { kind: "after_observation", observation_id: o3.observation_id } }],
        inventory_states: [(await inventory.getInventory(owner, rice)).state.ref] });
      return { rice, catalog, purchase, again, proofLine, o1, o2, o3, corrected, covered, replaced, post, returned };
    }

    it("round-trips every inventory fact, link, classification and stored result onto a fresh owner, and replay never undoes a later cancellation", async () => {
      const owner = key(), facts = await fixture(owner);
      const bundle = await exportLp2(store, owner);
      expect(bundle.schema_version).toBe(26);
      expect(bundle.tables.inventory_states).toHaveLength(3);
      expect(bundle.tables.stock_observations.map(row => [row.sequence, row.value_kind])).toEqual(expect.arrayContaining([[1, "exact"], [2, "exact"], [3, "unknown"]]));
      expect(bundle.tables.stock_movements.find(row => row.id === facts.replaced.movement_id)).toMatchObject({ supersedes_id: facts.covered, quantity: 2.75 });
      const target = key();
      await restoreLp2(store, target, bundle, owner);
      const restored = await exportLp2(store, target);
      const strip = (value: Lp2Export["tables"]) => JSON.parse(JSON.stringify(value).split(owner).join("OWNER").split(target).join("OWNER"));
      expect(strip(restored.tables)).toEqual(strip(bundle.tables));
      for (const id of [facts.rice, facts.catalog]) expect(await inventory.getInventory(target, id)).toEqual(await inventory.getInventory(owner, id));
      expect(await inventory.listMovements(target, { product_id: facts.rice, limit: 100 })).toEqual(await inventory.listMovements(owner, { product_id: facts.rice, limit: 100 }));
      expect(await inventory.listObservations(target, { product_id: facts.rice, limit: 100 })).toEqual(await inventory.listObservations(owner, { product_id: facts.rice, limit: 100 }));
      const history = await inventory.listMovements(target, { product_id: facts.rice, limit: 100 });
      expect(history.items.find(item => item.id === facts.returned)).toMatchObject({ status: "active", return_proof: { purchase_line_id: facts.proofLine, status: "cancelled" } });
      expect(history.items.find(item => item.id === facts.post)).toMatchObject({ position: { observation_id: facts.o2.observation_id, observation_status: "cancelled" } });
      // The stored result of the cancelled observation's original operation replays unchanged and leaves it cancelled.
      const recordKey = bundle.tables.operations.find(row => (row.result as { observation_id?: string; impact?: { action: string } }).observation_id === facts.o2.observation_id && (row.result as { impact: { action: string } }).impact.action === "observation.record_current")!.operation_key;
      expect(await operationResult(store, target, recordKey)).toEqual(facts.o2);
      expect((await inventory.getObservation(target, facts.o2.observation_id)).observation.status).toBe("cancelled");
      expect((await inventory.getInventory(target, facts.rice)).projection).toEqual((await inventory.getInventory(owner, facts.rice)).projection);
      // Restored cancellations stay terminal, and a restored live movement is still corrected by one atomic cancel-and-replace.
      await refused(target, "restored predecessor reactivated", /cancelled history is terminal/, tx => tx.query("UPDATE lp2.records SET status='active' WHERE owner_id=$1 AND id=$2", [target, facts.covered]));
      await refused(target, "restored observation reactivated", /cancelled history is terminal/, tx => tx.query("UPDATE lp2.records SET status='active' WHERE owner_id=$1 AND id=$2", [target, facts.o2.observation_id]));
      const replacement = { movement_kind: "use", quantity: 0.5, position: { kind: "unresolved" } };
      const renewed = await inventory.replaceMovement(target, { operation_key: key(), movement_id: facts.post, replacement, ...await decided(target, { action: "movement.replace", movement_id: facts.post, replacement: { ...replacement, return_proof_line_id: null } }) });
      const after = await tables(target);
      expect(after.stock_movements.find(row => row.id === renewed.movement_id)).toMatchObject({ supersedes_id: facts.post, coverage_revision: bundle.tables.stock_movements.find(row => row.id === facts.post)!.coverage_revision });
      expect(after.records.find(row => row.id === facts.post)!.status).toBe("cancelled");
    }, 120000);

    it("refuses forged frontiers, sequences, anchors, lineage, receipts, tracking and states atomically", async () => {
      const owner = key(), facts = await fixture(owner), pristine = await exportLp2(store, owner);
      const observation = (b: Lp2Export, id: string) => b.tables.stock_observations.find(row => row.id === id)!;
      const movement = (b: Lp2Export, id: string) => b.tables.stock_movements.find(row => row.id === id)!;
      const stateRecord = (b: Lp2Export) => b.tables.records.find(row => row.id === b.tables.inventory_states.find(state => state.product_id === facts.rice)!.id)!;
      const variants: [string, (b: Lp2Export) => void, string][] = [
        ["lower frontier", b => { observation(b, facts.o2.observation_id).covered_through_revision -= 1; }, "invalid_recovery_bundle"],
        ["future observation", b => { const row = observation(b, facts.o3.observation_id); row.introduction_revision += 100; row.covered_through_revision += 100; }, "invalid_recovery_facts"],
        ["sequence gap", b => { observation(b, facts.o3.observation_id).sequence = 5; }, "invalid_recovery_facts"],
        ["reordered sequence", b => { observation(b, facts.o1.observation_id).sequence = 2; observation(b, facts.o2.observation_id).sequence = 1; }, "invalid_recovery_facts"],
        ["anchor after cohort", b => { const row = movement(b, facts.post); row.anchor_observation_id = facts.o3.observation_id; }, "invalid_recovery_facts"],
        ["foreign Product anchor", b => { b.tables.stock_movements.find(row => row.product_id !== facts.rice)!.position_kind = "after_observation"; b.tables.stock_movements.find(row => row.product_id !== facts.rice)!.anchor_observation_id = facts.o1.observation_id; }, "invalid_recovery_facts"],
        ["future movement", b => { const row = movement(b, facts.post); row.introduction_revision = 999; row.coverage_revision = 999; }, "invalid_recovery_facts"],
        ["replacement cohort", b => { movement(b, facts.replaced.movement_id).coverage_revision -= 1; }, "invalid_recovery_facts"],
        ["active predecessor", b => { b.tables.records.find(row => row.id === facts.covered)!.status = "active"; }, "invalid_recovery_facts"],
        ["root cohort", b => { movement(b, facts.post).coverage_revision -= 1; }, "invalid_recovery_bundle"],
        ["receipt status", b => { b.tables.records.find(row => row.id === b.tables.stock_movements.find(m => m.purchase_line_id === facts.proofLine)!.id)!.status = "active"; }, "invalid_recovery_facts"],
        ["missing receipt", b => { const receipt = b.tables.stock_movements.find(m => m.purchase_line_id !== null)!; b.tables.stock_movements = b.tables.stock_movements.filter(m => m.id !== receipt.id); b.tables.records = b.tables.records.filter(r => r.id !== receipt.id); }, "invalid_recovery_facts"],
        ["receipt quantity", b => { b.tables.stock_movements.find(m => m.purchase_line_id !== null && m.quantity !== null)!.quantity = 9; }, "invalid_recovery_facts"],
        ["catalog-only history", b => { b.tables.inventory_states.find(state => state.product_id === facts.rice)!.tracking = "catalog_only"; }, "invalid_recovery_facts"],
        ["stale state revision", b => { stateRecord(b).revision = 1; }, "invalid_recovery_facts"],
        ["cancelled state", b => { stateRecord(b).status = "cancelled"; }, "invalid_recovery_facts"],
        ["missing state", b => { const state = b.tables.inventory_states.find(row => row.product_id === facts.catalog)!; b.tables.inventory_states = b.tables.inventory_states.filter(row => row.id !== state.id); b.tables.records = b.tables.records.filter(row => row.id !== state.id); }, "invalid_recovery_facts"],
        ["durable state", b => { b.tables.products.find(row => row.id === facts.catalog)!.product_kind = "durable"; }, "invalid_recovery_facts"],
        ["signed magnitude", b => { movement(b, facts.post).quantity = -1; }, "invalid_recovery_bundle"],
        ["unknown field", b => { (movement(b, facts.post) as Record<string, unknown>).balance = 4; }, "invalid_recovery_bundle"],
        ["shared command", b => { const row = movement(b, facts.post), o3 = observation(b, facts.o3.observation_id); row.introduction_revision = o3.introduction_revision; row.coverage_revision = o3.introduction_revision; }, "invalid_recovery_facts"],
        ["return proof Product", b => { movement(b, facts.returned).return_proof_line_id = b.tables.purchase_lines.find(line => line.product_id !== facts.rice)!.id; }, "invalid_recovery_facts"],
        ["proof on a use", b => { movement(b, facts.post).return_proof_line_id = facts.proofLine; }, "invalid_recovery_bundle"],
      ];
      for (const [label, mutate, code] of variants) {
        const copy = structuredClone(pristine), target = key(); mutate(copy);
        await expect(restoreLp2(store, target, copy, owner), label).rejects.toMatchObject({ code, status: 422 });
        expect((await exportLp2(store, target)).tables.records, label).toEqual([]);
      }
    }, 120000);

    it("enforces the same rules for direct SQL writers, without a lifetime nonnegative rule", async () => {
      const owner = key(), rice = await product(owner, "米"), base = await observe(owner, rice, { kind: "exact", quantity: 1 });
      const used = await move(owner, rice, "use", 5, { kind: "after_observation", observation_id: base.observation_id });
      expect((await inventory.getInventory(owner, rice)).projection.current).toMatchObject({ status: "inconsistent", computed_quantity: "-4" });
      const state = (await inventory.getInventory(owner, rice)).state;
      const forged = async (label: string, work: (tx: SqlConnection) => Promise<unknown>, reason?: RegExp) => {
        const before = await tables(owner);
        await expect(store.transact(owner, async tx => { await work(tx); }), label).rejects.toThrow(reason);
        expect(await tables(owner), label).toEqual(before);
      };
      /** Raises the state by one first, unless the caller already raised it in this transaction. */
      const insertMovement = async (tx: SqlConnection, columns: Record<string, unknown>, raised = false) => {
        const id = key(); await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'stock_movement')", [owner, id]);
        const row = { product_id: rice, movement_kind: "use", quantity: 1, position_kind: "unresolved", introduction_revision: state.revision + 1, coverage_revision: state.revision + 1, ...columns };
        if (!raised) await tx.query("UPDATE lp2.records SET revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, state.id]);
        await tx.query(`INSERT INTO lp2.stock_movements(owner_id,id,${Object.keys(row).join(",")}) VALUES($1,$2,${Object.keys(row).map((_, i) => `$${i + 3}`).join(",")})`, [owner, id, ...Object.values(row)]);
        return id;
      };
      // A correctly bumped direct movement is accepted even though the recorded balance is negative.
      await store.transact(owner, tx => insertMovement(tx, {}));
      const current = (await inventory.getInventory(owner, rice)).state;
      Object.assign(state, current);
      await forged("zero magnitude", tx => insertMovement(tx, { quantity: 0 }));
      await forged("signed magnitude", tx => insertMovement(tx, { quantity: -1 }));
      await forged("seven decimals", tx => insertMovement(tx, { quantity: 0.0000001 }));
      await forged("future introduction", tx => insertMovement(tx, { introduction_revision: state.revision + 5, coverage_revision: state.revision + 5 }), /write context/);
      // In a valid write context: a later observation at one bump, then at the next bump the use cancelled and replaced,
      // keeping the use's cohort but anchored on that later observation.
      await forged("anchor at cohort", async tx => {
        const later = key(); await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'stock_observation')", [owner, later]);
        await bump(tx, owner, state.id);
        await tx.query("INSERT INTO lp2.stock_observations(owner_id,id,product_id,sequence,introduction_revision,covered_through_revision,value_kind) VALUES($1,$2,$3,2,$4,$5,'unknown')", [owner, later, rice, state.revision + 1, state.revision]);
        await bump(tx, owner, state.id);
        await cancelDirect(tx, owner, used);
        const cohort = (await tx.query<{ coverage_revision: number }>("SELECT coverage_revision FROM lp2.stock_movements WHERE owner_id=$1 AND id=$2", [owner, used])).rows[0].coverage_revision;
        await insertMovement(tx, { position_kind: "after_observation", anchor_observation_id: later, supersedes_id: used, introduction_revision: state.revision + 2, coverage_revision: cohort }, true);
      }, /invariant: anchor/);
      await forged("anchor without position", tx => insertMovement(tx, { anchor_observation_id: base.observation_id }));
      // A genuinely cancelled predecessor at this revision reaches the cohort rule; an active one has no cancellation mark.
      await forged("replacement with root cohort", async tx => { await bump(tx, owner, state.id); await cancelDirect(tx, owner, used); await insertMovement(tx, { supersedes_id: used }, true); },
        /relation "stock_movements" violates check constraint/);
      await forged("replacement of an active instance", tx => insertMovement(tx, { supersedes_id: used, coverage_revision: state.revision }), /write context requires the predecessor cancelled by this transaction/);
      await forged("proof on a use", async tx => insertMovement(tx, { return_proof_line_id: key() }));
      await forged("deleted movement status", tx => tx.query("UPDATE lp2.records SET status='deleted' WHERE owner_id=$1 AND id=$2", [owner, used]));
      await forged("edited movement", tx => tx.query("UPDATE lp2.stock_movements SET quantity=2 WHERE owner_id=$1 AND id=$2", [owner, used]));
      await forged("deleted movement", tx => tx.query("DELETE FROM lp2.stock_movements WHERE owner_id=$1 AND id=$2", [owner, used]));
      await forged("moved observation", tx => tx.query("UPDATE lp2.stock_observations SET sequence=2 WHERE owner_id=$1 AND id=$2", [owner, base.observation_id]));
      await forged("refreshed frontier", tx => tx.query("UPDATE lp2.stock_observations SET covered_through_revision=covered_through_revision+1,introduction_revision=introduction_revision+1 WHERE owner_id=$1 AND id=$2", [owner, base.observation_id]));
      await forged("lower frontier", async tx => {
        const id = key(); await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'stock_observation')", [owner, id]);
        await tx.query("UPDATE lp2.records SET revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, state.id]);
        await tx.query("INSERT INTO lp2.stock_observations(owner_id,id,product_id,sequence,introduction_revision,covered_through_revision,value_kind) VALUES($1,$2,$3,2,$4,$5,'unknown')", [owner, id, rice, state.revision + 1, state.revision - 1]);
      });
      await forged("observation with a movement of the same command", async tx => {
        const id = key(); await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'stock_observation')", [owner, id]);
        await insertMovement(tx, {});
        await tx.query("INSERT INTO lp2.stock_observations(owner_id,id,product_id,sequence,introduction_revision,covered_through_revision,value_kind) VALUES($1,$2,$3,2,$4,$5,'unknown')", [owner, id, rice, state.revision + 1, state.revision]);
      });
      await forged("level with quantity", tx => tx.query("UPDATE lp2.stock_observations SET value_kind='level',level='low' WHERE owner_id=$1 AND id=$2", [owner, base.observation_id]));
      await forged("tracking disabled", tx => tx.query("UPDATE lp2.inventory_states SET tracking='catalog_only' WHERE owner_id=$1 AND id=$2", [owner, state.id]));
      await forged("second state", async tx => { const id = key(); await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'inventory_state')", [owner, id]); await tx.query("INSERT INTO lp2.inventory_states(owner_id,id,product_id,tracking) VALUES($1,$2,$3,'tracked')", [owner, id, rice]); });
      await forged("lowered state revision", tx => tx.query("UPDATE lp2.records SET revision=1 WHERE owner_id=$1 AND id=$2", [owner, state.id]));
      await forged("consumable without state", async tx => { const id = key(); await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'product')", [owner, id]); await tx.query("INSERT INTO lp2.products(owner_id,id,name,unit,product_kind) VALUES($1,$2,'無','個','material')", [owner, id]); });
      await forged("durable with state", tx => tx.query("UPDATE lp2.products SET product_kind='durable' WHERE owner_id=$1 AND id=$2", [owner, rice]));
      const created = await purchases.createPurchase(owner, { operation_key: key(), title: "購入", purchased_on: null, lines: [{ name: "卵", unit: "個", product_kind: "material", quantity: 2, amount: 100, domains: [] }, { name: "袋", unit: "枚", product_kind: "material", quantity: 1, amount: 10, domains: [], stock_effect: "none" }] });
      const lines = (await purchases.getPurchase(owner, created.purchase_id)).lines, egg = lines.find(line => line.name === "卵")!, bag = lines.find(line => line.name === "袋")!;
      await forged("receipt of a none line", tx => tx.query("UPDATE lp2.purchase_lines SET stock_effect='none' WHERE owner_id=$1 AND id=$2", [owner, egg.id]));
      await forged("receive line without receipt", tx => tx.query("UPDATE lp2.purchase_lines SET stock_effect='receive' WHERE owner_id=$1 AND id=$2", [owner, bag.id]));
      await forged("receipt ended alone", tx => tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, created.refs.find(ref => ref.type === "stock_movement")!.id]));
    }, 120000);

    it("admits a direct fact only at the state revision created or raised by its own transaction, per owner and state", async () => {
      const owner = key(), rice = await product(owner, "米"), salt = await product(owner, "塩");
      const stateOf = async (productId: string) => (await inventory.getInventory(owner, productId)).state;
      await observe(owner, rice, { kind: "exact", quantity: 4 });
      const riceState = (await stateOf(rice)).id;
      // Revisions 3 and 4 introduce nothing; the movement takes 5 and sequence 1 stays at 2.
      await store.transact(owner, tx => bump(tx, owner, riceState, 4));
      await move(owner, rice, "use", 1, { kind: "unresolved" });
      expect((await stateOf(rice)).revision).toBe(5);
      // Statically coherent history in the unused gap (sequence 2, introduction 4, frontier 3) is not a live write.
      await refusedContext(owner, "lower observation without a bump", tx => directFact(tx, owner, rice, 4, 2));
      await refusedContext(owner, "lower observation after a bump", async tx => { await bump(tx, owner, riceState); await directFact(tx, owner, rice, 4, 2); });
      await refusedContext(owner, "new movement at the unchanged current revision", tx => directFact(tx, owner, rice, 5));
      // Another state raised to the same number, of this owner or of another owner with the same identities, is not this state's context.
      const saltState = (await stateOf(salt)).id;
      await refusedContext(owner, "another state's bump", async tx => { await bump(tx, owner, saltState, 5); await directFact(tx, owner, rice, 5); });
      const foreign = key();
      await store.transact(foreign, async tx => {
        for (const [id, type] of [[rice, "product"], [riceState, "inventory_state"]]) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [foreign, id, type]);
        await tx.query("INSERT INTO lp2.products(owner_id,id,name,unit,product_kind) VALUES($1,$2,'米','個','material')", [foreign, rice]);
        await tx.query("INSERT INTO lp2.inventory_states(owner_id,id,product_id,tracking) VALUES($1,$2,$3,'tracked')", [foreign, riceState, rice]);
      });
      await refusedContext(owner, "the same state identity raised for another owner", async tx => { await bump(tx, foreign, riceState, 5); await directFact(tx, owner, rice, 5); });
      // Sequence 2 at revision 6 covers through 5: a root use in the covered gap is refused with or without a bump.
      await observe(owner, rice, { kind: "unknown" });
      await refusedContext(owner, "lower covered root movement without a bump", tx => directFact(tx, owner, rice, 3));
      await refusedContext(owner, "lower covered root movement after a bump", async tx => { await bump(tx, owner, riceState); await directFact(tx, owner, rice, 3); });

      // One raised revision carries several facts; a later raise in the same transaction carries its own.
      await store.transact(owner, async tx => { await bump(tx, owner, riceState); await directFact(tx, owner, rice, 7); await directFact(tx, owner, rice, 7); });
      await store.transact(owner, async tx => { await bump(tx, owner, riceState); await directFact(tx, owner, rice, 8, 3); await bump(tx, owner, riceState); await directFact(tx, owner, rice, 9); });
      expect((await stateOf(rice)).revision).toBe(9);
      const facts = await tables(owner);
      expect(facts.stock_movements.filter(row => row.product_id === rice).map(row => row.introduction_revision).sort((a, b) => a - b)).toEqual([5, 7, 7, 9]);
      expect(facts.stock_observations.filter(row => row.product_id === rice).map(row => [row.sequence, row.introduction_revision, row.covered_through_revision])).toEqual(expect.arrayContaining([[1, 2, 1], [2, 6, 5], [3, 8, 7]]));

      // A state created in the transaction is its own initial context at revision 1, and only there.
      const fresh = key(), freshState = key();
      await store.transact(owner, async tx => {
        for (const [id, type] of [[fresh, "product"], [freshState, "inventory_state"]]) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [owner, id, type]);
        await tx.query("INSERT INTO lp2.products(owner_id,id,name,unit,product_kind) VALUES($1,$2,'酢','本','material')", [owner, fresh]);
        await tx.query("INSERT INTO lp2.inventory_states(owner_id,id,product_id,tracking) VALUES($1,$2,$3,'tracked')", [owner, freshState, fresh]);
        await directFact(tx, owner, fresh, 1);
      });
      expect((await tables(owner)).stock_movements.filter(row => row.product_id === fresh).map(row => row.introduction_revision)).toEqual([1]);
      await refusedContext(owner, "initial revision reused later", tx => directFact(tx, owner, fresh, 1));
    }, 120000);

    it("replaces only a predecessor this transaction cancelled at the replacement's state revision, per owner and record, and keeps cancelled movements and observations terminal", async () => {
      const owner = key(), rice = await product(owner, "米");
      const state = async () => (await inventory.getInventory(owner, rice)).state;
      const cohortOf = async (id: string) => (await tables(owner)).stock_movements.find(row => row.id === id)!.coverage_revision;
      const stateId = (await state()).id;
      // A use cancelled by its own Command, then a measurement whose frontier covers the use's cohort.
      const early = await move(owner, rice, "use", 1, { kind: "unresolved" }), earlyCohort = await cohortOf(early);
      await inventory.cancelMovement(owner, { operation_key: key(), movement_id: early, ...await decided(owner, { action: "movement.cancel", movement_id: early }) });
      const measured = await observe(owner, rice, { kind: "exact", quantity: 4 });
      expect((await tables(owner)).stock_observations.find(row => row.id === measured.observation_id)!.covered_through_revision).toBeGreaterThan(earlyCohort);
      // A fresh bump cannot resurrect the earlier-cancelled event into the measured cohort, nor can a no-op re-cancellation.
      let revision = (await state()).revision + 1;
      await refusedContext(owner, "predecessor cancelled by an earlier Command", async tx => { await bump(tx, owner, stateId); await directReplacement(tx, owner, rice, early, revision, earlyCohort); });
      await refusedContext(owner, "cancelled-to-cancelled status write", async tx => { await bump(tx, owner, stateId); await cancelDirect(tx, owner, early); await directReplacement(tx, owner, rice, early, revision, earlyCohort); });

      // A direct cancellation marks only its own transaction: not the next one, nor a rolled-back savepoint.
      await store.transact(owner, async tx => { await bump(tx, owner, stateId); await directFact(tx, owner, rice, revision); });
      const late = (await tables(owner)).stock_movements.find(row => row.product_id === rice && row.introduction_revision === revision)!.id;
      await store.transact(owner, async tx => { await bump(tx, owner, stateId); await cancelDirect(tx, owner, late); });
      revision = (await state()).revision + 1;
      await refusedContext(owner, "predecessor cancelled by an earlier direct transaction", async tx => { await bump(tx, owner, stateId); await directReplacement(tx, owner, rice, late, revision, revision - 2); });
      const live = await move(owner, rice, "use", 2, { kind: "unresolved" }), liveCohort = await cohortOf(live);
      revision = (await state()).revision + 1;
      await refusedContext(owner, "cancellation rolled back to a savepoint", async tx => {
        await bump(tx, owner, stateId); await tx.query("SAVEPOINT cancellation"); await cancelDirect(tx, owner, live); await tx.query("ROLLBACK TO SAVEPOINT cancellation");
        await directReplacement(tx, owner, rice, live, revision, liveCohort);
      });
      // Another movement's cancellation, or the same identity cancelled for another owner, is not this predecessor's mark.
      await refusedContext(owner, "another movement's cancellation", async tx => { await bump(tx, owner, stateId); await cancelDirect(tx, owner, live); await directReplacement(tx, owner, rice, late, revision, revision - 3); });
      const foreign = key();
      await store.transact(foreign, async tx => {
        for (const [id, type] of [[rice, "product"], [stateId, "inventory_state"], [late, "stock_movement"]]) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [foreign, id, type]);
        await tx.query("INSERT INTO lp2.products(owner_id,id,name,unit,product_kind) VALUES($1,$2,'米','個','material')", [foreign, rice]);
        await tx.query("INSERT INTO lp2.inventory_states(owner_id,id,product_id,tracking) VALUES($1,$2,$3,'tracked')", [foreign, stateId, rice]);
        await tx.query("INSERT INTO lp2.stock_movements(owner_id,id,product_id,movement_kind,quantity,position_kind,introduction_revision,coverage_revision) VALUES($1,$2,$3,'use',1,'unresolved',1,1)", [foreign, late, rice]);
      });
      await refusedContext(owner, "the same identity cancelled for another owner", async tx => { await bump(tx, owner, stateId); await bump(tx, foreign, stateId); await cancelDirect(tx, foreign, late); await directReplacement(tx, owner, rice, late, revision, revision - 3); });

      // The mark is the state revision this transaction raised before the cancellation: a cancellation without a fresh
      // revision leaves none, and one made at an earlier revision of the same transaction cannot reach a later bump.
      const unmarked = /LP2 inventory invariant: write context requires the predecessor cancelled by this transaction/;
      const stale = /LP2 inventory invariant: write context requires the predecessor cancelled at this state revision/;
      await refused(owner, "cancelled before any bump, then an observation and a later bump", unmarked, async tx => {
        await cancelDirect(tx, owner, live); await bump(tx, owner, stateId); await directFact(tx, owner, rice, revision, 2); await bump(tx, owner, stateId);
        await directReplacement(tx, owner, rice, live, revision + 1, liveCohort);
      });
      await refused(owner, "cancelled at an earlier bump of this transaction", stale, async tx => {
        await bump(tx, owner, stateId); await cancelDirect(tx, owner, live); await bump(tx, owner, stateId); await directReplacement(tx, owner, rice, live, revision + 1, liveCohort);
      });
      await refused(owner, "cancelled at an earlier bump, then an observation at that bump", stale, async tx => {
        await bump(tx, owner, stateId); await cancelDirect(tx, owner, live); await directFact(tx, owner, rice, revision, 2); await bump(tx, owner, stateId);
        await directReplacement(tx, owner, rice, live, revision + 1, liveCohort);
      });

      // The public order in one transaction (bump, cancel the live instance, insert) keeps the predecessor's cohort.
      const replaced = await store.transact(owner, async tx => { await bump(tx, owner, stateId); await cancelDirect(tx, owner, live); return directReplacement(tx, owner, rice, live, revision, liveCohort); });
      const after = await tables(owner);
      expect(after.stock_movements.find(row => row.id === replaced)).toMatchObject({ supersedes_id: live, introduction_revision: revision, coverage_revision: liveCohort });
      expect(after.records.find(row => row.id === live)!.status).toBe("cancelled");
      expect((await state()).revision).toBe(revision);
      // An observation at one bump, then the cancellation and replacement at the next, also keeps the cohort.
      const second = await move(owner, rice, "use", 3, { kind: "unresolved" }), secondCohort = await cohortOf(second);
      revision = (await state()).revision + 1;
      const observedThenReplaced = await store.transact(owner, async tx => {
        await bump(tx, owner, stateId); const observed = await directFact(tx, owner, rice, revision, 2); await bump(tx, owner, stateId); await cancelDirect(tx, owner, second);
        return { observed, replacement: await directReplacement(tx, owner, rice, second, revision + 1, secondCohort) };
      });
      const later = await tables(owner);
      expect(later.stock_observations.find(row => row.id === observedThenReplaced.observed)).toMatchObject({ sequence: 2, introduction_revision: revision, covered_through_revision: revision - 1 });
      expect(later.stock_movements.find(row => row.id === observedThenReplaced.replacement)).toMatchObject({ supersedes_id: second, introduction_revision: revision + 1, coverage_revision: secondCohort });
      expect(later.records.find(row => row.id === second)!.status).toBe("cancelled");
      expect((await state()).revision).toBe(revision + 1);

      // Cancelled movements and observations never become active again, with or without a state bump.
      await refused(owner, "reactivated movement", /cancelled history is terminal/, tx => tx.query("UPDATE lp2.records SET status='active' WHERE owner_id=$1 AND id=$2", [owner, early]));
      await refused(owner, "reactivated replaced movement after a bump", /cancelled history is terminal/, async tx => { await bump(tx, owner, stateId); await tx.query("UPDATE lp2.records SET status='active',revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, live]); });
      await inventory.cancelObservation(owner, { operation_key: key(), observation_id: measured.observation_id, ...await decided(owner, { action: "observation.cancel", observation_id: measured.observation_id }) });
      await refused(owner, "reactivated observation", /cancelled history is terminal/, tx => tx.query("UPDATE lp2.records SET status='active',revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, measured.observation_id]));
      expect((await inventory.getObservation(owner, measured.observation_id)).observation.status).toBe("cancelled");
    }, 120000);

    it("trusts validated history only inside its restoring transaction for the empty owner, and resets after commit, rollback and pooled reuse", async () => {
      const owner = key(), rice = await product(owner, "米");
      await observe(owner, rice, { kind: "exact", quantity: 2 });
      await move(owner, rice, "use", 1, { kind: "unresolved" });
      const bundle = await exportLp2(store, owner), target = key();
      const settings = async (scope: string) => {
        // More sequential transactions than pooled connections: none inherits a restore, write or cancellation context.
        for (let attempt = 0; attempt < 6; attempt++) {
          expect((await store.query<{ restore: string; context: string; cancelled: string }>(scope, "SELECT coalesce(current_setting('lp2.inventory_restore_owner',true),'') AS restore,coalesce(current_setting('lp2.inventory_write_context',true),'') AS context,coalesce(current_setting('lp2.inventory_cancelled_movements',true),'') AS cancelled")).rows[0]).toEqual({ restore: "", context: "", cancelled: "" });
        }
      };
      // Restored facts keep their past introductions (sequence 1 at 2 below the restored state revision 3).
      await restoreLp2(store, target, bundle, owner);
      await settings(target);
      const state = (await inventory.getInventory(target, rice)).state;
      expect(state.revision).toBe(3);
      await refusedContext(target, "a fact without a bump after the restore committed", tx => directFact(tx, target, rice, state.revision));
      await store.transact(target, async tx => { await bump(tx, target, state.id); await directFact(tx, target, rice, state.revision + 1); });
      await settings(target);
      expect((await inventory.getInventory(target, rice)).state.revision).toBe(state.revision + 1);

      // The context is only for an empty owner, ends with ROLLBACK, and never extends to another owner.
      await expect(store.transact(target, tx => tx.query("SELECT lp2.enable_inventory_restore($1)", [target]))).rejects.toThrow(/empty owner/);
      const empty = key();
      await expect(store.transact(empty, async tx => { await tx.query("SELECT lp2.enable_inventory_restore($1)", [empty]); throw new Error("rolled back"); })).rejects.toThrow("rolled back");
      await settings(empty);
      const current = (await inventory.getInventory(target, rice)).state.revision;
      await refusedContext(target, "another owner's restore context", async tx => { await tx.query("SELECT lp2.enable_inventory_restore($1)", [empty]); await directFact(tx, target, rice, current); });
      expect((await exportLp2(store, empty)).tables.records).toEqual([]);
    }, 120000);
  });
}
suite("LP2 embedded inventory recovery", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL inventory recovery", () => new PgLp2Store(new Pool({ connectionString: url, max: 5 })));

describe("LP2 physical 25 layout guard", () => {
  it.each([17, 20, 21, 23, 24])("refuses the physical %i layout without converting or deleting its data", async retained => {
    const db = new PGlite();
    try {
      await db.exec(`CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY,version integer); INSERT INTO lp2.schema_version VALUES(true,${retained}); CREATE TABLE lp2.stock_movements(owner_id text,id uuid,quantity numeric); INSERT INTO lp2.stock_movements VALUES('o','00000000-0000-4000-8000-000000000001',-1)`);
      expect(physicalSchemaVersion).toBe(31);
      await expect(db.exec(schemaSql)).rejects.toThrow(/version is incompatible/);
      expect((await db.query<{ version: number }>("SELECT version FROM lp2.schema_version")).rows[0].version).toBe(retained);
      expect((await db.query<{ quantity: string }>("SELECT quantity::text AS quantity FROM lp2.stock_movements")).rows).toEqual([{ quantity: "-1" }]);
      expect((await db.query("SELECT 1 FROM pg_tables WHERE schemaname='lp2' AND tablename IN ('inventory_states','stock_observations')")).rows).toHaveLength(0);
    } finally { await db.close(); }
  });
});
