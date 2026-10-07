import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import { accountBalance, spending } from "@/contracts/lifestyle";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-finance-test-secret-".repeat(3) });
const now = new Date("2026-10-05T03:00:00Z");
afterAll(() => store.close());
const base = { title: "合成取引", date: "2026-10-04", amount: 1200, category: "other", store: "合成店", status: "paid", kind: "expense", currency: "JPY", source: "manual", confirmation: "confirmed", account_id: null, destination_account_id: null, refund_of: null,
  allocations: [{ category: "groceries", amount: 900 }, { category: "household", amount: 300 }] };
function fixture() {
  const owner = randomUUID();
  const snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: object, version?: number, key = randomUUID()) => service.execute(owner, { kind, payload, operation_key: key, expected_version: version ?? (await snapshot()).state.revision }, now);
  const account = (name: string, opening_balance: number | null = null) => send("account.save", { name, kind: "bank", currency: "JPY", opening_balance, source: "synthetic opening statement" });
  return { owner, snapshot, send, account };
}

describe("canonical finance ledger on SQL", () => {
  it("caps linked confirmed refunds atomically across edits, confirmations, concurrent requests and restore", async () => {
    const f = fixture(), original = await f.send("transaction.save", base);
    const refund = (amount: number, confirmation = "confirmed", status = "paid") => ({ ...base, kind: "refund", refund_of: original.id, amount, allocations: [{ category: "other", amount }], confirmation, status });
    const first = await f.send("transaction.save", refund(700));
    const draft = await f.send("transaction.save", refund(600, "unconfirmed"));
    await f.send("transaction.save", refund(600, "confirmed", "cancelled"));
    let before = await f.snapshot();
    for (const [kind, payload] of [
      ["transaction.save", refund(501)], ["transaction.confirm", { id: draft.id }],
      ["transaction.save", { ...base, id: original.id, amount: 699, allocations: [{ category: "other", amount: 699 }] }],
      ["transaction.save", { ...refund(1201), id: first.id }],
    ] as const) {
      await expect(f.send(kind, payload)).rejects.toMatchObject({ code: "finance_reference" });
      expect(await f.snapshot()).toEqual(before);
    }
    const revision = before.state.revision;
    const outcomes = await Promise.allSettled([f.send("transaction.save", refund(300), revision), f.send("transaction.save", refund(300), revision)]);
    expect(outcomes.filter(r => r.status === "fulfilled")).toHaveLength(1);
    await f.send("transaction.save", refund(200));
    before = await f.snapshot();
    await expect(f.send("transaction.save", refund(1))).rejects.toMatchObject({ code: "finance_reference" });
    expect(await f.snapshot()).toEqual(before);
    const bundle = await service.exportData(f.owner, now), bad = structuredClone(bundle);
    const confirmed = bad.state.lifestyle.expenses.find(e => e.id === first.id)!;
    confirmed.amount++; confirmed.allocations = [{ category: "other", amount: confirmed.amount }]; bad.manifest.sha256 = digest(bad.state);
    await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    await service.restore(randomUUID(), bundle, randomUUID(), 0, now);
    await f.send("transaction.save", { ...refund(1300), refund_of: null });
  }, 30000);
  it("detaches an independent cancelled expense without blocking unrelated meal corrections", async () => {
    const f = fixture();
    const expense = await f.send("transaction.save", base);
    const meal = { date: base.date, title: "取消リンクの食事", slot: "lunch", source: "restaurant", status: "eaten", tags: [], consumption: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" } };
    const created = await f.send("meal.save", { ...meal, expense: { mode: "link", id: expense.id } });
    await f.send("transaction.cancel", { id: expense.id });
    expect((await f.snapshot()).state.lifestyle.meals[0].expense_id).toBeNull();
    await f.send("meal.save", { ...meal, id: created.id, title: "食事だけを訂正", expense: { mode: "none" } });
    await f.send("transaction.save", { ...base, id: expense.id });
    await f.send("meal.save", { ...meal, id: created.id, expense: { mode: "link", id: expense.id } });
    await f.send("transaction.save", { ...base, id: expense.id, status: "cancelled" });
    const state = (await f.snapshot()).state;
    expect(state.lifestyle.meals[0].expense_id).toBeNull();
    expect(spending(state.lifestyle, "2026-10").total).toBe(0);
  }, 30000);
  it("rejects positive typed expense corrections to zero while preserving existing zero records", async () => {
    const f = fixture(), expense = await f.send("transaction.save", base);
    const zero = { ...base, amount: 0, allocations: [{ category: "other", amount: 0 }] };
    const before = await f.snapshot();
    await expect(f.send("transaction.save", { ...zero, id: expense.id })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.send("expense.save", { date: base.date, title: base.title, amount: 0, category: "other", store: "", status: "paid", id: expense.id })).rejects.toMatchObject({ code: "invalid_input" });
    expect(await f.snapshot()).toEqual(before);
    const legacy = await f.send("expense.save", { date: base.date, title: "従来の0円記録", amount: 0, category: "other", store: "", status: "paid" });
    await f.send("transaction.save", { ...zero, id: legacy.id, title: "0円記録の訂正" });
    expect((await f.snapshot()).state.lifestyle.expenses.find(e => e.id === legacy.id)?.amount).toBe(0);
  });
  it("derives exact split spending, refund-date net spend, income and two-sided transfers without duplicate counting", async () => {
    const f = fixture(), a = await f.account("合成銀行", 5000), b = await f.account("合成現金");
    const expense = await f.send("transaction.save", { ...base, account_id: a.id });
    await f.send("transaction.save", { ...base, kind: "income", amount: 300000, account_id: a.id, allocations: [{ category: "other", amount: 300000 }] });
    await f.send("transaction.save", { ...base, kind: "refund", date: "2026-10-05", amount: 200, refund_of: expense.id, account_id: a.id, allocations: [{ category: "groceries", amount: 200 }] });
    await f.send("transaction.save", { ...base, kind: "transfer", amount: 10000, account_id: a.id, destination_account_id: b.id, allocations: [] });
    await f.send("transaction.save", { ...base, status: "planned", amount: 777, allocations: [{ category: "groceries", amount: 777 }] });
    await f.send("transaction.save", { ...base, confirmation: "unconfirmed", account_id: a.id });
    await f.send("transaction.save", { ...base, status: "cancelled", account_id: a.id });
    const life = (await f.snapshot()).state.lifestyle, summary = spending(life, "2026-10");
    expect(summary).toMatchObject({ gross: 1200, refunds: 200, total: 1000, food: 700, income: 300000, net: 299000, planned: 777, categories: { groceries: 700, household: 300 } });
    expect(accountBalance(life, life.accounts![0])).toEqual({ movement: 289000, balance: 294000 });
    expect(accountBalance(life, life.accounts![1])).toEqual({ movement: 10000, balance: null });
    expect(life.expenses).toHaveLength(6); expect(life.payment_plans).toHaveLength(1);
    const january = await f.send("transaction.save", { ...base, date: "2026-09-30", amount: 1, allocations: [{ category: "groceries", amount: 1 }] });
    await f.send("transaction.save", { ...base, kind: "refund", refund_of: january.id, amount: 1, allocations: [{ category: "groceries", amount: 1 }] });
    const after = (await f.snapshot()).state.lifestyle;
    expect(spending(after, "2026-09").total).toBe(1);
    expect(spending(after, "2026-10").total).toBe(999);
  }, 30000);

  it("rejects sign/rounding, non-JPY, exact split mismatches and invalid transfer accounts atomically", async () => {
    const f = fixture(), a = await f.account("合成銀行");
    for (const payload of [
      { ...base, amount: -1 }, { ...base, amount: 1.2 }, { ...base, amount: 0 }, { ...base, currency: "USD" }, { ...base, source: " " },
      { ...base, allocations: [{ category: "groceries", amount: 1199 }] }, { ...base, allocations: [{ category: "groceries", amount: 1200.1 }] },
      { ...base, account_id: randomUUID() }, { ...base, kind: "transfer", account_id: a.id, destination_account_id: a.id, allocations: [] },
      { ...base, kind: "transfer", account_id: a.id, allocations: [] }, { ...base, destination_account_id: a.id },
      { ...base, date: "2026-10-06" },
    ]) {
      const before = await f.snapshot();
      await expect(f.send("transaction.save", payload)).rejects.toBeDefined();
      expect(await f.snapshot()).toEqual(before);
    }
  });

  it("validates refund provenance and protects original correction/cancel/delete plus managed deletions", async () => {
    const f = fixture();
    const e = await f.send("transaction.save", base);
    const income = await f.send("transaction.save", { ...base, kind: "income" });
    for (const payload of [{ ...base, kind: "refund", refund_of: randomUUID() }, { ...base, kind: "refund", refund_of: income.id }, { ...base, kind: "refund", refund_of: e.id, date: "2026-10-03" }]) await expect(f.send("transaction.save", payload)).rejects.toMatchObject({ code: "finance_reference" });
    const refund = await f.send("transaction.save", { ...base, kind: "refund", refund_of: e.id });
    for (const kind of ["transaction.cancel", "transaction.delete", "expense.delete"]) await expect(f.send(kind, { id: e.id })).rejects.toMatchObject({ code: "refund_dependency" });
    await expect(f.send("transaction.save", { ...base, id: e.id, kind: "income" })).rejects.toMatchObject({ code: "finance_reference" });
    await expect(f.send("expense.save", { id: e.id, date: base.date, title: base.title, amount: 1200, category: "other", store: "", status: "planned" })).rejects.toMatchObject({ code: "payment_dependency" });
    const meal = { date: base.date, title: "合成食事", slot: "lunch", source: "restaurant", status: "eaten", tags: [], consumption: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" } };
    await expect(f.send("meal.save", { ...meal, expense: { mode: "link", id: income.id } })).rejects.toMatchObject({ code: "meal_link" });
    const managed = await f.send("meal.save", { ...meal, expense: { mode: "save", title: base.title, date: base.date, amount: 600, category: "dining", store: "" } });
    const managedId = (await f.snapshot()).state.lifestyle.meals.find(m => m.id === managed.id)!.expense_id;
    await f.send("transaction.save", { ...base, kind: "refund", refund_of: managedId, amount: 600, allocations: [{ category: "dining", amount: 600 }] });
    const before = await f.snapshot();
    await expect(f.send("meal.delete", { id: managed.id })).rejects.toMatchObject({ code: "refund_dependency" });
    await expect(f.send("meal.revert", { id: managed.id })).rejects.toMatchObject({ code: "refund_dependency" });
    expect(await f.snapshot()).toEqual(before);
    await f.send("transaction.save", { ...base, id: refund.id, kind: "refund", refund_of: null });
    await f.send("transaction.cancel", { id: e.id });
    expect((await f.snapshot()).state.lifestyle.expenses.find(t => t.id === e.id)?.status).toBe("cancelled");
  });

  it("replays before stale checks, conflicts on changed payload, rolls back failed operations, and protects account refs", async () => {
    const f = fixture(), a = await f.account("合成銀行", 0), b = await f.account("合成現金", -100);
    const revision = (await f.snapshot()).state.revision, key = randomUUID(), payload = { ...base, account_id: a.id };
    const [one, two] = await Promise.all([f.send("transaction.save", payload, revision, key), f.send("transaction.save", payload, revision, key)]);
    expect(one).toEqual(two);
    await expect(f.send("transaction.save", { ...payload, title: "別内容" }, revision, key)).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(f.send("transaction.save", { ...payload, id: one.id }, revision)).rejects.toMatchObject({ code: "version_conflict" });
    await expect(f.send("account.delete", { id: a.id })).rejects.toMatchObject({ code: "account_dependency" });
    const before = await f.snapshot(), failedKey = randomUUID();
    await expect(f.send("transaction.save", { ...base, kind: "transfer", account_id: a.id, destination_account_id: a.id, allocations: [] }, before.state.revision, failedKey)).rejects.toBeDefined();
    expect(await f.snapshot()).toEqual(before);
    const transfer = await f.send("transaction.save", { ...base, kind: "transfer", account_id: a.id, destination_account_id: b.id, allocations: [] }, undefined, failedKey);
    await expect(f.send("account.delete", { id: b.id })).rejects.toMatchObject({ code: "account_dependency" });
    await f.send("transaction.cancel", { id: transfer.id });
    await expect(f.send("account.delete", { id: b.id })).rejects.toMatchObject({ code: "account_dependency" });
    await f.send("transaction.delete", { id: transfer.id });
    await f.send("transaction.save", { ...payload, id: one.id, account_id: null });
    await f.send("account.delete", { id: a.id });
    await f.send("account.delete", { id: b.id });
    expect((await f.snapshot()).state.lifestyle.accounts).toEqual([]);
  });

  it("confirmation/cancel/correction immediately changes actuals; stale concurrent edits commit once", async () => {
    const f = fixture(), a = await f.account("合成銀行", 0);
    const e = await f.send("transaction.save", { ...base, account_id: a.id, confirmation: "unconfirmed" });
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10").total).toBe(0);
    await f.send("transaction.confirm", { id: e.id });
    const revision = (await f.snapshot()).state.revision;
    const results = await Promise.allSettled([f.send("transaction.save", { ...base, id: e.id, account_id: a.id, amount: 901, allocations: [{ category: "groceries", amount: 901 }] }, revision), f.send("transaction.cancel", { id: e.id }, revision)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "version_conflict" } });
    const life = (await f.snapshot()).state.lifestyle;
    expect(spending(life, "2026-10").total).toBe(901);
    expect(accountBalance(life, life.accounts![0]).balance).toBe(-901);
    await f.send("transaction.cancel", { id: e.id });
    expect(accountBalance((await f.snapshot()).state.lifestyle, life.accounts![0]).balance).toBe(0);
    await expect(f.send("transaction.save", { ...base, id: e.id, status: "planned", account_id: a.id })).rejects.toMatchObject({ code: "payment_dependency" });
    await f.send("transaction.save", { ...base, status: "planned", account_id: a.id });
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10").planned).toBe(1200);
    await f.send("transaction.save", { ...base, id: e.id, account_id: a.id });
    await f.send("transaction.delete", { id: e.id });
    expect((await f.snapshot()).state.deleted_ids).toContain(e.id);
  });

  it("preserves managed expense identity/metadata/splits through meal edits and protects refunded shopping reversals", async () => {
    const f = fixture(), account = await f.account("合成口座", 0);
    const meal = { date: base.date, title: "合成食事", slot: "lunch", source: "restaurant", status: "eaten", tags: [], consumption: [], nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" } };
    const payment = { mode: "save", title: base.title, date: base.date, amount: 1200, category: "groceries", store: "" };
    const m = await f.send("meal.save", { ...meal, expense: payment });
    let life = (await f.snapshot()).state.lifestyle;
    const id = life.meals[0].expense_id;
    await f.send("transaction.save", { ...base, id, category: "groceries", account_id: account.id, source: "合成レシート" });
    await f.send("meal.save", { ...meal, id: m.id, title: "訂正済み食事", expense: payment });
    life = (await f.snapshot()).state.lifestyle;
    expect(life.expenses[0]).toMatchObject({ id, account_id: account.id, source: "合成レシート", allocations: base.allocations });
    expect(spending(life, "2026-10").food).toBe(900);
    await f.send("meal.revert", { id: m.id });
    expect(accountBalance((await f.snapshot()).state.lifestyle, life.accounts![0]).balance).toBe(0);
    await f.send("meal.confirm", { id: m.id });
    const p = await f.send("product.save", { name: "合成食材", unit: "個", quantity: 0, threshold: 0, expiry: null });
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 1 });
    await f.send("shopping.purchase", { id: s.id, date: base.date, amount: 1200, category: "groceries", store: "" });
    life = (await f.snapshot()).state.lifestyle;
    const purchased = life.shopping.find(i => i.id === s.id)!.expense_id;
    await f.send("transaction.save", { ...base, kind: "refund", refund_of: purchased });
    const before = await f.snapshot();
    await expect(f.send("shopping.revert", { id: s.id })).rejects.toMatchObject({ code: "refund_dependency" });
    expect(await f.snapshot()).toEqual(before);
    await expect(f.send("transaction.save", { ...base, id: purchased, kind: "income" })).rejects.toMatchObject({ code: "purchase_link" });
    const currentId = (await f.snapshot()).state.lifestyle.meals.find(v => v.id === m.id)!.expense_id;
    await expect(f.send("transaction.save", { ...base, id: currentId, kind: "income" })).rejects.toMatchObject({ code: "meal_link" });
  });

  it("migrates legacy DB/JSON after hash verification and roundtrips new data, tombstones and clear", async () => {
    const f = fixture(), a = await f.account("合成口座", null);
    const e = await f.send("expense.save", { date: base.date, title: base.title, amount: 0, category: "other", store: "", status: "paid" });
    await store.transact(f.owner, s => {
      delete s.lifestyle.accounts;
      const t = s.lifestyle.expenses[0]; delete t.kind; delete t.currency; delete t.source; delete t.confirmation; delete t.account_id; delete t.destination_account_id; delete t.refund_of; delete t.allocations;
    });
    const migrated = (await f.snapshot()).state.lifestyle;
    expect(migrated.accounts).toEqual([]); expect(migrated.expenses[0]).toMatchObject({ id: e.id, amount: 0, kind: "expense", currency: "JPY", source: "manual", confirmation: "confirmed", allocations: [{ category: "other", amount: 0 }] });
    const old = await service.exportData(f.owner, now);
    delete old.state.lifestyle.accounts;
    const t = old.state.lifestyle.expenses[0]; delete t.kind; delete t.currency; delete t.source; delete t.confirmation; delete t.account_id; delete t.destination_account_id; delete t.refund_of; delete t.allocations;
    old.manifest.sha256 = digest(old.state);
    const target = randomUUID(); await service.restore(target, old, randomUUID(), 0, now);
    expect((await service.snapshot(target, now)).state.lifestyle.expenses[0].kind).toBe("expense");
    const bad = structuredClone(old); bad.state.lifestyle.expenses[0].amount = 1;
    await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    const account = await f.account("新合成口座", 123);
    await f.send("transaction.save", { ...base, id: e.id, amount: 1200, account_id: account.id });
    const refund = await f.send("transaction.save", { ...base, kind: "refund", refund_of: e.id, account_id: account.id });
    const bundle = await service.exportData(f.owner, now), restored = randomUUID();
    await service.restore(restored, bundle, randomUUID(), 0, now);
    expect((await service.snapshot(restored, now)).state.lifestyle).toEqual(bundle.state.lifestyle);
    const malformed = structuredClone(bundle); malformed.state.lifestyle.expenses[0].allocations![0].amount++;
    malformed.manifest.sha256 = digest(malformed.state);
    await expect(service.restore(randomUUID(), malformed, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    const partial = structuredClone(bundle); delete partial.state.lifestyle.expenses[0].currency;
    partial.manifest.sha256 = digest(partial.state);
    await expect(service.restore(randomUUID(), partial, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    await f.send("transaction.save", { ...base, id: refund.id, kind: "refund", account_id: null });
    await f.send("transaction.delete", { id: e.id });
    await f.send("account.delete", { id: account.id });
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now);
    const life = (await f.snapshot()).state.lifestyle;
    expect(life.accounts).toEqual([]); expect(life.expenses).toHaveLength(1); expect(life.expenses[0]).toMatchObject({ id: refund.id, account_id: null, refund_of: null });
    await f.send("data.clear", { confirmation: "DELETE" });
    expect((await f.snapshot()).state.lifestyle).toMatchObject({ accounts: [], expenses: [] });
    expect(a.id).toBeDefined();
  });
});
