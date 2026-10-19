import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ContextService, planningRef } from "../../src/lp2/contexts";
import { Lp2ExerciseService } from "../../src/lp2/exercise";
import { Lp2GoalService } from "../../src/lp2/goals";
import { Lp2HealthService } from "../../src/lp2/health";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { registerRecord } from "../../src/lp2/kernel";
import { Lp2LearningService } from "../../src/lp2/learning";
import { Lp2OwnedItemService } from "../../src/lp2/owned-items";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";
import { Lp2WorkService } from "../../src/lp2/work";
import { Lp2WardrobeService } from "../../src/lp2/wardrobe";

const key = () => randomUUID(), date = "2026-10-16", timezone = "Asia/Tokyo";
const period = { from: "2026-10-15", to: date, tz: timezone };
const sleepInput = () => ({ operation_key: key(), sleep_date: date, timezone, sleep_minutes: 420, quality: null, note: null, bed: { kind: "interval", start: "2026-10-15T23:00:00+09:00", end: `${date}T07:00:00+09:00`, timezone } });
const workFields = () => ({ operation_key: key(), project: null as RecordRef | null, task: null as RecordRef | null, content: "Movement coaching work", result_note: "Reviewed technique" });
const learningFields = () => ({ operation_key: key(), material: null as RecordRef | null, context: null as RecordRef | null, task: null as RecordRef | null, goal: null as RecordRef | null, content: "Learning movement technique", understanding_note: "Understood the sequence", progress_value: null as number | null });

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, activities: Lp2ActivityService, exercise: Lp2ExerciseService, health: Lp2HealthService, work: Lp2WorkService, learning: Lp2LearningService, contexts: Lp2ContextService, tasks: Lp2TaskService, goals: Lp2GoalService;
    beforeAll(async () => {
      store = factory(); await store.initialize();
      activities = new Lp2ActivityService(store); exercise = new Lp2ExerciseService(store); health = new Lp2HealthService(store); work = new Lp2WorkService(store); learning = new Lp2LearningService(store); contexts = new Lp2ContextService(store); tasks = new Lp2TaskService(store); goals = new Lp2GoalService(store);
    }, 120000);
    afterAll(async () => { await store?.close(); });
    const counts = (owner: string) => store.read(owner, async tx => {
      const result: Record<string, number> = {};
      for (const table of ["records", "activities", "exercise_entries", "work_sessions", "learning_sessions", "learning_materials", "sleep_observations", "health_measurements", "contexts", "tasks", "goals", "goal_progress", "transactions", "operations", "domain_assignments"]) result[table] = Number((await tx.query<{ n: string }>(`SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);
      return result;
    });
    // Public services cannot create an imported source file. SQL writes below seed provenance;
    // the separate status probes deliberately attempt invalid writes to verify deferred guards.
    const sourceFixture = (owner: string, ids: string[]) => store.transact(owner, async tx => {
      const connection = await registerRecord(tx, owner, "source_connection"), source = await registerRecord(tx, owner, "source_item");
      await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name) VALUES($1,$2,'Synthetic combined-family file')", [owner, connection]);
      await tx.query("INSERT INTO lp2.source_items(owner_id,id,connection_id,content_hash,raw_text,state) VALUES($1,$2,$3,'combined-family-fixture','Synthetic source evidence','applied')", [owner, source, connection]);
      await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, ids, source]);
      return source;
    });
    const sharedSession = async (owner: string, kind: "duration" | "interval", includeHousehold = true) => {
      const task = await tasks.createTask(owner, { operation_key: key(), title: "Review movement" });
      const goal = await goals.createGoal(owner, { operation_key: key(), title: "Understand movement", goal_kind: "achievement", measure_unit: "chapter", target_quantity: 10 });
      const project = await contexts.createContext(owner, { operation_key: key(), name: "Movement study", context_kind: "project" });
      const material = await learning.createMaterial(owner, { operation_key: key(), title: "Movement handbook", url: null, note: null, unit_kind: "chapter", unit_label: null, total_quantity: 10, purchases: [] });
      const time = kind === "duration" ? { kind: "duration", local_date: date, duration_minutes: 20 } : { kind: "interval", start: `${date}T10:00:00+09:00`, end: `${date}T10:45:00+09:00`, timezone };
      const exerciseInput = { operation_key: key(), title: "Movement technique", items: [{ name: "Walk", sets: null, reps: null, distance_m: "1000.000", load_kg: null }], time, domains: includeHousehold ? ["exercise", "household"] : ["exercise"] };
      const session = await exercise.createSession(owner, exerciseInput), entry = await exercise.getEntry(owner, session.entry_id);
      const source = await sourceFixture(owner, [session.entry_id, entry.time_ref.id]), original = await activities.getActivity(owner, entry.time_ref.id);
      const workInput = { ...workFields(), activity: original.refs[0], project: project.refs[0], task: task.refs[0] };
      const w = await work.attach(owner, workInput);
      const learningInput = { ...learningFields(), activity: (await activities.getActivity(owner, entry.time_ref.id)).refs[0], material: material.refs[0], context: planningRef((await contexts.getContext(owner, project.context_id)).context), task: task.refs[0], goal: goal.refs[0], progress_value: 2 };
      const l = await learning.attach(owner, learningInput);
      return { task, goal, project, material, session, source, original, workInput, learningInput, exerciseInput, w, l, activityId: entry.time_ref.id };
    };

    it("shares one Exercise Activity across Work/Learning and preserves all facts through deferred refusals and ordered cancellation", async () => {
      const owner = key(), f = await sharedSession(owner, "duration"), current = await activities.getActivity(owner, f.activityId);
      expect(current.activity).toMatchObject({ title: f.original.activity.title, activity_kind: "generic", source_item_id: f.source, domains: ["exercise", "household", "learning", "work"], time: { kind: "duration", duration_minutes: 20 }, status: "active" });
      expect(current.activity.time).toEqual(f.original.activity.time); expect(f.w.activity_id).toBe(f.activityId); expect(f.l.activity_id).toBe(f.activityId);
      expect((await counts(owner)).activities).toBe(1);
      expect((await activities.timeSummary(owner, period)).totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 0, duration_only_minutes: 20, duration_only_domain_minutes: { exercise: 20, household: 20, work: 20, learning: 20 } });
      expect((await tasks.getTask(owner, f.task.task_id))).toMatchObject({ task: { state: "todo", revision: 1 }, related_sessions: { total_count: 2 } });
      expect((await goals.getGoal(owner, f.goal.goal_id))).toMatchObject({ goal: { state: "active", revision: 1 }, progress: { total_count: 0 }, comparison: { latest: null, percentage: null } });
      expect((await exercise.getEntry(owner, f.session.entry_id)).time_ref).toEqual(current.refs[0]);
      const before = await counts(owner), workBefore = await work.getWork(owner, f.w.work_id), learningBefore = await learning.getLearning(owner, f.l.learning_id), entryBefore = await exercise.getEntry(owner, f.session.entry_id);
      // The commit-time Exercise refusal must survive Work's otherwise-valid cancellation transaction.
      await expect(work.cancel(owner, { operation_key: key(), work_id: f.w.work_id, expected_revisions: workBefore.refs, activity_action: "cancel" })).rejects.toMatchObject({ code: "exercise_conflict", status: 409 });
      expect(await work.getWork(owner, f.w.work_id)).toEqual(workBefore); expect(await activities.getActivity(owner, f.activityId)).toEqual(current); expect(await counts(owner)).toEqual(before);
      // Exercise remains valid; only the active Learning domain is removed, isolating its deferred mapping.
      await expect(activities.correctActivity(owner, { operation_key: key(), activity_id: f.activityId, expected_revisions: current.refs, title: "Must roll back", activity_kind: "generic", time: f.exerciseInput.time, domains: ["exercise", "household", "work"] })).rejects.toMatchObject({ code: "work_learning_conflict", status: 409 });
      expect(await learning.getLearning(owner, f.l.learning_id)).toEqual(learningBefore); expect(await exercise.getEntry(owner, f.session.entry_id)).toEqual(entryBefore); expect(await activities.getActivity(owner, f.activityId)).toEqual(current); expect(await counts(owner)).toEqual(before);
      const cancelWork = { operation_key: key(), work_id: f.w.work_id, expected_revisions: workBefore.refs, activity_action: "keep" };
      const cw = await work.cancel(owner, cancelWork); expect(await work.cancel(owner, cancelWork)).toEqual(cw);
      await learning.cancel(owner, { operation_key: key(), learning_id: f.l.learning_id, expected_revisions: (await learning.getLearning(owner, f.l.learning_id)).refs, activity_action: "keep" });
      expect((await activities.getActivity(owner, f.activityId)).activity.status).toBe("active");
      const beforeStale = await counts(owner);
      await expect(exercise.cancelEntry(owner, { operation_key: key(), entry_id: f.session.entry_id, expected_revisions: f.session.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      expect(await counts(owner)).toEqual(beforeStale);
      const cancelExercise = { operation_key: key(), entry_id: f.session.entry_id, expected_revisions: (await exercise.getEntry(owner, f.session.entry_id)).cancel_refs };
      const ce = await exercise.cancelEntry(owner, cancelExercise); expect(await exercise.cancelEntry(owner, cancelExercise)).toEqual(ce);
      expect((await work.getWork(owner, f.w.work_id)).work.status).toBe("cancelled"); expect((await learning.getLearning(owner, f.l.learning_id)).learning.status).toBe("cancelled");
      expect((await exercise.getEntry(owner, f.session.entry_id))).toMatchObject({ status: "cancelled", source_item_id: f.source, time: { duration_minutes: 20 } });
      expect((await activities.getActivity(owner, f.activityId)).activity).toMatchObject({ status: "cancelled", source_item_id: f.source, title: f.original.activity.title });
      expect((await activities.timeSummary(owner, period)).totals).toMatchObject({ recorded_count: 0, duration_only_minutes: 0 });
      expect((await tasks.getTask(owner, f.task.task_id))).toMatchObject({ task: { state: "todo", revision: 1 }, related_sessions: { total_count: 2 } });
      expect((await goals.getGoal(owner, f.goal.goal_id)).goal.state).toBe("active");
      const final = await counts(owner); expect(final.activities).toBe(1); expect(final.work_sessions).toBe(1); expect(final.learning_sessions).toBe(1); expect(final.transactions).toBe(0);
    });

    it("links wear and care to the same specialist Activity without creating time or completing Tasks, and restores their typed histories", async () => {
      const owner = key(), f = await sharedSession(owner, "duration"), owned = new Lp2OwnedItemService(store), wardrobe = new Lp2WardrobeService(store);
      const item = await owned.createOwnedItem(owner, { operation_key: key(), name: "Movement jacket" });
      const itemRef = planningRef((await owned.getOwnedItem(owner, item.owned_item_id)).item);
      const outfit = await wardrobe.createOutfit(owner, { operation_key: key(), name: "Movement clothes", items: [itemRef], expected_revisions: [itemRef] });
      const outfitRef = planningRef((await wardrobe.getOutfit(owner, outfit.outfit_id)).outfit);
      const activity = await activities.getActivity(owner, f.activityId), task = await tasks.getTask(owner, f.task.task_id), before = await counts(owner);
      const wearInput = { operation_key: key(), worn_on: date, timezone, selection: { kind: "outfit", outfit: outfitRef, items: [itemRef] }, activity: activity.refs[0], expected_revisions: [outfitRef, itemRef, activity.refs[0]] };
      const wear = await wardrobe.createWear(owner, wearInput);
      const care = await wardrobe.createCare(owner, { operation_key: key(), owned_item: itemRef, kind: "wash", timezone, performed_on: null, activity: activity.refs[0], task: planningRef(task.task), expected_revisions: [itemRef, activity.refs[0], planningRef(task.task)] });
      expect(await activities.getActivity(owner, f.activityId)).toEqual(activity); expect(await tasks.getTask(owner, f.task.task_id)).toEqual(task);
      expect(await counts(owner)).toMatchObject({ activities: before.activities, transactions: before.transactions, operations: before.operations + 2 });
      expect((await activities.timeSummary(owner, period)).totals).toMatchObject({ recorded_count: 1, duration_only_minutes: 20 });
      const beforeStatusProbe = (await exportLp2(store, owner)).tables;
      for (const id of [item.owned_item_id, outfit.outfit_id, wear.wear_id, care.care_id]) {
        await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='deleted' WHERE owner_id=$1 AND id=$2", [owner, id]))).rejects.toThrow(/wardrobe status invalid/);
      }
      expect((await exportLp2(store, owner)).tables).toEqual(beforeStatusProbe);
      const savedCare = await wardrobe.getCare(owner, care.care_id);
      const cancelInput = { operation_key: key(), care_id: care.care_id, expected_revisions: savedCare.refs };
      const cancelled = await wardrobe.cancelCare(owner, cancelInput);
      expect(await wardrobe.cancelCare(owner, cancelInput)).toEqual(cancelled);
      expect(await activities.getActivity(owner, f.activityId)).toEqual(activity); expect(await tasks.getTask(owner, f.task.task_id)).toEqual(task);
      const bundle = await exportLp2(store, owner), target = key();
      await restoreLp2(store, target, bundle, owner);
      expect(await owned.getOwnedItem(target, item.owned_item_id)).toEqual(await owned.getOwnedItem(owner, item.owned_item_id));
      expect(await wardrobe.getOutfit(target, outfit.outfit_id)).toEqual(await wardrobe.getOutfit(owner, outfit.outfit_id));
      expect(await wardrobe.getWear(target, wear.wear_id)).toEqual(await wardrobe.getWear(owner, wear.wear_id));
      expect(await wardrobe.getCare(target, care.care_id)).toEqual(await wardrobe.getCare(owner, care.care_id));
      expect(await work.getWork(target, f.w.work_id)).toEqual(await work.getWork(owner, f.w.work_id));
      expect(await learning.getLearning(target, f.l.learning_id)).toEqual(await learning.getLearning(owner, f.l.learning_id));
      expect(await exercise.getEntry(target, f.session.entry_id)).toEqual(await exercise.getEntry(owner, f.session.entry_id));
      expect(await activities.timeSummary(target, period)).toEqual(await activities.timeSummary(owner, period));
      expect(await wardrobe.createWear(target, wearInput)).toEqual(wear);
    }, 60000);

    it("records Household against one shared specialist Activity, keeps Task states independent and restores cancelled performance evidence", async () => {
      const owner = key(), f = await sharedSession(owner, "duration", false), household = new Lp2HouseholdService(store);
      const owned = new Lp2OwnedItemService(store), wardrobe = new Lp2WardrobeService(store);
      const created = await household.createChore(owner, { operation_key: key(), name: "運動用具を手入れ", location: "玄関" });
      const detail = await household.getChore(owner, created.chore_id, date), activity = await activities.getActivity(owner, f.activityId);
      const beforeWork = await work.getWork(owner, f.w.work_id), beforeLearning = await learning.getLearning(owner, f.l.learning_id), beforeExercise = await exercise.getEntry(owner, f.session.entry_id);
      const specialistRows = async () => {
        const tables = (await exportLp2(store, owner)).tables;
        const ids = [f.w.work_id, f.l.learning_id, f.session.entry_id, f.task.task_id];
        return { records: tables.records.filter(row => ids.includes(row.id)), work: tables.work_sessions, learning: tables.learning_sessions, exercise: tables.exercise_entries };
      };
      const beforeSpecialists = await specialistRows();
      expect(activity.activity.domains).not.toContain("household");
      const input = { operation_key: key(), chore_id: created.chore_id, completed_on: date, target: { kind: "ad_hoc", task: { title: "運動用具を手入れ", domains: ["household"] } }, activity: { action: "existing", activity: activity.refs[0] }, expected_revisions: [...detail.action_refs.record_standalone, ...activity.refs] };
      const recorded = await household.record(owner, input);
      expect(recorded.activity_id).toBe(f.activityId);
      expect((await tasks.getTask(owner, recorded.task_id)).task.state).toBe("completed");
      expect((await tasks.getTask(owner, f.task.task_id)).task).toMatchObject({ state: "todo", revision: 1 });
      const householdActivity = await activities.getActivity(owner, f.activityId);
      expect(householdActivity.activity).toEqual({ ...activity.activity, revision: activity.activity.revision + 1, domains: ["exercise", "household", "learning", "work"] });
      expect(await specialistRows()).toEqual(beforeSpecialists);
      expect((await work.getWork(owner, f.w.work_id)).work).toEqual(beforeWork.work);
      expect((await learning.getLearning(owner, f.l.learning_id)).learning).toEqual(beforeLearning.learning);
      expect((await exercise.getEntry(owner, f.session.entry_id)).ref).toEqual(beforeExercise.ref);
      const item = await owned.createOwnedItem(owner, { operation_key: key(), name: "運動用具" });
      const itemRef = planningRef((await owned.getOwnedItem(owner, item.owned_item_id)).item), completed = await tasks.getTask(owner, recorded.task_id);
      const care = await wardrobe.createCare(owner, { operation_key: key(), owned_item: itemRef, kind: "other", performed_on: date, timezone, task: planningRef(completed.task), activity: householdActivity.refs[0], expected_revisions: [itemRef, planningRef(completed.task), ...householdActivity.refs] });
      const summary = await activities.timeSummary(owner, period);
      expect(summary.totals).toMatchObject({ recorded_count: 1, duration_only_minutes: 20, duration_only_domain_minutes: { household: 20, exercise: 20, work: 20, learning: 20 } });
      expect((await household.getChore(owner, created.chore_id, date)).last_performed?.task_id).toBe(recorded.task_id);
      await tasks.cancelTask(owner, { operation_key: key(), task_id: recorded.task_id, expected_revisions: (await tasks.getTask(owner, recorded.task_id)).refs });
      const cancelledDetail = await household.getChore(owner, created.chore_id, date);
      expect(cancelledDetail.last_performed).toBeNull();
      const cancelledHistory = await household.listHistory(owner, { chore_id: created.chore_id, status: "all" });
      expect(cancelledHistory.items).toMatchObject([{ id: recorded.task_id, status: "cancelled", state: "completed" }]);
      expect(await specialistRows()).toEqual(beforeSpecialists);
      expect((await work.getWork(owner, f.w.work_id)).work).toEqual(beforeWork.work);
      expect((await learning.getLearning(owner, f.l.learning_id)).learning).toEqual(beforeLearning.learning);
      expect((await exercise.getEntry(owner, f.session.entry_id)).ref).toEqual(beforeExercise.ref);
      expect((await tasks.getTask(owner, f.task.task_id)).task).toMatchObject({ state: "todo", revision: 1 });
      expect(await activities.getActivity(owner, f.activityId)).toEqual(householdActivity);
      expect(await activities.timeSummary(owner, period)).toEqual(summary);
      expect((await wardrobe.getCare(owner, care.care_id)).care.status).toBe("active");
      expect((await counts(owner)).transactions).toBe(0);
      const bundle = await exportLp2(store, owner), target = key();
      await restoreLp2(store, target, bundle, owner);
      expect(await household.getChore(target, created.chore_id, date)).toEqual(cancelledDetail);
      expect(await household.listHistory(target, { chore_id: created.chore_id, status: "all" })).toEqual(cancelledHistory);
      expect(await wardrobe.getCare(target, care.care_id)).toEqual(await wardrobe.getCare(owner, care.care_id));
      expect(await activities.timeSummary(target, period)).toEqual(summary);
      expect(await household.record(target, input)).toEqual(recorded);
      expect((await tasks.getTask(target, recorded.task_id)).task.status).toBe("cancelled");
    }, 60000);

    it("keeps bed480/sleep420 separate from generic family time and round-trips all families, current refs and operation history", async () => {
      const owner = key(), f = await sharedSession(owner, "interval"), sleep = sleepInput(), s = await health.createSleep(owner, sleep);
      const mInput = { operation_key: key(), measured_on: date, measured_at: `${date}T08:00:00+09:00`, timezone, metric: "body_weight", value: 65.125, unit: "kg", method: "file", source_label: "Synthetic combined-family file", note: null };
      const m = await health.createMeasurement(owner, mInput);
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, [s.sleep_id, s.activity_id!, m.measurement_id], f.source]));
      const sleepBefore = await health.getSleep(owner, s.sleep_id), bed = await activities.getActivity(owner, s.activity_id!), generic = await activities.getActivity(owner, f.activityId), before = await counts(owner);
      expect(sleepBefore).toMatchObject({ sleep: { sleep_minutes: 420, source_item_id: f.source }, bed: { activity: { source_item_id: f.source, time: { minutes: 480 } } } });
      expect((await health.listSleep(owner, period)).summary).toMatchObject({ recorded_count: 1, sleep_minutes_known: 420, bed_interval_union_minutes: 480 });
      expect((await activities.timeSummary(owner, period)).totals).toMatchObject({ recorded_count: 2, interval_union_minutes: 525, bed_interval_minutes: 480, duration_only_minutes: 0, interval_domain_minutes: { exercise: 45, work: 45, learning: 45, sleep: 480 } });
      await expect(work.attach(owner, { ...workFields(), activity: bed.refs[0] })).rejects.toMatchObject({ code: "work_learning_conflict", status: 409 });
      await expect(learning.attach(owner, { ...learningFields(), activity: bed.refs[0] })).rejects.toMatchObject({ code: "work_learning_conflict", status: 409 });
      expect(await counts(owner)).toEqual(before);
      // Both edits pass generic Activity validation; Health's deferred linked-bed check refuses them.
      for (const changes of [
        { title: "Not a bed", activity_kind: "generic", time: sleep.bed, domains: ["work"] },
        { title: null, activity_kind: "bed_interval", time: { ...sleep.bed, end: "2026-10-17T07:00:00+09:00" }, domains: ["sleep"] },
      ]) {
        await expect(activities.correctActivity(owner, { operation_key: key(), activity_id: s.activity_id, expected_revisions: bed.refs, ...changes })).rejects.toMatchObject({ code: "health_conflict", status: 409 });
        expect(await health.getSleep(owner, s.sleep_id)).toEqual(sleepBefore); expect(await activities.getActivity(owner, s.activity_id!)).toEqual(bed); expect(await counts(owner)).toEqual(before);
      }
      expect(await activities.getActivity(owner, f.activityId)).toEqual(generic);
      const cancelWork = { operation_key: key(), work_id: f.w.work_id, expected_revisions: (await work.getWork(owner, f.w.work_id)).refs, activity_action: "keep" };
      await work.cancel(owner, cancelWork);
      const saved = {
        exercise: await exercise.getEntry(owner, f.session.entry_id), work: await work.getWork(owner, f.w.work_id), learning: await learning.getLearning(owner, f.l.learning_id), sleep: await health.getSleep(owner, s.sleep_id), measurement: await health.getMeasurement(owner, m.measurement_id), task: await tasks.getTask(owner, f.task.task_id), goal: await goals.getGoal(owner, f.goal.goal_id), context: await contexts.getContext(owner, f.project.context_id), material: await learning.getMaterial(owner, f.material.material_id), summary: await activities.timeSummary(owner, period), counts: await counts(owner),
      };
      const bundle = await exportLp2(store, owner), target = key();
      await restoreLp2(store, target, bundle, owner);
      expect(await exercise.getEntry(target, f.session.entry_id)).toEqual(saved.exercise); expect(await work.getWork(target, f.w.work_id)).toEqual(saved.work); expect(await learning.getLearning(target, f.l.learning_id)).toEqual(saved.learning);
      expect(await health.getSleep(target, s.sleep_id)).toEqual(saved.sleep); expect(await health.getMeasurement(target, m.measurement_id)).toEqual(saved.measurement);
      expect(await tasks.getTask(target, f.task.task_id)).toEqual(saved.task); expect(await goals.getGoal(target, f.goal.goal_id)).toEqual(saved.goal); expect(await contexts.getContext(target, f.project.context_id)).toEqual(saved.context); expect(await learning.getMaterial(target, f.material.material_id)).toEqual(saved.material);
      expect(await activities.timeSummary(target, period)).toEqual(saved.summary); expect(await counts(target)).toEqual(saved.counts);
      expect(saved.work.work.status).toBe("cancelled"); expect(saved.learning.learning.status).toBe("active"); expect(saved.exercise.time_ref).toEqual((await activities.getActivity(target, f.activityId)).refs[0]);
      expect(saved.learning.refs).toContainEqual(planningRef(saved.material.material)); expect(saved.learning.refs).toContainEqual(planningRef(saved.goal.goal)); expect(saved.sleep.refs).toContainEqual(bed.refs[0]);
      expect(await exercise.createSession(target, f.exerciseInput)).toEqual(f.session); expect(await work.attach(target, f.workInput)).toEqual(f.w); expect(await learning.attach(target, f.learningInput)).toEqual(f.l); expect(await health.createSleep(target, sleep)).toEqual(s); expect(await health.createMeasurement(target, mInput)).toEqual(m);
      expect(await counts(target)).toEqual(saved.counts);
      const invalid = structuredClone(bundle), empty = key(); invalid.tables.learning_sessions[0].goal_id = s.sleep_id;
      await expect(restoreLp2(store, empty, invalid, owner)).rejects.toMatchObject({ status: 422 }); expect((await counts(empty)).records).toBe(0);
    }, 60000);
  });
}

suite("combined families embedded", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("combined families PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));
