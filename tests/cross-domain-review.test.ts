import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { digest } from "@/modules/application/lifecycle";
import { emptyState, type AppSnapshot } from "@/contracts/domain";
import { recordDetail, reviewPeriod, searchRecords, type SearchFilter } from "@/contracts/review";

const store = new EmbeddedPostgresStore();
const service = new ApplicationService(store, { credentialSecret: "synthetic-cross-domain-secret-".repeat(3) });
const now = new Date("2026-10-05T03:00:00Z"), earlier = new Date("2026-10-04T15:30:00Z");
afterAll(() => store.close());
const filter: SearchFilter = { start: "2026-10-01", end: "2026-10-07", domains: ["inbox", "task", "meal", "expense", "stock", "shopping", "availability"], basis: "domain", include_undated: true, query: "" };
function fixture() {
  const owner = randomUUID(), snapshot = () => service.snapshot(owner, now);
  const send = async (kind: string, payload: object, version?: number, key = randomUUID(), at = now) => service.execute(owner, { kind, payload, operation_key: key,
    ...(version !== undefined ? { expected_version: version } : /^(meal|expense|product|shopping|budget|review)\.|^planning\.settings$/.test(kind) ? { expected_version: (await snapshot()).state.revision } : {}) }, at);
  return { owner, snapshot, send };
}
const task = { title: "合成次のタスク", intended_on: "2026-10-06", deadline: { kind: "unknown" }, duration_minutes: 10, preparation_minutes: 0, priority: 0 };
const meal = { date: "2026-10-05", title: "合成食事", slot: "lunch", source: "restaurant", status: "eaten", tags: [], consumption: [], nutrition: { kcal: 0, protein_g: null, vegetable_g: null, basis: "合成ラベルで0確認" } };

