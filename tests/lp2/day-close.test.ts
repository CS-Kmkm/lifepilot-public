import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2DayCloseService } from "../../src/lp2/day-close";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

// #231 B10 (#216/#217): query-time estimated actuals and atomic single-transaction day close.
const zone = "Asia/Tokyo";
const day = "2026-10-20";
const nowAt = new Date(`${day}T21:00:00+09:00`);
const key = () => ({ operation_key: randomUUID() });
const at = (time: string, d = day) => `${d}T${time}:00+09:00`;
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();

describe("LP2 B10 estimated actuals and atomic day close", () => {
  let store: Lp2Store;
  let dayClose: Lp2DayCloseService;
  let schedules: Lp2ScheduleService;
  let household: Lp2HouseholdService;
  let food: Lp2FoodService;

  const activeActivities = (owner: string) =>
    store.read(owner, async tx =>
      (await tx.query<{ title: string | null; duration_minutes: number | null }>(
        "SELECT a.title, a.duration_minutes FROM lp2.activities a JOIN lp2.records r USING(owner_id,id) WHERE a.owner_id=$1 AND r.status='active'",
        [owner],
      )).rows,
    );

  beforeAll(async () => {
    store = new EmbeddedLp2Store();
    await store.initialize();
    const fixedNow = () => nowAt;
    dayClose = new Lp2DayCloseService(store, { now: fixedNow });
    schedules = new Lp2ScheduleService(store);
    household = new Lp2HouseholdService(store);
    food = new Lp2FoodService(store);
  }, 60_000);

  afterAll(async () => {
    await store?.close();
  });

  it("derives estimated actuals at query time only for elapsed eligible items, excluding background/protected/work/sleep and >7-day window", async () => {
    const owner = randomUUID();
    // Eligible elapsed reserved schedule
    await schedules.createSchedule(owner, {
      ...key(),
      title: "朝のストレッチ",
      time: { kind: "interval", start: at("07:00"), end: at("07:30"), timezone: zone },
      domains: ["exercise"],
    });
    // Excluded: work background, protected slot, sleep domain, future slot
    await schedules.createSchedule(owner, {
      ...key(),
      title: "勤務背景",
      time: { kind: "interval", start: at("09:00"), end: at("18:00"), timezone: zone },
      occupancy: "background",
      domains: ["work"],
    });
    await schedules.createSchedule(owner, {
      ...key(),
      title: "保護枠",
      time: { kind: "interval", start: at("12:00"), end: at("13:00"), timezone: zone },
      occupancy: "protected",
      domains: [],
    });
    await schedules.createSchedule(owner, {
      ...key(),
      title: "仮眠",
      time: { kind: "interval", start: at("14:00"), end: at("14:30"), timezone: zone },
      domains: ["sleep"],
    });
    await schedules.createSchedule(owner, {
      ...key(),
      title: "夜の予定",
      time: { kind: "interval", start: at("22:00"), end: at("23:00"), timezone: zone },
      domains: [],
    });
    // Eligible >7 days ago (must not appear in unclosed prompt or be closable)
    await schedules.createSchedule(owner, {
      ...key(),
      title: "10日前の予定",
      time: { kind: "date", local_date: "2026-10-10", estimated_minutes: 15 },
      domains: [],
    });

    const view = await dayClose.view(owner, { date: day, tz: zone });
    expect(view.closable).toBe(true);
    expect(view.estimated.rows.map(r => r.title)).toEqual(["朝のストレッチ"]);
    expect(view.estimated.totals.count).toBe(1);
    expect(view.estimated.totals.minutes).toBe(30);
    expect(view.unclosed.days).toEqual([]);

    // Canonical activities table must remain untouched by estimation
    expect(await activeActivities(owner)).toHaveLength(0);

    // >7 days old is not closable and refused by close()
    const oldView = await dayClose.view(owner, { date: "2026-10-10", tz: zone });
    expect(oldView.closable).toBe(false);
    expect(oldView.estimated.rows.map(r => r.title)).toEqual(["10日前の予定"]);
    await expect(
      dayClose.close(owner, {
        operation_key: randomUUID(),
        date: "2026-10-10",
        tz: zone,
        items: [{ ref_type: oldView.estimated.rows[0].ref.type, ref_id: oldView.estimated.rows[0].ref.id, revision: oldView.estimated.rows[0].ref.revision, action: "as_planned" }],
      }),
    ).rejects.toMatchObject({ code: "day_close_window" });
  });

  it("applies ACC-12 (modified exercise 30->20m + chore + meal plan) atomically in one transaction and supports idempotent resend", async () => {
    const owner = randomUUID();
    const exercise = await schedules.createSchedule(owner, {
      ...key(),
      title: "ランニング",
      time: { kind: "date", local_date: day, estimated_minutes: 30 },
      domains: ["exercise"],
    });
    await household.createChore(owner, {
      ...key(),
      name: "皿洗い",
      routine: { title: "皿洗い", rule: { kind: "weekly", timezone: zone, anchor_on: day, weekdays: [weekday(day)] } },
    });
    const mealPlan = {
      kind: "plan" as const,
      title: "夕食の献立",
      occurred_on: day,
      items: [{ kind: "external" as const, description: "焼き魚定食", quantity: null, unit: null }],
    };
    await food.record(owner, {
      ...mealPlan,
      ...key(),
      expected_revisions: (await food.preview(owner, mealPlan)).refs,
    });

    const before = await dayClose.view(owner, { date: day, tz: zone });
    expect(before.estimated.rows).toHaveLength(3);

    const exRow = before.estimated.rows.find(r => r.ref.id === exercise.schedule_id)!;
    const choreRow = before.estimated.rows.find(r => r.source === "chore")!;
    const mealRow = before.estimated.rows.find(r => r.source === "meal_plan")!;

    const opKey = randomUUID();
    const payload = {
      operation_key: opKey,
      date: day,
      tz: zone,
      items: [
        { ref_type: exRow.ref.type, ref_id: exRow.ref.id, revision: exRow.ref.revision, action: "modified" as const, changes: { duration_minutes: 20 } },
        { ref_type: choreRow.ref.type, ref_id: choreRow.ref.id, revision: choreRow.ref.revision, action: "as_planned" as const },
        { ref_type: mealRow.ref.type, ref_id: mealRow.ref.id, revision: mealRow.ref.revision, action: "as_planned" as const },
      ],
    };

    const first = await dayClose.close(owner, payload);
    expect(first.applied).toHaveLength(3);

    // Resending with the exact same operation_key replays without duplicating records
    const replay = await dayClose.close(owner, payload);
    expect(replay).toEqual(first);

    // All 3 estimated rows disappear after close
    const after = await dayClose.view(owner, { date: day, tz: zone });
    expect(after.estimated.rows).toHaveLength(0);

    // Confirmed activity reflects the modified 20 minutes
    const rows = await activeActivities(owner);
    const runItem = rows.find(i => i.title === "ランニング");
    expect(runItem).toBeTruthy();
    expect(runItem?.duration_minutes).toBe(20);
  });

  it("rolls back the entire transaction when any item has a stale revision", async () => {
    const owner = randomUUID();
    const s1 = await schedules.createSchedule(owner, {
      ...key(),
      title: "読書",
      time: { kind: "date", local_date: day, estimated_minutes: 25 },
      domains: ["learning"],
    });
    const s2 = await schedules.createSchedule(owner, {
      ...key(),
      title: "掃除",
      time: { kind: "date", local_date: day, estimated_minutes: 15 },
      domains: ["household"],
    });

    const before = await dayClose.view(owner, { date: day, tz: zone });
    const r1 = before.estimated.rows.find(r => r.ref.id === s1.schedule_id)!;
    const r2 = before.estimated.rows.find(r => r.ref.id === s2.schedule_id)!;

    await expect(
      dayClose.close(owner, {
        operation_key: randomUUID(),
        date: day,
        tz: zone,
        items: [
          { ref_type: r1.ref.type, ref_id: r1.ref.id, revision: r1.ref.revision, action: "as_planned" },
          { ref_type: r2.ref.type, ref_id: r2.ref.id, revision: r2.ref.revision + 99, action: "as_planned" },
        ],
      }),
    ).rejects.toThrow();

    // Neither item was applied
    const after = await dayClose.view(owner, { date: day, tz: zone });
    expect(after.estimated.rows).toHaveLength(2);
    expect(await activeActivities(owner)).toHaveLength(0);
  });
});
