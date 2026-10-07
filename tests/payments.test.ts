import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import { accountBalance, emptyLifestyle, paymentIndex, spending } from "@/contracts/lifestyle";
import { allocatedAmount, matchableAmount, paymentProgress } from "@/contracts/payments";
import { normalizePayments, validatePayments } from "@/modules/application/payments";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-payment-tests-".repeat(3) });
const now = new Date("2026-10-05T03:00:00Z");
afterAll(() => store.close());
const actual = { title: "合成支払", date: "2026-10-04", amount: 1000, kind: "expense", category: "housing", store: "合成先", status: "paid", currency: "JPY", source: "synthetic receipt", confirmation: "confirmed", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: "housing", amount: 1000 }] };
const plan = { title: "合成予定", due_on: "2026-10-05", amount: 1000, kind: "expense", currency: "JPY", category: "housing", store: "合成先", source: "synthetic invoice" };
const meal = { title: "合成食事", date: "2026-10-04", slot: "lunch", source: "restaurant", status: "planned", nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" }, tags: [], consumption: [] };
function fixture() {
  const owner = randomUUID(), snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: object, version?: number, key = randomUUID()) => service.execute(owner, { kind, payload, expected_version: version ?? (await snapshot()).state.revision, operation_key: key }, now);
  const match = (plan_id: string, transaction_id: string, amount: number) => send("payment.match", { allocations: [{ plan_id, transaction_id, amount }] });
  return { owner, snapshot, send, match };
}

