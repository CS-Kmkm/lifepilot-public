import { randomUUID as key } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IngestionCandidate } from "../../src/contracts/lp2-ingestion";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

/** Residual ingestion acceptance: ACC01 one expense, ACC11 bounded rule evidence, changed-version links, overlap, exhaustion, paging. */
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, ingestion: Lp2IngestionService, finance: Lp2FinanceService, products: Lp2ProductService, purchases: Lp2Service;
    beforeAll(async () => { store = factory(); await store.initialize(); ingestion = new Lp2IngestionService(store); finance = new Lp2FinanceService(store); products = new Lp2ProductService(store); purchases = new Lp2Service(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const connection = async (owner: string, auto = false) => (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "合成レシート", method: "synthetic", authorized: true, auto_apply: auto, external_send: false })).id;
    const receive = (owner: string, c: string, candidate: IngestionCandidate, external: string | null = key(), revision = "1", raw: string = key()) => ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id: c, external_id: external, source_revision: revision, raw_text: raw, observed_on: "2026-10-20", candidate });
    const apply = async (owner: string, id: string, candidate?: IngestionCandidate, ack = false) => { const p = await ingestion.preview(owner, { source_item_id: id, ...(candidate ? { candidate } : {}) }); return ingestion.apply(owner, { operation_key: key(), source_item_id: id, ...(candidate ? { candidate } : {}), expected_revisions: p.refs, preview_digest: p.digest, acknowledge_similar: ack }); };
    const line = (name: string, amount: number, domain: "food" | "household", product?: string) => ({ ...(product ? { product_id: product } : {}), name, unit: "個", product_kind: "material" as const, quantity: 1, amount, domains: [domain], stock_effect: "none" as const });

    it("ACC01: a mixed-domain receipt of 1000 and payments of 600 and 400 keep exactly one expense; only new facts carry provenance", async () => {
      const owner = key(), c = await connection(owner);
      const receipt = await receive(owner, c, { kind: "purchase", content: { title: "スーパー", purchased_on: "2026-10-20", lines: [line("野菜", 600, "food"), line("洗剤", 400, "household")] } });
      await apply(owner, receipt.id);
      const account = await finance.saveAccount(owner, { operation_key: key(), expected_revisions: [], name: "カード", initial_amount: null, initial_on: null });
      const expense = (await exportLp2(store, owner)).tables.transactions[0].id;
      for (const amount of [600, 400]) {
        const pay = await receive(owner, c, { kind: "payment", amount, paid_on: "2026-10-21", transaction_id: null, account_id: null });
        await apply(owner, pay.id, { kind: "payment", amount, paid_on: "2026-10-21", transaction_id: expense, account_id: account.id });
      }
      const bundle = await exportLp2(store, owner), active = (id: string) => bundle.tables.records.find(r => r.id === id)?.status === "active";
      expect(bundle.tables.transactions).toHaveLength(1); expect(bundle.tables.transactions[0].amount).toBe(1000);
      expect(bundle.tables.account_postings.filter(p => active(p.id)).reduce((n, p) => n + p.amount, 0)).toBe(1000);
      const stamped = new Set(bundle.tables.records.filter(r => r.source_item_id !== null).map(r => r.record_type));
      expect([...stamped].sort()).toEqual(["account_posting", "allocation", "purchase", "purchase_line", "transaction"].sort());
      expect(bundle.tables.ingestion_effects.every(e => bundle.tables.records.find(r => r.id === e.record_id)?.source_item_id === e.source_item_id)).toBe(true);
    });
    it("ACC11: first confirmed purchase, explicit rule, new unique event applied with durable rule evidence, conflicting third left for review; restore stops automation", async () => {
      const owner = key(), c = await connection(owner, true);
      const product = (await products.createProduct(owner, { operation_key: key(), name: "牛乳", unit: "個", product_kind: "material", domains: ["food"] })).product_id;
      const purchase = (day: string, amount = 200): IngestionCandidate => ({ kind: "purchase", content: { title: "牛乳", purchased_on: day, lines: [line("牛乳", amount, "food", product)] } });
      const first = await receive(owner, c, purchase("2026-10-20")); expect(first.state).toBe("needs_review"); await apply(owner, first.id);
      const rule = await ingestion.saveRule(owner, { operation_key: key(), expected_revisions: [], connection_id: c, product_ids: [product], max_amount: 300, max_quantity: 2, valid_from: "2026-10-01", valid_to: "2026-10-31", enabled: true });
      const second = await receive(owner, c, purchase("2026-10-22")); expect(second.state).toBe("applied");
      const evidence = (await ingestion.get(owner, second.id)).rule_application;
      expect(evidence).toEqual({ rule_id: rule.id, rule_revision: 1, max_amount: 300, max_quantity: 2, valid_from: "2026-10-01", valid_to: "2026-10-31", product_ids: [product] });
      const third = await receive(owner, c, purchase("2026-10-23", 301)); expect(third.state).toBe("needs_review");
      expect((await ingestion.get(owner, third.id)).rule_application).toBeNull();
      const bundle = await exportLp2(store, owner), restored = key(), other = new EmbeddedLp2Store(); await other.initialize();
      try {
        await restoreLp2(other, restored, bundle, owner);
        const copy = await exportLp2(other, restored);
        expect(copy.tables.source_rules.every(r => !r.enabled)).toBe(true); expect(copy.tables.source_connections.every(s => !s.authorized && !s.auto_apply && !s.external_send)).toBe(true);
        expect(copy.tables.ingestion_rule_applications).toEqual(bundle.tables.ingestion_rule_applications.map(r => ({ ...r, owner_id: restored })));
        await expect(new Lp2IngestionService(other).receive(restored, { operation_key: key(), expected_revisions: [], connection_id: c, external_id: key(), source_revision: "1", raw_text: "牛乳", observed_on: "2026-10-24", candidate: purchase("2026-10-24") })).rejects.toMatchObject({ code: "source_stopped" });
      } finally { await other.close(); }
    }, 30000);
    it("links a changed source version to the facts an earlier version created without changing them, keeping the user's later edit", async () => {
      const owner = key(), c = await connection(owner), external = key();
      const v1 = await receive(owner, c, { kind: "purchase", content: { title: "パン", purchased_on: "2026-10-20", lines: [line("パン", 250, "food")] } }, external, "1", "パン 250円");
      const applied = await apply(owner, v1.id);
      const purchaseId = applied.refs.find(r => r.type === "purchase")!.id, facts = await purchases.getPurchase(owner, purchaseId);
      await purchases.correctPurchase(owner, { operation_key: key(), purchase_id: purchaseId, title: "パン（本人訂正）", purchased_on: "2026-10-20", lines: facts.lines.map(l => ({ product_id: l.product_id, name: l.name, unit: l.unit, product_kind: l.product_kind as "material", quantity: l.quantity, amount: 260, domains: l.domains, stock_effect: l.stock_effect })), expected_revisions: facts.refs });
      const v2 = await receive(owner, c, { kind: "purchase", content: { title: "パン", purchased_on: "2026-10-20", lines: [line("パン", 280, "food")] } }, external, "2", "パン 280円");
      const preview = await ingestion.preview(owner, { source_item_id: v2.id });
      expect(preview.conflict).toBe(true); expect(preview.linkable).toBe(true);
      expect(preview.versions[0].effects.find(e => e.type === "purchase")).toMatchObject({ applied_revision: 1, revision: 2 });
      await expect(apply(owner, v2.id)).rejects.toMatchObject({ code: "source_conflict" });
      const before = await purchases.getPurchase(owner, purchaseId);
      await ingestion.link(owner, { operation_key: key(), source_item_id: v2.id, expected_revisions: preview.refs, preview_digest: preview.digest });
      const linked = await ingestion.get(owner, v2.id);
      expect(linked.state).toBe("reconciled"); expect(linked.links.find(l => l.id === purchaseId)).toMatchObject({ linked_revision: 2, revision: 2 });
      expect(await purchases.getPurchase(owner, purchaseId)).toEqual(before);
      const bundle = await exportLp2(store, owner), tampered = structuredClone(bundle);
      tampered.tables.ingestion_links = [];
      await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      const restored = key(); await restoreLp2(store, restored, bundle, owner);
      expect((await ingestion.get(restored, v2.id)).state).toBe("reconciled");
    });
    it("requires an explicit separate-event decision for an Activity overlapping recorded time", async () => {
      const owner = key(), c = await connection(owner), activities = new Lp2ActivityService(store);
      await activities.createActivity(owner, { operation_key: key(), title: "散歩", domains: ["exercise"], time: { kind: "interval", start: "2026-10-20T07:00:00+09:00", end: "2026-10-20T08:00:00+09:00", timezone: "Asia/Tokyo" } });
      const candidate: IngestionCandidate = { kind: "activity", content: { title: "ジョギング", activity_kind: "generic", domains: ["exercise"], time: { kind: "interval", start: "2026-10-20T07:30:00+09:00", end: "2026-10-20T08:30:00+09:00", timezone: "Asia/Tokyo" } } };
      const item = await receive(owner, c, candidate);
      const preview = await ingestion.preview(owner, { source_item_id: item.id });
      expect(preview.similar).toHaveLength(1);
      await expect(apply(owner, item.id, undefined, false)).rejects.toMatchObject({ code: "source_similar" });
      expect((await exportLp2(store, owner)).tables.activities).toHaveLength(1);
      await apply(owner, item.id, undefined, true);
      expect((await exportLp2(store, owner)).tables.activities).toHaveLength(2);
    });
    it("settles exhausted source revisions and pages connections and rules in SQL", async () => {
      const owner = key(), c = await connection(owner);
      const item = await receive(owner, c, { kind: "purchase", content: { title: "米", purchased_on: "2026-10-20", lines: [line("米", 500, "food")] } });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET revision=2147483647 WHERE owner_id=$1 AND id=$2", [owner, item.id]));
      await expect(ingestion.reject(owner, { operation_key: key(), source_item_id: item.id, expected_revisions: [{ type: "source_item", id: item.id, revision: 2147483647 }] })).rejects.toMatchObject({ code: "revision_exhausted" });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET revision=2147483647 WHERE owner_id=$1 AND id=$2", [owner, c]));
      await expect(ingestion.saveConnection(owner, { operation_key: key(), id: c, expected_revisions: [{ type: "source_connection", id: c, revision: 2147483647 }], name: "停止", method: "synthetic", authorized: false, auto_apply: false, external_send: false })).rejects.toMatchObject({ code: "revision_exhausted" });
      await connection(owner); await connection(owner);
      const first = await ingestion.list(owner, { kind: "connections", limit: 2 });
      expect(first).toMatchObject({ total_count: 3, has_more: true }); expect(first.items).toHaveLength(2);
      const second = await ingestion.list(owner, { kind: "connections", limit: 2, cursor: first.next_cursor! });
      expect(second.items).toHaveLength(1); expect(second.has_more).toBe(false);
    });
    it("keeps a Domain the person changed after a re-import and its review, and in the recalculated money", async () => {
      const owner = key(), c = await connection(owner), external = key();
      const v1 = await receive(owner, c, { kind: "purchase", content: { title: "洗剤", purchased_on: "2026-10-20", lines: [line("洗剤", 300, "food")] } }, external, "1", "洗剤 300円");
      const purchaseId = (await apply(owner, v1.id)).refs.find(r => r.type === "purchase")!.id, facts = await purchases.getPurchase(owner, purchaseId);
      // The person moves the line from food to household.
      await purchases.correctPurchase(owner, { operation_key: key(), purchase_id: purchaseId, title: facts.purchase.title, purchased_on: "2026-10-20", lines: facts.lines.map(l => ({ product_id: l.product_id, name: l.name, unit: l.unit, product_kind: l.product_kind as "material", quantity: l.quantity, amount: l.amount, domains: ["household" as const], stock_effect: l.stock_effect })), expected_revisions: facts.refs });
      // A changed version of the same source, still saying food, is reviewed and linked; it never rewrites the facts.
      const v2 = await receive(owner, c, { kind: "purchase", content: { title: "洗剤", purchased_on: "2026-10-20", lines: [line("洗剤", 300, "food")] } }, external, "2", "洗剤 300円（訂正版）");
      const preview = await ingestion.preview(owner, { source_item_id: v2.id });
      await ingestion.link(owner, { operation_key: key(), source_item_id: v2.id, expected_revisions: preview.refs, preview_digest: preview.digest });
      const after = await purchases.getPurchase(owner, purchaseId);
      expect(after.lines.filter(l => l.status === "active").map(l => l.domains)).toEqual([["household"]]);
      expect(await purchases.summary(owner)).toMatchObject({ by_domain: { household: 300 } });
      expect((await purchases.summary(owner)).by_domain).not.toHaveProperty("food");
    });
  });
}
suite("LP2 ingestion residual acceptance (embedded)", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 ingestion residual acceptance (PostgreSQL)", () => new PgLp2Store(new Pool({ connectionString: url, max: 5 })));
