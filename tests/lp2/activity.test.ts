import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2Service } from "../../src/lp2/service";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import type { Lp2Store, SqlConnection } from "../../src/lp2/types";

const tokyo = (time: string) => `2026-10-14T${time}:00+09:00`;
const walk = (key = randomUUID()) => ({ operation_key: key, title: "散歩しながら学習", time: { kind: "interval", start: tokyo("20:00"), end: tokyo("20:30"), timezone: "Asia/Tokyo" }, domains: ["learning", "exercise", "exercise"] });
const minutes = (key = randomUUID(), duration_minutes = 20, domains = ["exercise"]) => ({ operation_key: key, title: "時刻不明の運動", time: { kind: "duration", local_date: "2026-10-14", duration_minutes }, domains });
const unknown = (key = randomUUID()) => ({ operation_key: key, title: "掃除", time: { kind: "unknown", local_date: "2026-10-14" }, domains: ["household"] });
const bed = (key = randomUUID()) => ({ operation_key: key, title: "就床", activity_kind: "bed_interval", time: { kind: "interval", start: "2026-10-13T23:00:00+09:00", end: tokyo("07:00"), timezone: "Asia/Tokyo" }, domains: ["sleep"] });
const day = { from: "2026-10-14", to: "2026-10-14", tz: "Asia/Tokyo" };

