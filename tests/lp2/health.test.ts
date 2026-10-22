import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2HealthService } from "../../src/lp2/health";
import { healthRecoveryRows, validateHealthRecovery } from "../../src/lp2/health-schema";
import { registerRecord } from "../../src/lp2/kernel";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

const query = { from: "2026-10-15", to: "2026-10-16", tz: "Asia/Tokyo" };
const sleep = () => ({ operation_key: randomUUID(), sleep_date: "2026-10-16", timezone: "Asia/Tokyo", sleep_minutes: 420, quality: null, note: null, bed: { kind: "interval" as const, start: "2026-10-15T23:00:00+09:00", end: "2026-10-16T07:00:00+09:00", timezone: "Asia/Tokyo" } });
const measurement = () => ({ operation_key: randomUUID(), measured_on: "2026-10-16", measured_at: "2026-10-16T08:00:00+09:00", timezone: "Asia/Tokyo", metric: "body_weight" as const, value: 65.125, unit: "kg" as const, method: "manual" as const, source_label: "手動の合成計測", note: null });

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, service: Lp2HealthService, activities: Lp2ActivityService;
    beforeAll(async () => { store = factory(); await store.initialize(); service = new Lp2HealthService(store); activities = new Lp2ActivityService(store); }, 60000);
    afterAll(async () => { await store?.close(); });
    it("records bed480, sleep420 and unknown quality without double-counting time, then replays once", async () => {
      const owner = randomUUID(), input = sleep();
      const first = await service.createSleep(owner, input); expect(await service.createSleep(owner, input)).toEqual(first);
      const view = await service.getSleep(owner, first.sleep_id);
      expect(view.sleep).toMatchObject({ sleep_date: "2026-10-16", sleep_minutes: 420, quality: null });
      expect(view.bed?.activity.time.minutes).toBe(480); expect(view.refs).toHaveLength(2);
      expect((await service.listSleep(owner, query)).summary).toMatchObject({ recorded_count: 1, sleep_minutes_known: 420, quality_known_count: 0, quality_unknown_count: 1, bed_interval_union_minutes: 480 });
      const time = await activities.timeSummary(owner, query);
      expect(time.totals).toMatchObject({ bed_interval_minutes: 480, interval_union_minutes: 480, duration_only_minutes: 0 });
      expect((await store.query(owner, "SELECT operation_key FROM lp2.operations WHERE owner_id=$1", [owner])).rows).toHaveLength(1);
      expect(JSON.stringify(view)).not.toContain("owner_id");
      await expect(service.createSleep(owner, { ...input, sleep_minutes: 421 })).rejects.toMatchObject({ code: "operation_conflict" });
    });
    it("allows sleep-only known zero or optional quality while rejecting an entirely empty observation", async () => {
      const owner = randomUUID();
      const zero = await service.createSleep(owner, { ...sleep(), bed: null, sleep_minutes: 0 });
      expect((await service.getSleep(owner, zero.sleep_id)).bed).toBeNull();
      await service.createSleep(owner, { ...sleep(), bed: null, sleep_minutes: null, quality: 3 });
      expect((await service.listSleep(owner, query)).summary).toMatchObject({ recorded_count: 2, sleep_minutes_known: 0, sleep_minutes_unknown_count: 1, quality_known_count: 1, quality_unknown_count: 1, bed_interval_union_minutes: 0, bed_missing_or_excluded_count: 2 });
      await expect(service.createSleep(owner, { ...sleep(), bed: null, sleep_minutes: null, quality: null })).rejects.toMatchObject({ status: 422 });
      await expect(service.createSleep(owner, { ...sleep(), quality: 0 })).rejects.toMatchObject({ status: 422 });
    });
    it("corrects the same sleep and Activity, rejects stale refs, and cancels the pair atomically", async () => {
      const owner = randomUUID(), input = sleep(), created = await service.createSleep(owner, input);
      const correction = { ...input, operation_key: randomUUID(), sleep_id: created.sleep_id, expected_revisions: created.refs, sleep_minutes: 400, quality: 4 };
      const missingNote: Record<string, unknown> = { ...correction }; delete missingNote.note;
      await expect(service.correctSleep(owner, missingNote)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await expect(service.correctSleep(owner, { ...correction, expected_revisions: created.refs.slice(1) })).rejects.toMatchObject({ code: "revision_conflict" });
      const updated = await service.correctSleep(owner, correction); expect(await service.correctSleep(owner, correction)).toEqual(updated);
      expect(updated.activity_id).toBe(created.activity_id);
      expect(updated.refs.find(ref => ref.type === "sleep_observation")?.revision).toBe(2);
      expect(updated.refs.find(ref => ref.type === "activity")?.revision).toBe(1);
      await expect(service.cancelSleep(owner, { operation_key: randomUUID(), sleep_id: created.sleep_id, expected_revisions: created.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      const cancel = { operation_key: randomUUID(), sleep_id: created.sleep_id, expected_revisions: updated.refs };
      const cancelled = await service.cancelSleep(owner, cancel); expect(await service.cancelSleep(owner, cancel)).toEqual(cancelled);
      const history = await service.getSleep(owner, created.sleep_id);
      expect(history.sleep.status).toBe("cancelled"); expect(history.bed?.activity.status).toBe("cancelled"); expect(history.sleep.sleep_minutes).toBe(400);
      expect((await service.listSleep(owner, query)).total).toBe(0);
      expect((await service.listSleep(owner, { ...query, status: "all" })).summary.excluded.cancelled).toBe(1);
    });
    it("checks canonical bed revisions and preserves an independently cancelled bed as history", async () => {
      const owner = randomUUID(), input = sleep(), created = await service.createSleep(owner, input);
      const bed = await activities.getActivity(owner, created.activity_id!);
      await activities.correctActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: bed.refs, title: null, activity_kind: "bed_interval", time: { ...input.bed, start: "2026-10-15T22:00:00+09:00" }, domains: ["sleep"] });
      await expect(service.correctSleep(owner, { ...input, operation_key: randomUUID(), sleep_id: created.sleep_id, expected_revisions: created.refs })).rejects.toMatchObject({ code: "revision_conflict" });
      const current = await activities.getActivity(owner, created.activity_id!);
      await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: current.refs });
      const view = await service.getSleep(owner, created.sleep_id);
      expect(view.sleep.status).toBe("active"); expect(view.bed?.activity.status).toBe("cancelled");
      expect((await service.listSleep(owner, query)).summary).toMatchObject({ sleep_minutes_known: 420, bed_interval_union_minutes: 0, bed_missing_or_excluded_count: 1 });
      await service.cancelSleep(owner, { operation_key: randomUUID(), sleep_id: created.sleep_id, expected_revisions: view.refs });
    });
    it("rejects invalid wake dates and rolls back generic edits that would break a linked bed", async () => {
      const owner = randomUUID(), input = sleep();
      await expect(service.createSleep(owner, { ...input, sleep_date: "2026-10-15" })).rejects.toMatchObject({ code: "invalid_sleep_date", status: 422 });
      const created = await service.createSleep(owner, input), bed = await activities.getActivity(owner, created.activity_id!);
      await expect(activities.correctActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: bed.refs, title: "Not a bed", activity_kind: "generic", time: input.bed, domains: ["sleep"] })).rejects.toMatchObject({ code: "health_conflict", status: 409 });
      expect(await activities.getActivity(owner, created.activity_id!)).toEqual(bed);
      await expect(activities.correctActivity(owner, { operation_key: randomUUID(), activity_id: created.activity_id, expected_revisions: bed.refs, title: null, activity_kind: "bed_interval", time: { ...input.bed, end: "2026-10-17T07:00:00+09:00" }, domains: ["sleep"] })).rejects.toMatchObject({ code: "health_conflict", status: 409 });
      expect(await activities.getActivity(owner, created.activity_id!)).toEqual(bed);
      expect((await store.query(owner, "SELECT operation_key FROM lp2.operations WHERE owner_id=$1", [owner])).rows).toHaveLength(1);
    });
    it("removes a bed explicitly and keeps its cancelled canonical Activity in history", async () => {
      const owner = randomUUID(), input = sleep(), first = await service.createSleep(owner, input);
      const corrected = await service.correctSleep(owner, { ...input, operation_key: randomUUID(), sleep_id: first.sleep_id, expected_revisions: first.refs, bed: null });
      expect(corrected.refs).toHaveLength(1); expect((await service.getSleep(owner, first.sleep_id)).bed).toBeNull();
      expect((await activities.getActivity(owner, first.activity_id!)).activity.status).toBe("cancelled");
    });
    it("keeps an independently cancelled bed linked without reactivation or metadata rewriting", async () => {
      const owner = randomUUID(), input = sleep(), first = await service.createSleep(owner, input);
      const bed = await activities.getActivity(owner, first.activity_id!);
      await activities.correctActivity(owner, { operation_key: randomUUID(), activity_id: first.activity_id, expected_revisions: bed.refs, title: "自分で付けた就床名", activity_kind: "bed_interval", time: input.bed, domains: ["sleep", "work"] });
      const renamed = await activities.getActivity(owner, first.activity_id!);
      await activities.cancelActivity(owner, { operation_key: randomUUID(), activity_id: first.activity_id, expected_revisions: renamed.refs });
      const before = await service.getSleep(owner, first.sleep_id);
      const kept = await service.correctSleep(owner, { ...input, operation_key: randomUUID(), sleep_id: first.sleep_id, expected_revisions: before.refs, sleep_minutes: 400, bed: { kind: "keep" } });
      const after = await service.getSleep(owner, first.sleep_id);
      expect(after.bed).toEqual(before.bed); expect(after.sleep.bed_activity_id).toBe(first.activity_id); expect(after.sleep.sleep_minutes).toBe(400);
      await service.correctSleep(owner, { ...input, operation_key: randomUUID(), sleep_id: first.sleep_id, expected_revisions: kept.refs, quality: 3 });
      const resentInterval = await service.getSleep(owner, first.sleep_id);
      expect(resentInterval.bed).toEqual(before.bed);
      expect((await activities.timeSummary(owner, query)).totals.bed_interval_minutes).toBe(0);
      await expect(service.correctSleep(owner, { ...input, operation_key: randomUUID(), sleep_id: first.sleep_id, expected_revisions: resentInterval.refs, sleep_date: "2026-10-15", bed: { kind: "keep" } })).rejects.toMatchObject({ code: "invalid_sleep_date" });
    });
    it("leaves an unchanged active bed alone and preserves its title and additional Domains when changing its interval", async () => {
      const owner = randomUUID(), input = sleep(), first = await service.createSleep(owner, input), bed = await activities.getActivity(owner, first.activity_id!);
      await activities.correctActivity(owner, { operation_key: randomUUID(), activity_id: first.activity_id, expected_revisions: bed.refs, title: "就床のメモ", activity_kind: "bed_interval", time: input.bed, domains: ["sleep", "learning"] });
      const before = await service.getSleep(owner, first.sleep_id);
      const unchanged = await service.correctSleep(owner, { ...input, operation_key: randomUUID(), sleep_id: first.sleep_id, expected_revisions: before.refs, quality: 5 });
      expect((await service.getSleep(owner, first.sleep_id)).bed).toEqual(before.bed);
      await service.correctSleep(owner, { ...input, operation_key: randomUUID(), sleep_id: first.sleep_id, expected_revisions: unchanged.refs, bed: { ...input.bed, start: "2026-10-15T22:30:00+09:00" } });
      expect((await service.getSleep(owner, first.sleep_id)).bed?.activity).toMatchObject({ title: "就床のメモ", domains: ["learning", "sleep"], revision: before.bed!.activity.revision + 1 });
    });
    it("unions overlapping bed intervals and keeps full summaries when lists are capped", async () => {
      const owner = randomUUID(); await service.createSleep(owner, sleep());
      await service.createSleep(owner, { ...sleep(), sleep_minutes: null, bed: { ...sleep().bed, start: "2026-10-16T06:00:00+09:00", end: "2026-10-16T09:00:00+09:00" } });
      await service.createSleep(owner, { ...sleep(), bed: null, quality: 2 });
      const first = await service.listSleep(owner, { ...query, limit: 1 });
      expect(first.items).toHaveLength(1); expect(first.total).toBe(3); expect(first.has_more).toBe(true);
      expect(first.summary).toMatchObject({ recorded_count: 3, sleep_minutes_known: 840, sleep_minutes_unknown_count: 1, bed_interval_union_minutes: 600 });
      const second = await service.listSleep(owner, { ...query, limit: 2, cursor: first.next_cursor });
      expect(second.items).toHaveLength(2); expect(second.has_more).toBe(false); expect(second.items.every(item => item.sleep.id !== first.items[0].sleep.id)).toBe(true);
      await expect(service.listSleep(owner, { ...query, status: "all", cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    });
    it("stores metric units and source labels exactly, corrects/cancels with replay, and never sums unlike units", async () => {
      const owner = randomUUID(), input = measurement(), first = await service.createMeasurement(owner, input);
      expect(await service.createMeasurement(owner, input)).toEqual(first);
      expect((await service.getMeasurement(owner, first.measurement_id)).measurement).toMatchObject({ metric: "body_weight", value: 65.125, unit: "kg", method: "manual", source_label: input.source_label, measured_at: input.measured_at });
      for (const metric of [{ metric: "body_temperature", unit: "celsius", value: 36.5 }, { metric: "resting_heart_rate", unit: "bpm", value: 60 }, { metric: "condition", unit: "score_1_5", value: 3 }]) await service.createMeasurement(owner, { ...measurement(), ...metric, measured_at: null });
      const correction = { ...input, operation_key: randomUUID(), measurement_id: first.measurement_id, expected_revisions: first.refs, value: 65.25 };
      const changed = await service.correctMeasurement(owner, correction); expect(await service.correctMeasurement(owner, correction)).toEqual(changed);
      await expect(service.correctMeasurement(owner, { ...correction, operation_key: randomUUID() })).rejects.toMatchObject({ code: "revision_conflict" });
      const list = await service.listMeasurements(owner, { ...query, metric: "body_weight", limit: 1 }); expect(list.total).toBe(1); expect(list.items[0].measurement.value).toBe(65.25);
      expect((await service.listMeasurements(owner, query)).summary.recorded_count).toBe(4);
      const cancel = { operation_key: randomUUID(), measurement_id: first.measurement_id, expected_revisions: changed.refs };
      expect(await service.cancelMeasurement(owner, cancel)).toEqual(await service.cancelMeasurement(owner, cancel));
      expect((await service.getMeasurement(owner, first.measurement_id)).measurement.status).toBe("cancelled");
    });
    it("requires explicit correction provenance fields and preserves imported method/label when values are corrected", async () => {
      const owner = randomUUID(), input = { ...measurement(), method: "device", source_label: "合成機器の元データ", note: "元のメモ" }, first = await service.createMeasurement(owner, input);
      const correction = { ...input, operation_key: randomUUID(), measurement_id: first.measurement_id, expected_revisions: first.refs, value: 64.5 };
      for (const field of ["method", "source_label", "note", "measured_at"]) {
        const missing: Record<string, unknown> = { ...correction }; delete missing[field];
        await expect(service.correctMeasurement(owner, missing)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      }
      await service.correctMeasurement(owner, correction);
      expect((await service.getMeasurement(owner, first.measurement_id)).measurement).toMatchObject({ value: 64.5, method: "device", source_label: input.source_label, note: input.note });
    });
    it("rejects invalid unit/range/precision/time, forged fields, and preserves known decimal values", async () => {
      const owner = randomUUID();
      for (const changes of [{ unit: "bpm" }, { value: 0 }, { value: 1001 }, { value: 65.1234 }, { measured_on: "2026-10-15" }, { measured_at: "2026-10-16T08:00:01+09:00" }, { measured_at: "2026-10-16T08:00:00Z" }, { owner_id: "foreign" }, { metric: "condition", unit: "score_1_5", value: 1.5 }, { metric: "resting_heart_rate", unit: "bpm", value: 500.1 }]) await expect(service.createMeasurement(owner, { ...measurement(), ...changes })).rejects.toMatchObject({ status: 422 });
      for (const value of [0.001, 65.123, 1000]) { const created = await service.createMeasurement(owner, { ...measurement(), value }); expect((await service.getMeasurement(owner, created.measurement_id)).measurement.value).toBe(value); }
    });
    it("rejects excess decimal precision in direct SQL without changing the value, revision or operation journal", async () => {
      const owner = randomUUID(), created = await service.createMeasurement(owner, measurement());
      const before = await service.getMeasurement(owner, created.measurement_id);
      await expect(store.transact(owner, async tx => {
        await tx.query("UPDATE lp2.records SET revision=revision+1 WHERE owner_id=$1 AND id=$2", [owner, created.measurement_id]);
        await tx.query("UPDATE lp2.health_measurements SET value=$3 WHERE owner_id=$1 AND id=$2", [owner, created.measurement_id, 65.1234]);
      })).rejects.toMatchObject({ code: "23514" });
      expect(await service.getMeasurement(owner, created.measurement_id)).toEqual(before);
      expect((await store.query(owner, "SELECT operation_key FROM lp2.operations WHERE owner_id=$1", [owner])).rows).toHaveLength(1);
    });
    it("uses the shared inclusive UTC instant bounds independently of the SQL session timezone", async () => {
      const owner = randomUUID();
      const first = await service.createMeasurement(owner, { ...measurement(), measured_on: "1980-01-01", measured_at: "1980-01-01T00:00:00Z", timezone: "UTC" });
      expect((await service.getMeasurement(owner, first.measurement_id)).measurement.measured_on).toBe("1980-01-01");
      const last = await service.createMeasurement(owner, { ...measurement(), measured_on: "2199-12-31", measured_at: "2199-12-31T16:00:00-08:00", timezone: "America/Los_Angeles" });
      expect((await service.getMeasurement(owner, last.measurement_id)).measurement.measured_at).toBe("2199-12-31T16:00:00-08:00");
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.health_measurements SET measured_at=$3 WHERE owner_id=$1 AND id=$2", [owner, last.measurement_id, "2200-01-01T00:01:00Z"]))).rejects.toMatchObject({ code: "23514" });
    });
    it("rejects loose or timezone-free recovery instants without synthesizing omitted source metadata", () => {
      const content = { owner_id: randomUUID(), id: randomUUID(), measured_on: "2026-10-16", measured_at: "2026-10-16T08:00:00+09:00", timezone: "Asia/Tokyo", metric: "body_weight", value: 65.125, unit: "kg", method: "manual", source_label: null, note: null };
      expect(healthRecoveryRows.health_measurements.safeParse(content).success).toBe(true);
      for (const measured_at of ["2026-10-16", "2026/10/16 08:00", "2026-10-16T08:00:00", "2026-10-16T08:00:01+09:00"]) expect(healthRecoveryRows.health_measurements.safeParse({ ...content, measured_at }).success).toBe(false);
      const missing = { ...content } as Partial<typeof content>; delete missing.source_label;
      expect(healthRecoveryRows.health_measurements.safeParse(missing).success).toBe(false);
    });
    it("isolates owners and keeps empty read-only queries from creating owner scopes", async () => {
      const owner = randomUUID(), other = randomUUID(), first = await service.createSleep(owner, sleep()), measured = await service.createMeasurement(owner, measurement());
      await expect(service.getSleep(other, first.sleep_id)).rejects.toMatchObject({ code: "not_found" }); await expect(service.getMeasurement(other, measured.measurement_id)).rejects.toMatchObject({ code: "not_found" });
      expect((await service.listSleep(other, query)).total).toBe(0); expect((await service.listMeasurements(other, query)).total).toBe(0);
      expect((await store.query(other, "SELECT owner_id FROM lp2.owner_scopes WHERE owner_id=$1", [other])).rows).toHaveLength(0);
    });
    it("paginates measurements with query-bound cursors and reports complete count", async () => {
      const owner = randomUUID(); for (let index = 0; index < 3; index++) await service.createMeasurement(owner, measurement());
      const first = await service.listMeasurements(owner, { ...query, limit: 1 }); expect(first.total).toBe(3); expect(first.summary.recorded_count).toBe(3);
      const second = await service.listMeasurements(owner, { ...query, limit: 2, cursor: first.next_cursor }); expect(second.items).toHaveLength(2); expect(second.has_more).toBe(false);
      expect(new Set([...first.items, ...second.items].map(item => item.measurement.id)).size).toBe(3);
      await expect(service.listMeasurements(owner, { ...query, metric: "body_weight", cursor: first.next_cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
      for (const invalid of [{ ...query, owner_id: "foreign" }, { ...query, from: "2026-02-30" }, { ...query, to: "2027-10-16" }, { ...query, limit: 101 }, { ...query, cursor: "not-cursor" }]) await expect(service.listMeasurements(owner, invalid)).rejects.toMatchObject({ status: 422 });
    });
    it("does not count observed/estimated measurements or sleep as user-confirmed results", async () => {
      const owner = randomUUID(), first = await service.createSleep(owner, sleep()), second = await service.createMeasurement(owner, measurement());
      await store.transact(owner, tx => tx.query("UPDATE lp2.records SET certainty='estimated' WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, [first.sleep_id, second.measurement_id]]));
      expect((await service.listSleep(owner, query)).summary).toMatchObject({ recorded_count: 0, sleep_minutes_known: 0, bed_interval_union_minutes: 0, excluded: { not_user_confirmed: 1 } });
      expect((await service.listMeasurements(owner, query)).summary).toMatchObject({ recorded_count: 0, excluded: { not_user_confirmed: 1 } });
    });
    it("round-trips typed rows, canonical refs, source provenance and replay; rejects corrupt bed restoration", async () => {
      const owner = randomUUID(), target = randomUUID(), original = sleep(), created = await service.createSleep(owner, original), measured = await service.createMeasurement(owner, measurement());
      const source = await store.transact(owner, async tx => {
        const connection = await registerRecord(tx, owner, "source_connection"); await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name) VALUES($1,$2,'synthetic health')", [owner, connection]);
        const id = await registerRecord(tx, owner, "source_item"); await tx.query("INSERT INTO lp2.source_items(owner_id,id,connection_id,content_hash,raw_text,state) VALUES($1,$2,$3,'health-test','synthetic measurement','applied')", [owner, id, connection]);
        await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=$2", [owner, measured.measurement_id, id]); return id;
      });
      const corrected = await service.correctMeasurement(owner, { ...measurement(), measurement_id: measured.measurement_id, expected_revisions: measured.refs, value: 66 });
      expect((await service.getMeasurement(owner, corrected.measurement_id)).measurement.source_item_id).toBe(source);
      const bundle = await exportLp2(store, owner); validateHealthRecovery(bundle.tables as Record<string, unknown[]>);
      await restoreLp2(store, target, bundle, owner);
      expect(await service.getSleep(target, created.sleep_id)).toEqual(await service.getSleep(owner, created.sleep_id));
      expect(await service.getMeasurement(target, measured.measurement_id)).toEqual(await service.getMeasurement(owner, measured.measurement_id));
      expect(await service.createSleep(target, original)).toEqual(created);
      const broken = structuredClone(bundle.tables) as Record<string, unknown[]>;
      (broken.sleep_observations[0] as { sleep_date: string }).sleep_date = "2026-10-15";
      expect(() => validateHealthRecovery(broken)).toThrow();
      const { operation_key: ignoredKey, ...content } = measurement();
      expect(ignoredKey).toBeTruthy();
      expect(healthRecoveryRows.health_measurements.safeParse({ owner_id: owner, id: randomUUID(), ...content, value: 65.1234 }).success).toBe(false);
    });
    it("rejects removing or moving the sleep classification and cancelling only the parent while its bed is active", async () => {
      const owner = randomUUID(), first = await service.createSleep(owner, sleep()), measured = await service.createMeasurement(owner, measurement());
      const before = await service.getSleep(owner, first.sleep_id);
      await expect(store.transact(owner, tx => tx.query("DELETE FROM lp2.domain_assignments WHERE owner_id=$1 AND record_id=$2 AND domain='sleep'", [owner, first.sleep_id]))).rejects.toMatchObject({ code: "23514" });
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.domain_assignments SET record_id=$3 WHERE owner_id=$1 AND record_id=$2 AND domain='sleep'", [owner, first.sleep_id, measured.measurement_id]))).rejects.toMatchObject({ code: "23514" });
      await expect(store.transact(owner, tx => tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, first.sleep_id]))).rejects.toMatchObject({ code: "23514" });
      expect(await service.getSleep(owner, first.sleep_id)).toEqual(before);
      const bundle = await exportLp2(store, owner), cancelledParent = structuredClone(bundle.tables) as Record<string, unknown[]>;
      (cancelledParent.records.find(raw => (raw as { id: string }).id === first.sleep_id) as { status: string }).status = "cancelled";
      expect(() => validateHealthRecovery(cancelledParent)).toThrow();
      const noDomain = structuredClone(bundle.tables) as Record<string, unknown[]>;
      noDomain.domain_assignments = noDomain.domain_assignments.filter(raw => (raw as { record_id: string }).record_id !== first.sleep_id);
      expect(() => validateHealthRecovery(noDomain)).toThrow();
    });
    it("restores a larger typed sleep history with keyed deferred validation and complete summary beyond the list cap", async () => {
      const owner = randomUUID(), target = randomUUID();
      for (let index = 0; index < 120; index++) await service.createSleep(owner, { ...sleep(), sleep_minutes: index, bed: null, note: `合成履歴 ${index}` });
      const bundle = await exportLp2(store, owner);
      await restoreLp2(store, target, bundle, owner);
      const first = await service.listSleep(target, { ...query, limit: 100 });
      expect(first.total).toBe(120); expect(first.items).toHaveLength(100); expect(first.summary).toMatchObject({ recorded_count: 120, sleep_minutes_known: 7140, quality_unknown_count: 120, bed_interval_union_minutes: 0 });
      const next = await service.listSleep(target, { ...query, limit: 100, cursor: first.next_cursor });
      expect(next.items).toHaveLength(20); expect(next.has_more).toBe(false);
      expect(new Set([...first.items, ...next.items].map(item => item.sleep.id)).size).toBe(120);
    }, 30000);
  });
}
suite("LP2 embedded health", () => new EmbeddedLp2Store());
if (process.env.LIFEPILOT_LP2_TEST_DATABASE_URL) suite("LP2 PostgreSQL health", () => new PgLp2Store(new Pool({ connectionString: process.env.LIFEPILOT_LP2_TEST_DATABASE_URL, options: "-c timezone=Asia/Tokyo" })));
