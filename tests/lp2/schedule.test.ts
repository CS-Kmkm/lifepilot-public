import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { Lp2WorkService } from "../../src/lp2/work";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import type { Lp2Store, RecordRef, SqlConnection } from "../../src/lp2/types";

const tokyo = (time: string, date = "2026-10-14") => `${date}T${time}:00+09:00`;
const exercisePlan = (key = randomUUID()) => ({ operation_key: key, title: "運動", time: { kind: "interval", start: tokyo("18:00"), end: tokyo("18:30"), timezone: "Asia/Tokyo" }, domains: ["exercise"] });
const datePlan = (estimated_minutes?: number | null, key = randomUUID()) => ({ operation_key: key, title: "読書", time: { kind: "date", local_date: "2026-10-14", ...(estimated_minutes === undefined ? {} : { estimated_minutes }) }, domains: ["learning"] });
const walk = () => ({ operation_key: randomUUID(), title: "散歩", time: { kind: "interval", start: tokyo("07:00"), end: tokyo("07:30"), timezone: "Asia/Tokyo" }, domains: ["exercise"] });
const day = { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo" };

/** Wraps a store so the first statement matching the pattern fails inside the command transaction. */
function failing(store: Lp2Store, pattern: RegExp): Lp2Store {
  return {
    initialize: () => store.initialize(), close: async () => undefined, query: (owner, sql, values) => store.query(owner, sql, values),
    read: (owner, work) => store.read(owner, work),
    transact: (owner, work) => store.transact(owner, tx => work({ query: async (sql: string, values?: unknown[]) => { if (pattern.test(sql)) throw new Error("injected failure"); return tx.query(sql, values); } } as SqlConnection)),
  } as Lp2Store;
}
/** Wraps a store to count snapshot reads, the statements inside them and any other store access. */
function counting(store: Lp2Store) {
  const calls = { reads: 0, statements: 0, other: 0 };
  const wrapped = {
    initialize: () => store.initialize(), close: async () => undefined,
    query: (owner, sql, values) => { calls.other++; return store.query(owner, sql, values); },
    transact: (owner, work) => { calls.other++; return store.transact(owner, work); },
    read: (owner, work) => { calls.reads++; return store.read(owner, tx => work({ query: (sql: string, values?: unknown[]) => { calls.statements++; return tx.query(sql, values); } } as SqlConnection)); },
  } as Lp2Store;
  return { store: wrapped, calls };
}
const count = async (store: Lp2Store, owner: string, table: string) => Number((await store.query<{ n: string | number }>(owner, `SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);
// One snapshot read, so the counts of all tables describe the same committed state.
function counts(store: Lp2Store, owner: string) {
  return store.read(owner, async tx => {
    const result: number[] = [];
    for (const table of ["records", "activities", "schedules", "schedule_activity_links", "domain_assignments", "operations"]) result.push(Number((await tx.query<{ n: string | number }>(`SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n));
    return result;
  });
}

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store; let activities: Lp2ActivityService; let schedules: Lp2ScheduleService;
    beforeAll(async () => { store = factory(); await store.initialize(); activities = new Lp2ActivityService(store); schedules = new Lp2ScheduleService(store); }, 60_000);
    afterAll(async () => { await store?.close(); });
    const fromPlan = (owner: string, schedule: RecordRef, changes?: Record<string, unknown>) => activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule, ...(changes ? { changes } : {}) });

    it("records interval and date plans without fabricating times, owners or completion", async () => {
      const owner = randomUUID();
      const interval = await schedules.createSchedule(owner, exercisePlan());
      expect(interval.refs).toEqual([{ type: "schedule", id: interval.schedule_id, revision: 1 }]);
      const view = await schedules.getSchedule(owner, interval.schedule_id.toUpperCase());
      expect(view).toEqual({
        schedule: { id: interval.schedule_id, title: "運動", time: { kind: "interval", start: tokyo("18:00"), end: tokyo("18:30"), timezone: "Asia/Tokyo", minutes: 30 }, planned_minutes: 30, occupancy: "reserved", domains: ["exercise"], status: "active", revision: 1, certainty: "user_confirmed", source_item_id: null, routine: null },
        actual: { interval_union_minutes: 0, duration_only_minutes: 0, unknown_time_count: 0, recorded_count: 0, records: [], excluded: { cancelled: 0, not_user_confirmed: 0 }, activities: [] },
        protected_overlaps: [],
        refs: interval.refs,
      });
      expect(JSON.stringify(view)).not.toContain("owner_id");
      const estimated = (await schedules.getSchedule(owner, (await schedules.createSchedule(owner, datePlan(30))).schedule_id)).schedule;
      expect(estimated).toMatchObject({ time: { kind: "date", local_date: "2026-10-14", estimated_minutes: 30 }, planned_minutes: 30 });
      const open = (await schedules.getSchedule(owner, (await schedules.createSchedule(owner, datePlan())).schedule_id)).schedule;
      expect(open).toMatchObject({ time: { kind: "date", local_date: "2026-10-14", estimated_minutes: null }, planned_minutes: null });
      const stored = (await store.query<{ start_at: unknown }>(owner, "SELECT start_at FROM lp2.schedules WHERE owner_id=$1 AND time_kind='date'", [owner])).rows;
      expect(stored).toEqual([{ start_at: null }, { start_at: null }]);
      // A plan is never an actual: no Activity is generated.
      expect(await count(store, owner, "activities")).toBe(0);
      const before = await counts(store, owner);
      for (const bad of [{ ...exercisePlan(), title: undefined }, { ...exercisePlan(), title: "  " }, { ...exercisePlan(), task_id: randomUUID() }, { ...exercisePlan(), owner_id: "other" },
        { ...datePlan(), time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 30 } }, datePlan(0), datePlan(1441), { ...datePlan(), time: { kind: "date", local_date: "2026-02-30" } },
        { ...exercisePlan(), time: { kind: "interval", start: tokyo("18:30"), end: tokyo("18:00"), timezone: "Asia/Tokyo" } }]) {
        await expect(schedules.createSchedule(owner, bad)).rejects.toMatchObject({ status: 422 });
      }
      await expect(schedules.createSchedule(owner, { ...exercisePlan(), time: { kind: "interval", start: "2026-03-08T02:30:00-05:00", end: "2026-03-08T04:00:00-04:00", timezone: "America/New_York" } })).rejects.toMatchObject({ code: "inconsistent_offset", status: 422 });
      expect(await counts(store, owner)).toEqual(before);
    });

    it("corrects and cancels a plan with exact revisions while its actuals and links stay", async () => {
      const owner = randomUUID(); const plan = await schedules.createSchedule(owner, exercisePlan());
      const actual = await fromPlan(owner, plan.refs[0]);
      const correction = { ...exercisePlan(), title: "運動（延長）", time: { kind: "interval", start: tokyo("18:00"), end: tokyo("19:00"), timezone: "Asia/Tokyo" }, domains: ["learning", "exercise"], schedule_id: plan.schedule_id, expected_revisions: plan.refs };
      const corrected = await schedules.correctSchedule(owner, correction);
      expect(corrected).toEqual({ schedule_id: plan.schedule_id, refs: [{ type: "schedule", id: plan.schedule_id, revision: 2 }] });
      expect(await schedules.correctSchedule(owner, correction)).toEqual(corrected);
      const view = await schedules.getSchedule(owner, plan.schedule_id);
      expect(view.schedule).toMatchObject({ title: "運動（延長）", planned_minutes: 60, domains: ["exercise", "learning"], revision: 2 });
      expect(view.actual).toMatchObject({ interval_union_minutes: 30, recorded_count: 1, activities: [{ type: "activity", id: actual.activity_id, revision: 1, status: "active" }] });
      expect((await activities.getActivity(owner, actual.activity_id)).activity).toMatchObject({ revision: 1, title: "運動", time: { start: tokyo("18:00"), end: tokyo("18:30") } });
      const stale = [plan.refs, [], [...corrected.refs, ...actual.refs], [{ type: "activity", id: plan.schedule_id, revision: 2 }], [corrected.refs[0], corrected.refs[0]]];
      for (const expected_revisions of stale) {
        await expect(schedules.correctSchedule(owner, { ...correction, operation_key: randomUUID(), expected_revisions })).rejects.toMatchObject({ code: "revision_conflict", status: 409 });
        await expect(schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: plan.schedule_id, expected_revisions })).rejects.toMatchObject({ code: "revision_conflict", status: 409 });
      }
      expect((await schedules.getSchedule(owner, plan.schedule_id)).schedule.revision).toBe(2);
      const cancelled = await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: plan.schedule_id, expected_revisions: corrected.refs });
      expect(cancelled.refs).toEqual([{ type: "schedule", id: plan.schedule_id, revision: 3 }]);
      const after = await schedules.getSchedule(owner, plan.schedule_id);
      expect(after.schedule.status).toBe("cancelled");
      expect(after.actual.activities).toEqual([{ type: "activity", id: actual.activity_id, revision: 1, status: "active", title: "運動", activity_kind: "generic",
        time: { kind: "interval", start: tokyo("18:00"), end: tokyo("18:30"), timezone: "Asia/Tokyo", minutes: 30 }, certainty: "user_confirmed" }]);
      expect((await activities.getActivity(owner, actual.activity_id)).activity).toMatchObject({ status: "active", schedules: [{ type: "schedule", id: plan.schedule_id, revision: 3, status: "cancelled" }] });
      await expect(schedules.correctSchedule(owner, { ...correction, operation_key: randomUUID(), expected_revisions: cancelled.refs })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      await expect(schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: plan.schedule_id, expected_revisions: cancelled.refs })).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      const summary = await activities.timeSummary(owner, day);
      expect(summary.plan.totals.interval_union_minutes).toBe(0); expect(summary.plan.excluded.cancelled).toBe(1);
      expect(summary.totals.interval_union_minutes).toBe(30);
      await expect(schedules.getSchedule(randomUUID(), plan.schedule_id)).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(schedules.cancelSchedule(randomUUID(), { operation_key: randomUUID(), schedule_id: plan.schedule_id, expected_revisions: cancelled.refs })).rejects.toMatchObject({ code: "not_found", status: 404 });
    });

    it("ACC-04: a 30-minute plan and a 20-minute actual entered as one changed field stay separate series", async () => {
      const owner = randomUUID(); const plan = await schedules.createSchedule(owner, exercisePlan());
      const actual = await fromPlan(owner, plan.refs[0], { duration_minutes: 20 });
      expect(actual.refs).toEqual([{ type: "activity", id: actual.activity_id, revision: 1 }]);
      expect((await activities.getActivity(owner, actual.activity_id)).activity).toMatchObject({
        title: "運動", activity_kind: "generic", domains: ["exercise"], time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 },
        schedules: [{ type: "schedule", id: plan.schedule_id, revision: 1, status: "active" }],
      });
      expect((await store.query<{ record_type: string }>(owner, "SELECT record_type FROM lp2.records WHERE owner_id=$1 ORDER BY record_type", [owner])).rows).toEqual([{ record_type: "activity" }, { record_type: "schedule" }]);
      const view = await schedules.getSchedule(owner, plan.schedule_id);
      expect(view.schedule).toMatchObject({ revision: 1, planned_minutes: 30 });
      expect(view.actual).toEqual({ interval_union_minutes: 0, duration_only_minutes: 20, unknown_time_count: 0, recorded_count: 1, records: actual.refs, excluded: { cancelled: 0, not_user_confirmed: 0 },
        activities: [{ ...actual.refs[0], status: "active", title: "運動", activity_kind: "generic", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, certainty: "user_confirmed" }] });
      const summary = await activities.timeSummary(owner, day);
      expect(summary.plan.totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 30, interval_domain_minutes: { exercise: 30 }, duration_only_minutes: 0, bed_interval_minutes: 0 });
      expect(summary.plan.records).toEqual(plan.refs);
      expect(summary.totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 0, duration_only_minutes: 20, duration_only_domain_minutes: { exercise: 20 } });
      expect(summary.records).toEqual(actual.refs);
      // The duration-only actual keeps the plan's own date, here the start's local date in the plan's zone.
      const late = await schedules.createSchedule(owner, { ...exercisePlan(), time: { kind: "interval", start: "2026-10-14T23:30:00-04:00", end: "2026-10-15T00:30:00-04:00", timezone: "America/New_York" } });
      const lateActual = await fromPlan(owner, late.refs[0], { duration_minutes: 20 });
      expect((await activities.getActivity(owner, lateActual.activity_id)).activity.time).toEqual({ kind: "duration", local_date: "2026-10-14", duration_minutes: 20 });
    });

    it("records as planned, splits one plan into several actuals and refuses stale or cancelled plans", async () => {
      const owner = randomUUID(); const plan = await schedules.createSchedule(owner, exercisePlan());
      const asPlanned = await fromPlan(owner, plan.refs[0]);
      expect((await activities.getActivity(owner, asPlanned.activity_id)).activity).toMatchObject({ title: "運動", domains: ["exercise"], time: { kind: "interval", start: tokyo("18:00"), end: tokyo("18:30"), timezone: "Asia/Tokyo", minutes: 30 } });
      const estimated = await schedules.createSchedule(owner, datePlan(45)), open = await schedules.createSchedule(owner, datePlan(null));
      expect((await activities.getActivity(owner, (await fromPlan(owner, estimated.refs[0])).activity_id)).activity.time).toEqual({ kind: "duration", local_date: "2026-10-14", duration_minutes: 45 });
      expect((await activities.getActivity(owner, (await fromPlan(owner, open.refs[0], {})).activity_id)).activity.time).toEqual({ kind: "unknown", local_date: "2026-10-14" });
      const changed = await fromPlan(owner, plan.refs[0], { title: "散歩", domains: ["learning", "exercise"], time: { kind: "interval", start: tokyo("18:05"), end: tokyo("18:25"), timezone: "Asia/Tokyo" } });
      expect((await activities.getActivity(owner, changed.activity_id)).activity).toMatchObject({ title: "散歩", domains: ["exercise", "learning"], time: { start: tokyo("18:05"), minutes: 20 } });
      const bed = await fromPlan(owner, plan.refs[0], { activity_kind: "bed_interval", title: null, domains: ["sleep"] });
      expect((await activities.getActivity(owner, bed.activity_id)).activity).toMatchObject({ title: null, activity_kind: "bed_interval", domains: ["sleep"] });

      const split = await schedules.createSchedule(owner, exercisePlan());
      const request = { operation_key: randomUUID(), schedule: split.refs[0], changes: { duration_minutes: 10 } };
      const first = await activities.recordFromSchedule(owner, request);
      expect(await activities.recordFromSchedule(owner, { ...request, changes: { duration_minutes: 10 } })).toEqual(first);
      await activities.recordFromSchedule(owner, { ...request, operation_key: randomUUID() });
      const splitView = await schedules.getSchedule(owner, split.schedule_id);
      expect(splitView.schedule).toMatchObject({ revision: 1, planned_minutes: 30 });
      expect(splitView.actual).toMatchObject({ duration_only_minutes: 20, recorded_count: 2 });
      await expect(activities.recordFromSchedule(owner, { ...request, changes: { duration_minutes: 15 } })).rejects.toMatchObject({ code: "operation_conflict", status: 409 });
      await expect(schedules.createSchedule(owner, { ...exercisePlan(), operation_key: request.operation_key })).rejects.toMatchObject({ code: "operation_conflict", status: 409 });

      const edge = await schedules.createSchedule(owner, { ...exercisePlan(), time: { kind: "interval", start: "1979-12-31T19:00:00-05:00", end: "1979-12-31T20:00:00-05:00", timezone: "America/New_York" } });
      const before = await counts(store, owner);
      const corrected = await schedules.correctSchedule(owner, { ...exercisePlan(), schedule_id: split.schedule_id, expected_revisions: split.refs });
      const afterCorrection = await counts(store, owner);
      await expect(fromPlan(owner, split.refs[0])).rejects.toMatchObject({ code: "revision_conflict", status: 409 });
      await expect(fromPlan(owner, { type: "activity", id: split.schedule_id, revision: 2 })).rejects.toMatchObject({ code: "revision_conflict", status: 409 });
      await expect(fromPlan(owner, { type: "schedule", id: randomUUID(), revision: 1 })).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(fromPlan(randomUUID(), corrected.refs[0])).rejects.toMatchObject({ code: "not_found", status: 404 });
      for (const changes of [{ duration_minutes: 20, time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 } }, { duration_minutes: 0 }, { activity_id: randomUUID() }, { completed_at: tokyo("18:30") }]) {
        await expect(fromPlan(owner, corrected.refs[0], changes)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      }
      await expect(fromPlan(owner, corrected.refs[0], { title: null })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await expect(fromPlan(owner, corrected.refs[0], { activity_kind: "bed_interval" })).rejects.toMatchObject({ code: "invalid_activity_kind", status: 422 });
      await expect(fromPlan(owner, estimated.refs[0], { activity_kind: "bed_interval", domains: ["sleep"] })).rejects.toMatchObject({ code: "invalid_activity_kind", status: 422 });
      // The plan's own date can fall outside the supported date range at the instant bound: refused, never a 503.
      await expect(fromPlan(owner, edge.refs[0], { duration_minutes: 20 })).rejects.toMatchObject({ code: "invalid_time_range", status: 422 });
      const cancelled = await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: split.schedule_id, expected_revisions: corrected.refs });
      await expect(fromPlan(owner, cancelled.refs[0])).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      expect((await counts(store, owner)).slice(1, 4)).toEqual(afterCorrection.slice(1, 4));
      expect(afterCorrection.slice(1, 4)).toEqual(before.slice(1, 4));
    });

    it("replaces an Activity's plan links with its own revision, never the plans' revisions", async () => {
      const owner = randomUUID();
      const [p1, p2, p3] = await Promise.all([exercisePlan(), exercisePlan(), exercisePlan()].map(input => schedules.createSchedule(owner, input)));
      const unplanned = await activities.createActivity(owner, walk());
      expect((await activities.getActivity(owner, unplanned.activity_id)).activity.schedules).toEqual([]);
      const set = (schedule_ids: string[], expected_revisions: RecordRef[], operation_key = randomUUID()) => activities.setSchedules(owner, { operation_key, activity_id: unplanned.activity_id, expected_revisions, schedule_ids });
      const linked = await set([p2.schedule_id, p1.schedule_id, p1.schedule_id], unplanned.refs);
      expect(linked.refs).toEqual([{ type: "activity", id: unplanned.activity_id, revision: 2 }]);
      const sorted = [p1, p2].map(p => ({ ...p.refs[0], status: "active" })).sort((a, b) => a.id < b.id ? -1 : 1);
      expect((await activities.getActivity(owner, unplanned.activity_id)).activity.schedules).toEqual(sorted);
      expect((await schedules.getSchedule(owner, p1.schedule_id)).schedule.revision).toBe(1);
      expect((await schedules.getSchedule(owner, p1.schedule_id)).actual).toMatchObject({ interval_union_minutes: 30, records: linked.refs });
      const narrowed = await set([p2.schedule_id], linked.refs);
      expect((await schedules.getSchedule(owner, p1.schedule_id)).actual.activities).toEqual([]);
      // A kept link survives the plan's cancellation; a new link to a cancelled plan is refused.
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: p2.schedule_id, expected_revisions: p2.refs });
      const p3Cancelled = await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: p3.schedule_id, expected_revisions: p3.refs });
      const kept = await set([p2.schedule_id], narrowed.refs);
      await expect(set([p2.schedule_id, p3.schedule_id], kept.refs)).rejects.toMatchObject({ code: "schedule_conflict", status: 409 });
      await expect(set([randomUUID()], kept.refs)).rejects.toMatchObject({ code: "not_found", status: 404 });
      const foreign = await schedules.createSchedule(randomUUID(), exercisePlan());
      await expect(set([foreign.schedule_id], kept.refs)).rejects.toMatchObject({ code: "not_found", status: 404 });
      const many = Array.from({ length: 21 }, () => randomUUID());
      await expect(set(many, kept.refs)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await expect(set([p1.schedule_id], linked.refs)).rejects.toMatchObject({ code: "revision_conflict", status: 409 });
      expect((await activities.getActivity(owner, unplanned.activity_id)).activity).toMatchObject({ revision: 4, schedules: [{ id: p2.schedule_id, status: "cancelled" }] });
      expect(p3Cancelled.refs[0].revision).toBe(2);
      // Concurrent replacements on the same base: exactly one wins.
      const race = await Promise.allSettled([set([p1.schedule_id], kept.refs), set([], kept.refs)]);
      expect(race.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(race.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "revision_conflict", status: 409 } });
      // Correcting the Activity keeps its links; cancelling it excludes it from the plan's actual but keeps the link.
      const relinked = await set([p1.schedule_id], (await activities.getActivity(owner, unplanned.activity_id)).refs);
      const correctedActivity = await activities.correctActivity(owner, { ...walk(), activity_kind: "generic", activity_id: unplanned.activity_id, expected_revisions: relinked.refs });
      expect((await activities.getActivity(owner, unplanned.activity_id)).activity.schedules).toEqual([{ ...p1.refs[0], status: "active" }]);
      await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: unplanned.activity_id, expected_revisions: correctedActivity.refs });
      expect((await schedules.getSchedule(owner, p1.schedule_id)).actual).toMatchObject({ recorded_count: 0, records: [], excluded: { cancelled: 1, not_user_confirmed: 0 }, activities: [{ id: unplanned.activity_id, status: "cancelled" }] });
      await expect(set([], [{ type: "activity", id: unplanned.activity_id, revision: correctedActivity.refs[0].revision + 1 }])).rejects.toMatchObject({ code: "activity_conflict", status: 409 });
      await expect(activities.setSchedules(randomUUID(), { operation_key: randomUUID(), activity_id: unplanned.activity_id, expected_revisions: kept.refs, schedule_ids: [] })).rejects.toMatchObject({ code: "not_found", status: 404 });
    });

    it("previews every linked Activity from the plan's one read snapshot, cancelled and unconfirmed facts included", async () => {
      const owner = randomUUID(); const plan = await schedules.createSchedule(owner, exercisePlan());
      const link = async (input: Record<string, unknown>) => {
        const created = await activities.createActivity(owner, { operation_key: randomUUID(), domains: ["learning"], ...input });
        return activities.setSchedules(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: created.refs, schedule_ids: [plan.schedule_id] });
      };
      const asPlanned = await fromPlan(owner, plan.refs[0]), shortened = await fromPlan(owner, plan.refs[0], { duration_minutes: 20 });
      const bed = await fromPlan(owner, plan.refs[0], { activity_kind: "bed_interval", title: null, domains: ["sleep"] });
      // Offsets come from each Activity's own zone, here across a DST change, never from the plan's zone.
      const night = await link({ title: "夜勤", time: { kind: "interval", start: "2026-03-08T01:00:00-05:00", end: "2026-03-08T04:00:00-04:00", timezone: "America/New_York" } });
      const open = await link({ title: "読書", time: { kind: "unknown", local_date: "2026-10-13" } });
      const original = await schedules.getSchedule(owner, plan.schedule_id);
      // The same IDs under another owner stay that owner's facts.
      const other = randomUUID(); await restoreLp2(store, other, await exportLp2(store, owner), owner);

      const corrected = await activities.correctActivity(owner, { operation_key: randomUUID(), title: "運動（短縮）", activity_kind: "generic", domains: ["exercise"],
        time: { kind: "interval", start: tokyo("18:05"), end: tokyo("18:25"), timezone: "Asia/Tokyo" }, activity_id: asPlanned.activity_id, expected_revisions: asPlanned.refs });
      expect(corrected.refs).toEqual([{ type: "activity", id: asPlanned.activity_id, revision: 2 }]);
      const cancelled = await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: shortened.activity_id, expected_revisions: shortened.refs });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='estimated' WHERE owner_id=$1 AND id=$2", [owner, open.activity_id]));

      const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : 1;
      const preview = [
        { ...corrected.refs[0], status: "active", title: "運動（短縮）", activity_kind: "generic", time: { kind: "interval", start: tokyo("18:05"), end: tokyo("18:25"), timezone: "Asia/Tokyo", minutes: 20 }, certainty: "user_confirmed" },
        { ...cancelled.refs[0], status: "cancelled", title: "運動", activity_kind: "generic", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, certainty: "user_confirmed" },
        { ...bed.refs[0], status: "active", title: null, activity_kind: "bed_interval", time: { kind: "interval", start: tokyo("18:00"), end: tokyo("18:30"), timezone: "Asia/Tokyo", minutes: 30 }, certainty: "user_confirmed" },
        { ...night.refs[0], status: "active", title: "夜勤", activity_kind: "generic", time: { kind: "interval", start: "2026-03-08T01:00:00-05:00", end: "2026-03-08T04:00:00-04:00", timezone: "America/New_York", minutes: 120 }, certainty: "user_confirmed" },
        { ...open.refs[0], status: "active", title: "読書", activity_kind: "generic", time: { kind: "unknown", local_date: "2026-10-13" }, certainty: "estimated" },
      ].sort(byId);
      const view = await schedules.getSchedule(owner, plan.schedule_id);
      // Totals still count only active, user-confirmed facts; the preview keeps every linked one.
      expect(view.actual).toEqual({ interval_union_minutes: 150, duration_only_minutes: 0, unknown_time_count: 0, recorded_count: 3,
        records: [corrected.refs[0], bed.refs[0], night.refs[0]].sort(byId), excluded: { cancelled: 1, not_user_confirmed: 1 }, activities: preview });
      expect(view.schedule).toEqual(original.schedule); expect(view.refs).toEqual(plan.refs);
      // Each preview is exactly the Activity's own detail at the same revision.
      for (const item of view.actual.activities) {
        const { activity, refs } = await activities.getActivity(owner, item.id);
        expect(item).toEqual({ ...refs[0], status: activity.status, title: activity.title, activity_kind: activity.activity_kind, time: activity.time, certainty: activity.certainty });
      }
      expect(await schedules.getSchedule(other, plan.schedule_id)).toEqual(original);
      expect(original.actual.activities.every(a => a.status === "active" && a.certainty === "user_confirmed")).toBe(true);
      expect(JSON.stringify(view)).not.toContain("owner_id");

      // One snapshot read whose statement count does not grow with the number of linked Activities.
      const counted = counting(store), reader = new Lp2ScheduleService(counted.store);
      expect(await reader.getSchedule(owner, plan.schedule_id)).toEqual(view);
      const busy = { ...counted.calls };
      expect(busy).toMatchObject({ reads: 1, other: 0 });
      const empty = await schedules.createSchedule(owner, exercisePlan());
      expect((await reader.getSchedule(owner, empty.schedule_id)).actual.activities).toEqual([]);
      expect(counted.calls).toEqual({ reads: 2, statements: busy.statements * 2, other: 0 });
    }, 60_000);

    it("rolls back the Activity, link, plan and operation when a later statement fails", async () => {
      const owner = randomUUID(); const plan = await schedules.createSchedule(owner, exercisePlan());
      const before = await counts(store, owner);
      await expect(new Lp2ActivityService(failing(store, /INSERT INTO lp2\.schedule_activity_links/)).recordFromSchedule(owner, { operation_key: randomUUID(), schedule: plan.refs[0] })).rejects.toThrow("injected failure");
      await expect(new Lp2ActivityService(failing(store, /INSERT INTO lp2\.operations/)).recordFromSchedule(owner, { operation_key: randomUUID(), schedule: plan.refs[0], changes: { duration_minutes: 20 } })).rejects.toThrow("injected failure");
      await expect(new Lp2ScheduleService(failing(store, /INSERT INTO lp2\.operations/)).createSchedule(owner, exercisePlan())).rejects.toThrow("injected failure");
      await expect(new Lp2ScheduleService(failing(store, /UPDATE lp2\.records/)).correctSchedule(owner, { ...exercisePlan(), title: "変更", schedule_id: plan.schedule_id, expected_revisions: plan.refs })).rejects.toThrow("injected failure");
      expect(await counts(store, owner)).toEqual(before);
      expect((await schedules.getSchedule(owner, plan.schedule_id)).schedule).toMatchObject({ title: "運動", revision: 1 });
      const actual = await activities.createActivity(owner, walk());
      const linkedBefore = await counts(store, owner);
      await expect(new Lp2ActivityService(failing(store, /UPDATE lp2\.records/)).setSchedules(owner, { operation_key: randomUUID(), activity_id: actual.activity_id, expected_revisions: actual.refs, schedule_ids: [plan.schedule_id] })).rejects.toThrow("injected failure");
      expect(await counts(store, owner)).toEqual(linkedBefore);
      expect((await activities.getActivity(owner, actual.activity_id)).activity).toMatchObject({ revision: 1, schedules: [] });
    });

    it("summarizes plans as their own series with the same windows, filters and exclusions", async () => {
      const owner = randomUUID();
      await schedules.createSchedule(owner, { ...exercisePlan(), time: { kind: "interval", start: tokyo("23:00", "2026-10-13"), end: tokyo("01:00"), timezone: "Asia/Tokyo" } });
      await schedules.createSchedule(owner, datePlan(30)); await schedules.createSchedule(owner, datePlan(null));
      const dropped = await schedules.createSchedule(owner, exercisePlan());
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: dropped.schedule_id, expected_revisions: dropped.refs });
      const guessed = await schedules.createSchedule(owner, exercisePlan());
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='estimated' WHERE owner_id=$1 AND id=$2", [owner, guessed.schedule_id]));
      const summary = await activities.timeSummary(owner, { from: "2026-10-13", to: "2026-10-14", tz: "Asia/Tokyo" });
      expect(summary.plan.days.map(d => [d.date, d.interval_union_minutes, d.duration_only_minutes, d.unknown_time_count])).toEqual([["2026-10-13", 60, 0, 0], ["2026-10-14", 60, 30, 1]]);
      expect(summary.plan.totals).toMatchObject({ recorded_count: 3, interval_union_minutes: 120, duration_only_domain_minutes: { learning: 30 }, unknown_time_domain_counts: { learning: 1 } });
      expect(summary.plan.excluded).toEqual({ cancelled: 1, not_user_confirmed: 1, background: 0 });
      expect(summary.plan.records.every(r => r.type === "schedule")).toBe(true);
      expect(summary.totals.recorded_count).toBe(0);
      expect(summary).not.toHaveProperty("plan.overlaps");
      const learning = await activities.timeSummary(owner, { from: "2026-10-13", to: "2026-10-14", tz: "Asia/Tokyo", domains: ["learning"] });
      expect(learning.plan.totals).toMatchObject({ recorded_count: 2, interval_union_minutes: 0, duration_only_minutes: 30, unknown_time_count: 1 });
      const newYork = randomUUID();
      await schedules.createSchedule(newYork, { ...exercisePlan(), time: { kind: "interval", start: "2026-03-08T01:00:00-05:00", end: "2026-03-08T04:00:00-04:00", timezone: "America/New_York" } });
      expect((await activities.timeSummary(newYork, { from: "2026-03-08", to: "2026-03-08", tz: "America/New_York" })).plan.totals.interval_union_minutes).toBe(120);
    });

    it("round trips plans and links through export format 5 and rejects malformed rows atomically", async () => {
      const owner = randomUUID();
      const plan = await schedules.createSchedule(owner, exercisePlan()), dated = await schedules.createSchedule(owner, datePlan(30));
      const request = { operation_key: randomUUID(), schedule: plan.refs[0], changes: { duration_minutes: 20 } };
      const actual = await activities.recordFromSchedule(owner, request);
      const asPlanned = await fromPlan(owner, dated.refs[0]);
      await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: asPlanned.activity_id, expected_revisions: asPlanned.refs });
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: plan.schedule_id, expected_revisions: plan.refs });
      const bundle = await exportLp2(store, owner);
      expect(bundle.schema_version).toBe(27);
      expect(bundle.tables.schedules).toHaveLength(2); expect(bundle.tables.schedule_activity_links).toHaveLength(2);
      const target = randomUUID(); await restoreLp2(store, target, bundle, owner);
      for (const id of [plan.schedule_id, dated.schedule_id]) expect(await schedules.getSchedule(target, id)).toEqual(await schedules.getSchedule(owner, id));
      for (const id of [actual.activity_id, asPlanned.activity_id]) expect(await activities.getActivity(target, id)).toEqual(await activities.getActivity(owner, id));
      expect(await activities.timeSummary(target, day)).toEqual(await activities.timeSummary(owner, day));
      const restored = await counts(store, target);
      expect(await activities.recordFromSchedule(target, request)).toEqual(actual);
      expect(await counts(store, target)).toEqual(restored);

      const { schedules: plans, schedule_activity_links: links, ...formatTwoTables } = bundle.tables;
      expect(plans.length).toBeGreaterThan(0); expect(links.length).toBeGreaterThan(0);
      await expect(restoreLp2(store, randomUUID(), { ...bundle, schema_version: 2, tables: formatTwoTables }, owner)).rejects.toMatchObject({ code: "invalid_recovery_bundle", status: 422 });
      const planRow = (b: typeof bundle, id = plan.schedule_id) => b.tables.schedules.find(row => row.id === id)!;
      const variants: ((b: typeof bundle) => void)[] = [
        b => { planRow(b).end_at = null; },
        b => { planRow(b).start_at = new Date(Date.parse(planRow(b).start_at!) + 30_000).toISOString(); },
        b => { planRow(b).timezone = "Mars/Base"; },
        b => { planRow(b).local_date = "2026-10-14"; },
        b => { planRow(b, dated.schedule_id).estimated_minutes = 0; },
        b => { planRow(b, dated.schedule_id).start_at = planRow(b).start_at; },
        b => { planRow(b).title = " 運動"; },
        b => { b.tables.records.find(row => row.id === plan.schedule_id)!.status = "deleted"; },
        b => { b.tables.schedule_activity_links.push({ ...b.tables.schedule_activity_links[0] }); },
        b => { b.tables.schedule_activity_links[0].activity_id = randomUUID(); },
        b => { b.tables.schedule_activity_links[0].schedule_id = actual.activity_id; },
        b => { b.tables.schedule_activity_links[0].activity_id = plan.schedule_id; },
        b => { b.tables.records.find(row => row.id === dated.schedule_id)!.record_type = "activity"; },
      ];
      for (const mutate of variants) {
        const broken = structuredClone(bundle); mutate(broken); const failedTarget = randomUUID();
        await expect(restoreLp2(store, failedTarget, broken, owner)).rejects.toMatchObject({ status: 422 });
        expect(await count(store, failedTarget, "records")).toBe(0);
      }
      // At most 20 plans per Activity, also on restore.
      const busy = randomUUID(); const busyPlans = [];
      for (let i = 0; i < 21; i++) busyPlans.push(await schedules.createSchedule(busy, exercisePlan()));
      const busyActual = await activities.createActivity(busy, walk());
      await activities.setSchedules(busy, { operation_key: randomUUID(), activity_id: busyActual.activity_id, expected_revisions: busyActual.refs, schedule_ids: busyPlans.slice(0, 20).map(p => p.schedule_id) });
      const busyBundle = await exportLp2(store, busy);
      await restoreLp2(store, randomUUID(), busyBundle, busy);
      busyBundle.tables.schedule_activity_links.push({ owner_id: busy, activity_id: busyActual.activity_id, schedule_id: busyPlans[20].schedule_id });
      const overTarget = randomUUID();
      await expect(restoreLp2(store, overTarget, busyBundle, busy)).rejects.toMatchObject({ code: "invalid_recovery_facts", status: 422 });
      expect(await count(store, overTarget, "records")).toBe(0);
    }, 60_000);
    it("a work schedule (勤務予定) and its correction or cancellation never create worked time", async () => {
      const owner = randomUUID(), work = new Lp2WorkService(store);
      const shift = { operation_key: randomUUID(), title: "勤務", time: { kind: "interval", start: tokyo("09:00"), end: tokyo("18:00"), timezone: "Asia/Tokyo" }, domains: ["work"] };
      const nothingWorked = async () => {
        expect(await count(store, owner, "activities")).toBe(0);
        expect(await count(store, owner, "work_sessions")).toBe(0);
        expect((await work.listWork(owner, day)).total_count).toBe(0);
        const summary = await activities.timeSummary(owner, day);
        expect(summary.totals).toMatchObject({ recorded_count: 0, interval_union_minutes: 0, duration_only_minutes: 0, unknown_time_count: 0 });
        return summary;
      };
      // Each state of the work plan is plan time in the work Domain only, never an actual.
      const plan = await schedules.createSchedule(owner, shift);
      expect((await nothingWorked()).plan.totals).toMatchObject({ interval_union_minutes: 540, interval_domain_minutes: { work: 540 } });
      const corrected = await schedules.correctSchedule(owner, { ...shift, operation_key: randomUUID(), time: { ...shift.time, end: tokyo("19:00") }, schedule_id: plan.schedule_id, expected_revisions: plan.refs });
      expect((await nothingWorked()).plan.totals).toMatchObject({ interval_union_minutes: 600, interval_domain_minutes: { work: 600 } });
      expect((await schedules.getSchedule(owner, plan.schedule_id)).actual.recorded_count).toBe(0);
      await schedules.cancelSchedule(owner, { operation_key: randomUUID(), schedule_id: plan.schedule_id, expected_revisions: corrected.refs });
      expect((await nothingWorked()).plan.totals.interval_union_minutes).toBe(0);
    });
  });
}
suite("LP2 embedded Schedule", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
// A non-UTC session zone proves stored instants and summaries do not depend on database session settings.
if (url) suite("LP2 PostgreSQL Schedule", () => new PgLp2Store(new Pool({ connectionString: url, options: "-c timezone=America/Los_Angeles" })));
