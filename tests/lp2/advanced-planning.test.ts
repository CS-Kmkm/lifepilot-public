import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2GoalService } from "../../src/lp2/goals";
import { Lp2ProcedureService } from "../../src/lp2/procedures";
import { Lp2TaskService } from "../../src/lp2/tasks";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { registerRecord } from "../../src/lp2/kernel";
import { advancedPlanningRecoveryTables, validateAdvancedPlanningRecovery } from "../../src/lp2/advanced-planning-schema";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";

const key = () => randomUUID(), day = "2026-10-16";
const goalInput = () => ({ operation_key: key(), title: "教材を進める", goal_kind: "achievement", measure_unit: "ページ", target_quantity: 100 });
it("accepts 200 restored Task links per Goal and rejects 201 distinct typed links", () => {
  const owner_id = key(), id = key(), taskIds = Array.from({ length: 201 }, key);
  const tables = {
    records: [{ owner_id, id, record_type: "goal", status: "active" }, ...taskIds.map(id => ({ owner_id, id, record_type: "task", status: "active" }))],
    goals: [{ owner_id, id, title: "復元する目標", note: "", goal_kind: "achievement", state: "active", achieved_on: null, target_on: null, measure_unit: null, target_quantity: null }],
    goal_task_links: taskIds.slice(0, 200).map(task_id => ({ owner_id, goal_id: id, task_id })),
  };
  expect(() => validateAdvancedPlanningRecovery(tables)).not.toThrow();
  tables.goal_task_links.push({ owner_id, goal_id: id, task_id: taskIds[200] });
  expect(() => validateAdvancedPlanningRecovery(tables)).toThrow(expect.objectContaining({ code: "invalid_recovery_facts", status: 422 }));
});
function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, goals: Lp2GoalService, procedures: Lp2ProcedureService, tasks: Lp2TaskService;
    beforeAll(async () => { store = factory(); await store.initialize(); goals = new Lp2GoalService(store); procedures = new Lp2ProcedureService(store); tasks = new Lp2TaskService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const goalRefs = async (owner: string, id: string) => (await goals.getGoal(owner, id)).refs;
    const procedureRefs = async (owner: string, id: string) => (await procedures.getProcedure(owner, id)).refs;
    const counts = (owner: string) => store.read(owner, async tx => { const result: number[] = []; for (const table of ["records", "goals", "goal_progress", "procedures", "procedure_steps", "operations", "activities", "transactions"]) result.push(Number((await tx.query<{ count: string }>(`SELECT count(*) FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].count)); return result; });

    it("keeps unknown units/targets/dates explicit and absolute progress never automatically achieves a Goal", async () => {
      const owner = key(), created = await goals.createGoal(owner, { operation_key: key(), title: "意図", goal_kind: "achievement" });
      expect((await goals.getGoal(owner, created.goal_id))).toMatchObject({ goal: { state: "active", target_on: null, measure_unit: null, target_quantity: null }, comparison: { percentage: null, latest: null } });
      const input = { operation_key: key(), goal_id: created.goal_id, expected_revisions: created.refs, recorded_on: day, value: 0, unit: "回" };
      const observation = await goals.createGoalProgress(owner, input); expect(await goals.createGoalProgress(owner, input)).toEqual(observation);
      expect((await goals.getGoal(owner, created.goal_id)).progress.items[0]).toMatchObject({ value: 0, unit: "回" });
      expect((await goals.getGoal(owner, created.goal_id)).comparison.percentage).toBeNull();
      await goals.setGoalState(owner, { operation_key: key(), goal_id: created.goal_id, state: "achieved", achieved_on: null, expected_revisions: await goalRefs(owner, created.goal_id) });
      expect((await goals.getGoal(owner, created.goal_id)).goal).toMatchObject({ state: "achieved", achieved_on: null });
      expect((await counts(owner)).slice(-2)).toEqual([0, 0]);
    });

    it("compares only latest compatible absolute progress and never creates maintenance/protection percentages", async () => {
      const owner = key(), created = await goals.createGoal(owner, goalInput());
      await goals.createGoalProgress(owner, { operation_key: key(), goal_id: created.goal_id, expected_revisions: created.refs, recorded_on: "2026-10-15", value: 30, unit: "ページ" });
      await goals.createGoalProgress(owner, { operation_key: key(), goal_id: created.goal_id, expected_revisions: await goalRefs(owner, created.goal_id), recorded_on: day, value: 40, unit: "ページ" });
      expect((await goals.getGoal(owner, created.goal_id))).toMatchObject({ goal: { state: "active" }, comparison: { percentage: 40, latest: { value: 40 } } });
      for (const goal_kind of ["maintenance", "protection"]) { const g = await goals.createGoal(owner, { ...goalInput(), goal_kind }); await goals.createGoalProgress(owner, { operation_key: key(), goal_id: g.goal_id, expected_revisions: g.refs, recorded_on: day, value: 120, unit: "ページ" }); expect((await goals.getGoal(owner, g.goal_id)).comparison.percentage).toBeNull(); }
    });

    it("preserves historical progress when Goal units change and requires every replacement field", async () => {
      const owner = key(), created = await goals.createGoal(owner, goalInput()), progress = await goals.createGoalProgress(owner, { operation_key: key(), goal_id: created.goal_id, expected_revisions: created.refs, recorded_on: day, value: 20, unit: "ページ" });
      const view = await goals.getGoal(owner, created.goal_id), { type: _type, id: _id, revision: _revision, status: _status, certainty: _certainty, source_item_id: _source, ...fields } = view.goal;
      void [_type, _id, _revision, _status, _certainty, _source];
      const replacement: Record<string, unknown> = { operation_key: key(), goal_id: created.goal_id, expected_revisions: view.refs, ...fields, measure_unit: "章", target_quantity: 10 };
      for (const field of ["note", "domains", "target_on", "target_quantity", "state", "achieved_on"]) { const missing = { ...replacement }; delete missing[field]; await expect(goals.correctGoal(owner, missing)).rejects.toMatchObject({ status: 422 }); }
      await goals.correctGoal(owner, replacement);
      expect((await goals.getGoal(owner, created.goal_id))).toMatchObject({ comparison: { latest: null, percentage: null } });
      const old = await goals.getGoalProgress(owner, progress.progress_id);
      await goals.correctGoalProgress(owner, { operation_key: key(), progress_id: progress.progress_id, expected_revisions: old.refs, recorded_on: day, value: 21, unit: "ページ", note: "当時の記録を訂正" });
      expect((await goals.getGoalProgress(owner, progress.progress_id)).progress).toMatchObject({ value: 21, unit: "ページ" });
      await expect(goals.createGoalProgress(owner, { operation_key: key(), goal_id: created.goal_id, expected_revisions: await goalRefs(owner, created.goal_id), recorded_on: day, value: 22, unit: "ページ" })).rejects.toMatchObject({ code: "unit_conflict", status: 422 });
    });

    it("compares decimal quantities exactly and permits over-target percentages without changing state", async () => {
      const owner = key();
      for (const [value, target_quantity, percentage] of [[0.3, 0.1, 300], [1, 3, 33.333333], [1_000_000_000, 0.000001, 100_000_000_000_000_000]]) {
        const goal = await goals.createGoal(owner, { ...goalInput(), target_quantity });
        await goals.createGoalProgress(owner, { operation_key: key(), goal_id: goal.goal_id, expected_revisions: goal.refs, recorded_on: day, value, unit: "ページ" });
        const detail = await goals.getGoal(owner, goal.goal_id);
        expect(detail.comparison.percentage).toBe(percentage); expect(Number.isFinite(detail.comparison.percentage)).toBe(true); expect(detail.goal.state).toBe("active");
      }
    });

    it("uses exact six-decimal quantities, rejects invalid targets and preserves replay/rollback", async () => {
      const owner = key(), before = await counts(owner);
      for (const bad of [{ ...goalInput(), target_quantity: 0 }, { ...goalInput(), target_quantity: 1000000001 }, { ...goalInput(), target_quantity: 0.0000001 }, { ...goalInput(), measure_unit: null }, { ...goalInput(), owner_id: "other" }]) await expect(goals.createGoal(owner, bad)).rejects.toMatchObject({ status: 422 });
      expect(await counts(owner)).toEqual(before);
      const created = await goals.createGoal(owner, { ...goalInput(), target_quantity: 1 }), input = { operation_key: key(), goal_id: created.goal_id, expected_revisions: created.refs, recorded_on: day, value: 0.123456, unit: "ページ" };
      const progress = await goals.createGoalProgress(owner, input); expect(await goals.createGoalProgress(owner, input)).toEqual(progress);
      expect((await goals.getGoalProgress(owner, progress.progress_id)).progress.value).toBe(0.123456);
      await expect(goals.createGoalProgress(owner, { ...input, value: 0.2 })).rejects.toMatchObject({ code: "operation_conflict" });
      await expect(goals.createGoalProgress(owner, { ...input, operation_key: key(), value: 0.1234567 })).rejects.toMatchObject({ status: 422 });
    });

    it("keeps Task, milestone and Goal completion independent and protects parent/child references", async () => {
      const owner = key(), goal = await goals.createGoal(owner, goalInput()), task = await tasks.createTask(owner, { operation_key: key(), title: "Task" });
      await goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: task.refs, expected_revisions: [...goal.refs, ...task.refs] });
      const milestone = await goals.createGoalMilestone(owner, { operation_key: key(), goal_id: goal.goal_id, title: "節目", expected_revisions: await goalRefs(owner, goal.goal_id) });
      await tasks.completeTask(owner, { operation_key: key(), task_id: task.task_id, completed_on: day, expected_revisions: task.refs });
      const detail = await goals.getGoalMilestone(owner, milestone.milestone_id);
      await goals.setGoalMilestoneState(owner, { operation_key: key(), milestone_id: milestone.milestone_id, state: "reached", reached_on: null, expected_revisions: detail.refs });
      expect((await goals.getGoal(owner, goal.goal_id))).toMatchObject({ goal: { state: "active" }, milestones: { items: [{ state: "reached", reached_on: null }] }, tasks: { items: [{ state: "completed" }] } });
      await expect(goals.cancelGoalMilestone(owner, { operation_key: key(), milestone_id: milestone.milestone_id, expected_revisions: detail.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      expect((await counts(owner)).slice(-2)).toEqual([0, 0]);
    });

    it("keeps Task, step and real external Procedure states independent, including completed with pending steps", async () => {
      const owner = key(), parent = await procedures.createProcedure(owner, { operation_key: key(), title: "申請", deadline: { kind: "unknown" } }), task = await tasks.createTask(owner, { operation_key: key(), title: "準備" });
      const linked = await procedures.createProcedureStep(owner, { operation_key: key(), procedure_id: parent.procedure_id, title: "提出準備", position: 0, task: task.refs[0], expected_revisions: [...parent.refs, ...task.refs] });
      await tasks.completeTask(owner, { operation_key: key(), task_id: task.task_id, completed_on: day, expected_revisions: task.refs });
      expect((await procedures.getProcedureStep(owner, linked.step_id))).toMatchObject({ step: { state: "pending", done_on: null, task: { state: "completed" } }, procedure: { state: "preparing" } });
      await procedures.setProcedureState(owner, { operation_key: key(), procedure_id: parent.procedure_id, state: "completed", submitted_on: null, completed_on: null, expected_revisions: await procedureRefs(owner, parent.procedure_id) });
      expect((await procedures.getProcedure(owner, parent.procedure_id))).toMatchObject({ procedure: { state: "completed", submitted_on: null, completed_on: null, deadline: { kind: "unknown" } }, steps: { items: [{ state: "pending" }] } });
      const other = await tasks.createTask(owner, { operation_key: key(), title: "独立Task" }), step = await procedures.createProcedureStep(owner, { operation_key: key(), procedure_id: parent.procedure_id, title: "別の確認", position: 1, task: other.refs[0], expected_revisions: [...(await procedureRefs(owner, parent.procedure_id)), ...other.refs] });
      await procedures.setProcedureStepState(owner, { operation_key: key(), step_id: step.step_id, state: "done", done_on: null, expected_revisions: (await procedures.getProcedureStep(owner, step.step_id)).refs });
      expect((await tasks.getTask(owner, other.task_id)).task.state).toBe("todo"); expect((await counts(owner)).slice(-2)).toEqual([0, 0]);
    });

    it("requires the latest removed Task ref even for cancelled links and retains visible cancellation history", async () => {
      const owner = key(), goal = await goals.createGoal(owner, goalInput()), task = await tasks.createTask(owner, { operation_key: key(), title: "取消するTask" });
      await goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: task.refs, expected_revisions: [...goal.refs, ...task.refs] });
      await tasks.cancelTask(owner, { operation_key: key(), task_id: task.task_id, expected_revisions: task.refs });
      const detail = await goals.getGoal(owner, goal.goal_id);
      expect(detail.tasks).toMatchObject({ total_count: 1, items: [{ id: task.task_id, status: "cancelled" }] });
      expect(detail.task_link_refs).toHaveLength(2);
      await expect(goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: [], expected_revisions: detail.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: [], expected_revisions: [...detail.refs, ...task.refs] })).rejects.toMatchObject({ code: "revision_conflict" });
      expect((await goals.getGoal(owner, goal.goal_id)).tasks.total_count).toBe(1);
      await goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: [], expected_revisions: detail.task_link_refs });
      expect((await goals.getGoal(owner, goal.goal_id)).tasks.total_count).toBe(0);
    });

    it("protects every Task link beyond the preview page and accepts a complete retained set", async () => {
      const owner = key(), goal = await goals.createGoal(owner, goalInput());
      const taskRefs = await store.transact(owner, async tx => {
        const refs = [];
        for (let n = 0; n < 35; n++) { const id = await registerRecord(tx, owner, "task"); await tx.query("INSERT INTO lp2.tasks(owner_id,id,title,note,state,completed_on) VALUES($1,$2,'Linked Task','','todo',NULL)", [owner, id]); refs.push({ type: "task", id, revision: 1 }); }
        return refs;
      });
      await goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: taskRefs, expected_revisions: [...goal.refs, ...taskRefs] });
      const detail = await goals.getGoal(owner, goal.goal_id), previewRefs = detail.tasks.items.map(({ type, id, revision }) => ({ type, id, revision }));
      expect(detail.tasks).toMatchObject({ total_count: 35, has_more: true }); expect(detail.tasks.items).toHaveLength(30); expect(detail.task_link_refs).toHaveLength(36);
      await expect(goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: previewRefs, expected_revisions: [...detail.refs, ...previewRefs] })).rejects.toMatchObject({ code: "revision_conflict" });
      expect((await goals.getGoal(owner, goal.goal_id)).tasks.total_count).toBe(35);
      await goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: detail.task_link_refs.filter(ref => ref.type === "task"), expected_revisions: detail.task_link_refs });
      expect((await goals.getGoal(owner, goal.goal_id)).tasks.total_count).toBe(35);
    });

    it("round-trips deadline offsets, rejects nonexistent wall times and omitting replacement deadline", async () => {
      const owner = key(), deadline = { kind: "instant", due_at: "2026-11-01T01:30:00-05:00", timezone: "America/New_York" }, parent = await procedures.createProcedure(owner, { operation_key: key(), title: "期限", deadline });
      expect((await procedures.getProcedure(owner, parent.procedure_id)).procedure.deadline).toEqual(deadline);
      await expect(procedures.createProcedure(owner, { operation_key: key(), title: "誤時刻", deadline: { kind: "instant", due_at: "2026-03-08T02:30:00-05:00", timezone: "America/New_York" } })).rejects.toMatchObject({ status: 422 });
      await expect(procedures.correctProcedure(owner, { operation_key: key(), procedure_id: parent.procedure_id, expected_revisions: parent.refs, title: "期限", note: "", reference: null, state: "preparing", submitted_on: null, completed_on: null, domains: [] })).rejects.toMatchObject({ status: 422 });
      await procedures.correctProcedure(owner, { operation_key: key(), procedure_id: parent.procedure_id, expected_revisions: parent.refs, title: "期限を訂正", note: "", reference: null, state: "submitted", submitted_on: day, completed_on: null, domains: [], deadline });
      expect((await procedures.getProcedure(owner, parent.procedure_id)).procedure).toMatchObject({ state: "submitted", deadline });
    });

    it("rejects stale Task refs and owner/type substitutions without partial steps", async () => {
      const owner = key(), parent = await procedures.createProcedure(owner, { operation_key: key(), title: "申請" }), task = await tasks.createTask(owner, { operation_key: key(), title: "Task" });
      const step = await procedures.createProcedureStep(owner, { operation_key: key(), procedure_id: parent.procedure_id, title: "確認", position: 0, task: task.refs[0], expected_revisions: [...parent.refs, ...task.refs] }), old = await procedures.getProcedureStep(owner, step.step_id);
      await tasks.completeTask(owner, { operation_key: key(), task_id: task.task_id, completed_on: day, expected_revisions: task.refs });
      await expect(procedures.setProcedureStepState(owner, { operation_key: key(), step_id: step.step_id, state: "done", done_on: day, expected_revisions: old.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      const before = await counts(owner), foreign = await tasks.createTask(key(), { operation_key: key(), title: "Other owner" });
      await expect(procedures.createProcedureStep(owner, { operation_key: key(), procedure_id: parent.procedure_id, title: "Bad owner", position: 2, task: foreign.refs[0], expected_revisions: [...(await procedureRefs(owner, parent.procedure_id)), ...foreign.refs] })).rejects.toMatchObject({ code: "not_found" });
      expect(await counts(owner)).toEqual(before);
      await expect(store.transact(owner, tx => tx.query("INSERT INTO lp2.goal_task_links(owner_id,goal_id,task_id) VALUES($1,$2,$2)", [owner, parent.procedure_id]))).rejects.toMatchObject({ code: "23503" });
    });

    it("preserves retired histories for explicit child correction and cancellation but rejects new children", async () => {
      const owner = key(), parent = await goals.createGoal(owner, goalInput()), progress = await goals.createGoalProgress(owner, { operation_key: key(), goal_id: parent.goal_id, expected_revisions: parent.refs, recorded_on: day, value: 10, unit: "ページ" });
      await goals.retireGoal(owner, { operation_key: key(), goal_id: parent.goal_id, expected_revisions: await goalRefs(owner, parent.goal_id) });
      await expect(goals.createGoalProgress(owner, { operation_key: key(), goal_id: parent.goal_id, expected_revisions: await goalRefs(owner, parent.goal_id), recorded_on: day, value: 11, unit: "ページ" })).rejects.toMatchObject({ code: "planning_conflict" });
      await goals.correctGoalProgress(owner, { operation_key: key(), progress_id: progress.progress_id, expected_revisions: (await goals.getGoalProgress(owner, progress.progress_id)).refs, recorded_on: day, value: 12, unit: "ページ", note: "履歴を訂正" });
      await goals.cancelGoalProgress(owner, { operation_key: key(), progress_id: progress.progress_id, expected_revisions: (await goals.getGoalProgress(owner, progress.progress_id)).refs });
      expect((await goals.getGoal(owner, parent.goal_id)).goal.status).toBe("cancelled"); expect((await goals.listGoalProgress(owner, { goal_id: parent.goal_id, status: "cancelled" })).items).toMatchObject([{ value: 12 }]);
      const p = await procedures.createProcedure(owner, { operation_key: key(), title: "中止した手続き" }), step = await procedures.createProcedureStep(owner, { operation_key: key(), procedure_id: p.procedure_id, title: "履歴", position: 0, expected_revisions: p.refs });
      await procedures.cancelProcedure(owner, { operation_key: key(), procedure_id: p.procedure_id, expected_revisions: await procedureRefs(owner, p.procedure_id) });
      const historicalTask = await tasks.createTask(owner, { operation_key: key(), title: "当時の作業を特定" });
      await procedures.correctProcedureStep(owner, { operation_key: key(), step_id: step.step_id, expected_revisions: [...(await procedures.getProcedureStep(owner, step.step_id)).refs, ...historicalTask.refs], title: "訂正した履歴", note: "", position: 0, state: "pending", done_on: null, task: historicalTask.refs[0] });
      expect((await procedures.getProcedure(owner, p.procedure_id)).procedure.status).toBe("cancelled");
      expect((await procedures.getProcedureStep(owner, step.step_id)).step.task?.id).toBe(historicalTask.task_id);
    });

    it("continues large child lists with full totals and query-bound cursors, including tied step positions", async () => {
      const owner = key(), goal = await goals.createGoal(owner, goalInput()), procedure = await procedures.createProcedure(owner, { operation_key: key(), title: "多数ステップ" });
      await store.transact(owner, async tx => { for (let n = 0; n < 105; n++) { const progress = await registerRecord(tx, owner, "goal_progress"); await tx.query("INSERT INTO lp2.goal_progress(owner_id,id,goal_id,recorded_on,value,unit,note) VALUES($1,$2,$3,$4,$5,'ページ','')", [owner, progress, goal.goal_id, day, n]); const step = await registerRecord(tx, owner, "procedure_step"); await tx.query("INSERT INTO lp2.procedure_steps(owner_id,id,procedure_id,title,note,position,state,done_on,task_id) VALUES($1,$2,$3,'Step','',$4,'pending',NULL,NULL)", [owner, step, procedure.procedure_id, n % 3]); } });
      const first = await goals.listGoalProgress(owner, { goal_id: goal.goal_id, limit: 100 }), second = await goals.listGoalProgress(owner, { goal_id: goal.goal_id, limit: 100, cursor: first.next_cursor });
      expect(first).toMatchObject({ total_count: 105, has_more: true }); expect(second).toMatchObject({ total_count: 105, has_more: false }); expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(105);
      await expect(goals.listGoalProgress(owner, { goal_id: goal.goal_id, limit: 100, cursor: first.next_cursor, unit: "ページ" })).rejects.toMatchObject({ code: "invalid_cursor" });
      const s1 = await procedures.listProcedureSteps(owner, { procedure_id: procedure.procedure_id, limit: 40 }), s2 = await procedures.listProcedureSteps(owner, { procedure_id: procedure.procedure_id, limit: 100, cursor: s1.next_cursor });
      expect(s1.total_count).toBe(105); expect(s2.total_count).toBe(105); const all = [...s1.items, ...s2.items]; expect(new Set(all.map(item => item.id)).size).toBe(105); expect(all.map(item => item.position)).toEqual(all.map(item => item.position).sort());
      await expect(procedures.listProcedureSteps(owner, { procedure_id: procedure.procedure_id, cursor: s1.next_cursor, state: "pending" })).rejects.toMatchObject({ code: "invalid_cursor" });
    }, 60000);

    it("rolls back canonical parent/child revisions and operation results on an interrupted child write", async () => {
      const owner = key(), goal = await goals.createGoal(owner, goalInput()), before = await counts(owner);
      const broken: Lp2Store = { initialize: () => store.initialize(), close: async () => undefined, query: (o, sql, values) => store.query(o, sql, values), read: (o, work) => store.read(o, work), transact: (o, work) => store.transact(o, tx => work({ query: async (sql, values) => { if (sql.startsWith("INSERT INTO lp2.goal_progress")) throw new Error("injected failure"); return tx.query(sql, values); } } as SqlConnection)) };
      await expect(new Lp2GoalService(broken).createGoalProgress(owner, { operation_key: key(), goal_id: goal.goal_id, expected_revisions: goal.refs, recorded_on: day, value: 1, unit: "ページ" })).rejects.toThrow("injected failure");
      expect(await counts(owner)).toEqual(before); expect((await goals.getGoal(owner, goal.goal_id)).goal.revision).toBe(1);
    });

    it("round-trips source provenance, typed links, nullable dates and cancellation; rejects malformed child recovery", async () => {
      const owner = key(), destination = key(), original = { ...goalInput(), operation_key: key() }, goal = await goals.createGoal(owner, original), task = await tasks.createTask(owner, { operation_key: key(), title: "保存するTask" });
      await goals.setGoalTasks(owner, { operation_key: key(), goal_id: goal.goal_id, tasks: task.refs, expected_revisions: [...goal.refs, ...task.refs] });
      const progress = await goals.createGoalProgress(owner, { operation_key: key(), goal_id: goal.goal_id, expected_revisions: await goalRefs(owner, goal.goal_id), recorded_on: day, value: 0.123456, unit: "ページ" });
      const source = await store.transact(owner, async tx => { const connection = await registerRecord(tx, owner, "source_connection"); await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name) VALUES($1,$2,'Synthetic source')", [owner, connection]); const id = await registerRecord(tx, owner, "source_item"); await tx.query("INSERT INTO lp2.source_items(owner_id,id,connection_id,content_hash,raw_text,state) VALUES($1,$2,$3,'synthetic','synthetic evidence','applied')", [owner, id, connection]); await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=$2", [owner, progress.progress_id, id]); return id; });
      await goals.createGoalMilestone(owner, { operation_key: key(), goal_id: goal.goal_id, title: "達成日不明", state: "reached", reached_on: null, expected_revisions: await goalRefs(owner, goal.goal_id) });
      const p = await procedures.createProcedure(owner, { operation_key: key(), title: "保存する手続き", state: "completed", submitted_on: null, completed_on: null, deadline: { kind: "unknown" } });
      await procedures.createProcedureStep(owner, { operation_key: key(), procedure_id: p.procedure_id, title: "未確認", position: 0, task: task.refs[0], expected_revisions: [...p.refs, ...task.refs] });
      await goals.retireGoal(owner, { operation_key: key(), goal_id: goal.goal_id, expected_revisions: await goalRefs(owner, goal.goal_id) });
      const bundle = await exportLp2(store, owner); await restoreLp2(store, destination, bundle, owner);
      const mixedCase = structuredClone(bundle);
      for (const table of advancedPlanningRecoveryTables) for (const row of mixedCase.tables[table]) for (const [column, value] of Object.entries(row)) if ((column === "id" || column.endsWith("_id")) && column !== "owner_id" && typeof value === "string") (row as Record<string, unknown>)[column] = value.toUpperCase();
      const mixedDestination = key(); await restoreLp2(store, mixedDestination, mixedCase, owner);
      expect((await goals.getGoal(mixedDestination, goal.goal_id)).tasks.items[0].id).toBe(task.task_id);
      expect((await goals.getGoalProgress(destination, progress.progress_id)).progress).toMatchObject({ source_item_id: source, value: 0.123456 });
      expect((await goals.getGoal(destination, goal.goal_id))).toMatchObject({ goal: { status: "cancelled" }, milestones: { items: [{ state: "reached", reached_on: null }] }, tasks: { items: [{ id: task.task_id }] } });
      expect((await procedures.getProcedure(destination, p.procedure_id))).toMatchObject({ procedure: { state: "completed", completed_on: null, deadline: { kind: "unknown" } }, steps: { items: [{ state: "pending", task: { id: task.task_id } }] } });
      expect(await goals.createGoal(destination, original)).toEqual(goal);
      const invalid = structuredClone(bundle); invalid.tables.goal_task_links.push({ ...invalid.tables.goal_task_links[0] });
      await expect(restoreLp2(store, key(), invalid, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts", status: 422 });
      expect(() => validateAdvancedPlanningRecovery({ ...bundle.tables, procedure_steps: [{ ...bundle.tables.procedure_steps[0], task_id: goal.goal_id }] })).toThrow(expect.objectContaining({ code: "invalid_recovery_facts", status: 422 }));
      expect(() => validateAdvancedPlanningRecovery({ ...bundle.tables, goal_task_links: [...bundle.tables.goal_task_links, { ...bundle.tables.goal_task_links[0], task_id: task.task_id.toUpperCase() }] })).toThrow(expect.objectContaining({ code: "invalid_recovery_facts", status: 422 }));
    });

    if (name.includes("PostgreSQL")) {
      it("serializes competing child creation on the same parent and formats under non-ISO DateStyle", async () => {
        const owner = key(), goal = await goals.createGoal(owner, goalInput());
        const results = await Promise.allSettled([1, 2].map(value => goals.createGoalProgress(owner, { operation_key: key(), goal_id: goal.goal_id, expected_revisions: goal.refs, recorded_on: day, value, unit: "ページ" })));
        expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1); expect((results.find(result => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "revision_conflict" });
        const p = await procedures.createProcedure(owner, { operation_key: key(), title: "日付形式", submitted_on: day, deadline: { kind: "instant", due_at: "2026-10-16T18:00:00+09:00", timezone: "Asia/Tokyo" } });
        const altered: Lp2Store = { initialize: () => store.initialize(), close: async () => undefined, query: (o, sql, values) => store.query(o, sql, values), transact: (o, work) => store.transact(o, work), read: (o, work) => store.read(o, async tx => { await tx.query("SET LOCAL DateStyle TO 'SQL, DMY'"); await tx.query("SET LOCAL TimeZone TO 'Pacific/Honolulu'"); return work(tx); }) };
        expect((await new Lp2ProcedureService(altered).getProcedure(owner, p.procedure_id)).procedure).toMatchObject({ submitted_on: day, deadline: { kind: "instant", due_at: "2026-10-16T18:00:00+09:00", timezone: "Asia/Tokyo" } });
      });
    }
  });
}
suite("advanced planning embedded", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("advanced planning PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));
