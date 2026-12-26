import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EstimatedRow } from "../../src/contracts/lp2-day-close";
import type { FoodContent } from "../../src/contracts/lp2-food";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2DayCloseService } from "../../src/lp2/day-close";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2ProductService } from "../../src/lp2/products";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store } from "../../src/lp2/types";

/**
 * #231 B10 close-out (B10-01, B10-02): the ACC-12 regression list of the day close on synthetic data. ACC-12 itself,
 * 差分なし 0入力/確定1, an unknown outcome resent under the same key, 未実施 and 取消, all-or-nothing with food and stock,
 * estimates kept out of confirmed totals, and no money or stock estimated, plus the habit/chore time that 予定どおり
 * now records (B10-01).
 */
const zone = "Asia/Tokyo";
const day = "2026-10-20"; // a Tuesday
const tuesday = 2;
const nowAt = new Date(`${day}T21:00:00+09:00`);
const dayBefore = new Date("2026-10-19T12:00:00+09:00");
const key = () => ({ operation_key: randomUUID() });
const item = (row: EstimatedRow, action: "as_planned" | "modified" | "not_done", changes?: object) => ({ ref_type: row.ref.type, ref_id: row.ref.id, revision: row.ref.revision, action, ...(changes ? { changes } : {}) });

describe("LP2 B10 day close: ACC-12 regression list", () => {
  let store: Lp2Store, dayClose: Lp2DayCloseService, schedules: Lp2ScheduleService, household: Lp2HouseholdService, food: Lp2FoodService;
  let products: Lp2ProductService, inventory: Lp2InventoryService, activities: Lp2ActivityService, earlyTasks: Lp2TaskService;

  beforeAll(async () => {
    store = new EmbeddedLp2Store();
    await store.initialize();
    dayClose = new Lp2DayCloseService(store, { now: () => nowAt });
    schedules = new Lp2ScheduleService(store); household = new Lp2HouseholdService(store); food = new Lp2FoodService(store);
    products = new Lp2ProductService(store); inventory = new Lp2InventoryService(store); activities = new Lp2ActivityService(store);
    // Occurrence plans are made only for occurrences that have not started, so they are made the day before.
    earlyTasks = new Lp2TaskService(store, { now: () => dayBefore });
  }, 60_000);
  afterAll(async () => { await store?.close(); });

  const query = async <T extends object>(owner: string, sql: string, values: unknown[] = []) => store.read(owner, async tx => (await tx.query<T>(sql, [owner, ...values])).rows);
  /** Every record of the owner with its revision and status: equal snapshots mean nothing was written. */
  const snapshot = (owner: string) => query<{ record_type: string; id: string; revision: number; status: string }>(owner, "SELECT record_type,id,revision,status FROM lp2.records WHERE owner_id=$1 ORDER BY id");
  const movements = async (owner: string, product: string) => Number((await query<{ n: string | number }>(owner, `SELECT count(*) AS n FROM lp2.stock_movements m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id
    WHERE m.owner_id=$1 AND m.product_id=$2 AND r.status='active'`, [product]))[0].n);
  const activeActivities = (owner: string) => query<{ id: string; title: string; time_kind: string; duration_minutes: number | null; minutes: number | null; schedule_id: string | null; task_id: string | null }>(owner,
    `SELECT a.id,a.title,a.time_kind,a.duration_minutes,(extract(epoch FROM a.end_at-a.start_at)/60)::int AS minutes,
       (SELECT l.schedule_id FROM lp2.schedule_activity_links l WHERE l.owner_id=a.owner_id AND l.activity_id=a.id LIMIT 1) AS schedule_id,
       (SELECT t.task_id FROM lp2.task_activity_links t WHERE t.owner_id=a.owner_id AND t.activity_id=a.id LIMIT 1) AS task_id
     FROM lp2.activities a JOIN lp2.records r USING(owner_id,id) WHERE a.owner_id=$1 AND r.status='active' ORDER BY a.title`);
  /** Confirmed time of the day from the canonical summary: interval union plus duration-only minutes. */
  const confirmedMinutes = async (owner: string) => {
    const summary = await activities.timeSummary(owner, { from: day, to: day, tz: zone }) as unknown as { totals: { interval_union_minutes: number; duration_only_minutes: number } };
    return summary.totals.interval_union_minutes + summary.totals.duration_only_minutes;
  };
  const recordFood = async (owner: string, content: FoodContent) => (await food.record(owner, { ...content, ...key(), expected_revisions: (await food.preview(owner, content)).refs })).entry_id as string;
  /** A food product with 500 g observed, so a meal plan's stock line has stock to move. */
  async function stockProduct(owner: string, name: string) {
    const id = (await products.createProduct(owner, { ...key(), name, unit: "g", product_kind: "material", domains: ["food"] })).product_id;
    const value = { kind: "exact" as const, quantity: 500 };
    const impact = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: id, value });
    await inventory.recordCurrentObservation(owner, { ...key(), product_id: id, value, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    return id;
  }
  /** A weekly chore on the day with a reserved 19:00-19:20 occurrence plan made the day before. */
  async function chore(owner: string, name: string) {
    const made = await household.createChore(owner, { ...key(), name, routine: { title: name, rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [tuesday] }, schedule: { start_time: "19:00", duration_minutes: 20, occupancy: "reserved" } } });
    await earlyTasks.extendSchedules(owner, key());
    return made;
  }
  /** ACC-12: an exercise plan of 30 minutes, a chore and a meal plan that uses 120 g of a stock product. */
  async function acc12(owner: string) {
    const exercise = await schedules.createSchedule(owner, { ...key(), title: "ランニング", time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["exercise"] });
    const dishes = await chore(owner, "皿洗い");
    const salmon = await stockProduct(owner, "鮭");
    const meal = await recordFood(owner, { kind: "plan", title: "夕食の献立", occurred_on: day, ingredients: [{ product_id: salmon, quantity: 120, position: { kind: "before_first" } }] } as FoodContent);
    return { exercise: exercise.schedule_id as string, chore: dishes, salmon, meal };
  }
  const rowsOf = async (owner: string) => (await dayClose.view(owner, { date: day, tz: zone })).estimated;

  it("ACC-12: one changed field and one confirm make 3 actuals, stock moves once, and a resend with the same key writes nothing more", async () => {
    const owner = randomUUID();
    const made = await acc12(owner);
    const start = await snapshot(owner);
    const estimated = await rowsOf(owner);
    // Estimating writes nothing, moves no stock and counts nothing in the confirmed time.
    expect(await snapshot(owner)).toEqual(start);
    expect(await movements(owner, made.salmon)).toBe(0);
    expect(await confirmedMinutes(owner)).toBe(0);
    expect(estimated.rows.map(row => row.source).sort()).toEqual(["chore", "meal_plan", "schedule"]);
    expect(estimated.totals).toMatchObject({ count: 3, minutes: 50, unknown_minutes_count: 1 });
    // Money and stock are never estimated: only activity, exercise, chore and food rows exist.
    expect(estimated.rows.every(row => ["activity", "exercise", "chore", "food"].includes(row.category))).toBe(true);

    const run = estimated.rows.find(row => row.ref.id === made.exercise)!, dishes = estimated.rows.find(row => row.source === "chore")!, meal = estimated.rows.find(row => row.source === "meal_plan")!;
    expect(dishes).toMatchObject({ minutes: 20, time: { kind: "interval" } });
    const payload = { operation_key: randomUUID(), date: day, tz: zone, items: [item(run, "modified", { duration_minutes: 20 }), item(dishes, "as_planned"), item(meal, "as_planned")] };
    // 手入力1: one field of one row differs from the estimate.
    expect(payload.items.flatMap(entry => Object.keys((entry as { changes?: object }).changes ?? {}))).toEqual(["duration_minutes"]);

    const first = await dayClose.close(owner, payload);
    expect(first.applied.map(applied => applied.action)).toEqual(["modified", "as_planned", "as_planned"]);
    expect(await movements(owner, made.salmon)).toBe(1);
    const closed = await snapshot(owner);
    // An outcome the browser never learned is resent with the same key: the stored result, and not one more write.
    expect(await dayClose.close(owner, payload)).toEqual(first);
    expect(await snapshot(owner)).toEqual(closed);
    expect(await movements(owner, made.salmon)).toBe(1);
    // Only actuals, the intake, its stock movement and the chore's occurrence are new: no amount, no purchase.
    const before = new Set(start.map(row => row.id));
    expect([...new Set(closed.filter(row => !before.has(row.id)).map(row => row.record_type))].sort()).toEqual(["activity", "food_entry", "stock_movement", "task"]);

    expect((await rowsOf(owner)).rows).toEqual([]);
    const recorded = await activeActivities(owner);
    expect(recorded.find(row => row.title === "ランニング")).toMatchObject({ time_kind: "duration", duration_minutes: 20, schedule_id: made.exercise });
    // B10-01: the chore's 予定どおり records its 20 estimated minutes on its occurrence plan, linked to the performance.
    const choreActual = recorded.find(row => row.title === "皿洗い")!;
    expect(choreActual).toMatchObject({ time_kind: "interval", minutes: 20 });
    expect(choreActual.schedule_id).not.toBeNull();
    expect(choreActual.task_id).not.toBeNull();
    const performance = await query<{ state: string; completed_on: string }>(owner, "SELECT state,to_char(completed_on,'YYYY-MM-DD') AS completed_on FROM lp2.tasks WHERE owner_id=$1 AND id=$2", [choreActual.task_id]);
    expect(performance).toEqual([{ state: "completed", completed_on: day }]);
    const intakes = await query<{ id: string }>(owner, `SELECT e.id FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
      WHERE e.owner_id=$1 AND e.kind='intake' AND r.status='active' AND v.plan_id=$2`, [made.meal]);
    expect(intakes).toHaveLength(1);
    // The confirmed series now holds the confirmed 20 + 20 minutes and nothing of the former estimate's 30.
    expect(await confirmedMinutes(owner)).toBe(40);
  });

  it("差分なし: every row 予定どおり with no field is one confirm, and a habit's known time becomes its actual while unknown time stays unknown", async () => {
    const owner = randomUUID();
    await schedules.createSchedule(owner, { ...key(), title: "読書", time: { kind: "interval", start: `${day}T08:00:00+09:00`, end: `${day}T08:45:00+09:00`, timezone: zone }, domains: ["learning"] });
    const stretch = await earlyTasks.createRoutine(owner, { ...key(), title: "朝のストレッチ", rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [tuesday] }, domains: ["exercise"], schedule: { start_time: "07:00", duration_minutes: 30, occupancy: "reserved" } });
    await earlyTasks.createRoutine(owner, { ...key(), title: "日記", rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [tuesday] } });
    const estimated = await rowsOf(owner);
    expect(estimated.rows.map(row => [row.title, row.minutes])).toEqual([["読書", 45], ["日記", null], ["朝のストレッチ", 30]]);
    expect(estimated.totals).toMatchObject({ count: 3, minutes: 75, unknown_minutes_count: 1 });
    // 0入力/確定1: one request, no changes anywhere.
    const result = await dayClose.close(owner, { operation_key: randomUUID(), date: day, tz: zone, items: estimated.rows.map(row => item(row, "as_planned")) });
    expect(result.applied).toHaveLength(3);
    expect((await rowsOf(owner)).rows).toEqual([]);
    const recorded = await activeActivities(owner);
    // B10-01: the habit's 30 minutes are recorded on its occurrence plan and linked to its occurrence; 日記 had no time
    // and records none (never 0 minutes).
    expect(recorded.map(row => row.title)).toEqual(["朝のストレッチ", "読書"]);
    const habit = recorded.find(row => row.title === "朝のストレッチ")!;
    expect(habit).toMatchObject({ time_kind: "interval", minutes: 30 });
    expect(habit.schedule_id).not.toBeNull();
    expect((await query<{ routine_id: string; state: string }>(owner, "SELECT routine_id,state FROM lp2.tasks WHERE owner_id=$1 AND id=$2", [habit.task_id]))[0]).toEqual({ routine_id: stretch.routine_id, state: "completed" });
    const diary = await query<{ state: string }>(owner, "SELECT t.state FROM lp2.tasks t JOIN lp2.routines r ON r.owner_id=t.owner_id AND r.id=t.routine_id WHERE t.owner_id=$1 AND r.title='日記'");
    expect(diary).toEqual([{ state: "completed" }]);
    expect(await confirmedMinutes(owner)).toBe(75);
  });

  it("予定どおり on a habit whose occurrence plan is a date with no length records the minutes the estimate showed (its task's), and unknown stays unknown", async () => {
    const owner = randomUUID(), tasks = new Lp2TaskService(store, { now: () => nowAt });
    const datePlan = async (title: string, estimate: number | null) => {
      const made = await earlyTasks.createRoutine(owner, { ...key(), title, rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [tuesday] }, domains: ["exercise"], schedule: { start_time: "07:00", duration_minutes: 30, occupancy: "reserved" } });
      await earlyTasks.extendSchedules(owner, key());
      // The person corrects the day's occurrence plan to a date plan without a length.
      const [link] = await query<{ schedule_id: string }>(owner, "SELECT schedule_id FROM lp2.routine_schedules WHERE owner_id=$1 AND routine_id=$2 AND occurrence_on=$3::date", [made.routine_id, day]);
      const plan = await schedules.getSchedule(owner, link.schedule_id);
      await schedules.correctSchedule(owner, { ...key(), schedule_id: link.schedule_id, expected_revisions: plan.refs, title, time: { kind: "date", local_date: day, estimated_minutes: null }, domains: ["exercise"] });
      // The occurrence itself carries the estimate (or none).
      const routine = await tasks.getRoutine(owner, made.routine_id, day);
      const { task_id } = await tasks.materializeNext(owner, { ...key(), routine_id: made.routine_id, expected_revisions: routine.refs, as_of: day });
      if (estimate !== null) {
        const task = await tasks.getTask(owner, task_id);
        await tasks.correctTask(owner, { ...key(), task_id, title, note: "", domains: ["exercise"], intended_on: day, estimated_minutes: estimate, deadline: { kind: "none" }, expected_revisions: task.refs });
      }
      return link.schedule_id;
    };
    const known = await datePlan("体操", 25), unknown = await datePlan("柔軟", null);
    const estimated = await rowsOf(owner);
    expect(estimated.rows.map(row => [row.title, row.time.kind, row.minutes])).toEqual([["体操", "date", 25], ["柔軟", "date", null]]);
    await dayClose.close(owner, { operation_key: randomUUID(), date: day, tz: zone, items: estimated.rows.map(row => item(row, "as_planned")) });
    const recorded = await activeActivities(owner);
    // LOW-1: the 25 minutes shown are recorded on the plan, not dropped to unknown; no minutes shown stays unknown, never 0.
    expect(recorded.map(row => [row.title, row.time_kind, row.duration_minutes, row.schedule_id])).toEqual([["体操", "duration", 25, known], ["柔軟", "unknown", null, unknown]]);
    expect(await confirmedMinutes(owner)).toBe(25);
  });

  it("未実施 (やらなかった) on a plan, a meal plan, a habit and a chore removes each estimate and records nothing, with no stock moved", async () => {
    const owner = randomUUID();
    const made = await acc12(owner);
    await earlyTasks.createRoutine(owner, { ...key(), title: "瞑想", rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [tuesday] } });
    const estimated = await rowsOf(owner);
    expect(estimated.rows).toHaveLength(4);
    await dayClose.close(owner, { operation_key: randomUUID(), date: day, tz: zone, items: estimated.rows.map(row => item(row, "not_done")) });
    expect((await rowsOf(owner)).rows).toEqual([]);
    expect(await activeActivities(owner)).toEqual([]);
    expect(await movements(owner, made.salmon)).toBe(0);
    expect(await confirmedMinutes(owner)).toBe(0);
    const status = await query<{ id: string; status: string }>(owner, "SELECT id,status FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id", [[made.exercise, made.meal]]);
    expect(status.map(row => row.status)).toEqual(["cancelled", "cancelled"]);
    const tasks = await query<{ state: string }>(owner, "SELECT state FROM lp2.tasks WHERE owner_id=$1 ORDER BY state");
    expect(tasks).toEqual([{ state: "skipped" }, { state: "skipped" }]);
  });

  it("取消: a cancelled plan leaves the estimate, and an actual made by the close stays cancellable afterwards", async () => {
    const owner = randomUUID();
    const walk = await schedules.createSchedule(owner, { ...key(), title: "散歩", time: { kind: "date", local_date: day, estimated_minutes: 20 }, domains: [] });
    const tidy = await schedules.createSchedule(owner, { ...key(), title: "片付け", time: { kind: "date", local_date: day, estimated_minutes: 10 }, domains: [] });
    const plan = await schedules.getSchedule(owner, walk.schedule_id);
    await schedules.cancelSchedule(owner, { ...key(), schedule_id: walk.schedule_id, expected_revisions: plan.refs });
    const estimated = await rowsOf(owner);
    expect(estimated.rows.map(row => row.ref.id)).toEqual([tidy.schedule_id]);
    const result = await dayClose.close(owner, { operation_key: randomUUID(), date: day, tz: zone, items: [item(estimated.rows[0], "as_planned")] });
    const actual = result.applied[0].refs.find(ref => ref.type === "activity")!;
    expect(await confirmedMinutes(owner)).toBe(10);
    await activities.cancelActivity(owner, { ...key(), activity_id: actual.id, expected_revisions: [actual] });
    expect(await activeActivities(owner)).toEqual([]);
    expect(await confirmedMinutes(owner)).toBe(0);
  });

  it("all or nothing: one stale row refuses the whole day, with no actual, no intake, no stock movement and no completion written", async () => {
    const owner = randomUUID();
    const made = await acc12(owner);
    await schedules.createSchedule(owner, { ...key(), title: "古い行", time: { kind: "date", local_date: day, estimated_minutes: 5 }, domains: [] });
    const estimated = await rowsOf(owner);
    expect(estimated.rows).toHaveLength(4);
    const start = await snapshot(owner);
    const items = estimated.rows.map(row => row.title === "古い行" ? { ...item(row, "as_planned"), revision: row.ref.revision + 1 } : item(row, "as_planned"));
    await expect(dayClose.close(owner, { operation_key: randomUUID(), date: day, tz: zone, items })).rejects.toMatchObject({ code: "revision_conflict" });
    expect(await snapshot(owner)).toEqual(start);
    expect(await movements(owner, made.salmon)).toBe(0);
    expect((await rowsOf(owner)).rows).toHaveLength(4);
  });

  it("never estimates work or sleep plans, work backgrounds, protected slots or Routines with those Domains", async () => {
    const owner = randomUUID();
    const interval = (start: string, end: string) => ({ kind: "interval" as const, start: `${day}T${start}:00+09:00`, end: `${day}T${end}:00+09:00`, timezone: zone });
    await schedules.createSchedule(owner, { ...key(), title: "睡眠", time: interval("00:00", "06:00"), domains: ["sleep"] });
    await schedules.createSchedule(owner, { ...key(), title: "会議", time: interval("10:00", "11:00"), domains: ["work"] });
    await schedules.createSchedule(owner, { ...key(), title: "勤務背景", time: interval("09:00", "18:00"), occupancy: "background", domains: [] });
    await schedules.createSchedule(owner, { ...key(), title: "保護枠", time: interval("12:00", "13:00"), occupancy: "protected", domains: [] });
    await earlyTasks.createRoutine(owner, { ...key(), title: "日報", rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [tuesday] }, domains: ["work"] });
    await earlyTasks.createRoutine(owner, { ...key(), title: "通勤", rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [tuesday] }, domains: [], schedule: { start_time: "08:00", duration_minutes: 60, occupancy: "background" } });
    await schedules.createSchedule(owner, { ...key(), title: "散歩", time: interval("17:00", "17:30"), domains: [] });
    expect((await rowsOf(owner)).rows.map(row => row.title)).toEqual(["散歩"]);
  });
});
