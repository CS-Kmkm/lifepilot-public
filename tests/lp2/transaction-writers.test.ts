import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { requestLabels, runCommand } from "../../src/lp2/kernel";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

const date = "2026-10-16";
const plan = () => ({ title: "Walk", time: { kind: "date", local_date: date, estimated_minutes: 30 }, domains: ["exercise"] });
const actual = () => ({ title: "Walk", time: { kind: "duration", local_date: date, duration_minutes: 20 }, domains: ["exercise"] });
const count = async (store: Lp2Store, owner: string, table: string) => Number((await store.query<{ n: string | number }>(owner, `SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store;
    let activities: Lp2ActivityService;
    let schedules: Lp2ScheduleService;
    beforeAll(async () => {
      store = factory();
      await store.initialize();
      activities = new Lp2ActivityService(store);
      schedules = new Lp2ScheduleService(store);
    }, 60_000);
    afterAll(async () => { await store?.close(); });

    it("composes plan and actual under one outer operation, with replay and key conflict", async () => {
      const owner = randomUUID();
      const input = { operation_key: randomUUID(), purpose: "plan-and-actual" };
      const compose = (request: typeof input) => runCommand(store, owner, requestLabels["schedule.create"], request, async tx => {
        const scheduled = await schedules.createInTransaction(tx, owner, plan());
        const recorded = await activities.recordFromScheduleInTransaction(tx, owner, { schedule: scheduled.refs[0], changes: { duration_minutes: 20 } });
        expect((await schedules.getInTransaction(tx, owner, scheduled.schedule_id)).actual.recorded_count).toBe(1);
        expect((await activities.getInTransaction(tx, owner, recorded.activity_id)).activity.schedules).toMatchObject([{ id: scheduled.schedule_id }]);
        return { scheduled, recorded };
      });
      const first = await compose(input);
      expect(await compose(input)).toEqual(first);
      expect(await count(store, owner, "operations")).toBe(1);
      expect(await count(store, owner, "schedules")).toBe(1);
      expect(await count(store, owner, "activities")).toBe(1);
      expect(await count(store, owner, "schedule_activity_links")).toBe(1);
      await expect(compose({ ...input, purpose: "changed" })).rejects.toMatchObject({ code: "operation_conflict", status: 409 });
      const intruder = randomUUID();
      await expect(store.read(intruder, tx => schedules.getInTransaction(tx, intruder, first.scheduled.schedule_id))).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(store.read(intruder, tx => activities.getInTransaction(tx, intruder, first.recorded.activity_id))).rejects.toMatchObject({ code: "not_found", status: 404 });
    });

    it("rolls both unjournaled writers back when the outer transaction fails", async () => {
      const owner = randomUUID();
      await expect(store.transact(owner, async tx => {
        const scheduled = await schedules.createInTransaction(tx, owner, plan());
        await activities.recordFromScheduleInTransaction(tx, owner, { schedule: scheduled.refs[0] });
        throw new Error("abort outer command");
      })).rejects.toThrow("abort outer command");
      for (const table of ["records", "schedules", "activities", "schedule_activity_links", "domain_assignments", "operations"]) expect(await count(store, owner, table)).toBe(0);
    });

    it("shares correction/cancellation revision checks and writes no inner operation", async () => {
      const owner = randomUUID();
      await store.transact(owner, async tx => {
        const scheduled = await schedules.createInTransaction(tx, owner, plan());
        const recorded = await activities.createInTransaction(tx, owner, actual());
        const correctedPlan = await schedules.correctInTransaction(tx, owner, { ...plan(), title: "Long walk", schedule_id: scheduled.schedule_id, expected_revisions: scheduled.refs });
        const correctedActual = await activities.correctInTransaction(tx, owner, { ...actual(), title: "Short walk", activity_kind: "generic", activity_id: recorded.activity_id, expected_revisions: recorded.refs });
        await expect(schedules.cancelInTransaction(tx, owner, { schedule_id: scheduled.schedule_id, expected_revisions: scheduled.refs })).rejects.toMatchObject({ code: "revision_conflict" });
        await expect(activities.cancelInTransaction(tx, owner, { activity_id: recorded.activity_id, expected_revisions: recorded.refs })).rejects.toMatchObject({ code: "revision_conflict" });
        const cancelledPlan = await schedules.cancelInTransaction(tx, owner, { schedule_id: scheduled.schedule_id, expected_revisions: correctedPlan.refs });
        const cancelledActual = await activities.cancelInTransaction(tx, owner, { activity_id: recorded.activity_id, expected_revisions: correctedActual.refs });
        expect((await schedules.getInTransaction(tx, owner, scheduled.schedule_id)).refs).toEqual(cancelledPlan.refs);
        expect((await activities.getInTransaction(tx, owner, recorded.activity_id)).refs).toEqual(cancelledActual.refs);
      });
      expect(await count(store, owner, "operations")).toBe(0);
      expect(await count(store, owner, "records")).toBe(2);
    });

    it("strictly excludes operation keys and unknown fields at transaction entry", async () => {
      const owner = randomUUID();
      await store.transact(owner, async tx => {
        await expect(schedules.createInTransaction(tx, owner, { ...plan(), operation_key: randomUUID() })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
        await expect(activities.createInTransaction(tx, owner, { ...actual(), task_id: randomUUID() })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
        await expect(activities.recordFromScheduleInTransaction(tx, owner, { schedule: { type: "schedule", id: randomUUID(), revision: 1 }, changes: { completed_at: date } })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      });
      expect(await count(store, owner, "records")).toBe(0);
    });
  });
}

suite("LP2 embedded transaction writers", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL transaction writers", () => new PgLp2Store(new Pool({ connectionString: url, options: "-c timezone=America/Los_Angeles" })));
