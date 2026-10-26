import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HouseholdChoreDetail } from "../../src/contracts/lp2-household";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { requestLabels, runCommand } from "../../src/lp2/kernel";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportFormatVersion, exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { detailTypes, physicalSchemaVersion } from "../../src/lp2/schema";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store, RecordRef, SqlConnection } from "../../src/lp2/types";

const key = () => randomUUID();
const tz = "Asia/Tokyo";
// 2026-10-19 and 2026-10-26 are Mondays.
const monday = "2026-10-19", tuesday = "2026-10-20", nextMonday = "2026-10-26";
const weekly = (title = "浴室の掃除") => ({ title, note: "", domains: ["household"], rule: { kind: "weekly", timezone: tz, anchor_on: "2026-10-05", weekdays: [1] } });
const taskContent = (title = "掃除") => ({ title, domains: ["household"] });
const ref = (row: RecordRef): RecordRef => ({ type: row.type, id: row.id, revision: row.revision });
const byId = (refs: RecordRef[]) => refs.map(ref).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const line = (name: string, product_kind: "material" | "prepared" | "durable" = "material") => ({ name, unit: "個", product_kind, quantity: null, amount: 100, domains: [] });
const tables = ["records", "household_chores", "household_chore_routines", "household_task_links", "household_product_links", "household_task_product_links", "tasks", "routines", "activities", "task_activity_links", "domain_assignments", "operations", "purchases", "purchase_lines", "stock_movements", "transactions", "allocations"];
const moneyTables = ["purchases", "purchase_lines", "stock_movements", "transactions", "allocations"];

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, household: Lp2HouseholdService, tasks: Lp2TaskService, activities: Lp2ActivityService, purchases: Lp2Service, products: Lp2ProductService;
    beforeAll(async () => {
      store = factory(); await store.initialize();
      household = new Lp2HouseholdService(store); tasks = new Lp2TaskService(store); activities = new Lp2ActivityService(store); purchases = new Lp2Service(store); products = new Lp2ProductService(store);
    }, 120000);
    afterAll(async () => { await store?.close(); });
    const count = async (owner: string, table: string) => Number((await store.query<{ n: string | number }>(owner, `SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);
    const snapshot = (owner: string) => Promise.all(tables.map(table => count(owner, table)));
    const buy = (owner: string, lines: ReturnType<typeof line>[]) => purchases.createPurchase(owner, { operation_key: key(), title: "購入", purchased_on: "2026-10-01", lines });
    const productRef = async (owner: string, productName: string) => (await products.listProducts(owner, { q: productName, limit: 100 })).items.find(item => item.name === productName)!.ref;
    const chore = (owner: string, extra: Record<string, unknown> = {}) => household.createChore(owner, { operation_key: key(), name: "浴室", location: "浴室", ...extra });
    const detail = (owner: string, id: string, asOf = monday) => household.getChore(owner, id, asOf);
    const materialize = async (owner: string, routineId: string, asOf = monday) => tasks.materializeNext(owner, { operation_key: key(), routine_id: routineId, expected_revisions: (await tasks.getRoutine(owner, routineId, asOf)).refs, as_of: asOf });
    const standalone = async (owner: string, id: string, completedOn = monday, extra: Record<string, unknown> = {}) => {
      const view = await detail(owner, id, completedOn);
      return household.record(owner, { operation_key: key(), chore_id: id, completed_on: completedOn, target: { kind: view.chore.current_routine_id ? "extra" : "ad_hoc", task: taskContent() }, expected_revisions: view.action_refs.record_standalone, ...extra });
    };
    const occurrence = async (owner: string, id: string, taskId: string, completedOn = monday, extra: Record<string, unknown> = {}) => {
      const view = await detail(owner, id, completedOn), task = await tasks.getTask(owner, taskId);
      return household.record(owner, { operation_key: key(), chore_id: id, completed_on: completedOn, target: { kind: "occurrence", task_id: taskId }, expected_revisions: [ref(view.chore), ...task.refs], ...extra });
    };
    const correction = (view: HouseholdChoreDetail, change: Record<string, unknown> = {}, added: RecordRef[] = []) => ({
      operation_key: key(), chore_id: view.chore.id, name: view.chore.name, note: view.chore.note, location: view.chore.location, products: view.products.map(ref),
      scheduling: { mode: "keep" }, expected_revisions: [...view.action_refs.correct, ...added], ...change,
    });

    it("registers Household chores and actual consumptions at physical 25 and export 23, keeping prior families", async () => {
      expect(physicalSchemaVersion).toBe(28); expect(exportFormatVersion).toBe(25);
      expect(Object.entries(detailTypes).filter(([, type]) => type.startsWith("household"))).toEqual([["household_chores", "household_chore"], ["household_consumptions", "household_consumption"]]);
      const owner = key();
      expect(Number((await store.query<{ version: number }>(owner, "SELECT version FROM lp2.schema_version")).rows[0].version)).toBe(28);
      const found = (await store.query<{ tablename: string }>(owner, "SELECT tablename FROM pg_tables WHERE schemaname='lp2' AND tablename LIKE 'household%'")).rows.map(row => row.tablename).sort();
      expect(found).toEqual(["household_chore_routines", "household_chores", "household_consumptions", "household_product_links", "household_task_links", "household_task_product_links"]);
      const bundle = await exportLp2(store, owner);
      expect(bundle.schema_version).toBe(25);
      for (const table of found) expect(bundle.tables[table as keyof typeof bundle.tables]).toEqual([]);
      for (const table of ["tasks", "routines", "activities", "products", "goals", "procedures", "sleep_observations", "exercise_entries", "work_sessions", "learning_sessions", "owned_items", "wears"]) expect(bundle.tables).toHaveProperty(table);
      expect(requestLabels["task.complete"]).toBe("task.complete");
      expect(requestLabels["household.record"]).toBe("household.record");
    });

    it("defines chores with optional location, Routine and consumables and keeps chore metadata and Routine titles independent", async () => {
      const owner = key(); await buy(owner, [line("洗剤A"), line("スポンジA")]);
      const detergent = await productRef(owner, "洗剤A"), sponge = await productRef(owner, "スポンジA");
      const input = { operation_key: key(), name: "  浴室の掃除  ", note: "換気扇も", location: " 浴室 ", routine: weekly("毎週の浴室掃除"), products: [detergent], expected_revisions: [detergent] };
      const created = await household.createChore(owner, input);
      expect(await household.createChore(owner, input)).toEqual(created);
      await expect(household.createChore(owner, { ...input, note: "変更" })).rejects.toMatchObject({ code: "operation_conflict" });
      await expect(household.createChore(owner, { ...input, operation_key: key(), expected_revisions: [] })).rejects.toMatchObject({ code: "revision_conflict" });
      const view = await detail(owner, created.chore_id);
      expect(view.chore).toMatchObject({ type: "household_chore", name: "浴室の掃除", location: "浴室", note: "換気扇も", current_routine_id: created.routine_id, revision: 1, status: "active" });
      expect(view.current_routine).toMatchObject({ routine: { id: created.routine_id, title: "毎週の浴室掃除", state: "running" }, next_candidate: monday, pending_task: null });
      expect(view.routines).toMatchObject([{ current: true, routine: { id: created.routine_id } }]);
      expect(view.products).toMatchObject([{ id: detergent.id, name: "洗剤A", product_kind: "material", status: "active" }]);
      expect(view).toMatchObject({ last_performed: null, last_scheduled_completion: null, history_total_count: 0, routines_total_count: 1, products_total_count: 1 });
      expect(byId(view.refs)).toEqual(byId(created.refs));
      const corrected = await household.correctChore(owner, correction(view, { name: "風呂掃除", location: null, products: [sponge] }, [sponge]));
      const routine = await tasks.getRoutine(owner, created.routine_id!, monday);
      expect(routine.routine).toMatchObject({ title: "毎週の浴室掃除", revision: 1 });
      const afterCorrect = await detail(owner, created.chore_id);
      expect(afterCorrect.chore).toMatchObject({ name: "風呂掃除", location: null, revision: 2 });
      expect(afterCorrect.products.map(product => product.id)).toEqual([sponge.id]);
      expect(byId(corrected.refs)).toEqual(byId(afterCorrect.refs));
      await tasks.correctRoutine(owner, { operation_key: key(), routine_id: created.routine_id, expected_revisions: routine.refs, title: "ルール側の名前", note: "", domains: ["household"], rule: weekly().rule });
      const afterRoutine = await detail(owner, created.chore_id);
      expect(afterRoutine.chore).toEqual(afterCorrect.chore);
      expect(afterRoutine.current_routine?.routine.title).toBe("ルール側の名前");
      await expect(household.correctChore(owner, correction(afterCorrect))).rejects.toMatchObject({ code: "revision_conflict" });
      const bare = await household.createChore(owner, { operation_key: key(), name: "ゴミ出し" });
      expect(await detail(owner, bare.chore_id)).toMatchObject({ chore: { location: null, note: "", current_routine_id: null }, current_routine: null, routines: [], products: [], refs: [{ type: "household_chore", id: bare.chore_id, revision: 1 }] });
      for (const bad of [{ name: "" }, { name: "x".repeat(501) }, { location: "x".repeat(101) }, { owner_id: "other" }, { frequency_days: 7 }, { routine: { ...weekly(), operation_key: key() } }, { routine: { rule: weekly().rule } }]) {
        await expect(household.createChore(owner, { operation_key: key(), name: "ok", ...bad })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      }
    });

    it("changes scheduling only by explicit keep/none/replace after pause or retirement and retains every association", async () => {
      const owner = key(), created = await chore(owner, { routine: weekly("旧ルール") }), oldRoutine = created.routine_id!;
      const first = await materialize(owner, oldRoutine);
      await tasks.completeTask(owner, { operation_key: key(), task_id: first.task_id, completed_on: monday, expected_revisions: (await tasks.getTask(owner, first.task_id)).refs });
      const running = await detail(owner, created.chore_id);
      expect(running.last_scheduled_completion).toMatchObject({ task_id: first.task_id, membership: "scheduled", routine_id: oldRoutine });
      const saved = await snapshot(owner), routineView = await tasks.getRoutine(owner, oldRoutine, monday);
      for (const scheduling of [{ mode: "none" }, { mode: "replace", routine: weekly("新ルール") }]) await expect(household.correctChore(owner, correction(running, { scheduling }))).rejects.toMatchObject({ code: "routine_running" });
      expect(await snapshot(owner)).toEqual(saved);
      expect(await tasks.getRoutine(owner, oldRoutine, monday)).toEqual(routineView);
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: oldRoutine, paused_on: tuesday, expected_revisions: routineView.refs });
      const paused = await detail(owner, created.chore_id, tuesday);
      const replaced = await household.correctChore(owner, correction(paused, { scheduling: { mode: "replace", routine: { title: "三日ごと", rule: { kind: "after_completion", timezone: tz, anchor_on: tuesday, interval_days: 3 } } } }));
      expect(replaced.routine_id).not.toBe(oldRoutine);
      expect(replaced.refs.map(item => item.id)).toContain(oldRoutine);
      const after = await detail(owner, created.chore_id, tuesday);
      expect(after.current_routine).toMatchObject({ routine: { id: replaced.routine_id, title: "三日ごと", rule_kind: "after_completion", note: "", domains: [] }, next_candidate: tuesday });
      expect(after.routines).toHaveLength(2);
      expect(after.routines.find(item => item.routine.id === oldRoutine)).toMatchObject({ current: false, routine: { state: "paused", title: "旧ルール" }, last_completed_on: monday });
      expect(after.last_scheduled_completion?.task_id).toBe(first.task_id);
      expect((await household.listHistory(owner, { chore_id: created.chore_id })).items.map(item => item.id)).toEqual([first.task_id]);
      // A historical Routine keeps canonical generic behavior; its Tasks stay in history without moving the pointer.
      await tasks.resumeRoutine(owner, { operation_key: key(), routine_id: oldRoutine, resume_from: tuesday, expected_revisions: (await tasks.getRoutine(owner, oldRoutine, tuesday)).refs });
      const late = await materialize(owner, oldRoutine, tuesday);
      expect((await household.listHistory(owner, { chore_id: created.chore_id, status: "all" })).items.map(item => item.id).sort()).toEqual([first.task_id, late.task_id].sort());
      expect((await detail(owner, created.chore_id, tuesday)).chore.current_routine_id).toBe(replaced.routine_id);
      await tasks.retireRoutine(owner, { operation_key: key(), routine_id: replaced.routine_id, expected_revisions: (await tasks.getRoutine(owner, replaced.routine_id!, tuesday)).refs });
      const retiredView = await detail(owner, created.chore_id, tuesday);
      expect(retiredView.action_refs.record_materialize).toBeNull();
      expect(retiredView.current_routine).toMatchObject({ routine: { status: "cancelled" }, next_candidate: null });
      await household.correctChore(owner, correction(retiredView, { scheduling: { mode: "none" } }));
      const detached = await detail(owner, created.chore_id, tuesday);
      expect(detached).toMatchObject({ chore: { current_routine_id: null }, current_routine: null, routines_total_count: 2 });
      expect(detached.routines.map(item => item.routine.id).sort()).toEqual([oldRoutine, replaced.routine_id].sort());
      expect(detached.routines.every(item => !item.current)).toBe(true);
      const reattached = await household.correctChore(owner, correction(detached, { scheduling: { mode: "replace", routine: weekly("再開") } }));
      expect((await detail(owner, created.chore_id, tuesday)).routines).toHaveLength(3);
      expect(reattached.routine_id).not.toBeNull();
    });

    it("retires a definition only after its current Routine is paused, keeping pending Tasks, Products and generic resume", async () => {
      const owner = key(); await buy(owner, [line("洗剤R")]); const product = await productRef(owner, "洗剤R");
      const created = await chore(owner, { routine: weekly(), products: [product], expected_revisions: [product] });
      const pending = await materialize(owner, created.routine_id!);
      const view = await detail(owner, created.chore_id);
      await expect(household.retireChore(owner, { operation_key: key(), chore_id: created.chore_id, expected_revisions: view.action_refs.retire })).rejects.toMatchObject({ code: "routine_running" });
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: created.routine_id, paused_on: monday, expected_revisions: (await tasks.getRoutine(owner, created.routine_id!, monday)).refs });
      const paused = await detail(owner, created.chore_id);
      await expect(household.retireChore(owner, { operation_key: key(), chore_id: created.chore_id, expected_revisions: paused.action_refs.correct })).rejects.toMatchObject({ code: "revision_conflict" });
      const retired = await household.retireChore(owner, { operation_key: key(), chore_id: created.chore_id, expected_revisions: paused.action_refs.retire });
      const after = await detail(owner, created.chore_id);
      expect(after.chore).toMatchObject({ status: "cancelled", current_routine_id: created.routine_id, revision: paused.chore.revision + 1 });
      expect(byId(retired.refs)).toEqual(byId(after.action_refs.retire));
      expect((await tasks.getTask(owner, pending.task_id)).task).toMatchObject({ state: "todo", status: "active" });
      expect(after.products.map(item => item.id)).toEqual([product.id]);
      expect(after.current_routine?.pending_task?.id).toBe(pending.task_id);
      await expect(household.correctChore(owner, correction(after))).rejects.toMatchObject({ code: "household_conflict" });
      await expect(standalone(owner, created.chore_id)).rejects.toMatchObject({ code: "household_conflict" });
      await expect(household.retireChore(owner, { operation_key: key(), chore_id: created.chore_id, expected_revisions: after.action_refs.retire })).rejects.toMatchObject({ code: "household_conflict" });
      expect((await household.listChores(owner, { as_of: monday, status: "cancelled" })).items.map(item => item.chore.id)).toEqual([created.chore_id]);
      // Retirement is an action precondition, not a new rule blocking canonical Routine resume later.
      await tasks.resumeRoutine(owner, { operation_key: key(), routine_id: created.routine_id, resume_from: monday, expected_revisions: (await tasks.getRoutine(owner, created.routine_id!, monday)).refs });
      expect((await tasks.getRoutine(owner, created.routine_id!, monday)).routine.state).toBe("running");
    });

    it("records same-day ad hoc repetitions and extra performances without touching pending work or recurrence", async () => {
      const owner = key(), adHoc = await chore(owner, { name: "床拭き", location: "居間" });
      const a = await standalone(owner, adHoc.chore_id), b = await standalone(owner, adHoc.chore_id);
      expect(a.task_id).not.toBe(b.task_id);
      expect(a.task.task).toMatchObject({ state: "completed", completed_on: monday, routine_id: null, title: "掃除" });
      const adHocView = await detail(owner, adHoc.chore_id);
      expect(adHocView).toMatchObject({ history_total_count: 2, last_performed: { completed_on: monday, membership: "standalone" }, last_scheduled_completion: null });
      for (const target of [{ kind: "extra", task: taskContent() }, { kind: "materialize", as_of: monday }]) {
        await expect(household.record(owner, { operation_key: key(), chore_id: adHoc.chore_id, completed_on: monday, target, expected_revisions: adHocView.action_refs.record_standalone })).rejects.toMatchObject({ code: "household_unscheduled" });
      }
      const scheduled = await chore(owner, { routine: weekly() });
      const pending = await materialize(owner, scheduled.routine_id!);
      const before = await tasks.getRoutine(owner, scheduled.routine_id!, monday), view = await detail(owner, scheduled.chore_id);
      await expect(household.record(owner, { operation_key: key(), chore_id: scheduled.chore_id, completed_on: monday, target: { kind: "ad_hoc", task: taskContent() }, expected_revisions: view.action_refs.record_standalone })).rejects.toMatchObject({ code: "household_scheduled" });
      const extra = await standalone(owner, scheduled.chore_id, monday);
      expect(extra.task.task).toMatchObject({ routine_id: null, state: "completed", completed_on: monday });
      expect(extra.refs.map(item => item.type).sort()).toEqual(["household_chore", "task"]);
      expect(await tasks.getRoutine(owner, scheduled.routine_id!, monday)).toEqual(before);
      expect((await tasks.getTask(owner, pending.task_id)).task.state).toBe("todo");
      const afterExtra = await detail(owner, scheduled.chore_id);
      expect(afterExtra).toMatchObject({ last_performed: { task_id: extra.task_id, membership: "standalone" }, last_scheduled_completion: null, current_routine: { pending_task: { id: pending.task_id }, last_completion: null } });
      expect(afterExtra.action_refs.record_pending?.task_id).toBe(pending.task_id);
      const done = await occurrence(owner, scheduled.chore_id, pending.task_id, tuesday);
      expect(done.task.task).toMatchObject({ id: pending.task_id, state: "completed", occurrence_on: monday, completed_on: tuesday });
      expect(done.routine).toMatchObject({ routine: { id: scheduled.routine_id }, next_candidate: nextMonday, pending_task: null });
      expect(await detail(owner, scheduled.chore_id, tuesday)).toMatchObject({ last_scheduled_completion: { task_id: pending.task_id }, last_performed: { task_id: pending.task_id } });
      const other = await chore(owner, { name: "別の家事", routine: weekly("別") }), foreignPending = await materialize(owner, other.routine_id!);
      await expect(occurrence(owner, scheduled.chore_id, foreignPending.task_id)).rejects.toMatchObject({ code: "household_conflict" });
      await expect(occurrence(owner, scheduled.chore_id, a.task_id)).rejects.toMatchObject({ code: "household_conflict" });
      await expect(occurrence(owner, scheduled.chore_id, pending.task_id)).rejects.toMatchObject({ code: "planning_conflict" });
      expect((await tasks.getTask(owner, foreignPending.task_id)).task.state).toBe("todo");
    });

    it("reflects canonical postpone, skip, complete, reopen, correct and cancel immediately without a second ledger", async () => {
      const owner = key(), created = await chore(owner, { routine: weekly() }), routineId = created.routine_id!;
      const latest = async (id: string) => (await tasks.getTask(owner, id)).refs;
      const first = await materialize(owner, routineId);
      await tasks.postponeTask(owner, { operation_key: key(), task_id: first.task_id, intended_on: tuesday, expected_revisions: await latest(first.task_id) });
      expect((await household.listHistory(owner, { chore_id: created.chore_id })).items).toMatchObject([{ id: first.task_id, intended_on: tuesday, occurrence_on: monday, state: "todo", membership: "scheduled", history_on: monday }]);
      await tasks.skipTask(owner, { operation_key: key(), task_id: first.task_id, skipped_on: tuesday, expected_revisions: await latest(first.task_id) });
      expect((await detail(owner, created.chore_id, tuesday)).last_performed).toBeNull();
      expect((await household.listHistory(owner, { chore_id: created.chore_id, state: "skipped" })).items).toMatchObject([{ id: first.task_id, history_on: tuesday }]);
      const second = await materialize(owner, routineId, tuesday);
      const recorded = await occurrence(owner, created.chore_id, second.task_id, nextMonday, { activity: { action: "create", value: { title: "浴室を掃除", time: { kind: "duration", local_date: nextMonday, duration_minutes: 20 }, domains: [] } } });
      expect((await detail(owner, created.chore_id, nextMonday)).last_performed?.task_id).toBe(second.task_id);
      await tasks.reopenTask(owner, { operation_key: key(), task_id: second.task_id, expected_revisions: await latest(second.task_id) });
      expect((await detail(owner, created.chore_id, nextMonday)).last_performed).toBeNull();
      await tasks.completeTask(owner, { operation_key: key(), task_id: second.task_id, completed_on: nextMonday, expected_revisions: await latest(second.task_id) });
      const completed = await tasks.getTask(owner, second.task_id), value = completed.task;
      await tasks.correctTask(owner, { operation_key: key(), task_id: second.task_id, title: value.title, note: value.note, domains: value.domains, intended_on: value.intended_on, estimated_minutes: value.estimated_minutes, deadline: value.deadline, completed_on: "2026-10-27", expected_revisions: completed.refs });
      expect((await detail(owner, created.chore_id, nextMonday)).last_performed).toMatchObject({ task_id: second.task_id, completed_on: "2026-10-27" });
      await tasks.cancelTask(owner, { operation_key: key(), task_id: second.task_id, expected_revisions: await latest(second.task_id) });
      expect((await detail(owner, created.chore_id, nextMonday)).last_performed).toBeNull();
      expect((await household.listHistory(owner, { chore_id: created.chore_id })).items.map(item => item.id)).toEqual([first.task_id]);
      const all = await household.listHistory(owner, { chore_id: created.chore_id, status: "all" });
      expect(all.total_count).toBe(2);
      expect(all.items.find(item => item.id === second.task_id)).toMatchObject({ status: "cancelled", activities: [{ id: recorded.activity_id, status: "active" }] });
    });

    it("keeps pending work through a long pause and never manufactures missed occurrences on resume or GET", async () => {
      const owner = key(), created = await chore(owner, { routine: weekly() }), routineId = created.routine_id!;
      const pending = await materialize(owner, routineId);
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: routineId, paused_on: tuesday, expected_revisions: (await tasks.getRoutine(owner, routineId, tuesday)).refs });
      const tasksBefore = await count(owner, "tasks");
      const paused = await detail(owner, created.chore_id, "2027-02-01");
      expect(paused.current_routine).toMatchObject({ routine: { state: "paused" }, pending_task: { id: pending.task_id }, next_candidate: null });
      expect(paused.action_refs.record_materialize).toBeNull();
      await standalone(owner, created.chore_id, "2026-11-02");
      await occurrence(owner, created.chore_id, pending.task_id, "2026-11-03");
      await tasks.resumeRoutine(owner, { operation_key: key(), routine_id: routineId, resume_from: "2027-03-01", expected_revisions: (await tasks.getRoutine(owner, routineId, "2027-03-01")).refs });
      const resumed = await detail(owner, created.chore_id, "2027-03-01");
      expect(resumed.current_routine).toMatchObject({ routine: { state: "running" }, pending_task: null, next_candidate: "2027-03-01" });
      expect(await count(owner, "tasks")).toBe(tasksBefore + 1);
      expect((await household.listHistory(owner, { chore_id: created.chore_id, status: "all" })).total_count).toBe(2);
      const made = await household.record(owner, { operation_key: key(), chore_id: created.chore_id, completed_on: "2027-03-01", target: { kind: "materialize", as_of: "2027-03-01" }, expected_revisions: resumed.action_refs.record_materialize });
      expect(made.task.task).toMatchObject({ occurrence_on: "2027-03-01", state: "completed" });
      expect(await count(owner, "tasks")).toBe(tasksBefore + 2);
    });

    it("refuses an early materialize-and-complete before any write, completes due and overdue candidates, and still accepts extra", async () => {
      const owner = key(), created = await chore(owner, { routine: weekly() }), routineId = created.routine_id!;
      const view = await detail(owner, created.chore_id, tuesday), saved = await snapshot(owner), routineBefore = await tasks.getRoutine(owner, routineId, tuesday);
      const early = { operation_key: key(), chore_id: created.chore_id, completed_on: tuesday, target: { kind: "materialize", as_of: tuesday }, expected_revisions: view.action_refs.record_materialize };
      await expect(household.record(owner, early)).rejects.toMatchObject({ code: "candidate_not_due", status: 409 });
      expect(await snapshot(owner)).toEqual(saved);
      expect(await tasks.getRoutine(owner, routineId, tuesday)).toEqual(routineBefore);
      expect((await detail(owner, created.chore_id, tuesday)).chore.revision).toBe(view.chore.revision);
      expect((await store.query(owner, "SELECT 1 FROM lp2.operations WHERE owner_id=$1 AND operation_key=$2", [owner, early.operation_key])).rows).toEqual([]);
      expect((await standalone(owner, created.chore_id, tuesday)).task.task.routine_id).toBeNull();
      const due = await detail(owner, created.chore_id, monday);
      const made = await household.record(owner, { operation_key: key(), chore_id: created.chore_id, completed_on: monday, target: { kind: "materialize", as_of: monday }, expected_revisions: due.action_refs.record_materialize });
      expect(made.task.task).toMatchObject({ routine_id: routineId, occurrence_on: monday, completed_on: monday, state: "completed" });
      expect(made.routine?.next_candidate).toBe(nextMonday);
      const overdue = await detail(owner, created.chore_id, nextMonday);
      const late = await household.record(owner, { operation_key: key(), chore_id: created.chore_id, completed_on: "2026-10-28", target: { kind: "materialize", as_of: nextMonday }, expected_revisions: overdue.action_refs.record_materialize });
      expect(late.task.task).toMatchObject({ occurrence_on: nextMonday, completed_on: "2026-10-28" });
      await materialize(owner, routineId, "2026-10-29");
      const withPending = await detail(owner, created.chore_id, "2026-10-29");
      expect(withPending.action_refs.record_materialize).toBeNull();
      await expect(household.record(owner, { operation_key: key(), chore_id: created.chore_id, completed_on: "2026-11-09", target: { kind: "materialize", as_of: "2026-10-29" }, expected_revisions: [ref(withPending.chore), ...withPending.current_routine!.refs] })).rejects.toMatchObject({ code: "routine_pending" });
    });

    it("journals one operation, replays the original result after later edits, refuses changed content and requires the exact decision set", async () => {
      const owner = key(), created = await chore(owner, { routine: weekly() }), pending = await materialize(owner, created.routine_id!);
      const retained = await activities.createActivity(owner, { operation_key: key(), title: "前の記録", time: { kind: "unknown", local_date: monday }, domains: ["work"] });
      await tasks.setTaskActivities(owner, { operation_key: key(), task_id: pending.task_id, activities: retained.refs, expected_revisions: [...(await tasks.getTask(owner, pending.task_id)).refs, ...retained.refs] });
      const view = await detail(owner, created.chore_id), task = await tasks.getTask(owner, pending.task_id);
      const input = { operation_key: key(), chore_id: created.chore_id, completed_on: monday, target: { kind: "occurrence", task_id: pending.task_id }, activity: { action: "create", value: { title: "浴室を掃除", time: { kind: "interval", start: `${monday}T09:00:00+09:00`, end: `${monday}T09:30:00+09:00`, timezone: tz }, domains: ["exercise"] } }, expected_revisions: [ref(view.chore), ...task.refs] };
      const operations = await count(owner, "operations");
      await expect(household.record(owner, input)).rejects.toMatchObject({ code: "revision_conflict" });
      const exact = { ...input, expected_revisions: [...input.expected_revisions, ...retained.refs] };
      for (const expected_revisions of [[...exact.expected_revisions, exact.expected_revisions[0]], [...exact.expected_revisions, { type: "activity", id: key(), revision: 1 }], exact.expected_revisions.map(item => item.type === "household_chore" ? { ...item, revision: item.revision + 1 } : item), exact.expected_revisions.map(item => item.type === "routine" ? { ...item, type: "task" } : item)]) {
        await expect(household.record(owner, { ...exact, expected_revisions })).rejects.toMatchObject({ code: "revision_conflict" });
      }
      expect(await count(owner, "operations")).toBe(operations);
      const first = await household.record(owner, exact);
      expect(await count(owner, "operations")).toBe(operations + 1);
      const finalTask = await tasks.getTask(owner, pending.task_id), finalChore = await detail(owner, created.chore_id), made = await activities.getActivity(owner, first.activity_id!);
      expect(finalTask.activities.map(item => item.id).sort()).toEqual([retained.activity_id, first.activity_id].sort());
      expect(finalTask.task.revision).toBe(task.task.revision + 2);
      expect(finalChore.chore.revision).toBe(view.chore.revision + 1);
      expect(byId(first.refs)).toEqual(byId([ref(finalChore.chore), ...finalTask.refs, ...made.refs]));
      expect(made.activity).toMatchObject({ domains: ["exercise", "household"], activity_kind: "generic", time: { kind: "interval", minutes: 30 } });
      expect((await activities.getActivity(owner, retained.activity_id)).activity).toMatchObject({ domains: ["work"], revision: 1 });
      await tasks.reopenTask(owner, { operation_key: key(), task_id: pending.task_id, expected_revisions: finalTask.refs });
      expect(await household.record(owner, JSON.parse(JSON.stringify(exact)))).toEqual(first);
      expect(await count(owner, "operations")).toBe(operations + 2);
      await expect(household.record(owner, { ...exact, completed_on: tuesday })).rejects.toMatchObject({ code: "operation_conflict" });
      await expect(household.record(key(), { ...exact, operation_key: key() })).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(household.getChore(key(), created.chore_id, monday)).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(household.record(owner, { ...exact, operation_key: key(), owner_id: owner })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
    });

    it("restores chore, Task, Routine and Activity state after a failure following the actual outer journal insert", async () => {
      const owner = key(); await buy(owner, [line("洗剤F")]); const product = await productRef(owner, "洗剤F");
      const created = await chore(owner, { routine: weekly(), products: [product], expected_revisions: [product] }), pending = await materialize(owner, created.routine_id!);
      const shared = await activities.createActivity(owner, { operation_key: key(), title: "共有の活動", time: { kind: "duration", local_date: monday, duration_minutes: 15 }, domains: ["work"] });
      const beforeChore = await detail(owner, created.chore_id), beforeTask = await tasks.getTask(owner, pending.task_id), beforeRoutine = await tasks.getRoutine(owner, created.routine_id!, monday);
      const beforeActivity = await activities.getActivity(owner, shared.activity_id), saved = await snapshot(owner);
      let reached = false;
      const failing: Lp2Store = {
        initialize: () => store.initialize(), close: async () => undefined, read: (o, f) => store.read(o, f), query: (o, sql, values) => store.query(o, sql, values),
        transact: (o, f) => store.transact(o, tx => f({ query: async (sql, values) => {
          const result = await tx.query(sql, values);
          if (sql.startsWith("INSERT INTO lp2.operations")) { reached = true; throw new Error("failure after outer journal insert"); }
          return result;
        } } as SqlConnection)),
      };
      const input = { operation_key: key(), chore_id: created.chore_id, completed_on: monday, target: { kind: "occurrence", task_id: pending.task_id }, activity: { action: "existing", activity: shared.refs[0] }, products: [product], expected_revisions: [ref(beforeChore.chore), ...beforeTask.refs, ...shared.refs, product] };
      await expect(new Lp2HouseholdService(failing).record(owner, input)).rejects.toThrow("failure after outer journal insert");
      expect(reached).toBe(true);
      expect(await detail(owner, created.chore_id)).toEqual(beforeChore);
      expect(await tasks.getTask(owner, pending.task_id)).toEqual(beforeTask);
      expect(await tasks.getRoutine(owner, created.routine_id!, monday)).toEqual(beforeRoutine);
      expect(await activities.getActivity(owner, shared.activity_id)).toEqual(beforeActivity);
      expect(await snapshot(owner)).toEqual(saved);
      expect((await store.query(owner, "SELECT 1 FROM lp2.operations WHERE owner_id=$1 AND operation_key=$2", [owner, input.operation_key])).rows).toEqual([]);
      reached = false;
      await expect(new Lp2HouseholdService(failing).createChore(owner, { operation_key: key(), name: "失敗", routine: weekly(), products: [product], expected_revisions: [product] })).rejects.toThrow("failure after outer journal insert");
      expect(reached).toBe(true);
      expect(await snapshot(owner)).toEqual(saved);
      const done = await household.record(owner, input);
      expect((await activities.getActivity(owner, shared.activity_id)).activity).toMatchObject({ title: "共有の活動", domains: ["household", "work"], time: { kind: "duration", duration_minutes: 15 }, revision: 2 });
      expect((await household.listHistory(owner, { chore_id: created.chore_id })).items[0]).toMatchObject({ id: done.task_id, products: [{ id: product.id }], activities: [{ id: shared.activity_id }] });
    });

    it("keeps Activity optional and honest, counts a shared Activity once and links only explicit active consumables", async () => {
      const owner = key();
      await buy(owner, Array.from({ length: 105 }, (_, n) => line(`消耗品${String(n).padStart(3, "0")}`)));
      await buy(owner, [line("掃除機", "durable")]);
      const firstPage = await products.listProducts(owner, { limit: 100 });
      expect(firstPage).toMatchObject({ total: 106, has_more: true });
      const all = [...firstPage.items, ...(await products.listProducts(owner, { limit: 100, cursor: firstPage.next_cursor })).items];
      const beyond = all.find(item => item.product_kind !== "durable" && !firstPage.items.some(seen => seen.id === item.id))!;
      const durable = all.find(item => item.product_kind === "durable")!;
      const created = await chore(owner, { name: "台所", location: "台所" });
      const money = await Promise.all(moneyTables.map(table => count(owner, table)));
      const latest = async () => (await detail(owner, created.chore_id)).action_refs.record_standalone;
      const plain = await standalone(owner, created.chore_id, monday, { products: [beyond.ref], expected_revisions: [...await latest(), beyond.ref] });
      expect(plain).toMatchObject({ activity_id: null, task: { activities: [] } });
      expect(await count(owner, "activities")).toBe(0);
      for (const time of [{ kind: "duration", local_date: "2026-10-18", duration_minutes: 40 }, { kind: "unknown", local_date: monday }]) {
        const made = await standalone(owner, created.chore_id, monday, { activity: { action: "create", value: { title: "台所の片付け", time, domains: [] } } });
        expect((await activities.getActivity(owner, made.activity_id!)).activity).toMatchObject({ time, domains: ["household"] });
      }
      const shared = await activities.createActivity(owner, { operation_key: key(), title: "まとめて掃除", time: { kind: "interval", start: `${tuesday}T10:00:00+09:00`, end: `${tuesday}T10:30:00+09:00`, timezone: tz }, domains: ["exercise"] });
      const one = await standalone(owner, created.chore_id, tuesday, { activity: { action: "existing", activity: shared.refs[0] }, expected_revisions: [...await latest(), ...shared.refs] });
      const sharedNow = await activities.getActivity(owner, shared.activity_id);
      await standalone(owner, created.chore_id, tuesday, { activity: { action: "existing", activity: sharedNow.refs[0] }, expected_revisions: [...await latest(), ...sharedNow.refs] });
      expect(one.activity_id).toBe(shared.activity_id);
      expect((await activities.getActivity(owner, shared.activity_id)).activity).toMatchObject({ title: "まとめて掃除", domains: ["exercise", "household"], time: { start: `${tuesday}T10:00:00+09:00`, minutes: 30 }, revision: 2 });
      expect((await activities.timeSummary(owner, { from: tuesday, to: tuesday, tz })).totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 30 });
      expect(await Promise.all(moneyTables.map(table => count(owner, table)))).toEqual(money);
      const history = await household.listHistory(owner, { chore_id: created.chore_id, limit: 100 });
      expect(history.items.find(item => item.id === plain.task_id)?.products).toMatchObject([{ id: beyond.id, product_kind: "material" }]);
      await expect(standalone(owner, created.chore_id, monday, { products: [durable.ref], expected_revisions: [...await latest(), durable.ref] })).rejects.toMatchObject({ code: "household_conflict" });
      const foreignOwner = key(); await buy(foreignOwner, [line("他人の洗剤")]); const foreign = await productRef(foreignOwner, "他人の洗剤");
      await expect(standalone(owner, created.chore_id, monday, { products: [foreign], expected_revisions: [...await latest(), foreign] })).rejects.toMatchObject({ code: "not_found", status: 404 });
      const kept = all.find(item => item.product_kind !== "durable" && item.id !== beyond.id)!;
      const withDefault = await household.createChore(owner, { operation_key: key(), name: "洗面所", products: [kept.ref], expected_revisions: [kept.ref] });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, kept.id]));
      const cancelled = (await products.getProduct(owner, kept.id)).ref;
      await expect(standalone(owner, created.chore_id, monday, { products: [cancelled], expected_revisions: [...await latest(), cancelled] })).rejects.toMatchObject({ code: "household_conflict" });
      await expect(household.createChore(owner, { operation_key: key(), name: "新規", products: [cancelled], expected_revisions: [cancelled] })).rejects.toMatchObject({ code: "household_conflict" });
      const defaults = await detail(owner, withDefault.chore_id);
      expect(defaults.products).toMatchObject([{ id: kept.id, status: "cancelled" }]);
      await household.correctChore(owner, correction(defaults, { name: "洗面所の掃除" }));
      expect((await detail(owner, withDefault.chore_id)).products).toMatchObject([{ id: kept.id, status: "cancelled" }]);
      const before = await snapshot(owner);
      for (const extra of [{ products: [{ ...beyond.ref, quantity: 1 }] }, { quantity: 2 }, { consumption: [{ product_id: beyond.id, amount: 1 }] }, { stocktake: true }, { products: [beyond.ref, beyond.ref] }]) {
        await expect(standalone(owner, created.chore_id, monday, extra)).rejects.toMatchObject({ status: 422 });
      }
      expect(await snapshot(owner)).toEqual(before);
      expect(await count(owner, "household_task_product_links")).toBe(1);
    }, 60000);

    it("pages more than one hundred distinct locations and the chore list with full totals and bound cursors", async () => {
      const owner = key();
      for (let n = 0; n < 105; n++) await household.createChore(owner, { operation_key: key(), name: `家事${String(n).padStart(3, "0")}`, location: `場所${String(n).padStart(3, "0")}` });
      await household.createChore(owner, { operation_key: key(), name: "重複場所", location: "場所000" });
      const retired = await household.createChore(owner, { operation_key: key(), name: "終了", location: "物置" });
      await household.retireChore(owner, { operation_key: key(), chore_id: retired.chore_id, expected_revisions: retired.refs });
      const first = await household.listLocations(owner, { limit: 100 });
      expect(first).toMatchObject({ total_count: 105, has_more: true }); expect(first.items).toHaveLength(100);
      const second = await household.listLocations(owner, { limit: 100, cursor: first.next_cursor });
      expect(second).toMatchObject({ total_count: 105, has_more: false, next_cursor: null });
      const names = [...first.items, ...second.items].map(item => item.location);
      expect(new Set(names).size).toBe(105); expect(names).toEqual([...names].sort());
      expect([...first.items, ...second.items].find(item => item.location === "場所000")?.chore_count).toBe(2);
      expect(names).not.toContain("物置");
      expect((await household.listLocations(owner, { q: "場所10" })).total_count).toBe(5);
      await expect(household.listLocations(owner, { q: "場所", cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(household.listLocations(key(), { cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(household.listLocations(owner, { cursor: "not-a-cursor" })).rejects.toMatchObject({ code: "invalid_cursor" });
      const page = await household.listChores(owner, { as_of: monday, limit: 100 });
      expect(page).toMatchObject({ total_count: 106, has_more: true });
      const rest = await household.listChores(owner, { as_of: monday, limit: 100, cursor: page.next_cursor });
      const chores = [...page.items, ...rest.items];
      expect(new Set(chores.map(item => item.chore.id)).size).toBe(106); expect(rest.has_more).toBe(false);
      await expect(household.listChores(owner, { as_of: tuesday, limit: 100, cursor: page.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      expect((await household.listChores(owner, { as_of: monday, location: "場所000" })).items.map(item => item.chore.name).sort()).toEqual(["家事000", "重複場所"]);
      expect((await household.listChores(owner, { as_of: monday, status: "all", scheduling: "none" })).total_count).toBe(107);
      expect((await household.listChores(owner, { as_of: monday, q: "終了", status: "cancelled" })).items).toMatchObject([{ chore: { id: retired.chore_id, status: "cancelled" }, current_routine: null, product_count: 0 }]);
      const scheduled = await chore(owner, { name: "定期", routine: weekly() });
      expect((await household.listChores(owner, { as_of: monday, scheduling: "running" })).items).toMatchObject([{ chore: { id: scheduled.chore_id }, current_routine: { id: scheduled.routine_id, next_candidate: monday, pending_task_id: null } }]);
    }, 60000);

    it("unions standalone and current/past scheduled history once per Task with complete totals and continuation", async () => {
      const owner = key(), created = await chore(owner, { routine: weekly() }), oldRoutine = created.routine_id!;
      const standaloneIds: string[] = [];
      for (const day of ["2026-10-01", "2026-10-02", "2026-10-03"]) standaloneIds.push((await standalone(owner, created.chore_id, day)).task_id);
      const scheduled = await household.record(owner, { operation_key: key(), chore_id: created.chore_id, completed_on: monday, target: { kind: "materialize", as_of: monday }, expected_revisions: (await detail(owner, created.chore_id)).action_refs.record_materialize });
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: oldRoutine, paused_on: monday, expected_revisions: (await tasks.getRoutine(owner, oldRoutine, monday)).refs });
      const replaced = await household.correctChore(owner, correction(await detail(owner, created.chore_id), { scheduling: { mode: "replace", routine: { title: "二日ごと", rule: { kind: "after_completion", timezone: tz, anchor_on: tuesday, interval_days: 2 } } } }));
      const skipped = await materialize(owner, replaced.routine_id!, tuesday);
      await tasks.skipTask(owner, { operation_key: key(), task_id: skipped.task_id, skipped_on: "2026-10-21", expected_revisions: (await tasks.getTask(owner, skipped.task_id)).refs });
      await tasks.cancelTask(owner, { operation_key: key(), task_id: standaloneIds[1], expected_revisions: (await tasks.getTask(owner, standaloneIds[1])).refs });
      const seen: string[] = [];
      let cursor: string | null | undefined;
      do {
        const page = await household.listHistory(owner, { chore_id: created.chore_id, status: "all", limit: 2, ...(cursor ? { cursor } : {}) });
        expect(page.total_count).toBe(5);
        seen.push(...page.items.map(item => item.id)); cursor = page.next_cursor;
      } while (cursor);
      expect(seen).toEqual([skipped.task_id, scheduled.task_id, standaloneIds[2], standaloneIds[1], standaloneIds[0]]);
      expect((await household.listHistory(owner, { chore_id: created.chore_id })).total_count).toBe(4);
      expect((await household.listHistory(owner, { chore_id: created.chore_id, status: "all", membership: "scheduled" })).items.map(item => item.id)).toEqual([skipped.task_id, scheduled.task_id]);
      expect((await household.listHistory(owner, { chore_id: created.chore_id, status: "all", membership: "standalone" })).total_count).toBe(3);
      expect((await household.listHistory(owner, { chore_id: created.chore_id, from: "2026-10-02", to: monday, status: "all" })).items.map(item => item.id)).toEqual([scheduled.task_id, standaloneIds[2], standaloneIds[1]]);
      const firstPage = await household.listHistory(owner, { chore_id: created.chore_id, status: "all", limit: 1 });
      await expect(household.listHistory(owner, { chore_id: created.chore_id, status: "active", limit: 1, cursor: firstPage.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(household.listHistory(key(), { chore_id: created.chore_id })).rejects.toMatchObject({ code: "not_found" });
      await expect(household.listHistory(owner, { chore_id: created.chore_id, from: tuesday, to: monday })).rejects.toMatchObject({ status: 422 });
      expect((await detail(owner, created.chore_id, tuesday)).history_total_count).toBe(5);
    });

    it("refuses direct SQL corruption of memberships, pointers, types and history, settling it inside a Command", async () => {
      const owner = key(); await buy(owner, [line("洗剤D"), line("机", "durable")]);
      const consumable = await productRef(owner, "洗剤D"), durable = await productRef(owner, "机");
      const a = await chore(owner, { routine: weekly(), products: [consumable], expected_revisions: [consumable] }), b = await chore(owner, { name: "別の家事", routine: weekly("別") });
      const scheduledTask = await materialize(owner, a.routine_id!);
      const loose = await tasks.createTask(owner, { operation_key: key(), title: "家事でないタスク" });
      const adHoc = await household.createChore(owner, { operation_key: key(), name: "単発" }), performed = await standalone(owner, adHoc.chore_id);
      const saved = await snapshot(owner);
      const refusals: [string, unknown[], string][] = [
        ["INSERT INTO lp2.household_task_links(owner_id,chore_id,task_id) VALUES($1,$2,$3)", [owner, a.chore_id, scheduledTask.task_id], "23514"],
        ["UPDATE lp2.household_chores SET current_routine_id=$3 WHERE owner_id=$1 AND id=$2", [owner, a.chore_id, b.routine_id], "23503"],
        ["UPDATE lp2.household_chores SET current_routine_id=$3 WHERE owner_id=$1 AND id=$2", [owner, adHoc.chore_id, key()], "23503"],
        ["INSERT INTO lp2.household_chore_routines(owner_id,chore_id,routine_id) VALUES($1,$2,$3)", [owner, b.chore_id, a.routine_id], "23505"],
        ["INSERT INTO lp2.household_chore_routines(owner_id,chore_id,routine_id) VALUES($1,$2,$3)", [owner, adHoc.chore_id, loose.task_id], "23503"],
        ["INSERT INTO lp2.household_chores(owner_id,id,name,note) VALUES($1,$2,'偽物','')", [owner, loose.task_id], "23514"],
        ["INSERT INTO lp2.household_task_product_links(owner_id,task_id,product_id) VALUES($1,$2,$3)", [owner, loose.task_id, consumable.id], "23514"],
        ["INSERT INTO lp2.household_product_links(owner_id,chore_id,product_id) VALUES($1,$2,$3)", [owner, adHoc.chore_id, durable.id], "23514"],
        ["INSERT INTO lp2.household_task_product_links(owner_id,task_id,product_id) VALUES($1,$2,$3)", [owner, performed.task_id, durable.id], "23514"],
        ["INSERT INTO lp2.household_task_links(owner_id,chore_id,task_id) VALUES($1,$2,$3)", [owner, b.chore_id, performed.task_id], "23505"],
        ["DELETE FROM lp2.household_task_links WHERE owner_id=$1 AND task_id=$2", [owner, performed.task_id], "23514"],
        ["UPDATE lp2.household_chore_routines SET routine_id=$3 WHERE owner_id=$1 AND chore_id=$2", [owner, a.chore_id, b.routine_id], "23514"],
        ["UPDATE lp2.records SET status='deleted' WHERE owner_id=$1 AND id=$2", [owner, adHoc.chore_id], "23514"],
        ["UPDATE lp2.tasks SET routine_id=$3,occurrence_on='2026-12-07' WHERE owner_id=$1 AND id=$2", [owner, performed.task_id, a.routine_id], "23514"],
        ["UPDATE lp2.products SET product_kind='durable' WHERE owner_id=$1 AND id=$2", [owner, consumable.id], "23514"],
      ];
      for (const [text, values, code] of refusals) await expect(store.transact(owner, tx => tx.query(text, values)), text).rejects.toMatchObject({ code });
      expect(await snapshot(owner)).toEqual(saved);
      for (const [text, values] of [refusals[0], refusals[10]]) {
        await expect(runCommand(store, owner, requestLabels["household.record"], { operation_key: key() }, tx => tx.query(text, values))).rejects.toMatchObject({ code: "household_conflict", status: 409 });
      }
      expect(await snapshot(owner)).toEqual(saved);
    });

    it("round-trips current and historical associations, memberships, provenance and operations, and refuses malformed bundles atomically", async () => {
      const owner = key(), purchase = await buy(owner, [line("洗剤X"), line("布X")]);
      const detergent = await productRef(owner, "洗剤X"), cloth = await productRef(owner, "布X");
      const main = await chore(owner, { routine: weekly("旧"), products: [detergent, cloth], expected_revisions: [detergent, cloth] }), oldRoutine = main.routine_id!;
      const recordInput = { operation_key: key(), chore_id: main.chore_id, completed_on: monday, target: { kind: "materialize", as_of: monday }, products: [cloth], expected_revisions: [...(await detail(owner, main.chore_id)).action_refs.record_materialize!, cloth] };
      const scheduledResult = await household.record(owner, recordInput);
      await tasks.pauseRoutine(owner, { operation_key: key(), routine_id: oldRoutine, paused_on: tuesday, expected_revisions: (await tasks.getRoutine(owner, oldRoutine, tuesday)).refs });
      await household.correctChore(owner, correction(await detail(owner, main.chore_id), { scheduling: { mode: "replace", routine: weekly("新") } }));
      const extra = await standalone(owner, main.chore_id, tuesday, { products: [detergent], expected_revisions: [...(await detail(owner, main.chore_id)).action_refs.record_standalone, detergent] });
      const mistaken = await standalone(owner, main.chore_id, tuesday);
      await tasks.cancelTask(owner, { operation_key: key(), task_id: mistaken.task_id, expected_revisions: (await tasks.getTask(owner, mistaken.task_id)).refs });
      const retired = await chore(owner, { name: "退役" });
      await household.retireChore(owner, { operation_key: key(), chore_id: retired.chore_id, expected_revisions: retired.refs });
      const loose = await tasks.createTask(owner, { operation_key: key(), title: "家事でないタスク" });
      // Cancel the owning purchase first: active purchase lines cannot reference a cancelled Product in recovery.
      await purchases.cancelPurchase(owner, { operation_key: key(), purchase_id: purchase.purchase_id, expected_revisions: (await purchases.getPurchase(owner, purchase.purchase_id)).refs });
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, detergent.id]));
      const connection = key(), source = key();
      await store.transact(owner, async tx => {
        for (const [id, type] of [[connection, "source_connection"], [source, "source_item"]]) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [owner, id, type]);
        await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name) VALUES($1,$2,'Synthetic household fixture')", [owner, connection]);
        await tx.query("INSERT INTO lp2.source_items(owner_id,id,connection_id,content_hash,raw_text,state) VALUES($1,$2,$3,'fixture','Household evidence','applied')", [owner, source, connection]);
        await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=$2", [owner, main.chore_id, source]);
      });
      const beforeMain = await detail(owner, main.chore_id, tuesday), beforeRetired = await detail(owner, retired.chore_id, tuesday);
      const beforeHistory = await household.listHistory(owner, { chore_id: main.chore_id, status: "all" });
      expect(beforeMain.chore.source_item_id).toBe(source);
      expect(beforeMain.routines.map(item => item.current).sort()).toEqual([false, true]);
      expect(beforeMain.products).toMatchObject([{ id: cloth.id < detergent.id ? cloth.id : detergent.id }, { id: cloth.id < detergent.id ? detergent.id : cloth.id }]);
      const bundle = await exportLp2(store, owner);
      expect(bundle.schema_version).toBe(25);
      expect(bundle.tables.household_chore_routines).toHaveLength(2);
      expect(bundle.tables.household_task_links).toHaveLength(2);
      expect(bundle.tables.household_task_product_links).toHaveLength(2);
      const destination = key(); await restoreLp2(store, destination, bundle, owner);
      expect(await detail(destination, main.chore_id, tuesday)).toEqual(beforeMain);
      expect(await detail(destination, retired.chore_id, tuesday)).toEqual(beforeRetired);
      expect(await household.listHistory(destination, { chore_id: main.chore_id, status: "all" })).toEqual(beforeHistory);
      expect(await household.record(destination, recordInput)).toEqual(scheduledResult);
      expect((await exportLp2(store, destination)).tables.operations).toEqual(bundle.tables.operations.map(row => ({ ...row, owner_id: destination })));
      type Bundle = typeof bundle;
      const variants: [string, (copy: Bundle) => void, string][] = [
        ["older export version", copy => { (copy as { schema_version: number }).schema_version = 15; }, "invalid_recovery_bundle"],
        ["future record type", copy => { copy.tables.records.find(row => row.id === main.chore_id)!.record_type = "household_room" as never; }, "invalid_recovery_bundle"],
        ["wrong chore record type", copy => { copy.tables.records.find(row => row.id === retired.chore_id)!.record_type = "task"; }, "invalid_recovery_facts"],
        ["duplicate association", copy => { copy.tables.household_chore_routines.push({ ...copy.tables.household_chore_routines[0] }); }, "invalid_recovery_facts"],
        ["Routine shared by two chores", copy => { copy.tables.household_chore_routines.push({ owner_id: owner, chore_id: retired.chore_id, routine_id: oldRoutine }); }, "invalid_recovery_facts"],
        ["mismatched current association", copy => { copy.tables.household_chores.find(row => row.id === retired.chore_id)!.current_routine_id = oldRoutine; }, "invalid_recovery_facts"],
        ["unassociated current pointer", copy => { copy.tables.household_chores.find(row => row.id === main.chore_id)!.current_routine_id = key(); }, "invalid_recovery_facts"],
        ["scheduled explicit membership", copy => { copy.tables.household_task_links.push({ owner_id: owner, chore_id: main.chore_id, task_id: scheduledResult.task_id }); }, "invalid_recovery_facts"],
        ["duplicate explicit membership", copy => { copy.tables.household_task_links.push({ owner_id: owner, chore_id: retired.chore_id, task_id: extra.task_id }); }, "invalid_recovery_facts"],
        ["wrong Product type", copy => { copy.tables.household_product_links[0].product_id = extra.task_id; }, "invalid_recovery_facts"],
        ["dangling performance Product", copy => { copy.tables.household_task_product_links[0].product_id = key(); }, "invalid_recovery_facts"],
        ["non-member performance Product", copy => { copy.tables.household_task_product_links.push({ owner_id: owner, task_id: loose.task_id, product_id: cloth.id }); }, "invalid_recovery_facts"],
        ["foreign owner membership", copy => { copy.tables.household_task_links[0].owner_id = "someone-else"; }, "invalid_recovery_facts"],
      ];
      for (const [label, mutate, code] of variants) {
        const copy = structuredClone(bundle), target = key(); mutate(copy);
        await expect(restoreLp2(store, target, copy, owner), label).rejects.toMatchObject({ code, status: 422 });
        expect(await snapshot(target), label).toEqual(tables.map(() => 0));
      }
    }, 20000);

    it("validates a whole consumable set in one owner-bound read with unchanged exact-ref, duplicate, durable and retained-cancelled rules", async () => {
      const owner = key(); await buy(owner, [line("洗剤M1"), line("洗剤M2"), line("洗剤M3"), line("机M", "durable")]);
      const [a, b, c, desk] = await Promise.all(["洗剤M1", "洗剤M2", "洗剤M3", "机M"].map(productName => productRef(owner, productName)));
      const create = (products: RecordRef[]) => household.createChore(owner, { operation_key: key(), name: "セット", products, expected_revisions: products });
      const saved = await snapshot(owner);
      await expect(create([a, b, { type: "product", id: key(), revision: 1 }, c])).rejects.toMatchObject({ code: "not_found", status: 404 });
      const foreignOwner = key(); await buy(foreignOwner, [line("他人の洗剤M")]);
      await expect(create([a, await productRef(foreignOwner, "他人の洗剤M"), c])).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(create([a, { ...b, revision: b.revision + 1 }, c])).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(create([a, desk, c])).rejects.toMatchObject({ code: "household_conflict" });
      await expect(create([a, b, a])).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      expect(await snapshot(owner)).toEqual(saved);
      const made = await create([c, a, b]);
      expect((await detail(owner, made.chore_id)).products.map(product => product.id)).toEqual([a.id, b.id, c.id].sort());
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, b.id]));
      const after = await detail(owner, made.chore_id), cancelled = ref(after.products.find(product => product.id === b.id)!);
      // A retained cancelled target stays in the set; it cannot start a new relationship.
      await household.correctChore(owner, correction(after, { name: "セットの掃除" }));
      expect((await detail(owner, made.chore_id)).products.map(product => [product.id, product.status])).toEqual([a, b, c].map(item => [item.id, item.id === b.id ? "cancelled" : "active"]).sort());
      await expect(create([a, cancelled])).rejects.toMatchObject({ code: "household_conflict" });
    });

    it("stores names and locations trimmed exactly like ECMAScript trim in direct SQL and restore, keeping internal Japanese spaces", async () => {
      const owner = key();
      // The 25 ECMAScript trim characters plus near misses that trim keeps (ZWSP, MVS, NEL, WJ).
      const candidates = ["\t", "\n", "\v", "\f", "\r", " ", " ", " ", ...Array.from({ length: 11 }, (_, n) => String.fromCharCode(0x2000 + n)), " ", " ", " ", " ", "　", "﻿", "​", "᠎", "\u0085", "⁠"];
      expect(candidates.filter(c => `${c}x${c}`.trim() === "x")).toHaveLength(25);
      const direct = (choreName: string, location: string | null) => store.transact(owner, async tx => {
        const id = key();
        await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'household_chore')", [owner, id]);
        await tx.query("INSERT INTO lp2.household_chores(owner_id,id,name,note,location) VALUES($1,$2,$3,'',$4)", [owner, id, choreName, location]);
        return id;
      });
      let kept = 0;
      for (const c of candidates) {
        const trimmed = `${c}x${c}`.trim() === "x";
        for (const [choreName, location] of [[`${c}名前`, null], [`名前${c}`, null], ["名前", `${c}場所`], ["名前", `場所${c}`]]) {
          if (trimmed) await expect(direct(choreName!, location), JSON.stringify([choreName, location])).rejects.toMatchObject({ code: "23514" });
          else { await direct(choreName!, location); kept++; }
        }
      }
      expect(kept).toBe(16);
      expect(await direct("浴室　掃除", "２階　洗面所")).toBeTruthy();
      const created = await household.createChore(owner, { operation_key: key(), name: "　 浴室　の掃除　", location: "﻿２階　洗面所 " });
      const view = await detail(owner, created.chore_id);
      expect(view.chore).toMatchObject({ name: "浴室　の掃除", location: "２階　洗面所" });
      const bundle = await exportLp2(store, owner);
      expect(bundle.tables.household_chores).toHaveLength(18);
      const destination = key(); await restoreLp2(store, destination, bundle, owner);
      expect(await detail(destination, created.chore_id)).toEqual(view);
      for (const [label, mutate] of [
        ["trailing ideographic space", (row: { name: string; location: string | null }) => { row.name = `${row.name}　`; }],
        ["leading ideographic space location", (row: { name: string; location: string | null }) => { row.location = `　${row.location}`; }],
        ["trailing BOM", (row: { name: string; location: string | null }) => { row.name = `${row.name}﻿`; }],
      ] as const) {
        const copy = structuredClone(bundle), target = key();
        mutate(copy.tables.household_chores.find(row => row.id === created.chore_id)!);
        await expect(restoreLp2(store, target, copy, owner), label).rejects.toMatchObject({ code: "invalid_recovery_bundle", status: 422 });
        expect(await snapshot(target), label).toEqual(tables.map(() => 0));
      }
    }, 20000);

    if (name.includes("PostgreSQL")) {
      it("serializes simultaneous replay and competing corrections without duplicate canonical rows", async () => {
        const owner = key(), created = await chore(owner), view = await detail(owner, created.chore_id);
        const input = { operation_key: key(), chore_id: created.chore_id, completed_on: monday, target: { kind: "ad_hoc", task: taskContent() }, expected_revisions: view.action_refs.record_standalone };
        const repeated = await Promise.all(Array.from({ length: 4 }, () => household.record(owner, input)));
        expect(repeated.every(result => result.task_id === repeated[0].task_id)).toBe(true);
        expect(await count(owner, "household_task_links")).toBe(1);
        const latest = await detail(owner, created.chore_id);
        const competing = await Promise.allSettled([1, 2].map(n => household.correctChore(owner, correction(latest, { name: `競合${n}` }))));
        expect(competing.filter(result => result.status === "fulfilled")).toHaveLength(1);
        expect((competing.find(result => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "revision_conflict" });
      });
    }
  });
}

suite("household embedded typed store", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("household real PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));
