import { randomUUID as key } from "node:crypto";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import { Lp2ReviewSearchService, eligibleSearchRowsSql, reviewPeriod } from "../../src/lp2/review-search";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2LearningService } from "../../src/lp2/learning";
import { Lp2GoalService } from "../../src/lp2/goals";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { Lp2ProcedureService } from "../../src/lp2/procedures";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { sanitizeReturn } from "../../src/features/lp2/review-search/filters";
const day = "2026-10-20";
describe("structured search and canonical review", () => {
  const store = new EmbeddedLp2Store(), service = new Lp2ReviewSearchService(store), activity = new Lp2ActivityService(store), learning = new Lp2LearningService(store);
  beforeAll(async () => { await store.initialize(); }, 120000);
  afterAll(async () => { await store.close(); });
  it("returns complete owner-scoped pages and refuses a cursor reused for another owner or filter", async () => {
    const owner = key();
    for (let n = 0; n < 4; n++) await activity.createActivity(owner, { operation_key: key(), title: `検索 ${n}`, domains: [], time: { kind: "unknown", local_date: day } });
    const one = await service.search(owner, { q: "検索", domain: "unclassified", limit: 2 });
    expect(one.items).toHaveLength(2); expect(one.has_more).toBe(true); expect(one.items[0]).toMatchObject({ date: day, domains: [], href: expect.stringContaining("/records/activity/") });
    const two = await service.search(owner, { q: "検索", domain: "unclassified", limit: 2, cursor: one.next_cursor });
    expect(new Set([...one.items, ...two.items].map(r => r.id)).size).toBe(4); expect(two.has_more).toBe(false);
    await expect(service.search(key(), { q: "検索", domain: "unclassified", limit: 2, cursor: one.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(service.search(owner, { q: "other", domain: "unclassified", limit: 2, cursor: one.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    expect((await service.search(key(), {})).items).toEqual([]);
  });
  it("keeps unknown and cancelled visible, and separates undated records from selected calendar dates", async () => {
    const owner = key(), result = await activity.createActivity(owner, { operation_key: key(), title: "不明な時間", domains: [], time: { kind: "unknown", local_date: day } });
    await store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='unknown',status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, result.activity_id]));
    expect((await service.search(owner, { certainty: "unknown", status: "cancelled" })).items).toHaveLength(1);
    // Cancelled facts leave the default search (DATA-05) and stay reachable as history through the status filter.
    expect((await service.search(owner, { q: "不明な時間" })).items).toHaveLength(0);
    expect((await service.search(owner, { q: "不明な時間", status: "all" })).items.map(item => item.status)).toEqual(["cancelled"]);
    expect((await service.search(owner, { from: "2026-10-21", to: "2026-10-21", undated: false })).items).toHaveLength(0);
  });
  it("learning material + content + 45min enters the review once with specialist and canonical source links", async () => {
    const owner = key(), material = await learning.createMaterial(owner, { operation_key: key(), title: "境界の教材", url: null, note: null, unit_kind: "page", unit_label: null, total_quantity: 100, purchases: [] });
    const result = await learning.record(owner, { operation_key: key(), activity: { title: "読み進める", domains: [], time: { kind: "duration", local_date: day, duration_minutes: 45 } }, material: material.refs[0], context: null, task: null, goal: null, content: "第2章の内容", understanding_note: null, progress_value: 12 });
    const review = await service.review(owner, { anchor: day, period: "week" });
    expect(review.time.totals).toMatchObject({ recorded_count: 1, duration_only_minutes: 45 });
    expect(review.learning.items).toHaveLength(1); expect(review.learning.items[0]).toMatchObject({ activity_id: result.activity_id, material_title: "境界の教材", href: `/records/learning/${result.learning_id}` });
    expect((await service.search(owner, { q: "境界の教材", type: "learning_session", domain: "learning" })).items).toHaveLength(1);
    expect((await service.review(owner, { anchor: day, period: "month" })).time.totals.duration_only_minutes).toBe(45);
  });
  it("unions deadlines and protected schedules without creating time facts, with bound continuation", async () => {
    const owner = key(), id = key();
    await store.transact(owner, async tx => {
      await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'task')", [owner,id]);
      await tx.query("INSERT INTO lp2.tasks(owner_id,id,title,state) VALUES($1,$2,'期限不明','todo')", [owner,id]);
      await tx.query("INSERT INTO lp2.task_deadlines(owner_id,task_id,kind) VALUES($1,$2,'unknown')", [owner,id]);
    });
    const result = await service.deadlines(owner, { from: day, to: day });
    expect(result.items).toEqual([expect.objectContaining({ type: "task", kind: "unknown", href: `/records/task/${id}` })]);
    const procedure = await new Lp2ProcedureService(store).createProcedure(owner, { operation_key: key(), title: "提出期限", deadline: { kind: "date", due_on: day } });
    const schedules = new Lp2ScheduleService(store);
    const schedule = await schedules.createSchedule(owner, { operation_key: key(), title: "保護する休息", domains: ["sleep"], time: { kind: "interval", start: `${day}T23:30:00+09:00`, end: "2026-10-21T00:30:00+09:00", timezone: "Asia/Tokyo" } });
    const before = await schedules.createSchedule(owner, { operation_key: key(), title: "期間の直前に終わる", domains: [], time: { kind: "interval", start: "2026-10-19T23:30:00+09:00", end: `${day}T00:00:00+09:00`, timezone: "Asia/Tokyo" } });
    const first = await service.deadlines(owner, { from: day, to: day, limit: 2 });
    expect(first.has_more).toBe(true);
    const second = await service.deadlines(owner, { from: day, to: day, limit: 2, cursor: first.next_cursor });
    const all = [...first.items, ...second.items];
    expect(new Set(all.map(i => i.id))).toEqual(new Set([id, procedure.procedure_id, schedule.schedule_id]));
    // #231: by when they fall (a date at the start of its day in the view timezone), an unknown deadline last.
    expect(all.map(i => i.id)).toEqual([procedure.procedure_id, schedule.schedule_id, id]);
    // Equal times of one type keep one order across pages: by id, and a page boundary between them loses or repeats nothing.
    const twin = await schedules.createSchedule(owner, { operation_key: key(), title: "同じ時刻の予定", domains: [], time: { kind: "interval", start: `${day}T23:30:00+09:00`, end: "2026-10-21T00:30:00+09:00", timezone: "Asia/Tokyo" } });
    const paged: string[] = []; let cursor: string | undefined;
    do { const page = await service.deadlines(owner, { from: day, to: day, limit: 1, ...(cursor ? { cursor } : {}) }); paged.push(...page.items.map(i => i.id)); cursor = page.next_cursor ?? undefined; } while (cursor);
    expect(paged).toEqual([procedure.procedure_id, ...[schedule.schedule_id, twin.schedule_id].sort(), id]);
    expect(all.some(i => i.id === before.schedule_id)).toBe(false);
    await expect(service.deadlines(key(), { from: day, to: day, limit: 2, cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    expect((await service.search(owner, { type: "activity" })).items).toHaveLength(0);
    expect((await service.deadlines(key(), { from: day, to: day })).items).toHaveLength(0);
  });
  it("orders deadlines of one day by type before id, on one page and across pages", async () => {
    const owner = key(), schedules = new Lp2ScheduleService(store), procedures = new Lp2ProcedureService(store);
    const expected: Record<"procedure" | "schedule" | "task", string[]> = { procedure: [], schedule: [], task: [] };
    const unknown: Record<"procedure" | "task", string[]> = { procedure: [], task: [] };
    for (let n = 0; n < 3; n++) {
      const task = key(); expected.task.push(task);
      await store.transact(owner, async tx => {
        await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'task')", [owner, task]);
        await tx.query("INSERT INTO lp2.tasks(owner_id,id,title,state) VALUES($1,$2,'同じ日のタスク','todo')", [owner, task]);
        await tx.query("INSERT INTO lp2.task_deadlines(owner_id,task_id,kind,due_on) VALUES($1,$2,'date',$3)", [owner, task, day]);
      });
      expected.schedule.push((await schedules.createSchedule(owner, { operation_key: key(), title: "同じ日の予定", domains: [], time: { kind: "date", local_date: day } })).schedule_id);
      expected.procedure.push((await procedures.createProcedure(owner, { operation_key: key(), title: "同じ日の手続き", deadline: { kind: "date", due_on: day } })).procedure_id);
      const undated = key(); unknown.task.push(undated);
      await store.transact(owner, async tx => {
        await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'task')", [owner, undated]);
        await tx.query("INSERT INTO lp2.tasks(owner_id,id,title,state) VALUES($1,$2,'期限不明のタスク','todo')", [owner, undated]);
        await tx.query("INSERT INTO lp2.task_deadlines(owner_id,task_id,kind) VALUES($1,$2,'unknown')", [owner, undated]);
      });
      unknown.procedure.push((await procedures.createProcedure(owner, { operation_key: key(), title: "期限不明の手続き", deadline: { kind: "unknown" } })).procedure_id);
    }
    const ids = [...expected.procedure.sort(), ...expected.schedule.sort(), ...expected.task.sort(), ...unknown.procedure.sort(), ...unknown.task.sort()];
    expect((await service.deadlines(owner, { from: day, to: day })).items.map(i => i.id)).toEqual(ids);
    for (const limit of [1, 2, 4]) {
      const paged: string[] = []; let cursor: string | undefined;
      do { const page = await service.deadlines(owner, { from: day, to: day, limit, ...(cursor ? { cursor } : {}) }); paged.push(...page.items.map(i => i.id)); cursor = page.next_cursor ?? undefined; } while (cursor);
      expect(paged).toEqual(ids);
    }
    // A cursor issued before the type was part of the order is refused, never read as a position.
    const { next_cursor } = await service.deadlines(owner, { from: day, to: day, limit: 2 });
    const { type: _type, ...old } = JSON.parse(Buffer.from(next_cursor!, "base64url").toString());
    await expect(service.deadlines(owner, { from: day, to: day, limit: 2, cursor: Buffer.from(JSON.stringify(old)).toString("base64url") })).rejects.toMatchObject({ code: "invalid_cursor" });
  });
  it("searches overlapping intervals at local-day boundaries and reviews only progress known by period end", async () => {
    const owner = key();
    await activity.createActivity(owner, { operation_key: key(), title: "日跨ぎ", domains: [], time: { kind: "interval", start: "2026-10-19T23:30:00+09:00", end: "2026-10-20T00:30:00+09:00", timezone: "Asia/Tokyo" } });
    expect((await service.search(owner, { from: day, to: day, undated: false })).items).toHaveLength(1);
    expect((await service.search(owner, { from: "2026-10-21", to: "2026-10-21", undated: false })).items).toHaveLength(0);
    const goals = new Lp2GoalService(store), g = await goals.createGoal(owner, { operation_key: key(), title: "読む", goal_kind: "achievement", measure_unit: "page", target_quantity: 100 });
    await goals.createGoalProgress(owner, { operation_key: key(), goal_id: g.goal_id, expected_revisions: g.refs, recorded_on: day, value: 12, unit: "page" });
    const fresh = await goals.getGoal(owner, g.goal_id);
    await goals.createGoalProgress(owner, { operation_key: key(), goal_id: g.goal_id, expected_revisions: fresh.refs, recorded_on: "2026-10-30", value: 90, unit: "page" });
    const week = await service.review(owner, { anchor: day, period: "week" });
    expect(week.goals.items[0]).toMatchObject({ value: 12, target_quantity: 100, recorded_on: day });
  });
  it("projects Food and Finance by their typed facts into search, deadlines and review, each counted once", async () => {
    const owner = key(), food = new Lp2FoodService(store), finance = new Lp2FinanceService(store);
    const meal = await food.record(owner, { operation_key: key(), expected_revisions: [], kind: "intake", title: "味噌汁定食", occurred_on: day, note: "出汁が濃い", items: [{ kind: "external", description: "定食", quantity: 1, unit: "食" }] });
    const plan = await food.record(owner, { operation_key: key(), expected_revisions: [], kind: "plan", title: "献立のカレー", occurred_on: day });
    await food.record(owner, { operation_key: key(), expected_revisions: (await food.preview(owner, { kind: "intake", title: "実施", occurred_on: day, plan_id: plan.entry_id, items: [{ kind: "external", description: "カレー", quantity: null, unit: null }] })).refs, kind: "intake", title: "実施", occurred_on: day, plan_id: plan.entry_id, items: [{ kind: "external", description: "カレー", quantity: null, unit: null }] });
    await food.record(owner, { operation_key: key(), expected_revisions: [], kind: "intake", title: "日付不明の間食", occurred_on: null, items: [{ kind: "external", description: "菓子", quantity: null, unit: null }] });
    const found = await service.search(owner, { q: "味噌汁" });
    expect(found.items).toEqual([expect.objectContaining({ type: "food_entry", subtype: "intake", title: "味噌汁定食", date: day, href: `/domains/food?entry=${meal.entry_id}`, amount: null })]);
    expect((await service.search(owner, { q: "出汁" })).items.map(i => i.id)).toEqual([meal.entry_id]);
    const account = await finance.saveAccount(owner, { operation_key: key(), expected_revisions: [], name: "普通預金", initial_amount: null, initial_on: null });
    const expense = await finance.createTransaction(owner, { operation_key: key(), expected_revisions: [account.refs[0]], kind: "expense", title: "電気代", occurred_on: day, amount: 5000, postings: [{ account_id: account.id, direction: "out", amount: 5000, paid_on: day }], allocations: [] });
    await finance.createTransaction(owner, { operation_key: key(), expected_revisions: [], kind: "income", title: "給与", occurred_on: day, amount: 20000, postings: [], allocations: [] });
    await finance.createTransaction(owner, { operation_key: key(), expected_revisions: [], kind: "expense", title: "日付不明の支出", occurred_on: null, amount: 700, postings: [], allocations: [] });
    const bill = await finance.saveBill(owner, { operation_key: key(), expected_revisions: [], title: "電気料金の請求", contract_id: null, amount: 6000, due_on: day, state: "open" });
    const overdue = await finance.saveBill(owner, { operation_key: key(), expected_revisions: [], title: "先月の請求", contract_id: null, amount: 100, due_on: "2026-09-30", state: "open" });
    const paid = await finance.saveBill(owner, { operation_key: key(), expected_revisions: [], title: "支払済みの請求", contract_id: null, amount: 1, due_on: day, state: "open" });
    const current = await finance.query(owner, { kind: "transactions", id: expense.id });
    await finance.matchBill(owner, { operation_key: key(), bill_id: bill.id, transaction_id: expense.id, amount: 5000, expected_revisions: [...bill.refs, ...current.refs.filter(r => r.id !== bill.id)] });
    const paidExpense = await finance.createTransaction(owner, { operation_key: key(), expected_revisions: [], kind: "expense", title: "少額", occurred_on: day, amount: 1, postings: [], allocations: [] });
    await finance.matchBill(owner, { operation_key: key(), bill_id: paid.id, transaction_id: paidExpense.id, amount: 1, expected_revisions: [...paid.refs, paidExpense.refs.find(r => r.id === paidExpense.id)!] });
    const money = await service.search(owner, { q: "電気代", type: "transaction" });
    expect(money.items).toEqual([expect.objectContaining({ subtype: "expense", amount: "5000", date: day, href: `/manage/money?f-kind=transactions&f-status=all&f-id=${expense.id}` })]);
    const deadlines = await service.deadlines(owner, { from: day, to: day });
    const billDeadlines = deadlines.items.filter(i => i.type === "finance_bill");
    expect(billDeadlines).toEqual(expect.arrayContaining([expect.objectContaining({ id: bill.id, state: "partial", outstanding_amount: "1000", overdue: false }), expect.objectContaining({ id: overdue.id, state: "unpaid", outstanding_amount: "100", overdue: true })]));
    expect(billDeadlines.some(i => i.id === paid.id)).toBe(false);
    expect(deadlines.items.filter(i => i.type === "schedule").map(i => i.title)).toEqual(["献立のカレー"]);
    const review = await service.review(owner, { anchor: day, period: "week" });
    expect(review.families.food).toEqual({ counts: { cooking: 0, intake: 2, plan: 1 }, plans_carried_out: 1, undated_actuals: 1 });
    expect(review.families.money).toMatchObject({ income: "20000", spending: "5001", undated_transactions: 1 });
    expect(review.families.money.open_bills.map(b => b.id).sort()).toEqual([bill.id, overdue.id].sort());
    expect(review.time.totals.recorded_count).toBe(0);
  });
  it("exports the canonical eligible rows of a structured search without q", async () => {
    const owner = key();
    await activity.createActivity(owner, { operation_key: key(), title: "対象の記録", domains: [], time: { kind: "unknown", local_date: day } });
    await activity.createActivity(owner, { operation_key: key(), title: "別の日の記録", domains: [], time: { kind: "unknown", local_date: "2026-10-22" } });
    await activity.createActivity(key(), { operation_key: key(), title: "別ownerの記録", domains: [], time: { kind: "unknown", local_date: day } });
    for (const conditions of [{}, { undated: false }, { from: day, to: day, undated: false }, { status: "all" as const, domain: "unclassified" as const }, { type: "task" }]) {
      const { sql, values } = eligibleSearchRowsSql(owner, conditions);
      const rows = (await store.read(owner, tx => tx.query<{ id: string; title: string; full_title: string }>(`${sql} ORDER BY s.id`, values))).rows;
      const page = await service.search(owner, { ...conditions, limit: 100 });
      expect(rows.map(r => r.id)).toEqual(page.items.map(i => i.id));
      expect(rows.map(r => r.title)).toEqual(page.items.map(i => i.title));
      expect(rows.every(r => r.full_title === r.title)).toBe(true);
    }
    expect(() => eligibleSearchRowsSql(owner, { q: "対象" })).toThrow();
    expect(() => eligibleSearchRowsSql(owner, { limit: 10 })).toThrow();
    expect(() => eligibleSearchRowsSql(owner, { from: "2026-10-21", to: day })).toThrow();
  });
  it("normalizes week/month periods and sanitizes return conditions", () => {
    expect(reviewPeriod(day, "week")).toEqual({ from: "2026-10-19", to: "2026-10-25", next: "2026-10-26" });
    expect(reviewPeriod("2024-02-29", "month")).toEqual({ from: "2024-02-01", to: "2024-02-29", next: "2024-03-01" });
    expect(sanitizeReturn("/search", new URLSearchParams("q=chapter&status=cancelled&domain=unclassified&return=https://evil"))).toEqual({ q: "chapter", status: "cancelled", domain: "unclassified" });
    expect(sanitizeReturn("/review", new URLSearchParams("anchor=2026-02-30&period=month"))).toEqual({});
  });
});
