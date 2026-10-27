import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HouseholdChoreListItem, HouseholdHistoryItem } from "../../src/contracts/lp2-household";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2HouseholdService } from "../../src/lp2/household";
import { registerRecord } from "../../src/lp2/kernel";
import { Lp2ProductService } from "../../src/lp2/products";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store, RecordRef, SqlConnection } from "../../src/lp2/types";

const key = () => randomUUID();
const tz = "Asia/Tokyo";
const monday = "2026-10-19";
const pad = (n: number, width = 3) => String(n).padStart(width, "0");
const weeklyRule = (weekdays: number[]) => ({ kind: "weekly", timezone: tz, anchor_on: "2026-10-05", weekdays });
const afterRule = (interval_days: number, anchor_on: string) => ({ kind: "after_completion", timezone: tz, anchor_on, interval_days });
const routineContent = (title: string, rule: unknown) => ({ title, note: "", domains: ["household"], rule });
const line = (name: string) => ({ name, unit: "個", product_kind: "material", quantity: null, amount: 100, domains: [] });
const byDesc = (a: string, b: string) => a < b ? 1 : a > b ? -1 : 0;
const choreKeys = ["certainty", "current_routine_id", "id", "location", "name", "note", "revision", "source_item_id", "status", "type"];

/**
 * A pass-through spy: owner, read-only snapshot and transaction behavior stay the real store's; it only counts
 * the statements a Query issues. Counts are statement bounds, not timings on any particular hardware.
 */
