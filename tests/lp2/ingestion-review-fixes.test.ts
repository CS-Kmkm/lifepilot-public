import { randomUUID as key } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ingestionCandidate, type IngestionCandidate, type IngestionPreview } from "../../src/contracts/lp2-ingestion";
import type { FoodContent } from "../../src/contracts/lp2-food";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2, restoreLp2, type Lp2Export } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";
import { DomainError } from "../../src/contracts/domain";
import { classify, commandOutcome } from "../../src/features/lp2/api";

/** Fresh-store regressions shared by embedded SQL and the explicitly configured PostgreSQL test database. */
function suite(name: string, factory: () => Lp2Store) {
describe(name, () => {
  let store: Lp2Store, ingestion: Lp2IngestionService, inventory: Lp2InventoryService, food: Lp2FoodService, products: Lp2ProductService;
  beforeAll(async () => { store = factory(); await store.initialize(); ingestion = new Lp2IngestionService(store); inventory = new Lp2InventoryService(store); food = new Lp2FoodService(store); products = new Lp2ProductService(store); }, 120000);
  afterAll(() => store?.close());
  const connection = async (owner: string) => (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "ローカル取得", method: "synthetic", authorized: true, auto_apply: false, external_send: false })).id;
  const purchase = (amount = 100): IngestionCandidate => ({ kind: "purchase", content: { title: "米", purchased_on: "2026-10-20", lines: [{ name: "米", unit: "個", product_kind: "material", quantity: 1, amount, domains: ["food"], stock_effect: "none" }] } });
  const receive = (owner: string, c: string, external: string, revision: string, candidate = purchase()) => ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id: c, external_id: external, source_revision: revision, raw_text: `${external}/${revision}`, observed_on: "2026-10-20", candidate });
  const payload = (id: string, p: IngestionPreview, versions = false) => ({ operation_key: key(), source_item_id: id, expected_revisions: p.refs, preview_digest: p.digest, acknowledge_versions: versions, acknowledge_similar: true });
  const apply = async (owner: string, id: string) => ingestion.apply(owner, payload(id, await ingestion.preview(owner, { source_item_id: id })));
  const observe = async (owner: string, product: string, quantity: number) => {
    const p = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: product, value: { kind: "exact", quantity } });
    return inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: product, covers_all_recorded_actuals: true, value: { kind: "exact", quantity }, expected_revisions: p.refs, impact_acknowledgement: p.acknowledgement });
  };
  const material = async (owner: string, name: string, kind: "material" | "prepared" = "material") => (await products.createProduct(owner, { operation_key: key(), name, unit: "個", product_kind: kind, domains: ["food"] })).product_id;
  const foodCandidate = (content: FoodContent): IngestionCandidate => ingestionCandidate.parse({ kind: "food", content });
  const canonical = (bundle: Lp2Export) => ({ records: bundle.tables.records.filter(r => !["source_item", "source_connection"].includes(r.record_type)), purchases: bundle.tables.purchases, lines: bundle.tables.purchase_lines, transactions: bundle.tables.transactions, allocations: bundle.tables.allocations, movements: bundle.tables.stock_movements });
  const failAt = (needle: string): Lp2Store => ({
    initialize: () => store.initialize(), close: async () => {}, read: (owner, work) => store.read(owner, work), query: (owner, sql, values) => store.query(owner, sql, values),
    transact: (owner, work) => store.transact(owner, tx => work({ query: async (sql, values) => { if (sql.includes(needle)) throw new Error("synthetic late failure"); return tx.query(sql, values); } })),
  });

  it("selects the last received pending candidate explicitly, atomically supersedes other pending versions and creates one expense", async () => {
    const owner = key(), c = await connection(owner), external = key();
    const first = await receive(owner, c, external, "z-provider-revision", purchase(100));
    const second = await receive(owner, c, external, "a-provider-revision", purchase(120));
    const p = await ingestion.preview(owner, { source_item_id: second.id });
    expect(p).toMatchObject({ conflict: false, linkable: false, version_selection_required: true, latest_version_id: second.id });
    expect((await ingestion.preview(owner, { source_item_id: first.id })).conflict).toBe(true);
    const before = await exportLp2(store, owner);
    const refusal = await ingestion.apply(owner, payload(second.id, p)).then(() => { throw new Error("Expected version-selection refusal"); }, error => {
      if (!(error instanceof DomainError)) throw error;
      return classify(error.status, { code: error.code, message: error.message });
    });
    expect(refusal).toMatchObject({ kind: "rejected", status: 409, code: "source_version_selection_required" });
    expect(commandOutcome(refusal)).toBe(refusal);
    expect((await exportLp2(store, owner)).tables).toEqual(before.tables);
    const command = payload(second.id, p, true), result = await ingestion.apply(owner, command);
    expect(await ingestion.apply(owner, command)).toEqual(result);
    expect((await ingestion.get(owner, first.id)).state).toBe("rejected");
    const bundle = await exportLp2(store, owner);
    expect(bundle.tables.transactions.map(t => t.amount)).toEqual([120]);
    expect(bundle.tables.ingestion_interpretations).toHaveLength(2);
    await ingestion.retry(owner, { operation_key: key(), source_item_id: first.id, expected_revisions: [(await ingestion.get(owner, first.id)).ref] });
    const old = await ingestion.preview(owner, { source_item_id: first.id });
    expect(old).toMatchObject({ conflict: true, linkable: true, version_selection_required: false });
    await expect(ingestion.apply(owner, payload(first.id, old, true))).rejects.toMatchObject({ code: "source_conflict" });
  });

  it("keeps an older pending candidate resolvable after the last received candidate was rejected", async () => {
    const owner = key(), c = await connection(owner), external = key(), first = await receive(owner, c, external, "1"), second = await receive(owner, c, external, "2");
    await ingestion.reject(owner, { operation_key: key(), source_item_id: second.id, expected_revisions: [(await ingestion.get(owner, second.id)).ref] });
    const p = await ingestion.preview(owner, { source_item_id: first.id });
    expect(p).toMatchObject({ conflict: false, version_selection_required: true, latest_version_id: first.id });
    await ingestion.apply(owner, payload(first.id, p, true));
    expect((await exportLp2(store, owner)).tables.transactions).toHaveLength(1);
  });

  it("rejects late-arriving versions and rolls canonical writes, effects and pending supersession back on late failure", async () => {
    const owner = key(), c = await connection(owner), external = key(), first = await receive(owner, c, external, "1"), second = await receive(owner, c, external, "2");
    const stale = await ingestion.preview(owner, { source_item_id: second.id });
    const latest = await receive(owner, c, external, "3");
    await expect(ingestion.apply(owner, payload(second.id, stale, true))).rejects.toMatchObject({ code: "revision_conflict" });
    const p = await ingestion.preview(owner, { source_item_id: latest.id }), before = await exportLp2(store, owner);
    // touch() is reached after canonical writes, provenance, and the earlier pending items were changed.
    const failing = new Lp2IngestionService(failAt("INSERT INTO lp2.operations"));
    await expect(failing.apply(owner, payload(latest.id, p, true))).rejects.toThrow("synthetic late failure");
    expect((await exportLp2(store, owner)).tables).toEqual(before.tables);
    expect((await ingestion.get(owner, first.id)).state).toBe("needs_review");
  });

  async function linkedFixture() {
    const owner = key(), c = await connection(owner), external = key(), first = await receive(owner, c, external, "1");
    await apply(owner, first.id);
    const second = await receive(owner, c, external, "2", purchase(120)), p = await ingestion.preview(owner, { source_item_id: second.id });
    await ingestion.link(owner, payload(second.id, p));
    return { owner, first, second };
  }
  it("undoes/reviews/relinks without changing facts, keeps every compared revision, rejects stale refs and replays decisions", async () => {
    const f = await linkedFixture(), before = canonical(await exportLp2(store, f.owner)), linked = await ingestion.get(f.owner, f.second.id);
    const command = { operation_key: key(), source_item_id: linked.id, expected_revisions: [linked.ref] };
    await expect(ingestion.unlink(key(), command)).rejects.toMatchObject({ code: "not_found" });
    await expect(ingestion.reject(f.owner, command)).rejects.toMatchObject({ code: "source_conflict" });
    const result = await ingestion.unlink(f.owner, command);
    expect(await ingestion.unlink(f.owner, command)).toEqual(result);
    const undone = await ingestion.get(f.owner, linked.id);
    expect(undone).toMatchObject({ state: "needs_review", links: [], link_decisions: [{ decision_revision: 2, action: "link" }, { decision_revision: 3, action: "unlink" }] });
    expect(undone.link_history.length).toBe(linked.links.length);
    expect(canonical(await exportLp2(store, f.owner))).toEqual(before);
    await expect(ingestion.unlink(f.owner, { ...command, operation_key: key() })).rejects.toMatchObject({ code: "revision_conflict" });
    const p = await ingestion.preview(f.owner, { source_item_id: undone.id });
    expect(p).toMatchObject({ conflict: true, linkable: true });
    await ingestion.link(f.owner, payload(undone.id, p));
    const relinked = await ingestion.get(f.owner, undone.id);
    expect(relinked.link_decisions.map(d => d.action)).toEqual(["link", "unlink", "link"]);
    expect(relinked.link_history).toHaveLength(linked.links.length * 2);
    expect(relinked.links.every(l => l.decision_revision === 4)).toBe(true);
    expect(canonical(await exportLp2(store, f.owner))).toEqual(before);
    const bundle = await exportLp2(store, f.owner), copy = new EmbeddedLp2Store(); await copy.initialize();
    try {
      const owner = key(); await restoreLp2(copy, owner, bundle, f.owner);
      expect((await new Lp2IngestionService(copy).get(owner, undone.id)).link_decisions).toEqual(relinked.link_decisions);
      const tampered = structuredClone(bundle); tampered.tables.ingestion_links = tampered.tables.ingestion_links.filter(l => l.decision_revision !== 2);
      await expect(restoreLp2(copy, key(), tampered, f.owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
    } finally { await copy.close(); }
    await expect(store.transact(f.owner, tx => tx.query("DELETE FROM lp2.ingestion_link_decisions WHERE owner_id=$1 AND source_item_id=$2", [f.owner, linked.id]))).rejects.toThrow(/immutable/);
  }, 120000);

  it("settles exhausted unlink revisions before any decision is appended, and late failures leave no partial undo", async () => {
    const f = await linkedFixture(), item = await ingestion.get(f.owner, f.second.id), before = await exportLp2(store, f.owner);
    await expect(new Lp2IngestionService(failAt("INSERT INTO lp2.operations")).unlink(f.owner, { operation_key: key(), source_item_id: item.id, expected_revisions: [item.ref] })).rejects.toThrow("synthetic late failure");
    expect((await exportLp2(store, f.owner)).tables).toEqual(before.tables);
    await store.transact(f.owner, tx => tx.query("UPDATE lp2.records SET revision=2147483647 WHERE owner_id=$1 AND id=$2", [f.owner, item.id]));
    await expect(ingestion.unlink(f.owner, { operation_key: key(), source_item_id: item.id, expected_revisions: [(await ingestion.get(f.owner, item.id)).ref] })).rejects.toMatchObject({ code: "revision_exhausted" });
    expect((await ingestion.get(f.owner, item.id)).link_decisions).toHaveLength(1);
  });

  it("refuses pointer rollback and skipped interpretation versions in SQL just as recovery does", async () => {
    const owner = key(), c = await connection(owner), item = await receive(owner, c, key(), "1");
    await ingestion.retry(owner, { operation_key: key(), source_item_id: item.id, expected_revisions: [(await ingestion.get(owner, item.id)).ref], candidate: purchase(120) });
    await expect(store.transact(owner, tx => tx.query("UPDATE lp2.ingestion_items SET interpretation_revision=1 WHERE owner_id=$1 AND id=$2", [owner, item.id]))).rejects.toThrow(/continuous interpretation history/);
    await expect(store.transact(owner, async tx => {
      await tx.query("INSERT INTO lp2.ingestion_interpretations(owner_id,source_item_id,revision,candidate) VALUES($1,$2,4,$3::jsonb)", [owner, item.id, JSON.stringify(purchase())]);
      await tx.query("UPDATE lp2.ingestion_items SET interpretation_revision=4 WHERE owner_id=$1 AND id=$2", [owner, item.id]);
    })).rejects.toThrow(/continuous interpretation history/);
    const bundle = await exportLp2(store, owner), tampered = structuredClone(bundle);
    tampered.tables.ingestion_items[0].interpretation_revision = 1;
    await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
    const restored = key(); await restoreLp2(store, restored, bundle, owner);
    expect((await ingestion.get(restored, item.id)).interpretation_revision).toBe(2);
  });

  it("cancels observed-stock Food with its exact canonical impact and acknowledgement, rejects stale preview and replays once", async () => {
    const owner = key(), c = await connection(owner), product = await material(owner, "卵");
    const observed = await observe(owner, product, 8), anchor = observed.refs.find(r => r.type === "stock_observation")!.id;
    const item = await receive(owner, c, key(), "1", foodCandidate({ kind: "intake", title: "卵", occurred_on: "2026-10-20", items: [{ kind: "stock", product_id: product, quantity: 1, position: { kind: "after_observation", observation_id: anchor } }] }));
    const applied = await apply(owner, item.id), entry = applied.refs.find(r => r.type === "food_entry")!.id;
    const p = await ingestion.cancelPreview(owner, item.id), expected = await food.preview(owner, { action: "cancel", entry_id: entry });
    expect(p.food).toEqual(expected); expect(p.food?.acknowledgement).not.toBeNull();
    expect(p.food?.impacts[0]).toMatchObject({ before: { current: { quantity: "7" } }, after: { current: { quantity: "8" } } });
    await expect(ingestion.cancel(key(), { operation_key: key(), source_item_id: item.id, expected_revisions: p.refs, preview_digest: p.digest })).rejects.toMatchObject({ code: "not_found" });
    await observe(owner, product, 6);
    await expect(ingestion.cancel(owner, { operation_key: key(), source_item_id: item.id, expected_revisions: p.refs, preview_digest: p.digest })).rejects.toMatchObject({ code: "revision_conflict" });
    const fresh = await ingestion.cancelPreview(owner, item.id), command = { operation_key: key(), source_item_id: item.id, expected_revisions: fresh.refs, preview_digest: fresh.digest };
    const before = await exportLp2(store, owner);
    await expect(new Lp2IngestionService(failAt("INSERT INTO lp2.operations")).cancel(owner, command)).rejects.toThrow("synthetic late failure");
    expect((await exportLp2(store, owner)).tables).toEqual(before.tables);
    const result = await ingestion.cancel(owner, command); expect(await ingestion.cancel(owner, command)).toEqual(result);
    expect((await ingestion.get(owner, item.id)).effects.every(e => e.status === "cancelled")).toBe(true);
    expect((await inventory.getInventory(owner, product)).projection.current.quantity).toBe("6");
    expect((await exportLp2(store, owner)).tables.operations.filter(o => o.operation_key === command.operation_key)).toHaveLength(1);
  });

  it("surfaces linked consumption as a blocking Food refusal with target records before offering cancellation", async () => {
    const owner = key(), c = await connection(owner), product = await material(owner, "スープ", "prepared");
    const item = await receive(owner, c, key(), "1", foodCandidate({ kind: "cooking", title: "スープ調理", occurred_on: "2026-10-20", outputs: [{ product_id: product, quantity: 2, position: { kind: "before_first" } }] }));
    const applied = await apply(owner, item.id), cooked = applied.refs.find(r => r.type === "food_entry")!.id;
    const content: FoodContent = { kind: "intake", title: "スープを食べる", occurred_on: "2026-10-20", items: [{ kind: "stock", product_id: product, quantity: 1, position: { kind: "before_first" }, cooking_id: cooked }] };
    const intake = await food.record(owner, { ...content, operation_key: key(), expected_revisions: (await food.preview(owner, content)).refs });
    const p = await ingestion.cancelPreview(owner, item.id);
    expect(p.food?.blocking?.records.map(r => r.id)).toContain(intake.entry_id);
    const before = await exportLp2(store, owner);
    await expect(ingestion.cancel(owner, { operation_key: key(), source_item_id: item.id, expected_revisions: p.refs, preview_digest: p.digest })).rejects.toMatchObject({ code: "food_conflict" });
    expect((await exportLp2(store, owner)).tables).toEqual(before.tables);
  });
});
}
suite("ingestion independent review regressions (embedded)", () => new EmbeddedLp2Store());
const databaseUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (databaseUrl) suite("ingestion independent review regressions (PostgreSQL)", () => new PgLp2Store(new Pool({ connectionString: databaseUrl, max: 5 })));
