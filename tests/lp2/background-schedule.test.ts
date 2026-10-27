import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { requestHash, requestLabels, runCommand } from "../../src/lp2/kernel";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2ReviewSearchService } from "../../src/lp2/review-search";
import { Lp2ScheduleService, scheduleInputSchema } from "../../src/lp2/schedule";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import { Lp2TimelineService } from "../../src/lp2/timeline";
import type { Lp2Store } from "../../src/lp2/types";
import { Lp2WorkService } from "../../src/lp2/work";

// #97: background and protected-time plans occupy no time and are never a source of actuals.
const tokyo = (time: string, date = "2026-10-14") => `${date}T${time}:00+09:00`;
const day = { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo" };
const shift = (extra: Record<string, unknown> = {}) => ({ operation_key: randomUUID(), title: "勤務", time: { kind: "interval", start: tokyo("09:00"), end: tokyo("18:00"), timezone: "Asia/Tokyo" }, domains: ["work"], occupancy: "background", ...extra });
const rest = (extra: Record<string, unknown> = {}) => ({ operation_key: randomUUID(), title: "休息を守る", time: { kind: "date", local_date: "2026-10-14" }, domains: [], occupancy: "background", ...extra });
const meeting = () => ({ operation_key: randomUUID(), title: "会議", time: { kind: "interval", start: tokyo("10:00"), end: tokyo("11:00"), timezone: "Asia/Tokyo" }, domains: ["work"] });
const count = async (store: Lp2Store, owner: string, table: string) => Number((await store.query<{ n: string | number }>(owner, `SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store; let schedules: Lp2ScheduleService; let activities: Lp2ActivityService;
    beforeAll(async () => { store = factory(); await store.initialize(); schedules = new Lp2ScheduleService(store); activities = new Lp2ActivityService(store); }, 60_000);
    afterAll(async () => { await store?.close(); });
    /** A direct write with the background check made immediate, so no other deferred rule answers first. */
    const direct = (owner: string, sql: string, values: unknown[]) => store.transact(owner, async tx => { await tx.query("SET CONSTRAINTS lp2.background_relations IMMEDIATE"); await tx.query(sql, values); });

    it("creates background interval and date plans without an estimate and refuses an estimate", async () => {
      const owner = randomUUID();
      const work = await schedules.createSchedule(owner, shift()), protectedTime = await schedules.createSchedule(owner, rest());
      expect((await schedules.getSchedule(owner, work.schedule_id)).schedule).toMatchObject({ occupancy: "background", planned_minutes: null, time: { kind: "interval", minutes: 540 }, domains: ["work"] });
      expect((await schedules.getSchedule(owner, protectedTime.schedule_id)).schedule).toMatchObject({ occupancy: "background", planned_minutes: null, time: { kind: "date", local_date: "2026-10-14", estimated_minutes: null } });
      const before = await count(store, owner, "records");
      await expect(schedules.createSchedule(owner, rest({ time: { kind: "date", local_date: "2026-10-14", estimated_minutes: 30 } }))).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await expect(schedules.createSchedule(owner, rest({ occupancy: "free" }))).rejects.toMatchObject({ status: 422 });
      expect(await count(store, owner, "records")).toBe(before);
      // Omitted means reserved; the stored column says so too.
      const reserved = await schedules.createSchedule(owner, meeting());
      expect((await schedules.getSchedule(owner, reserved.schedule_id)).schedule).toMatchObject({ occupancy: "reserved", planned_minutes: 60 });
    });

    it("keeps a payload without occupancy byte-identical: no parsed key and the same request hash", async () => {
      const owner = randomUUID(), payload = { operation_key: randomUUID(), title: "読書", time: { kind: "date", local_date: "2026-10-14", estimated_minutes: null }, domains: ["learning"] };
      const parsed = scheduleInputSchema.parse(payload);
      expect(Object.keys(parsed)).not.toContain("occupancy");
      await schedules.createSchedule(owner, payload);
      const stored = (await store.query<{ request_hash: string }>(owner, "SELECT request_hash FROM lp2.operations WHERE owner_id=$1 AND operation_key=$2", [owner, payload.operation_key])).rows[0].request_hash;
      expect(stored).toBe(requestHash(requestLabels["schedule.create"], payload));
      // The same key with an explicit occupancy is a different request.
      await expect(schedules.createSchedule(owner, { ...payload, occupancy: "reserved" })).rejects.toMatchObject({ code: "operation_conflict" });
    });

    it("corrects a background plan keeping its occupancy and refuses an occupancy key or an estimate", async () => {
      const owner = randomUUID(), created = await schedules.createSchedule(owner, rest());
      const correction = { operation_key: randomUUID(), title: "休息を守る（夜）", time: { kind: "date", local_date: "2026-10-15" }, domains: [], schedule_id: created.schedule_id, expected_revisions: created.refs };
      await expect(schedules.correctSchedule(owner, { ...correction, occupancy: "reserved" })).rejects.toMatchObject({ status: 422 });
      await expect(schedules.correctSchedule(owner, { ...correction, time: { kind: "date", local_date: "2026-10-15", estimated_minutes: 60 } })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      const corrected = await schedules.correctSchedule(owner, correction);
      expect((await schedules.getSchedule(owner, created.schedule_id)).schedule).toMatchObject({ title: "休息を守る（夜）", occupancy: "background", revision: 2, time: { local_date: "2026-10-15" } });
      expect(corrected.refs).toEqual([{ type: "schedule", id: created.schedule_id, revision: 2 }]);
      // The database refuses an occupancy change from any writer, in both directions.
      const reserved = await schedules.createSchedule(owner, meeting());
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.schedules SET occupancy='reserved' WHERE owner_id=$1 AND id=$2", [owner, created.schedule_id]))).rejects.toThrow(/occupancy is immutable/);
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.schedules SET occupancy='background' WHERE owner_id=$1 AND id=$2", [owner, reserved.schedule_id]))).rejects.toThrow(/occupancy is immutable/);
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.schedules SET estimated_minutes=30 WHERE owner_id=$1 AND id=$2", [owner, created.schedule_id]))).rejects.toThrow();
    });

    it("refuses a background plan as the source of an actual, an Activity's plan or a Task's reserved time, also in the database", async () => {
      const owner = randomUUID(), tasks = new Lp2TaskService(store);
      const plan = await schedules.createSchedule(owner, shift()), reserved = await schedules.createSchedule(owner, meeting());
      const before = await count(store, owner, "records");
      await expect(activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule: plan.refs[0] })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      await expect(activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule: plan.refs[0], changes: { duration_minutes: 480 } })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      expect(await count(store, owner, "records")).toBe(before);
      const actual = await activities.createActivity(owner, { operation_key: randomUUID(), title: "作業", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 60 }, domains: ["work"] });
      await expect(activities.setSchedules(owner, { operation_key: randomUUID(), activity_id: actual.activity_id, expected_revisions: actual.refs, schedule_ids: [reserved.schedule_id, plan.schedule_id] })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      const task = await tasks.createTask(owner, { operation_key: randomUUID(), title: "資料作成" });
      await expect(tasks.setTaskSchedules(owner, { operation_key: randomUUID(), task_id: task.task_id, expected_revisions: [...task.refs, reserved.refs[0], plan.refs[0]], schedules: [reserved.refs[0], plan.refs[0]] })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      expect(await count(store, owner, "schedule_activity_links")).toBe(0);
      expect(await count(store, owner, "task_schedule_links")).toBe(0);
      // A reserved plan still links as before.
      await activities.setSchedules(owner, { operation_key: randomUUID(), activity_id: actual.activity_id, expected_revisions: actual.refs, schedule_ids: [reserved.schedule_id] });
      expect(await count(store, owner, "schedule_activity_links")).toBe(1);
      for (const [sql, values] of [
        ["INSERT INTO lp2.schedule_activity_links(owner_id,activity_id,schedule_id) VALUES($1,$2,$3)", [owner, actual.activity_id, plan.schedule_id]],
        ["INSERT INTO lp2.task_schedule_links(owner_id,task_id,schedule_id) VALUES($1,$2,$3)", [owner, task.task_id, plan.schedule_id]],
        ["INSERT INTO lp2.food_entries(owner_id,id,kind,schedule_id) VALUES($1,$2,'plan',$3)", [owner, randomUUID(), plan.schedule_id]],
        ["INSERT INTO lp2.exercise_entries(owner_id,id,kind,schedule_id,outcome) VALUES($1,$2,'plan',$3,'pending')", [owner, randomUUID(), plan.schedule_id]],
      ] as [string, unknown[]][]) await expect(direct(owner, sql, values)).rejects.toThrow(/background schedules cannot be related/);
      expect(await count(store, owner, "schedule_activity_links")).toBe(1);
      // Existence (404) and revisions (409 revision_conflict) are answered before the background refusal.
      await expect(activities.setSchedules(owner, { operation_key: randomUUID(), activity_id: actual.activity_id, expected_revisions: [{ ...actual.refs[0], revision: 2 }], schedule_ids: [plan.schedule_id, randomUUID()] })).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(tasks.setTaskSchedules(owner, { operation_key: randomUUID(), task_id: task.task_id, expected_revisions: [{ ...task.refs[0], revision: 9 }], schedules: [plan.refs[0]] })).rejects.toMatchObject({ code: "revision_conflict", status: 409 });
      await expect(tasks.setTaskSchedules(owner, { operation_key: randomUUID(), task_id: task.task_id, expected_revisions: task.refs, schedules: [plan.refs[0], { type: "schedule", id: randomUUID(), revision: 1 }] })).rejects.toMatchObject({ status: 404 });
      // A Command whose writer reaches the database rule answers a settled 409, never a server error.
      await expect(runCommand(store, owner, requestLabels["activity.set_schedules"], { operation_key: randomUUID() }, tx => tx.query("INSERT INTO lp2.task_schedule_links(owner_id,task_id,schedule_id) VALUES($1,$2,$3)", [owner, task.task_id, plan.schedule_id]))).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      await expect(runCommand(store, owner, requestLabels["schedule.correct"], { operation_key: randomUUID() }, tx => tx.query("UPDATE lp2.schedules SET occupancy='reserved' WHERE owner_id=$1 AND id=$2", [owner, plan.schedule_id]))).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      expect(await count(store, owner, "task_schedule_links")).toBe(0);
    });

    it("leaves background plans out of the plan series and counts them, with reserved plans and actuals unchanged", async () => {
      const owner = randomUUID();
      await schedules.createSchedule(owner, meeting());
      await activities.createActivity(owner, { operation_key: randomUUID(), title: "作業", time: { kind: "interval", start: tokyo("13:00"), end: tokyo("14:00"), timezone: "Asia/Tokyo" }, domains: ["work"] });
      const baseline = await activities.timeSummary(owner, day);
      expect(baseline.plan.excluded).toEqual({ cancelled: 0, not_user_confirmed: 0, background: 0 });
      const work = await schedules.createSchedule(owner, shift()); await schedules.createSchedule(owner, rest());
      const summary = await activities.timeSummary(owner, day);
      expect(summary.plan.totals).toEqual(baseline.plan.totals);
      expect(summary.plan.days).toEqual(baseline.plan.days);
      expect(summary.plan.records).toEqual(baseline.plan.records);
      expect(summary.plan.excluded).toEqual({ cancelled: 0, not_user_confirmed: 0, background: 2 });
      expect(summary.plan.totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 60 });
      const { plan: _plan, ...actualSeries } = summary, { plan: _base, ...baselineActual } = baseline;
      expect(actualSeries).toEqual(baselineActual);
      // The domain filter narrows the count like the series: only the work shift is in the work Domain.
      expect((await activities.timeSummary(owner, { ...day, domains: ["work"] })).plan.excluded.background).toBe(1);
      expect((await activities.timeSummary(owner, { ...day, domains: ["sleep"] })).plan.excluded.background).toBe(0);
      expect((await activities.timeSummary(owner, { ...day, from: "2026-10-15", to: "2026-10-15" })).plan.excluded.background).toBe(0);
      // The timeline and search name the occupancy for the screens.
      const timeline = await new Lp2TimelineService(store).timeline(owner, { ...day, types: ["schedule"] });
      expect(timeline.items.map(item => [item.title, item.occupancy]).sort()).toEqual([["休息を守る", "background"], ["会議", "reserved"], ["勤務", "background"]].sort());
      const found = await new Lp2ReviewSearchService(store).search(owner, { type: "schedule", status: "all" });
      expect(found.items.find(item => item.id === work.schedule_id)?.subtype).toBe("background");
      // The deadlines card keeps the shift visible with its occupancy, so it is never called secured time.
      const deadlines = await new Lp2ReviewSearchService(store).deadlines(owner, day);
      expect(deadlines.items.filter(item => item.type === "schedule").map(item => [item.title, item.occupancy]).sort()).toEqual([["休息を守る", "background"], ["会議", "reserved"], ["勤務", "background"]].sort());
    });

    it("a background work schedule creates no actual or worked time", async () => {
      const owner = randomUUID(), work = new Lp2WorkService(store);
      const plan = await schedules.createSchedule(owner, shift());
      expect(await count(store, owner, "activities")).toBe(0);
      expect(await count(store, owner, "work_sessions")).toBe(0);
      expect((await work.listWork(owner, day)).total_count).toBe(0);
      const summary = await activities.timeSummary(owner, day);
      expect(summary.totals).toMatchObject({ recorded_count: 0, interval_union_minutes: 0, duration_only_minutes: 0, unknown_time_count: 0 });
      expect(summary.plan.totals).toMatchObject({ recorded_count: 0, interval_union_minutes: 0, interval_domain_minutes: {} });
      expect((await schedules.getSchedule(owner, plan.schedule_id)).actual.recorded_count).toBe(0);
    });

    it("round trips occupancy through export and refuses a bundle relating anything to a background plan", async () => {
      const owner = randomUUID();
      const background = await schedules.createSchedule(owner, shift()), protectedTime = await schedules.createSchedule(owner, rest()), reserved = await schedules.createSchedule(owner, meeting());
      const actual = await activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule: reserved.refs[0] });
      const bundle = await exportLp2(store, owner);
      expect(bundle.schema_version).toBe(25);
      expect(bundle.tables.schedules.map(row => [row.id, row.occupancy]).sort()).toEqual([[background.schedule_id, "background"], [protectedTime.schedule_id, "background"], [reserved.schedule_id, "reserved"]].sort());
      const target = randomUUID(); await restoreLp2(store, target, bundle, owner);
      for (const id of [background.schedule_id, protectedTime.schedule_id, reserved.schedule_id]) expect(await schedules.getSchedule(target, id)).toEqual(await schedules.getSchedule(owner, id));
      expect(await activities.timeSummary(target, day)).toEqual(await activities.timeSummary(owner, day));
      const variants: ((b: typeof bundle) => void)[] = [
        b => { b.tables.schedule_activity_links[0].schedule_id = background.schedule_id; },
        b => { b.tables.schedules.find(row => row.id === protectedTime.schedule_id)!.estimated_minutes = 30; },
        b => { delete (b.tables.schedules[0] as Partial<(typeof b.tables.schedules)[number]>).occupancy; },
        b => { (b.tables.schedules[0] as { occupancy: string }).occupancy = "free"; },
      ];
      for (const mutate of variants) {
        const broken = structuredClone(bundle); mutate(broken); const failedTarget = randomUUID();
        await expect(restoreLp2(store, failedTarget, broken, owner)).rejects.toMatchObject({ status: 422 });
        expect(await count(store, failedTarget, "records")).toBe(0);
      }
      expect(actual.refs[0].type).toBe("activity");
    }, 60_000);

    // 2026-10-27: a protected slot is its own occupancy, and a reserved plan on it is noticed but still saved.
    const slot = (start: string, end: string, extra: Record<string, unknown> = {}) => ({ operation_key: randomUUID(), title: "休息を守る", time: { kind: "interval", start, end, timezone: "Asia/Tokyo" }, domains: [], occupancy: "protected", ...extra });
    const plan = (title: string, start: string, end: string) => ({ operation_key: randomUUID(), title, time: { kind: "interval", start, end, timezone: "Asia/Tokyo" }, domains: ["work"] });

    it("creates a protected slot that reserves no time, holds no estimate and keeps its kind", async () => {
      const owner = randomUUID();
      const night = await schedules.createSchedule(owner, slot(tokyo("22:00"), tokyo("07:00", "2026-10-15")));
      const day = await schedules.createSchedule(owner, slot(tokyo("12:00"), tokyo("13:00"), { time: { kind: "date", local_date: "2026-10-14" } }));
      expect((await schedules.getSchedule(owner, night.schedule_id)).schedule).toMatchObject({ occupancy: "protected", planned_minutes: null, time: { kind: "interval", minutes: 540 } });
      expect((await schedules.getSchedule(owner, day.schedule_id)).schedule).toMatchObject({ occupancy: "protected", planned_minutes: null, time: { kind: "date", estimated_minutes: null } });
      const before = await count(store, owner, "records");
      await expect(schedules.createSchedule(owner, slot("", "", { time: { kind: "date", local_date: "2026-10-14", estimated_minutes: 30 } }))).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      expect(await count(store, owner, "records")).toBe(before);
      const correction = { operation_key: randomUUID(), title: "休息", time: { kind: "date", local_date: "2026-10-15" }, domains: [], schedule_id: day.schedule_id, expected_revisions: day.refs };
      await expect(schedules.correctSchedule(owner, { ...correction, time: { kind: "date", local_date: "2026-10-15", estimated_minutes: 60 } })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await schedules.correctSchedule(owner, correction);
      expect((await schedules.getSchedule(owner, day.schedule_id)).schedule).toMatchObject({ occupancy: "protected", revision: 2 });
      // The database keeps the kind fixed between the two non-occupying kinds too, and refuses an estimate.
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.schedules SET occupancy='background' WHERE owner_id=$1 AND id=$2", [owner, night.schedule_id]))).rejects.toThrow(/occupancy is immutable/);
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.schedules SET estimated_minutes=30 WHERE owner_id=$1 AND id=$2", [owner, day.schedule_id]))).rejects.toThrow();
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.schedules SET occupancy='free' WHERE owner_id=$1 AND id=$2", [owner, day.schedule_id]))).rejects.toThrow();
      // The time summary leaves it out and counts it with the work backgrounds (the date slot moved to the 15th).
      await schedules.createSchedule(owner, shift());
      expect((await activities.timeSummary(owner, { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo" })).plan).toMatchObject({ totals: { recorded_count: 0 }, excluded: { background: 2 } });
      expect((await activities.timeSummary(owner, { from: "2026-10-15", to: "2026-10-15", tz: "Asia/Tokyo" })).plan.excluded.background).toBe(2);
    });

    it("refuses a protected slot as the plan of an actual, a Task, a food plan or an exercise plan, also in the database", async () => {
      const owner = randomUUID(), tasks = new Lp2TaskService(store);
      const night = await schedules.createSchedule(owner, slot(tokyo("22:00"), tokyo("23:00")));
      await expect(activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule: night.refs[0] })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      const actual = await activities.createActivity(owner, { operation_key: randomUUID(), title: "読書", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 30 }, domains: [] });
      await expect(activities.setSchedules(owner, { operation_key: randomUUID(), activity_id: actual.activity_id, expected_revisions: actual.refs, schedule_ids: [night.schedule_id] })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      const task = await tasks.createTask(owner, { operation_key: randomUUID(), title: "片付け" });
      await expect(tasks.setTaskSchedules(owner, { operation_key: randomUUID(), task_id: task.task_id, expected_revisions: [...task.refs, night.refs[0]], schedules: [night.refs[0]] })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      const rows: [string, unknown[]][] = [
        ["INSERT INTO lp2.schedule_activity_links(owner_id,activity_id,schedule_id) VALUES($1,$2,$3)", [owner, actual.activity_id, night.schedule_id]],
        ["INSERT INTO lp2.task_schedule_links(owner_id,task_id,schedule_id) VALUES($1,$2,$3)", [owner, task.task_id, night.schedule_id]],
        ["INSERT INTO lp2.food_entries(owner_id,id,kind,schedule_id) VALUES($1,$2,'plan',$3)", [owner, randomUUID(), night.schedule_id]],
        ["INSERT INTO lp2.exercise_entries(owner_id,id,kind,schedule_id,outcome) VALUES($1,$2,'plan',$3,'pending')", [owner, randomUUID(), night.schedule_id]],
      ];
      for (const [sql, values] of rows) await expect(direct(owner, sql, values)).rejects.toThrow(/background schedules cannot be related/);
      // A writer that reaches the database rule under a Command answers a settled 409 (the food and exercise
      // rows above lack their own registry rows, so only the link tables can reach the rule here).
      for (const [sql, values] of rows.slice(0, 2)) await expect(runCommand(store, owner, requestLabels["activity.set_schedules"], { operation_key: randomUUID() }, tx => tx.query(sql, values))).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      for (const table of ["schedule_activity_links", "task_schedule_links", "food_entries", "exercise_entries"]) expect(await count(store, owner, table)).toBe(0);
    });

    it("lists the protected slots a reserved interval overlaps, without touching, cancelled, date or other owners' slots", async () => {
      const owner = randomUUID(), other = randomUUID(), timeline = new Lp2TimelineService(store);
      const night = await schedules.createSchedule(owner, slot(tokyo("22:00"), tokyo("07:00", "2026-10-15")));
      const lunch = await schedules.createSchedule(owner, slot(tokyo("12:00"), tokyo("13:00"), { title: "昼休み" }));
      const cancelled = await schedules.createSchedule(owner, slot(tokyo("15:00"), tokyo("16:00"), { title: "取り消した枠" }));
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: cancelled.schedule_id, expected_revisions: cancelled.refs });
      await schedules.createSchedule(owner, slot("", "", { title: "日付の枠", time: { kind: "date", local_date: "2026-10-14" } }));
      await schedules.createSchedule(owner, shift());
      await schedules.createSchedule(other, slot(tokyo("09:00"), tokyo("18:00"), { title: "他人の枠" }));
      const late = await schedules.createSchedule(owner, plan("夜の会議", tokyo("21:00"), tokyo("23:00")));
      const touching = await schedules.createSchedule(owner, plan("夕方の作業", tokyo("13:00"), tokyo("15:00")));
      const spanning = await schedules.createSchedule(owner, plan("長い作業", tokyo("11:30"), tokyo("16:30")));
      const datePlan = await schedules.createSchedule(owner, { operation_key: randomUUID(), title: "日付の予定", time: { kind: "date", local_date: "2026-10-14" }, domains: [] });

      const detail = async (id: string) => (await schedules.getSchedule(owner, id)).protected_overlaps;
      expect(await detail(late.schedule_id)).toEqual([{ ref: night.refs[0], title: "休息を守る", start: "2026-10-14T22:00:00+09:00", end: "2026-10-15T07:00:00+09:00", timezone: "Asia/Tokyo" }]);
      // Touching at 13:00 and 15:00 is not overlapping, and a cancelled slot does not count.
      expect(await detail(touching.schedule_id)).toEqual([]);
      expect((await detail(spanning.schedule_id)).map(item => item.title)).toEqual(["昼休み"]);
      // A date plan, a slot itself and a work background never list overlaps.
      expect(await detail(datePlan.schedule_id)).toEqual([]);
      expect(await detail(night.schedule_id)).toEqual([]);
      // The form's read takes a proposed interval and can leave out the plan being corrected.
      const proposed = (start: string, end: string, exclude?: string) => schedules.protectedOverlaps(owner, { start, end, timezone: "Asia/Tokyo", ...(exclude ? { exclude } : {}) });
      expect((await proposed(tokyo("06:00", "2026-10-15"), tokyo("12:30", "2026-10-15"))).protected_overlaps.map(item => item.ref.id)).toEqual([night.schedule_id]);
      expect((await proposed(tokyo("07:00", "2026-10-15"), tokyo("08:00", "2026-10-15"))).protected_overlaps).toEqual([]);
      expect((await proposed(tokyo("12:00"), tokyo("23:00"))).protected_overlaps.map(item => item.title)).toEqual(["昼休み", "休息を守る"]);
      expect((await proposed(tokyo("12:00"), tokyo("13:00"), lunch.schedule_id)).protected_overlaps).toEqual([]);
      expect((await schedules.protectedOverlaps(other, { start: tokyo("12:00"), end: tokyo("13:00"), timezone: "Asia/Tokyo" })).protected_overlaps.map(item => item.title)).toEqual(["他人の枠"]);
      await expect(proposed(tokyo("13:00"), tokyo("12:00"))).rejects.toMatchObject({ status: 422 });
      await expect(schedules.protectedOverlaps(owner, { start: tokyo("12:00"), end: tokyo("13:00"), timezone: "Asia/Tokyo", extra: 1 })).rejects.toMatchObject({ status: 422 });

      // The timeline flags overlapping reserved plans in SQL; pages and cursors are as before.
      const all = await timeline.timeline(owner, { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo", status: "all" });
      const flag = Object.fromEntries(all.items.map(item => [item.title, item.protected_overlap]));
      expect(flag).toMatchObject({ "夜の会議": true, "夕方の作業": false, "長い作業": true, "日付の予定": false, "休息を守る": false, "勤務": false, "取り消した枠": false });
      const paged = [];
      let cursor: string | undefined;
      do { const page = await timeline.timeline(owner, { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo", status: "all", limit: 2, ...(cursor ? { cursor } : {}) }); paged.push(...page.items); cursor = page.next_cursor ?? undefined; } while (cursor);
      expect(paged).toEqual(all.items);
      // Once the slot is cancelled, the late meeting no longer overlaps anything.
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: night.schedule_id, expected_revisions: night.refs });
      expect(await detail(late.schedule_id)).toEqual([]);
      expect((await timeline.timeline(owner, { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo" })).items.find(item => item.id === late.schedule_id)?.protected_overlap).toBe(false);
      // A cancelled reserved plan is not flagged either.
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: spanning.schedule_id, expected_revisions: spanning.refs });
      expect(await detail(spanning.schedule_id)).toEqual([]);
      expect((await timeline.timeline(owner, { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo", status: "all" })).items.find(item => item.id === spanning.schedule_id)?.protected_overlap).toBe(false);
    }, 60_000);

    it("reads protected slots with the work backgrounds under occupancy=background, page by page", async () => {
      const owner = randomUUID(), timeline = new Lp2TimelineService(store);
      await schedules.createSchedule(owner, shift());
      await schedules.createSchedule(owner, slot(tokyo("22:00"), tokyo("23:00")));
      await schedules.createSchedule(owner, rest({ occupancy: "protected", title: "日付の保護枠" }));
      await schedules.createSchedule(owner, meeting());
      const query = (occupancy: string, extra: Record<string, unknown> = {}) => timeline.timeline(owner, { ...day, types: ["schedule"], occupancy, ...extra });
      expect((await query("background")).items.map(item => [item.title, item.occupancy])).toEqual([["日付の保護枠", "protected"], ["勤務", "background"], ["休息を守る", "protected"]]);
      expect((await query("reserved")).items.map(item => [item.title, item.occupancy])).toEqual([["会議", "reserved"]]);
      // The key is the same: "protected" is not a filter value of its own.
      await expect(query("protected")).rejects.toMatchObject({ status: 422 });
      const first = await query("background", { limit: 2 });
      expect(first.has_more).toBe(true);
      const second = await query("background", { limit: 2, cursor: first.next_cursor! });
      expect([...first.items, ...second.items].map(item => item.title)).toEqual(["日付の保護枠", "勤務", "休息を守る"]);
      expect(second.has_more).toBe(false);
      // Search and the deadlines card name the kind.
      const found = await new Lp2ReviewSearchService(store).search(owner, { type: "schedule", status: "all" });
      expect(found.items.filter(item => item.subtype === "protected").map(item => item.title).sort()).toEqual(["休息を守る", "日付の保護枠"]);
      const deadlines = await new Lp2ReviewSearchService(store).deadlines(owner, day);
      expect(deadlines.items.filter(item => item.occupancy === "protected").map(item => item.title).sort()).toEqual(["休息を守る", "日付の保護枠"]);
    });

    it("round trips a protected slot in a format 25 bundle and refuses a bundle relating anything to it", async () => {
      const owner = randomUUID();
      const night = await schedules.createSchedule(owner, slot(tokyo("22:00"), tokyo("23:00")));
      const reserved = await schedules.createSchedule(owner, plan("夜の会議", tokyo("21:00"), tokyo("23:00")));
      await activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule: reserved.refs[0] });
      const bundle = await exportLp2(store, owner);
      expect(bundle.schema_version).toBe(25);
      expect(bundle.tables.schedules.find(row => row.id === night.schedule_id)?.occupancy).toBe("protected");
      const target = randomUUID(); await restoreLp2(store, target, bundle, owner);
      for (const id of [night.schedule_id, reserved.schedule_id]) expect(await schedules.getSchedule(target, id)).toEqual(await schedules.getSchedule(owner, id));
      expect((await schedules.getSchedule(target, reserved.schedule_id)).protected_overlaps.map(item => item.ref.id)).toEqual([night.schedule_id]);
      const variants: ((b: typeof bundle) => void)[] = [
        b => { b.tables.schedule_activity_links[0].schedule_id = night.schedule_id; },
        b => { const row = b.tables.schedules.find(r => r.id === night.schedule_id)!; Object.assign(row, { time_kind: "date", start_at: null, end_at: null, timezone: null, local_date: "2026-10-14", estimated_minutes: 30 }); },
      ];
      for (const mutate of variants) {
        const broken = structuredClone(bundle); mutate(broken); const failedTarget = randomUUID();
        await expect(restoreLp2(store, failedTarget, broken, owner)).rejects.toMatchObject({ status: 422 });
        expect(await count(store, failedTarget, "records")).toBe(0);
      }
    }, 60_000);
  });
}
suite("LP2 embedded background Schedule", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL background Schedule", () => new PgLp2Store(new Pool({ connectionString: url })));