describe("separate payment obligations and net actual allocations on SQL", () => {
  it("settles a shortfall explicitly without fabricating money, survives restore, blocks mutation and reopens", async () => {
    const f = fixture(), p = await f.send("payment.plan.save", plan);
    const a = await f.send("transaction.save", { ...actual, amount: 980, allocations: [{ category: "housing", amount: 980 }] });
    await expect(f.send("payment.plan.settle", { id: p.id!, reason: "合成値引き", confirmed: true })).rejects.toMatchObject({ code: "payment_dependency" });
    await f.match(p.id!, a.id!, 980);
    const before = await f.snapshot(), payload = { id: p.id!, reason: "合成値引き", confirmed: true }, key = randomUUID();
    await expect(f.send("payment.plan.settle", { ...payload, confirmed: false })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.send("payment.plan.settle", { ...payload, reason: " " })).rejects.toMatchObject({ code: "invalid_input" });
    const result = await f.send("payment.plan.settle", payload, before.state.revision, key);
    expect(await f.send("payment.plan.settle", payload, before.state.revision, key)).toEqual(result);
    const after = await f.snapshot(), life = after.state.lifestyle, settled = life.payment_plans![0];
    expect(settled.settlement).toEqual({ reason: payload.reason, at: now.toISOString(), paid: 980, shortfall: 20 });
    expect(paymentProgress(life, settled)).toMatchObject({ state: "manually_settled", paid: 980, remaining: 0, total: 1000 });
    expect(life.expenses).toEqual(before.state.lifestyle.expenses); expect(life.payment_matches).toEqual(before.state.lifestyle.payment_matches);
    expect(spending(life, "2026-10")).toMatchObject({ total: 980, planned: 0 });
    for (const [kind, data] of [["payment.plan.save", { ...plan, id: p.id! }], ["payment.unmatch", { id: life.payment_matches![0].id }],
      ["payment.match", { allocations: [{ plan_id: p.id!, transaction_id: a.id!, amount: 1 }] }], ["payment.record", { plan_id: p.id!, amount: 1000, actual }],
      ["payment.plan.cancel", { id: p.id! }], ["payment.plan.settle", payload]] as const) {
      await expect(f.send(kind, data)).rejects.toMatchObject({ code: "payment_dependency" }); expect(await f.snapshot()).toEqual(after);
    }
    const bundle = await service.exportData(f.owner, now), target = randomUUID();
    await service.restore(target, bundle, randomUUID(), 0, now);
    expect((await service.snapshot(target, now)).state.lifestyle).toEqual(life);
    const bad = structuredClone(bundle); bad.state.lifestyle.payment_plans![0].settlement!.shortfall++; bad.manifest.sha256 = digest(bad.state);
    await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    await f.send("payment.plan.reopen", { id: p.id! });
    expect((await f.snapshot()).state.lifestyle.payment_plans![0].settlement).toBeUndefined();
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10").planned).toBe(20);
    await f.send("payment.unmatch", { id: life.payment_matches![0].id });
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle.payment_plans![0].settlement).toBeUndefined();
  }, 30000);
  it("requires reopening before a meal edit or confirmation changes its settled plan, while unchanged resubmissions still save", async () => {
    const f = fixture(), payment = { mode: "save", title: "合成食事予定", date: actual.date, amount: 1000, category: "dining", store: "" };
    const m = await f.send("meal.save", { ...meal, expense: payment });
    const planId = (await f.snapshot()).state.lifestyle.meals.find(x => x.id === m.id)!.payment_plan_id!;
    const a = await f.send("transaction.save", { ...actual, amount: 980, allocations: [{ category: "housing", amount: 980 }] });
    await f.match(planId, a.id!, 980);
    await f.send("payment.plan.settle", { id: planId, reason: "合成値引き", confirmed: true });
    const settled = await f.snapshot(), settlement = settled.state.lifestyle.payment_plans!.find(p => p.id === planId)!.settlement;
    for (const change of [{ title: "食事側で変更" }, { date: "2026-10-03" }, { amount: 990 }, { category: "convenience" }, { store: "合成別店" }]) {
      await expect(f.send("meal.save", { ...meal, id: m.id, expense: { ...payment, ...change } })).rejects.toMatchObject({ code: "payment_dependency" });
      expect(await f.snapshot()).toEqual(settled);
    }
    for (const [kind, data] of [["meal.confirm", { id: m.id }], ["meal.save", { ...meal, id: m.id, status: "eaten", expense: payment }]] as const) {
      await expect(f.send(kind, data)).rejects.toMatchObject({ code: "payment_dependency", message: "「合成食事予定」は手動精算済みです。既存実績へリンクするか、支出画面で予定を再開してから確定してください" });
      expect(await f.snapshot()).toEqual(settled);
    }
    await f.send("meal.save", { ...meal, id: m.id, title: "合成食事の訂正", expense: payment });
    const kept = (await f.snapshot()).state.lifestyle;
    expect(kept.meals.find(x => x.id === m.id)!.title).toBe("合成食事の訂正");
    expect(kept.payment_plans!.find(p => p.id === planId)).toMatchObject({ title: payment.title, due_on: payment.date, amount: 1000, settlement });
    await f.send("payment.plan.reopen", { id: planId });
    await f.send("meal.save", { ...meal, id: m.id, expense: { ...payment, title: "再開後の訂正" } });
    const reopened = (await f.snapshot()).state.lifestyle.payment_plans!.find(p => p.id === planId)!;
    expect(reopened.title).toBe("再開後の訂正"); expect(reopened.settlement).toBeUndefined();
  }, 30000);
  it("keeps many-to-many partial allocations separate from actual spending and recomputes unmatch", async () => {
    const f = fixture(), p = await f.send("payment.plan.save", plan), p2 = await f.send("payment.plan.save", { ...plan, amount: 500 });
    const e = await f.send("transaction.save", actual), e2 = await f.send("transaction.save", { ...actual, amount: 500, allocations: [{ category: "housing", amount: 500 }] });
    await f.send("payment.match", { allocations: [{ plan_id: p.id, transaction_id: e.id, amount: 600 }, { plan_id: p2.id, transaction_id: e.id, amount: 400 }, { plan_id: p.id, transaction_id: e2.id, amount: 400 }] });
    let life = (await f.snapshot()).state.lifestyle;
    expect(paymentProgress(life, life.payment_plans![0])).toMatchObject({ total: 1000, paid: 1000, remaining: 0, state: "settled" });
    expect(paymentProgress(life, life.payment_plans![1])).toMatchObject({ paid: 400, remaining: 100, state: "partial" });
    expect(spending(life, "2026-10")).toMatchObject({ total: 1500, planned: 100 });
    await f.send("payment.unmatch", { id: life.payment_matches![0].id });
    life = (await f.snapshot()).state.lifestyle;
    expect(paymentProgress(life, life.payment_plans![0])).toMatchObject({ paid: 400, remaining: 600 });
    expect(spending(life, "2026-10").total).toBe(1500);
  }, 30000);
  it("rejects wrong-kind, non-actual, signed/fractional, unknown-owner and excessive allocations without partial commits", async () => {
    const f = fixture(), p = await f.send("payment.plan.save", plan), e = await f.send("transaction.save", actual);
    const unconfirmed = await f.send("transaction.save", { ...actual, confirmation: "unconfirmed" }), income = await f.send("transaction.save", { ...actual, kind: "income" });
    const foreign = await fixture().send("payment.plan.save", plan);
    for (const row of [{ plan_id: p.id, transaction_id: e.id, amount: 1001 }, { plan_id: p.id, transaction_id: e.id, amount: -1 }, { plan_id: p.id, transaction_id: e.id, amount: 1.5 }, { plan_id: p.id, transaction_id: unconfirmed.id, amount: 1 }, { plan_id: p.id, transaction_id: income.id, amount: 1 }, { plan_id: foreign.id, transaction_id: e.id, amount: 1 }]) {
      const before = await f.snapshot();
      await expect(f.send("payment.match", { allocations: [{ plan_id: p.id, transaction_id: e.id, amount: 1 }, row] })).rejects.toBeDefined();
      expect(await f.snapshot()).toEqual(before);
    }
    for (const amount of [0, -1, 1.2]) await expect(f.send("payment.plan.save", { ...plan, amount })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.send("payment.plan.save", { ...plan, legacy_zero: true })).rejects.toMatchObject({ code: "invalid_input" });
  });
  it("revalidates linked refunds, original corrections, cancellation and deletion until explicit unmatch", async () => {
    const f = fixture(), p = await f.send("payment.plan.save", plan), e = await f.send("transaction.save", actual);
    await f.match(p.id!, e.id!, 800);
    const refund = { ...actual, kind: "refund", refund_of: e.id, amount: 200, allocations: [{ category: "housing", amount: 200 }] };
    const r = await f.send("transaction.save", refund);
    const unconfirmedRefund = await f.send("transaction.save", { ...refund, amount: 1, allocations: [{ category: "housing", amount: 1 }], confirmation: "unconfirmed" });
    const beforeConfirm = await f.snapshot(); await expect(f.send("transaction.confirm", { id: unconfirmedRefund.id })).rejects.toMatchObject({ code: "payment_dependency" }); expect(await f.snapshot()).toEqual(beforeConfirm);
    await f.send("transaction.cancel", { id: unconfirmedRefund.id });
    expect(matchableAmount((await f.snapshot()).state.lifestyle, (await f.snapshot()).state.lifestyle.expenses[0])).toBe(800);
    for (const [kind, payload] of [["transaction.save", { ...refund, id: r.id, amount: 201, allocations: [{ category: "housing", amount: 201 }] }], ["transaction.save", { ...actual, id: e.id, amount: 999, allocations: [{ category: "housing", amount: 999 }] }], ["transaction.save", { ...actual, id: e.id, confirmation: "unconfirmed" }], ["payment.plan.save", { ...plan, id: p.id, amount: 799 }], ["payment.plan.cancel", { id: p.id }], ["payment.plan.delete", { id: p.id }]]) {
      const before = await f.snapshot(); await expect(f.send(kind as string, payload as object)).rejects.toMatchObject({ code: "payment_dependency" }); expect(await f.snapshot()).toEqual(before);
    }
    await f.send("transaction.cancel", { id: r.id });
    await f.send("transaction.delete", { id: unconfirmedRefund.id });
    await f.send("payment.unmatch", { id: (await f.snapshot()).state.lifestyle.payment_matches![0].id });
    await f.send("transaction.save", { ...refund, id: r.id, refund_of: null });
    await f.send("transaction.cancel", { id: e.id }); await f.send("transaction.delete", { id: e.id });
    expect(paymentProgress((await f.snapshot()).state.lifestyle, (await f.snapshot()).state.lifestyle.payment_plans![0]).remaining).toBe(1000);
    await f.send("payment.plan.cancel", { id: p.id }); await f.send("payment.plan.reopen", { id: p.id }); await f.send("payment.plan.delete", { id: p.id });
  });
  it("creates explicit confirmed actual and match atomically, replays before stale checks and rolls back invalid second effect", async () => {
    const f = fixture(), p = await f.send("payment.plan.save", plan), revision = (await f.snapshot()).state.revision, key = randomUUID();
    const payload = { plan_id: p.id, amount: 1000, actual };
    const [one, two] = await Promise.all([f.send("payment.record", payload, revision, key), f.send("payment.record", payload, revision, key)]);
    expect(one).toEqual(two);
    await expect(f.send("payment.record", { ...payload, amount: 999, actual: { ...actual, amount: 999, allocations: [{ category: "housing", amount: 999 }] } }, revision, key)).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(f.send("payment.record", payload, revision)).rejects.toMatchObject({ code: "version_conflict" });
    const before = await f.snapshot(); await expect(f.send("payment.record", payload)).rejects.toMatchObject({ code: "payment_dependency" }); expect(await f.snapshot()).toEqual(before);
    const life = before.state.lifestyle; expect(life.expenses).toHaveLength(1); expect(life.payment_matches).toHaveLength(1); expect(spending(life, "2026-10")).toMatchObject({ total: 1000, planned: 0 });
    await expect(f.send("expense.pay", { id: p.id })).rejects.toMatchObject({ code: "payment_confirmation_required" });
  });
  it("rejects unequal new actual/allocation amounts before any state, revision or receipt mutation", async () => {
    const f = fixture(), p = await f.send("payment.plan.save", plan), before = await f.snapshot(), key = randomUUID(), revision = before.state.revision;
    for (const amount of [999, 1001]) {
      await expect(f.send("payment.record", { plan_id: p.id, amount, actual }, revision, key)).rejects.toMatchObject({ code: "invalid_input" });
      expect(await f.snapshot()).toEqual(before);
    }
    // Reusing the rejected operation key succeeds: parsing did not write a receipt.
    const payload = { plan_id: p.id, amount: 1000, actual }, result = await f.send("payment.record", payload, revision, key);
    expect(await f.send("payment.record", payload, revision, key)).toEqual(result);
    const life = (await f.snapshot()).state.lifestyle;
    expect(life.expenses).toHaveLength(1); expect(life.payment_matches).toHaveLength(1);
    expect(life.payment_matches![0].amount).toBe(life.expenses[0].amount);
  });
  it("validates a large synthetic ledger with consistent net refunds, matching totals and remaining aggregates", () => {
    const life = emptyLifestyle(), count = 10000;
    for (let i = 0; i < count; i++) {
      const id = `actual-${i}`, planId = `plan-${i}`;
      life.expenses.push({ id, version: 1, title: id, date: actual.date, amount: 1000, category: "housing", store: "", status: "paid", shopping_id: null, kind: "expense", currency: "JPY", confirmation: "confirmed" });
      life.expenses.push({ ...life.expenses[life.expenses.length - 1], id: `refund-${i}`, kind: "refund", refund_of: id, amount: 200 });
      life.expenses.push({ ...life.expenses[life.expenses.length - 1], id: `unconfirmed-refund-${i}`, confirmation: "unconfirmed", amount: 300 });
      life.payment_plans!.push({ id: planId, version: 1, title: planId, due_on: "2026-10-05", amount: 1000, kind: "expense", currency: "JPY", category: "housing", store: "", source: "synthetic", cancelled: false });
      for (const [part, amount] of [["a", 300], ["b", 500]] as const) life.payment_matches!.push({ id: `match-${i}-${part}`, version: 1, plan_id: planId, transaction_id: id, amount });
    }
    const index = paymentIndex(life);
    expect(() => validatePayments(life)).not.toThrow();
    for (const i of [0, 4999, 9999]) {
      const e = index.actuals.get(`actual-${i}`)!, p = life.payment_plans![i];
      expect(matchableAmount(life, e, index)).toBe(800); expect(allocatedAmount(life, e.id, index)).toBe(800);
      expect(paymentProgress(life, p, index)).toEqual(paymentProgress(life, p));
      expect(matchableAmount(life, e, index)).toBe(matchableAmount(life, e));
      expect(allocatedAmount(life, e.id, index)).toBe(allocatedAmount(life, e.id));
    }
    expect(spending(life, "2026-10")).toMatchObject({ total: count * 800, refunds: count * 200, planned: count * 200 });
    life.payment_matches![life.payment_matches!.length - 1].amount++;
    expect(() => validatePayments(life)).toThrow("actual-9999");
    life.payment_matches![life.payment_matches!.length - 1].amount--;
    life.expenses[life.expenses.length - 1].confirmation = "confirmed";
    expect(() => validatePayments(life, true)).toThrow("利用可能額が500円");
  });
  it("migrates large legacy planned sets with indexed references, stable identities and unchanged rejection semantics", () => {
    const life = emptyLifestyle(), count = 10000;
    for (let i = 0; i < count; i++) {
      const id = `legacy-${i}`, mealId = `meal-${i}`, managed = i % 2 === 0;
      life.expenses.push({ id, version: 3, title: id, date: actual.date, amount: 1000, category: "housing", store: "", status: "planned", shopping_id: null, meal_id: managed ? mealId : null });
      life.meals.push({ id: mealId, version: 2, date: actual.date, slot: "lunch", title: mealId, source: "restaurant", status: "planned", nutrition: { kcal: null, protein_g: null, vegetable_g: null, basis: "" }, tags: [], consumption: [], expense_id: id });
      life.shopping.push({ id: `shopping-${i}`, version: 1, product_id: `product-${i}`, quantity: 1, status: "needed", expense_id: id });
    }
    const duplicate = structuredClone(life); duplicate.expenses.push({ ...duplicate.expenses[0] }); expect(() => normalizePayments(duplicate)).toThrow("IDが重複");
    const ambiguous = structuredClone(life); ambiguous.meals.push({ ...ambiguous.meals[0], id: "another-meal" }); expect(() => normalizePayments(ambiguous)).toThrow("一意に復元できません");
    const purchased = structuredClone(life); purchased.shopping[count - 1].status = "purchased"; expect(() => normalizePayments(purchased)).toThrow("購入済み");
    normalizePayments(life); expect(() => validatePayments(life, true)).not.toThrow();
    expect(life.expenses).toHaveLength(0); expect(life.payment_plans).toHaveLength(count);
    for (const i of [0, 4999, 9999]) {
      expect(life.payment_plans![i]).toMatchObject({ id: `legacy-${i}`, version: 3, proposed_transaction: { amount: 1000, status: "unconfirmed_draft" } });
      expect(life.meals[i]).toMatchObject({ version: 3, expense_id: null, payment_plan_id: i % 2 === 0 ? `legacy-${i}` : null });
      expect(life.shopping[i]).toMatchObject({ version: 2, expense_id: null });
    }
    expect(spending(life, "2026-10")).toMatchObject({ total: 0, planned: count * 1000 });
    const preserved = structuredClone(life); normalizePayments(life); expect(life).toEqual(preserved);
  });
  it("serializes concurrent distinct allocations and excludes transfer plans/actuals from spend", async () => {
    const f = fixture(), a = await f.send("account.save", { name: "合成A", kind: "bank", currency: "JPY", opening_balance: 3000, source: "synthetic" }), b = await f.send("account.save", { name: "合成B", kind: "cash", currency: "JPY", opening_balance: 0, source: "synthetic" });
    const p = await f.send("payment.plan.save", { ...plan, kind: "transfer" });
    const e = await f.send("transaction.save", { ...actual, kind: "transfer", account_id: a.id, destination_account_id: b.id, allocations: [] });
    const revision = (await f.snapshot()).state.revision, payload = { allocations: [{ plan_id: p.id, transaction_id: e.id, amount: 600 }] };
    const outcomes = await Promise.allSettled([f.send("payment.match", payload, revision), f.send("payment.match", payload, revision)]);
    expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1); expect(outcomes.find(o => o.status === "rejected")).toMatchObject({ reason: { code: "version_conflict" } });
    const life = (await f.snapshot()).state.lifestyle; expect(spending(life, "2026-10")).toMatchObject({ total: 0, planned: 0 }); expect(accountBalance(life, life.accounts![0]).balance).toBe(2000); expect(accountBalance(life, life.accounts![1]).balance).toBe(1000);
  });
  it("migrates preserved-ID old planned and zero records after hash verification, keeps paid rows actual-only", async () => {
    const f = fixture(); await f.send("transaction.save", actual);
    const old = await service.exportData(f.owner, now), plannedId = randomUUID(), zeroId = randomUUID(), mealId = randomUUID();
    delete old.state.lifestyle.payment_plans; delete old.state.lifestyle.payment_matches;
    old.state.lifestyle.expenses.push({ id: plannedId, version: 4, date: plan.due_on, title: plan.title, amount: plan.amount, category: "housing", store: "", status: "planned", shopping_id: null, meal_id: mealId });
    old.state.lifestyle.expenses.push({ id: zeroId, version: 1, date: plan.due_on, title: "旧0円", amount: 0, category: "other", store: "", status: "planned", shopping_id: null });
    old.state.lifestyle.meals.push({ ...meal, status: "planned", slot: "lunch", source: "restaurant", id: mealId, version: 2, expense_id: plannedId });
    old.manifest.sha256 = digest(old.state);
    const target = randomUUID(); await service.restore(target, old, randomUUID(), 0, now);
    const migrated = (await service.snapshot(target, now)).state.lifestyle;
    expect(migrated.expenses).toHaveLength(1); expect(migrated.payment_plans!.map(p => p.id)).toEqual([plannedId, zeroId]); expect(migrated.meals[0]).toMatchObject({ expense_id: null, payment_plan_id: plannedId, version: 3 });
    expect(paymentProgress(migrated, migrated.payment_plans![1])).toMatchObject({ state: "legacy_zero", paid: 0, remaining: 0 });
    const roundtrip = await service.exportData(target, now), target2 = randomUUID(); await service.restore(target2, roundtrip, randomUUID(), 0, now); expect((await service.snapshot(target2, now)).state.lifestyle).toEqual(roundtrip.state.lifestyle);
    const bad = structuredClone(old); bad.state.lifestyle.expenses[1].amount++; await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    await service.execute(target, { kind: "payment.plan.save", payload: { ...plan, id: zeroId, amount: 10 }, expected_version: (await service.snapshot(target, now)).state.revision, operation_key: randomUUID() }, now);
    expect((await service.snapshot(target, now)).state.lifestyle.payment_plans!.find(p => p.id === zeroId)?.legacy_zero).toBeUndefined();
  });
  it("confirms planned meal actual+match once, preserves correction identity and requires unmatch before revert/refund/deletion", async () => {
    const f = fixture(), m = await f.send("meal.save", { ...meal, expense: { mode: "save", title: "合成食事代", date: actual.date, amount: 1000, category: "dining", store: "" } });
    let life = (await f.snapshot()).state.lifestyle; expect(life.expenses).toHaveLength(0); expect(life.meals[0].payment_plan_id).toBe(life.payment_plans![0].id);
    await f.send("meal.confirm", { id: m.id }); life = (await f.snapshot()).state.lifestyle; const id = life.meals[0].expense_id;
    await f.send("meal.save", { ...meal, id: m.id, status: "eaten", title: "食事訂正", expense: { mode: "save", title: "合成食事代", date: actual.date, amount: 1000, category: "dining", store: "訂正" } });
    expect((await f.snapshot()).state.lifestyle.meals[0].expense_id).toBe(id);
    const before = await f.snapshot(); await expect(f.send("meal.revert", { id: m.id })).rejects.toMatchObject({ code: "payment_dependency" }); expect(await f.snapshot()).toEqual(before);
    await expect(f.send("transaction.save", { ...actual, kind: "refund", refund_of: id, amount: 1, allocations: [{ category: "dining", amount: 1 }] })).rejects.toMatchObject({ code: "payment_dependency" });
    await expect(f.send("meal.delete", { id: m.id })).rejects.toMatchObject({ code: "payment_dependency" });
    await f.send("payment.unmatch", { id: before.state.lifestyle.payment_matches![0].id }); await f.send("meal.revert", { id: m.id });
    life = (await f.snapshot()).state.lifestyle; expect(life.expenses[0]).toMatchObject({ id, status: "cancelled", meal_id: null }); expect(life.payment_plans).toHaveLength(1); expect(spending(life, "2026-10")).toMatchObject({ total: 0, planned: 1000 });
  });
  it("exports/restore links, reapplies unmatch/plan/actual tombstones, preserves receipts and clears all payment state", async () => {
    const f = fixture(), p = await f.send("payment.plan.save", plan), key = randomUUID(), revision = (await f.snapshot()).state.revision, payload = { plan_id: p.id, amount: 1000, actual };
    const e = await f.send("payment.record", payload, revision, key), bundle = await service.exportData(f.owner, now);
    const other = randomUUID(); await service.restore(other, bundle, randomUUID(), 0, now); expect((await service.snapshot(other, now)).state.lifestyle).toEqual(bundle.state.lifestyle);
    const invalid = structuredClone(bundle); invalid.state.lifestyle.payment_matches![0].transaction_id = randomUUID(); invalid.manifest.sha256 = digest(invalid.state); await expect(service.restore(randomUUID(), invalid, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    await f.send("payment.unmatch", { id: bundle.state.lifestyle.payment_matches![0].id }); await f.send("payment.plan.delete", { id: p.id }); await f.send("transaction.delete", { id: e.id });
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now);
    expect((await f.snapshot()).state.lifestyle).toMatchObject({ payment_plans: [], payment_matches: [], expenses: [] }); expect(await f.send("payment.record", payload, revision, key)).toEqual(e);
    await f.send("data.clear", { confirmation: "DELETE" }); expect((await f.snapshot()).state.lifestyle).toMatchObject({ payment_plans: [], payment_matches: [], expenses: [] });
    const exported = JSON.stringify(await service.exportData(f.owner, now)); expect(exported).not.toContain("synthetic-payment-tests"); expect(exported).not.toContain("operations");
  });
  it("migrates old database once and detaches independent planned meal refs, rejects unknowable purchased actuals", async () => {
    const f = fixture(), id = randomUUID();
    await store.transact(f.owner, state => {
      delete state.lifestyle.payment_plans; delete state.lifestyle.payment_matches;
      state.lifestyle.expenses.push({ id, version: 2, title: "旧独立予定", date: "2026-10-04", amount: 1000, category: "housing", store: "", status: "planned", shopping_id: null });
      state.lifestyle.meals.push({ ...meal, status: "planned", slot: "lunch", source: "restaurant", id: randomUUID(), version: 1, expense_id: id });
    });
    const migrated = (await f.snapshot()).state.lifestyle;
    expect(migrated.payment_plans![0].id).toBe(id); expect(migrated.meals[0]).toMatchObject({ expense_id: null, payment_plan_id: null, version: 2 });
    expect((await f.snapshot()).state.lifestyle).toEqual(migrated);
    await f.send("meal.confirm", { id: migrated.meals[0].id }); expect((await f.snapshot()).state.lifestyle.expenses).toHaveLength(0);
    const bad = await service.exportData(f.owner, now);
    bad.state.lifestyle.expenses.push({ id: randomUUID(), version: 1, title: "不整合な旧購入", date: "2026-10-04", amount: 1, category: "other", store: "", status: "planned", shopping_id: randomUUID() });
    bad.manifest.sha256 = digest(bad.state);
    await expect(service.restore(randomUUID(), bad, randomUUID(), 0, now)).rejects.toMatchObject({ code: "payment_migration" });
  });
  it("keeps a migrated zero-cost meal editable/confirmable without inventing a zero payment", async () => {
    const f = fixture(), id = randomUUID(), mealId = randomUUID();
    await store.transact(f.owner, state => {
      state.lifestyle.expenses.push({ id, version: 1, title: "旧0円食事代", date: actual.date, amount: 0, category: "dining", store: "", status: "planned", shopping_id: null, meal_id: mealId });
      state.lifestyle.meals.push({ ...meal, status: "planned", slot: "lunch", source: "restaurant", id: mealId, version: 1, expense_id: id });
    });
    await f.snapshot();
    const payload = { ...meal, id: mealId, expense: { mode: "save", title: "旧0円食事代", date: actual.date, amount: 0, category: "dining", store: "" } };
    await f.send("meal.save", { ...payload, title: "予定名の訂正" }); await f.send("meal.save", { ...payload, status: "eaten" });
    let life = (await f.snapshot()).state.lifestyle; expect(life.expenses).toEqual([]); expect(life.payment_matches).toEqual([]); expect(life.payment_plans![0]).toMatchObject({ amount: 0, legacy_zero: true });
    await f.send("meal.revert", { id: mealId }); await f.send("meal.confirm", { id: mealId }); life = (await f.snapshot()).state.lifestyle; expect(life.expenses).toEqual([]); expect(life.payment_matches).toEqual([]);
    await expect(f.send("meal.save", { ...meal, expense: payload.expense })).rejects.toMatchObject({ code: "invalid_input" });
    const fresh = fixture(), zeroActual = await fresh.send("meal.save", { ...meal, status: "eaten", expense: payload.expense });
    await fresh.send("meal.revert", { id: zeroActual.id });
    const zeroReverted = (await fresh.snapshot()).state.lifestyle;
    expect(zeroReverted.payment_plans).toEqual([]); expect(zeroReverted.payment_matches).toEqual([]); expect(zeroReverted.expenses[0].status).toBe("cancelled");
  });
  it("preserves typed planned split/account/confirmation as unconfirmed reference metadata and clears deleted accounts across restore", async () => {
    const f = fixture(), a = await f.send("account.save", { name: "案の合成口座A", kind: "bank", currency: "JPY", opening_balance: 0, source: "synthetic" }), b = await f.send("account.save", { name: "案の合成口座B", kind: "bank", currency: "JPY", opening_balance: 0, source: "synthetic" });
    const expenseId = randomUUID(), transferId = randomUUID(), splits = [{ category: "groceries" as const, amount: 600 }, { category: "household" as const, amount: 400 }];
    await store.transact(f.owner, state => {
      state.lifestyle.expenses.push({ ...actual, id: expenseId, version: 3, kind: "expense", category: "groceries", status: "planned", currency: "JPY", confirmation: "unconfirmed", account_id: a.id!, allocations: splits, shopping_id: null });
      state.lifestyle.expenses.push({ ...actual, id: transferId, version: 2, kind: "transfer", category: "other", status: "planned", currency: "JPY", confirmation: "confirmed", account_id: a.id!, destination_account_id: b.id!, allocations: [], shopping_id: null });
    });
    let life = (await f.snapshot()).state.lifestyle;
    expect(life.expenses).toEqual([]); expect(life.payment_matches).toEqual([]); expect(spending(life, "2026-10")).toMatchObject({ total: 0, planned: 1000 }); expect(accountBalance(life, life.accounts![0]).movement).toBe(0);
    const p = life.payment_plans!.find(p => p.id === expenseId)!;
    expect(p.proposed_transaction).toMatchObject({ status: "unconfirmed_draft", amount: 1000, original_confirmation: "unconfirmed", account_id: a.id, destination_account_id: null, allocations: splits });
    expect(life.payment_plans!.find(p => p.id === transferId)!.proposed_transaction).toMatchObject({ kind: "transfer", original_confirmation: "confirmed", account_id: a.id, destination_account_id: b.id, allocations: [] });
    await f.send("payment.plan.save", { ...plan, id: expenseId, amount: 1500 }); expect((await f.snapshot()).state.lifestyle.payment_plans!.find(p => p.id === expenseId)!.proposed_transaction).toEqual(p.proposed_transaction);
    const bundle = await service.exportData(f.owner, now), target = randomUUID(); await service.restore(target, bundle, randomUUID(), 0, now); expect((await service.snapshot(target, now)).state.lifestyle).toEqual(bundle.state.lifestyle);
    await f.send("account.delete", { id: a.id }); life = (await f.snapshot()).state.lifestyle; expect(life.payment_plans!.every(p => p.proposed_transaction?.account_id === null)).toBe(true); expect(life.payment_plans!.find(p => p.id === transferId)!.proposed_transaction!.destination_account_id).toBe(b.id);
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now); life = (await f.snapshot()).state.lifestyle; expect(life.accounts!.some(v => v.id === a.id)).toBe(false); expect(life.payment_plans!.every(p => p.proposed_transaction?.account_id === null)).toBe(true);
    await f.send("account.delete", { id: b.id }); expect((await f.snapshot()).state.lifestyle.payment_plans!.find(p => p.id === transferId)!.proposed_transaction!.destination_account_id).toBeNull();
  });
  it("retains valid planned income/refund through migration/hash/export/restore and preserves explicit correction/confirmation", async () => {
    const f = fixture(), original = await f.send("transaction.save", actual), incomeId = randomUUID(), refundId = randomUUID();
    await store.transact(f.owner, state => {
      state.lifestyle.expenses.push({ ...actual, id: incomeId, version: 1, kind: "income", category: "housing", status: "planned", currency: "JPY", confirmation: "confirmed", shopping_id: null, allocations: [{ category: "housing", amount: 1000 }] });
      state.lifestyle.expenses.push({ ...actual, id: refundId, version: 1, kind: "refund", category: "housing", status: "planned", currency: "JPY", confirmation: "confirmed", refund_of: original.id!, amount: 200, allocations: [{ category: "housing", amount: 200 }], shopping_id: null });
    });
    const life = (await f.snapshot()).state.lifestyle; expect(life.expenses).toHaveLength(3); expect(life.payment_plans).toEqual([]); expect(spending(life, "2026-10")).toMatchObject({ total: 1000, income: 0, refunds: 0 });
    const bundle = await service.exportData(f.owner, now), target = randomUUID(); await service.restore(target, bundle, randomUUID(), 0, now); expect((await service.snapshot(target, now)).state.lifestyle).toEqual(bundle.state.lifestyle);
    const old = structuredClone(bundle); delete old.state.lifestyle.payment_plans; delete old.state.lifestyle.payment_matches; for (const m of old.state.lifestyle.meals) delete m.payment_plan_id; old.manifest.sha256 = digest(old.state); await service.restore(randomUUID(), old, randomUUID(), 0, now);
    await f.send("transaction.save", { ...actual, id: incomeId, kind: "income", status: "planned", title: "旧収入予定を訂正" }); await f.send("transaction.confirm", { id: incomeId }); await f.send("transaction.confirm", { id: refundId });
    expect(spending((await f.snapshot()).state.lifestyle, "2026-10")).toMatchObject({ total: 800, income: 1000, refunds: 200 });
  });
});
