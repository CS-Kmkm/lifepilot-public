import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dayCloseWindowDays } from "../../src/contracts/lp2-day-close";
import type { FoodContent } from "../../src/contracts/lp2-food";
import { Lp2DayCloseService } from "../../src/lp2/day-close";
import { clockAt, estimatedDaysInTransaction, Lp2EstimatedActualsService } from "../../src/lp2/estimated-actuals";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import { addDays } from "../../src/lp2/time";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";

/**
 * #266 A2: the day close reads its day and the days before it in one set of statements. The rows of each day are the
 * ones the day has on its own, and neither more days with estimates nor more plans on them add statements.
 */
const zone = "Asia/Tokyo", today = "2026-10-20", now = new Date(`${today}T21:00:00+09:00`);
const key = () => ({ operation_key: randomUUID() });
const past = Array.from({ length: dayCloseWindowDays }, (_, index) => addDays(today, -(index + 1)));
const everyDay = [0, 1, 2, 3, 4, 5, 6];

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, log: string[], counted: Lp2DayCloseService, single: Lp2EstimatedActualsService;
    beforeAll(async () => {
      store = factory(); await store.initialize(); log = [];
      const wrap = (tx: SqlConnection): SqlConnection => ({ query: <T extends object>(sql: string, values?: unknown[]) => { log.push(sql); return tx.query<T>(sql, values); } });
      const spy: Lp2Store = { initialize: () => store.initialize(), close: async () => undefined, transact: (owner, work) => store.transact(owner, tx => work(wrap(tx))),
        read: (owner, work) => store.read(owner, tx => work(wrap(tx))), query: (owner, sql, values) => store.query(owner, sql, values) };
      counted = new Lp2DayCloseService(spy, { now: () => now }); single = new Lp2EstimatedActualsService(store, { now: () => now });
    }, 120000);
    afterAll(async () => { await store?.close(); });
    const view = async (owner: string, date = today) => { log.length = 0; const result = await counted.view(owner, { date, tz: zone }); return { result, statements: log.length }; };

    /** Plans, a meal plan, habits of both rules and a chore with timed occurrences, on each of the days. */
    async function seed(owner: string, days: string[]) {
      const schedules = new Lp2ScheduleService(store), household = new Lp2HouseholdService(store), food = new Lp2FoodService(store);
      const tasks = new Lp2TaskService(store, { now: () => new Date(`${addDays(today, -9)}T12:00:00+09:00`) });
      for (const day of days) {
        await schedules.createSchedule(owner, { ...key(), title: `散歩 ${day}`, time: { kind: "interval", start: `${day}T07:00:00+09:00`, end: `${day}T07:30:00+09:00`, timezone: zone }, domains: ["exercise"] });
        // Across midnight: it belongs to the day it starts on, and today's has not ended.
        await schedules.createSchedule(owner, { ...key(), title: `夜更かし ${day}`, time: { kind: "interval", start: `${day}T23:30:00+09:00`, end: `${addDays(day, 1)}T00:30:00+09:00`, timezone: zone }, domains: [] });
        await schedules.createSchedule(owner, { ...key(), title: `用事 ${day}`, time: { kind: "date", local_date: day, estimated_minutes: null }, domains: [] });
        const plan = { kind: "plan", title: `献立 ${day}`, occurred_on: day } as FoodContent;
        await food.record(owner, { ...plan, ...key(), expected_revisions: (await food.preview(owner, plan)).refs });
      }
      const anchor_on = addDays(today, -8);
      await tasks.createRoutine(owner, { ...key(), title: "毎日の習慣", note: "", domains: [], rule: { kind: "weekly", timezone: zone, anchor_on, weekdays: everyDay } });
      await tasks.createRoutine(owner, { ...key(), title: "週2の習慣", note: "", domains: ["exercise"], rule: { kind: "weekly", timezone: zone, anchor_on, weekdays: [1, 4] } });
      await tasks.createRoutine(owner, { ...key(), title: "完了から3日", note: "", domains: [], rule: { kind: "after_completion", timezone: zone, anchor_on: addDays(today, -4), interval_days: 3 } });
      const pending = await tasks.createRoutine(owner, { ...key(), title: "未完了の回", note: "", domains: [], rule: { kind: "weekly", timezone: zone, anchor_on, weekdays: everyDay } });
      await tasks.materializeNext(owner, { ...key(), routine_id: pending.routine_id, expected_revisions: (await tasks.getRoutine(owner, pending.routine_id, addDays(today, -2))).refs, as_of: addDays(today, -2) });
      await household.createChore(owner, { ...key(), name: "皿洗い", routine: { title: "皿洗い", rule: { kind: "weekly", timezone: zone, anchor_on, weekdays: everyDay }, schedule: { start_time: "19:00", duration_minutes: 20, occupancy: "reserved" } } });
      await tasks.extendSchedules(owner, key());
    }

    it("gives each day the rows it has on its own, and the same unclosed counts", async () => {
      const owner = randomUUID(), foreign = randomUUID();
      await seed(owner, [today, ...past, addDays(today, -30), addDays(today, 1)]); await seed(foreign, [today]);
      const days = [today, ...past, addDays(today, -30), addDays(today, 1), "2026-10-20"], tasks = new Lp2TaskService(store);
      const together = await store.read(owner, tx => estimatedDaysInTransaction(tx, owner, tasks, days, zone, clockAt(now, zone)));
      expect([...together.keys()]).toEqual([...new Set(days)]);
      for (const day of new Set(days)) expect(together.get(day), day).toStrictEqual(await single.estimate(owner, { date: day, tz: zone }));
      // What the fixture is for, so that equal does not mean equally empty.
      const titles = (day: string) => together.get(day)!.rows.map(row => row.title);
      expect(titles(today)).toEqual([`散歩 ${today}`, `用事 ${today}`, "毎日の習慣", "皿洗い", `献立 ${today}`]);
      expect(titles(addDays(today, -2))).toContain("未完了の回");
      expect(past.concat(today).filter(day => titles(day).includes("完了から3日"))).toEqual([addDays(today, -4)]);
      expect(past.filter(day => titles(day).includes("週2の習慣"))).toEqual(["2026-10-19", "2026-10-15"]);
      expect(together.get(past[0])!.rows.find(row => row.title === "皿洗い")).toMatchObject({ minutes: 20, time: { kind: "interval", start: `${past[0]}T19:00:00+09:00` } });
      expect(titles(past[0])).toContain(`夜更かし ${past[0]}`);
      expect(titles(addDays(today, 1))).toEqual([]);
      // One past day in full, written out: the single read shares the code, so equality alone would not show a common error.
      const monday = together.get("2026-10-19")!;
      expect(monday.rows.map(row => [row.title, row.category, row.source, row.ref.type, row.date, row.time.kind, row.minutes, row.actions.length])).toEqual([
        ["散歩 2026-10-19", "exercise", "schedule", "schedule", "2026-10-19", "interval", 30, 3], ["夜更かし 2026-10-19", "activity", "schedule", "schedule", "2026-10-19", "interval", 60, 3],
        ["用事 2026-10-19", "activity", "schedule", "schedule", "2026-10-19", "date", null, 3],
        ["毎日の習慣", "activity", "habit", "routine", "2026-10-19", "date", null, 2], ["週2の習慣", "exercise", "habit", "routine", "2026-10-19", "date", null, 2],
        ["皿洗い", "chore", "chore", "routine", "2026-10-19", "interval", 20, 3], ["献立 2026-10-19", "food", "meal_plan", "food_entry", "2026-10-19", "date", null, 3],
      ]);
      expect(monday.totals).toMatchObject({ count: 7, minutes: 110, unknown_minutes_count: 4 });
      for (const date of [today, past[2], addDays(today, -30)]) {
        const { result } = await view(owner, date);
        expect(result.estimated).toStrictEqual(together.get(date));
        expect(result.unclosed.days).toEqual(past.map(day => ({ date: day, count: together.get(day)!.rows.length })));
      }
    }, 120000);

    it("issues the same few statements for one day and for a full window", async () => {
      const one = randomUUID(), full = randomUUID();
      await seed(one, [today]); await seed(full, [today, ...past]);
      const small = await view(one), large = await view(full);
      expect(large.result.unclosed.days).toHaveLength(dayCloseWindowDays);
      expect(large.statements).toBe(small.statements);
      // Plans, Routines, their three state reads, occurrence plans, meals and the review count.
      expect(large.statements).toBeLessThanOrEqual(8);
    }, 120000);

    it("reads more than one batch of Routines (100) completely", async () => {
      const owner = randomUUID(), tasks = new Lp2TaskService(store), count = 101;
      for (let n = 0; n < count; n++) await tasks.createRoutine(owner, { ...key(), title: `習慣${String(n).padStart(3, "0")}`, note: "", domains: [], rule: { kind: "weekly", timezone: zone, anchor_on: past.at(-1)!, weekdays: everyDay } });
      const { result } = await view(owner);
      expect(result.estimated.rows.map(row => row.title)).toEqual(Array.from({ length: count }, (_, n) => `習慣${String(n).padStart(3, "0")}`));
      expect(result.unclosed.days).toEqual(past.map(date => ({ date, count })));
    }, 120000);
  });
}

suite("Day close scaling embedded typed store", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("Day close scaling real PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));
