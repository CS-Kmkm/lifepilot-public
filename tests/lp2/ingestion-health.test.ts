import { randomUUID as key } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2HealthService } from "../../src/lp2/health";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import type { IngestionCandidate } from "../../src/contracts/lp2-ingestion";

/** #200: sleep and measurement candidates from a health export, their automatic replacement, batch apply and coverage. */
describe("health export candidates", () => {
  const store = new EmbeddedLp2Store(), ingestion = new Lp2IngestionService(store), health = new Lp2HealthService(store);
  beforeAll(() => store.initialize(), 120000); afterAll(() => store.close());
  const connection = async (owner: string) => (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "ヘルスケア", method: "file", authorized: true, auto_apply: false, external_send: false })).id;
  const receive = (owner: string, c: string, candidate: IngestionCandidate, external: string = key(), raw = `sample ${external}`) =>
    ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id: c, external_id: external, source_revision: null, raw_text: raw, observed_on: "2026-10-21", candidate });
  const apply = async (owner: string, id: string) => {
    const p = await ingestion.preview(owner, { source_item_id: id });
    return ingestion.apply(owner, { operation_key: key(), source_item_id: id, expected_revisions: p.refs, preview_digest: p.digest, acknowledge_similar: p.similar.length > 0 });
  };
  const sleep = (minutes: number, bed = true): IngestionCandidate => ({ kind: "sleep", content: { sleep_date: "2026-10-21", timezone: "Asia/Tokyo", sleep_minutes: minutes, quality: null, note: null,
    bed: bed ? { kind: "interval", start: "2026-10-20T23:10:00+09:00", end: "2026-10-21T06:40:00+09:00", timezone: "Asia/Tokyo" } : null } });
  const steps = (value: number, day = "2026-10-21", source = "合成のWatch"): IngestionCandidate => ({ kind: "measurement", content: { measured_on: day, measured_at: null, timezone: "Asia/Tokyo", metric: "step_count", value, unit: "steps", method: "device", source_label: source, note: null } });
  const weighed = (value: number) => ({ measured_on: "2026-10-21", measured_at: "2026-10-21T07:05:00+09:00", timezone: "Asia/Tokyo", metric: "body_weight" as const, value, unit: "kg" as const, method: "device" as const, source_label: "合成の体重計", note: null });
  const weight = (value: number): IngestionCandidate => ({ kind: "measurement", content: weighed(value) });

  it("applies a night's sleep with its bed interval, and cancelling the import cancels both", async () => {
    const owner = key(), c = await connection(owner);
    const item = await receive(owner, c, sleep(420));
    const preview = await ingestion.preview(owner, { source_item_id: item.id });
    expect(preview.effects[0]).toContain("睡眠を追加: 2026-10-21 / 睡眠 420分 / 就床");
    await apply(owner, item.id);
    const applied = await ingestion.get(owner, item.id);
    expect(applied.effects.map(e => e.type).sort()).toEqual(["activity", "sleep_observation"]);
    expect(applied.effects.find(e => e.type === "sleep_observation")!.href).toMatch(/^\/records\/sleep\//);
    const tables = (await exportLp2(store, owner)).tables;
    expect(tables.sleep_observations).toMatchObject([{ sleep_date: "2026-10-21", sleep_minutes: 420 }]);
    expect(tables.activities).toMatchObject([{ activity_kind: "bed_interval" }]);
    const cancel = await ingestion.cancelPreview(owner, item.id);
    await ingestion.cancel(owner, { operation_key: key(), source_item_id: item.id, expected_revisions: cancel.refs, preview_digest: cancel.digest });
    const after = (await exportLp2(store, owner)).tables;
    expect(after.records.filter(r => r.record_type === "sleep_observation" || r.record_type === "activity").map(r => r.status)).toEqual(["cancelled", "cancelled"]);
    // A night without an in-bed sample keeps no bed interval: none is made up from the sleep stages.
    const plain = await receive(owner, c, sleep(300, false));
    await apply(owner, plain.id);
    expect((await ingestion.get(owner, plain.id)).effects.map(e => e.type)).toEqual(["sleep_observation"]);
  });

  it("records a day's steps as a measurement and shows another source's steps on that day as a similar record", async () => {
    const owner = key(), c = await connection(owner);
    await apply(owner, (await receive(owner, c, steps(8123))).id);
    const other = await receive(owner, c, steps(7990, "2026-10-21", "合成のiPhone"));
    const preview = await ingestion.preview(owner, { source_item_id: other.id });
    expect(preview.similar).toHaveLength(1);
    expect(preview.similar[0].title).toBe("歩数 2026-10-21");
    expect((await exportLp2(store, owner)).tables.health_measurements).toMatchObject([{ metric: "step_count", value: 8123, unit: "steps", method: "device", source_label: "合成のWatch" }]);
  });

  it("replaces an untouched applied version with a changed export version without asking", async () => {
    const owner = key(), c = await connection(owner), id = JSON.stringify(["steps", "合成のWatch", "2026-10-21"]);
    const first = await receive(owner, c, steps(4000), id, "4000");
    await apply(owner, first.id);
    const second = await receive(owner, c, steps(9100), id, "9100");
    expect(second.state).toBe("applied");
    expect((await ingestion.get(owner, first.id))).toMatchObject({ state: "rejected", reason: "書き出し直しの新しい値で置き換え（原文保持）" });
    expect((await ingestion.get(owner, second.id))).toMatchObject({ state: "applied", reason: "書き出し直しの新しい値で自動更新" });
    const rows = (await exportLp2(store, owner)).tables;
    const active = rows.health_measurements.filter(m => rows.records.find(r => r.id === m.id)!.status === "active");
    expect(active).toMatchObject([{ value: 9100 }]);
    // The same content again is a replay, not a third version.
    expect(await receive(owner, c, steps(9100), id, "9100")).toMatchObject({ duplicate: true, id: second.id });
  });

  it("does not replace a record the owner corrected, or while another version waits", async () => {
    const owner = key(), c = await connection(owner), id = JSON.stringify(["HKQuantityTypeIdentifierBodyMass", "合成の体重計", "2026-10-21T07:05:00+09:00"]);
    const first = await receive(owner, c, weight(60.2), id, "60.2");
    await apply(owner, first.id);
    const measurement = (await ingestion.get(owner, first.id)).effects[0];
    const view = await health.getMeasurement(owner, measurement.id);
    const { measured_on, measured_at, timezone, metric, unit, method, source_label } = view.measurement;
    await health.correctMeasurement(owner, { operation_key: key(), measurement_id: measurement.id, expected_revisions: view.refs, measured_on, measured_at, timezone, metric, unit, method, source_label, value: 60.4, note: "本人が直した" });
    const changed = await receive(owner, c, weight(60.3), id, "60.3");
    expect(changed.state).toBe("needs_review");
    expect((await health.getMeasurement(owner, measurement.id)).measurement.value).toBe(60.4);
    // Another owner: an untouched record, but an earlier changed version still waits for review.
    const other = key(), oc = await connection(other);
    const a = await receive(other, oc, weight(70), id, "70");
    await apply(other, a.id);
    const similar = await health.createMeasurement(other, { operation_key: key(), ...weighed(70.5), method: "manual", source_label: null });
    expect(similar.measurement_id).toBeTruthy();
    expect((await receive(other, oc, weight(70.1), id, "70.1")).state).toBe("needs_review");
    expect((await receive(other, oc, weight(70.2), id, "70.2")).state).toBe("needs_review");
  });

  it("applies checked candidates together, all or none", async () => {
    const owner = key(), c = await connection(owner);
    const items = [await receive(owner, c, steps(5000, "2026-10-01")), await receive(owner, c, steps(6000, "2026-10-02")), await receive(owner, c, sleep(400))];
    const previews = await Promise.all(items.map(i => ingestion.preview(owner, { source_item_id: i.id })));
    // A wrong digest refuses the whole batch: nothing is applied.
    await expect(ingestion.applyBatch(owner, { operation_key: key(), expected_revisions: [], items: previews.map((p, i) => ({ source_item_id: items[i].id, preview_digest: i === 2 ? "0".repeat(64) : p.digest })) }))
      .rejects.toMatchObject({ code: "source_preview_changed" });
    expect((await exportLp2(store, owner)).tables.health_measurements).toHaveLength(0);
    await ingestion.applyBatch(owner, { operation_key: key(), expected_revisions: [], items: previews.map((p, i) => ({ source_item_id: items[i].id, preview_digest: p.digest })) });
    for (const item of items) expect((await ingestion.get(owner, item.id)).state).toBe("applied");
    // A candidate with a similar record is reviewed one by one.
    const again = await receive(owner, c, steps(5100, "2026-10-01", "合成のiPhone"));
    const preview = await ingestion.preview(owner, { source_item_id: again.id });
    await expect(ingestion.applyBatch(owner, { operation_key: key(), expected_revisions: [], items: [{ source_item_id: again.id, preview_digest: preview.digest }] })).rejects.toMatchObject({ code: "source_batch_review" });
  });

  it("records what an import covered, including a period with no samples, and keeps it through a restore", async () => {
    const owner = key(), c = await connection(owner);
    await ingestion.recordCoverage(owner, { operation_key: key(), expected_revisions: [], connection_id: c, periods: [
      { data_type: "sleep", from_date: "2026-10-01", to_date: "2026-10-10", state: "success", timezone: "Asia/Tokyo", source_label: null, sample_count: 0 },
      { data_type: "step_count", from_date: "2026-10-01", to_date: "2026-10-10", state: "partial", timezone: "Asia/Tokyo", source_label: "合成のWatch", sample_count: 120 },
    ] });
    await ingestion.recordCoverage(owner, { operation_key: key(), expected_revisions: [], connection_id: c, periods: [
      { data_type: "step_count", from_date: "2026-10-11", to_date: "2026-10-20", state: "success", timezone: "Asia/Tokyo", source_label: "合成のiPhone", sample_count: 99 },
    ] });
    const latest = await ingestion.list(owner, { kind: "periods", connection_id: c });
    expect(latest.items).toMatchObject([
      { data_type: "sleep", to_date: "2026-10-10", sample_count: 0 },
      { data_type: "step_count", to_date: "2026-10-20", source_label: "合成のiPhone" },
    ]);
    // A stopped source records nothing.
    const stopped = (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "停止中", method: "manual", authorized: false, auto_apply: false, external_send: false })).id;
    await expect(ingestion.recordCoverage(owner, { operation_key: key(), expected_revisions: [], connection_id: stopped, periods: [{ data_type: "sleep", from_date: "2026-10-01", to_date: "2026-10-01", state: "success", timezone: "Asia/Tokyo", source_label: null, sample_count: 0 }] }))
      .rejects.toMatchObject({ code: "source_stopped" });
    const bundle = await exportLp2(store, owner), target = key();
    expect(bundle.tables.coverage).toHaveLength(3);
    await restoreLp2(store, target, bundle, owner);
    expect((await exportLp2(store, target)).tables.coverage.map(r => r.sample_count).sort()).toEqual([0, 120, 99].sort());
  });
});
