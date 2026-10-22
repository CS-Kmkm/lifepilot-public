import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ContextService, planningRef, uniquePlanningRefs } from "../../src/lp2/contexts";
import { Lp2GoalService } from "../../src/lp2/goals";
import { Lp2LearningService } from "../../src/lp2/learning";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store, RecordRef, SqlConnection } from "../../src/lp2/types";
import { Lp2WorkService } from "../../src/lp2/work";
import { learningQuantity } from "../../src/contracts/lp2-work-learning";
import { adoptPicks, buildSource, emptyCreate, emptyLearningFields, emptyWorkFields, newActivityDisplayName, rebaseDraft, resetProgressForBasis, sessionDisplayTitle, type PickedMaterial, type Progress } from "../../src/features/lp2/work-learning/sessions";

const key = () => randomUUID();
const date = "2026-10-16";
const day = { from: date, to: date, tz: "Asia/Tokyo" };
const activity = () => ({ title: "設計を読む", time: { kind: "interval", start: `${date}T10:00:00+09:00`, end: `${date}T10:45:00+09:00`, timezone: "Asia/Tokyo" }, domains: [] as string[] });
const workInput = () => ({ operation_key: key(), activity: activity(), project: null as RecordRef | null, task: null as RecordRef | null, content: "設計レビュー", result_note: "論点を整理" });
const learningInput = () => ({ operation_key: key(), activity: activity(), material: null as RecordRef | null, context: null as RecordRef | null, task: null as RecordRef | null, goal: null as RecordRef | null, content: "関連章を読む", understanding_note: "境界条件を理解", progress_value: null as number | null });
const materialInput = () => ({ operation_key: key(), title: "参考書", url: "https://example.com/book", note: "参考資料", unit_kind: "page", unit_label: null as string | null, total_quantity: 100 as number | null, purchases: [] as RecordRef[] });
function failing(store: Lp2Store, pattern: RegExp): Lp2Store {
  return { initialize: () => store.initialize(), close: async () => undefined, query: (o, s, v) => store.query(o, s, v), read: (o, f) => store.read(o, f), transact: (o, f) => store.transact(o, tx => f({ query: async (sql, values) => { if (pattern.test(sql)) throw new Error("injected work-learning failure"); return tx.query(sql, values); } } as SqlConnection)) };
}

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, work: Lp2WorkService, learning: Lp2LearningService, activities: Lp2ActivityService, contexts: Lp2ContextService, tasks: Lp2TaskService;
    beforeAll(async () => { store = factory(); await store.initialize(); work = new Lp2WorkService(store); learning = new Lp2LearningService(store); activities = new Lp2ActivityService(store); contexts = new Lp2ContextService(store); tasks = new Lp2TaskService(store); }, 120000);
    afterAll(async () => { await store?.close(); });
    const count = async (owner: string, table: string) => Number((await store.query<{ n: string }>(owner, `SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);
    const counts = (owner: string) => Promise.all(["records", "activities", "work_sessions", "learning_sessions", "learning_materials", "material_purchase_links", "operations", "domain_assignments"].map(t => count(owner, t)));

    it("records 45-minute Work without Task and keeps immutable replay, exact refs and owner isolation", async () => {
      const owner = key(), input = workInput(), result = await work.record(owner, input);
      expect(await work.record(owner, input)).toEqual(result);
      await expect(work.record(owner, { ...input, content: "changed" })).rejects.toMatchObject({ code: "operation_conflict" });
      const view = await work.getWork(owner, result.work_id);
      expect(view.work).toMatchObject({ content: input.content, result_note: input.result_note, task_id: null, project_id: null, revision: 1 });
      expect(view.activity.activity).toMatchObject({ title: input.activity.title, domains: ["work"], time: { minutes: 45 } });
      expect(view.refs).toEqual([{ type: "work_session", id: result.work_id, revision: 1 }, { type: "activity", id: result.activity_id, revision: 1 }]);
      expect(Object.keys(view.work)).not.toContain("time"); expect(Object.keys(view.work)).not.toContain("title");
      await expect(work.getWork(key(), result.work_id)).rejects.toMatchObject({ code: "not_found" });
      expect(() => work.record(owner, { ...workInput(), owner_id: "foreign" })).toThrow(expect.objectContaining({ code: "invalid_input", status: 422 }));
    });

    it("attaches Work and Learning to one Activity, preserves title/time/domains and counts canonical time once", async () => {
      const owner = key(), original = await activities.createActivity(owner, { operation_key: key(), ...activity(), domains: ["exercise"] });
      const before = (await activities.getActivity(owner, original.activity_id)).activity;
      const w = await work.attach(owner, { ...workInput(), activity: original.refs[0] });
      const l = await learning.attach(owner, { ...learningInput(), activity: (await activities.getActivity(owner, original.activity_id)).refs[0] });
      const after = (await activities.getActivity(owner, original.activity_id)).activity;
      expect(after.time).toEqual(before.time); expect(after.title).toEqual(before.title); expect(after.domains).toEqual(["exercise", "learning", "work"]);
      expect(w.activity_id).toBe(l.activity_id); expect(await count(owner, "activities")).toBe(1);
      expect((await activities.timeSummary(owner, day)).totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 45, interval_domain_minutes: { exercise: 45, learning: 45, work: 45 } });
      const saved = await counts(owner);
      await expect(work.attach(owner, { ...workInput(), activity: (await activities.getActivity(owner, original.activity_id)).refs[0] })).rejects.toMatchObject({ code: "work_learning_conflict" });
      expect(await counts(owner)).toEqual(saved);
      const beforeWork = await work.getWork(owner, w.work_id), beforeLearning = await learning.getLearning(owner, l.learning_id);
      await expect(work.correct(owner, { ...workInput(), work_id: w.work_id, expected_revisions: beforeWork.refs, content: "失敗する専門訂正", activity: { action: "replace", value: { ...activity(), title: "失敗する活動訂正", domains: ["exercise"] } } })).rejects.toMatchObject({ code: "work_learning_conflict" });
      expect(await work.getWork(owner, w.work_id)).toEqual(beforeWork);
      expect(await learning.getLearning(owner, l.learning_id)).toEqual(beforeLearning);
      expect(await counts(owner)).toEqual(saved);
    });

    it("rejects raw uppercase-scheme and leading-space material URLs before writes, including recovery", async () => {
      const owner = key(), before = await counts(owner), invalidUrls = ["HTTPS://example.com/book", "HTTP://example.com/book", " https://example.com/book", "\thttps://example.com/book", "https://example.com/book ", "https://example.com/book\t", "https://example.com/a\u0000"];
      for (const url of invalidUrls) await expect(learning.createMaterial(owner, { ...materialInput(), url })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      expect(await counts(owner)).toEqual(before);
      const made = await learning.createMaterial(owner, materialInput()), original = await learning.getMaterial(owner, made.material_id), saved = await counts(owner), bundle = await exportLp2(store, owner);
      for (const url of invalidUrls) {
        await expect(learning.correctMaterial(owner, { ...materialInput(), material_id: made.material_id, expected_revisions: original.refs, url })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
        const invalid = structuredClone(bundle), destination = key(); invalid.tables.learning_materials[0].url = url;
        await expect(restoreLp2(store, destination, invalid, owner)).rejects.toMatchObject({ code: "invalid_recovery_bundle", status: 422 });
        expect(await counts(destination)).toEqual(before);
      }
      expect(await learning.getMaterial(owner, made.material_id)).toEqual(original); expect(await counts(owner)).toEqual(saved);
    });

    it("uses typed canonical Project/Context/Task/Goal membership without generic duplicate rows or state changes", async () => {
      const owner = key(), project = await contexts.createContext(owner, { operation_key: key(), name: "開発", context_kind: "project" }), task = await tasks.createTask(owner, { operation_key: key(), title: "読む" });
      const goalService = new Lp2GoalService(store), goal = await goalService.createGoal(owner, { operation_key: key(), title: "設計を理解", goal_kind: "achievement" });
      const w = await work.record(owner, { ...workInput(), project: project.refs[0], task: task.refs[0] });
      const current = (await contexts.getContext(owner, project.context_id)).context;
      const l = await learning.attach(owner, { ...learningInput(), activity: (await activities.getActivity(owner, w.activity_id)).refs[0], context: planningRef(current), task: task.refs[0], goal: goal.refs[0] });
      expect((await work.getWork(owner, w.work_id)).project).toMatchObject({ id: project.context_id, kind: "project" });
      expect((await learning.getLearning(owner, l.learning_id)).goal).toMatchObject({ id: goal.goal_id, state: "active" });
      expect((await contexts.getContext(owner, project.context_id)).records.map(r => r.id).sort()).toEqual([w.work_id, l.learning_id].sort());
      expect(await count(owner, "context_record_links")).toBe(0); expect(await count(owner, "task_activity_links")).toBe(0);
      const detail = await tasks.getTask(owner, task.task_id);
      expect(detail.task.state).toBe("todo"); expect(detail.activities).toEqual([]);
      expect(detail.related_sessions.total_count).toBe(2);
      expect(detail.related_sessions.items.map(v => v.session.id).sort()).toEqual([w.work_id, l.learning_id].sort());
      expect(new Set(detail.related_sessions.items.map(v => v.activity.id))).toEqual(new Set([w.activity_id]));
      expect(await count(owner, "activities")).toBe(1);
      const first = await tasks.listTaskSessions(owner, { task_id: task.task_id, limit: 1 });
      const second = await tasks.listTaskSessions(owner, { task_id: task.task_id, cursor: first.next_cursor });
      expect(first).toMatchObject({ total_count: 2, has_more: true }); expect(second).toMatchObject({ total_count: 2, has_more: false });
      expect(new Set([...first.items, ...second.items].map(v => v.session.id)).size).toBe(2);
      await expect(tasks.listTaskSessions(owner, { task_id: task.task_id, status: "active", cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(tasks.listTaskSessions(key(), { task_id: task.task_id })).rejects.toMatchObject({ code: "not_found" });
      await learning.cancel(owner, { operation_key: key(), learning_id: l.learning_id, expected_revisions: (await learning.getLearning(owner, l.learning_id)).refs, activity_action: "keep" });
      const history = (await tasks.getTask(owner, task.task_id)).related_sessions;
      expect(history.total_count).toBe(2); expect(history.items.find(v => v.session.id === l.learning_id)?.session.status).toBe("cancelled");
      expect((await tasks.listTaskSessions(owner, { task_id: task.task_id, status: "active" })).total_count).toBe(1);
      const wrong = await contexts.createContext(owner, { operation_key: key(), name: "話題", context_kind: "topic" });
      await expect(work.record(owner, { ...workInput(), project: wrong.refs[0] })).rejects.toMatchObject({ code: "invalid_input" });
      const foreign = await tasks.createTask(key(), { operation_key: key(), title: "他の所有者" });
      await expect(learning.record(owner, { ...learningInput(), task: foreign.refs[0] })).rejects.toMatchObject({ code: "not_found" });
    });

    it("preserves absolute unit/total/material revision snapshots until an explicit refresh", async () => {
      const owner = key(), m = await learning.createMaterial(owner, materialInput()), original = await learning.getMaterial(owner, m.material_id);
      const input = { ...learningInput(), material: planningRef(original.material), progress_value: 25 }, session = await learning.record(owner, input);
      await learning.correctMaterial(owner, { ...materialInput(), material_id: m.material_id, expected_revisions: original.refs, unit_kind: "chapter", total_quantity: 50, title: "新版" });
      const current = await learning.getLearning(owner, session.learning_id);
      expect(current.material).toMatchObject({ unit_kind: "chapter", total_quantity: 50, revision: 2 });
      expect(current.progress).toMatchObject({ unit_kind: "page", total_quantity: 100, value: 25, percentage: 25, material_revision: 1, material_title: "参考書" });
      await learning.correct(owner, { ...input, operation_key: key(), learning_id: session.learning_id, material: planningRef(current.material!), expected_revisions: current.refs, refresh_material_snapshot: false, progress_value: 30, activity: { action: "keep" } });
      const retained = await learning.getLearning(owner, session.learning_id);
      expect(retained.progress).toMatchObject({ unit_kind: "page", total_quantity: 100, value: 30, percentage: 30, material_revision: 1 });
      await learning.correct(owner, { ...input, operation_key: key(), learning_id: session.learning_id, material: planningRef(retained.material!), expected_revisions: retained.refs, refresh_material_snapshot: true, progress_value: 10, activity: { action: "keep" } });
      expect((await learning.getLearning(owner, session.learning_id)).progress).toMatchObject({ unit_kind: "chapter", total_quantity: 50, percentage: 20, material_revision: 2 });
      const other = await learning.createMaterial(owner, materialInput()), now = await learning.getLearning(owner, session.learning_id);
      await expect(learning.correct(owner, { ...input, operation_key: key(), learning_id: session.learning_id, material: other.refs[0], expected_revisions: uniquePlanningRefs([...now.refs, ...other.refs]), refresh_material_snapshot: false, activity: { action: "keep" } })).rejects.toMatchObject({ status: 422 });
    });

    it("keeps unknown total, unknown amount, zero total, custom units and unknown time explicit", async () => {
      const owner = key();
      for (const spec of [{ unit_kind: "page", unit_label: null, total_quantity: null, value: 12.125 }, { unit_kind: "session", unit_label: null, total_quantity: 0, value: 0 }, { unit_kind: "custom", unit_label: "問", total_quantity: 20, value: null }, { unit_kind: "unknown", unit_label: null, total_quantity: null, value: null }]) {
        const { value, ...materialSpec } = spec;
        const m = await learning.createMaterial(owner, { ...materialInput(), ...materialSpec });
        const s = await learning.record(owner, { ...learningInput(), material: m.refs[0], progress_value: value, activity: { title: "記録", time: { kind: "unknown", local_date: date }, domains: [] } });
        expect((await learning.getLearning(owner, s.learning_id)).progress).toMatchObject({ value: spec.value, total_quantity: spec.total_quantity, percentage: null, unit_kind: spec.unit_kind });
      }
      expect((await activities.timeSummary(owner, day)).totals).toMatchObject({ interval_union_minutes: 0, duration_only_minutes: 0, unknown_time_count: 4 });
      const m = await learning.createMaterial(owner, { ...materialInput(), unit_kind: "unknown", total_quantity: null });
      await expect(learning.record(owner, { ...learningInput(), material: m.refs[0], progress_value: 1 })).rejects.toMatchObject({ status: 422 });
      await expect(learning.record(owner, { ...learningInput(), progress_value: 1 })).rejects.toMatchObject({ status: 422 });
      for (const n of [-1, Infinity, 0.0000001, 1_000_000_001]) expect(learningQuantity.safeParse(n).success).toBe(false);
      expect(learningQuantity.safeParse(0.000001).success).toBe(true);
    });

    it("requires complete specialist replacements and explicit Activity intent, with exact refs and transport-stable replay", async () => {
      const owner = key(), input = workInput(), made = await work.record(owner, input), before = await work.getWork(owner, made.work_id);
      const correction = { operation_key: key(), work_id: made.work_id, project: null, task: null, content: "訂正", result_note: null, expected_revisions: before.refs, activity: { action: "keep" } };
      for (const field of ["project", "task", "content", "result_note", "activity"]) { const incomplete: Record<string, unknown> = { ...correction }; delete incomplete[field]; await expect(work.correct(owner, incomplete)).rejects.toMatchObject({ status: 422 }); }
      await expect(work.correct(owner, { ...correction, activity: undefined })).rejects.toMatchObject({ status: 422 });
      await expect(work.correct(owner, { ...correction, expected_revisions: [...before.refs, ...before.refs] })).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(work.correct(owner, { ...correction, expected_revisions: [...before.refs, { type: "activity", id: key(), revision: 1 }] })).rejects.toMatchObject({ code: "revision_conflict" });
      const corrected = await work.correct(owner, correction);
      expect(await work.correct(owner, JSON.parse(JSON.stringify(correction)))).toEqual(corrected);
      expect((await work.getWork(owner, made.work_id)).activity).toEqual(before.activity);
      await expect(work.correct(owner, { ...correction, operation_key: key() })).rejects.toMatchObject({ code: "revision_conflict" });
      const l = await learning.record(owner, learningInput()), lv = await learning.getLearning(owner, l.learning_id);
      const learningCorrection = { ...learningInput(), activity: { action: "keep" }, learning_id: l.learning_id, expected_revisions: lv.refs, refresh_material_snapshot: false };
      for (const field of ["material", "context", "task", "goal", "content", "understanding_note", "progress_value", "refresh_material_snapshot", "activity"]) { const incomplete: Record<string, unknown> = { ...learningCorrection }; delete incomplete[field]; await expect(learning.correct(owner, incomplete)).rejects.toMatchObject({ status: 422 }); }
      await work.correct(owner, { ...correction, operation_key: key(), expected_revisions: (await work.getWork(owner, made.work_id)).refs, activity: { action: "replace", value: { ...activity(), title: "活動も訂正", time: { kind: "duration", local_date: date, duration_minutes: 20 } } } });
      expect((await work.getWork(owner, made.work_id)).activity.activity).toMatchObject({ title: "活動も訂正", time: { kind: "duration", duration_minutes: 20 }, revision: 2 });
    });

    it("separates specialist cancellation from canonical Activity cancellation and preserves sibling history", async () => {
      const owner = key(), w = await work.record(owner, workInput()), l = await learning.attach(owner, { ...learningInput(), activity: (await activities.getActivity(owner, w.activity_id)).refs[0] });
      await work.cancel(owner, { operation_key: key(), work_id: w.work_id, expected_revisions: (await work.getWork(owner, w.work_id)).refs, activity_action: "keep" });
      expect((await activities.getActivity(owner, w.activity_id)).activity.status).toBe("active");
      expect((await learning.getLearning(owner, l.learning_id)).learning.status).toBe("active");
      expect((await work.listWork(owner, { ...day, status: "cancelled" })).total_count).toBe(1);
      await learning.cancel(owner, { operation_key: key(), learning_id: l.learning_id, expected_revisions: (await learning.getLearning(owner, l.learning_id)).refs, activity_action: "cancel" });
      expect((await activities.getActivity(owner, w.activity_id)).activity.status).toBe("cancelled");
      expect((await activities.timeSummary(owner, day)).totals.recorded_count).toBe(0);
      await expect(work.cancel(owner, { operation_key: key(), work_id: w.work_id, expected_revisions: (await work.getWork(owner, w.work_id)).refs, activity_action: "keep" })).rejects.toMatchObject({ code: "work_learning_conflict" });
    });

    it("releases cancelled family meaning, reattaches one active successor and restores every cancelled history", async () => {
      for (const family of ["work", "learning"] as const) {
        const owner = key(), made = family === "work" ? await work.record(owner, workInput()) : await learning.record(owner, learningInput());
        const originalId = "work_id" in made ? made.work_id : made.learning_id;
        if (family === "work") await work.cancel(owner, { operation_key: key(), work_id: originalId, expected_revisions: made.refs, activity_action: "keep" });
        else await learning.cancel(owner, { operation_key: key(), learning_id: originalId, expected_revisions: made.refs, activity_action: "keep" });
        const kept = await activities.getActivity(owner, made.activity_id);
        expect(kept.activity.domains).toContain(family);
        await activities.correctActivity(owner, { operation_key: key(), activity_id: made.activity_id, expected_revisions: kept.refs, ...activity(), activity_kind: "generic", domains: [] });
        const totals = (await activities.timeSummary(owner, day)).totals;
        expect(totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 45 }); expect(totals.interval_domain_minutes[family]).toBeUndefined();
        const history = await exportLp2(store, owner), restored = key(); await restoreLp2(store, restored, history, owner);
        expect((await activities.getActivity(restored, made.activity_id)).activity.domains).toEqual([]);
        await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='active' WHERE owner_id=$1 AND id=$2", [owner, originalId]))).rejects.toMatchObject({ code: "23514" });
        const ref = (await activities.getActivity(owner, made.activity_id)).refs[0];
        const next = family === "work" ? await work.attach(owner, { ...workInput(), activity: ref }) : await learning.attach(owner, { ...learningInput(), activity: ref });
        const nextId = "work_id" in next ? next.work_id : next.learning_id;
        expect(nextId).not.toBe(originalId); expect(await count(owner, "activities")).toBe(1);
        await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='active' WHERE owner_id=$1 AND id=$2", [owner, originalId]))).rejects.toMatchObject({ code: "23514" });
        const full = await exportLp2(store, owner), destination = key(); await restoreLp2(store, destination, full, owner);
        const page = family === "work" ? await work.listWork(destination, { ...day, status: "all" }) : await learning.listLearning(destination, { ...day, status: "all" });
        expect(page.total_count).toBe(2);
        const invalid = structuredClone(full); invalid.tables.records.find(r => r.id === originalId)!.status = "active";
        await expect(restoreLp2(store, key(), invalid, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
        if (family === "work") await work.cancel(owner, { operation_key: key(), work_id: nextId, expected_revisions: (await work.getWork(owner, nextId)).refs, activity_action: "keep" });
        else await learning.cancel(owner, { operation_key: key(), learning_id: nextId, expected_revisions: (await learning.getLearning(owner, nextId)).refs, activity_action: "keep" });
        await activities.correctActivity(owner, { operation_key: key(), activity_id: made.activity_id, expected_revisions: (await activities.getActivity(owner, made.activity_id)).refs, ...activity(), activity_kind: "bed_interval", domains: ["sleep"] });
        const reclassified = await exportLp2(store, owner), reclassifiedOwner = key(); await restoreLp2(store, reclassifiedOwner, reclassified, owner);
        expect((await activities.getActivity(reclassifiedOwner, made.activity_id)).activity.activity_kind).toBe("bed_interval");
      }
    });

    it("allows former Project reclassification only after every active Work ends and rejects direct status reactivation", async () => {
      const owner = key(), c = await contexts.createContext(owner, { operation_key: key(), name: "旧Project", context_kind: "project" });
      const a = await work.record(owner, { ...workInput(), project: c.refs[0] }), b = await work.record(owner, { ...workInput(), project: planningRef((await contexts.getContext(owner, c.context_id)).context) });
      await work.cancel(owner, { operation_key: key(), work_id: a.work_id, expected_revisions: (await work.getWork(owner, a.work_id)).refs, activity_action: "keep" });
      await expect(contexts.correctContext(owner, { operation_key: key(), context_id: c.context_id, expected_revisions: (await contexts.getContext(owner, c.context_id)).refs, name: "話題", context_kind: "topic", note: "", domains: [] })).rejects.toMatchObject({ code: "work_learning_conflict" });
      await work.cancel(owner, { operation_key: key(), work_id: b.work_id, expected_revisions: (await work.getWork(owner, b.work_id)).refs, activity_action: "keep" });
      await contexts.correctContext(owner, { operation_key: key(), context_id: c.context_id, expected_revisions: (await contexts.getContext(owner, c.context_id)).refs, name: "話題", context_kind: "topic", note: "", domains: [] });
      expect((await work.getWork(owner, a.work_id)).project?.kind).toBe("topic");
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='active' WHERE owner_id=$1 AND id=$2", [owner, a.work_id]))).rejects.toMatchObject({ code: "23514" });
      const bundle = await exportLp2(store, owner), destination = key(); await restoreLp2(store, destination, bundle, owner);
      expect((await contexts.getContext(destination, c.context_id)).context.context_kind).toBe("topic");
      expect((await work.listWork(destination, { ...day, status: "cancelled" })).total_count).toBe(2);
    });

    it("rounds percentages to 6dp exactly and validates explicit refresh against a retired material", async () => {
      const owner = key();
      for (const [value, total, percentage] of [[0.7, 1, 70], [1, 3, 33.333333], [0.000001, 1_000_000_000, 0]]) {
        const m = await learning.createMaterial(owner, { ...materialInput(), total_quantity: total }), s = await learning.record(owner, { ...learningInput(), material: m.refs[0], progress_value: value });
        expect((await learning.getLearning(owner, s.learning_id)).progress?.percentage).toBe(percentage);
      }
      const m = await learning.createMaterial(owner, materialInput()), s = await learning.record(owner, { ...learningInput(), material: m.refs[0], progress_value: 80 });
      await learning.correctMaterial(owner, { ...materialInput(), material_id: m.material_id, expected_revisions: m.refs, total_quantity: 50 });
      await learning.retireMaterial(owner, { operation_key: key(), material_id: m.material_id, expected_revisions: (await learning.getMaterial(owner, m.material_id)).refs });
      const current = await learning.getLearning(owner, s.learning_id), correction = { ...learningInput(), activity: { action: "keep" }, learning_id: s.learning_id, material: planningRef(current.material!), progress_value: 80, expected_revisions: current.refs, refresh_material_snapshot: true };
      await expect(learning.correct(owner, correction)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await learning.correct(owner, { ...correction, progress_value: 25 });
      expect((await learning.getLearning(owner, s.learning_id)).progress).toMatchObject({ material_revision: 3, total_quantity: 50, value: 25, percentage: 50 });
    });

    it("retains retired material and cancelled purchase-line history, while forbidding new links", async () => {
      const owner = key(), purchases = new Lp2Service(store), p = await purchases.createPurchase(owner, { operation_key: key(), title: "教材購入", purchased_on: date, lines: [{ name: "本", unit: "冊", product_kind: "prepared", quantity: 1, amount: 1234, domains: ["learning"] }] });
      const line = p.refs.find(r => r.type === "purchase_line")!, mInput = { ...materialInput(), purchases: [line] }, m = await learning.createMaterial(owner, mInput);
      const s = await learning.record(owner, { ...learningInput(), material: m.refs.find(r => r.type === "learning_material"), progress_value: 10 });
      await purchases.cancelPurchase(owner, { operation_key: key(), purchase_id: p.purchase_id, expected_revisions: (await purchases.getPurchase(owner, p.purchase_id)).refs });
      const material = await learning.getMaterial(owner, m.material_id);
      expect(material.purchases).toMatchObject([{ id: line.id, status: "cancelled" }]);
      await expect(learning.createMaterial(owner, { ...materialInput(), purchases: [planningRef(material.purchases[0])] })).rejects.toMatchObject({ code: "work_learning_conflict" });
      await learning.retireMaterial(owner, { operation_key: key(), material_id: m.material_id, expected_revisions: material.refs });
      expect((await learning.getLearning(owner, s.learning_id)).progress).toMatchObject({ material_revision: 1, value: 10 });
      await expect(learning.record(owner, { ...learningInput(), material: planningRef((await learning.getMaterial(owner, m.material_id)).material) })).rejects.toMatchObject({ code: "work_learning_conflict" });
      expect((await purchases.summary(owner)).total).toBe(0);
    });

    it("paginates material and specialist history with query-bound cursors and date overlap", async () => {
      const owner = key();
      for (let n = 0; n < 3; n++) { await work.record(owner, workInput()); await learning.createMaterial(owner, { ...materialInput(), title: `教材${n}` }); }
      const first = await work.listWork(owner, { ...day, limit: 1 }), next = await work.listWork(owner, { ...day, limit: 100, cursor: first.next_cursor });
      expect(first.total_count).toBe(3); expect(next.items).toHaveLength(2); expect(new Set([...first.items, ...next.items].map(v => v.work.id)).size).toBe(3);
      await expect(work.listWork(owner, { ...day, status: "all", cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      const page = await learning.listMaterials(owner, { limit: 1 }); expect((await learning.listMaterials(owner, { cursor: page.next_cursor })).items).toHaveLength(2);
      await expect(learning.listMaterials(owner, { q: "教材", cursor: page.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(work.listWork(owner, { ...day, from: "2026-02-30" })).rejects.toMatchObject({ status: 422 });
      expect((await work.listWork(owner, { ...day, from: "2026-10-17", to: "2026-10-17" })).items).toEqual([]);
    });

    it("deduplicates canonical Context projections and keeps memberships when generic extras are replaced", async () => {
      const owner = key(), c = await contexts.createContext(owner, { operation_key: key(), name: "研究", context_kind: "project" }), w = await work.record(owner, { ...workInput(), project: c.refs[0] });
      const initial = await contexts.getContext(owner, c.context_id), ref = planningRef((await work.getWork(owner, w.work_id)).work);
      expect(initial.records).toMatchObject([{ id: w.work_id, added_link: false }]);
      await contexts.setContextRecords(owner, { operation_key: key(), context_id: c.context_id, records: [ref], expected_revisions: [...initial.refs, ref] });
      const duplicated = await contexts.getContext(owner, c.context_id);
      expect(duplicated.records_total_count).toBe(1); expect(duplicated.records.map(r => r.id)).toEqual([w.work_id]);
      expect(duplicated.records[0].added_link).toBe(true);
      const l = await learning.record(owner, { ...learningInput(), context: planningRef(duplicated.context) });
      const extra = await learning.record(owner, learningInput());
      const extraRef = planningRef((await learning.getLearning(owner, extra.learning_id)).learning);
      await contexts.setContextRecords(owner, { operation_key: key(), context_id: c.context_id, records: [ref, extraRef], expected_revisions: [...(await contexts.getContext(owner, c.context_id)).refs, ref, extraRef] });
      expect((await contexts.getContext(owner, c.context_id)).records.find(r => r.id === extra.learning_id)?.added_link).toBe(true);
      const page = await contexts.listContextRecords(owner, { context_id: c.context_id, limit: 1 });
      const next = await contexts.listContextRecords(owner, { context_id: c.context_id, cursor: page.next_cursor });
      expect(page.total_count).toBe(3); expect(new Set([...page.items, ...next.items].map(r => r.id))).toEqual(new Set([w.work_id, l.learning_id, extra.learning_id]));
      expect([...page.items, ...next.items].find(r => r.id === w.work_id)?.added_link).toBe(true);
      expect([...page.items, ...next.items].find(r => r.id === l.learning_id)?.added_link).toBe(false);
      expect([...page.items, ...next.items].find(r => r.id === extra.learning_id)?.added_link).toBe(true);
      await contexts.setContextRecords(owner, { operation_key: key(), context_id: c.context_id, records: [], expected_revisions: (await contexts.getContext(owner, c.context_id)).refs });
      expect(await count(owner, "context_record_links")).toBe(0); expect((await contexts.listContextRecords(owner, { context_id: c.context_id })).total_count).toBe(2);
      expect((await contexts.getContext(owner, c.context_id)).records.every(r => r.added_link === false)).toBe(true);
      expect((await contexts.listContextRecords(owner, { context_id: c.context_id })).items.every(r => r.added_link === false)).toBe(true);
      expect((await learning.getLearning(owner, extra.learning_id)).learning).toMatchObject({ context_id: null, revision: extraRef.revision });
      await expect(contexts.getContext(key(), c.context_id)).rejects.toMatchObject({ code: "not_found" });
      const old = await work.getWork(owner, w.work_id);
      const contentChange = { ...workInput(), activity: { action: "keep" }, project: planningRef(old.project!), work_id: w.work_id, expected_revisions: old.refs };
      const before = (await contexts.getContext(owner, c.context_id)).context.revision;
      await work.correct(owner, contentChange);
      expect((await contexts.getContext(owner, c.context_id)).context.revision).toBe(before);
      const current = await work.getWork(owner, w.work_id);
      await work.correct(owner, { ...contentChange, operation_key: key(), project: null, expected_revisions: current.refs });
      const final = await contexts.getContext(owner, c.context_id);
      expect(final.context.revision).toBe(before + 1); expect(final.records.map(r => r.id)).toEqual([l.learning_id]);
    });

    it("rejects database-level family/domain and Project-kind corruption atomically", async () => {
      const owner = key(), c = await contexts.createContext(owner, { operation_key: key(), name: "Project", context_kind: "project" }), w = await work.record(owner, { ...workInput(), project: c.refs[0] });
      await expect(store.transact(owner, tx => tx.query("DELETE FROM lp2.domain_assignments WHERE owner_id=$1 AND record_id=$2 AND domain='work'", [owner, w.activity_id]))).rejects.toMatchObject({ code: "23514" });
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.contexts SET context_kind='topic' WHERE owner_id=$1 AND id=$2", [owner, c.context_id]))).rejects.toMatchObject({ code: "23514" });
      expect((await work.getWork(owner, w.work_id)).activity.activity.domains).toContain("work");
      expect((await contexts.getContext(owner, c.context_id)).context.context_kind).toBe("project");
      const bundle = await exportLp2(store, owner), invalidDomain = structuredClone(bundle), invalidProject = structuredClone(bundle);
      invalidDomain.tables.domain_assignments = invalidDomain.tables.domain_assignments.filter(row => row.record_id !== w.activity_id);
      invalidProject.tables.contexts[0].context_kind = "topic";
      for (const invalid of [invalidDomain, invalidProject]) await expect(restoreLp2(store, key(), invalid, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts", status: 422 });
    });

    it("rolls back Activity/domain/specialist/operation rows after a mid-command failure", async () => {
      const owner = key(), before = await counts(owner);
      await expect(new Lp2WorkService(failing(store, /INSERT INTO lp2\.work_sessions/)).record(owner, workInput())).rejects.toThrow("injected work-learning failure");
      expect(await counts(owner)).toEqual(before);
      await expect(new Lp2LearningService(failing(store, /INSERT INTO lp2\.learning_sessions/)).record(owner, learningInput())).rejects.toThrow("injected work-learning failure");
      expect(await counts(owner)).toEqual(before);
      const original = await activities.createActivity(owner, { operation_key: key(), ...activity(), domains: ["exercise"] }), view = await activities.getActivity(owner, original.activity_id), withActivity = await counts(owner);
      await expect(new Lp2WorkService(failing(store, /INSERT INTO lp2\.work_sessions/)).attach(owner, { ...workInput(), activity: original.refs[0] })).rejects.toThrow("injected work-learning failure");
      expect(await activities.getActivity(owner, original.activity_id)).toEqual(view); expect(await counts(owner)).toEqual(withActivity);
    });

    it("preserves source provenance, offset instants and current export/restore identities plus immutable replay", async () => {
      const owner = key(), destination = key(), source = key(), connection = key(), original = await activities.createActivity(owner, { operation_key: key(), ...activity() });
      await store.transact(owner, async tx => {
        for (const [id, type] of [[connection, "source_connection"], [source, "source_item"]]) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [owner, id, type]);
        await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name) VALUES($1,$2,'Synthetic local fixture')", [owner, connection]);
        await tx.query("INSERT INTO lp2.source_items(owner_id,id,connection_id,content_hash,raw_text,state) VALUES($1,$2,$3,'fixture','Source evidence','applied')", [owner, source, connection]);
        await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=$2", [owner, original.activity_id, source]);
      });
      const input = { ...workInput(), activity: original.refs[0] }, w = await work.attach(owner, input), m = await learning.createMaterial(owner, materialInput()), l = await learning.attach(owner, { ...learningInput(), activity: (await activities.getActivity(owner, w.activity_id)).refs[0], material: m.refs[0], progress_value: 25 });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='deleted' WHERE owner_id=$1 AND id=$2", [owner, source]));
      const before = await learning.getLearning(owner, l.learning_id);
      expect(before.activity.activity).toMatchObject({ source_item_id: source, status: "active", time: { start: `${date}T10:00:00+09:00` } });
      const bundle = await exportLp2(store, owner); await restoreLp2(store, destination, bundle, owner);
      expect(await learning.getLearning(destination, l.learning_id)).toEqual(before);
      expect(await work.attach(destination, input)).toEqual(w);
      expect((await activities.timeSummary(destination, day)).totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 45 });
      const corrupt = structuredClone(bundle), target = key(); corrupt.tables.learning_sessions[0].goal_id = m.material_id;
      await expect(restoreLp2(store, target, corrupt, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts", status: 422 });
      expect(await counts(target)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
      const duplicate = structuredClone(bundle); duplicate.tables.work_sessions.push({ ...duplicate.tables.work_sessions[0] });
      await expect(restoreLp2(store, key(), duplicate, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts", status: 422 });
    });

    if (name.includes("real PostgreSQL")) {
      it("serializes competing corrections and simultaneous replay without duplicate canonical rows", async () => {
        const owner = key(), input = workInput(), repeated = await Promise.all(Array.from({ length: 4 }, () => work.record(owner, input)));
        expect(repeated.every(v => v.work_id === repeated[0].work_id)).toBe(true); expect(await count(owner, "activities")).toBe(1);
        const view = await work.getWork(owner, repeated[0].work_id);
        const competing = await Promise.allSettled([1, 2].map(n => work.correct(owner, { ...workInput(), activity: { action: "keep" }, content: `競合${n}`, work_id: view.work.id, expected_revisions: view.refs })));
        expect(competing.filter(v => v.status === "fulfilled")).toHaveLength(1);
        expect((competing.find(v => v.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "revision_conflict" });
        expect((await work.getWork(owner, view.work.id)).work.revision).toBe(2);
      });

      it("reads interval and local-date sessions independently of DateStyle and TimeZone", async () => {
        const owner = key(), w = await work.record(owner, workInput()), l = await learning.record(owner, { ...learningInput(), activity: { title: "読書", time: { kind: "duration", local_date: date, duration_minutes: 45 }, domains: [] } });
        const connection = key(), coverage = key();
        await store.transact(owner, async tx => {
          for (const [id, type] of [[connection, "source_connection"], [coverage, "coverage"]]) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [owner, id, type]);
          await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name) VALUES($1,$2,'Synthetic local coverage')", [owner, connection]);
          await tx.query("INSERT INTO lp2.coverage(owner_id,id,connection_id,data_type,from_date,to_date,state) VALUES($1,$2,$3,'activity',$4,$4,'partial')", [owner, coverage, connection, date]);
        });
        const unusual: Lp2Store = { initialize: () => store.initialize(), close: async () => undefined, query: (o, q, v) => store.query(o, q, v), transact: (o, f) => store.transact(o, f), read: (o, f) => store.read(o, async tx => { await tx.query("SET LOCAL DateStyle TO 'SQL, DMY'"); await tx.query("SET LOCAL TimeZone TO 'Pacific/Honolulu'"); return f(tx); }) };
        expect((await new Lp2WorkService(unusual).getWork(owner, w.work_id)).activity.activity.time).toMatchObject({ start: `${date}T10:00:00+09:00`, end: `${date}T10:45:00+09:00`, minutes: 45 });
        expect((await new Lp2LearningService(unusual).getLearning(owner, l.learning_id)).activity.activity.time).toEqual({ kind: "duration", local_date: date, duration_minutes: 45 });
        expect((await new Lp2WorkService(unusual).listWork(owner, day)).total_count).toBe(1);
        const summary = await new Lp2ActivityService(unusual).timeSummary(owner, day);
        expect(summary.coverage).toEqual([{ connection_id: connection, from_date: date, to_date: date, state: "partial" }]);
      });
    }
  });
}
suite("work-learning embedded typed store", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("work-learning real PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));

it("keeps historical page quantities while adopting current material refs, and clears them only for a different effective basis", () => {
  const material: PickedMaterial = { ref: { type: "learning_material", id: key(), revision: 1 }, title: "Book", status: "active", detail: "200 pages", unit_kind: "page", unit_label: null, total_quantity: 200 };
  const snapshot: Progress = { value: 50, unit_kind: "page", unit_label: null, total_quantity: 200, material_revision: 1, material_title: "Book", percentage: 25 };
  const draft = { ...emptyLearningFields(), material, progress: "50" };
  const latest: PickedMaterial = { ...material, ref: { ...material.ref, revision: 2 }, unit_kind: "chapter", total_quantity: 20 };
  const adopted = adoptPicks(draft, [latest], { resetProgress: false });
  expect(adopted.material?.ref.revision).toBe(2);
  expect(resetProgressForBasis(draft, adopted, snapshot, snapshot).progress).toBe("50");
  expect(resetProgressForBasis(adopted, adopted, snapshot, null).progress).toBe("");
  expect(adoptPicks(draft, [latest]).progress).toBe("");
  expect(draft.progress).toBe("50");
  expect(draft.material?.unit_kind).toBe("page");
  expect(resetProgressForBasis(draft, { ...draft, material: { ...material, total_quantity: 400 } }).progress).toBe("50");
  const chapterSnapshot: Progress = { ...snapshot, value: 3, unit_kind: "chapter", total_quantity: 20 };
  const latestBaseline = { ...adopted, progress: "3" };
  expect(resetProgressForBasis(draft, latestBaseline, snapshot, chapterSnapshot, { before: draft, after: latestBaseline, snapshot: chapterSnapshot }).progress).toBe("3");
  const edited = { ...draft, progress: "60" };
  expect(resetProgressForBasis(edited, { ...latestBaseline, progress: "60" }, snapshot, chapterSnapshot, { before: draft, after: latestBaseline, snapshot: chapterSnapshot }).progress).toBe("");
});

it("rebases Context domain additions and removals onto concurrent additions without mutating the baselines", () => {
  const before = { name: "Project", domains: ["work", "food"] as ("work" | "food" | "exercise" | "learning")[] };
  const edited = { ...before, domains: ["work", "exercise"] as typeof before.domains };
  const latest = { ...before, domains: ["work", "food", "learning"] as typeof before.domains };
  expect(rebaseDraft(edited, before, latest).domains).toEqual(["exercise", "work", "learning"]);
  expect(before.domains).toEqual(["work", "food"]);
  expect(latest.domains).toEqual(["work", "food", "learning"]);
});

it("keeps the owner of rebased quantities when a user-selected material differs from the concurrently saved material", () => {
  const materialA: PickedMaterial = { ref: { type: "learning_material", id: key(), revision: 1 }, title: "A", status: "active", detail: "200 pages", unit_kind: "page", unit_label: null, total_quantity: 200 };
  const materialB: PickedMaterial = { ...materialA, ref: { ...materialA.ref, id: key() }, title: "B", unit_kind: "chapter" };
  const oldA = { ...emptyLearningFields(), material: materialA, progress: "" };
  const selectedB = { ...oldA, material: materialB };
  const latestA = { ...oldA, progress: "30" };
  const mergedB = { ...selectedB, progress: "30" };
  expect(resetProgressForBasis(selectedB, mergedB, null, null, { before: oldA, after: latestA, snapshot: null }).progress).toBe("");
  const old25 = { ...oldA, progress: "25" }, latestB = { ...selectedB, progress: "3" };
  expect(resetProgressForBasis(old25, latestB, null, null, { before: old25, after: latestB, snapshot: null }).progress).toBe("3");
  const edited26 = { ...old25, progress: "26" };
  expect(resetProgressForBasis(edited26, { ...latestB, progress: "26" }, null, null, { before: old25, after: latestB, snapshot: null }).progress).toBe("");
});

it("derives a new shared display name from the first entered line at the canonical Unicode limit, while fallbacks remain short presentation only", () => {
  const content = `\n ${"🌱".repeat(520)} \nSecond line`;
  expect([...newActivityDisplayName("", content)]).toHaveLength(500);
  expect(newActivityDisplayName("Chosen shared name", content)).toBe("Chosen shared name");
  expect(newActivityDisplayName("", "First\nSecond")).toBe("First");
  expect(sessionDisplayTitle(null, "🌱".repeat(100) + "\nFull content")).toBe("🌱".repeat(80) + "…");
  expect(sessionDisplayTitle("Explicit title", content)).toBe("Explicit title");
  const empty = buildSource(emptyCreate(emptyWorkFields(), date, "Asia/Tokyo", "work"));
  expect(empty.ok).toBe(false);
  if (!empty.ok) {
    expect(empty.errors.record?.title).toBeUndefined();
    expect(empty.errors.record?.minutes).toBeDefined();
  }
});