/** Wraps a store so the first statement matching the pattern fails inside the command transaction. */
function failing(store: Lp2Store, pattern: RegExp): Lp2Store {
  return {
    initialize: () => store.initialize(), close: async () => undefined, query: (owner, sql, values) => store.query(owner, sql, values),
    read: (owner, work) => store.read(owner, work),
    transact: (owner, work) => store.transact(owner, tx => work({ query: async (sql: string, values?: unknown[]) => { if (pattern.test(sql)) throw new Error("injected failure"); return tx.query(sql, values); } } as SqlConnection)),
  } as Lp2Store;
}
const count = async (store: Lp2Store, owner: string, table: string) => Number((await store.query<{ n: string | number }>(owner, `SELECT count(*) AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store; let activities: Lp2ActivityService; let purchases: Lp2Service;
    beforeAll(async () => { store = factory(); await store.initialize(); activities = new Lp2ActivityService(store); purchases = new Lp2Service(store); }, 60_000);
    afterAll(async () => { await store?.close(); });

    it("records interval, duration-only and unknown time without fabricating times or exposing owners", async () => {
      const owner = randomUUID();
      const interval = await activities.createActivity(owner, walk());
      expect(interval.refs).toEqual([{ type: "activity", id: interval.activity_id, revision: 1 }]);
      const view = await activities.getActivity(owner, interval.activity_id.toUpperCase());
      expect(view.activity).toMatchObject({ id: interval.activity_id, title: "散歩しながら学習", activity_kind: "generic", domains: ["exercise", "learning"], status: "active", revision: 1, certainty: "user_confirmed", source_item_id: null, time: { kind: "interval", start: tokyo("20:00"), end: tokyo("20:30"), timezone: "Asia/Tokyo", minutes: 30 } });
      expect((await activities.getActivity(owner, (await activities.createActivity(owner, minutes())).activity_id)).activity.time).toEqual({ kind: "duration", local_date: "2026-10-14", duration_minutes: 20 });
      expect((await activities.getActivity(owner, (await activities.createActivity(owner, unknown())).activity_id)).activity.time).toEqual({ kind: "unknown", local_date: "2026-10-14" });
      const unclassified = await activities.createActivity(owner, { ...minutes(), domains: [] });
      expect((await activities.getActivity(owner, unclassified.activity_id)).activity.domains).toEqual([]);
      const stored = (await store.query<{ start_at: unknown; local_date: unknown }>(owner, "SELECT start_at,local_date FROM lp2.activities WHERE owner_id=$1 AND time_kind<>'interval'", [owner])).rows;
      expect(stored.every(row => row.start_at === null && row.local_date !== null)).toBe(true);
      expect(JSON.stringify(view)).not.toContain("owner_id");
      const work = randomUUID();
      const taskless = await activities.createActivity(work, { operation_key: randomUUID(), title: "作業", time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 45 }, domains: ["work"] });
      expect((await store.query<{ record_type: string }>(work, "SELECT record_type FROM lp2.records WHERE owner_id=$1", [work])).rows).toEqual([{ record_type: "activity" }]);
      expect((await activities.timeSummary(work, day)).totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 0, duration_only_minutes: 45, duration_only_domain_minutes: { work: 45 } });
      for (const extra of [{ task_id: randomUUID() }, { completed_at: tokyo("21:00") }]) await expect(activities.createActivity(work, { ...minutes(randomUUID(), 45, ["work"]), ...extra })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      expect((await activities.getActivity(work, taskless.activity_id)).activity.time).toEqual({ kind: "duration", local_date: "2026-10-14", duration_minutes: 45 });
      const untitled = await activities.createActivity(work, { ...bed(), title: undefined });
      expect((await activities.getActivity(work, untitled.activity_id)).activity).toMatchObject({ title: null, activity_kind: "bed_interval" });
      await expect(activities.createActivity(work, { ...walk(), title: undefined })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
    });

    it("applies a successful correction to the same Activity, its Domains and the summary", async () => {
      const owner = randomUUID(); const created = await activities.createActivity(owner, walk());
      const correction = { operation_key: randomUUID(), title: "学習のみ", activity_kind: "generic", time: { kind: "interval", start: tokyo("20:00"), end: tokyo("20:15"), timezone: "Asia/Tokyo" }, domains: ["learning"], activity_id: created.activity_id, expected_revisions: created.refs };
      const corrected = await activities.correctActivity(owner, correction);
      expect(corrected).toEqual({ activity_id: created.activity_id, refs: [{ type: "activity", id: created.activity_id, revision: 2 }] });
      expect(await activities.correctActivity(owner, correction)).toEqual(corrected);
      expect((await activities.getActivity(owner, created.activity_id)).activity).toMatchObject({ title: "学習のみ", domains: ["learning"], revision: 2, time: { start: tokyo("20:00"), end: tokyo("20:15"), minutes: 15 } });
      const summary = await activities.timeSummary(owner, day);
      expect(summary.totals).toMatchObject({ interval_union_minutes: 15, interval_domain_minutes: { learning: 15 } });
      expect(summary.totals.interval_domain_minutes.exercise).toBeUndefined();
      expect((await store.query<{ domain: string }>(owner, "SELECT domain FROM lp2.domain_assignments WHERE owner_id=$1", [owner])).rows).toEqual([{ domain: "learning" }]);
      await expect(activities.correctActivity(owner, { ...correction, operation_key: randomUUID() })).rejects.toMatchObject({ code: "revision_conflict" });
      await activities.correctActivity(owner, { ...correction, operation_key: randomUUID(), time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 20 }, expected_revisions: corrected.refs });
      expect((await activities.timeSummary(owner, day)).totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 0, duration_only_minutes: 20, duration_only_domain_minutes: { learning: 20 } });
      expect((await store.query(owner, "SELECT 1 FROM lp2.activities WHERE owner_id=$1 AND start_at IS NULL AND timezone IS NULL", [owner])).rows).toHaveLength(1);
    });

    it("replays one operation for concurrent retries and notation variants, and rejects key reuse", async () => {
      const owner = randomUUID(); const request = walk();
      const results = await Promise.all(Array.from({ length: 4 }, () => activities.createActivity(owner, request)));
      expect(new Set(results.map(r => r.activity_id)).size).toBe(1);
      const variant = { ...request, time: { kind: "interval", start: "2026-10-14T20:00+09:00", end: "2026-10-14T20:30+09:00", timezone: "asia/tokyo" }, domains: ["exercise", "learning"] };
      expect(await activities.createActivity(owner, variant)).toEqual(results[0]);
      expect(await purchases.operationResult(owner, request.operation_key)).toEqual(results[0]);
      expect(await count(store, owner, "activities")).toBe(1);
      await expect(activities.createActivity(owner, { ...request, title: "別の内容" })).rejects.toMatchObject({ code: "operation_conflict", status: 409 });
      await expect(purchases.createPurchase(owner, { operation_key: request.operation_key, title: "購入", purchased_on: null, lines: [{ name: "米", unit: "袋", product_kind: "material", quantity: null, amount: 100, domains: [] }] })).rejects.toMatchObject({ code: "operation_conflict" });
      const other = randomUUID(); expect((await activities.createActivity(other, request)).activity_id).not.toBe(results[0].activity_id);
    });

    it("requires the exact current revision and lets one of two concurrent corrections win", async () => {
      const owner = randomUUID(); const created = await activities.createActivity(owner, walk());
      const correction = { ...walk(), title: "散歩", activity_kind: "generic", time: { kind: "interval", start: tokyo("20:00"), end: tokyo("20:20"), timezone: "Asia/Tokyo" }, domains: ["exercise"], activity_id: created.activity_id };
      const other = await activities.createActivity(owner, unknown());
      for (const expected_revisions of [[], [{ ...created.refs[0], revision: 2 }], [...created.refs, ...other.refs], [{ ...created.refs[0], type: "purchase" }], [created.refs[0], created.refs[0]]]) {
        await expect(activities.correctActivity(owner, { ...correction, operation_key: randomUUID(), expected_revisions })).rejects.toMatchObject({ code: "revision_conflict", status: 409 });
      }
      expect((await activities.getActivity(owner, created.activity_id)).activity).toMatchObject({ revision: 1, title: "散歩しながら学習" });
      await expect(activities.correctActivity(owner, { ...correction, activity_kind: undefined, expected_revisions: created.refs })).rejects.toMatchObject({ code: "invalid_input" });
      const corrected = await activities.correctActivity(owner, { ...correction, expected_revisions: created.refs });
      expect(corrected.refs).toEqual([{ type: "activity", id: created.activity_id, revision: 2 }]);
      expect((await activities.getActivity(owner, created.activity_id)).activity).toMatchObject({ title: "散歩", domains: ["exercise"], time: { minutes: 20 }, revision: 2 });
      expect((await activities.timeSummary(owner, day)).totals).toMatchObject({ interval_union_minutes: 20, interval_domain_minutes: { exercise: 20 } });
      const race = await Promise.allSettled([1, 2].map(n => activities.correctActivity(owner, { ...correction, operation_key: randomUUID(), title: `同時訂正${n}`, expected_revisions: corrected.refs })));
      expect(race.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(race.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "revision_conflict" } });
      expect((await activities.getActivity(owner, created.activity_id)).activity.revision).toBe(3);
    });

    it("cancels into an excluded but queryable fact and refuses further edits", async () => {
      const owner = randomUUID(); const created = await activities.createActivity(owner, walk());
      const cancelled = await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: created.refs });
      expect(cancelled.refs[0].revision).toBe(2);
      const view = await activities.getActivity(owner, created.activity_id);
      expect(view.activity.status).toBe("cancelled"); expect(view.refs).toEqual(cancelled.refs);
      const summary = await activities.timeSummary(owner, day);
      expect(summary.totals).toMatchObject({ recorded_count: 0, interval_union_minutes: 0 }); expect(summary.excluded).toEqual({ cancelled: 1, not_user_confirmed: 0 }); expect(summary.records).toEqual([]);
      await expect(activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: cancelled.refs })).rejects.toMatchObject({ code: "activity_conflict", status: 409 });
      await expect(activities.correctActivity(owner, { ...walk(), activity_kind: "generic", activity_id: created.activity_id, expected_revisions: cancelled.refs })).rejects.toMatchObject({ code: "activity_conflict" });
      await expect(activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: created.refs })).rejects.toMatchObject({ code: "revision_conflict" });
    });

    it("hides other owners' Activities behind the same not-found result", async () => {
      const owner = randomUUID(), intruder = randomUUID(); const created = await activities.createActivity(owner, walk());
      await expect(activities.getActivity(intruder, created.activity_id)).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(activities.getActivity(owner, randomUUID())).rejects.toMatchObject({ code: "not_found", status: 404 });
      await expect(activities.correctActivity(intruder, { ...walk(), activity_kind: "generic", activity_id: created.activity_id, expected_revisions: created.refs })).rejects.toMatchObject({ status: 404 });
      await expect(activities.cancelActivity(intruder, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: created.refs })).rejects.toMatchObject({ status: 404 });
      expect((await activities.timeSummary(intruder, day)).totals.recorded_count).toBe(0);
      expect((await activities.getActivity(owner, created.activity_id)).activity.revision).toBe(1);
    });

    it("rolls back the Activity, registry, classification and operation when a later statement fails", async () => {
      const owner = randomUUID(); const request = walk();
      await expect(new Lp2ActivityService(failing(store, /INSERT INTO lp2\.domain_assignments/)).createActivity(owner, request)).rejects.toThrow("injected failure");
      for (const table of ["records", "activities", "domain_assignments", "operations"]) expect(await count(store, owner, table)).toBe(0);
      const created = await activities.createActivity(owner, request);
      const before = await activities.getActivity(owner, created.activity_id);
      const correction = { ...walk(), title: "途中で失敗", activity_kind: "generic", domains: ["work"], activity_id: created.activity_id, expected_revisions: created.refs };
      await expect(new Lp2ActivityService(failing(store, /UPDATE lp2\.records SET revision/)).correctActivity(owner, correction)).rejects.toThrow("injected failure");
      expect(await activities.getActivity(owner, created.activity_id)).toEqual(before);
      await expect(purchases.operationResult(owner, correction.operation_key)).rejects.toMatchObject({ status: 404 });
      // The operation INSERT is the kernel's last statement, so failing it proves every earlier write rolls back.
      const last = new Lp2ActivityService(failing(store, /INSERT INTO lp2\.operations/)), fresh = randomUUID();
      await expect(last.createActivity(fresh, walk())).rejects.toThrow("injected failure");
      for (const table of ["records", "activities", "domain_assignments", "operations"]) expect(await count(store, fresh, table)).toBe(0);
      await expect(last.correctActivity(owner, { ...correction, operation_key: randomUUID() })).rejects.toThrow("injected failure");
      await expect(last.cancelActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: created.refs })).rejects.toThrow("injected failure");
      expect(await activities.getActivity(owner, created.activity_id)).toEqual(before);
    });

    it("finds stored intervals that start before the period on the database path", async () => {
      const owner = randomUUID();
      await activities.createActivity(owner, bed());
      await activities.createActivity(owner, { ...walk(), title: "長期滞在", time: { kind: "interval", start: "2026-09-14T00:00:00+09:00", end: "2026-10-15T00:00:00+09:00", timezone: "Asia/Tokyo" }, domains: ["work"] });
      const summary = await activities.timeSummary(owner, day);
      expect(summary.totals).toMatchObject({ recorded_count: 2, bed_interval_minutes: 420, interval_union_minutes: 1440, interval_domain_minutes: { sleep: 420, work: 1440 } });
    });

    it("refuses revision overflow, counts titles in code points and enforces the bed interval sleep rule in the database", async () => {
      const owner = randomUUID(); const created = await activities.createActivity(owner, walk());
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET revision=2147483647 WHERE owner_id=$1 AND id=$2", [owner, created.activity_id]));
      const exhausted = [{ ...created.refs[0], revision: 2147483647 }];
      await expect(activities.correctActivity(owner, { ...walk(), activity_kind: "generic", activity_id: created.activity_id, expected_revisions: exhausted })).rejects.toMatchObject({ code: "revision_exhausted", status: 409 });
      await expect(activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: exhausted })).rejects.toMatchObject({ code: "revision_exhausted", status: 409 });
      const emoji = "\u{1F6B6}".repeat(500);
      expect((await activities.getActivity(owner, (await activities.createActivity(owner, { ...walk(), title: emoji })).activity_id)).activity.title).toBe(emoji);
      await expect(activities.createActivity(owner, { ...walk(), title: emoji + "a" })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      const sleeping = await activities.createActivity(owner, bed());
      await expect(store.transact(owner, tx => tx.query("DELETE FROM lp2.domain_assignments WHERE owner_id=$1 AND record_id=$2", [owner, sleeping.activity_id]))).rejects.toThrow();
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.domain_assignments SET confirmed=false WHERE owner_id=$1 AND record_id=$2", [owner, sleeping.activity_id]))).rejects.toThrow();
      expect((await activities.getActivity(owner, sleeping.activity_id)).activity.domains).toEqual(["sleep"]);
      await activities.correctActivity(owner, { ...bed(), activity_kind: "generic", title: "読書", domains: ["learning"], activity_id: sleeping.activity_id, expected_revisions: sleeping.refs });
      expect((await activities.getActivity(owner, sleeping.activity_id)).activity).toMatchObject({ activity_kind: "generic", domains: ["learning"] });
      // A zone that the DB pattern allows but this runtime cannot resolve is refused with 422, not 503.
      await store.transact(owner, tx => tx.query("UPDATE lp2.activities SET timezone='Mars/Base' WHERE owner_id=$1 AND id=$2", [owner, sleeping.activity_id]));
      await expect(activities.getActivity(owner, sleeping.activity_id)).rejects.toMatchObject({ code: "unsupported_timezone", status: 422 });
    });

    it("rejects invalid shapes, bed intervals, zones, offsets and owner fields before persistence", async () => {
      const owner = randomUUID();
      const interval = (start: string, end: string, timezone = "Asia/Tokyo") => ({ ...walk(), time: { kind: "interval", start, end, timezone } });
      const cases: [unknown, string][] = [
        [{ ...bed(), time: { kind: "duration", local_date: "2026-10-14", duration_minutes: 480 } }, "invalid_activity_kind"],
        [{ ...bed(), domains: ["exercise"] }, "invalid_activity_kind"],
        [interval(tokyo("20:30"), tokyo("20:30")), "invalid_time_range"],
        [interval("2026-09-01T00:00:00+09:00", "2026-10-02T00:01:00+09:00"), "invalid_time_range"],
        [interval(tokyo("20:00").replace("+09:00", "+08:00"), tokyo("20:30")), "inconsistent_offset"],
        [interval("2026-03-08T02:30:00-05:00", "2026-03-08T03:30:00-04:00", "America/New_York"), "inconsistent_offset"],
        [interval(tokyo("20:00"), tokyo("20:30"), "+09:00"), "invalid_timezone"],
        [interval("2026-10-14T20:00:30+09:00", tokyo("20:30")), "invalid_time"],
        [{ ...walk(), owner_id: "other" }, "invalid_input"],
        [{ ...walk(), activity_kind: "sleep" }, "invalid_input"],
        [minutes(randomUUID(), 0), "invalid_input"], [minutes(randomUUID(), 1441), "invalid_input"], [minutes(randomUUID(), 20.5), "invalid_input"],
        [{ ...unknown(), time: { kind: "unknown", local_date: "2026-10-14", duration_minutes: 20 } }, "invalid_input"],
        [{ ...unknown(), time: { kind: "unknown", local_date: "2026-02-30" } }, "invalid_date"],
        [{ ...unknown(), time: { kind: "unknown", local_date: "1979-12-31" } }, "invalid_time_range"],
        [{ ...walk(), domains: ["leisure"] }, "invalid_input"],
        [{ ...walk(), title: "  " }, "invalid_input"],
      ];
      for (const [payload, code] of cases) await expect(activities.createActivity(owner, payload)).rejects.toMatchObject({ code, status: 422 });
      expect(await count(store, owner, "records")).toBe(0);
      expect((await activities.getActivity(owner, (await activities.createActivity(owner, bed())).activity_id)).activity).toMatchObject({ activity_kind: "bed_interval", domains: ["sleep"], time: { minutes: 480 } });
    });

    it("summarizes confirmed Domains, Coverage, unknown time and unreconciled overlaps from stored records", async () => {
      const owner = randomUUID();
      const together = await activities.createActivity(owner, walk());
      await activities.createActivity(owner, minutes());
      await activities.createActivity(owner, unknown());
      await activities.createActivity(owner, bed());
      const duplicate = await activities.createActivity(owner, { ...walk(), title: "別端末の散歩", domains: ["exercise"] });
      const candidate = await activities.createActivity(owner, { ...walk(), title: "候補だけ", time: { kind: "interval", start: tokyo("22:00"), end: tokyo("22:15"), timezone: "Asia/Tokyo" }, domains: [] });
      const connection = randomUUID(), coverage = randomUUID(), stale = randomUUID();
      await store.transact(owner, async tx => {
        await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,'learning','rule_candidate',false)", [owner, candidate.activity_id]);
        for (const [id, type] of [[connection, "source_connection"], [coverage, "coverage"], [stale, "coverage"]]) await tx.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,$3)", [owner, id, type]);
        await tx.query("INSERT INTO lp2.source_connections VALUES($1,$2,'合成ウォッチ',false,false,false)", [owner, connection]);
        await tx.query("INSERT INTO lp2.coverage VALUES($1,$2,$3,'activity','2026-10-10','2026-10-14','partial')", [owner, coverage, connection]);
        await tx.query("INSERT INTO lp2.coverage VALUES($1,$2,$3,'activity','2026-09-01','2026-09-30','success')", [owner, stale, connection]);
      });
      const summary = await activities.timeSummary(owner, { from: "2026-10-13", to: "2026-10-14", tz: "Asia/Tokyo" });
      expect(summary).toMatchObject({ period: { from: "2026-10-13", to: "2026-10-14", timezone: "Asia/Tokyo" }, domain_minutes_additive: false, completeness: "unknown", conditions: { status: "active", domains: "confirmed", certainty: "user_confirmed", domain_filter: null }, excluded: { cancelled: 0, not_user_confirmed: 0 } });
      expect(summary.days.map(d => [d.date, d.interval_union_minutes, d.bed_interval_minutes, d.recorded_count])).toEqual([["2026-10-13", 60, 60, 1], ["2026-10-14", 420 + 30 + 15, 420, 6]]);
      expect(summary.totals).toMatchObject({ recorded_count: 6, interval_union_minutes: 525, interval_domain_minutes: { exercise: 30, learning: 30, sleep: 480 }, interval_unclassified_minutes: 15, bed_interval_minutes: 480, duration_only_minutes: 20, duration_only_domain_minutes: { exercise: 20 }, unknown_time_count: 1, unknown_time_domain_counts: { household: 1 } });
      expect(summary.overlaps).toEqual([{ activity_ids: [together.activity_id, duplicate.activity_id].sort(), start: tokyo("20:00"), end: tokyo("20:30"), overlap_minutes: 30 }]);
      expect(summary.coverage).toEqual([{ connection_id: connection, from_date: "2026-10-10", to_date: "2026-10-14", state: "partial" }]);
      expect(summary.records).toHaveLength(6); expect(summary.records.every(r => r.type === "activity" && r.revision === 1)).toBe(true);
      const learning = await activities.timeSummary(owner, { ...day, domains: ["learning"] });
      expect(learning.totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 30, interval_domain_minutes: { learning: 30 } });
      await store.transact(owner, async tx => {
        await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,'household','explicit_context',true),($1,$2,'wardrobe','explicit_context',true),($1,$2,'food','rule_candidate',false),($1,$2,'exercise','user',false)", [owner, candidate.activity_id]);
      });
      expect((await activities.getActivity(owner, candidate.activity_id)).activity.domains).toEqual(["household", "wardrobe"]);
      const corrected = await activities.correctActivity(owner, { ...walk(), activity_kind: "generic", time: { kind: "interval", start: tokyo("22:00"), end: tokyo("22:15"), timezone: "Asia/Tokyo" }, domains: ["household", "learning", "work"], activity_id: candidate.activity_id, expected_revisions: candidate.refs });
      expect(corrected.refs[0].revision).toBe(2);
      // Named Domains become the person's confirmed rows (promoting the candidate and the context row); the unnamed
      // confirmed row is removed; unnamed unconfirmed candidates stay, whatever their basis.
      expect((await store.query<{ domain: string; basis: string; confirmed: boolean }>(owner, "SELECT domain,basis,confirmed FROM lp2.domain_assignments WHERE owner_id=$1 AND record_id=$2 ORDER BY domain", [owner, candidate.activity_id])).rows).toEqual([{ domain: "exercise", basis: "user", confirmed: false }, { domain: "food", basis: "rule_candidate", confirmed: false }, { domain: "household", basis: "user", confirmed: true }, { domain: "learning", basis: "user", confirmed: true }, { domain: "work", basis: "user", confirmed: true }]);
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='estimated' WHERE owner_id=$1 AND id=$2", [owner, duplicate.activity_id]));
      const estimated = await activities.timeSummary(owner, day);
      expect(estimated.excluded).toEqual({ cancelled: 0, not_user_confirmed: 1 });
      expect(estimated.overlaps).toEqual([]); expect(estimated.records.some(r => r.id === duplicate.activity_id)).toBe(false);
      expect((await activities.getActivity(owner, duplicate.activity_id)).activity.certainty).toBe("estimated");
      for (const query of [{ ...day, from: "2026-10-15" }, { from: "2026-01-01", to: "2027-01-02", tz: "Asia/Tokyo" }, { ...day, tz: "+09:00" }, { ...day, domains: [] }, { ...day, extra: 1 }, { ...day, from: "1979-12-31" }]) {
        await expect(activities.timeSummary(owner, query)).rejects.toMatchObject({ status: 422 });
      }
      await expect(activities.timeSummary(owner, { from: "2010-11-07", to: "2010-11-07", tz: "America/St_Johns" })).rejects.toMatchObject({ code: "unsupported_timezone", status: 422 });
    });

    it("round trips Activities through export format 3 and restores format-1 and format-2 bundles", async () => {
      const owner = randomUUID();
      const keptRequest = walk(); const kept = await activities.createActivity(owner, keptRequest);
      const correctRequest = { ...walk(), activity_kind: "generic", title: "訂正後", activity_id: kept.activity_id, expected_revisions: kept.refs };
      const corrected = await activities.correctActivity(owner, correctRequest);
      const removed = await activities.createActivity(owner, unknown());
      await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: removed.activity_id, expected_revisions: removed.refs });
      const sleeping = await activities.createActivity(owner, bed()); const later = await activities.createActivity(owner, minutes());
      const bundle = await exportLp2(store, owner);
      expect(bundle.schema_version).toBe(3); expect(bundle.tables.activities).toHaveLength(4);
      const target = randomUUID(); await restoreLp2(store, target, bundle, owner);
      // Restored Activity operations replay their stored results without new rows.
      const restoredCounts = await Promise.all(["records", "activities", "domain_assignments", "operations"].map(table => count(store, target, table)));
      expect(await activities.createActivity(target, { ...keptRequest, time: { ...keptRequest.time, timezone: "asia/tokyo" } })).toEqual(kept);
      expect(await activities.correctActivity(target, correctRequest)).toEqual(corrected);
      expect(await Promise.all(["records", "activities", "domain_assignments", "operations"].map(table => count(store, target, table)))).toEqual(restoredCounts);
      for (const id of [kept.activity_id, removed.activity_id, sleeping.activity_id, later.activity_id]) expect(await activities.getActivity(target, id)).toEqual(await activities.getActivity(owner, id));
      expect((await activities.timeSummary(target, { from: "2026-10-13", to: "2026-10-14", tz: "Asia/Tokyo" }))).toEqual(await activities.timeSummary(owner, { from: "2026-10-13", to: "2026-10-14", tz: "Asia/Tokyo" }));
      expect(await purchases.operationResult(target, (await exportLp2(store, owner)).tables.operations[0].operation_key)).toBeDefined();
      expect((await activities.getActivity(target, kept.activity_id)).refs).toEqual(corrected.refs);

      const purchaseOwner = randomUUID(), purchaseRequest = { operation_key: randomUUID(), title: "購入", purchased_on: "2026-10-14", lines: [{ name: "米", unit: "袋", product_kind: "material" as const, quantity: 1, amount: 800, domains: ["food" as const] }] };
      const purchaseResult = await purchases.createPurchase(purchaseOwner, purchaseRequest);
      const formatThree = await exportLp2(store, purchaseOwner);
      const { schedules: noPlans, schedule_activity_links: noLinks, ...formatTwoTables } = formatThree.tables; expect([...noPlans, ...noLinks]).toEqual([]);
      const formatTwo = { ...formatThree, schema_version: 2, tables: formatTwoTables };
      const { activities: omitted, ...formatOneTables } = formatTwoTables; expect(omitted).toEqual([]);
      const formatOne = { ...formatTwo, schema_version: 1, tables: formatOneTables };
      const restoredTwo = randomUUID(); await restoreLp2(store, restoredTwo, formatTwo, purchaseOwner);
      expect((await purchases.summary(restoredTwo)).total).toBe(800);
      const restoredOne = randomUUID(); await restoreLp2(store, restoredOne, formatOne, purchaseOwner);
      expect((await purchases.summary(restoredOne)).total).toBe(800);
      // A restored operation keeps replaying: the same key and payload return the stored result without new rows.
      const restoredRows = await count(store, restoredOne, "records");
      expect(await purchases.createPurchase(restoredOne, purchaseRequest)).toEqual(purchaseResult);
      expect(await count(store, restoredOne, "records")).toBe(restoredRows);
      const { activities: dropped, ...withoutActivities } = bundle.tables; expect(dropped.length).toBeGreaterThan(0);
      const formatOneWithActivityRecords = { ...bundle, schema_version: 1, tables: withoutActivities };
      for (const bad of [{ ...formatThree, schema_version: 4 }, { ...formatOne, tables: formatTwo.tables }, { ...formatTwo, tables: formatOneTables }, { ...formatTwo, tables: formatThree.tables }, { ...formatThree, tables: formatTwoTables }, formatOneWithActivityRecords]) await expect(restoreLp2(store, randomUUID(), bad, purchaseOwner)).rejects.toMatchObject({ code: "invalid_recovery_bundle", status: 422 });

      const sleepRow = bundle.tables.activities.find(row => row.id === sleeping.activity_id)!;
      const variants: ((b: typeof bundle) => void)[] = [
        b => { b.tables.activities.find(row => row.id === kept.activity_id)!.end_at = null; },
        b => { const row = b.tables.activities.find(row => row.id === kept.activity_id)!; row.start_at = new Date(Date.parse(row.start_at!) + 30_000).toISOString(); },
        b => { b.tables.activities.find(row => row.id === kept.activity_id)!.timezone = "Mars/Base"; },
        b => { b.tables.activities.find(row => row.id === kept.activity_id)!.local_date = "2026-10-14"; },
        b => { b.tables.activities.find(row => row.id === later.activity_id)!.duration_minutes = 0; },
        b => { b.tables.activities.find(row => row.id === removed.activity_id)!.local_date = "1979-12-31"; },
        b => { b.tables.domain_assignments = b.tables.domain_assignments.filter(row => row.record_id !== sleepRow.id); },
        b => { b.tables.records.find(row => row.id === later.activity_id)!.record_type = "purchase"; },
      ];
      const adjusted = structuredClone(bundle);
      adjusted.tables.activities.find(row => row.id === kept.activity_id)!.timezone = "US/Eastern";
      adjusted.tables.records.find(row => row.id === later.activity_id)!.certainty = "estimated";
      const verbatim = randomUUID(); await restoreLp2(store, verbatim, adjusted, owner);
      expect((await activities.getActivity(verbatim, kept.activity_id)).activity.time).toMatchObject({ timezone: "US/Eastern", start: "2026-10-14T07:00:00-04:00", minutes: 30 });
      expect((await activities.getActivity(verbatim, later.activity_id)).activity.certainty).toBe("estimated");
      expect((await activities.timeSummary(verbatim, day)).excluded.not_user_confirmed).toBe(1);
      variants.push(b => { b.tables.records.find(row => row.id === kept.activity_id)!.status = "deleted"; });
      variants.push(b => { b.tables.activities.find(row => row.id === kept.activity_id)!.title = null; });
      variants.push(b => { b.tables.activities.find(row => row.id === kept.activity_id)!.title = "   "; });
      for (const mutate of variants) {
        const broken = structuredClone(bundle); mutate(broken); const failedTarget = randomUUID();
        await expect(restoreLp2(store, failedTarget, broken, owner)).rejects.toMatchObject({ status: 422 });
        expect(await count(store, failedTarget, "records")).toBe(0);
      }
    });
  });
}
suite("LP2 embedded Activity", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
// A non-UTC session zone proves stored instants and summaries do not depend on database session settings.
if (url) suite("LP2 PostgreSQL Activity", () => new PgLp2Store(new Pool({ connectionString: url, options: "-c timezone=America/Los_Angeles" })));
