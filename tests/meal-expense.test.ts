import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import { spending } from "@/contracts/lifestyle";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-meal-expense-".repeat(3) });
const now = new Date("2026-10-04T01:00:00Z");
afterAll(() => store.close());
const meal = { date: "2026-10-04", slot: "lunch", title: "合成定食", source: "restaurant", status: "eaten", tags: [], consumption: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" } };
const expense = { date: "2026-10-04", title: "合成昼食", amount: 800, category: "dining", store: "合成食堂" };
function fixture() {
  const owner = randomUUID();
  const snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: object, version?: number, key = randomUUID()) => service.execute(owner, { kind, payload, operation_key: key, expected_version: version ?? (await snapshot()).state.revision }, now);
  return { owner, snapshot, send };
}

describe("meal and expense confirmation on SQL", () => {
  it("atomically creates, replays, corrects, cancels and deletes a managed expense", async () => {
    const f = fixture(), revision = (await f.snapshot()).state.revision, key = randomUUID();
    const payload = { ...meal, expense: { mode: "save", ...expense } };
    const [first, replay] = await Promise.all([f.send("meal.save", payload, revision, key), f.send("meal.save", payload, revision, key)]);
    expect(first).toEqual(replay);
    let life = (await f.snapshot()).state.lifestyle;
    const expenseId = life.meals[0].expense_id;
    expect(life.expenses).toHaveLength(1); expect(life.expenses[0].meal_id).toBe(first.id);
    expect(spending(life, "2026-10").total).toBe(800);
    await expect(f.send("meal.save", payload, revision)).rejects.toMatchObject({ code: "version_conflict" });
    await expect(f.send("expense.delete", { id: expenseId })).rejects.toMatchObject({ code: "meal_link" });
    await expect(f.send("expense.save", { id: expenseId, ...expense, status: "planned" })).rejects.toMatchObject({ code: "meal_link" });
    await f.send("meal.save", { ...payload, id: first.id, expense: { mode: "save", ...expense, amount: 900 } });
    life = (await f.snapshot()).state.lifestyle;
    expect(life.expenses).toHaveLength(1); expect(life.expenses[0].id).toBe(expenseId);
    expect(spending(life, "2026-10").total).toBe(900);
    await f.send("meal.revert", { id: first.id });
    life = (await f.snapshot()).state.lifestyle;
    expect(spending(life, "2026-10")).toMatchObject({ total: 0, planned: 900 });
    await expect(f.send("expense.pay", { id: expenseId })).rejects.toMatchObject({ code: "payment_confirmation_required" });
    await f.send("meal.confirm", { id: first.id });
    const confirmedId = (await f.snapshot()).state.lifestyle.meals[0].expense_id;
    await expect(f.send("meal.delete", { id: first.id })).rejects.toMatchObject({ code: "payment_dependency" });
    await f.send("payment.unmatch", { id: (await f.snapshot()).state.lifestyle.payment_matches![0].id });
    await f.send("meal.delete", { id: first.id });
    const state = (await f.snapshot()).state;
    expect(state.lifestyle.meals).toHaveLength(0); expect(state.lifestyle.expenses[0]).toMatchObject({ id: expenseId, status: "cancelled", meal_id: null });
    expect(state.deleted_ids).toEqual(expect.arrayContaining([first.id, confirmedId]));
  }, 30000);

  it("allows unknown cost, late linking and independent payment; never duplicates an existing charge", async () => {
    const f = fixture();
    const m = await f.send("meal.save", meal);
    expect((await f.snapshot()).state.lifestyle.expenses).toHaveLength(0);
    const p = await f.send("expense.save", { ...expense, status: "planned" });
    const e = await f.send("payment.record", { plan_id: p.id, amount: expense.amount, actual: { ...expense, status: "paid", kind: "expense", currency: "JPY", source: "synthetic", confirmation: "confirmed", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: "dining", amount: expense.amount }] } });
    await f.send("meal.save", { ...meal, id: m.id, expense: { mode: "link", id: e.id } });
    await expect(f.send("meal.save", { ...meal, expense: { mode: "link", id: e.id } })).rejects.toMatchObject({ code: "meal_link" });
    await f.send("meal.revert", { id: m.id });
    let life = (await f.snapshot()).state.lifestyle;
    expect(life.expenses).toHaveLength(1); expect(spending(life, "2026-10").total).toBe(800);
    await f.send("meal.delete", { id: m.id });
    life = (await f.snapshot()).state.lifestyle;
    expect(life.expenses[0]).toMatchObject({ id: e.id, status: "paid", meal_id: null });
  });

  it("retains a detached managed expense and clears links when independent expenses or purchases are removed", async () => {
    const f = fixture();
    const m = await f.send("meal.save", { ...meal, expense: { mode: "save", ...expense, amount: 0 } });
    let life = (await f.snapshot()).state.lifestyle;
    const e = life.expenses[0];
    expect(e.amount).toBe(0);
    await f.send("meal.save", { ...meal, id: m.id, expense: { mode: "none" } });
    expect((await f.snapshot()).state.lifestyle.expenses[0].meal_id).toBeNull();
    await f.send("meal.save", { ...meal, id: m.id, expense: { mode: "link", id: e.id } });
    await f.send("expense.delete", { id: e.id });
    expect((await f.snapshot()).state.lifestyle.meals[0].expense_id).toBeNull();
    const p = await f.send("product.save", { name: "合成パン", unit: "個", quantity: 0, expiry: null, threshold: 0 });
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 1 });
    await f.send("shopping.purchase", { id: s.id, date: expense.date, amount: expense.amount, category: expense.category, store: expense.store });
    life = (await f.snapshot()).state.lifestyle;
    await f.send("meal.save", { ...meal, id: m.id, expense: { mode: "link", id: life.shopping[0].expense_id } });
    await f.send("shopping.revert", { id: s.id });
    life = (await f.snapshot()).state.lifestyle;
    expect(life.meals[0].expense_id).toBeNull(); expect(life.expenses).toHaveLength(0);
  });

  it("rolls back an expense created before a failing stock consumption, including its operation receipt", async () => {
    const f = fixture();
    const p = await f.send("product.save", { name: "合成食材", unit: "個", quantity: 0, expiry: null, threshold: 0 });
    const before = await f.snapshot(), key = randomUUID();
    const payload = { ...meal, consumption: [{ product_id: p.id, quantity: 1 }], expense: { mode: "save", ...expense } };
    await expect(f.send("meal.save", payload, before.state.revision, key)).rejects.toMatchObject({ code: "stock_conflict" });
    expect(await f.snapshot()).toEqual(before);
    await f.send("product.save", { id: p.id, name: "合成食材", unit: "個", quantity: 1, expiry: null, threshold: 0 });
    await f.send("meal.save", payload, undefined, key);
    expect((await f.snapshot()).state.lifestyle.expenses).toHaveLength(1);
  });

  it("rejects concurrent distinct confirmations, stale links and future managed payments", async () => {
    const f = fixture(), revision = (await f.snapshot()).state.revision;
    const payload = { ...meal, expense: { mode: "save", ...expense } };
    const results = await Promise.allSettled([f.send("meal.save", payload, revision), f.send("meal.save", payload, revision)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "version_conflict" } });
    const before = await f.snapshot();
    await expect(f.send("meal.save", { ...payload, expense: { mode: "save", ...expense, date: "2026-10-05" } })).rejects.toMatchObject({ code: "invalid_input" });
    expect(await f.snapshot()).toEqual(before);
    const plan = await f.send("meal.save", { ...meal, status: "planned", expense: { mode: "save", ...expense, date: "2026-10-05" } });
    const planned = await f.snapshot();
    await expect(f.send("meal.confirm", { id: plan.id })).rejects.toMatchObject({ code: "invalid_input" });
    expect(await f.snapshot()).toEqual(planned);
  });

  it("roundtrips links, rejects malformed links, and reapplies deletion tombstones to old backups", async () => {
    const f = fixture();
    const m = await f.send("meal.save", { ...meal, expense: { mode: "save", ...expense } });
    const bundle = await service.exportData(f.owner, now);
    const restored = randomUUID();
    await service.restore(restored, bundle, randomUUID(), 0, now);
    expect((await service.snapshot(restored, now)).state.lifestyle).toEqual(bundle.state.lifestyle);
    for (const mutate of [
      (b: typeof bundle) => { b.state.lifestyle.meals[0].expense_id = randomUUID(); },
      (b: typeof bundle) => { b.state.lifestyle.expenses[0].meal_id = randomUUID(); },
      (b: typeof bundle) => { b.state.lifestyle.expenses[0].status = "planned"; },
      (b: typeof bundle) => { b.state.lifestyle.meals.push({ ...b.state.lifestyle.meals[0], id: randomUUID() }); },
    ]) {
      const bad = structuredClone(bundle); mutate(bad); bad.manifest.sha256 = digest(bad.state);
      await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    }
    await f.send("meal.delete", { id: m.id });
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle).toMatchObject({ meals: [], expenses: [] });
    const independent = fixture();
    const e = await independent.send("expense.save", { ...expense, status: "paid" });
    await independent.send("meal.save", { ...meal, expense: { mode: "link", id: e.id } });
    const older = await service.exportData(independent.owner, now);
    await independent.send("expense.delete", { id: e.id });
    await service.restore(independent.owner, older, randomUUID(), (await independent.snapshot()).state.revision, now);
    expect((await independent.snapshot()).state.lifestyle.meals[0].expense_id).toBeNull();
  });

  it("migrates old DB and JSON link fields after verifying the original hash", async () => {
    const f = fixture();
    await f.send("meal.save", meal); await f.send("expense.save", { ...expense, status: "paid" });
    await store.transact(f.owner, state => {
      delete state.lifestyle.meals[0].expense_id; delete state.lifestyle.expenses[0].meal_id;
    });
    const state = (await f.snapshot()).state;
    expect(state.lifestyle.meals[0].expense_id).toBeNull(); expect(state.lifestyle.expenses[0].meal_id).toBeNull();
    const old = await service.exportData(f.owner, now);
    delete old.state.lifestyle.meals[0].expense_id; delete old.state.lifestyle.expenses[0].meal_id;
    old.manifest.sha256 = digest(old.state);
    const target = randomUUID();
    await service.restore(target, old, randomUUID(), 0, now);
    expect((await service.snapshot(target, now)).state.lifestyle.meals[0].expense_id).toBeNull();
    const changed = structuredClone(old); changed.state.lifestyle.meals[0].expense_id = randomUUID();
    await expect(service.restore(randomUUID(), changed, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
  });

  it("preserves a detached charge when restoring a backup from before its meal was deleted", async () => {
    const f = fixture();
    const m = await f.send("meal.save", { ...meal, expense: { mode: "save", ...expense } });
    const older = await service.exportData(f.owner, now);
    const expenseId = older.state.lifestyle.expenses[0].id;
    await f.send("meal.save", { ...meal, id: m.id, expense: { mode: "none" } });
    await f.send("meal.delete", { id: m.id });
    await service.restore(f.owner, older, randomUUID(), (await f.snapshot()).state.revision, now);
    const life = (await f.snapshot()).state.lifestyle;
    expect(life.meals).toHaveLength(0);
    expect(life.expenses[0]).toMatchObject({ id: expenseId, meal_id: null, status: "paid" });
    expect(spending(life, "2026-10").total).toBe(800);
  });
});
