import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ContextService, uniquePlanningRefs } from "../../src/lp2/contexts";
import { Lp2TaskService } from "../../src/lp2/tasks";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { planningRecoveryRows, planningRecoveryTables, validatePlanningRecovery } from "../../src/lp2/planning-schema";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";
import { Pool } from "pg";

const key = () => randomUUID();
const date = "2026-10-16";
const taskInput = (title = "単発タスク") => ({ operation_key: key(), title });
const replacement = { note: "", domains: [], intended_on: null, estimated_minutes: null };
const routineInput = (kind: "weekly" | "after_completion" = "weekly") => ({ operation_key: key(), title: "掃除", note: "浴室", domains: ["household"], rule: kind === "weekly" ? { kind, anchor_on: "2026-10-01", timezone: "Asia/Tokyo", weekdays: [1, 3, 5] } : { kind, anchor_on: "2026-10-01", timezone: "Asia/Tokyo", interval_days: 7 } });
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, contexts: Lp2ContextService, tasks: Lp2TaskService;
    beforeAll(async () => { store = factory(); await store.initialize(); contexts = new Lp2ContextService(store); tasks = new Lp2TaskService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const refs = async (owner: string, id: string) => (await tasks.getTask(owner, id)).refs;
    const routineRefs = async (owner: string, id: string) => (await tasks.getRoutine(owner, id, date)).refs;
    const counts = (owner: string) => store.read(owner, async tx => { const result: number[] = []; for (const table of ["records", "tasks", "routines", "contexts", "operations", "activities", "transactions"]) result.push(Number((await tx.query<{ count: string }>(`SELECT count(*) FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].count)); return result; });

    it("creates Task without time/project/Goal, preserves explicit deadline meanings and immutable replay", async () => {
      const owner = key(), input = { ...taskInput(), deadline: { kind: "unknown" } }, created = await tasks.createTask(owner, input);
      expect(await tasks.createTask(owner, input)).toEqual(created);
      await expect(tasks.createTask(owner, { ...input, title: "別の内容" })).rejects.toMatchObject({ code: "operation_conflict" });
      const view = await tasks.getTask(owner, created.task_id);
      expect(view.task).toMatchObject({ title: "単発タスク", state: "todo", intended_on: null, estimated_minutes: null, deadline: { kind: "unknown" }, routine_id: null });
      expect(view.activities).toEqual([]); expect(view.contexts).toEqual([]);
      const corrected = await tasks.correctTask(owner, { ...taskInput("訂正"), ...replacement, task_id: created.task_id, expected_revisions: view.refs, deadline: { kind: "instant", due_at: "2026-10-16T18:00:00+09:00", timezone: "Asia/Tokyo" } });
      expect((await tasks.getTask(owner, created.task_id)).task.deadline).toEqual({ kind: "instant", due_at: "2026-10-16T18:00:00+09:00", timezone: "Asia/Tokyo" });
      await expect(tasks.completeTask(owner, { operation_key: key(), task_id: created.task_id, expected_revisions: view.refs, completed_on: date })).rejects.toMatchObject({ code: "revision_conflict" });
      await tasks.completeTask(owner, { operation_key: key(), task_id: created.task_id, expected_revisions: corrected.refs, completed_on: date });
      expect((await tasks.getTask(owner, created.task_id)).task).toMatchObject({ state: "completed", completed_on: date });
      const current = await tasks.getTask(owner, created.task_id);
      await tasks.correctTask(owner, { ...taskInput("訂正"), ...replacement, task_id: created.task_id, expected_revisions: current.refs, deadline: current.task.deadline, completed_on: "2026-10-15" });
      expect((await tasks.getTask(owner, created.task_id)).task).toMatchObject({ state: "completed", completed_on: "2026-10-15", deadline: current.task.deadline });
      expect((await counts(owner)).slice(-2)).toEqual([0, 0]);
    });

    it("rejects malformed dates, owner injection, unknown properties and excess expected refs without partial writes", async () => {
      const owner = key(), before = await counts(owner);
      for (const bad of [{ ...taskInput(), owner_id: "other" }, { ...taskInput(), intended_on: "2026-02-30" }, { ...taskInput(), estimated_minutes: 0 }, { ...taskInput(), deadline: { kind: "date", due_on: "wrong" } }, { ...taskInput(), title: " " }]) await expect(tasks.createTask(owner, bad)).rejects.toMatchObject({ status: 422 });
      expect(await counts(owner)).toEqual(before);
      const created = await tasks.createTask(owner, taskInput());
      await expect(tasks.cancelTask(owner, { operation_key: key(), task_id: created.task_id, expected_revisions: [...created.refs, ...created.refs] })).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(tasks.getTask(key(), created.task_id)).rejects.toMatchObject({ code: "not_found" });
    });

    it("keeps dependency DAG, explicit waivers and independent completion", async () => {
      const owner = key(), a = await tasks.createTask(owner, taskInput("準備")), b = await tasks.createTask(owner, taskInput("提出"));
      await tasks.setTaskDependencies(owner, { operation_key: key(), task_id: b.task_id, expected_revisions: uniquePlanningRefs([...a.refs, ...b.refs]), dependencies: [{ task: a.refs[0] }] });
      await expect(tasks.completeTask(owner, { operation_key: key(), task_id: b.task_id, completed_on: date, expected_revisions: await refs(owner, b.task_id) })).rejects.toMatchObject({ code: "prerequisite_unmet" });
      await expect(tasks.setTaskDependencies(owner, { operation_key: key(), task_id: a.task_id, expected_revisions: uniquePlanningRefs([...(await refs(owner, a.task_id)), ...(await refs(owner, b.task_id))]), dependencies: [{ task: (await refs(owner, b.task_id))[0] }] })).rejects.toMatchObject({ code: "dependency_cycle" });
      expect((await tasks.getTask(owner, a.task_id)).dependencies).toEqual([]);
      await tasks.setTaskDependencies(owner, { operation_key: key(), task_id: b.task_id, expected_revisions: await refs(owner, b.task_id), dependencies: [{ task: a.refs[0], waived: true, waiver_note: "今回は準備不要" }] });
      await tasks.completeTask(owner, { operation_key: key(), task_id: b.task_id, completed_on: date, expected_revisions: await refs(owner, b.task_id) });
      expect((await tasks.getTask(owner, a.task_id)).task.state).toBe("todo");
      expect((await tasks.getTask(owner, b.task_id)).dependencies[0]).toMatchObject({ waived: true, waiver_note: "今回は準備不要" });
    });

    it("links typed Context and Activity without recoloring or duplicating time and preserves retired history", async () => {
      const owner = key(), context = await contexts.createContext(owner, { operation_key: key(), name: "資格試験", context_kind: "exam", note: "試験メモ", domains: ["learning"] });
      const task = await tasks.createTask(owner, taskInput()), activity = await new Lp2ActivityService(store).createActivity(owner, { operation_key: key(), title: "作業", time: { kind: "duration", local_date: date, duration_minutes: 45 }, domains: ["work"] });
      await contexts.setContextRecords(owner, { operation_key: key(), context_id: context.context_id, records: [...task.refs, ...activity.refs], expected_revisions: [...context.refs, ...task.refs, ...activity.refs] });
      const cv = await contexts.getContext(owner, context.context_id); expect(cv.records).toHaveLength(2);
      await tasks.setTaskActivities(owner, { operation_key: key(), task_id: task.task_id, activities: activity.refs, expected_revisions: [...task.refs, ...activity.refs] });
      expect((await tasks.getTask(owner, task.task_id)).task.domains).toEqual([]);
      expect((await tasks.getTask(owner, task.task_id)).activities).toMatchObject([{ id: activity.activity_id, type: "activity" }]);
      await contexts.retireContext(owner, { operation_key: key(), context_id: context.context_id, expected_revisions: cv.refs });
      expect((await contexts.getContext(owner, context.context_id)).records).toHaveLength(2);
      expect((await contexts.listContexts(owner, { status: "cancelled" })).total_count).toBe(1);
      await expect(contexts.setContextRecords(owner, { operation_key: key(), context_id: context.context_id, expected_revisions: (await contexts.getContext(owner, context.context_id)).refs, records: [] })).rejects.toMatchObject({ code: "planning_conflict" });
      expect((await counts(owner))[5]).toBe(1);
    });

    it("rejects same-id wrong type and cross-owner relation replacement atomically", async () => {
      const owner = key(), c = await contexts.createContext(owner, { operation_key: key(), name: "仕事", context_kind: "project" }), task = await tasks.createTask(key(), taskInput());
      const before = await counts(owner);
      await expect(contexts.setContextRecords(owner, { operation_key: key(), context_id: c.context_id, records: task.refs, expected_revisions: [...c.refs, ...task.refs] })).rejects.toMatchObject({ code: "not_found" });
      expect(await counts(owner)).toEqual(before);
      await expect(store.transact(owner, async tx => { await tx.query("INSERT INTO lp2.context_record_links(owner_id,context_id,record_id,record_type) VALUES($1,$2,$2,'task')", [owner, c.context_id]); })).rejects.toMatchObject({ code: "23503" });
      expect((await contexts.getContext(owner, c.context_id)).records).toEqual([]);
    });

    it("materializes one weekly occurrence, postpones identity, skips without completion and never generates backlog", async () => {
      const owner = key(), routine = await tasks.createRoutine(owner, routineInput());
      expect((await tasks.getRoutine(owner, routine.routine_id, "2026-10-16")).next_candidate).toBe("2026-10-16");
      const input = { operation_key: key(), routine_id: routine.routine_id, as_of: "2026-10-16", expected_revisions: routine.refs }, made = await tasks.materializeNext(owner, input);
      expect(await tasks.materializeNext(owner, input)).toEqual(made);
      await expect(tasks.materializeNext(owner, { ...input, operation_key: key(), expected_revisions: await routineRefs(owner, routine.routine_id) })).rejects.toMatchObject({ code: "routine_pending" });
      await tasks.postponeTask(owner, { operation_key: key(), task_id: made.task_id, intended_on: "2026-10-18", expected_revisions: await refs(owner, made.task_id) });
      expect((await tasks.getTask(owner, made.task_id)).task).toMatchObject({ intended_on: "2026-10-18", occurrence_on: "2026-10-16" });
      await tasks.skipTask(owner, { operation_key: key(), task_id: made.task_id, skipped_on: "2026-10-18", expected_revisions: await refs(owner, made.task_id) });
      const next = await tasks.getRoutine(owner, routine.routine_id, "2026-11-16"); expect(next.last_completion).toBeNull(); expect(next.next_candidate).toBe("2026-11-16");
      expect((await tasks.listTasks(owner, {})).total_count).toBe(1);
      const second = await tasks.materializeNext(owner, { operation_key: key(), routine_id: routine.routine_id, as_of: "2026-11-16", expected_revisions: next.refs });
      expect((await tasks.getTask(owner, second.task_id)).task.domains).toEqual(["household"]);
      await tasks.cancelTask(owner, { operation_key: key(), task_id: second.task_id, expected_revisions: await refs(owner, second.task_id) });
      expect((await tasks.getRoutine(owner, routine.routine_id, "2026-11-17")).pending_task).toBeNull();
      expect((await tasks.listTasks(owner, { status: "all" })).total_count).toBe(2);
    });

    it("after-completion recurrence uses explicit completion date, pauses/resumes without fake tasks and snapshots domains", async () => {
      const owner = key(), created = await tasks.createRoutine(owner, routineInput("after_completion"));
      const one = await tasks.materializeNext(owner, { operation_key: key(), routine_id: created.routine_id, as_of: date, expected_revisions: created.refs });
      await tasks.completeTask(owner, { operation_key: key(), task_id: one.task_id, completed_on: date, expected_revisions: await refs(owner, one.task_id) });
      expect((await tasks.getRoutine(owner, created.routine_id, date)).next_candidate).toBe("2026-10-23");
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: created.routine_id, paused_on: "2026-10-17", expected_revisions: await routineRefs(owner, created.routine_id) });
      expect((await tasks.getRoutine(owner, created.routine_id, "2026-12-01")).next_candidate).toBeNull();
      await tasks.correctRoutine(owner, { ...routineInput("after_completion"), domains: ["wardrobe"], routine_id: created.routine_id, expected_revisions: await routineRefs(owner, created.routine_id) });
      await tasks.resumeRoutine(owner, { operation_key: key(), routine_id: created.routine_id, resume_from: "2026-12-01", expected_revisions: await routineRefs(owner, created.routine_id) });
      expect((await tasks.getRoutine(owner, created.routine_id, "2026-12-01")).next_candidate).toBe("2026-12-01");
      expect((await tasks.getTask(owner, one.task_id)).task.domains).toEqual(["household"]);
      expect((await tasks.listTasks(owner, {})).total_count).toBe(1);
      const two = await tasks.materializeNext(owner, { operation_key: key(), routine_id: created.routine_id, as_of: "2026-12-01", expected_revisions: await routineRefs(owner, created.routine_id) });
      expect((await tasks.getTask(owner, two.task_id)).task.domains).toEqual(["wardrobe"]);
      await expect(tasks.reopenTask(owner, { operation_key: key(), task_id: one.task_id, expected_revisions: await refs(owner, one.task_id) })).rejects.toMatchObject({ code: "routine_pending" });
    });

    it("returns total before keyset continuation and keeps undated/cancelled filters explicit", async () => {
      const owner = key(); for (let n = 0; n < 4; n++) await tasks.createTask(owner, { ...taskInput(`Task${n}`), ...(n === 3 ? { intended_on: date } : {}) });
      const first = await tasks.listTasks(owner, { limit: 2 }); expect(first).toMatchObject({ total_count: 4, has_more: true });
      const second = await tasks.listTasks(owner, { limit: 2, cursor: first.next_cursor }); expect(second).toMatchObject({ total_count: 4, has_more: false });
      expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(4);
      expect((await tasks.listTasks(owner, { undated: true })).total_count).toBe(3);
      const cancelId = first.items[0].id; await tasks.cancelTask(owner, { operation_key: key(), task_id: cancelId, expected_revisions: await refs(owner, cancelId) });
      expect((await tasks.listTasks(owner, { status: "cancelled" })).total_count).toBe(1);
      expect((await tasks.listTasks(owner, { from: date, to: date, status: "all" })).total_count).toBe(1);
    });

    it("binds opaque cursors to owner, family and normalized filters; rejects unsupported states", async () => {
      const owner = key(); for (let n = 0; n < 3; n++) await tasks.createTask(owner, { ...taskInput(`Read${n}`), domains: ["work"] });
      const first = await tasks.listTasks(owner, { limit: 1, status: "active" });
      expect(first.next_cursor).not.toMatch(/^[0-9a-f-]{36}$/);
      expect((await tasks.listTasks(owner, { cursor: first.next_cursor, limit: 2 })).items).toHaveLength(2);
      for (const changed of [{ domain: "work" }, { status: "all" }, { state: "todo" }, { undated: true }]) await expect(tasks.listTasks(owner, { cursor: first.next_cursor, ...changed })).rejects.toMatchObject({ code: "invalid_cursor", status: 422 });
      await expect(tasks.listTasks(key(), { cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor", status: 422 });
      await expect(tasks.listRoutines(owner, { cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor", status: 422 });
      for (const state of ["invented", "running", "paused"]) await expect(tasks.listTasks(owner, { state })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      for (const state of ["invented", "todo", "completed"]) await expect(tasks.listRoutines(owner, { state })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      for (let n = 0; n < 2; n++) await contexts.createContext(owner, { operation_key: key(), name: `Project${n}`, context_kind: "project" });
      const cp = await contexts.listContexts(owner, { limit: 1 });
      expect((await contexts.listContexts(owner, { cursor: cp.next_cursor, limit: 50 })).items).toHaveLength(1);
      await expect(contexts.listContexts(owner, { cursor: cp.next_cursor, kind: "project" })).rejects.toMatchObject({ code: "invalid_cursor", status: 422 });
      const linked = await contexts.getContext(owner, cp.items[0].id);
      const allTasks = await tasks.listTasks(owner, {});
      const targetRefs = allTasks.items.map(item => ({ type: item.type, id: item.id, revision: item.revision }));
      await contexts.setContextRecords(owner, { operation_key: key(), context_id: linked.context.id, records: targetRefs, expected_revisions: [...linked.refs, ...targetRefs] });
      const linkedPage = await contexts.listContextRecords(owner, { context_id: linked.context.id, limit: 1 });
      expect((await contexts.listContextRecords(owner, { context_id: linked.context.id, cursor: linkedPage.next_cursor })).items).toHaveLength(2);
      await expect(contexts.listContextRecords(owner, { context_id: cp.items[1]?.id ?? (await contexts.listContexts(owner, {})).items[1].id, cursor: linkedPage.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor", status: 422 });
      await expect(tasks.listTasks(owner, { cursor: "not_a_cursor" })).rejects.toMatchObject({ code: "invalid_cursor", status: 422 });
    });

    it("rolls back every canonical row and operation on a failure midway through task creation", async () => {
      const owner = key(), before = await counts(owner);
      const broken: Lp2Store = { ...store, initialize: () => store.initialize(), close: async () => undefined, read: (o, f) => store.read(o, f), query: (o, q, v) => store.query(o, q, v), transact: (o, f) => store.transact(o, tx => f({ query: async (sql, values) => { if (sql.startsWith("INSERT INTO lp2.task_deadlines")) throw new Error("injected"); return tx.query(sql, values); } } as SqlConnection)) };
      await expect(new Lp2TaskService(broken).createTask(owner, { ...taskInput(), deadline: { kind: "date", due_on: date } })).rejects.toThrow("injected");
      expect(await counts(owner)).toEqual(before);
    });

    it("exports typed planning rows and rejects restored cycles, wrong types and malformed states", async () => {
      const owner = key(), a = await tasks.createTask(owner, taskInput("A")), b = await tasks.createTask(owner, taskInput("B"));
      await tasks.setTaskDependencies(owner, { operation_key: key(), task_id: b.task_id, dependencies: [{ task: a.refs[0] }], expected_revisions: [...a.refs, ...b.refs] });
      const bundle: Record<string, unknown[]> = {};
      for (const table of ["records", ...planningRecoveryTables]) bundle[table] = (await store.query<{ row: unknown }>(owner, `SELECT row_to_json(t) AS row FROM lp2.${table} t WHERE owner_id=$1`, [owner])).rows.map(row => row.row);
      expect(() => validatePlanningRecovery(bundle)).not.toThrow();
      const dep = bundle.task_dependencies[0] as { owner_id: string; task_id: string; prerequisite_id: string; waived: boolean; waiver_note: string | null };
      expect(() => validatePlanningRecovery({ ...bundle, task_dependencies: [...bundle.task_dependencies, { ...dep, task_id: dep.prerequisite_id, prerequisite_id: dep.task_id }] })).toThrow(expect.objectContaining({ code: "invalid_recovery_facts", status: 422 }));
      expect(planningRecoveryRows.tasks.safeParse({ ...(bundle.tasks[0] as object), state: "completed" }).success).toBe(false);
      expect(() => validatePlanningRecovery({ ...bundle, task_activity_links: [{ owner_id: owner, task_id: a.task_id, activity_id: b.task_id }] })).toThrow(expect.objectContaining({ code: "invalid_recovery_facts", status: 422 }));
      expect(() => validatePlanningRecovery({ ...bundle, tasks: [{ ...(bundle.tasks[0] as object), intended_on: "2026-02-30" }] })).toThrow(expect.objectContaining({ code: "invalid_recovery_facts", status: 422 }));
    });

    it("round-trips planning identities, typed links, paused recurrence and immutable operation replay through current export/restore", async () => {
      const owner = key(), destination = key(), cInput = { operation_key: key(), name: "Project", context_kind: "project", note: "出力するメモ" }, context = await contexts.createContext(owner, cInput), routine = await tasks.createRoutine(owner, routineInput());
      const made = await tasks.materializeNext(owner, { operation_key: key(), routine_id: routine.routine_id, as_of: date, expected_revisions: routine.refs });
      await contexts.setContextRecords(owner, { operation_key: key(), context_id: context.context_id, records: made.refs, expected_revisions: [...context.refs, ...made.refs] });
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: routine.routine_id, paused_on: date, expected_revisions: await routineRefs(owner, routine.routine_id) });
      const bundle = await exportLp2(store, owner); await restoreLp2(store, destination, bundle, owner);
      expect((await contexts.getContext(destination, context.context_id)).context).toMatchObject({ name: "Project", note: "出力するメモ" });
      expect((await contexts.getContext(destination, context.context_id)).records.map(ref => ref.id).sort()).toEqual([routine.routine_id, made.task_id].sort());
      expect((await tasks.getRoutine(destination, routine.routine_id, "2026-12-01"))).toMatchObject({ routine: { state: "paused" }, pending_task: { id: made.task_id }, next_candidate: null });
      expect(await contexts.createContext(destination, cInput)).toEqual(context);
      const invalidBundle = structuredClone(bundle), empty = key();
      invalidBundle.tables.context_record_links[0].record_id = key();
      await expect(restoreLp2(store, empty, invalidBundle, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts", status: 422 });
      expect(await counts(empty)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    });

    it("requires complete replacement fields instead of silently erasing note/date/estimate/domains/unknown deadline", async () => {
      const owner = key(), original = { ...taskInput("Keep facts"), note: "説明", intended_on: date, estimated_minutes: 30, domains: ["work"], deadline: { kind: "unknown" } }, created = await tasks.createTask(owner, original);
      const complete: Record<string, unknown> = { ...original, operation_key: key(), task_id: created.task_id, expected_revisions: created.refs };
      for (const field of ["note", "intended_on", "estimated_minutes", "domains", "deadline"]) { const incomplete = { ...complete }; delete incomplete[field]; await expect(tasks.correctTask(owner, incomplete)).rejects.toMatchObject({ code: "invalid_input", status: 422 }); }
      expect((await tasks.getTask(owner, created.task_id)).task).toMatchObject({ note: "説明", intended_on: date, estimated_minutes: 30, domains: ["work"], deadline: { kind: "unknown" }, revision: 1 });
      const c = await contexts.createContext(owner, { operation_key: key(), name: "Project", context_kind: "project", note: "keep", domains: ["work"] });
      for (const field of ["note", "domains"]) { const incomplete: Record<string, unknown> = { operation_key: key(), context_id: c.context_id, name: "Changed", context_kind: "project", note: "keep", domains: ["work"], expected_revisions: c.refs }; delete incomplete[field]; await expect(contexts.correctContext(owner, incomplete)).rejects.toMatchObject({ status: 422 }); }
      await contexts.correctContext(owner, { operation_key: key(), context_id: c.context_id, name: "Changed", context_kind: "project", note: "keep", domains: ["work"], expected_revisions: c.refs });
      expect((await contexts.getContext(owner, c.context_id)).context).toMatchObject({ name: "Changed", note: "keep", domains: ["work"] });
      const r = await tasks.createRoutine(owner, routineInput());
      for (const field of ["note", "domains"]) { const incomplete: Record<string, unknown> = { ...routineInput(), routine_id: r.routine_id, expected_revisions: r.refs }; delete incomplete[field]; await expect(tasks.correctRoutine(owner, incomplete)).rejects.toMatchObject({ status: 422 }); }
    });

    it("reopens explicitly, relates a canonical Schedule and retires a rule while preserving occurrence history", async () => {
      const owner = key(), created = await tasks.createTask(owner, taskInput("Reopen"));
      await tasks.completeTask(owner, { operation_key: key(), task_id: created.task_id, completed_on: date, expected_revisions: created.refs });
      await tasks.reopenTask(owner, { operation_key: key(), task_id: created.task_id, expected_revisions: await refs(owner, created.task_id) });
      expect((await tasks.getTask(owner, created.task_id)).task).toMatchObject({ state: "todo", completed_on: null, skipped_on: null });
      const schedule = await new Lp2ScheduleService(store).createSchedule(owner, { operation_key: key(), title: "予約", time: { kind: "date", local_date: date }, domains: [] });
      await tasks.setTaskSchedules(owner, { operation_key: key(), task_id: created.task_id, schedules: schedule.refs, expected_revisions: [...(await refs(owner, created.task_id)), ...schedule.refs] });
      expect((await tasks.getTask(owner, created.task_id)).schedules).toMatchObject([{ id: schedule.schedule_id, status: "active" }]);
      const rule = await tasks.createRoutine(owner, routineInput());
      await tasks.correctRoutine(owner, { ...routineInput("after_completion"), routine_id: rule.routine_id, expected_revisions: rule.refs });
      expect((await tasks.getRoutine(owner, rule.routine_id, date)).routine).toMatchObject({ rule_kind: "after_completion", weekdays: [], interval_days: 7 });
      await tasks.correctRoutine(owner, { ...routineInput(), rule: { kind: "weekly", timezone: "Asia/Tokyo", anchor_on: "2026-10-01", weekdays: [1] }, routine_id: rule.routine_id, expected_revisions: await routineRefs(owner, rule.routine_id) });
      expect((await tasks.getRoutine(owner, rule.routine_id, date)).next_candidate).toBe("2026-10-19");
      const made = await tasks.materializeNext(owner, { operation_key: key(), routine_id: rule.routine_id, as_of: date, expected_revisions: await routineRefs(owner, rule.routine_id) });
      await tasks.retireRoutine(owner, { operation_key: key(), routine_id: rule.routine_id, expected_revisions: await routineRefs(owner, rule.routine_id) });
      expect(await tasks.getRoutine(owner, rule.routine_id, "2026-12-01")).toMatchObject({ routine: { status: "cancelled" }, pending_task: { id: made.task_id }, next_candidate: null });
      expect((await tasks.listRoutines(owner, { status: "cancelled", domain: "household" })).items).toMatchObject([{ id: rule.routine_id }]);
      await expect(tasks.materializeNext(owner, { operation_key: key(), routine_id: rule.routine_id, as_of: date, expected_revisions: await routineRefs(owner, rule.routine_id) })).rejects.toMatchObject({ code: "planning_conflict" });
    });

    it("rejects duplicate child recovery keys as facts errors before database insertion", async () => {
      const owner = key(), rule = await tasks.createRoutine(owner, routineInput()), bundle = await exportLp2(store, owner);
      const duplicated = structuredClone(bundle);
      duplicated.tables.routine_weekdays.push({ ...duplicated.tables.routine_weekdays[0] });
      await expect(restoreLp2(store, key(), duplicated, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts", status: 422 });
      expect((await tasks.getRoutine(owner, rule.routine_id, date)).routine.weekdays).toEqual([1, 3, 5]);
    });

    it("lets an unresumed routine anchor move earlier while preserving an explicitly resumed floor and null recovery", async () => {
      const owner = key(), input = { ...routineInput(), rule: { kind: "weekly", timezone: "Asia/Tokyo", anchor_on: "2026-11-01", weekdays: [5] } };
      const fresh = await tasks.createRoutine(owner, input);
      expect((await tasks.getRoutine(owner, fresh.routine_id, date))).toMatchObject({ routine: { anchor_on: "2026-11-01", resume_from: "2026-11-01" }, next_candidate: "2026-11-06" });
      await tasks.correctRoutine(owner, { ...input, operation_key: key(), rule: { ...input.rule, anchor_on: "2026-10-10" }, routine_id: fresh.routine_id, expected_revisions: fresh.refs });
      expect((await tasks.getRoutine(owner, fresh.routine_id, date))).toMatchObject({ routine: { anchor_on: "2026-10-10", resume_from: "2026-10-10" }, next_candidate: date });
      const resumed = await tasks.createRoutine(owner, { ...input, operation_key: key() });
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: resumed.routine_id, paused_on: date, expected_revisions: resumed.refs });
      await tasks.resumeRoutine(owner, { operation_key: key(), routine_id: resumed.routine_id, resume_from: "2026-11-01", expected_revisions: await routineRefs(owner, resumed.routine_id) });
      await tasks.correctRoutine(owner, { ...input, operation_key: key(), rule: { ...input.rule, anchor_on: "2026-10-10" }, routine_id: resumed.routine_id, expected_revisions: await routineRefs(owner, resumed.routine_id) });
      expect((await tasks.getRoutine(owner, resumed.routine_id, date))).toMatchObject({ routine: { anchor_on: "2026-10-10", resume_from: "2026-11-01" }, next_candidate: "2026-11-06" });
      const bundle = await exportLp2(store, owner);
      expect(bundle.tables.routines.find(row => row.id === fresh.routine_id)?.resume_from).toBeNull();
      expect(bundle.tables.routines.find(row => row.id === resumed.routine_id)?.resume_from).toBe("2026-11-01");
      const restored = key(); await restoreLp2(store, restored, bundle, owner);
      expect((await tasks.getRoutine(restored, fresh.routine_id, date))).toMatchObject({ routine: { resume_from: "2026-10-10" }, next_candidate: date });
      expect((await tasks.getRoutine(restored, resumed.routine_id, date))).toMatchObject({ routine: { resume_from: "2026-11-01" }, next_candidate: "2026-11-06" });
    });

    if (name.includes("real PostgreSQL")) {
      it("serializes simultaneous materialization to one Task and rejects the stale competing decision", async () => {
        const owner = key(), rule = await tasks.createRoutine(owner, routineInput());
        const results = await Promise.allSettled([1, 2].map(() => tasks.materializeNext(owner, { operation_key: key(), routine_id: rule.routine_id, as_of: date, expected_revisions: rule.refs })));
        expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
        const rejected = results.find(result => result.status === "rejected") as PromiseRejectedResult;
        expect(rejected.reason).toMatchObject({ code: "revision_conflict" });
        expect((await tasks.listTasks(owner, {})).total_count).toBe(1);
        expect((await tasks.getRoutine(owner, rule.routine_id, date)).pending_task).not.toBeNull();
      });

      it("formats dates and deadline offsets independently of PostgreSQL DateStyle and TimeZone", async () => {
        const owner = key(), created = await tasks.createTask(owner, { ...taskInput(), intended_on: date, deadline: { kind: "instant", due_at: "2026-10-16T18:00:00+09:00", timezone: "Asia/Tokyo" } });
        const rule = await tasks.createRoutine(owner, routineInput());
        const unusual: Lp2Store = { initialize: () => store.initialize(), close: async () => undefined, query: (o, sql, values) => store.query(o, sql, values), transact: (o, work) => store.transact(o, work), read: (o, work) => store.read(o, async tx => { await tx.query("SET LOCAL DateStyle TO 'SQL, DMY'"); await tx.query("SET LOCAL TimeZone TO 'Pacific/Honolulu'"); return work(tx); }) };
        const service = new Lp2TaskService(unusual);
        expect((await service.getTask(owner, created.task_id)).task).toMatchObject({ intended_on: date, deadline: { kind: "instant", due_at: "2026-10-16T18:00:00+09:00", timezone: "Asia/Tokyo" } });
        expect((await service.getRoutine(owner, rule.routine_id, date))).toMatchObject({ routine: { anchor_on: "2026-10-01", resume_from: "2026-10-01" }, next_candidate: date });
      });

      it("restores 2000 Task records and a 500-edge chain into real PostgreSQL with scoped deferred checks", async () => {
        const sourceOwner = key(), destination = key(), bundle = await exportLp2(store, sourceOwner), ids = Array.from({ length: 2000 }, key), timestamp = "2026-10-16T00:00:00.000Z";
        bundle.tables.records = ids.map(id => ({ owner_id: sourceOwner, id, record_type: "task", revision: 1, status: "active", certainty: "user_confirmed", source_item_id: null, created_at: timestamp, updated_at: timestamp }));
        bundle.tables.tasks = ids.map(id => ({ owner_id: sourceOwner, id, title: "Synthetic restore Task", note: "", state: "todo", intended_on: null, estimated_minutes: null, completed_on: null, skipped_on: null, routine_id: null, occurrence_on: null }));
        bundle.tables.task_dependencies = ids.slice(0, 500).map((id, n) => ({ owner_id: sourceOwner, task_id: id, prerequisite_id: ids[n + 1], waived: false, waiver_note: null }));
        const started = Date.now(); await restoreLp2(store, destination, bundle, sourceOwner); const elapsed = Date.now() - started;
        expect((await tasks.listTasks(destination, { limit: 1 }))).toMatchObject({ total_count: 2000, has_more: true });
        expect((await tasks.getTask(destination, ids[0])).dependencies[0].id).toBe(ids[1]);
        expect((await exportLp2(store, destination)).tables.task_dependencies).toHaveLength(500);
        console.info("Planning real-PG restore measurement", { task_records: 2000, dependency_edges: 500, elapsed_ms: elapsed });
      }, 120000);
    }
  });
}
suite("planning embedded typed store", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("planning real PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));

it("validates a deep acyclic recovery graph iteratively without recursive call-stack growth", () => {
  const owner = key(), ids = Array.from({ length: 12000 }, key);
  const tables = {
    records: ids.map(id => ({ owner_id: owner, id, record_type: "task", status: "active" })),
    tasks: ids.map(id => ({ owner_id: owner, id, title: "Task", note: "", state: "todo", intended_on: null, estimated_minutes: null, completed_on: null, skipped_on: null, routine_id: null, occurrence_on: null })),
    task_dependencies: ids.slice(0, -1).map((id, n) => ({ owner_id: owner, task_id: id, prerequisite_id: ids[n + 1], waived: false, waiver_note: null })),
  };
  expect(() => validatePlanningRecovery(tables)).not.toThrow();
});