describe("bounded cross-domain derivations", () => {
  it("resolves cooking stock references and searches procedure dates, progress, task links, deletion and Undo", async () => {
    const f = fixture(), ingredient = await f.send("product.save", { name: "合成材料", unit: "個", quantity: 5, expiry: null, threshold: 0 });
    const cooking = await f.send("cooking.save", { title: "合成調理検索", date: "2026-10-04", quantity: 2, consumption: [{ product_id: ingredient.id, quantity: 1 }], output: { name: "合成料理", unit: "食", expiry: null } }, (await f.snapshot()).state.revision);
    let state = (await f.snapshot()).state;
    const cooked = state.lifestyle.cooking![0], event = state.lifestyle.stock_events.find(e => e.ref === cooking.id!)!;
    expect(recordDetail(state, { domain: "stock", id: event.id })?.links).toContainEqual({ domain: "cooking", id: cooking.id!, label: "入出庫に関連する調理" });
    expect(recordDetail(state, { domain: "cooking", id: cooking.id! })?.links.map(l => l.id)).toEqual([cooked.output_id, ingredient.id]);
    expect(searchRecords(state, { ...filter, domains: ["cooking"], basis: "actual", query: "調理検索" }).total).toBe(1);
    const t = await f.send("task.add", task);
    const p = await f.send("procedure.add", { title: "合成手続き検索", state: "preparing", task_ids: [t.id], deadline: { kind: "unknown" }, deadline_timezone: "Asia/Tokyo", deadline_evidence: null, evidence_confirmed_on: null, guidance_source: "合成案内", required_documents: "合成書類", next_action: "窓口へ確認", counterpart_status: "unknown" });
    state = (await f.snapshot()).state;
    expect(searchRecords(state, { ...filter, domains: ["procedure"], query: "合成書類" }).total).toBe(1);
    const detail = recordDetail(state, { domain: "procedure", id: p.id! })!;
    expect(detail).toMatchObject({ state: "準備中", date: "2026-10-05", date_basis: "最新の状態記録日" });
    expect(detail.links).toContainEqual({ domain: "task", id: t.id, label: "関連タスク" });
    expect(searchRecords(state, { ...filter, domains: ["procedure"], basis: "deadline", include_undated: false }).total).toBe(0);
    expect(searchRecords(state, { ...filter, domains: ["procedure"], basis: "actual", include_undated: false }).total).toBe(0);
    const procedure = state.procedures[0], eventSnapshot = procedure.events[0];
    procedure.events = Array.from({ length: 10000 }, (_, i) => ({ ...eventSnapshot, note: i === 0 ? "合成の昔の受付履歴" : `合成履歴${i}` }));
    const historySearch = searchRecords(state, { ...filter, domains: ["procedure"], query: "昔の受付" });
    expect(historySearch.total).toBe(1);
    expect(historySearch.entries[0].facts.length).toBeLessThan(30);
    expect(recordDetail(state, { domain: "procedure", id: p.id! })!.facts.some(fact => fact.includes("昔の受付"))).toBe(true);
    expect(searchRecords(state, { ...filter, domains: ["procedure"], start: "2026-09-01", end: "2026-09-02", include_undated: false }).total).toBe(0);
    expect(searchRecords(state, { ...filter, domains: ["procedure"], basis: "deadline" }).entries[0]).toMatchObject({ date: null, date_basis: "選択した基準の該当日付なし" });
    procedure.state = "confirmed";
    procedure.events = [{ ...eventSnapshot, state: "preparing", at: "2026-10-01T03:00:00Z" }, { ...eventSnapshot, state: "confirmed", at: "2026-10-02T03:00:00Z" }, { ...eventSnapshot, state: "confirmed", at: "2026-10-03T03:00:00Z", note: "合成の確認後メモ" }];
    expect(searchRecords(state, { ...filter, domains: ["procedure"], basis: "actual", include_undated: false }).entries[0]).toMatchObject({ date: "2026-10-02", date_basis: "確認済み状態の記録日" });
    expect(searchRecords(state, { ...filter, domains: ["procedure"], basis: "recorded", include_undated: false }).entries[0].date).toBe("2026-10-03");
    procedure.events = [eventSnapshot];
    expect(searchRecords(state, { ...filter, domains: ["procedure"], basis: "actual" }).entries[0].date).toBeNull();
    await f.send("procedure.delete", { id: p.id! }, 1);
    expect(recordDetail((await f.snapshot()).state, { domain: "procedure", id: p.id! })).toBeNull();
    const deletedState = (await f.snapshot()).state;
    await f.send("action.undo", { id: deletedState.journal.at(-1)!.id }, deletedState.revision);
    expect(recordDetail((await f.snapshot()).state, { domain: "procedure", id: p.id! })).not.toBeNull();
    state.deleted_ids.push(cooking.id!);
    expect(recordDetail(state, { domain: "stock", id: event.id })).toBeNull();
  }, 30000);
  it("keeps large stock searches ordered and paged without rescanning history per product", () => {
    const state = emptyState() as AppSnapshot["state"];
    state.lifestyle.products = Array.from({ length: 1000 }, (_, index) => ({ id: randomUUID(), version: 1, name: `合成商品${index}`, unit: "個", quantity: null, expiry: null, threshold: 0, confirmed_at: "2026-09-01T00:00:00Z" }));
    state.lifestyle.stock_events = Array.from({ length: 100000 }, (_, index) => ({ id: randomUUID(), product_id: state.lifestyle.products[index % 1000].id, at: index % 2 ? now.toISOString() : "2026-09-01T00:00:00Z", kind: "adjust" as const, delta: null, balance: null, ref: null }));
    const bounded = { ...filter, domains: ["stock"] as const, include_undated: false, offset: 17, limit: 30 };
    const result = searchRecords(state, { ...bounded, domains: [...bounded.domains] });
    const expected = state.lifestyle.stock_events.filter(e => e.at === now.toISOString()).map(e => e.id).sort((a, b) => a.localeCompare(b)).slice(17, 47);
    expect(result.total).toBe(50000); expect(result.entries.map(e => e.id)).toEqual(expected);
    expect(result.entries.every(e => e.corrections.length === 0)).toBe(true);
    expect(searchRecords(state, { ...filter, domains: ["stock"], include_undated: false, query: "商品999", limit: 1 }).entries).toHaveLength(1);
  }, 30000);

  it("distinguishes unavailable selected dates from stored domain dates", () => {
    const state = emptyState() as AppSnapshot["state"];
    state.lifestyle.expenses = [{ id: randomUUID(), version: 1, date: "2026-10-05", title: "合成支出", amount: 100, category: "other", store: "", status: "paid", shopping_id: null }];
    state.lifestyle.products = [{ id: randomUUID(), version: 1, name: "合成商品", unit: "個", quantity: 1, expiry: "2026-10-06", threshold: 0, confirmed_at: now.toISOString() }];
    state.lifestyle.shopping = [{ id: randomUUID(), version: 1, product_id: state.lifestyle.products[0].id, quantity: 1, status: "purchased", expense_id: state.lifestyle.expenses[0].id }];
    state.calendar_blocks = [{ id: randomUUID(), title: "合成枠", kind: "fixed", start: now.toISOString(), end: "2026-10-05T04:00:00Z" }];
    state.day_overrides = [{ date: "2026-10-05", windows: [] }];
    const result = searchRecords(state, { ...filter, domains: ["expense", "shopping", "availability"], basis: "deadline" });
    expect(result.entries.every(e => e.date === null && e.date_basis.includes("該当日付なし"))).toBe(true);
    expect(result.entries.find(e => e.domain === "expense")?.facts).toContain("取引日 2026-10-05");
    expect(searchRecords(state, { ...filter, domains: ["stock"], basis: "planned" }).entries[0].date_basis).toContain("該当日付なし");
  });
  it("uses explicit dates/timezone, separates unknown from zero and supports bounded pagination/domain selection", () => {
    const state = emptyState() as AppSnapshot["state"];
    const summary = reviewPeriod(state, "2026-10-05", "week");
    expect(summary.range).toEqual({ start: "2026-10-05", end: "2026-10-11", days: 7 });
    expect(summary.expense.knownTotal).toBeNull(); expect(summary.nutrition.values[0].total).toBeNull();
    expect(summary.nutrition.unrecordedDays).toBe(7);
    state.inbox = Array.from({ length: 105 }, (_, index) => ({ id: randomUUID(), raw_text: `合成 ${index}`, source: "capture", captured_at: earlier.toISOString(), observed_at: null, status: "open", version: 1, task_id: null, deleted_at: null }));
    const first = searchRecords(state, { ...filter, domains: ["inbox"], include_undated: false, start: "2026-10-05", end: "2026-10-05", limit: 999 });
    expect(first.total).toBe(105); expect(first.entries).toHaveLength(100); expect(first.entries[0]).toMatchObject({ date: "2026-10-05", date_basis: "保存日", source: "capture" });
    const next = searchRecords(state, { ...filter, domains: ["inbox"], offset: 100, limit: 100 }); expect(next.entries).toHaveLength(5);
    expect(searchRecords(state, { ...filter, basis: "actual", include_undated: false }).total).toBe(0);
    expect(searchRecords(state, { ...filter, basis: "actual", include_undated: true }).total).toBe(105);
    expect(searchRecords(state, { ...filter, domains: [] }).total).toBe(0);
    expect(() => searchRecords(state, { ...filter, start: "2025-01-01" })).toThrow("366日");
    expect(() => searchRecords(state, { ...filter, start: "2026-02-30" })).toThrow();
    expect(() => searchRecords(state, { ...filter, query: "x".repeat(201) })).toThrow();
  });
  it("reviews and searches payment plans kept outside the ledger, and names transaction kinds", async () => {
    const f = fixture(), revision = async () => (await f.snapshot()).state.revision;
    const plan = { title: "合成家賃予定", due_on: "2026-10-03", amount: 1000, kind: "expense", currency: "JPY", category: "housing", store: "合成先", source: "synthetic invoice" };
    const actual = { title: "合成一部支払", date: "2026-10-03", amount: 400, kind: "expense", category: "housing", store: "合成先", status: "paid", currency: "JPY", source: "synthetic receipt", confirmation: "confirmed", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: "housing", amount: 400 }] };
    const p = await f.send("payment.plan.save", plan, await revision());
    await f.send("payment.plan.save", { ...plan, title: "合成期間外予定", due_on: "2026-10-20" }, await revision());
    await f.send("payment.record", { plan_id: p.id, amount: 400, actual }, await revision());
    await f.send("transaction.save", { ...actual, title: "合成収入", kind: "income", amount: 5000, allocations: [{ category: "other", amount: 5000 }] }, await revision());
    const state = (await f.snapshot()).state;
    expect(reviewPeriod(state, "2026-10-01", "week").expense).toMatchObject({ plannedTotal: 600, knownTotal: 400 });
    const plans = searchRecords(state, { ...filter, domains: ["expense"], basis: "planned", include_undated: false });
    expect(plans.entries.map(entry => entry.title)).toEqual(["合成家賃予定"]);
    expect(plans.entries[0]).toMatchObject({ id: p.id, state: "一部支払", date: "2026-10-03" });
    expect(plans.entries[0].facts.join(" ")).toContain("残額 600円");
    expect(plans.entries[0].links.map(link => link.label)).toEqual(["充当 400円"]);
    const income = searchRecords(state, { ...filter, domains: ["expense"], query: "合成収入" }).entries[0];
    expect(income.facts[0]).toBe("種別 収入");
  });
  it("searches the ledger with confirmed-actual semantics and links matched actuals back to their plans", async () => {
    const f = fixture(), revision = async () => (await f.snapshot()).state.revision;
    const row = { title: "合成未確認", date: "2026-10-03", amount: 700, kind: "expense", category: "groceries", store: "合成店", status: "paid", currency: "JPY", source: "synthetic import", confirmation: "unconfirmed", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: "groceries", amount: 700 }] };
    await f.send("transaction.save", row, await revision());
    await f.send("transaction.save", { ...row, title: "合成受取", kind: "income", amount: 5000, confirmation: "confirmed", allocations: [{ category: "other", amount: 5000 }] }, await revision());
    const plan = await f.send("payment.plan.save", { title: "合成予定", due_on: "2026-10-03", amount: 1000, kind: "expense", currency: "JPY", category: "housing", store: "合成先", source: "synthetic invoice" }, await revision());
    const paid = await f.send("payment.record", { plan_id: plan.id, amount: 400, actual: { ...row, title: "合成一部支払", amount: 400, category: "housing", confirmation: "confirmed", allocations: [{ category: "housing", amount: 400 }] } }, await revision());
    const state = (await f.snapshot()).state;
    const actuals = searchRecords(state, { ...filter, domains: ["expense"], basis: "actual", include_undated: false }).entries;
    expect(actuals.map(entry => entry.title).sort()).toEqual(["合成一部支払", "合成受取"].sort());
    const all = searchRecords(state, { ...filter, domains: ["expense"] }).entries;
    expect(all.find(entry => entry.title === "合成未確認")).toMatchObject({ state: "未確認" });
    expect(all.find(entry => entry.title === "合成未確認")!.facts).toContain("確認 未確認");
    expect(all.find(entry => entry.title === "合成受取")).toMatchObject({ state: "受取済み" });
    expect(recordDetail(state, { domain: "expense", id: paid.id! })?.links).toEqual([{ domain: "expense", id: plan.id, label: "充当先の支払予定 400円" }]);
  });
  it("links refunds both ways and plans to their meals, and marks needed shopping of retired products", async () => {
    const f = fixture(), revision = async () => (await f.snapshot()).state.revision;
    const row = { title: "合成元取引", date: "2026-10-03", amount: 1000, kind: "expense", category: "groceries", store: "合成店", status: "paid", currency: "JPY", source: "synthetic receipt", confirmation: "confirmed", account_id: null, destination_account_id: null, refund_of: null, allocations: [{ category: "groceries", amount: 1000 }] };
    const original = await f.send("transaction.save", row, await revision());
    const refund = await f.send("transaction.save", { ...row, title: "合成返金", kind: "refund", date: "2026-10-04", amount: 200, refund_of: original.id, allocations: [{ category: "groceries", amount: 200 }] }, await revision());
    const planned = await f.send("meal.save", { ...meal, status: "planned", expense: { mode: "save", title: "合成食費", date: meal.date, amount: 900, category: "dining", store: "合成店" } });
    const product = await f.send("product.save", { name: "合成使用終了品", unit: "個", quantity: 1, threshold: 0, expiry: null });
    const shopping = await f.send("shopping.add", { product_id: product.id, quantity: 2 });
    await f.send("product.retire", { id: product.id });
    const state = (await f.snapshot()).state, planId = state.lifestyle.meals.find(item => item.id === planned.id)!.payment_plan_id!;
    expect(recordDetail(state, { domain: "expense", id: refund.id! })?.links).toContainEqual({ domain: "expense", id: original.id, label: "返金元の取引" });
    expect(recordDetail(state, { domain: "expense", id: original.id! })?.links).toContainEqual({ domain: "expense", id: refund.id, label: "この取引への返金" });
    expect(recordDetail(state, { domain: "expense", id: planId })?.links).toContainEqual({ domain: "meal", id: planned.id, label: "この予定を持つ食事" });
    expect(recordDetail(state, { domain: "shopping", id: shopping.id! })).toMatchObject({ state: "購入予定（使用終了の商品）" });
    expect(recordDetail(state, { domain: "shopping", id: shopping.id! })?.facts).toContain("商品 使用終了");
  });
  it("hides journal entries that reference a deleted prerequisite task, as export does", async () => {
    const f = fixture(), a = (await f.send("task.add", { ...task, title: "合成前提" })).id!, b = (await f.send("task.add", { ...task, title: "合成後続" })).id!;
    await f.send("task.dependencies", { id: b, prerequisite_ids: [a], input_revision: (await f.snapshot()).state.revision }, 1);
    await f.send("task.dependencies", { id: b, prerequisite_ids: [], input_revision: (await f.snapshot()).state.revision }, 2);
    const before = recordDetail((await f.snapshot()).state, { domain: "task", id: b })!.corrections;
    await f.send("task.delete", { id: a }, 1);
    const after = recordDetail((await f.snapshot()).state, { domain: "task", id: b })!.corrections;
    expect(after.length).toBeLessThan(before.length);
    expect(after.every(entry => !entry.before.includes(a))).toBe(true);
    expect((await service.exportData(f.owner, now)).state.journal.filter(entry => entry.refs.includes(`task:${b}`))).toHaveLength(after.length);
  });
  it("lets review add a task only with an unknown deadline, default priority and no workday condition", async () => {
    const f = fixture();
    for (const extra of [{ deadline: { kind: "date", value: "2026-10-07" } }, { priority: 5 }, { workday_condition: { mode: "office", lunch: null, source: null } }])
      await expect(f.send("review.apply", { changes: [{ kind: "task.add", payload: { title: "合成レビュー追加", intended_on: "2026-10-06", ...extra } }] })).rejects.toMatchObject({ code: "invalid_input" });
    await f.send("review.apply", { changes: [{ kind: "task.add", payload: { title: "合成レビュー追加", intended_on: "2026-10-06", deadline: { kind: "unknown" }, duration_minutes: null, preparation_minutes: null, priority: 0 } }] });
    expect((await f.snapshot()).state.tasks.map(item => [item.title, item.deadline.kind, item.priority])).toEqual([["合成レビュー追加", "unknown", 0]]);
  });
  it("counts current stock checks with explicit levels and without retired products", () => {
    const state = emptyState() as AppSnapshot["state"], at = "2026-10-05T00:00:00.000Z";
    const product = (name: string, extra: object) => ({ id: randomUUID(), version: 1, name, unit: "個", quantity: null, expiry: null, threshold: 0, confirmed_at: at, kind: "ingredient" as const, expiry_uncertain: true, ...extra });
    const level = product("合成段階量", { quantity_level: "enough", usage_state: "active" }), unknown = product("合成不明", { quantity_level: "unknown", usage_state: "active" }), retired = product("合成使用終了", { quantity_level: "unknown", usage_state: "retired" });
    state.lifestyle.products = [level, unknown, retired];
    state.lifestyle.shopping = [{ id: randomUUID(), version: 1, product_id: retired.id, quantity: 1, status: "needed", expense_id: null }, { id: randomUUID(), version: 1, product_id: unknown.id, quantity: 1, status: "needed", expense_id: null }];
    const summary = reviewPeriod(state, "2026-10-05", "week");
    expect(summary.stock.unknownQuantity.map(item => item.name)).toEqual(["合成不明"]);
    expect(summary.stock.unknownExpiry.map(item => item.name).sort()).toEqual(["合成不明", "合成段階量"].sort());
    expect(summary.shopping.currentNeeded.map(item => item.product_id)).toEqual([unknown.id]);
    const records = searchRecords(state, { ...filter, domains: ["stock"] }).entries;
    expect(records.find(entry => entry.title === "合成段階量")).toMatchObject({ state: "段階量確認済み" });
    expect(records.find(entry => entry.title === "合成段階量")!.facts).toContain("現在量 十分");
    expect(records.find(entry => entry.title === "合成使用終了")).toMatchObject({ state: "使用終了" });
  });
  it("rejects a backup whose task ID collides with a lifestyle record ID", async () => {
    const f = fixture(), added = await f.send("task.add", task);
    const plan = await f.send("payment.plan.save", { title: "合成予定", due_on: "2026-10-05", amount: 1000, kind: "expense", currency: "JPY", category: "housing", store: "合成先", source: "synthetic invoice" }, (await f.snapshot()).state.revision);
    const bundle = await service.exportData(f.owner, now);
    bundle.state.tasks.find(item => item.id === added.id)!.id = plan.id!;
    bundle.manifest.sha256 = digest(bundle.state);
    await expect(service.restore(randomUUID(), bundle, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
  });
  it("reuses canonical spending for an exact week crossing calendar months and excludes period-external facts", () => {
    const state = emptyState() as AppSnapshot["state"];
    state.lifestyle.expenses = [
      { id: randomUUID(), version: 1, date: "2026-09-30", title: "合成9月", amount: 800, category: "dining", store: "", status: "paid", shopping_id: null },
      { id: randomUUID(), version: 1, date: "2026-10-04", title: "合成10月", amount: 200, category: "dining", store: "", status: "paid", shopping_id: null },
      { id: randomUUID(), version: 1, date: "2026-10-05", title: "期間外", amount: 10000, category: "other", store: "", status: "paid", shopping_id: null },
      { id: randomUUID(), version: 1, date: "2026-09-29", title: "予定", amount: 300, category: "other", store: "", status: "planned", shopping_id: null },
    ];
    const summary = reviewPeriod(state, "2026-10-01", "week");
    expect(summary.range).toEqual({ start: "2026-09-28", end: "2026-10-04", days: 7 });
    expect(summary.expense).toMatchObject({ knownTotal: 1000, knownFood: 1000, plannedTotal: 300, unrecordedDays: 5 });
    expect(summary.expense.paid).toHaveLength(2);
    state.notification_settings.webhook_url = "https://synthetic.invalid/private-secret";
    expect(searchRecords(state, { ...filter, query: "private-secret" }).total).toBe(0);
    expect(JSON.stringify(searchRecords(state, filter))).not.toContain("private-secret");
    const deletedProduct = randomUUID(); state.deleted_ids.push(deletedProduct);
    state.lifestyle.products.push({ id: deletedProduct, version: 1, name: "private-deleted-product", unit: "個", quantity: null, threshold: 0, expiry: null, confirmed_at: now.toISOString() });
    state.lifestyle.stock_events.push({ id: randomUUID(), product_id: deletedProduct, at: now.toISOString(), kind: "adjust", delta: null, balance: null, ref: null });
    expect(JSON.stringify(searchRecords(state, filter))).not.toContain("private-deleted-product");
    expect(reviewPeriod(state, "2026-10-05", "week").stock.events).toHaveLength(0);
  });
});

