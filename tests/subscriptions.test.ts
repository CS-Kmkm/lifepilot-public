import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest, validateExport } from "@/modules/application/lifecycle";
import { subscriptionBill, type SubscriptionTerms } from "@/contracts/subscriptions";
import { spending } from "@/contracts/lifestyle";

const store = new EmbeddedPostgresStore(), service = new ApplicationService(store, { credentialSecret: "synthetic-subscription-tests-".repeat(3) });
const now = new Date("2026-10-06T23:30:00Z"); // Already October 7 in JST.
afterAll(() => store.close());
const terms: SubscriptionTerms = { name: "合成年額サービス", contract_state: "active", management_state: "active", billing_on: "2026-10-07", renewal_on: "2027-10-07", notice_on: "2026-10-20", ends_on: null, amount: 12000, currency: "JPY", interval: "annual", evidence: "合成契約", confirmed_on: "2026-10-07" };
function fixture() {
  const owner = randomUUID(), snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: object, revision?: number, key = randomUUID()) => service.execute(owner, { kind, payload, expected_version: revision ?? (await snapshot()).state.revision, operation_key: key }, now);
  const create = async (t = terms) => (await send("subscription.save", { terms: t, reason: "合成入力" })).id!;
  const confirm = (id: string) => send("subscription.bill.confirm", { id, evidence: "合成請求書", confirmed_on: "2026-10-07" });
  return { owner, snapshot, send, create, confirm };
}
describe("subscription contracts integrated with SQL payment/task/lifecycle aggregates", () => {
  it("keeps unknown, zero and foreign bills reference-only, validates evidence and local confirmation dates", async () => {
    const f = fixture();
    for (const t of [{ ...terms, amount: null }, { ...terms, amount: 0 }, { ...terms, currency: "USD", amount: 9.99 }, { ...terms, billing_on: null }]) { const id = await f.create(t); await f.confirm(id); }
    const state = (await f.snapshot()).state;
    expect(state.lifestyle.payment_plans).toEqual([]); expect(state.lifestyle.expenses).toEqual([]);
    expect(state.lifestyle.subscriptions?.map(s => s.terms.amount)).toEqual([null, 0, 9.99, 12000]);
    await expect(f.create({ ...terms, evidence: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(f.create({ ...terms, confirmed_on: "2026-10-08" })).rejects.toMatchObject({ code: "subscription_dependency" });
    const a = await f.create({ ...terms, contract_state: "unknown", confirmed_on: null, evidence: "" }); expect(a).toBeTruthy();
  });
  it("serializes concurrent confirms and replay, preserves cycle identity on correction and rejects matched reductions atomically", async () => {
    const f = fixture(), id = await f.create(), before = await f.snapshot(), key = randomUUID();
    const payload = { id, evidence: "合成請求書", confirmed_on: "2026-10-07" };
    const replies = await Promise.allSettled([f.send("subscription.bill.confirm", payload, before.state.revision, key), f.send("subscription.bill.confirm", payload, before.state.revision, key)]);
    expect(replies.every(r => r.status === "fulfilled")).toBe(true);
    await f.confirm(id); let state = (await f.snapshot()).state, s = state.lifestyle.subscriptions![0], plan = state.lifestyle.payment_plans![0];
    const cycleId = s.cycle.id; expect(state.lifestyle.payment_plans).toHaveLength(1); expect(spending(state.lifestyle, "2026-10").planned).toBe(12000); expect(spending(state.lifestyle, "2026-10").total).toBe(0);
    await f.send("subscription.save", { id, terms: { ...terms, amount: 13000, billing_on: "2026-10-08" }, reason: "請求訂正" });
    state = (await f.snapshot()).state; expect(state.lifestyle.subscriptions![0].cycle.id).toBe(cycleId); expect(state.lifestyle.payment_plans![0]).toMatchObject({ id: plan.id, amount: 13000, due_on: "2026-10-08" });
    const actual = await f.send("transaction.save", { title: "合成支払", date: "2026-10-07", amount: 6000, kind: "expense", category: "other", store: "", status: "paid", currency: "JPY", source: "synthetic", confirmation: "confirmed", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: "other", amount: 6000 }] });
    await f.send("payment.match", { allocations: [{ plan_id: plan.id, transaction_id: actual.id, amount: 6000 }] });
    const matched = (await f.snapshot()).state;
    expect(subscriptionBill(matched.lifestyle, matched.lifestyle.subscriptions![0]).state).toBe("partial");
    await expect(f.send("subscription.save", { id, terms: { ...terms, amount: 5000 }, reason: "無効減額" })).rejects.toMatchObject({ code: "payment_dependency" });
    expect((await f.snapshot()).state).toEqual(matched);
    await expect(f.send("subscription.bill.cancel", { id, reason: "取消" })).rejects.toMatchObject({ code: "subscription_dependency" });
    await expect(f.send("subscription.bill.next", { id, terms, reason: "次回" })).rejects.toMatchObject({ code: "subscription_dependency" });
    await expect(f.send("payment.plan.save", { id: plan.id, title: "直接編集", due_on: terms.billing_on, amount: 13000, kind: "expense", currency: "JPY", category: "other", store: "", source: "synthetic" })).rejects.toMatchObject({ code: "subscription_dependency" });
    await f.send("subscription.save", { id, terms: { ...terms, amount: 13000, billing_on: "2026-10-08", contract_state: "ended", management_state: "retired" }, reason: "終了確認" });
    state = (await f.snapshot()).state; expect(subscriptionBill(state.lifestyle, state.lifestyle.subscriptions![0]).state).toBe("partial");
    s = state.lifestyle.subscriptions![0]; plan = state.lifestyle.payment_plans![0]; expect(s.terms.contract_state).toBe("ended"); expect(plan.cancelled).toBe(false);
  });
  it("archives explicit next bills without recurring forecasts and safely corrects cancelled bills to reference information", async () => {
    const f = fixture(), id = await f.create(); await f.confirm(id);
    const cycle = (await f.snapshot()).state.lifestyle.subscriptions![0].cycle.id;
    await f.send("subscription.bill.cancel", { id, reason: "合成取消" });
    await f.send("subscription.save", { id, terms: { ...terms, currency: "USD", amount: 0 }, reason: "参照訂正" });
    let state = (await f.snapshot()).state;
    expect(state.lifestyle.subscriptions![0].cycle.id).toBe(cycle); expect(state.lifestyle.subscriptions![0].detached_plans).toHaveLength(1); expect(state.lifestyle.payment_plans![0].cancelled).toBe(true);
    const retainedPlanId = state.lifestyle.payment_plans![0].id;
    await expect(f.send("payment.plan.reopen", { id: retainedPlanId })).rejects.toMatchObject({ code: "subscription_dependency" });
    await f.send("subscription.save", { id, terms, reason: "JPYへ戻す" }); await f.confirm(id);
    state = (await f.snapshot()).state; expect(state.lifestyle.payment_plans).toHaveLength(1); expect(state.lifestyle.subscriptions![0].cycle.plan_id).toBe(retainedPlanId); expect(state.lifestyle.subscriptions![0].cycle.id).toBe(cycle);
    await f.send("subscription.bill.next", { id, terms: { ...terms, billing_on: "2027-10-07" }, reason: "別請求" });
    await f.confirm(id); state = (await f.snapshot()).state;
    const archivedBackup = await service.exportData(f.owner, now);
    const archivedCycle = archivedBackup.state.lifestyle.subscriptions![0].previous_cycles[0].cycle;
    // This reference-only archived cycle has no plan; test a linked archived cycle separately below.
    expect(archivedCycle.id).toBe(cycle);
    expect(state.lifestyle.subscriptions![0].previous_cycles[0].cycle.id).toBe(cycle); expect(state.lifestyle.payment_plans).toHaveLength(2); expect(state.lifestyle.subscriptions![0].cycle.id).not.toBe(cycle);
  });
  it("rejects rehashed archived confirmation corruption and serializes different-key confirmation", async () => {
    const f = fixture(), id = await f.create(), before = (await f.snapshot()).state;
    const results = await Promise.allSettled([f.send("subscription.bill.confirm", { id, evidence: "A", confirmed_on: "2026-10-07" }, before.revision), f.send("subscription.bill.confirm", { id, evidence: "B", confirmed_on: "2026-10-07" }, before.revision)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1); expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    await f.send("subscription.bill.cancel", { id, reason: "取消" });
    await f.send("subscription.bill.next", { id, terms: { ...terms, billing_on: "2027-10-07" }, reason: "次回" });
    const backup = await service.exportData(f.owner, now), bad = structuredClone(backup), c = bad.state.lifestyle.subscriptions![0].previous_cycles[0].cycle;
    c.confirmed = false; c.evidence = ""; c.confirmed_on = null; bad.manifest.sha256 = digest(bad.state);
    expect(() => validateExport(bad)).toThrow();
    const historicalPlan = backup.state.lifestyle.payment_plans![0];
    await f.send("payment.plan.save", { id: historicalPlan.id, title: historicalPlan.title, due_on: "2026-10-09", amount: 11000, kind: "expense", currency: "JPY", category: "other", store: "", source: "合成旧請求訂正" });
    const current = (await f.snapshot()).state.lifestyle.subscriptions![0]; expect(current.previous_cycles[0].terms).toMatchObject({ amount: 11000, billing_on: "2026-10-09" }); expect(current.events.at(-1)!.reason).toContain("以前の請求予定");
    expect(validateExport(await service.exportData(f.owner, now))).toBeTruthy();
  });
  it("uses common preparation tasks, prevents undo dangling references, and preserves tombstones in restore/export", async () => {
    const f = fixture(), id = await f.create(); await f.confirm(id);
    const prep = await f.send("subscription.prepare", { id }); await f.send("subscription.prepare", { id });
    let state = (await f.snapshot()).state; expect(state.tasks).toHaveLength(1); expect(state.tasks[0].deadline).toEqual({ kind: "date", value: terms.notice_on });
    const journal = state.journal.find(e => e.kind === "subscription.prepare")!;
    await expect(f.send("action.undo", { id: journal.id })).rejects.toMatchObject({ code: "undo_dependency" });
    await f.send("task.complete", { id: prep.id }, state.tasks[0].version); state = (await f.snapshot()).state;
    expect(state.lifestyle.subscriptions![0].terms.contract_state).toBe("active");
    await f.send("subscription.save", { id, terms: { ...terms, management_state: "paused", notice_on: "2026-10-25" }, reason: "休止" });
    expect((await f.snapshot()).state.tasks[0].deadline).toEqual({ kind: "date", value: "2026-10-20" });
    const backup = await service.exportData(f.owner, now); expect(validateExport(backup).state.lifestyle.subscriptions).toHaveLength(1);
    const tampered = structuredClone(backup); tampered.state.lifestyle.subscriptions![0].terms.amount = 2;
    expect(() => validateExport(tampered)).toThrow(); tampered.manifest.sha256 = digest(tampered.state); expect(() => validateExport(tampered)).toThrow();
    await f.send("task.delete", { id: prep.id }, state.tasks[0].version); state = (await f.snapshot()).state;
    const exported = await service.exportData(f.owner, now); expect(exported.state.lifestyle.subscriptions![0].preparation_task_id).toBeNull();
    expect((await service.exportData(f.owner, now)).manifest.sha256).toBe(exported.manifest.sha256);
    await f.send("task.purge", { id: prep.id }, state.tasks[0].version);
    state = (await f.snapshot()).state; expect(state.lifestyle.subscriptions![0].preparation_task_id).toBeNull();
    await service.restore(f.owner, backup, randomUUID(), state.revision, now);
    state = (await f.snapshot()).state; expect(state.tasks).toHaveLength(0); expect(state.lifestyle.subscriptions![0].preparation_task_id).toBeNull();
    await f.send("subscription.delete", { id, confirmation: "DELETE" }); state = (await f.snapshot()).state;
    expect(state.lifestyle.payment_plans).toHaveLength(1); expect(state.lifestyle.subscriptions).toHaveLength(0);
    await service.restore(f.owner, backup, randomUUID(), state.revision, now); expect((await f.snapshot()).state.lifestyle.subscriptions).toHaveLength(0);
    const legacy = await service.exportData(f.owner, now); delete legacy.state.lifestyle.subscriptions; legacy.manifest.sha256 = digest(legacy.state);
    expect(validateExport(legacy).state.lifestyle.subscriptions).toEqual([]);
    await f.send("data.clear", { confirmation: "DELETE" }); expect((await f.snapshot()).state.lifestyle.subscriptions).toEqual([]);
  });
});
