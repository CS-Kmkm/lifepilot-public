import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2FinanceService } from "../../src/lp2/finance";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { Lp2SettingsService } from "../../src/lp2/settings";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import { Lp2TodayService } from "../../src/lp2/today";
import type { Lp2Store } from "../../src/lp2/types";
import { defaultSettings } from "../../src/contracts/lp2-settings";

// #213: the read behind Home's 「今日やること」. Synthetic owners only; every value is read back through the Query.
const zone = "Asia/Tokyo", day = "2026-10-20";
const key = () => ({ operation_key: randomUUID() });
const plus = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const at = (time: string, date = day) => `${date}T${time}:00+09:00`;
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, today: Lp2TodayService, schedules: Lp2ScheduleService, activities: Lp2ActivityService, tasks: Lp2TaskService, household: Lp2HouseholdService;
    let ingestion: Lp2IngestionService, finance: Lp2FinanceService, settings: Lp2SettingsService;
    beforeAll(async () => {
      store = factory(); await store.initialize();
      today = new Lp2TodayService(store); schedules = new Lp2ScheduleService(store); activities = new Lp2ActivityService(store); tasks = new Lp2TaskService(store);
      household = new Lp2HouseholdService(store); ingestion = new Lp2IngestionService(store); finance = new Lp2FinanceService(store); settings = new Lp2SettingsService(store);
    }, 60_000);
    afterAll(async () => { await store?.close(); });
    const read = (owner: string, date = day) => today.today(owner, { date, tz: zone });
    const plan = (owner: string, title: string, time: object, extra: object = {}) => schedules.createSchedule(owner, { ...key(), title, time, domains: [], ...extra });
    const task = (owner: string, title: string, extra: object = {}) => tasks.createTask(owner, { ...key(), title, ...extra });
    const chore = (owner: string, name: string, anchor: string) => household.createChore(owner, { ...key(), name, routine: { title: name, rule: { kind: "weekly", timezone: zone, anchor_on: anchor, weekdays: [weekday(anchor)] } } });
    const bill = (owner: string, title: string, due_on: string | null, amount = 1000) => finance.saveBill(owner, { ...key(), expected_revisions: [], title, contract_id: null, amount, due_on, state: "open" });
    async function review(owner: string, count: number) {
      const connection = await ingestion.saveConnection(owner, { ...key(), expected_revisions: [], name: "メモ", method: "manual", authorized: true, auto_apply: false, external_send: false }) as { id: string };
      for (let index = 0; index < count; index++) {
        const title = `メモ${index}`;
        await ingestion.receive(owner, { ...key(), expected_revisions: [], connection_id: connection.id, external_id: null, source_revision: null, raw_text: `${title} 100円 1個`, observed_on: day,
          candidate: { kind: "purchase", content: { title, purchased_on: day, lines: [{ name: title, unit: "個", product_kind: "material", quantity: 1, amount: 100, domains: [], stock_effect: "none" }] } } });
      }
    }

    it("returns the 7-row fixture in its decided order, each type from its own read", async () => {
      const owner = randomUUID();
      // Rows that must not be listed: another day, a background plan, a cancelled plan, a later deadline, a completed overdue Task.
      await plan(owner, "翌日の予定", { kind: "date", local_date: plus(day, 1), estimated_minutes: 10 });
      await plan(owner, "勤務の背景", { kind: "interval", start: at("08:00"), end: at("18:00"), timezone: zone }, { occupancy: "background", domains: ["work"] });
      const cancelled = await plan(owner, "取消した予定", { kind: "date", local_date: day, estimated_minutes: 10 });
      await schedules.cancelSchedule(owner, { ...key(), schedule_id: cancelled.schedule_id, expected_revisions: cancelled.refs });
      await task(owner, "明日が期限", { deadline: { kind: "date", due_on: plus(day, 1) } });
      const finished = await task(owner, "済んだ期限切れ", { deadline: { kind: "date", due_on: plus(day, -3) } });
      await tasks.completeTask(owner, { ...key(), task_id: finished.task_id, expected_revisions: finished.refs, completed_on: plus(day, -3) });
      // The fixture: plans 2, a Task due that day 1, an overdue Task 1, a chore 1, waiting for review 3, a bill 1.
      const dated = await plan(owner, "書類の整理", { kind: "date", local_date: day, estimated_minutes: 30 });
      const timed = await plan(owner, "朝の散歩", { kind: "interval", start: at("09:00"), end: at("09:30"), timezone: zone });
      const dueToday = await task(owner, "請求書を確認する", { deadline: { kind: "date", due_on: day } });
      const overdue = await task(owner, "粗大ごみを申し込む", { deadline: { kind: "date", due_on: plus(day, -2) } });
      const bath = await chore(owner, "風呂掃除", day);
      await review(owner, 3);
      const power = await bill(owner, "電気料金", plus(day, 3), 5400);
      const view = await read(owner);
      expect(view).toMatchObject({ date: day, timezone: zone, restricted: false, review: { count: 3 } });
      expect(view.schedules).toEqual({ has_more: false, items: [
        { id: timed.schedule_id, title: "朝の散歩", done: false, ref: timed.refs[0], time: { kind: "interval", start: "2026-10-20T09:00:00+09:00", end: "2026-10-20T09:30:00+09:00", timezone: zone } },
        { id: dated.schedule_id, title: "書類の整理", done: false, ref: dated.refs[0], time: { kind: "date", local_date: day, estimated_minutes: 30 } },
      ] });
      expect(view.tasks.items.map(row => [row.title, row.reason])).toEqual([["粗大ごみを申し込む", "overdue"], ["請求書を確認する", "due"]]);
      expect(view.tasks.items[0]).toMatchObject({ id: overdue.task_id, deadline: { kind: "date", due_on: plus(day, -2) }, intended_on: null, refs: overdue.refs });
      expect(view.tasks.items[1].id).toBe(dueToday.task_id);
      expect(view.chores.items).toEqual([{ chore_id: bath.chore_id, name: "風呂掃除", last_performed_on: null, next_on: day, target: { kind: "materialize", as_of: day }, refs: expect.any(Array) }]);
      expect(view.bills.items).toEqual([{ id: power.id, title: "電気料金", due_on: plus(day, 3), overdue: false, outstanding_amount: "5400" }]);
      // 7 rows: 2 plans, 2 Tasks, 1 chore, the review line, 1 bill.
      expect(view.schedules.items.length + view.tasks.items.length + view.chores.items.length + (view.review ? 1 : 0) + view.bills.items.length).toBe(7);
    }, 60_000);

    it("keeps every plan and Task of a day with more than 100 Activities", async () => {
      const owner = randomUUID();
      for (let index = 0; index < 101; index++) await activities.createActivity(owner, { ...key(), title: `活動${index}`, time: { kind: "unknown", local_date: day }, domains: [] });
      const meeting = await plan(owner, "夜の会議", { kind: "interval", start: at("21:00"), end: at("22:00"), timezone: zone });
      const intended = await task(owner, "今日やる", { intended_on: day });
      const view = await read(owner);
      expect(view.schedules.items.map(row => row.id)).toEqual([meeting.schedule_id]);
      expect(view.tasks.items.map(row => [row.id, row.reason])).toEqual([[intended.task_id, "intended"]]);
    }, 120_000);

    it("marks a plan done by an active user-confirmed linked actual, and the row's refs drive the Commands", async () => {
      const owner = randomUUID();
      const walk = await plan(owner, "散歩", { kind: "date", local_date: day, estimated_minutes: 20 });
      const row = (await read(owner)).schedules.items[0];
      expect(row.done).toBe(false);
      const recorded = await activities.recordFromSchedule(owner, { ...key(), schedule: row.ref });
      expect((await read(owner)).schedules.items[0]).toMatchObject({ id: walk.schedule_id, done: true });
      await activities.cancelActivity(owner, { ...key(), activity_id: recorded.activity_id, expected_revisions: recorded.refs });
      expect((await read(owner)).schedules.items[0].done).toBe(false);
      // An actual not confirmed by the person does not make the plan done.
      const estimated = await activities.recordFromSchedule(owner, { ...key(), schedule: row.ref });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='estimated' WHERE owner_id=$1 AND id=$2", [owner, estimated.activity_id]));
      expect((await read(owner)).schedules.items[0].done).toBe(false);

      // Task: complete with the row's refs, reopen with the result's; postpone to the next day and back.
      const errand = await task(owner, "用事", { intended_on: day });
      const taskRow = (await read(owner)).tasks.items[0];
      const done = await tasks.completeTask(owner, { ...key(), task_id: taskRow.id, expected_revisions: taskRow.refs, completed_on: day });
      expect((await read(owner)).tasks.items).toEqual([]);
      await tasks.reopenTask(owner, { ...key(), task_id: errand.task_id, expected_revisions: done.refs });
      const again = (await read(owner)).tasks.items[0];
      const moved = await tasks.postponeTask(owner, { ...key(), task_id: again.id, expected_revisions: again.refs, intended_on: plus(day, 1) });
      expect((await read(owner)).tasks.items).toEqual([]);
      await tasks.postponeTask(owner, { ...key(), task_id: again.id, expected_revisions: moved.refs, intended_on: day });
      expect((await read(owner)).tasks.items.map(item => item.id)).toEqual([errand.task_id]);
    }, 60_000);

    it("lists chores whose next is on or before the day, oldest first, with household.record's refs", async () => {
      const owner = randomUUID();
      const later = await chore(owner, "あした", plus(day, 1));
      const now = await chore(owner, "きょう", day);
      const old = await chore(owner, "三日前", plus(day, -3));
      // The oldest one has a pending occurrence three days ago.
      const routine = (await household.getChore(owner, old.chore_id, plus(day, -3))).current_routine!;
      await tasks.materializeNext(owner, { ...key(), routine_id: routine.routine.id, expected_revisions: routine.refs, as_of: plus(day, -3) });
      const view = await read(owner);
      expect(view.chores.items.map(row => [row.name, row.next_on, row.target.kind])).toEqual([["三日前", plus(day, -3), "occurrence"], ["きょう", day, "materialize"]]);
      expect(view.chores.items.some(row => row.chore_id === later.chore_id)).toBe(false);
      // The pending occurrence is the chore's row, not a separate overdue Task row.
      expect(view.tasks.items).toEqual([]);
      // Each row records with its own refs and no Activity; the next candidate and last day then match the chore list.
      for (const row of view.chores.items) {
        await household.record(owner, { ...key(), expected_revisions: row.refs, chore_id: row.chore_id, completed_on: day, target: row.target, activity: { action: "none" }, products: [] });
      }
      expect((await read(owner)).chores.items).toEqual([]);
      const list = await household.listChores(owner, { as_of: day });
      const listed = list.items.find(item => item.chore.id === now.chore_id)!;
      expect(listed).toMatchObject({ last_performed_on: day, current_routine: { next_candidate: plus(day, 7) } });
      // As of a week later the chore is due again, with the same last day the list shows.
      const week = await read(owner, plus(day, 7));
      expect(week.chores.items.find(row => row.chore_id === now.chore_id)).toMatchObject({ last_performed_on: day, next_on: plus(day, 7) });
    }, 60_000);

    it("lists habits (#230 B02): today's occurrence to make, a pending one, never a chore's Routine, finished with the row's refs", async () => {
      const owner = randomUUID();
      const routine = (title: string, anchor: string, domains: string[] = []) => tasks.createRoutine(owner, { ...key(), title, domains, rule: { kind: "weekly", timezone: zone, anchor_on: anchor, weekdays: [weekday(anchor)] } });
      // None: a Routine without a habit day. A habit on the day, one from 2 days before with its pending occurrence, one paused.
      const empty = await read(owner);
      expect(empty.habits).toEqual({ items: [], has_more: false });
      const stretch = await routine("ストレッチ", day);
      const diary = await routine("日記", plus(day, -2));
      const tomorrow = await routine("あしたの習慣", plus(day, 1));
      const missed = await tasks.materializeNext(owner, { ...key(), routine_id: diary.routine_id, expected_revisions: diary.refs, as_of: plus(day, -2) });
      const paused = await routine("休止中", day);
      await tasks.pauseRoutine(owner, { ...key(), routine_id: paused.routine_id, expected_revisions: paused.refs, paused_on: plus(day, -1) });
      await chore(owner, "風呂掃除", day);
      const view = await read(owner);
      expect(view.habits.items.map(row => [row.title, row.on, row.target.kind])).toEqual([["日記", plus(day, -2), "occurrence"], ["ストレッチ", day, "materialize"]]);
      expect(view.habits.items.some(row => row.routine_id === tomorrow.routine_id)).toBe(false);
      // A Routine's occurrence is the habit's (or the chore's) row, not a Task row.
      expect(view.tasks.items).toEqual([]);
      expect(view.chores.items.map(row => row.name)).toEqual(["風呂掃除"]);
      const [old, now] = view.habits.items;
      expect(old).toMatchObject({ routine_id: diary.routine_id, target: { kind: "occurrence", task_id: missed.task_id } });
      expect(old.refs.map(ref => ref.type).sort()).toEqual(["routine", "task"]);
      expect(now.refs).toEqual(stretch.refs);

      // The pending one: complete with its refs; today's one: materialize with its refs, then complete with the result's.
      const completed = await tasks.completeTask(owner, { ...key(), task_id: missed.task_id, expected_revisions: old.refs, completed_on: day });
      const made = await tasks.materializeNext(owner, { ...key(), routine_id: now.routine_id, expected_revisions: now.refs, as_of: day });
      expect(made.occurrence_on).toBe(day);
      const finished = await tasks.completeTask(owner, { ...key(), task_id: made.task_id, expected_revisions: made.refs, completed_on: day });
      expect((await read(owner)).habits.items).toEqual([]);
      // Undone: the made occurrence is pending again and listed as that Task, still as a habit.
      await tasks.reopenTask(owner, { ...key(), task_id: made.task_id, expected_revisions: finished.refs });
      const reopened = await read(owner);
      expect(reopened.habits.items.map(row => [row.title, row.target])).toEqual([["ストレッチ", { kind: "occurrence", task_id: made.task_id }]]);
      expect(reopened.tasks.items).toEqual([]);
      // Postponed past the day, it is not asked for on the day.
      const moved = await tasks.postponeTask(owner, { ...key(), task_id: made.task_id, expected_revisions: reopened.habits.items[0].refs, intended_on: plus(day, 1) });
      expect((await read(owner)).habits.items).toEqual([]);
      expect((await read(owner, plus(day, 1))).habits.items.map(row => [row.title, row.target.kind])).toEqual([["あしたの習慣", "materialize"], ["ストレッチ", "occurrence"]]);
      // A retired Routine's open occurrence is an ordinary Task again.
      const retired = await tasks.retireRoutine(owner, { ...key(), routine_id: stretch.routine_id, expected_revisions: [moved.refs.find(ref => ref.type === "routine")!] });
      expect(retired).toBeTruthy();
      expect((await read(owner, plus(day, 1))).tasks.items.map(row => [row.id, row.reason])).toEqual([[made.task_id, "intended"]]);
      expect(completed.refs.length).toBeGreaterThan(0);
    }, 60_000);

    it("lists open bills due within the day and the next 6 days or overdue, by due date", async () => {
      const owner = randomUUID();
      await bill(owner, "8日目", plus(day, 7));
      await bill(owner, "期限不明", null);
      const seventh = await bill(owner, "7日目", plus(day, 6));
      const late = await bill(owner, "期限切れ", plus(day, -1), 300);
      const cancelled = await bill(owner, "取消", day);
      await finance.saveBill(owner, { ...key(), expected_revisions: cancelled.refs, id: cancelled.id, title: "取消", contract_id: null, amount: 1000, due_on: day, state: "cancelled" });
      const view = await read(owner);
      expect(view.bills.items).toEqual([
        { id: late.id, title: "期限切れ", due_on: plus(day, -1), overdue: true, outstanding_amount: "300" },
        { id: seventh.id, title: "7日目", due_on: plus(day, 6), overdue: false, outstanding_amount: "1000" },
      ]);
    }, 60_000);

    it("applies Home's display rule to every row and leaves the review count out while Home is restricted", async () => {
      const owner = randomUUID();
      const shown = await plan(owner, "買い物", { kind: "date", local_date: day, estimated_minutes: 10 });
      await plan(owner, "会議", { kind: "date", local_date: day, estimated_minutes: 10 }, { domains: ["work"] });
      const errand = await task(owner, "用事", { intended_on: day });
      await task(owner, "資料", { intended_on: day, domains: ["work"] });
      await review(owner, 1);
      expect((await read(owner)).schedules.items).toHaveLength(2);
      await settings.save(owner, { ...key(), expected_revision: 0, config: { ...defaultSettings(), home_work: false } });
      const view = await read(owner);
      expect(view).toMatchObject({ restricted: true, review: null });
      expect(view.schedules.items.map(row => row.id)).toEqual([shown.schedule_id]);
      expect(view.tasks.items.map(row => row.id)).toEqual([errand.task_id]);
    }, 60_000);
  });
}
suite("LP2 embedded today Query", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL today Query", () => new PgLp2Store(new Pool({ connectionString: url })));