describe("review/search SQL lifecycle", () => {
  it("leaves pending placement valid after an unanswered zero-change review and replays its receipt", async () => {
    const f = fixture();
    await f.send("task.add", task);
    await f.send("planning.settings", { weekly_template: { weekdays: { "2": [{ start: "10:00", end: "12:00", reserve_minutes: 0 }] } }, day_overrides: [], calendar_blocks: [] });
    const proposal = await f.send("planning.propose", { date: "2026-10-06" });
    const before = (await f.snapshot()).state, key = randomUUID();
    const zero = await f.send("review.apply", { changes: [] }, before.revision, key);
    expect(zero.revision).toBe(before.revision);
    expect((await f.snapshot()).state.revision).toBe(before.revision);
    await f.send("planning.apply", { id: proposal.id, input_revision: before.revision });
    const after = (await f.snapshot()).state;
    expect(after.tasks[0].state).toBe("scheduled");
    expect(await f.send("review.apply", { changes: [] }, before.revision, key)).toEqual(zero);
    expect((await f.snapshot()).state.revision).toBe(after.revision);
    await expect(f.send("review.apply", { changes: [], reflection: { helpful: "変更した内容", burden: null } }, before.revision, key)).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
  it("resolves original notes, scheduled/actual facts, correction provenance and linked meal/expense/stock details", async () => {
    const f = fixture(), memo = await f.send("capture.add", { raw_text: "合成元メモ" }, undefined, randomUUID(), earlier);
    const organized = await f.send("inbox.organize", { id: memo.id, title: "合成整理タスク", intended_on: "2026-10-05", deadline: { kind: "none" } }, 1);
    await f.send("task.edit", { id: organized.id, title: "訂正後タスク", intended_on: "2026-10-06" }, 1);
    const m = await f.send("meal.save", { ...meal, expense: { mode: "save", title: "合成食事代", date: meal.date, amount: 0, category: "dining", store: "合成店" } });
    const p = await f.send("product.save", { name: "合成商品", unit: "個", quantity: null, threshold: 0, expiry: null });
    const s = await f.send("shopping.add", { product_id: p.id, quantity: 1 });
    const state = (await f.snapshot()).state;
    const details = recordDetail(state, { domain: "task", id: organized.id! });
    expect(details).toMatchObject({ title: "訂正後タスク", date: "2026-10-06", source: "メモから整理" });
    expect(details?.links).toEqual([{ domain: "inbox", id: memo.id, label: "元メモ" }]);
    expect(details?.corrections.some(c => c.before === "合成整理タスク" && c.kind === "task.edit")).toBe(true);
    expect(recordDetail(state, { domain: "inbox", id: memo.id! })?.source).toBe("app");
    const mealDetail = recordDetail(state, { domain: "meal", id: m.id! });
    expect(mealDetail?.facts).toContain("エネルギー 0kcal");
    const expenseId = state.lifestyle.meals[0].expense_id!;
    expect(mealDetail?.links).toContainEqual({ domain: "expense", id: expenseId, label: "関連支出" });
    expect(recordDetail(state, { domain: "expense", id: expenseId })?.links).toContainEqual({ domain: "meal", id: m.id, label: "関連食事" });
    expect(recordDetail(state, { domain: "stock", id: p.id! })?.facts).toContain("現在量 不明");
    expect(recordDetail(state, { domain: "shopping", id: s.id! })?.date).toBeNull();
    expect(recordDetail(state, { domain: "task", id: randomUUID() })).toBeNull();
    const summary = reviewPeriod(state, "2026-10-05", "week");
    expect(summary.expense.knownTotal).toBe(0); expect(summary.nutrition.values[0].total).toBe(0);
    expect(summary.nutrition.values[1]).toMatchObject({ total: null, missing: 1 });
    expect(summary.task.notDone).toHaveLength(1); expect(summary.stock.unknownQuantity).toHaveLength(1); expect(summary.stock.unknownExpiry).toHaveLength(1);
    expect(summary.shopping.currentNeeded).toHaveLength(1);
  }, 30000);

  it("keeps current outstanding separate from period events and recomputes corrections/deletions without leaking trash/history", async () => {
    const f = fixture();
    const past = await f.send("task.add", { ...task, title: "合成古い未完了", intended_on: "2026-09-01" });
    const undated = await f.send("task.add", { ...task, title: "合成日付不明", intended_on: null });
    const done = await f.send("task.add", { ...task, title: "合成完了", intended_on: "2026-10-05" });
    await f.send("task.complete", { id: done.id }, 1);
    const memo = await f.send("capture.add", { raw_text: "秘密の削除原文" });
    await f.send("inbox.edit", { id: memo.id, raw_text: "訂正した削除原文" }, 1);
    const m = await f.send("meal.save", { ...meal, expense: { mode: "save", title: "合成食事支出", date: meal.date, amount: 800, category: "dining", store: "" } });
    let state = (await f.snapshot()).state, summary = reviewPeriod(state, "2026-10-05", "week");
    expect(summary.task.completed).toHaveLength(1); expect(summary.task.currentOutstanding).toHaveLength(2); expect(summary.task.notDone).toHaveLength(0); expect(summary.task.undatedOutstanding).toHaveLength(1);
    expect(summary.expense.knownTotal).toBe(800);
    await f.send("meal.save", { ...meal, id: m.id, expense: { mode: "save", title: "訂正した支出", date: meal.date, amount: 900, category: "dining", store: "" } });
    expect(reviewPeriod((await f.snapshot()).state, meal.date, "month").expense.knownTotal).toBe(900);
    await f.send("meal.delete", { id: m.id });
    await f.send("inbox.delete", { id: memo.id }, 2);
    await f.send("task.delete", { id: done.id }, 2);
    state = (await f.snapshot()).state;
    const found = searchRecords(state, { ...filter, query: "削除原文" });
    expect(found.total).toBe(0); expect(recordDetail(state, { domain: "inbox", id: memo.id! })).toBeNull();
    const serialized = JSON.stringify(searchRecords(state, filter)); expect(serialized).not.toContain("秘密の削除原文"); expect(serialized).not.toContain("訂正した削除原文");
    summary = reviewPeriod(state, "2026-10-05", "week"); expect(summary.task.completed).toHaveLength(0); expect(summary.expense.knownTotal).toBeNull();
    await f.send("inbox.purge", { id: memo.id }, 3);
    expect(JSON.stringify(recordDetail((await f.snapshot()).state, { domain: "task", id: past.id! }))).not.toContain("削除原文");
    expect(undated.id).toBeDefined();
  });

  it("applies 0–3 explicit typed changes once, keeps their correction paths and allows unanswered review", async () => {
    const f = fixture(), old = await f.send("task.add", { ...task, title: "合成予定を直す" });
    const version = (await f.snapshot()).state.revision, key = randomUUID();
    const changes = [ { kind: "task.add", payload: { ...task, title: "レビュー追加" } }, { kind: "task.edit", expected_version: 1, payload: { id: old.id, intended_on: "2026-10-07" } }, { kind: "budget.save", payload: { month: "2026-10", total: 20000, food: 10000 } } ];
    const payload = { changes }, [one, two] = await Promise.all([f.send("review.apply", payload, version, key), f.send("review.apply", payload, version, key)]);
    expect(one).toEqual(two);
    let state = (await f.snapshot()).state;
    expect(state.tasks.filter(t => t.title === "レビュー追加")).toHaveLength(1); expect(state.tasks.find(t => t.id === old.id)?.intended_on).toBe("2026-10-07");
    expect(state.lifestyle.budgets).toEqual([{ month: "2026-10", total: 20000, food: 10000 }]); expect(state.reflections).toHaveLength(0);
    expect(state.lifestyle_revision).toBe(one.revision);
    expect(state.journal.some(j => j.kind === "review.apply")).toBe(false);
    await expect(f.send("review.apply", { ...payload, reflection: { helpful: "変更", burden: null } }, version, key)).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(f.send("review.apply", payload, version)).rejects.toMatchObject({ code: "version_conflict" });
    const editJournal = state.journal.findLast(j => j.kind === "task.edit")!;
    await f.send("action.undo", { id: editJournal.id }, state.revision);
    state = (await f.snapshot()).state;
    expect(state.tasks.find(t => t.id === old.id)?.intended_on).toBe("2026-10-06"); expect(state.lifestyle.budgets[0].total).toBe(20000);
    const zero = await f.send("review.apply", { changes: [] }); expect(zero.message).toContain("0件");
    await f.send("review.apply", { changes: [], reflection: { helpful: "任意の理由", burden: null } });
    expect((await f.snapshot()).state.reflections).toHaveLength(1);
    await f.send("task.add", { ...task, title: "レビューを使わず追加" }); expect((await f.snapshot()).state.tasks.some(t => t.title === "レビューを使わず追加")).toBe(true);
  });

  it("rolls back earlier actions/journals/answers when the third action is invalid, and does not consume its receipt", async () => {
    const f = fixture(), old = await f.send("task.add", task), before = await f.snapshot(), key = randomUUID();
    const payload = { changes: [ { kind: "task.add", payload: { ...task, title: "ロールバック対象" } }, { kind: "budget.save", payload: { month: "2026-10", total: 1000, food: null } }, { kind: "task.edit", expected_version: 999, payload: { id: old.id, intended_on: "2026-10-07" } } ], reflection: { helpful: "保存してはいけない回答", burden: 3 } };
    await expect(f.send("review.apply", payload, before.state.revision, key)).rejects.toMatchObject({ code: "version_conflict" });
    expect(await f.snapshot()).toEqual(before);
    payload.changes[2].expected_version = 1;
    await f.send("review.apply", payload, before.state.revision, key);
    const state = (await f.snapshot()).state; expect(state.tasks).toHaveLength(2); expect(state.lifestyle.budgets).toHaveLength(1); expect(state.reflections).toHaveLength(1);
    const another = await f.send("task.add", { ...task, title: "保護予定と競合" });
    await f.send("planning.settings", { weekly_template: { weekdays: {} }, day_overrides: [], calendar_blocks: [{ id: randomUUID(), start: "2026-10-06T03:00:00Z", end: "2026-10-06T04:00:00Z", kind: "protected", title: "合成保護枠" }] });
    const protectedBefore = await f.snapshot();
    await expect(f.send("review.apply", { changes: [{ kind: "task.edit", expected_version: 1, payload: { id: another.id, intended_on: "2026-10-06", planned_start: "2026-10-06T03:30:00Z", planned_end: "2026-10-06T04:30:00Z", preparation_minutes: 0 } }] })).rejects.toMatchObject({ code: "plan_conflict" });
    expect(await f.snapshot()).toEqual(protectedBefore);
  });

  it("validates bounds/allowlist/duplicate targets, owner isolation and multiple budget actions using normal rules", async () => {
    const f = fixture(), old = await f.send("task.add", task);
    for (const changes of [ Array.from({ length: 4 }, () => ({ kind: "task.add", payload: task })), [{ kind: "data.clear", payload: { confirmation: "DELETE" } }], [{ kind: "task.edit", expected_version: 1, payload: { id: old.id, title: "not an allowed review edit" } }], [{ kind: "budget.save", payload: { month: "2026-10", total: 1.5, food: null } }],
      [{ kind: "task.edit", expected_version: 1, payload: { id: old.id, intended_on: null } }, { kind: "task.edit", expected_version: 1, payload: { id: old.id, intended_on: "2026-10-07" } }] ]) {
      const before = await f.snapshot(); await expect(f.send("review.apply", { changes })).rejects.toMatchObject({ code: "invalid_input" }); expect(await f.snapshot()).toEqual(before);
    }
    const foreign = fixture();
    await expect(foreign.send("review.apply", { changes: [{ kind: "task.edit", expected_version: 1, payload: { id: old.id, intended_on: null } }] })).rejects.toMatchObject({ code: "not_found" });
    expect(searchRecords((await foreign.snapshot()).state, filter).total).toBe(0);
    await f.send("review.apply", { changes: [{ kind: "budget.save", payload: { month: "2026-10", total: 1, food: null } }, { kind: "budget.save", payload: { month: "2026-11", total: 2, food: null } }] });
    expect((await f.snapshot()).state.lifestyle.budgets).toHaveLength(2);
  });

  it("allows only one concurrent distinct review at a source revision and validates routine postponement boundaries", async () => {
    const f = fixture(), revision = (await f.snapshot()).state.revision;
    const results = await Promise.allSettled([f.send("review.apply", { changes: [{ kind: "task.add", payload: task }] }, revision), f.send("review.apply", { changes: [{ kind: "budget.save", payload: { month: "2026-10", total: 100, food: null } }] }, revision)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "version_conflict" } });
    await f.send("routine.add", { title: "合成週次", kind: "weekly", weekdays: [1], interval_days: 1, anchor_on: "2026-10-05" });
    const snapshot = await f.snapshot(), routineTask = snapshot.state.tasks.find(t => t.routine_id)!;
    await expect(f.send("review.apply", { changes: [{ kind: "task.edit", expected_version: routineTask.version, payload: { id: routineTask.id, intended_on: "2026-10-12" } }] })).rejects.toMatchObject({ code: "routine_boundary" });
    expect(await f.snapshot()).toEqual(snapshot);
  });

  it("preserves old hash-first backups, excludes secrets, reapplies tombstones and invalidates stale review views across restore/clear", async () => {
    const f = fixture(), m = await f.send("capture.add", { raw_text: "合成旧データ" }), oldRevision = (await f.snapshot()).state.revision;
    const bundle = await service.exportData(f.owner, now);
    await f.send("inbox.delete", { id: m.id }, 1);
    await f.send("inbox.purge", { id: m.id }, 2);
    await service.restore(f.owner, bundle, randomUUID(), (await f.snapshot()).state.revision, now);
    expect(searchRecords((await f.snapshot()).state, filter).total).toBe(0);
    await expect(f.send("review.apply", { changes: [{ kind: "task.add", payload: task }] }, oldRevision)).rejects.toMatchObject({ code: "version_conflict" });
    const valid = await service.exportData(f.owner, now), target = randomUUID();
    const legacy = structuredClone(valid) as unknown as { state: Record<string, unknown>; manifest: { sha256: string } };
    delete legacy.state.lifestyle; delete legacy.state.lifestyle_revision; delete legacy.state.data_reset_revision;
    legacy.manifest.sha256 = digest(legacy.state);
    await service.restore(target, legacy, randomUUID(), 0, now);
    expect(reviewPeriod((await service.snapshot(target, now)).state, "2026-10-05", "month").expense.knownTotal).toBeNull();
    const changed = structuredClone(legacy); changed.state.timezone = "UTC";
    await expect(service.restore(randomUUID(), changed, randomUUID(), 0, now)).rejects.toMatchObject({ code: "invalid_backup" });
    const key = randomUUID(), revision = (await f.snapshot()).state.revision, request = { changes: [{ kind: "task.add", payload: task }] };
    const saved = await f.send("review.apply", request, revision, key);
    const after = await service.exportData(f.owner, now);
    expect(JSON.stringify(after)).not.toContain("operations"); expect(JSON.stringify(searchRecords((await f.snapshot()).state, filter))).not.toContain("secret_hash");
    await service.restore(f.owner, valid, randomUUID(), (await f.snapshot()).state.revision, now);
    await expect(f.send("review.apply", request, revision, key)).resolves.toEqual(saved);
    expect((await f.snapshot()).state.tasks).toHaveLength(0);
    const stale = (await f.snapshot()).state.revision; await f.send("data.clear", { confirmation: "DELETE" }, stale);
    await expect(f.send("review.apply", request, revision, key)).rejects.toMatchObject({ code: "version_conflict" });
    expect(reviewPeriod((await f.snapshot()).state, "2026-10-05", "week").task.currentOutstanding).toHaveLength(0);
  });
});
