import { randomUUID as key } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { requestHash } from "../../src/lp2/kernel";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { localWallMinute } from "../../src/lp2/routine-schedules";
import { Lp2ScheduleService } from "../../src/lp2/schedule";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { Lp2TaskService } from "../../src/lp2/tasks";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";

/** 2026-10-27 decisions (.ai/tasks/routine-schedules.md): four weeks of occurrences; only future unused ones are recreated or cancelled. */
const zone = "Asia/Tokyo";
// Monday 2093-03-02 09:00 in Tokyo; the Routine repeats on Monday, Wednesday and Friday at 07:00 for 30 minutes.
const now = new Date("2093-03-02T09:00:00+09:00");
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const weekly = (weekdays = [1, 3, 5], anchor_on = "2093-03-02", timezone = zone) => ({ kind: "weekly", timezone, anchor_on, weekdays });
const template = (start_time = "07:00", duration_minutes = 30, occupancy = "reserved") => ({ start_time, duration_minutes, occupancy });
const minute = (iso: string) => Date.parse(iso) / 60_000;
const mmdd = (date: Date) => date.toISOString().slice(0, 10);

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store;
    beforeAll(async () => { store = factory(); await store.initialize(); }, 120_000);
    afterAll(async () => { await store?.close(); });
    const tasks = (at = now) => new Lp2TaskService(store, { now: () => at });
    type Occurrence = { schedule_id: string; occurrence_on: string; status: string; revision: number; start: string; end: string; occupancy: string };
    const occurrences = async (owner: string, routine: string, status = "active") => (await store.query<Occurrence>(owner, `SELECT l.schedule_id,to_char(l.occurrence_on,'YYYY-MM-DD') AS occurrence_on,r.status,r.revision,s.start_at::text AS start,s.end_at::text AS "end",s.occupancy
      FROM lp2.routine_schedules l JOIN lp2.schedules s ON s.owner_id=l.owner_id AND s.id=l.schedule_id JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
      WHERE l.owner_id=$1 AND l.routine_id=$2 AND ($3='all' OR r.status=$3) ORDER BY l.occurrence_on,l.schedule_id`, [owner, routine, status])).rows;
    const routineRef = async (owner: string, id: string): Promise<RecordRef> => {
      const row = (await store.query<{ revision: number }>(owner, "SELECT revision FROM lp2.records WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
      return { type: "routine", id, revision: Number(row.revision) };
    };
    const create = (owner: string, extra: object = {}, at = now) => tasks(at).createRoutine(owner, { operation_key: key(), title: "朝の運動", rule: weekly(), domains: ["exercise"], schedule: template(), ...extra });
    const correct = async (owner: string, id: string, extra: object, at = now) => tasks(at).correctRoutine(owner, { operation_key: key(), routine_id: id, expected_revisions: [await routineRef(owner, id)], title: "朝の運動", note: "", rule: weekly(), domains: ["exercise"], ...extra });

    it("creates the next four weeks of occurrences as Schedules of the Routine's kind, and an extend run twice adds nothing", async () => {
      const owner = key(), made = await create(owner);
      const rows = await occurrences(owner, made.routine_id);
      // Monday 03-02 07:00 has already started at 09:00; then Wed, Fri and Mon of the next four weeks up to 03-29.
      expect(rows.map(r => r.occurrence_on)).toEqual(["2093-03-04", "2093-03-06", "2093-03-09", "2093-03-11", "2093-03-13", "2093-03-16", "2093-03-18", "2093-03-20", "2093-03-23", "2093-03-25", "2093-03-27"]);
      const first = await new Lp2ScheduleService(store).getSchedule(owner, rows[0].schedule_id);
      expect(first.schedule).toMatchObject({ title: "朝の運動", occupancy: "reserved", domains: ["exercise"], planned_minutes: 30 });
      expect(minute(rows[0].start)).toBe(minute("2093-03-04T07:00:00+09:00"));
      expect((await tasks().extendSchedules(owner, { operation_key: key() })).created).toBe(0);
      // A week later the horizon moves and the extend adds the new days only.
      expect((await tasks(later(7 * 1440)).extendSchedules(owner, { operation_key: key() })).created).toBe(3);
      // A background template creates non-occupying Schedules that count no planned minutes.
      const quiet = await create(owner, { title: "勤務", schedule: template("09:00", 540, "background") });
      const work = await new Lp2ScheduleService(store).getSchedule(owner, (await occurrences(owner, quiet.routine_id))[0].schedule_id);
      expect(work.schedule).toMatchObject({ occupancy: "background", planned_minutes: null });
      // A protected template creates protected slots, which reserved occurrences can be noticed against.
      const rest = await create(owner, { title: "休息を守る", schedule: template("06:45", 60, "protected") });
      const slot = (await occurrences(owner, rest.routine_id))[0];
      expect(slot.occupancy).toBe("protected");
      const overlapping = await new Lp2ScheduleService(store).getSchedule(owner, rows[0].schedule_id);
      expect(overlapping.protected_overlaps.map(o => o.ref.id)).toContain(slot.schedule_id);
      expect(overlapping.schedule.routine).toMatchObject({ ref: { type: "routine", id: made.routine_id }, occurrence_on: "2093-03-04" });
    });

    it("keeps occurrences on a note-only correction, and on a time change recreates only the future unused ones", async () => {
      const owner = key(), made = await create(owner);
      const before = await occurrences(owner, made.routine_id);
      await correct(owner, made.routine_id, { note: "メモだけ" });
      expect((await occurrences(owner, made.routine_id)).map(r => r.schedule_id)).toEqual(before.map(r => r.schedule_id));
      // One occurrence is recorded from, one corrected by the person: both are used and stay.
      const schedules = new Lp2ScheduleService(store), activities = new Lp2ActivityService(store);
      const recorded = await schedules.getSchedule(owner, before[0].schedule_id);
      await activities.recordFromSchedule(owner, { operation_key: key(), schedule: recorded.refs[0], changes: {} });
      const edited = await schedules.getSchedule(owner, before[1].schedule_id);
      await schedules.correctSchedule(owner, { operation_key: key(), schedule_id: before[1].schedule_id, expected_revisions: edited.refs, title: "朝の運動（軽め）", time: { kind: "interval", start: "2093-03-06T07:30:00+09:00", end: "2093-03-06T08:00:00+09:00", timezone: zone }, domains: ["exercise"] });
      await correct(owner, made.routine_id, { schedule: template("06:30", 45) });
      const after = await occurrences(owner, made.routine_id);
      expect(after.find(r => r.occurrence_on === "2093-03-04")!.schedule_id).toBe(before[0].schedule_id);
      expect(after.find(r => r.occurrence_on === "2093-03-06")!.schedule_id).toBe(before[1].schedule_id);
      const moved = after.find(r => r.occurrence_on === "2093-03-09")!;
      expect(moved.schedule_id).not.toBe(before[2].schedule_id);
      expect(minute(moved.start)).toBe(minute("2093-03-09T06:30:00+09:00"));
      expect(minute(moved.end) - minute(moved.start)).toBe(45);
      // Never two active occurrences on a date; the replaced ones stay as cancelled history.
      expect(new Set(after.map(r => r.occurrence_on)).size).toBe(after.length);
      expect((await occurrences(owner, made.routine_id, "cancelled")).map(r => r.schedule_id)).toContain(before[2].schedule_id);
    });

    it("never remakes an occurrence the person cancelled, reads one corrected to a date plan, and refuses a kept template on an after-completion rule", async () => {
      const owner = key(), made = await create(owner), schedules = new Lp2ScheduleService(store);
      const rows = await occurrences(owner, made.routine_id);
      // The person cancels one occurrence and corrects another to a date plan.
      const gone = await schedules.getSchedule(owner, rows[2].schedule_id);
      await schedules.cancelSchedule(owner, { operation_key: key(), schedule_id: rows[2].schedule_id, expected_revisions: gone.refs });
      const dated = await schedules.getSchedule(owner, rows[3].schedule_id);
      await schedules.correctSchedule(owner, { operation_key: key(), schedule_id: rows[3].schedule_id, expected_revisions: dated.refs, title: "朝の運動", time: { kind: "date", local_date: rows[3].occurrence_on, estimated_minutes: null }, domains: ["exercise"] });
      // A day later the horizon gains Monday 03-30 only; the cancelled date is not made again.
      expect((await tasks(later(1440)).extendSchedules(owner, { operation_key: key() })).created).toBe(1);
      expect((await occurrences(owner, made.routine_id)).at(-1)!.occurrence_on).toBe("2093-03-30");
      expect((await occurrences(owner, made.routine_id)).map(r => r.occurrence_on)).not.toContain(rows[2].occurrence_on);
      const detail = await tasks().getRoutine(owner, made.routine_id, "2093-03-02");
      expect(detail.occurrences.find(o => o.ref.id === rows[3].schedule_id)).toMatchObject({ start: null, end: null, timezone: null });
      // An automatic cancellation (a time change) does not block its date: the new time is made there.
      await correct(owner, made.routine_id, { schedule: template("06:00") });
      expect((await occurrences(owner, made.routine_id)).some(r => r.occurrence_on === rows[4].occurrence_on)).toBe(true);
      expect((await occurrences(owner, made.routine_id)).map(r => r.occurrence_on)).not.toContain(rows[2].occurrence_on);
      // Omitting the schedule keeps the template, which an after-completion rule cannot have.
      await expect(correct(owner, made.routine_id, { rule: { kind: "after_completion", timezone: zone, anchor_on: "2093-03-02", interval_days: 7 } })).rejects.toMatchObject({ code: "invalid_routine", status: 422 });
      await correct(owner, made.routine_id, { rule: { kind: "after_completion", timezone: zone, anchor_on: "2093-03-02", interval_days: 7 }, schedule: null });
    });

    it("pausing cancels the future unused occurrences, resuming recreates them from the resume date, and retiring cancels them", async () => {
      const owner = key(), made = await create(owner);
      const t = tasks();
      await t.pauseRoutine(owner, { operation_key: key(), routine_id: made.routine_id, expected_revisions: [await routineRef(owner, made.routine_id)], paused_on: "2093-03-02" });
      expect(await occurrences(owner, made.routine_id)).toEqual([]);
      expect((await t.extendSchedules(owner, { operation_key: key() })).created).toBe(0);
      await t.resumeRoutine(owner, { operation_key: key(), routine_id: made.routine_id, expected_revisions: [await routineRef(owner, made.routine_id)], resume_from: "2093-03-16" });
      expect((await occurrences(owner, made.routine_id))[0].occurrence_on).toBe("2093-03-16");
      await t.retireRoutine(owner, { operation_key: key(), routine_id: made.routine_id, expected_revisions: [await routineRef(owner, made.routine_id)] });
      expect(await occurrences(owner, made.routine_id)).toEqual([]);
    });

    it("crosses midnight, resolves a DST gap forward, and refuses a template on an after-completion Routine", async () => {
      const owner = key(), late = await create(owner, { title: "夜の見直し", schedule: template("23:30", 60) });
      const row = (await occurrences(owner, late.routine_id))[0];
      expect(minute(row.end) - minute(row.start)).toBe(60);
      expect(mmdd(new Date(Date.parse(row.end) + 9 * 3_600_000))).not.toBe(row.occurrence_on);
      // 2026-03-08 02:30 does not exist in New York: it becomes 03:30 EDT (07:30Z). 01:30 on 2026-11-01 happens twice: the first.
      expect(localWallMinute("2026-03-08", 150, "America/New_York")).toBe(minute("2026-03-08T07:30:00Z"));
      expect(localWallMinute("2026-11-01", 90, "America/New_York")).toBe(minute("2026-11-01T05:30:00Z"));
      expect(localWallMinute("2026-07-01", 420, zone)).toBe(minute("2026-06-30T22:00:00Z"));
      await expect(tasks().createRoutine(owner, { operation_key: key(), title: "掃除", rule: { kind: "after_completion", timezone: zone, anchor_on: "2093-03-02", interval_days: 7 }, schedule: template() }))
        .rejects.toMatchObject({ code: "invalid_routine", status: 422 });
    });

    it("keeps the request of a Routine Command without a schedule, and round-trips occurrences through export and restore", async () => {
      const owner = key();
      const body = { operation_key: key(), title: "読書", rule: weekly([2]), domains: [] };
      await tasks().createRoutine(owner, body);
      const stored = (await store.query<{ request_hash: string }>(owner, "SELECT request_hash FROM lp2.operations WHERE owner_id=$1 AND operation_key=$2", [owner, body.operation_key])).rows[0];
      const legacy = { ...body, note: "", rule: { ...body.rule, weekdays: [2] } };
      expect(stored.request_hash).toBe(requestHash("routine.create", legacy));
      const made = await create(owner);
      const bundle = await exportLp2(store, owner), destination = key();
      await restoreLp2(store, destination, bundle, owner);
      expect((await occurrences(destination, made.routine_id)).map(r => r.schedule_id)).toEqual((await occurrences(owner, made.routine_id)).map(r => r.schedule_id));
      const twice = structuredClone(bundle);
      const dup = twice.tables.routine_schedules[0];
      twice.tables.routine_schedules.push({ ...dup, schedule_id: twice.tables.routine_schedules[1].schedule_id });
      await expect(restoreLp2(store, key(), twice, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
    });
  });
}
suite("LP2 embedded routine schedules", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL routine schedules", () => new PgLp2Store(new Pool({ connectionString: url })));
