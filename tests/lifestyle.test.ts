import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import { spending } from "@/contracts/lifestyle";
import type { Command, AppState } from "@/contracts/domain";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-life-tests-".repeat(3) });
const now = new Date("2026-10-03T01:00:00Z");
afterAll(() => store.close());
function fixture() {
  const owner = randomUUID();
  const snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: Record<string, unknown>, version?: number) => service.execute(owner, {
    kind, payload, operation_key: randomUUID(), expected_version: version ?? (await snapshot()).state.revision,
  }, now);
  return { owner, snapshot, send };
}
const productFields = { name: "卵", unit: "個", quantity: 2, expiry: "2026-10-05", threshold: 1 };
const mealFields = { date: "2026-10-03", slot: "lunch", title: "卵ごはん", source: "home", status: "planned", tags: [], consumption: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" } };
const expenseFields = { date: "2026-10-03", title: "昼食", amount: 800, category: "dining", store: "定食屋", status: "planned" };

describe("everyday records on SQL", () => {
  it("purchases, eats and corrects atomically; same request replay never spends or consumes twice", async () => {
    const f = fixture(); const product = await f.send("product.save", productFields);
    const shopping = await f.send("shopping.add", { product_id: product.id, quantity: 10 });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(2);
    const purchase: Command = { kind: "shopping.purchase", payload: { id: shopping.id, date: "2026-10-03", amount: 238, category: "groceries", store: "スーパー" }, operation_key: randomUUID(), expected_version: (await f.snapshot()).state.revision };
    const receipts = await Promise.all([service.execute(f.owner, purchase, now), service.execute(f.owner, purchase, now)]);
    expect(receipts[0]).toEqual(receipts[1]);
    let life = (await f.snapshot()).state.lifestyle;
    expect(life.products[0].quantity).toBe(12); expect(life.expenses).toHaveLength(1); expect(spending(life, "2026-10").food).toBe(238);
    const meal = await f.send("meal.save", { ...mealFields, consumption: [{ product_id: product.id, quantity: 2 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(12);
    await f.send("meal.confirm", { id: meal.id });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(10);
    await f.send("meal.save", { ...mealFields, id: meal.id, status: "eaten", title: "卵焼き", consumption: [{ product_id: product.id, quantity: 3 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(9);
    await f.send("meal.revert", { id: meal.id });
    await f.send("shopping.revert", { id: shopping.id });
    life = (await f.snapshot()).state.lifestyle;
    expect(life.products[0].quantity).toBe(2); expect(life.expenses).toHaveLength(0); expect(life.meals[0].status).toBe("planned");
    const bundle = await service.exportData(f.owner, now);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).resolves.toBeDefined();
  }, 30000);

  it("rejects a partial multi-product consumption and stale writes without changing any data", async () => {
    const f = fixture(); const p1 = await f.send("product.save", productFields); const p2 = await f.send("product.save", { ...productFields, name: "牛乳", quantity: 0 });
    const before = await f.snapshot();
    await expect(f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p1.id, quantity: 1 }, { product_id: p2.id, quantity: 1 }] })).rejects.toMatchObject({ code: "stock_conflict" });
    expect(await f.snapshot()).toEqual(before);
    await f.send("budget.save", { month: "2026-10", total: 10000, food: 3000 });
    await expect(f.send("expense.save", expenseFields, before.state.revision)).rejects.toMatchObject({ code: "version_conflict" });
    expect((await f.snapshot()).state.lifestyle.expenses).toHaveLength(0);
  }, 30000);

  it("keeps unknown stock and nutrition distinct from zero and rejects future actuals", async () => {
    const f = fixture(); const p = await f.send("product.save", { ...productFields, quantity: null, expiry: null });
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 1 });
    await f.send("shopping.purchase", { id: s.id, date: "2026-10-03", amount: 0, category: "groceries", store: "" });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBeNull();
    await expect(f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] })).rejects.toMatchObject({ code: "unknown_stock" });
    await f.send("meal.save", { ...mealFields, status: "eaten" });
    expect((await f.snapshot()).state.lifestyle.meals[0].nutrition.kcal).toBeNull();
    await expect(f.send("meal.save", { ...mealFields, status: "eaten", date: "2026-10-04" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.send("expense.save", { ...expenseFields, status: "paid", date: "2026-10-04" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.send("meal.save", { ...mealFields, nutrition: { kcal: 10, protein_g: null, vegetable_g: null, basis: "" } })).rejects.toMatchObject({ code: "invalid_input" });
  }, 30000);

  it("excludes planned expenses from totals and updates budgets, corrections and deletions", async () => {
    const f = fixture(); const expense = await f.send("expense.save", expenseFields);
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10")).toMatchObject({ total: 0, food: 0, planned: 800 });
    await f.send("expense.pay", { id: expense.id });
    await f.send("expense.save", { ...expenseFields, id: expense.id, status: "paid", amount: 900 });
    await f.send("expense.save", { ...expenseFields, status: "paid", category: "transport", amount: 300 });
    await f.send("expense.save", { ...expenseFields, status: "paid", date: "2026-09-30", amount: 200 });
    await f.send("budget.save", { month: "2026-10", total: 1000, food: 0 });
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10")).toMatchObject({ total: 1200, food: 900, planned: 0 });
    await f.send("expense.delete", { id: expense.id });
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10")).toMatchObject({ total: 300, food: 0 });
    expect((await f.snapshot()).state.lifestyle.budgets[0].food).toBe(0);
  }, 30000);

  it("preserves old database and hash-valid M0 exports, roundtrips new records and rejects tampered links", async () => {
    const f = fixture();
    await store.transact(f.owner, state => { delete (state as Partial<AppState>).lifestyle; });
    expect((await f.snapshot()).state.lifestyle.meals).toEqual([]);
    const old = await service.exportData(f.owner, now);
    delete (old.state as Partial<typeof old.state>).lifestyle;
    old.manifest.sha256 = digest(old.state);
    await expect(service.restore(randomUUID(), old, randomUUID(), 0, now)).resolves.toBeDefined();
    const p = await f.send("product.save", productFields);
    await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    await f.send("expense.save", { ...expenseFields, status: "paid" });
    const bundle = await service.exportData(f.owner, now), target = randomUUID();
    await service.restore(target, bundle, randomUUID(), 0, now);
    expect((await service.snapshot(target, now)).state.lifestyle).toEqual(bundle.state.lifestyle);
    const bad = structuredClone(bundle); bad.state.lifestyle.meals[0].consumption[0].product_id = randomUUID(); bad.manifest.sha256 = digest(bad.state);
    await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    const badBalance = structuredClone(bundle); badBalance.state.lifestyle.products[0].quantity = 900; badBalance.manifest.sha256 = digest(badBalance.state);
    await expect(service.restore(randomUUID(), badBalance, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    await f.send("meal.delete", { id: bundle.state.lifestyle.meals[0].id });
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.meals).toHaveLength(0);
  }, 30000);

  it("reopens ordinary completed and skipped tasks while preserving routine boundaries", async () => {
    const f = fixture();
    const t = await service.execute(f.owner, { kind: "task.add", operation_key: randomUUID(), payload: { title: "来週の申請", intended_on: "2026-10-10", deadline: { kind: "date", value: "2026-10-11" } } }, now);
    await f.send("task.complete", { id: t.id }, 1); await f.send("task.reopen", { id: t.id }, 2);
    expect((await f.snapshot()).state.tasks[0]).toMatchObject({ state: "unscheduled", completed_at: null, intended_on: "2026-10-10" });
    await f.send("task.skip", { id: t.id }, 3); await f.send("task.reopen", { id: t.id }, 4);
    expect((await f.snapshot()).state.tasks[0].state).toBe("unscheduled");
  }, 30000);

  it("protects subsequent stock observations and linked purchases during corrections", async () => {
    const f = fixture(); const p = await f.send("product.save", productFields);
    const m = await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    await f.send("product.save", { ...productFields, id: p.id, quantity: 8 });
    await expect(f.send("meal.revert", { id: m.id })).rejects.toMatchObject({ code: "stock_dependency" });
    await f.send("meal.save", { ...mealFields, id: m.id, status: "eaten", title: "訂正", consumption: [{ product_id: p.id, quantity: 1 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(8);
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 2 });
    await f.send("shopping.purchase", { id: s.id, date: "2026-10-03", amount: 200, category: "groceries", store: "店" });
    const expense = (await f.snapshot()).state.lifestyle.expenses[0];
    await expect(f.send("expense.delete", { id: expense.id })).rejects.toMatchObject({ code: "purchase_link" });
    await f.send("shopping.add", { product_id: p.id, quantity: 3 });
    await expect(f.send("shopping.revert", { id: s.id })).rejects.toMatchObject({ code: "purchase_dependency" });
  }, 30000);

  it("reconciles tombstoned actuals on restore without resurrecting purchase or consumption effects", async () => {
    const f = fixture(); const p = await f.send("product.save", productFields);
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 10 });
    const buy = { id: s.id, date: "2026-10-03", amount: 238, category: "groceries", store: "店" };
    await f.send("shopping.purchase", buy);
    const oldPurchase = await service.exportData(f.owner, now);
    await f.send("shopping.revert", { id: s.id });
    await service.restore(f.owner, oldPurchase, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(2);
    expect((await f.snapshot()).state.lifestyle.expenses).toHaveLength(0);
    await f.send("shopping.purchase", buy);
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(12);
    const repurchase = await service.exportData(f.owner, now);
    await service.restore(f.owner, repurchase, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(12);
    const m = await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    const oldMeal = await service.exportData(f.owner, now);
    await f.send("meal.delete", { id: m.id });
    await service.restore(f.owner, oldMeal, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(12);
    expect((await f.snapshot()).state.lifestyle.meals).toHaveLength(0);
  }, 30000);

  it("allows explicit correction after an observation while retaining its quantity and provenance", async () => {
    const f = fixture(); const p = await f.send("product.save", productFields);
    const m = await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    await f.send("product.save", { ...productFields, id: p.id, quantity: 1, name: "卵（訂正）" });
    expect((await f.snapshot()).state.lifestyle.stock_events.filter(e => e.kind === "adjust")).toHaveLength(1);
    await f.send("product.save", { ...productFields, id: p.id, quantity: 1, observe_stock: true });
    await expect(f.send("meal.revert", { id: m.id })).rejects.toMatchObject({ code: "stock_dependency" });
    await f.send("meal.save", { ...mealFields, id: m.id, status: "eaten", preserve_observed_stock: true, consumption: [{ product_id: p.id, quantity: 2 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(1);
    let bundle = await service.exportData(f.owner, now);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).resolves.toBeDefined();
    await f.send("meal.save", { ...mealFields, id: m.id, status: "eaten", preserve_observed_stock: true, consumption: [{ product_id: p.id, quantity: 3 }] });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(1);
    await f.send("meal.delete", { id: m.id, preserve_observed_stock: true });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(1);
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 1 });
    await f.send("shopping.purchase", { id: s.id, date: "2026-10-03", amount: 100, category: "groceries", store: "店" });
    await f.send("product.save", { ...productFields, id: p.id, quantity: 5, observe_stock: true });
    await f.send("shopping.revert", { id: s.id, preserve_observed_stock: true });
    expect((await f.snapshot()).state.lifestyle.products[0].quantity).toBe(5);
    expect((await f.snapshot()).state.lifestyle.expenses).toHaveLength(0);
    bundle = await service.exportData(f.owner, now);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).resolves.toBeDefined();
  }, 30000);

  it("rejects hash-valid backups whose actual quantities or movement provenance disagree", async () => {
    const f = fixture(); const p = await f.send("product.save", productFields);
    await f.send("meal.save", { ...mealFields, status: "eaten", consumption: [{ product_id: p.id, quantity: 1 }] });
    const original = await service.exportData(f.owner, now);
    for (const change of [
      (state: typeof original.state) => { state.lifestyle.meals[0].consumption[0].quantity = 100; },
      (state: typeof original.state) => { state.lifestyle.meals[0].status = "planned"; },
      (state: typeof original.state) => { state.lifestyle.stock_events[1].ref = randomUUID(); },
      (state: typeof original.state) => { state.lifestyle.stock_events[1].kind = "discard"; },
    ]) {
      const bad = structuredClone(original); change(bad.state); bad.manifest.sha256 = digest(bad.state);
      await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    }
  }, 30000);
});
