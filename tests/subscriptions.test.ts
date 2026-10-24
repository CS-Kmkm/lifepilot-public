import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest, validateExport } from "@/modules/application/lifecycle";
import { amountPending, needsBillDecision, unresolvedCycles, estimateCheckedReason, planCategory, paymentKinds, estimatedDates, estimateReason, nextCycleSuggestion, referenceAmount, shiftByMonths, subscriptionAttention, subscriptionBill, subscriptionTotals, type Subscription, type SubscriptionTerms } from "@/contracts/subscriptions";
import { spending } from "@/contracts/lifestyle";
import { searchDomains, searchRecords } from "@/contracts/review";

const store = new EmbeddedPostgresStore(), service = new ApplicationService(store, { credentialSecret: "synthetic-subscription-tests-".repeat(3) });
const now = new Date("2026-10-06T23:30:00Z"); // Already October 7 in JST.
// The embedded engine starts in the constructor; wait for it here (a read writes nothing) so its startup is not charged to the first test.
beforeAll(() => store.read(randomUUID()), 60_000);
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
  it("plans nothing for unknown, zero and foreign bills, keeps a confirmed unknown JPY bill amount-pending, and validates evidence and local dates", async () => {
    const f = fixture();
    for (const t of [{ ...terms, amount: null }, { ...terms, amount: 0 }, { ...terms, currency: "USD", amount: 9.99 }, { ...terms, billing_on: null }]) { const id = await f.create(t); await f.confirm(id); }
    const state = (await f.snapshot()).state;
    expect(state.lifestyle.payment_plans).toEqual([]); expect(state.lifestyle.expenses).toEqual([]);
    expect(state.lifestyle.subscriptions?.map(s => s.terms.amount)).toEqual([null, 0, 9.99, 12000]);
    // Only the dated JPY bill whose amount is unknown stays unresolved; 0, foreign and undated bills are references.
    expect(state.lifestyle.subscriptions?.map(s => amountPending(s))).toEqual([true, false, false, false]);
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
    // The next cycle must move the billing date forward (2026-10-07 is before the corrected 2026-10-08).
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
  it("advances to the next cycle in one command without marking paid or reference-only bills cancelled", async () => {
    const f = fixture(), usd = await f.create({ ...terms, currency: "USD", amount: 9.99, interval: "monthly" }); await f.confirm(usd);
    await f.send("subscription.bill.next", { id: usd, terms: { ...terms, currency: "USD", amount: 10.49, interval: "monthly", billing_on: "2026-11-07" }, reason: "翌月", confirmation: { evidence: "カード明細", confirmed_on: "2026-10-07" } });
    let state = (await f.snapshot()).state, s = state.lifestyle.subscriptions![0];
    expect(s.previous_cycles[0].cycle).toMatchObject({ cancelled: false, confirmed: true }); expect(s.cycle).toMatchObject({ confirmed: true, evidence: "カード明細", plan_id: null }); expect(state.lifestyle.payment_plans).toEqual([]);
    const jpy = await f.create({ ...terms, interval: "monthly", amount: 1000 }); await f.confirm(jpy);
    const first = (await f.snapshot()).state.lifestyle.payment_plans![0];
    const before = (await f.snapshot()).state;
    await expect(f.send("subscription.bill.next", { id: jpy, terms: { ...terms, interval: "monthly", amount: 1000, billing_on: "2026-11-07" }, reason: "翌月", confirmation: { evidence: "請求書", confirmed_on: "2026-10-08" } })).rejects.toMatchObject({ code: "subscription_dependency" });
    expect((await f.snapshot()).state).toEqual(before);
    await f.send("subscription.bill.next", { id: jpy, terms: { ...terms, interval: "monthly", amount: 1200, billing_on: "2026-11-07" }, reason: "翌月", confirmation: { evidence: "請求書", confirmed_on: "2026-10-07" } });
    state = (await f.snapshot()).state; s = state.lifestyle.subscriptions!.find(v => v.id === jpy)!;
    const plans = state.lifestyle.payment_plans!;
    expect(plans.map(p => [p.due_on, p.amount, p.cancelled])).toEqual([["2026-10-07", 1000, false], ["2026-11-07", 1200, false]]);
    expect(s.previous_cycles[0].cycle.plan_id).toBe(first.id); expect(s.cycle.plan_id).toBe(plans[1].id);
    await expect(f.send("subscription.bill.next", { id: jpy, terms: { ...terms, interval: "monthly", amount: 1200, billing_on: "2026-11-07" }, reason: "同日" })).rejects.toMatchObject({ code: "subscription_dependency" });
    await expect(f.send("subscription.save", { id: jpy, terms: { ...terms, interval: "monthly", amount: 1200, billing_on: "2026-10-01" }, reason: "前の回より前" })).rejects.toMatchObject({ code: "subscription_dependency" });
    await expect(f.send("payment.plan.save", { id: first.id, title: first.title, due_on: "2026-12-01", amount: 1000, kind: "expense", currency: "JPY", category: "other", store: "", source: "合成" })).rejects.toMatchObject({ code: "subscription_dependency" });
    const unconfirmed = await f.create({ ...terms, contract_state: "unknown", evidence: "", confirmed_on: null, interval: "monthly", amount: 980 });
    await f.send("subscription.bill.next", { id: unconfirmed, terms: { ...terms, contract_state: "unknown", evidence: "", confirmed_on: null, interval: "monthly", amount: 980, billing_on: "2026-11-07" }, reason: "未確認のまま" });
    expect(unresolvedCycles((await f.snapshot()).state.lifestyle.subscriptions!.find(s => s.id === unconfirmed)!)).toHaveLength(2);
    const unknownDate = await f.create({ ...terms, billing_on: null, amount: null });
    await expect(f.send("subscription.bill.next", { id: unknownDate, terms: { ...terms, billing_on: null, amount: null }, reason: "日付なし" })).rejects.toMatchObject({ code: "subscription_dependency" });
  });
  it("reopens a plan-less cancelled cycle on confirmation and refreshes evidence when a linked bill is corrected", async () => {
    const f = fixture(), id = await f.create({ ...terms, amount: null });
    await f.send("subscription.bill.cancel", { id, reason: "誤操作" });
    await f.send("subscription.save", { id, terms, reason: "金額判明" }); await f.confirm(id);
    let state = (await f.snapshot()).state;
    expect(state.lifestyle.payment_plans![0].cancelled).toBe(false); expect(subscriptionBill(state.lifestyle, state.lifestyle.subscriptions![0]).state).toBe("open");
    await f.send("subscription.save", { id, terms: { ...terms, name: "改名サービス", amount: 15000 }, reason: "値上げ通知メール" });
    state = (await f.snapshot()).state;
    expect(state.lifestyle.subscriptions![0].cycle).toMatchObject({ confirmed: true, evidence: "条件訂正で確認: 値上げ通知メール", confirmed_on: "2026-10-07" });
    expect(state.lifestyle.payment_plans![0]).toMatchObject({ amount: 15000, store: "改名サービス", title: "改名サービス・次回請求", source: "条件訂正で確認: 値上げ通知メール" });
  });
});
describe("subscription planning helpers", () => {
  const base = (t: Partial<SubscriptionTerms>, previous: string[] = []): Subscription => ({ id: randomUUID(), version: 1, terms: { ...terms, ...t }, cycle: { id: randomUUID(), plan_id: null, confirmed: false, cancelled: false, evidence: "", confirmed_on: null }, preparation_task_id: null, events: [], detached_plans: [],
    previous_cycles: previous.map(billing_on => ({ cycle: { id: randomUUID(), plan_id: null, confirmed: false, cancelled: false, evidence: "", confirmed_on: null }, terms: { ...terms, ...t, billing_on } })) });
  it("suggests the next date by interval without drifting after month-end clamping", () => {
    expect(shiftByMonths("2026-01-31", 1)).toBe("2026-02-28"); expect(shiftByMonths("2028-02-29", 12)).toBe("2029-02-28"); expect(shiftByMonths("2026-11-30", 3)).toBe("2027-02-28");
    expect(nextCycleSuggestion(base({ interval: "bimonthly", billing_on: "2026-10-10" })).billing_on).toBe("2026-12-10");
    expect(nextCycleSuggestion(base({ interval: "semiannual", billing_on: "2026-10-10" })).billing_on).toBe("2027-04-10");
    expect(nextCycleSuggestion(base({ interval: "quarterly", billing_on: "2027-02-28" }, ["2026-08-31", "2026-11-30"])).billing_on).toBe("2027-05-31");
    expect(nextCycleSuggestion(base({ interval: "monthly", billing_on: "2026-02-28" }, ["2026-01-30"])).billing_on).toBe("2026-03-30");
    expect(nextCycleSuggestion(base({ interval: "monthly", billing_on: "2026-02-28" }, ["2026-01-31"])).billing_on).toBe("2026-03-31");
    // Monthly bills with a later annual renewal: only past dates get an estimate, and nothing shifts on its own.
    expect(nextCycleSuggestion(base({ interval: "monthly", billing_on: "2026-12-15", notice_on: "2026-12-14", renewal_on: "2027-03-01" }))).toEqual({ billing_on: "2027-01-15", estimates: { notice_on: "2027-01-14", renewal_on: null } });
    expect(nextCycleSuggestion(base({ interval: "monthly", billing_on: "2026-04-28" }, ["2026-03-31"])).billing_on).toBe("2026-05-28");
    expect(nextCycleSuggestion(base({ interval: "unknown", billing_on: "2026-12-15", notice_on: "2026-12-01" }))).toEqual({ billing_on: null, estimates: { renewal_on: null, notice_on: null } });
  });
  it("keeps an opted-in estimate marked until the date changes or the owner records checking it", () => {
    const s = base({ notice_on: "2026-10-01", renewal_on: "2027-10-07" }), at = "2026-10-07T00:00:00.000Z";
    const push = (reason: string, t: Partial<SubscriptionTerms>) => s.events.push({ id: randomUUID(), at, kind: "save", reason, terms: { ...(s.events.at(-1)?.terms ?? s.terms), ...t } });
    push("合成入力", {}); expect(estimatedDates(s)).toEqual({ renewal_on: false, notice_on: false });
    push(`次の請求回へ進める（2026-11-07）${estimateReason(["notice_on"])}`, { notice_on: "2026-11-01", billing_on: "2026-11-07" });
    expect(estimatedDates(s)).toEqual({ renewal_on: false, notice_on: true });
    push("次回1請求の根拠を確認", {}); expect(estimatedDates(s).notice_on).toBe(true);
    push(`合成確認${estimateCheckedReason(["notice_on"])}`, {}); expect(estimatedDates(s).notice_on).toBe(false);
    push(`次の請求回へ進める（2026-12-07）${estimateReason(["renewal_on", "notice_on"])}`, { notice_on: "2026-12-01", renewal_on: "2027-11-07" });
    expect(estimatedDates(s)).toEqual({ renewal_on: true, notice_on: true });
    s.terms = s.events.at(-1)!.terms; const life = { subscriptions: [s] } as Parameters<typeof subscriptionTotals>[0];
    expect(subscriptionAttention(life, [], "2026-12-03").find(i => i.kind === "notice_overdue")!.message).toContain("2026-12-01（請求間隔からの推定） を2日過ぎ");
    push("合成訂正", { notice_on: "2026-12-05" }); expect(estimatedDates(s)).toEqual({ renewal_on: true, notice_on: false });
  });
  it("lists due notices and bills, and totals JPY monthly equivalents without converting foreign currency", () => {
    const life = { subscriptions: [
      base({ name: "A", interval: "monthly", amount: 1000, billing_on: "2026-10-05", notice_on: null }),
      base({ name: "B", interval: "annual", amount: 12000, billing_on: "2026-10-10", notice_on: "2026-10-12" }),
      base({ name: "C", interval: "monthly", currency: "USD", amount: 9.99, billing_on: "2026-12-01", notice_on: null }),
      base({ name: "D", interval: "monthly", amount: 500, contract_state: "ended", billing_on: "2026-10-01" }),
      base({ name: "E", interval: "other", amount: 300, billing_on: null, notice_on: "2026-10-09", contract_state: "cancellation_requested" }),
    ] } as Parameters<typeof subscriptionTotals>[0];
    // An ended contract's unconfirmed final bill is still an unresolved obligation.
    expect(subscriptionAttention(life, [], "2026-10-07").map(i => [i.name, i.kind])).toEqual([["D", "confirm"], ["A", "confirm"], ["B", "confirm"], ["B", "notice"]]);
    life.subscriptions![0].cycle.confirmed = true; life.subscriptions![1].cycle.cancelled = true;
    expect(subscriptionAttention(life, [], "2026-10-07").map(i => [i.name, i.kind])).toEqual([["D", "confirm"], ["A", "advance"], ["B", "notice"]]);
    // A passed deadline stays listed separately until a request/end is recorded; it never ends the contract by itself.
    life.subscriptions![1].terms.notice_on = "2026-10-05";
    const overdue = subscriptionAttention(life, [], "2026-10-08").find(i => i.name === "B")!;
    expect(overdue).toMatchObject({ kind: "notice_overdue", on: "2026-10-05" }); expect(overdue.message).toContain("3日過ぎ");
    expect(life.subscriptions![1].terms.contract_state).toBe("active");
    for (const contract_state of ["cancellation_requested", "ending", "ended"] as const) { life.subscriptions![1].terms.contract_state = contract_state; expect(subscriptionAttention(life, [], "2026-10-08").some(i => i.name === "B" && i.kind.startsWith("notice"))).toBe(false); }
    life.subscriptions![1].terms = { ...life.subscriptions![1].terms, contract_state: "active", management_state: "paused" };
    expect(subscriptionAttention(life, [], "2026-10-08").some(i => i.name === "B" && i.kind === "notice_overdue")).toBe(true);
    life.subscriptions![1].terms.management_state = "active";
    expect(subscriptionTotals(life)).toEqual({ fixed: 2000, variable_reference: 0, excluded: ["E"], foreign: ["C 9.99 USD（毎月）"] });
  });
  it("keeps variable payments as references: latest confirmed amount only, separate from fixed estimates", () => {
    const water = base({ name: "水道", kind: "utilities", variable: true, interval: "bimonthly", amount: null, billing_on: "2026-12-10" }, ["2026-10-10"]);
    expect(referenceAmount(water)).toBeNull();
    water.previous_cycles[0].cycle.confirmed = true; water.previous_cycles[0].terms.amount = 8000;
    expect(referenceAmount(water)).toEqual({ amount: 8000, billing_on: "2026-10-10" });
    const rent = base({ name: "家賃", kind: "housing", interval: "monthly", amount: 80000 });
    const unconfirmed = base({ name: "電気", kind: "utilities", variable: true, interval: "monthly", amount: 5000 });
    expect(subscriptionTotals({ subscriptions: [water, rent, unconfirmed] } as Parameters<typeof subscriptionTotals>[0])).toEqual({ fixed: 80000, variable_reference: 4000, excluded: ["電気"], foreign: [] });
    // A cycle whose linked plan was cancelled in the expense screen is not a reference either.
    const plan = { id: randomUUID(), version: 1, title: "水道・次回請求", due_on: "2026-10-10", amount: 8000, kind: "expense", currency: "JPY", category: "housing", store: "水道", source: "検針票", cancelled: true };
    water.previous_cycles[0].cycle.plan_id = plan.id;
    expect(referenceAmount(water, { payment_plans: [plan] } as unknown as Parameters<typeof subscriptionTotals>[0])).toBeNull();
    expect(referenceAmount(water, { payment_plans: [{ ...plan, cancelled: false }] } as unknown as Parameters<typeof subscriptionTotals>[0])).toEqual({ amount: 8000, billing_on: "2026-10-10" });
    water.previous_cycles[0].cycle.plan_id = null;
    water.previous_cycles[0].cycle.cancelled = true; expect(referenceAmount(water)).toBeNull();
    const past = base({ name: "ガス", kind: "utilities", variable: true, interval: "monthly", amount: null, billing_on: "2026-10-01", notice_on: null });
    expect(subscriptionAttention({ subscriptions: [past] } as Parameters<typeof subscriptionTotals>[0], [], "2026-10-07").map(i => i.kind)).toEqual(["confirm"]);
  });
});
describe("recurring payments of other kinds", () => {
  it("confirms a variable utility bill with its statement amount and maps housing kinds to the housing category", async () => {
    const f = fixture(), utility = { ...terms, name: "合成電気", kind: "utilities" as const, variable: true, interval: "monthly" as const, amount: null };
    const id = await f.create(utility);
    await expect(f.send("subscription.bill.confirm", { id, evidence: "検針票", confirmed_on: "2026-10-07", amount: 8123.5 })).rejects.toMatchObject({ code: "subscription_dependency" });
    await f.send("subscription.bill.confirm", { id, evidence: "検針票", confirmed_on: "2026-10-07", amount: 8123 });
    let state = (await f.snapshot()).state, s = state.lifestyle.subscriptions![0];
    expect(s.terms.amount).toBe(8123); expect(s.events.at(-1)!.terms.amount).toBe(8123);
    expect(state.lifestyle.payment_plans![0]).toMatchObject({ amount: 8123, category: "housing" });
    await expect(f.send("subscription.bill.confirm", { id, evidence: "再確認", confirmed_on: "2026-10-07", amount: 9000 })).rejects.toMatchObject({ code: "subscription_dependency" });
    await f.send("subscription.save", { id, terms: { ...utility, amount: 8123, kind: "telecom" }, reason: "種類の訂正" });
    state = (await f.snapshot()).state; expect(state.lifestyle.payment_plans![0].category).toBe("other");
    await f.send("subscription.bill.next", { id, terms: { ...utility, kind: "telecom", billing_on: "2026-11-07" }, reason: "翌月" });
    s = (await f.snapshot()).state.lifestyle.subscriptions![0]; expect(s.terms.amount).toBeNull(); expect(s.cycle.plan_id).toBeNull();
    // The unconfirmed amount will remain in the queue even when the owner advances.
    expect(needsBillDecision(s)).toBe(true);
    // Omitted kind/variable keep the saved values. A provisional amount typed before the statement is never planned:
    // confirming without an amount records that the bill exists and leaves its amount pending.
    const { kind: _kind, variable: _variable, ...older } = { ...utility, billing_on: "2026-11-07", amount: 500 };
    await f.send("subscription.save", { id, terms: older, reason: "旧クライアント" });
    const plans = (await f.snapshot()).state.lifestyle.payment_plans!.length;
    await f.send("subscription.bill.confirm", { id, evidence: "検針票未着", confirmed_on: "2026-10-07" });
    state = (await f.snapshot()).state; s = state.lifestyle.subscriptions![0];
    expect(s.terms).toMatchObject({ kind: "telecom", variable: true, amount: null }); expect(s.cycle).toMatchObject({ confirmed: true, plan_id: null });
    expect(state.lifestyle.payment_plans).toHaveLength(plans); expect(s.events.at(-1)!.terms.amount).toBeNull();
    // Amount pending stays unresolved in the queue; creating later cycles does not erase it.
    expect(amountPending(s)).toBe(true); expect(subscriptionBill(state.lifestyle, s).state).toBe("amount_pending");
    expect(subscriptionAttention(state.lifestyle, state.tasks, "2026-11-08").find(i => i.id === id && i.kind === "confirm")).toMatchObject({ message: expect.stringContaining("金額未確定") });
    // The statement amount entered later resolves it with one plan for the same cycle.
    const cycle = s.cycle.id;
    await f.send("subscription.bill.confirm", { id, evidence: "検針票", confirmed_on: "2026-10-07", amount: 6100 });
    state = (await f.snapshot()).state; s = state.lifestyle.subscriptions![0];
    expect(s.cycle.id).toBe(cycle); expect(amountPending(s)).toBe(false); expect(state.lifestyle.payment_plans).toHaveLength(plans + 1);
    expect(state.lifestyle.payment_plans!.find(p => p.id === s.cycle.plan_id)).toMatchObject({ amount: 6100, due_on: "2026-11-07", category: "other" });
    // An explicit 0 records that nothing was charged and lets the cycle advance without a plan.
    await f.send("subscription.bill.next", { id, terms: { ...older, kind: "telecom", variable: true, amount: null, billing_on: "2026-12-07" }, reason: "翌月" });
    await f.send("subscription.bill.confirm", { id, evidence: "請求なしの通知", confirmed_on: "2026-10-07", amount: 0 });
    s = (await f.snapshot()).state.lifestyle.subscriptions![0]; expect(s.terms.amount).toBe(0); expect(amountPending(s)).toBe(false); expect(s.cycle.plan_id).toBeNull();
    await f.send("subscription.bill.next", { id, terms: { ...older, kind: "telecom", variable: true, amount: null, billing_on: "2027-01-07" }, reason: "翌月" });
    expect((await f.snapshot()).state.lifestyle.subscriptions![0].previous_cycles).toHaveLength(3);
  });
  it("keeps amount-pending bills unresolved until an amount, 0 or a cancellation, including date corrections, advance confirmations and ended contracts", async () => {
    const f = fixture(), fixedUnknown = { ...terms, name: "合成固定不明", interval: "monthly" as const, amount: null };
    const id = await f.create(fixedUnknown);
    await f.send("subscription.bill.confirm", { id, evidence: "請求予告", confirmed_on: "2026-10-07" });
    const pendingOf = async () => (await f.snapshot()).state.lifestyle.subscriptions!.find(s => s.id === id)!;
    expect(amountPending(await pendingOf())).toBe(true);
    // Correcting only the date keeps "the bill exists"; the bill does not silently become advanceable.
    await f.send("subscription.save", { id, terms: { ...fixedUnknown, billing_on: "2026-10-06" }, reason: "請求日の訂正" });
    expect(amountPending(await pendingOf())).toBe(true);
    // Making it foreign or undated would resolve it silently, so those corrections wait for an amount, 0 or a cancellation.
    for (const change of [{ currency: "USD" }, { billing_on: null }]) await expect(f.send("subscription.save", { id, terms: { ...fixedUnknown, billing_on: "2026-10-06", ...change }, reason: "不正な解消" })).rejects.toMatchObject({ code: "subscription_dependency" });
    expect(amountPending(await pendingOf())).toBe(true);
    expect(unresolvedCycles(await pendingOf())).toHaveLength(1);
    // Cancelling the bill resolves it without a plan, and the cycle may then advance.
    await f.send("subscription.bill.cancel", { id, reason: "請求なしと判明" });
    let state = (await f.snapshot()).state, s = state.lifestyle.subscriptions!.find(s => s.id === id)!;
    expect(amountPending(s)).toBe(false); expect(subscriptionBill(state.lifestyle, s).state).toBe("cancelled"); expect(state.lifestyle.payment_plans).toEqual([]);
    await f.send("subscription.bill.next", { id, terms: { ...fixedUnknown, billing_on: "2026-11-06" }, reason: "翌月" });
    // Advancing a variable bill with its confirmation plans the amount typed in the same form; a blank leaves it pending.
    const utility = { ...terms, name: "合成ガス", kind: "utilities" as const, variable: true, interval: "monthly" as const, amount: null, notice_on: null };
    const gas = await f.create(utility);
    await f.send("subscription.bill.confirm", { id: gas, evidence: "検針票", confirmed_on: "2026-10-07", amount: 4200 });
    await f.send("subscription.bill.next", { id: gas, terms: { ...utility, billing_on: "2026-11-07", amount: 4300 }, reason: "翌月", confirmation: { evidence: "検針票", confirmed_on: "2026-10-07" } });
    state = (await f.snapshot()).state; s = state.lifestyle.subscriptions!.find(s => s.id === gas)!;
    expect(state.lifestyle.payment_plans!.find(p => p.id === s.cycle.plan_id)).toMatchObject({ amount: 4300, due_on: "2026-11-07", category: "housing" });
    await f.send("subscription.bill.next", { id: gas, terms: { ...utility, billing_on: "2026-12-07" }, reason: "翌月", confirmation: { evidence: "請求予告", confirmed_on: "2026-10-07" } });
    state = (await f.snapshot()).state; s = state.lifestyle.subscriptions!.find(s => s.id === gas)!;
    expect(s.terms.amount).toBeNull(); expect(subscriptionBill(state.lifestyle, s).state).toBe("amount_pending");
    // Listed from 7 days before the billing date, and still listed after the contract ends (a final bill is an obligation).
    const listed = (today: string) => subscriptionAttention(state.lifestyle, state.tasks, today).find(i => i.id === gas && i.kind === "confirm")?.message;
    expect(listed("2026-11-29")).toBeUndefined(); expect(listed("2026-11-30")).toContain("金額未確定");
    await f.send("subscription.save", { id: gas, terms: { ...utility, billing_on: "2026-12-07", contract_state: "ended", management_state: "retired", evidence: "解約完了の通知", confirmed_on: "2026-10-07" }, reason: "終了確認" });
    state = (await f.snapshot()).state;
    expect(amountPending(state.lifestyle.subscriptions!.find(s => s.id === gas)!)).toBe(true); expect(listed("2026-12-08")).toContain("金額未確定");
    // An ended contract has no next cycle, so its listing does not suggest creating one.
    expect(listed("2026-12-08")).toContain("最終請求として残ります"); expect(listed("2026-12-08")).not.toContain("次の回を作成");
    expect(subscriptionAttention(state.lifestyle, state.tasks, "2026-12-08").filter(i => i.id === gas)).toHaveLength(1);
    // An amount entered through a terms correction is a new bill amount, so it needs its own confirmation again.
    await f.send("subscription.save", { id: gas, terms: { ...utility, billing_on: "2026-12-07", amount: 3900, contract_state: "ended", management_state: "retired", evidence: "解約完了の通知", confirmed_on: "2026-10-07" }, reason: "最終請求の額" });
    s = (await f.snapshot()).state.lifestyle.subscriptions!.find(s => s.id === gas)!;
    expect(s.cycle.confirmed).toBe(false); expect(amountPending(s)).toBe(false); expect(needsBillDecision(s)).toBe(true);
  });
  it("advances unknown and unconfirmed bills without dropping old obligations, and resolves past cycles individually", async () => {
    const f = fixture(), fixed = { ...terms, name: "未確定でも継続", interval: "monthly" as const, amount: null, notice_on: null };
    const id = await f.create(fixed);
    let s = (await f.snapshot()).state.lifestyle.subscriptions!.find(s => s.id === id)!;
    const oldest = s.cycle.id;
    await f.send("subscription.bill.next", { id, terms: { ...fixed, billing_on: "2026-11-07" }, reason: "次の回を追加" });
    s = (await f.snapshot()).state.lifestyle.subscriptions!.find(s => s.id === id)!;
    const middle = s.cycle.id;
    await f.send("subscription.bill.confirm", { id, evidence: "請求の存在を確認", confirmed_on: "2026-10-07" });
    await f.send("subscription.bill.next", { id, terms: { ...fixed, billing_on: "2026-12-07" }, reason: "次の回を追加" });
    let state = (await f.snapshot()).state; s = state.lifestyle.subscriptions!.find(s => s.id === id)!;
    expect(s.previous_cycles).toHaveLength(2); expect(unresolvedCycles(s)).toHaveLength(3);
    const alerts = subscriptionAttention(state.lifestyle, state.tasks, "2026-11-08").filter(i => i.id === id && i.kind === "confirm");
    expect(alerts).toHaveLength(1); expect(alerts[0]).toMatchObject({ cycle_id: oldest, message: expect.stringContaining("未処理の請求 2件") });
    await f.send("subscription.bill.confirm", { id, cycle_id: oldest, evidence: "遅れて届いた請求書", confirmed_on: "2026-10-07", amount: 4900 });
    state = (await f.snapshot()).state; s = state.lifestyle.subscriptions!.find(s => s.id === id)!;
    expect(s.previous_cycles[0].cycle).toMatchObject({ id: oldest, confirmed: true });
    expect(s.previous_cycles[0].terms.amount).toBe(4900);
    expect(state.lifestyle.payment_plans!.find(p => p.id === s.previous_cycles[0].cycle.plan_id)).toMatchObject({ amount: 4900, due_on: "2026-10-07" });
    await f.send("subscription.bill.cancel", { id, cycle_id: middle, reason: "請求なし" });
    s = (await f.snapshot()).state.lifestyle.subscriptions!.find(s => s.id === id)!;
    expect(unresolvedCycles(s).map(row => row.cycle.id)).toEqual([s.cycle.id]);
    await f.send("subscription.bill.next", { id, terms: { ...fixed, billing_on: "2027-01-07" }, reason: "継続" });
    s = (await f.snapshot()).state.lifestyle.subscriptions!.find(s => s.id === id)!;
    expect(unresolvedCycles(s)).toHaveLength(2);
    await expect(f.send("subscription.bill.confirm", { id, cycle_id: randomUUID(), evidence: "不明", confirmed_on: "2026-10-07", amount: 1 })).rejects.toMatchObject({ code: "subscription_dependency" });
  });
  it("keeps the nine kinds of issue #58 and maps housing, utilities and water to the housing category", () => {
    expect(Object.values(paymentKinds)).toEqual(["サブスク", "住居", "光熱", "水道", "通信", "保険", "税", "公的な支払", "その他"]);
    expect((Object.keys(paymentKinds) as (keyof typeof paymentKinds)[]).filter(k => planCategory(k) === "housing")).toEqual(["housing", "utilities", "water"]);
  });
  it("finds recurring payments in cross-domain search under 定期の支払 with their kind", async () => {
    const f = fixture(), id = await f.create({ ...terms, name: "合成家賃", kind: "housing", interval: "monthly", amount: 80000 });
    await f.create({ ...terms, name: "合成水道", kind: "water", variable: true, interval: "bimonthly", amount: null });
    expect(searchDomains.subscription).toBe("定期の支払");
    const result = searchRecords((await f.snapshot()).state, { start: "2026-10-01", end: "2026-10-31", domains: ["subscription"], basis: "domain", include_undated: true, query: "合成" });
    expect(result.entries.map(e => [e.title, e.domain])).toEqual(expect.arrayContaining([["合成家賃", "subscription"], ["合成水道", "subscription"]]));
    expect(result.entries.find(e => e.id === id)!.facts).toEqual(expect.arrayContaining(["種類 住居"]));
    expect(result.entries.find(e => e.title === "合成水道")!.facts.some(f => f.startsWith("種類 水道") && f.includes("額が変わる"))).toBe(true);
  });
  it("normalizes subscriptions saved before kinds and variable amounts after verifying the original hash", async () => {
    const f = fixture(), id = await f.create(); await f.confirm(id);
    await f.send("subscription.save", { id, terms: { ...terms, amount: 12000 }, reason: "旧形式" });
    const legacy = await service.exportData(f.owner, now), sub = legacy.state.lifestyle.subscriptions![0];
    for (const t of [sub.terms, ...sub.events.map(e => e.terms)]) { delete t.kind; delete t.variable; }
    legacy.manifest.sha256 = digest(legacy.state);
    const normalized = validateExport(structuredClone(legacy)).state.lifestyle.subscriptions![0];
    expect(normalized.terms).toMatchObject({ kind: "subscription", variable: false }); expect(normalized.events.every(e => e.terms.kind === "subscription")).toBe(true);
    await service.restore(f.owner, legacy, randomUUID(), (await f.snapshot()).state.revision, now);
    // Read the stored row directly: snapshots and exports normalize on read, so they cannot show what restore persisted.
    const restored = await store.transact(f.owner, state => structuredClone(state.lifestyle.subscriptions![0]));
    expect(restored.terms).toMatchObject({ kind: "subscription", variable: false }); expect(restored.events.every(e => e.terms.kind === "subscription" && e.terms.variable === false)).toBe(true);
    const reexported = await service.exportData(f.owner, now), row = reexported.state.lifestyle.subscriptions![0];
    expect(row.terms).toMatchObject({ kind: "subscription", variable: false }); expect(validateExport(structuredClone(reexported)).state.lifestyle.subscriptions![0].id).toBe(id);
    expect(reexported.state.lifestyle.payment_plans![0].category).toBe("other");
    await f.send("subscription.save", { id, terms: { ...terms, amount: 12000 }, reason: "旧データの再保存" });
    expect((await f.snapshot()).state.lifestyle.subscriptions![0].terms).toMatchObject({ kind: "subscription", variable: false });
  });
});
