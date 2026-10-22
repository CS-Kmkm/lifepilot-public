import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { requestLabels, runCommand } from "../../src/lp2/kernel";
import { Lp2TaskService } from "../../src/lp2/tasks";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";

const key = () => randomUUID();
const date = "2026-10-19";
const routineInput = {
  title: "掃除",
  note: "浴室",
  domains: ["household"],
  rule: { kind: "weekly", anchor_on: date, timezone: "Asia/Tokyo", weekdays: [1] },
};
const activityInput = {
  title: "浴室を掃除",
  time: { kind: "duration", local_date: date, duration_minutes: 25 },
  domains: ["household"],
};
const count = async (store: Lp2Store, owner: string, table: string) =>
  Number((await store.query<{ n: string | number }>(owner, `SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store;
    let tasks: Lp2TaskService;
    let activities: Lp2ActivityService;
    beforeAll(async () => {
      store = factory();
      await store.initialize();
      tasks = new Lp2TaskService(store);
      activities = new Lp2ActivityService(store);
    }, 120_000);
    afterAll(async () => { await store?.close(); });

    it("composes Routine, occurrence, Activity link, and completion under one replayable journal", async () => {
      const owner = key();
      const command = { operation_key: key(), purpose: "routine-activity-task" };
      const compose = (request: typeof command) => runCommand(store, owner, requestLabels["task.create"], request, async tx => {
        const routine = await tasks.createRoutineInTransaction(tx, owner, routineInput);
        const occurrence = await tasks.materializeNextInTransaction(tx, owner, { routine_id: routine.routine_id, expected_revisions: routine.refs, as_of: date });
        const activity = await activities.createInTransaction(tx, owner, activityInput);
        const beforeLink = await tasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        const linked = await tasks.setTaskActivitiesInTransaction(tx, owner, {
          task_id: occurrence.task_id,
          expected_revisions: [...beforeLink.refs, ...activity.refs],
          activities: activity.refs,
        });
        const latest = await tasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        const completed = await tasks.completeTaskInTransaction(tx, owner, {
          task_id: occurrence.task_id,
          expected_revisions: latest.refs,
          completed_on: date,
        });
        const taskView = await tasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        const routineView = await tasks.getRoutineInTransaction(tx, owner, routine.routine_id, date);
        expect(linked.refs).toEqual(latest.refs);
        expect(taskView.task).toMatchObject({ state: "completed", completed_on: date });
        expect(taskView.activities).toMatchObject([{ id: activity.activity_id }]);
        expect(routineView.last_completion?.id).toBe(occurrence.task_id);
        expect(taskView.refs).toEqual([{ type: "task", id: occurrence.task_id, revision: 3 }, { type: "routine", id: routine.routine_id, revision: 4 }]);
        expect(routineView.refs).toEqual([{ type: "routine", id: routine.routine_id, revision: 4 }]);
        return { routine, occurrence, activity, completed, taskView, routineView };
      });

      const first = await compose(command);
      expect(await compose(command)).toEqual(first);
      expect(await count(store, owner, "operations")).toBe(1);
      expect(await count(store, owner, "records")).toBe(3);
      expect(await count(store, owner, "activities")).toBe(1);
      expect(await count(store, owner, "tasks")).toBe(1);
      expect(await count(store, owner, "routines")).toBe(1);
      expect(await count(store, owner, "task_activity_links")).toBe(1);
      await expect(compose({ ...command, purpose: "changed" })).rejects.toMatchObject({ code: "operation_conflict", status: 409 });
      expect(await count(store, owner, "records")).toBe(3);
    });

    it("rolls every planning row, revision, link, and journal back after a late outer failure", async () => {
      const owner = key();
      await expect(runCommand(store, owner, requestLabels["task.create"], { operation_key: key() }, async tx => {
        const routine = await tasks.createRoutineInTransaction(tx, owner, routineInput);
        const occurrence = await tasks.materializeNextInTransaction(tx, owner, { routine_id: routine.routine_id, expected_revisions: routine.refs, as_of: date });
        const activity = await activities.createInTransaction(tx, owner, activityInput);
        const task = await tasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        await tasks.setTaskActivitiesInTransaction(tx, owner, { task_id: occurrence.task_id, expected_revisions: [...task.refs, ...activity.refs], activities: activity.refs });
        const latest = await tasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        await tasks.completeTaskInTransaction(tx, owner, { task_id: occurrence.task_id, expected_revisions: latest.refs, completed_on: date });
        throw new Error("late outer failure");
      })).rejects.toThrow("late outer failure");
      for (const table of ["records", "tasks", "routines", "activities", "task_activity_links", "domain_assignments", "operations"]) {
        expect(await count(store, owner, table)).toBe(0);
      }
    });

    it("restores existing Routine and Task revisions even after inserting the outer journal", async () => {
      const owner = key();
      const routine = await tasks.createRoutine(owner, { ...routineInput, operation_key: key() });
      const occurrence = await tasks.materializeNext(owner, { operation_key: key(), routine_id: routine.routine_id, expected_revisions: routine.refs, as_of: date });
      const beforeTask = await tasks.getTask(owner, occurrence.task_id);
      const beforeRoutine = await tasks.getRoutine(owner, routine.routine_id, date);
      const command = { operation_key: key() };
      let callbackReached = false;
      const failing: Lp2Store = {
        initialize: () => store.initialize(), close: async () => undefined,
        read: (o, f) => store.read(o, f), query: (o, sql, values) => store.query(o, sql, values),
        transact: (o, f) => store.transact(o, tx => f({ query: async (sql, values) => {
          const result = await tx.query(sql, values);
          if (sql.startsWith("INSERT INTO lp2.operations")) throw new Error("failure after outer journal insert");
          return result;
        } } as SqlConnection)),
      };
      await expect(runCommand(failing, owner, requestLabels["task.complete"], command, async tx => {
        await tasks.correctRoutineInTransaction(tx, owner, { ...routineInput, title: "Changed", routine_id: routine.routine_id, expected_revisions: beforeRoutine.refs });
        await tasks.createTaskInTransaction(tx, owner, { title: "Rolled back" });
        const activity = await activities.createInTransaction(tx, owner, activityInput);
        const current = await tasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        await tasks.setTaskActivitiesInTransaction(tx, owner, { task_id: occurrence.task_id, activities: activity.refs, expected_revisions: [...current.refs, ...activity.refs] });
        const linked = await tasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        const completed = await tasks.completeTaskInTransaction(tx, owner, { task_id: occurrence.task_id, expected_revisions: linked.refs, completed_on: date });
        callbackReached = true;
        return completed;
      })).rejects.toThrow("failure after outer journal insert");
      expect(callbackReached).toBe(true);
      expect(await tasks.getTask(owner, occurrence.task_id)).toEqual(beforeTask);
      expect(await tasks.getRoutine(owner, routine.routine_id, date)).toEqual(beforeRoutine);
      for (const [table, expected] of [["records", 2], ["tasks", 1], ["routines", 1], ["activities", 0], ["task_activity_links", 0], ["operations", 2]] as const) {
        expect(await count(store, owner, table)).toBe(expected);
      }
      expect((await store.query(owner, "SELECT operation_key FROM lp2.operations WHERE owner_id=$1 AND operation_key=$2", [owner, command.operation_key])).rows).toEqual([]);
    });

    it("refuses stale and foreign refs and creates no inner journals", async () => {
      const owner = key(), other = key();
      const routine = await tasks.createRoutine(owner, { ...routineInput, operation_key: key() });
      const occurrence = await tasks.materializeNext(owner, { operation_key: key(), routine_id: routine.routine_id, expected_revisions: routine.refs, as_of: date });
      const activity = await activities.createActivity(owner, { ...activityInput, operation_key: key() });
      const stale = await tasks.getTask(owner, occurrence.task_id);
      await store.transact(owner, async tx => {
        await tasks.setTaskActivitiesInTransaction(tx, owner, { task_id: occurrence.task_id, expected_revisions: [...stale.refs, ...activity.refs], activities: activity.refs });
      });
      await expect(store.transact(owner, tx => tasks.completeTaskInTransaction(tx, owner, {
        task_id: occurrence.task_id,
        expected_revisions: [...stale.refs, ...activity.refs],
        completed_on: date,
      }))).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(store.transact(other, tx => tasks.setTaskActivitiesInTransaction(tx, other, {
        task_id: occurrence.task_id,
        expected_revisions: stale.refs,
        activities: activity.refs,
      }))).rejects.toMatchObject({ code: "not_found", status: 404 });
      expect(await count(store, owner, "operations")).toBe(3);
      expect(await count(store, other, "operations")).toBe(0);
      await expect(store.read(other, tx => tasks.getTaskInTransaction(tx, other, occurrence.task_id))).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(store.read(other, tx => tasks.getRoutineInTransaction(tx, other, routine.routine_id, date))).rejects.toMatchObject({ code: "not_found", status: 404 });
      const foreignActivity = await activities.createActivity(other, { ...activityInput, operation_key: key() });
      const latest = await tasks.getTask(owner, occurrence.task_id);
      await expect(store.transact(owner, tx => tasks.setTaskActivitiesInTransaction(tx, owner, { task_id: occurrence.task_id, expected_revisions: [...latest.refs, ...foreignActivity.refs], activities: foreignActivity.refs }))).rejects.toMatchObject({ code: "not_found", status: 404 });
      for (const expected_revisions of [[], [...latest.refs, ...activity.refs], [...latest.refs, latest.refs[0]]]) {
        await expect(store.transact(owner, tx => tasks.completeTaskInTransaction(tx, owner, { task_id: occurrence.task_id, expected_revisions, completed_on: date }))).rejects.toMatchObject({ code: "revision_conflict" });
      }
      expect(await tasks.getTask(owner, occurrence.task_id)).toEqual(latest);
    });

    it("keeps pending and paused occurrence guards, and completion does not require Activity time", async () => {
      const owner = key();
      const routine = await tasks.createRoutine(owner, { ...routineInput, operation_key: key() });
      const pending = await tasks.materializeNext(owner, { operation_key: key(), routine_id: routine.routine_id, expected_revisions: routine.refs, as_of: date });
      await expect(store.transact(owner, async tx => {
        const current = await tasks.getRoutineInTransaction(tx, owner, routine.routine_id, date);
        return tasks.materializeNextInTransaction(tx, owner, { routine_id: routine.routine_id, expected_revisions: current.refs, as_of: date });
      })).rejects.toMatchObject({ code: "routine_pending" });
      const current = await tasks.getTask(owner, pending.task_id);
      const done = await store.transact(owner, tx => tasks.completeTaskInTransaction(tx, owner, { task_id: pending.task_id, expected_revisions: current.refs, completed_on: date }));
      expect((await tasks.getTask(owner, pending.task_id)).activities).toEqual([]);
      const latestRoutine = await tasks.getRoutine(owner, routine.routine_id, date);
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: routine.routine_id, expected_revisions: latestRoutine.refs, paused_on: date });
      const paused = await tasks.getRoutine(owner, routine.routine_id, date);
      await expect(store.transact(owner, tx => tasks.materializeNextInTransaction(tx, owner, {
        routine_id: routine.routine_id,
        expected_revisions: paused.refs,
        as_of: date,
      }))).rejects.toMatchObject({ code: "routine_paused" });
      expect(done.task_id).toBe(pending.task_id);
      expect(await count(store, owner, "records")).toBe(2);
      expect(await count(store, owner, "activities")).toBe(0);
      expect(await count(store, owner, "transactions")).toBe(0);
      expect(await count(store, owner, "stock_movements")).toBe(0);
    });

    it("shares creation defaults and Routine correction normalization without an inner store call", async () => {
      const owner = key();
      const forbidden = () => { throw new Error("inner store call"); };
      const helperTasks = new Lp2TaskService({ initialize: forbidden, close: forbidden, read: forbidden, query: forbidden, transact: forbidden });
      await store.transact(owner, async tx => {
        const created = await helperTasks.createTaskInTransaction(tx, owner, { title: "  Standalone  " });
        const task = await helperTasks.getTaskInTransaction(tx, owner, created.task_id);
        expect(task.task).toMatchObject({ title: "Standalone", note: "", intended_on: null, estimated_minutes: null, deadline: { kind: "none" }, domains: [], state: "todo", revision: 1 });
        const routine = await helperTasks.createRoutineInTransaction(tx, owner, { title: "Routine", rule: { ...routineInput.rule, weekdays: [3, 1, 3] } });
        expect((await helperTasks.getRoutineInTransaction(tx, owner, routine.routine_id, date)).routine).toMatchObject({ note: "", domains: [], weekdays: [1, 3] });
        const corrected = await helperTasks.correctRoutineInTransaction(tx, owner, { ...routineInput, routine_id: routine.routine_id, expected_revisions: routine.refs, rule: { kind: "after_completion", anchor_on: date, timezone: "Asia/Tokyo", interval_days: 5 } });
        const view = await helperTasks.getRoutineInTransaction(tx, owner, routine.routine_id, date);
        expect(view.routine).toMatchObject({ rule_kind: "after_completion", weekdays: [], interval_days: 5, revision: 2 });
        expect(view.refs).toEqual(corrected.refs);
        await expect(helperTasks.correctRoutineInTransaction(tx, owner, { ...routineInput, routine_id: routine.routine_id, expected_revisions: routine.refs })).rejects.toMatchObject({ code: "revision_conflict" });
        const occurrence = await helperTasks.materializeNextInTransaction(tx, owner, { routine_id: routine.routine_id, expected_revisions: view.refs, as_of: date });
        const pending = await helperTasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        await helperTasks.setTaskActivitiesInTransaction(tx, owner, { task_id: occurrence.task_id, activities: [], expected_revisions: pending.refs });
        const linked = await helperTasks.getTaskInTransaction(tx, owner, occurrence.task_id);
        await helperTasks.completeTaskInTransaction(tx, owner, { task_id: occurrence.task_id, expected_revisions: linked.refs, completed_on: date });
      });
      expect(await count(store, owner, "operations")).toBe(0);
    });

    it("strictly excludes operation keys and invalid dates at every writer boundary", async () => {
      const owner = key();
      await store.transact(owner, async tx => {
        const task = await tasks.createTaskInTransaction(tx, owner, { title: "Task" });
        const routine = await tasks.createRoutineInTransaction(tx, owner, routineInput);
        const calls = [
          () => tasks.createTaskInTransaction(tx, owner, { title: "Task", operation_key: key() }),
          () => tasks.completeTaskInTransaction(tx, owner, { task_id: task.task_id, expected_revisions: task.refs, completed_on: date, operation_key: key() }),
          () => tasks.createRoutineInTransaction(tx, owner, { ...routineInput, operation_key: key() }),
          () => tasks.correctRoutineInTransaction(tx, owner, { ...routineInput, routine_id: routine.routine_id, expected_revisions: routine.refs, operation_key: key() }),
          () => tasks.materializeNextInTransaction(tx, owner, { routine_id: routine.routine_id, expected_revisions: routine.refs, as_of: date, operation_key: key() }),
          () => tasks.setTaskActivitiesInTransaction(tx, owner, { task_id: task.task_id, activities: [], expected_revisions: task.refs, operation_key: key() }),
          () => tasks.createTaskInTransaction(tx, owner, { title: "Task", intended_on: "2026-02-30" }),
          () => tasks.createRoutineInTransaction(tx, owner, { ...routineInput, rule: { ...routineInput.rule, timezone: "Not/AZone" } }),
        ];
        for (const call of calls) await expect(call()).rejects.toMatchObject({ status: 422 });
        expect((await tasks.getTaskInTransaction(tx, owner, task.task_id)).refs).toEqual(task.refs);
        expect((await tasks.getRoutineInTransaction(tx, owner, routine.routine_id, date)).refs).toEqual(routine.refs);
      });
      expect(await count(store, owner, "records")).toBe(2);
      expect(await count(store, owner, "operations")).toBe(0);
    });
  });
}

suite("LP2 embedded planning transaction writers", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("LP2 PostgreSQL planning transaction writers", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));
