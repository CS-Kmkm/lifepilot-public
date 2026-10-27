import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";

const key = () => randomUUID();
const tz = "Asia/Tokyo";
// 2026-10-19, 2026-10-26, 2026-11-02 and 2026-11-09 are Mondays; 2026-11-04 is a Wednesday.
const monday = "2026-10-19", tuesday = "2026-10-20", nextMonday = "2026-10-26";
const weeklyRule = (weekdays: number[]) => ({ kind: "weekly", timezone: tz, anchor_on: "2026-10-05", weekdays });
const afterRule = (interval_days: number, anchor_on: string) => ({ kind: "after_completion", timezone: tz, anchor_on, interval_days });
/** Counts statements of one real read transaction; every query still runs against the store unchanged. */
const counting = (tx: SqlConnection, log: string[]): SqlConnection => ({ query: <T extends object>(sql: string, values?: unknown[]) => { log.push(sql); return tx.query<T>(sql, values); } });

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, tasks: Lp2TaskService;
    beforeAll(async () => { store = factory(); await store.initialize(); tasks = new Lp2TaskService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const fixture = (owner: string) => {
      const create = async (title: string, rule: unknown) => (await tasks.createRoutine(owner, { operation_key: key(), title, note: "", domains: ["household"], rule })).routine_id;
      const routineRefs = async (id: string, asOf = monday) => (await tasks.getRoutine(owner, id, asOf)).refs;
      const taskRefs = async (id: string) => (await tasks.getTask(owner, id)).refs;
      return {
        create, routineRefs,
        materialize: async (id: string, asOf = monday) => tasks.materializeNext(owner, { operation_key: key(), routine_id: id, expected_revisions: await routineRefs(id, asOf), as_of: asOf }),
        complete: async (id: string, on: string) => tasks.completeTask(owner, { operation_key: key(), task_id: id, completed_on: on, expected_revisions: await taskRefs(id) }),
        skip: async (id: string, on: string) => tasks.skipTask(owner, { operation_key: key(), task_id: id, skipped_on: on, expected_revisions: await taskRefs(id) }),
        cancel: async (id: string) => tasks.cancelTask(owner, { operation_key: key(), task_id: id, expected_revisions: await taskRefs(id) }),
        pause: async (id: string, on: string) => tasks.pauseRoutine(owner, { operation_key: key(), routine_id: id, paused_on: on, expected_revisions: await routineRefs(id) }),
      };
    };

    it("projects every Routine state with the explicit canonical candidate, identically for singleton, batch and materialization", async () => {
      const owner = key(), f = fixture(owner);
      const weeklyMonday = await f.create("毎週月曜", weeklyRule([1]));
      const weeklyWedFri = await f.create("水金", weeklyRule([3, 5]));
      const pending = await f.create("未完了あり", weeklyRule([1])), pendingTask = await f.materialize(pending);
      const interval = await f.create("三日ごと", afterRule(3, monday)), intervalTask = await f.materialize(interval);
      await f.complete(intervalTask.task_id, tuesday);
      const paused = await f.create("休止", weeklyRule([1])); await f.pause(paused, tuesday);
      const retired = await f.create("使用終了", weeklyRule([1]));
      await tasks.retireRoutine(owner, { operation_key: key(), routine_id: retired, expected_revisions: await f.routineRefs(retired) });
      const resumed = await f.create("再開", weeklyRule([1])); await f.pause(resumed, tuesday);
      await tasks.resumeRoutine(owner, { operation_key: key(), routine_id: resumed, resume_from: "2026-11-04", expected_revisions: await f.routineRefs(resumed) });
      // The maximum occurrence counts cancelled and skipped Tasks: neither frees its date again.
      const skipped = await f.create("見送り", weeklyRule([1])), cancelledOccurrence = await f.materialize(skipped);
      await f.cancel(cancelledOccurrence.task_id);
      const skippedOccurrence = await f.materialize(skipped);
      expect(skippedOccurrence.occurrence_on).toBe(nextMonday);
      await f.skip(skippedOccurrence.task_id, nextMonday);
      // A cancelled completion no longer sets the interval, while its occurrence still advances the floor.
      const cancelledDone = await f.create("取消した完了", afterRule(2, monday)), doneTask = await f.materialize(cancelledDone);
      await f.complete(doneTask.task_id, "2026-10-25"); await f.cancel(doneTask.task_id);

      const expected = new Map<string, { next: string | null; pending: string | null; last: string | null; state: string; status: string }>([
        [weeklyMonday, { next: monday, pending: null, last: null, state: "running", status: "active" }],
        [weeklyWedFri, { next: "2026-10-21", pending: null, last: null, state: "running", status: "active" }],
        [pending, { next: null, pending: pendingTask.task_id, last: null, state: "running", status: "active" }],
        [interval, { next: "2026-10-23", pending: null, last: intervalTask.task_id, state: "running", status: "active" }],
        [paused, { next: null, pending: null, last: null, state: "paused", status: "active" }],
        [retired, { next: null, pending: null, last: null, state: "running", status: "cancelled" }],
        [resumed, { next: "2026-11-09", pending: null, last: null, state: "running", status: "active" }],
        [skipped, { next: "2026-11-02", pending: null, last: null, state: "running", status: "active" }],
        [cancelledDone, { next: "2026-10-20", pending: null, last: null, state: "running", status: "active" }],
      ]);
      const requested = [...expected.keys()].reverse();
      for (const asOf of [monday, nextMonday]) {
        await store.read(owner, async tx => {
          const batch = await tasks.getRoutineProjectionsInTransaction(tx, owner, requested, asOf);
          expect([...batch.keys()]).toEqual(requested);
          for (const id of requested) {
            const single = await tasks.getRoutineInTransaction(tx, owner, id, asOf);
            expect(batch.get(id)).toStrictEqual(single);
            expect(single).toMatchObject({ as_of: asOf, refs: [{ type: "routine", id, revision: single.routine.revision }] });
          }
        });
      }
      const atMonday = await store.read(owner, tx => tasks.getRoutineProjectionsInTransaction(tx, owner, requested, monday));
      for (const [id, want] of expected) {
        const view = atMonday.get(id)!;
        expect(view.next_candidate, view.routine.title).toBe(want.next);
        expect(view.pending_task?.id ?? null, view.routine.title).toBe(want.pending);
        expect(view.last_completion?.id ?? null, view.routine.title).toBe(want.last);
        expect(view.routine, view.routine.title).toMatchObject({ id, state: want.state, status: want.status });
        // The public read returns the same shape, including explicit nulls.
        expect(await tasks.getRoutine(owner, id, monday)).toStrictEqual(view);
      }
      expect(atMonday.get(resumed)!.routine).toMatchObject({ resume_from: "2026-11-04", paused_on: null });
      expect(atMonday.get(weeklyWedFri)!.routine.weekdays).toEqual([3, 5]);
      // Materialization uses the same candidate arithmetic as every projection.
      for (const [id, want] of expected) {
        if (want.next === null) continue;
        expect((await f.materialize(id, monday)).occurrence_on).toBe(want.next);
        const after = await tasks.getRoutine(owner, id, monday);
        expect(after).toMatchObject({ next_candidate: null, pending_task: { occurrence_on: want.next, state: "todo" } });
      }
      for (const id of [pending, paused, retired]) await expect(f.materialize(id)).rejects.toMatchObject({ status: 409 });
    }, 60000);

    it("validates ids and as_of strictly, refuses missing or foreign Routines as a whole and reads in constant statements", async () => {
      const owner = key(), other = key(), f = fixture(owner), g = fixture(other);
      const ids: string[] = [];
      for (let n = 0; n < 6; n++) ids.push(await f.create(`繰返し${n}`, n % 2 ? afterRule(n + 1, monday) : weeklyRule([n])));
      await f.materialize(ids[0]);
      const foreign = await g.create("他人の繰返し", weeklyRule([1]));
      const task = (await tasks.createTask(owner, { operation_key: key(), title: "単発" })).task_id;
      const project = (rawIds: unknown, asOf: string = monday, log: string[] = []) => store.read(owner, tx => tasks.getRoutineProjectionsInTransaction(counting(tx, log), owner, rawIds, asOf));
      for (const rawIds of [[...ids, foreign], [key()], [task], [foreign]]) await expect(project(rawIds)).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(store.read(owner, tx => tasks.getRoutineInTransaction(tx, owner, foreign, monday))).rejects.toMatchObject({ code: "not_found", status: 404 });
      for (const rawIds of ["not-an-array", ids[0], ["not-a-uuid"], [ids[0], ids[0]], Array.from({ length: 101 }, key), [null]]) await expect(project(rawIds)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      for (const asOf of ["20261019", "2026-02-30", ""]) await expect(project(ids, asOf)).rejects.toMatchObject({ code: "invalid_date", status: 422 });
      await expect(project(ids, "2026-10-19T00:00")).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      const none: string[] = [];
      expect((await project([], monday, none)).size).toBe(0);
      expect(none).toEqual([]);
      const one: string[] = [], six: string[] = [];
      const single = await project([ids[0]], monday, one), all = await project(ids, monday, six);
      const uppercase = ids[0].toUpperCase();
      expect(await project([uppercase])).toStrictEqual(single);
      expect(await tasks.getRoutine(owner, uppercase, monday)).toStrictEqual(await tasks.getRoutine(owner, ids[0], monday));
      await expect(project([ids[0], uppercase])).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      expect(one.length).toBe(six.length);
      // Constant in the number of Routines: two more since 2026-10-27, for the schedule templates and the next occurrences.
      expect(six.length).toBeLessThanOrEqual(6);
      expect(all.get(ids[0])).toStrictEqual(single.get(ids[0]));
      expect(all.get(ids[0])!.pending_task).not.toBeNull();
      expect(await g.routineRefs(foreign)).toEqual([{ type: "routine", id: foreign, revision: 1 }]);
    }, 60000);
  });
}

suite("Routine projections embedded typed store", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("Routine projections real PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));