function counted(store: Lp2Store) {
  const log: string[] = [];
  const wrap = (tx: SqlConnection): SqlConnection => ({ query: <T extends object>(sql: string, values?: unknown[]) => { log.push(sql); return tx.query<T>(sql, values); } });
  const spy: Lp2Store = {
    initialize: () => store.initialize(), close: async () => undefined,
    transact: (owner, work) => store.transact(owner, tx => work(wrap(tx))),
    read: (owner, work) => store.read(owner, tx => work(wrap(tx))),
    query: <T extends object>(owner: string, sql: string, values?: unknown[]) => store.read(owner, tx => wrap(tx).query<T>(sql, values)),
  };
  const statements = async <T>(work: () => Promise<T>) => { log.length = 0; const result = await work(); return { result, count: log.length }; };
  return { spy, statements };
}

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, household: Lp2HouseholdService, spied: Lp2HouseholdService, statements: ReturnType<typeof counted>["statements"];
    let tasks: Lp2TaskService, activities: Lp2ActivityService, purchases: Lp2Service, products: Lp2ProductService;
    beforeAll(async () => {
      store = factory(); await store.initialize();
      const counter = counted(store);
      household = new Lp2HouseholdService(store); spied = new Lp2HouseholdService(counter.spy); statements = counter.statements;
      tasks = new Lp2TaskService(store); activities = new Lp2ActivityService(store); purchases = new Lp2Service(store); products = new Lp2ProductService(store);
    }, 120000);
    afterAll(async () => { await store?.close(); });

    // Fixture writers: canonical Routine/Task/Activity transaction helpers plus typed Household rows, all in one transaction.
    const insertChore = async (tx: SqlConnection, owner: string, choreName: string, location: string | null) => {
      const id = await registerRecord(tx, owner, "household_chore");
      await tx.query("INSERT INTO lp2.household_chores(owner_id,id,name,note,location,current_routine_id) VALUES($1,$2,$3,'',$4,NULL)", [owner, id, choreName, location]);
      return id;
    };
    const associate = async (tx: SqlConnection, owner: string, choreId: string, rule: unknown, title: string, current: boolean) => {
      const routine = await tasks.createRoutineInTransaction(tx, owner, routineContent(title, rule));
      await tx.query("INSERT INTO lp2.household_chore_routines(owner_id,chore_id,routine_id) VALUES($1,$2,$3)", [owner, choreId, routine.routine_id]);
      if (current) await tx.query("UPDATE lp2.household_chores SET current_routine_id=$3 WHERE owner_id=$1 AND id=$2", [owner, choreId, routine.routine_id]);
      return routine;
    };
    /** Materializes and optionally completes; returns the Task and the Routine's latest ref. */
    const occurrence = async (tx: SqlConnection, owner: string, routine: { routine_id: string; refs: RecordRef[] }, asOf: string, completedOn?: string) => {
      const made = await tasks.materializeNextInTransaction(tx, owner, { routine_id: routine.routine_id, expected_revisions: routine.refs, as_of: asOf });
      const refs = completedOn ? (await tasks.completeTaskInTransaction(tx, owner, { task_id: made.task_id, expected_revisions: made.refs, completed_on: completedOn })).refs : made.refs;
      return { task_id: made.task_id, occurrence_on: made.occurrence_on as string, routine: { routine_id: routine.routine_id, refs: refs.filter(ref => ref.type === "routine") } };
    };
    const standalone = async (tx: SqlConnection, owner: string, choreId: string, title: string) => {
      const made = await tasks.createTaskInTransaction(tx, owner, { title, domains: ["household"] });
      await tx.query("INSERT INTO lp2.household_task_links(owner_id,chore_id,task_id) VALUES($1,$2,$3)", [owner, choreId, made.task_id]);
      return made;
    };
    const complete = (tx: SqlConnection, owner: string, made: { task_id: string; refs: RecordRef[] }, on: string) => tasks.completeTaskInTransaction(tx, owner, { task_id: made.task_id, expected_revisions: made.refs, completed_on: on });
    const cancel = (tx: SqlConnection, owner: string, id: string) => tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, id]);
    const sourceItem = async (tx: SqlConnection, owner: string) => {
      const connection = key(), source = key();
      for (const [id, type] of [[connection, "source_connection"], [source, "source_item"]]) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [owner, id, type]);
      await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name) VALUES($1,$2,'Synthetic household fixture')", [owner, connection]);
      await tx.query("INSERT INTO lp2.source_items(owner_id,id,connection_id,content_hash,raw_text,state) VALUES($1,$2,$3,'fixture','Household evidence','applied')", [owner, source, connection]);
      return source;
    };
    const consumables = async (owner: string) => {
      await purchases.createPurchase(owner, { operation_key: key(), title: "購入", purchased_on: "2026-10-01", lines: [line("洗剤S"), line("スポンジS"), line("布S")] });
      return (await products.listProducts(owner, { limit: 100 })).items.map(item => item.id).sort();
    };

    it("lists a page of 6 or 100 chores in the same constant statements with exact enrichment, totals and continuation", async () => {
      const owner = key(), productIds = await consumables(owner), count = 103;
      const expected = new Map<string, { name: string; location: string | null; products: number; last: string | null; pending: string | null; routine: string | null; source: string | null }>();
      await store.transact(owner, async tx => {
        const source = await sourceItem(tx, owner);
        for (let i = 0; i < count; i++) {
          const choreName = `家事${pad(i)}`, location = i % 2 ? `場所${i % 9}` : null, id = await insertChore(tx, owner, choreName, location), completions: string[] = [];
          let routine: string | null = null, pending: string | null = null;
          if (i % 10 === 1) {
            // A past association whose later scheduled completion still counts for the chore.
            const old = await associate(tx, owner, id, weeklyRule([1]), `旧${i}`, false);
            await occurrence(tx, owner, old, "2026-10-12", "2026-10-18"); completions.push("2026-10-18");
          }
          if (i % 5 !== 0) {
            const current = await associate(tx, owner, id, i % 2 ? weeklyRule([1]) : afterRule(3, "2026-10-05"), `定期${i}`, true);
            routine = current.routine_id;
            if (i % 3 === 0) pending = (await occurrence(tx, owner, current, "2026-10-05")).task_id;
            if (i % 3 === 1) { await occurrence(tx, owner, current, "2026-10-05", "2026-10-06"); completions.push("2026-10-06"); }
          }
          if (i % 7 === 0) { const on = `2026-10-${pad(10 + (i % 9), 2)}`; await complete(tx, owner, await standalone(tx, owner, id, `単発${i}`), on); completions.push(on); }
          // A cancelled completion is never a performance.
          if (i % 11 === 0) { const made = await standalone(tx, owner, id, `取消${i}`); await complete(tx, owner, made, "2026-10-30"); await cancel(tx, owner, made.task_id); }
          for (const product of productIds.slice(0, i % 4)) await tx.query("INSERT INTO lp2.household_product_links(owner_id,chore_id,product_id) VALUES($1,$2,$3)", [owner, id, product]);
          if (i % 13 === 0) await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=$2", [owner, id, source]);
          expected.set(id, { name: choreName, location, products: i % 4, last: completions.sort().at(-1) ?? null, pending, routine, source: i % 13 === 0 ? source : null });
        }
      });
      const order = [...expected].sort(([, a], [, b]) => a.name < b.name ? -1 : 1).map(([id]) => id);
      const small = await statements(() => spied.listChores(owner, { as_of: monday, limit: 6 }));
      const large = await statements(() => spied.listChores(owner, { as_of: monday, limit: 100 }));
      expect(small.result.items).toHaveLength(6); expect(large.result.items).toHaveLength(100);
      expect(small.count).toBe(large.count);
      // 8 before the Routine schedule template and upcoming occurrences joined the shared projection (2026-10-27): two set queries, not per row.
      expect(large.count).toBeLessThanOrEqual(10);
      expect(large.result).toStrictEqual(await household.listChores(owner, { as_of: monday, limit: 100 }));
      const pages = async (limit: number) => {
        const items: HouseholdChoreListItem[] = [];
        let cursor: string | null = null, guard = 0;
        do {
          const page: Awaited<ReturnType<Lp2HouseholdService["listChores"]>> = await household.listChores(owner, { as_of: monday, limit, ...(cursor ? { cursor } : {}) });
          expect(page.total_count).toBe(count);
          expect(page.has_more).toBe(page.next_cursor !== null);
          items.push(...page.items); cursor = page.next_cursor;
        } while (cursor && ++guard < 50);
        return items;
      };
      const bySix = await pages(6), byHundred = await pages(100);
      expect(bySix.map(item => item.chore.id)).toEqual(order);
      expect(bySix).toStrictEqual(byHundred);
      expect(byHundred.slice(0, 100)).toStrictEqual(large.result.items);
      for (const item of byHundred) {
        const want = expected.get(item.chore.id)!;
        expect(Object.keys(item.chore).sort()).toEqual(choreKeys);
        expect(item.chore).toMatchObject({ type: "household_chore", name: want.name, location: want.location, note: "", current_routine_id: want.routine, revision: 1, status: "active", source_item_id: want.source });
        expect(item.product_count, want.name).toBe(want.products);
        expect(item.last_performed_on, want.name).toBe(want.last);
        if (!want.routine) { expect(item.current_routine).toBeNull(); continue; }
        // The summary agrees with the single canonical Routine read.
        const view = await tasks.getRoutine(owner, want.routine, monday);
        expect(view.pending_task?.id ?? null).toBe(want.pending);
        expect(item.current_routine).toStrictEqual({ id: view.routine.id, title: view.routine.title, state: view.routine.state, status: view.routine.status, revision: view.routine.revision, rule_kind: view.routine.rule_kind, next_candidate: view.next_candidate, pending_task_id: want.pending });
        expect(item.current_routine!.next_candidate === null).toBe(want.pending !== null);
      }
    }, 120000);

    it("pages more than 100 actual history Tasks with all links in the same constant statements and full continuation", async () => {
      const owner = key(), productIds = await consumables(owner);
      const membership = new Map<string, "standalone" | "scheduled">(), linkedProducts = new Map<string, string[]>(), cancelled = new Set<string>();
      let choreId = "", source = "";
      await store.transact(owner, async tx => {
        source = await sourceItem(tx, owner);
        choreId = await insertChore(tx, owner, "履歴の多い家事", null);
        // Default links to every Product: the detail read then supplies an independent Product DTO oracle.
        for (const product of productIds) await tx.query("INSERT INTO lp2.household_product_links(owner_id,chore_id,product_id) VALUES($1,$2,$3)", [owner, choreId, product]);
        // A daily chain: each occurrence is completed on its own date before the next is materialized.
        const routine = await associate(tx, owner, choreId, afterRule(1, "2026-06-01"), "毎日", true);
        let routineRefs: RecordRef[] = routine.refs;
        for (let n = 0; n < 60; n++) {
          const made = await tasks.materializeNextInTransaction(tx, owner, { routine_id: routine.routine_id, expected_revisions: routineRefs, as_of: "2026-06-01" });
          routineRefs = (await complete(tx, owner, made, made.occurrence_on as string)).refs.filter(ref => ref.type === "routine");
          membership.set(made.task_id, "scheduled");
        }
        for (let n = 0; n < 70; n++) {
          let made: { task_id: string; refs: RecordRef[] } = await standalone(tx, owner, choreId, `単発${pad(n)}`);
          if (n % 10 === 0) {
            const activity = await activities.createInTransaction(tx, owner, { title: `活動${n}`, time: { kind: "duration", local_date: "2026-08-01", duration_minutes: 10 }, domains: [] });
            made = { task_id: made.task_id, refs: (await tasks.setTaskActivitiesInTransaction(tx, owner, { task_id: made.task_id, activities: activity.refs, expected_revisions: [...made.refs, ...activity.refs] })).refs };
            if (n === 20) await cancel(tx, owner, activity.activity_id);
          }
          if (n % 17 === 3) await tx.query("UPDATE lp2.tasks SET state='skipped',skipped_on=$3 WHERE owner_id=$1 AND id=$2", [owner, made.task_id, `2026-08-${pad(1 + (n % 28), 2)}`]);
          else if (n % 23 !== 5) await complete(tx, owner, made, `2026-08-${pad(1 + (n % 28), 2)}`);
          membership.set(made.task_id, "standalone");
          if (n === 30) await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=$2", [owner, made.task_id, source]);
        }
        let k = 0;
        for (const taskId of membership.keys()) {
          if (k % 7 === 0) { const linked = productIds.slice(0, 1 + (k % 3)); linkedProducts.set(taskId, linked); for (const product of linked) await tx.query("INSERT INTO lp2.household_task_product_links(owner_id,task_id,product_id) VALUES($1,$2,$3)", [owner, taskId, product]); }
          // Cancelled Tasks keep every Activity and Product link.
          if (k % 19 === 0 || k === 70) { await cancel(tx, owner, taskId); cancelled.add(taskId); }
          k++;
        }
      });
      expect(membership.size).toBe(130);
      const productDto = new Map((await household.getChore(owner, choreId, monday)).products.map(product => [product.id, product]));
      expect(productDto.size).toBe(3);
      const expectedItems = new Map<string, HouseholdHistoryItem>();
      for (const [id, kind] of membership) {
        const detail = await tasks.getTask(owner, id), { deadline: _deadline, ...task } = detail.task;
        const historyOn = task.completed_on ?? task.skipped_on ?? task.occurrence_on ?? task.intended_on;
        expectedItems.set(id, { ...task, membership: kind, history_on: historyOn, activities: detail.activities, products: (linkedProducts.get(id) ?? []).map(product => productDto.get(product)!) });
      }
      const order = [...expectedItems.values()].sort((a, b) => byDesc(a.history_on ?? "", b.history_on ?? "") || byDesc(a.id, b.id)).map(item => item.id);
      const small = await statements(() => spied.listHistory(owner, { chore_id: choreId, status: "all", limit: 6 }));
      const large = await statements(() => spied.listHistory(owner, { chore_id: choreId, status: "all", limit: 100 }));
      expect(small.result.items).toHaveLength(6); expect(large.result.items).toHaveLength(100);
      expect(small.count).toBe(large.count);
      expect(large.count).toBeLessThanOrEqual(5);
      expect(large.result).toStrictEqual(await household.listHistory(owner, { chore_id: choreId, status: "all", limit: 100 }));
      for (const [status, total] of [["all", 130], ["active", 130 - cancelled.size]] as const) {
        const items: HouseholdHistoryItem[] = [];
        let cursor: string | null = null, guard = 0;
        do {
          const page: Awaited<ReturnType<Lp2HouseholdService["listHistory"]>> = await household.listHistory(owner, { chore_id: choreId, status, limit: 100, ...(cursor ? { cursor } : {}) });
          expect(page.total_count).toBe(total);
          items.push(...page.items); cursor = page.next_cursor;
        } while (cursor && ++guard < 10);
        expect(items.map(item => item.id)).toEqual(order.filter(id => status === "all" || !cancelled.has(id)));
        for (const item of items) expect(item).toStrictEqual(expectedItems.get(item.id));
      }
      const all = [...expectedItems.values()];
      expect(all.filter(item => item.history_on === null)).toHaveLength(3);
      expect(all.filter(item => item.activities.length > 0 && cancelled.has(item.id)).length).toBeGreaterThan(0);
      expect(all.some(item => item.activities.some(activity => activity.status === "cancelled"))).toBe(true);
      expect(all.filter(item => item.products.length > 0 && cancelled.has(item.id)).length).toBeGreaterThan(0);
      expect(all.filter(item => item.source_item_id === source)).toHaveLength(1);
    }, 120000);

    it("reads a detail with 100 current and past Routine associations in the statements of one, in a deterministic order", async () => {
      const owner = key(), routines: { id: string; minute: number }[] = [], completed: string[] = [];
      let busy = "", single = "", current = "";
      await store.transact(owner, async tx => {
        busy = await insertChore(tx, owner, "履歴の長い家事", null);
        for (let r = 0; r < 100; r++) {
          const last = r === 99, routine = await associate(tx, owner, busy, r % 2 ? afterRule(1 + (r % 5), "2026-10-05") : weeklyRule([r % 7]), `ルール${pad(r)}`, last);
          // Pairs share a creation time, so the id tie-break is exercised too.
          const minute = Math.floor(r / 2);
          await tx.query("UPDATE lp2.records SET created_at=$3::timestamptz WHERE owner_id=$1 AND id=$2", [owner, routine.routine_id, new Date(Date.UTC(2026, 0, 1) + minute * 60000).toISOString()]);
          routines.push({ id: routine.routine_id, minute });
          if (last) { current = routine.routine_id; continue; }
          if (r % 4 === 0) await occurrence(tx, owner, routine, "2026-10-05");
          if (r % 4 === 1) completed.push((await occurrence(tx, owner, routine, "2026-10-05", "2026-10-12")).task_id);
          if (r % 6 === 2) await tx.query("UPDATE lp2.routines SET state='paused',paused_on='2026-10-10' WHERE owner_id=$1 AND id=$2", [owner, routine.routine_id]);
          if (r % 9 === 4) await cancel(tx, owner, routine.routine_id);
        }
        single = await insertChore(tx, owner, "一つだけの家事", null);
        await associate(tx, owner, single, weeklyRule([1]), "唯一", true);
      });
      const many = await statements(() => spied.getChore(owner, busy, monday)), one = await statements(() => spied.getChore(owner, single, monday));
      expect(many.count).toBe(one.count);
      // Same two Routine schedule set queries as the list (2026-10-27).
      expect(many.count).toBeLessThanOrEqual(12);
      const detail = many.result;
      expect(detail).toStrictEqual(await household.getChore(owner, busy, monday));
      expect(detail).toMatchObject({ routines_total_count: 100, history_total_count: 50 });
      const past = routines.filter(routine => routine.id !== current).sort((a, b) => b.minute - a.minute || byDesc(a.id, b.id)).map(routine => routine.id);
      expect(detail.routines.map(item => item.routine.id)).toEqual([current, ...past]);
      expect(detail.routines.map(item => item.current)).toEqual([true, ...past.map(() => false)]);
      for (const association of detail.routines) {
        const view = await tasks.getRoutine(owner, association.routine.id, monday);
        expect(association).toStrictEqual({ routine: view.routine, current: association.routine.id === current, pending_task_id: view.pending_task?.id ?? null, last_completed_on: view.last_completion?.completed_on ?? null });
      }
      expect(detail.current_routine).toStrictEqual(await tasks.getRoutine(owner, current, monday));
      expect(detail.routines.filter(item => item.pending_task_id !== null)).toHaveLength(25);
      expect(detail.routines.filter(item => item.routine.status === "cancelled").length).toBeGreaterThan(0);
      expect(detail.routines.filter(item => item.routine.state === "paused").length).toBeGreaterThan(0);
      // Equal completion dates fall back to the highest Task id.
      expect(detail.last_scheduled_completion).toMatchObject({ task_id: [...completed].sort(byDesc)[0], completed_on: "2026-10-12", membership: "scheduled" });
      expect(detail.action_refs.record_materialize).toEqual([{ type: "household_chore", id: busy, revision: 1 }, { type: "routine", id: current, revision: 1 }]);
    }, 120000);
  });
}

suite("household query scaling embedded typed store", () => new EmbeddedLp2Store());
const pgUrl = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (pgUrl) suite("household query scaling real PostgreSQL", () => new PgLp2Store(new Pool({ connectionString: pgUrl, max: 4 })));
