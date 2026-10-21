import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FoodContent } from "../../src/contracts/lp2-food";
import type { PurchaseReconciliationContent } from "../../src/contracts/lp2-purchase-reconciliation";
import { defaultSettings } from "../../src/contracts/lp2-settings";
import { Lp2ExerciseService } from "../../src/lp2/exercise";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { registerRecord } from "../../src/lp2/kernel";
import { Lp2LearningService } from "../../src/lp2/learning";
import { Lp2ProductLifecycleService } from "../../src/lp2/product-lifecycle";
import { Lp2ProductService } from "../../src/lp2/products";
import { Lp2PurchaseReconciliationService } from "../../src/lp2/purchase-reconciliation";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2ReviewSearchService } from "../../src/lp2/review-search";
import { Lp2Service } from "../../src/lp2/service";
import { Lp2SettingsService } from "../../src/lp2/settings";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";

const key = () => randomUUID();
const before = { kind: "before_first" as const };
/** Regressions for the independently confirmed Finance, Food, Review/Search, Stock, Product and Settings findings. */
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, purchases: Lp2Service, finance: Lp2FinanceService, inventory: Lp2InventoryService, food: Lp2FoodService, products: Lp2ProductService, recon: Lp2PurchaseReconciliationService, search: Lp2ReviewSearchService, settings: Lp2SettingsService, lifecycle: Lp2ProductLifecycleService;
    beforeAll(async () => { store = factory(); await store.initialize(); purchases = new Lp2Service(store); finance = new Lp2FinanceService(store); inventory = new Lp2InventoryService(store); food = new Lp2FoodService(store); products = new Lp2ProductService(store); recon = new Lp2PurchaseReconciliationService(store); search = new Lp2ReviewSearchService(store); settings = new Lp2SettingsService(store); lifecycle = new Lp2ProductLifecycleService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const observe = async (owner: string, product: string, quantity: number, observed_on: string | null = null) => {
      const impact = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: product, value: { kind: "exact", quantity } });
      return inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: product, covers_all_recorded_actuals: true, value: { kind: "exact", quantity }, observed_on, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    };
    const material = async (owner: string, name: string, kind: "material" | "prepared" = "material") => (await products.createProduct(owner, { operation_key: key(), name, unit: "個", product_kind: kind, domains: ["food"] })).product_id;
    const record = async (owner: string, content: FoodContent) => food.record(owner, { ...content, operation_key: key(), expected_revisions: (await food.preview(owner, content)).refs });
    const correctFood = async (owner: string, id: string, content: FoodContent) => {
      const entry = await food.get(owner, id), p = await food.preview(owner, { ...content, action: "correct", entry_id: id, basis_refs: [entry.ref] });
      return { preview: p, result: await food.correct(owner, { ...content, entry_id: id, operation_key: key(), expected_revisions: p.refs, impact_acknowledgement: p.acknowledgement }) };
    };
    const reconcile = async (owner: string, content: PurchaseReconciliationContent) => { const p = await recon.preview(owner, content); return { preview: p, result: await recon.reconcile(owner, { operation_key: key(), content, expected_revisions: p.refs, impact_acknowledgement: p.acknowledgement }) }; };
    const observedPurchase = async (owner: string, lines: { name: string; amount: number; quantity: number; none?: boolean }[], purchased_on = "2026-10-20") => {
      const created = await purchases.createPurchase(owner, { operation_key: key(), title: "買い物", purchased_on, lines: lines.map(l => ({ name: l.name, unit: "個", product_kind: "material", quantity: l.quantity, amount: l.amount, domains: ["food"], ...(l.none ? { stock_effect: "none" } : {}) })) });
      const facts = await purchases.getPurchase(owner, created.purchase_id), rice = facts.lines.find(l => l.name === lines[0].name)!;
      await observe(owner, rice.product_id, 8);
      return { id: created.purchase_id, facts: await purchases.getPurchase(owner, created.purchase_id), rice };
    };

    describe("Finance audit fixes", () => {
      it("saves a bill detached from or moved between contracts with exactly the shown refs plus a newly chosen contract", async () => {
        const owner = key(), contract = async (title: string) => (await finance.saveContract(owner, { operation_key: key(), title, state: "active", expected_revisions: [] })).id;
        const first = await contract("電気"), second = await contract("ガス");
        const bill = await finance.saveBill(owner, { operation_key: key(), title: "10月分", contract_id: first, amount: 5000, due_on: "2026-10-31", state: "open", expected_revisions: (await finance.query(owner, { kind: "contracts", id: first })).refs });
        const shown = (await finance.query(owner, { kind: "bills", id: bill.id })).refs;
        expect(shown.map(r => r.id).sort()).toEqual([bill.id, first].sort());
        await finance.saveBill(owner, { operation_key: key(), id: bill.id, title: "10月分", contract_id: null, amount: 5000, due_on: "2026-10-31", state: "open", expected_revisions: shown });
        await expect(finance.saveBill(owner, { operation_key: key(), id: bill.id, title: "10月分", contract_id: null, amount: 5100, due_on: "2026-10-31", state: "open", expected_revisions: shown })).rejects.toMatchObject({ code: "revision_conflict" });
        const detached = (await finance.query(owner, { kind: "bills", id: bill.id })).refs, chosen = (await finance.query(owner, { kind: "contracts", id: second })).refs;
        await finance.saveBill(owner, { operation_key: key(), id: bill.id, title: "10月分", contract_id: second, amount: 5000, due_on: "2026-10-31", state: "open", expected_revisions: [...detached, ...chosen] });
        expect((await finance.query(owner, { kind: "bills", id: bill.id })).items[0].contract_id).toBe(second);
      });
      it("refuses a change of an exhausted revision as revision_exhausted before any SQL overflow", async () => {
        const owner = key(), account = await finance.saveAccount(owner, { operation_key: key(), name: "財布", initial_amount: null, initial_on: null, expected_revisions: [] });
        await store.transact(owner, tx => tx.query("UPDATE lp2.records SET revision=2147483647 WHERE owner_id=$1 AND id=$2", [owner, account.id]));
        const exhausted: RecordRef[] = [{ type: "account", id: account.id, revision: 2147483647 }];
        await expect(finance.saveAccount(owner, { operation_key: key(), id: account.id, name: "財布2", initial_amount: null, initial_on: null, expected_revisions: exhausted })).rejects.toMatchObject({ code: "revision_exhausted", status: 409 });
        expect((await finance.query(owner, { kind: "accounts", id: account.id })).items[0].name).toBe("財布");
      });
      it("keeps an undated purchase refund undated in transactions, budgets, search and review", async () => {
        const owner = key(), created = await purchases.createPurchase(owner, { operation_key: key(), title: "家電", purchased_on: "2026-09-01", lines: [{ name: "電球", unit: "個", product_kind: "material", quantity: 1, amount: 1000, domains: ["household"], stock_effect: "none" }] });
        const facts = await purchases.getPurchase(owner, created.purchase_id);
        const refund = await purchases.refund(owner, { operation_key: key(), transaction_id: created.transaction_id, amount: 300, expected_revisions: facts.refs });
        const refundId = refund.refs.find(r => r.type === "transaction" && r.id !== created.transaction_id)!.id;
        expect((await finance.query(owner, { kind: "transactions", id: refundId })).items[0].occurred_on).toBeNull();
        expect((await finance.query(owner, { kind: "transactions", id: created.transaction_id })).items[0].occurred_on).toBe("2026-09-01");
        const budget = await finance.saveBudget(owner, { operation_key: key(), title: "9月", from: "2026-09-01", to: "2026-09-30", amount: 5000, category: null, domain: null, expected_revisions: [] });
        expect((await finance.query(owner, { kind: "budgets", id: budget.id })).items[0].actual_amount).toBe("1000");
        const found = await search.search(owner, { type: "transaction", from: "2026-09-01", to: "2026-09-30", undated: false, tz: "Asia/Tokyo" });
        expect(found.items.map(i => i.id)).toEqual([created.transaction_id]);
        const review = await search.review(owner, { anchor: "2026-09-15", period: "month", tz: "Asia/Tokyo" });
        expect(review.families.money).toMatchObject({ spending: "1000", undated_transactions: 1 });
      });
    });

    describe("Review/Search audit fixes", () => {
      it("dates stock observations by observed_on and reports capped review lists with their full totals", async () => {
        const owner = key(), rice = await material(owner, "米");
        await observe(owner, rice, 3, "2026-10-05");
        const found = await search.search(owner, { type: "stock_observation", from: "2026-10-01", to: "2026-10-31", undated: false, tz: "Asia/Tokyo" });
        expect(found.items).toHaveLength(1); expect(found.items[0].date).toBe("2026-10-05");
        for (let n = 0; n < 31; n++) await finance.saveBill(owner, { operation_key: key(), title: `請求${n}`, contract_id: null, amount: 100, due_on: "2026-10-10", state: "open", expected_revisions: [] });
        const review = await search.review(owner, { anchor: "2026-10-15", period: "month", tz: "Asia/Tokyo" });
        expect(review.families.money.open_bills).toHaveLength(30); expect(review.families.money.open_bill_total).toBe(31);
        expect(review.families.coverage_total).toBe(review.families.coverage.length);
      });
    });

    describe("Food audit fixes", () => {
      it("detaches an adopted recipe explicitly and keeps a cancelled entry's final nutrition", async () => {
        const owner = key();
        const preset = await record(owner, { kind: "preset", title: "定番の朝食", occurred_on: null, items: [{ kind: "external", description: "パン", quantity: 1, unit: "食" }] });
        const nutrition = { basis_quantity: 1, basis_unit: "食", source: "表示", certainty: "label" as const, energy_kcal: 300, protein_g: null, fat_g: null, carbohydrate_g: null };
        const intake: FoodContent = { kind: "intake", title: "朝食", occurred_on: "2026-10-20", items: [{ kind: "external", description: "パン", quantity: 1, unit: "食" }], recipe_id: preset.entry_id, recipe_revision: 1, nutrition };
        const eaten = await record(owner, intake);
        expect((await food.get(owner, eaten.entry_id)).recipe_snapshot?.id).toBe(preset.entry_id);
        await correctFood(owner, eaten.entry_id, { ...intake, recipe_id: null, recipe_revision: null });
        expect((await food.get(owner, eaten.entry_id)).recipe_snapshot).toBeNull();
        const p = await food.preview(owner, { action: "cancel", entry_id: eaten.entry_id });
        await food.cancel(owner, { operation_key: key(), entry_id: eaten.entry_id, expected_revisions: p.refs });
        const cancelled = await food.get(owner, eaten.entry_id);
        expect(cancelled.status).toBe("cancelled"); expect(cancelled.nutrition).toEqual(nutrition); expect(cancelled.recipe_snapshot).toBeNull();
      });
      it.each([["removed", false], ["reordered", true]])("keeps a covered ingredient's lineage and cohort when another ingredient is %s", async (_label, reorder) => {
        const owner = key(), a = await material(owner, "人参"), b = await material(owner, "玉ねぎ"), out = await material(owner, "カレー", "prepared");
        const cooking: FoodContent = { kind: "cooking", title: "カレー", occurred_on: "2026-10-20", ingredients: [{ product_id: a, quantity: 1, position: before }, { product_id: b, quantity: 1, position: before }], outputs: [{ product_id: out, quantity: 2, position: before }] };
        const cooked = await record(owner, cooking);
        await observe(owner, b, 5);
        const next: FoodContent = { ...cooking, ingredients: reorder ? [cooking.ingredients![1], cooking.ingredients![0]] : [cooking.ingredients![1]] };
        const { preview } = await correctFood(owner, cooked.entry_id, next);
        expect(preview.impacts.find(i => i.product_id === b)?.changes.current).toBe(false);
        expect((await inventory.getInventory(owner, b)).projection.current.quantity).toBe("5");
        const bundle = await exportLp2(store, owner), uses = bundle.tables.stock_movements.filter(m => m.product_id === b);
        expect(uses).toHaveLength(2); expect(uses.find(m => m.supersedes_id !== null)?.supersedes_id).toBe(uses.find(m => m.supersedes_id === null)?.id);
      });
      it("refuses an ambiguous pairing of repeated covered ingredient lines instead of guessing", async () => {
        const owner = key(), b = await material(owner, "塩"), out = await material(owner, "スープ", "prepared");
        const cooking: FoodContent = { kind: "cooking", title: "スープ", occurred_on: "2026-10-20", ingredients: [{ product_id: b, quantity: 1, position: before }, { product_id: b, quantity: 2, position: before }], outputs: [{ product_id: out, quantity: 1, position: before }] };
        const cooked = await record(owner, cooking); await observe(owner, b, 9);
        const entry = await food.get(owner, cooked.entry_id);
        await expect(food.preview(owner, { ...cooking, ingredients: [cooking.ingredients![1]], action: "correct", entry_id: cooked.entry_id, basis_refs: [entry.ref] })).rejects.toMatchObject({ code: "food_conflict" });
      });
      it("carries out a plan with the recipe version it adopted, and refuses a draft based on an older plan revision", async () => {
        const owner = key(), out = await material(owner, "煮物", "prepared");
        const recipeContent: FoodContent = { kind: "recipe", title: "煮物", occurred_on: null, outputs: [{ product_id: out, quantity: 2, position: before }] };
        const recipe = await record(owner, recipeContent);
        const planContent: FoodContent = { kind: "plan", title: "煮物の日", occurred_on: "2026-10-22", outputs: [{ product_id: out, quantity: 2, position: before }], recipe_id: recipe.entry_id, recipe_revision: 1 };
        const plan = await record(owner, planContent);
        await correctFood(owner, recipe.entry_id, { ...recipeContent, title: "煮物（改）" });
        const cooked = await record(owner, { kind: "cooking", title: "煮物", occurred_on: "2026-10-22", plan_id: plan.entry_id, recipe_id: recipe.entry_id, recipe_revision: 1, outputs: [{ product_id: out, quantity: 2, position: before }] });
        expect((await food.get(owner, cooked.entry_id)).recipe_snapshot).toEqual({ id: recipe.entry_id, revision: 1, title: "煮物" });
        const planRef = (await food.get(owner, plan.entry_id)).ref;
        await correctFood(owner, plan.entry_id, { ...planContent, title: "煮物の日（変更）" });
        await expect(food.preview(owner, { kind: "intake", title: "煮物", occurred_on: "2026-10-22", plan_id: plan.entry_id, items: [{ kind: "external", description: "煮物", quantity: 1, unit: "食" }], action: "record", basis_refs: [planRef] })).rejects.toMatchObject({ code: "revision_conflict" });
      });
    });

    describe("Stock reconciliation fixes", () => {
      it("refuses resurrecting a replaced line by direct SQL exactly as restore validation does", async () => {
        const owner = key(), f = await observedPurchase(owner, [{ name: "米", amount: 1000, quantity: 10 }, { name: "袋", amount: 50, quantity: 1, none: true }]);
        const bag = f.facts.lines.find(l => l.name === "袋")!;
        await reconcile(owner, { action: "correct", purchase_id: f.id, basis_refs: f.facts.refs, title: "買い物", purchased_on: "2026-10-20", removed_line_ids: [], lines: f.facts.lines.map(l => ({ product_id: l.product_id, replaces_line_id: l.id, quantity: l.quantity, amount: l.amount + 10, domains: ["food"], stock_effect: l.stock_effect })) });
        await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='active' WHERE owner_id=$1 AND id=$2", [owner, bag.id]))).rejects.toThrow(/purchase replacement ownership/);
        const bundle = await exportLp2(store, owner), tampered = structuredClone(bundle);
        tampered.tables.records.find(r => r.id === bag.id)!.status = "active";
        await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      });
      it("reconciles an observed refunded purchase, moving refund allocations with unchanged amounts and refusing unsafe changes", async () => {
        const owner = key(), f = await observedPurchase(owner, [{ name: "米", amount: 1000, quantity: 10 }, { name: "塩", amount: 500, quantity: 1, none: true }]);
        const expense = f.facts.transactions.find(t => t.kind === "expense")!, riceAllocation = f.facts.allocations.find(a => a.purchase_line_id === f.rice.id)!;
        await purchases.refund(owner, { operation_key: key(), transaction_id: expense.id, amount: 300, allocations: [{ allocation_id: riceAllocation.id, amount: 300 }], expected_revisions: f.facts.refs });
        const facts = await purchases.getPurchase(owner, f.id), salt = facts.lines.find(l => l.name === "塩")!;
        const correct = (rice: { amount: number; replaces?: string | null }, removed: string[] = [salt.id]): PurchaseReconciliationContent => ({ action: "correct", purchase_id: f.id, basis_refs: facts.refs, title: "買い物", purchased_on: "2026-10-20", removed_line_ids: removed, lines: [{ product_id: f.rice.product_id, replaces_line_id: rice.replaces === undefined ? f.rice.id : rice.replaces, quantity: 12, amount: rice.amount, domains: ["food"], stock_effect: "receive" }] });
        await expect(recon.preview(owner, correct({ amount: 200 }))).rejects.toMatchObject({ code: "inventory_reconciliation_required" });
        await expect(recon.preview(owner, { ...correct({ amount: 1200, replaces: salt.id }, [f.rice.id]), lines: [{ product_id: salt.product_id, replaces_line_id: salt.id, quantity: 1, amount: 500, domains: ["food"], stock_effect: "none" }] })).rejects.toMatchObject({ code: "inventory_reconciliation_required" });
        const { preview } = await reconcile(owner, correct({ amount: 1200 }));
        expect(preview.money).toEqual({ before: 1500, after: 1200, refunded: 300, posted: 0, matched: 0 }); expect(preview.refunds).toEqual({ moved: 1, cancelled: 0, cancelled_amount: 0 });
        const bundle = await exportLp2(store, owner), active = (id: string) => bundle.tables.records.find(r => r.id === id)?.status === "active";
        const refundAllocations = bundle.tables.allocations.filter(a => a.refund_of_allocation_id !== null && active(a.id));
        expect(refundAllocations).toHaveLength(1); expect(refundAllocations[0].amount).toBe(300);
        const target = bundle.tables.allocations.find(a => a.id === refundAllocations[0].refund_of_allocation_id)!;
        expect(active(target.id)).toBe(true); expect(bundle.tables.purchase_lines.find(l => l.id === target.purchase_line_id)?.amount).toBe(1200);
        expect((await inventory.getInventory(owner, f.rice.product_id)).projection.current.quantity).toBe("8");
        const restored = key(); await restoreLp2(store, restored, bundle, owner);
        const after = await purchases.getPurchase(owner, f.id);
        const { preview: cancelled } = await reconcile(owner, { action: "cancel", purchase_id: f.id, basis_refs: after.refs, removed_line_ids: after.lines.filter(l => l.status === "active").map(l => l.id) });
        expect(cancelled.refunds).toMatchObject({ cancelled: 1, cancelled_amount: 300 });
        expect((await purchases.getPurchase(owner, f.id)).transactions.every(t => t.status === "cancelled")).toBe(true);
        expect((await inventory.getInventory(owner, f.rice.product_id)).projection.current.quantity).toBe("8");
      });
      it("keeps posted money and refuses lowering below it or cancelling a posted purchase", async () => {
        const owner = key(), f = await observedPurchase(owner, [{ name: "米", amount: 1000, quantity: 10 }]);
        const expense = f.facts.transactions.find(t => t.kind === "expense")!;
        const account = await finance.saveAccount(owner, { operation_key: key(), name: "口座", initial_amount: null, initial_on: null, expected_revisions: [] });
        const refs = await store.read(owner, tx => finance.postRefsInTransaction(tx, owner, expense.id, [account.id]));
        await finance.postTransaction(owner, { operation_key: key(), transaction_id: expense.id, postings: [{ account_id: account.id, direction: "out", amount: 800, paid_on: "2026-10-20" }], expected_revisions: refs });
        const facts = await purchases.getPurchase(owner, f.id), line = (amount: number): PurchaseReconciliationContent => ({ action: "correct", purchase_id: f.id, basis_refs: facts.refs, title: "買い物", purchased_on: "2026-10-20", removed_line_ids: [], lines: [{ product_id: f.rice.product_id, replaces_line_id: f.rice.id, quantity: 10, amount, domains: ["food"], stock_effect: "receive" }] });
        await expect(recon.preview(owner, line(700))).rejects.toMatchObject({ code: "inventory_reconciliation_required" });
        await expect(recon.preview(owner, { action: "cancel", purchase_id: f.id, basis_refs: facts.refs, removed_line_ids: [f.rice.id] })).rejects.toMatchObject({ code: "inventory_reconciliation_required" });
        const { preview } = await reconcile(owner, line(900));
        expect(preview.money).toMatchObject({ before: 1000, after: 900, posted: 800 });
        expect((await finance.query(owner, { kind: "transactions", id: expense.id })).items[0].posted_amount).toBe("800");
      });
    });

    describe("Product lifecycle catalog purpose and basis", () => {
      it("keeps a merged source ledger selectable for stock without pooling 4 and 7 into 11; new purchases see only the survivor", async () => {
        const owner = key(), source = await material(owner, "卵A"), survivor = await material(owner, "卵");
        const observed = await observe(owner, source, 4); await observe(owner, survivor, 7);
        const merge = { action: "merge" as const, source_id: source, target_id: survivor };
        const p = await lifecycle.preview(owner, merge);
        await lifecycle.apply(owner, { operation_key: key(), content: merge, expected_revisions: p.refs, impact_acknowledgement: p.acknowledgement });
        const purchase = await products.listProducts(owner, { status: "active", limit: 100 }), stock = await products.listProducts(owner, { status: "active", limit: 100, purpose: "stock" });
        expect(purchase.items.map(i => i.id)).not.toContain(source);
        expect(stock.items.find(i => i.id === source)?.lifecycle).toEqual({ retired: true, canonical: { id: survivor, name: "卵" } });
        const anchor = observed.refs.find(r => r.type === "stock_observation")!.id;
        await record(owner, { kind: "intake", title: "卵焼き", occurred_on: "2026-10-21", items: [{ kind: "stock", product_id: source, quantity: 1, position: { kind: "after_observation", observation_id: anchor }, cooking_id: null }] });
        expect((await inventory.getInventory(owner, source)).projection.current.quantity).toBe("3");
        expect((await inventory.getInventory(owner, survivor)).projection.current.quantity).toBe("7");
        const shown = (await lifecycle.detail(owner, survivor)).product;
        await lifecycle.apply(owner, { operation_key: key(), content: { action: "classify", product_ids: [survivor], domains: ["food", "household"] }, ...await (async () => { const q = await lifecycle.preview(owner, { action: "classify", product_ids: [survivor], domains: ["food", "household"] }); return { expected_revisions: q.refs, impact_acknowledgement: q.acknowledgement }; })() });
        await expect(lifecycle.preview(owner, { content: { action: "correct", product_id: survivor, name: "古い名前", unit: "個" }, basis_refs: [{ type: "product", id: survivor, revision: shown.revision }] })).rejects.toMatchObject({ code: "revision_conflict" });
      });
    });

    describe("Settings audit fixes", () => {
      it("hides mixed records through their linked Activity domains before paging, and SQL refuses incomplete configurations", async () => {
        const owner = key(), learning = new Lp2LearningService(store), exercise = new Lp2ExerciseService(store), date = "2026-10-20";
        const session = (domains: ("work" | "sleep" | "learning")[], content: string) => learning.record(owner, { operation_key: key(), material: null, context: null, task: null, goal: null, content, understanding_note: `${content}-note`, progress_value: null, activity: { title: "学習", domains, time: { kind: "duration", local_date: date, duration_minutes: 30 } } });
        await session(["work", "learning"], "mixwork-secret"); await session(["sleep", "learning"], "mixsleep-secret");
        await exercise.createSession(owner, { operation_key: key(), title: "mixexercise-secret", items: [{ name: "Walk", sets: 1, reps: 1, distance_m: "1.000", load_kg: "0.000" }], time: { kind: "duration", local_date: date, duration_minutes: 20 }, domains: ["exercise", "work"] });
        const found = async (q: string) => (await search.search(owner, { q, tz: "Asia/Tokyo" })).items.length;
        for (const q of ["mixwork-secret", "mixsleep-secret", "mixexercise-secret"]) expect(await found(q)).toBeGreaterThan(0);
        await settings.save(owner, { operation_key: key(), expected_revision: 0, config: { ...defaultSettings(), search_work: false } });
        expect(await found("mixwork-secret")).toBe(0); expect(await found("mixexercise-secret")).toBe(0); expect(await found("mixsleep-secret")).toBeGreaterThan(0);
        await settings.save(owner, { operation_key: key(), expected_revision: 1, config: { ...defaultSettings(), search_health: false } });
        expect(await found("mixsleep-secret")).toBe(0); expect(await found("mixexercise-secret")).toBe(0); expect(await found("mixwork-secret")).toBeGreaterThan(0);
        const other = key();
        for (const config of [{}, { ...defaultSettings(), pinned_domains: ["work", "food", "sleep"] }, { ...defaultSettings(), pinned_domains: ["work", "work"] }, { ...defaultSettings(), home_work: "false" }, { ...defaultSettings(), domain_order: ["work"] }, { ...defaultSettings(), visible_domains: [], pinned_domains: ["work"] }]) {
          await expect(store.transact(other, async tx => { const id = await registerRecord(tx, other, "owner_settings"); await tx.query("INSERT INTO lp2.owner_settings(owner_id,id,config) VALUES($1,$2,$3::jsonb)", [other, id, JSON.stringify(config)]); })).rejects.toMatchObject({ code: "23514" });
        }
        expect((await settings.get(other)).revision).toBe(0);
      });
    });
  });
}
suite("LP2 remaining-delivery fixes (embedded)", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 remaining-delivery fixes (PostgreSQL)", () => new PgLp2Store(new Pool({ connectionString: url, max: 5 })));
