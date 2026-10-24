import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ExerciseService } from "../../src/lp2/exercise";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";

const date = "2026-10-16";
// Later cases use a random far-future day, so a shared database never gets their records on a real near date.
const farDay = new Date(Date.UTC(2180, 0, 1) + Math.floor(Math.random() * 6000) * 86_400_000).toISOString().slice(0, 10);
const farQuery = { from: farDay, to: farDay, tz: "Asia/Tokyo", status: "active" };
const item = (name = "Walk") => ({ name, sets: 2, reps: 10, distance_m: "1.250", load_kg: "0.000" });
const menu = (key = randomUUID()) => ({ operation_key: key, name: "Evening routine", items: [item()] });
const plan = (key = randomUUID(), menu_ref?: RecordRef) => ({ operation_key: key, title: "Evening walk", ...(menu_ref ? { menu_ref } : { items: [item()] }),
  time: { kind: "date", local_date: date, estimated_minutes: 30 }, domains: ["exercise"] });
const session = (key = randomUUID()) => ({ operation_key: key, title: "Evening walk", items: [item()],
  time: { kind: "duration", local_date: date, duration_minutes: 20 }, domains: ["exercise"] });
const count = async (store: Lp2Store, owner: string, table: string) => Number((await store.query<{ n: number | string }>(owner, `SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store; let exercise: Lp2ExerciseService; let activities: Lp2ActivityService; let schedules: Lp2ScheduleService;
    beforeAll(async () => { store = factory(); await store.initialize(); exercise = new Lp2ExerciseService(store); activities = new Lp2ActivityService(store); schedules = new Lp2ScheduleService(store); }, 60_000);
    afterAll(async () => { await store?.close(); });

    it("records 30 planned minutes and 20 actual minutes once, from the plan snapshot", async () => {
      const owner = randomUUID();
      const menuRequest = menu(); const createdMenu = await exercise.createMenu(owner, menuRequest);
      expect(await exercise.createMenu(owner, { ...menuRequest, items: [{ ...item(), distance_m: "1.25", load_kg: "0" }] })).toEqual(createdMenu);
      const planned = await exercise.createPlan(owner, { ...plan(randomUUID(), createdMenu.refs[0]), note: "Keep steady" });
      const before = await exercise.getEntry(owner, planned.entry_id);
      expect(before).toMatchObject({ kind: "plan", outcome: "pending", time: { kind: "date", estimated_minutes: 30 }, items: [{ name: "Walk", distance_m: "1.250", load_kg: "0.000" }] });
      const correctedMenu = await exercise.correctMenu(owner, { operation_key: randomUUID(), menu_id: createdMenu.menu_id, expected_revisions: createdMenu.refs, name: "New routine", items: [item("Jog")] });
      const request = { operation_key: randomUUID(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [], changes: { duration_minutes: 20 } };
      const recorded = await exercise.recordFromPlan(owner, request);
      expect(await exercise.recordFromPlan(owner, request)).toEqual(recorded);
      expect((await exercise.getMenu(owner, correctedMenu.menu_id)).items[0].name).toBe("Jog");
      const result = await exercise.getEntry(owner, recorded.entry_id);
      expect(result).toMatchObject({ kind: "session", outcome: "performed", note: "Keep steady", time: { kind: "duration", duration_minutes: 20 }, items: [{ name: "Walk" }],
        menu_ref: createdMenu.refs[0], from_plan_ref: recorded.refs[2] });
      expect((await exercise.getEntry(owner, planned.entry_id)).outcome).toBe("performed");
      expect((await schedules.getSchedule(owner, planned.refs[1].id)).schedule.planned_minutes).toBe(30);
      expect((await schedules.getSchedule(owner, planned.refs[1].id)).actual).toMatchObject({ duration_only_minutes: 20, recorded_count: 1 });
      expect((await activities.getActivity(owner, recorded.refs[1].id)).activity).toMatchObject({ domains: ["exercise"], time: { duration_minutes: 20 } });
      expect(await count(store, owner, "schedule_activity_links")).toBe(1);
      expect(await count(store, owner, "operations")).toBe(4);
      await expect(exercise.recordFromPlan(owner, { ...request, operation_key: randomUUID(), linked_activities: [recorded.refs[1]] })).rejects.toMatchObject({ code: "exercise_conflict" });
      await expect(exercise.createPlan(owner, plan(randomUUID(), createdMenu.refs[0]))).rejects.toMatchObject({ code: "revision_conflict" });
    });

    it("cancels a linked session and restores pending without losing the plan or historical link", async () => {
      const owner = randomUUID(); const planned = await exercise.createPlan(owner, plan());
      const recorded = await exercise.recordFromPlan(owner, { operation_key: randomUUID(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [] });
      await expect(exercise.cancelEntry(owner, { operation_key: randomUUID(), entry_id: recorded.entry_id, expected_revisions: recorded.refs.slice(0, 2) })).rejects.toMatchObject({ code: "revision_conflict" });
      const decisionRefs = (await exercise.getEntry(owner, recorded.entry_id)).cancel_refs;
      const cancelled = await exercise.cancelEntry(owner, { operation_key: randomUUID(), entry_id: recorded.entry_id, expected_revisions: decisionRefs });
      expect(cancelled.refs.map(value => value.revision)).toEqual([2, 2, 1]);
      expect((await exercise.getEntry(owner, recorded.entry_id)).status).toBe("cancelled");
      expect((await exercise.getEntry(owner, planned.entry_id)).outcome).toBe("pending");
      expect((await schedules.getSchedule(owner, planned.refs[1].id)).actual.recorded_count).toBe(0);
      expect(await count(store, owner, "schedule_activity_links")).toBe(1);
      const replacement = await exercise.recordFromPlan(owner, { operation_key: randomUUID(), plan: cancelled.refs[2], schedule: planned.refs[1], linked_activities: [cancelled.refs[1]] });
      expect(replacement.entry_id).not.toBe(recorded.entry_id);
      expect((await schedules.getSchedule(owner, planned.refs[1].id)).actual.recorded_count).toBe(1);
    });

    it("requires exact entry and canonical revisions for correction/cancellation, and rejects generic invariant breaks", async () => {
      const owner = randomUUID(); const created = await exercise.createSession(owner, session());
      const original = await exercise.getEntry(owner, created.entry_id);
      expect(original.time).toMatchObject({ kind: "duration", duration_minutes: 20 });
      const correction = { operation_key: randomUUID(), entry_id: created.entry_id, expected_revisions: created.refs, title: "Short walk", items: [item("Walk and stretch")],
        time: { kind: "duration", local_date: date, duration_minutes: 15 }, domains: ["exercise", "learning"] };
      const changed = await exercise.correctEntry(owner, correction);
      expect(await exercise.correctEntry(owner, correction)).toEqual(changed);
      expect((await exercise.getEntry(owner, created.entry_id)).time).toMatchObject({ duration_minutes: 15 });
      await expect(exercise.correctEntry(owner, { ...correction, operation_key: randomUUID() })).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(activities.correctActivity(owner, { operation_key: randomUUID(), activity_id: created.refs[1].id, expected_revisions: changed.refs.slice(1),
        title: "Unclassified", activity_kind: "generic", time: correction.time, domains: [] })).rejects.toThrow();
      expect((await exercise.getEntry(owner, created.entry_id)).domains).toEqual(["exercise", "learning"]);
      const cancelled = await exercise.cancelEntry(owner, { operation_key: randomUUID(), entry_id: created.entry_id, expected_revisions: changed.refs });
      expect(cancelled.refs.map(value => value.revision)).toEqual([3, 3]);
      await expect(exercise.cancelEntry(owner, { operation_key: randomUUID(), entry_id: created.entry_id, expected_revisions: cancelled.refs })).rejects.toMatchObject({ code: "exercise_conflict" });
      await expect(exercise.getEntry(randomUUID(), created.entry_id)).rejects.toMatchObject({ code: "not_found", status: 404 });
    });

    it("refuses skipping a plan with an active actual and reports full-match list totals across keyset pages", async () => {
      const owner = randomUUID(); const first = await exercise.createPlan(owner, plan());
      const second = await exercise.createPlan(owner, plan());
      const independent = await exercise.createSession(owner, session());
      await activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule: first.refs[1], changes: { duration_minutes: 10 } });
      await expect(exercise.setPlanOutcome(owner, { operation_key: randomUUID(), plan_id: first.entry_id, outcome: "skipped", expected_revisions: (await exercise.getEntry(owner, first.entry_id)).decision_refs })).rejects.toMatchObject({ code: "exercise_conflict" });
      await exercise.setPlanOutcome(owner, { operation_key: randomUUID(), plan_id: second.entry_id, outcome: "skipped", expected_revisions: (await exercise.getEntry(owner, second.entry_id)).decision_refs });
      const query = { from: date, to: date, tz: "Asia/Tokyo", status: "active", limit: 1 };
      const one = await exercise.listEntries(owner, query);
      expect(one).toMatchObject({ total: 3, has_more: true, summary: { plans: 2, sessions: 1, pending: 0, skipped: 1, performed_plans: 1 } });
      const two = await exercise.listEntries(owner, { ...query, cursor: one.next_cursor });
      const three = await exercise.listEntries(owner, { ...query, cursor: two.next_cursor });
      expect(new Set([...one.items, ...two.items, ...three.items].map(value => value.id)).size).toBe(3);
      expect(three).toMatchObject({ total: 3, has_more: false, next_cursor: null });
      expect(three.summary).toEqual(one.summary);
      await expect(exercise.listEntries(owner, { ...query, kind: "plan", cursor: one.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await exercise.createMenu(owner, menu()); await exercise.createMenu(owner, menu());
      const menus = await exercise.listMenus(owner, { status: "all", limit: 1 });
      expect(menus).toMatchObject({ total: 2, has_more: true });
      const nextMenus = await exercise.listMenus(owner, { status: "all", limit: 1, cursor: menus.next_cursor });
      expect(nextMenus).toMatchObject({ total: 2, has_more: false, next_cursor: null });
      expect(nextMenus.items[0].id).not.toBe(menus.items[0].id);
      await expect(exercise.listMenus(randomUUID(), { status: "all", limit: 1, cursor: menus.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      expect((await exercise.getEntry(owner, independent.entry_id)).kind).toBe("session");
    });

    it("derives completion from generic confirmed actuals and excludes unconfirmed linked candidates", async () => {
      const owner = randomUUID();
      const first = await exercise.createPlan(owner, plan());
      const asPlanned = await activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule: first.refs[1] });
      const performed = await exercise.getEntry(owner, first.entry_id);
      expect(performed).toMatchObject({ outcome: "performed", planned_minutes: 30, actual: { recorded_count: 1, duration_only_minutes: 30 },
        decision_refs: [first.refs[0], first.refs[1], asPlanned.refs[0]] });
      expect(performed.actual?.activities[0]).toMatchObject({ entry_ref: null, certainty: "user_confirmed", ref: asPlanned.refs[0] });
      expect((await exercise.listEntries(owner, { from: date, to: date, tz: "UTC", status: "active", outcome: "performed" })).total).toBe(1);
      await schedules.correctSchedule(owner, { operation_key: randomUUID(), schedule_id: first.refs[1].id, expected_revisions: [first.refs[1]],
        title: "Renamed canonical walk", time: { kind: "date", local_date: date, estimated_minutes: 30 }, domains: ["exercise"] });
      expect((await exercise.getEntry(owner, first.entry_id)).title).toBe("Renamed canonical walk");
      await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: asPlanned.activity_id, expected_revisions: asPlanned.refs });
      expect((await exercise.getEntry(owner, first.entry_id)).outcome).toBe("pending");

      const second = await exercise.createPlan(owner, plan());
      const generic = await activities.createActivity(owner, { operation_key: randomUUID(), title: "Uncertain walk", time: { kind: "unknown", local_date: date }, domains: ["exercise"] });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='estimated' WHERE owner_id=$1 AND id=$2", [owner, generic.activity_id]));
      const linked = await activities.setSchedules(owner, { operation_key: randomUUID(), activity_id: generic.activity_id, expected_revisions: generic.refs, schedule_ids: [second.refs[1].id] });
      const candidate = await exercise.getEntry(owner, second.entry_id);
      expect(candidate).toMatchObject({ outcome: "pending", actual: { recorded_count: 0, unknown_time_count: 0, excluded: { not_user_confirmed: 1 } } });
      expect(candidate.actual?.activities[0]).toMatchObject({ certainty: "estimated", source_item_id: null, ref: linked.refs[0] });
      await exercise.setPlanOutcome(owner, { operation_key: randomUUID(), plan_id: second.entry_id, outcome: "skipped", expected_revisions: candidate.decision_refs });
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='user_confirmed' WHERE owner_id=$1 AND id=$2", [owner, generic.activity_id]))).rejects.toThrow();
      const skipped = await exercise.getEntry(owner, second.entry_id);
      await exercise.setPlanOutcome(owner, { operation_key: randomUUID(), plan_id: second.entry_id, outcome: "pending", expected_revisions: skipped.decision_refs });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='user_confirmed' WHERE owner_id=$1 AND id=$2", [owner, generic.activity_id]));
      expect((await exercise.getEntry(owner, second.entry_id)).actual).toMatchObject({ recorded_count: 1, unknown_time_count: 1, duration_only_minutes: 0 });
      expect((await exercise.getEntry(owner, second.entry_id)).outcome).toBe("performed");
      await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: generic.activity_id, expected_revisions: linked.refs });
      expect((await exercise.getEntry(owner, second.entry_id)).outcome).toBe("pending");
    });

    it("serializes concurrent recordings of the same plan and preserves one operation journal", async () => {
      const owner = randomUUID(); const created = await exercise.createPlan(owner, plan());
      const input = { plan: created.refs[0], schedule: created.refs[1], linked_activities: [] };
      const results = await Promise.allSettled([exercise.recordFromPlan(owner, { ...input, operation_key: randomUUID() }), exercise.recordFromPlan(owner, { ...input, operation_key: randomUUID() })]);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
      expect((await exercise.getEntry(owner, created.entry_id)).actual?.recorded_count).toBe(1);
      expect(await count(store, owner, "exercise_entries")).toBe(2);
      expect(await count(store, owner, "operations")).toBe(2);
    });

    if (name.includes("PostgreSQL")) it("serializes concurrent generic and specialist actuals without losing either intent", async () => {
      const owner = randomUUID(); const created = await exercise.createPlan(owner, plan());
      const genericKey = randomUUID(), specialistKey = randomUUID();
      const [generic, specialist] = await Promise.allSettled([
        activities.recordFromSchedule(owner, { operation_key: genericKey, schedule: created.refs[1] }),
        exercise.recordFromPlan(owner, { operation_key: specialistKey, plan: created.refs[0], schedule: created.refs[1], linked_activities: [] }),
      ]);
      expect(generic.status).toBe("fulfilled");
      if (generic.status !== "fulfilled") throw generic.reason;
      const detail = await exercise.getEntry(owner, created.entry_id);
      expect(detail.outcome).toBe("performed");
      expect(detail.actual?.activities).toHaveLength(specialist.status === "fulfilled" ? 2 : 1);
      expect(detail.actual?.recorded_count).toBe(specialist.status === "fulfilled" ? 2 : 1);
      expect(detail.actual?.activities.some(value => value.ref.id === generic.value.activity_id)).toBe(true);
      expect(await count(store, owner, "operations")).toBe(specialist.status === "fulfilled" ? 3 : 2);
      expect(await count(store, owner, "exercise_entries")).toBe(specialist.status === "fulfilled" ? 2 : 1);
      if (specialist.status === "rejected") expect(specialist.reason).toMatchObject({ code: expect.stringMatching(/revision_conflict|exercise_conflict/) });
    });

    it("round trips snapshots and rejects malformed recovery, decimal precision, and owner cross-reference", async () => {
      const owner = randomUUID(); const createdMenu = await exercise.createMenu(owner, menu());
      const emojiName = "🏃".repeat(300), emojiNote = "🏃".repeat(600);
      const unicodeMenu = await exercise.createMenu(owner, { operation_key: randomUUID(), name: emojiName, note: emojiNote, items: [{ ...item(emojiName), note: emojiNote }] });
      const planned = await exercise.createPlan(owner, plan(randomUUID(), createdMenu.refs[0]));
      const recorded = await exercise.recordFromPlan(owner, { operation_key: randomUUID(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [], changes: { duration_minutes: 20 } });
      await exercise.cancelEntry(owner, { operation_key: randomUUID(), entry_id: recorded.entry_id,
        expected_revisions: [recorded.refs[0], recorded.refs[1], planned.refs[0], planned.refs[1]] });
      const skipped = await exercise.createPlan(owner, plan());
      await exercise.setPlanOutcome(owner, { operation_key: randomUUID(), plan_id: skipped.entry_id, outcome: "skipped", expected_revisions: skipped.refs });
      const bundle = await exportLp2(store, owner);
      const target = randomUUID();
      await restoreLp2(store, target, bundle, owner);
      expect((await exercise.getEntry(target, planned.entry_id)).items).toEqual((await exercise.getEntry(owner, planned.entry_id)).items);
      expect((await exercise.getEntry(target, planned.entry_id)).outcome).toBe("pending");
      expect((await exercise.getEntry(target, recorded.entry_id)).status).toBe("cancelled");
      expect((await exercise.getEntry(target, skipped.entry_id)).outcome).toBe("skipped");
      expect((await exercise.getMenu(target, unicodeMenu.menu_id)).items[0]).toMatchObject({ name: emojiName, note: emojiNote });
      expect((await exercise.listEntries(target, { from: date, to: date, tz: "Asia/Tokyo", status: "active" })).summary).toMatchObject({ plans: 2, sessions: 0, pending: 1, skipped: 1 });
      const malformed = structuredClone(bundle);
      malformed.tables.exercise_entry_items[0].position = 9;
      const rejectedTarget = randomUUID();
      await expect(restoreLp2(store, rejectedTarget, malformed, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts", status: 422 });
      expect(await count(store, rejectedTarget, "records")).toBe(0);
      await expect(exercise.createMenu(owner, { ...menu(), items: [{ ...item(), distance_m: "0.0001" }] })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.exercise_menu_items SET distance_m=1.0001 WHERE owner_id=$1 AND menu_id=$2", [owner, createdMenu.menu_id]))).rejects.toThrow();
      expect((await exercise.getMenu(owner, createdMenu.menu_id)).items[0].distance_m).toBe("1.250");
      await expect(exercise.createPlan(randomUUID(), plan(randomUUID(), createdMenu.refs[0]))).rejects.toMatchObject({ code: "not_found", status: 404 });
    });

    it("keeps unknown item values null from menu to actual, correction and restore, and counts unknown time as performed without minutes", async () => {
      const owner = randomUUID(), unknown = { note: null, sets: null, reps: null, distance_m: null, load_kg: null };
      // Omitted values are unknown and stay null; a measured zero load is a value.
      const pool = await exercise.createMenu(owner, { operation_key: randomUUID(), name: "Pool day", items: [{ name: "Swim" }, { name: "Plank", load_kg: "0" }] });
      const snapshot = [{ name: "Swim", ...unknown }, { name: "Plank", ...unknown, load_kg: "0.000" }];
      expect((await exercise.getMenu(owner, pool.menu_id)).items).toEqual(snapshot);
      // Zero never stands in for an unknown count or distance, at the API or in the database.
      for (const value of [{ sets: 0 }, { reps: 0 }, { distance_m: "0" }]) {
        await expect(exercise.createMenu(owner, { operation_key: randomUUID(), name: "Zero", items: [{ name: "Swim", ...value }] })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      }
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.exercise_menu_items SET sets=0 WHERE owner_id=$1 AND menu_id=$2", [owner, pool.menu_id]))).rejects.toThrow();
      // A plan with no estimate, recorded as planned, has unknown time: performed, and no minutes are invented.
      const planned = await exercise.createPlan(owner, { operation_key: randomUUID(), title: "Pool", menu_ref: pool.refs[0], time: { kind: "date", local_date: farDay, estimated_minutes: null }, domains: ["exercise"] });
      expect(await exercise.getEntry(owner, planned.entry_id)).toMatchObject({ outcome: "pending", planned_minutes: null, items: snapshot });
      const recorded = await exercise.recordFromPlan(owner, { operation_key: randomUUID(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [] });
      expect(await exercise.getEntry(owner, recorded.entry_id)).toMatchObject({ kind: "session", outcome: "performed", time: { kind: "unknown", local_date: farDay }, items: snapshot, menu_ref: pool.refs[0] });
      expect(await exercise.getEntry(owner, planned.entry_id)).toMatchObject({ outcome: "performed", planned_minutes: null,
        actual: { recorded_count: 1, unknown_time_count: 1, duration_only_minutes: 0, interval_union_minutes: 0 } });
      // A generic actual of a measured plan carries no items: no typed session and no copied sets, reps or load.
      const legs = await exercise.createPlan(owner, { operation_key: randomUUID(), title: "Leg day", items: [{ name: "Squat", sets: 3, reps: 10, load_kg: "40" }],
        time: { kind: "date", local_date: farDay, estimated_minutes: 30 }, domains: ["exercise"] });
      const generic = await activities.recordFromSchedule(owner, { operation_key: randomUUID(), schedule: legs.refs[1], changes: { time: { kind: "unknown", local_date: farDay } } });
      const legsView = await exercise.getEntry(owner, legs.entry_id);
      expect(legsView).toMatchObject({ outcome: "performed", planned_minutes: 30, items: [{ name: "Squat", sets: 3, reps: 10, distance_m: null, load_kg: "40.000" }],
        actual: { recorded_count: 1, unknown_time_count: 1, duration_only_minutes: 0, interval_union_minutes: 0 } });
      expect(legsView.actual?.activities).toEqual([{ ref: generic.refs[0], title: "Leg day", time: { kind: "unknown", local_date: farDay }, status: "active", certainty: "user_confirmed", source_item_id: null, entry_ref: null }]);
      // An unplanned workout with no menu or items is a generic exercise Activity; it adds no Exercise entry.
      await activities.createActivity(owner, { operation_key: randomUUID(), title: "Stretch", time: { kind: "unknown", local_date: farDay }, domains: ["exercise"] });
      expect(await count(store, owner, "exercise_entries")).toBe(3);
      expect(await exercise.listEntries(owner, farQuery)).toMatchObject({ total: 3, summary: { plans: 2, sessions: 1, pending: 0, skipped: 0, performed_plans: 2 } });
      expect((await activities.timeSummary(owner, { from: farDay, to: farDay, tz: "Asia/Tokyo" })).totals).toMatchObject({ recorded_count: 3, unknown_time_count: 3,
        unknown_time_domain_counts: { exercise: 3 }, duration_only_minutes: 0, interval_union_minutes: 0 });
      // A correction can make a measured value unknown again; the plan and the menu keep their snapshot.
      const session = await exercise.getEntry(owner, recorded.entry_id);
      await exercise.correctEntry(owner, { operation_key: randomUUID(), entry_id: recorded.entry_id, expected_revisions: session.decision_refs, title: "Pool", note: null,
        items: [{ name: "Swim", distance_m: "400" }, { name: "Plank" }], time: session.time, domains: ["exercise"] });
      const corrected = [{ name: "Swim", ...unknown, distance_m: "400.000" }, { name: "Plank", ...unknown }];
      expect(await exercise.getEntry(owner, recorded.entry_id)).toMatchObject({ revision: 2, items: corrected, time: { kind: "unknown", local_date: farDay } });
      expect((await exercise.getEntry(owner, planned.entry_id)).items).toEqual(snapshot);
      expect((await exercise.getMenu(owner, pool.menu_id)).items).toEqual(snapshot);
      const target = randomUUID();
      await restoreLp2(store, target, await exportLp2(store, owner), owner);
      expect((await exercise.getEntry(target, recorded.entry_id)).items).toEqual(corrected);
      expect((await exercise.getEntry(target, planned.entry_id)).items).toEqual(snapshot);
    });

    it("leaves earlier plans and sessions, and the lists that show them, unchanged when their menu is corrected and retired", async () => {
      const owner = randomUUID(), entry = { title: "Leg day", domains: ["exercise"] };
      const created = await exercise.createMenu(owner, { operation_key: randomUUID(), name: "Leg day", items: [{ name: "Squat", sets: 3, reps: 10, load_kg: "40" }, { name: "Run", distance_m: "5000" }] });
      const snapshot = [{ name: "Squat", note: null, sets: 3, reps: 10, distance_m: null, load_kg: "40.000" }, { name: "Run", note: null, sets: null, reps: null, distance_m: "5000.000", load_kg: null }];
      const planned = await exercise.createPlan(owner, { operation_key: randomUUID(), ...entry, menu_ref: created.refs[0], time: { kind: "date", local_date: farDay, estimated_minutes: 45 } });
      const direct = await exercise.createSession(owner, { operation_key: randomUUID(), ...entry, menu_ref: created.refs[0], time: { kind: "duration", local_date: farDay, duration_minutes: 25 } });
      const listed = await exercise.listEntries(owner, farQuery);
      expect(listed.items.map(value => value.items)).toEqual([snapshot, snapshot]);
      const corrected = await exercise.correctMenu(owner, { operation_key: randomUUID(), menu_id: created.menu_id, expected_revisions: created.refs, name: "Leg day v2", items: [{ name: "Lunge", sets: 4 }] });
      expect(await exercise.listEntries(owner, farQuery)).toEqual(listed);
      // Recording the plan after the correction copies the plan's own snapshot, not the corrected menu.
      const recorded = await exercise.recordFromPlan(owner, { operation_key: randomUUID(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [], changes: { duration_minutes: 40 } });
      expect(await exercise.getEntry(owner, recorded.entry_id)).toMatchObject({ items: snapshot, menu_ref: created.refs[0], from_plan_ref: planned.refs[0], time: { kind: "duration", duration_minutes: 40 } });
      const beforeRetirement = await exercise.listEntries(owner, farQuery);
      expect(beforeRetirement.summary).toEqual({ plans: 1, sessions: 2, pending: 0, skipped: 0, performed_plans: 1 });
      const retired = await exercise.retireMenu(owner, { operation_key: randomUUID(), menu_id: created.menu_id, expected_revisions: corrected.refs });
      expect(retired.refs).toEqual([{ type: "exercise_menu", id: created.menu_id, revision: 3 }]);
      expect(await exercise.listEntries(owner, farQuery)).toEqual(beforeRetirement);
      // The retired menu stays readable as last corrected and is refused for anything new.
      expect(await exercise.getMenu(owner, created.menu_id)).toMatchObject({ status: "cancelled", revision: 3, name: "Leg day v2", items: [{ name: "Lunge", sets: 4, reps: null }] });
      expect((await exercise.listMenus(owner, { status: "cancelled" })).items.map(value => value.id)).toEqual([created.menu_id]);
      expect((await exercise.listMenus(owner, { status: "active" })).total).toBe(0);
      const later = { ...entry, time: { kind: "duration", local_date: farDay, duration_minutes: 10 } };
      await expect(exercise.createSession(owner, { operation_key: randomUUID(), ...later, menu_ref: retired.refs[0] })).rejects.toMatchObject({ code: "exercise_conflict" });
      await expect(exercise.createSession(owner, { operation_key: randomUUID(), ...later, menu_ref: created.refs[0] })).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(exercise.correctMenu(owner, { operation_key: randomUUID(), menu_id: created.menu_id, expected_revisions: retired.refs, name: "Again", items: [{ name: "Lunge" }] })).rejects.toMatchObject({ code: "exercise_conflict" });
      await expect(exercise.retireMenu(owner, { operation_key: randomUUID(), menu_id: created.menu_id, expected_revisions: retired.refs })).rejects.toMatchObject({ code: "exercise_conflict" });
      // An earlier session is still corrected on its own items; the menu and the plan stay as they are.
      const session = await exercise.getEntry(owner, direct.entry_id);
      await exercise.correctEntry(owner, { operation_key: randomUUID(), entry_id: direct.entry_id, expected_revisions: session.decision_refs, ...entry, note: null,
        items: [snapshot[0], { ...snapshot[1], distance_m: "4000" }], time: { kind: "duration", local_date: farDay, duration_minutes: 25 } });
      expect(await exercise.getEntry(owner, direct.entry_id)).toMatchObject({ revision: 2, menu_ref: created.refs[0], items: [snapshot[0], { ...snapshot[1], distance_m: "4000.000" }] });
      expect((await exercise.getMenu(owner, created.menu_id)).revision).toBe(3);
      expect((await exercise.getEntry(owner, planned.entry_id)).items).toEqual(snapshot);
      // Restore keeps snapshots that refer to an earlier version of the now retired menu.
      const target = randomUUID();
      await restoreLp2(store, target, await exportLp2(store, owner), owner);
      expect(await exercise.getEntry(target, planned.entry_id)).toMatchObject({ items: snapshot, menu_ref: created.refs[0] });
      expect(await exercise.getMenu(target, created.menu_id)).toMatchObject({ status: "cancelled", revision: 3 });
    });
  });
}

suite("LP2 embedded Exercise", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL Exercise", () => new PgLp2Store(new Pool({ connectionString: url, options: "-c timezone=America/Los_Angeles" })));
