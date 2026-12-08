import { randomUUID as key } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DiaryExtraction } from "../../src/contracts/lp2-diary-extraction";
import { Lp2AiContextService } from "../../src/lp2/ai-context";
import type { DiaryExtractionModel } from "../../src/lp2/diary-extraction";
import { Lp2DiaryIngestionService } from "../../src/lp2/diary-ingestion";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { exportFormatVersion, exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { physicalSchemaVersion } from "../../src/lp2/schema";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import type { RecordRef } from "../../src/lp2/types";

type Event = DiaryExtraction["output"]["events"][number];
const text = "今日は9時から10時半まで散歩した。昼にカレーを食べた。牛乳を2本買って290円だった。代金はPayPayで290円払った。牛乳2本を冷蔵庫に入れた。明日は映画に行く予定。ジムには行かなかった。妹がケーキを焼いた。";
const observed = "2026-12-03T21:00:00+09:00";

/** A span of `quote` in `body` in code points, searching from the first occurrence of `near` when given. */
function span(body: string, quote: string, near?: string) {
  const from = near ? body.indexOf(near) : 0, index = body.indexOf(quote, from);
  if (from < 0 || index < 0) throw new Error(`${quote} not in text`);
  const start = Array.from(body.slice(0, index)).length;
  return { start, end: start + Array.from(quote).length, quote };
}
/** What a careful model answers for the mixed diary; the spans are read from the text it was sent. */
function mixedEvents(body: string): Event[] {
  const at = (quote: string, near?: string) => span(body, quote, near);
  const attr = (name: string, value: string | number, quote: string, near?: string) => ({ name, certainty: "explicit" as const, value, evidence: [at(quote, near)] });
  const today = { name: "local_date", certainty: "unknown" as const, value: null, evidence: [at("今日")] };
  const event = (id: string, type: string, quote: string, extra: Partial<Event> = {}): Event => ({
    id, classification: { type } as Event["classification"], factuality: "occurred", actor: "author", qualifiers: [], evidence: [at(quote)], attributes: [], relations: [], ...extra,
  });
  return [
    event("walk", "activity", "9時から10時半まで散歩した", { attributes: [attr("title", "散歩", "散歩"), today, attr("start", "09:00", "9時"), attr("end", "10:30", "10時半")] }),
    event("lunch", "meal", "昼にカレーを食べた", { attributes: [attr("title", "カレー", "カレー"), attr("item", "カレー", "カレー"), attr("meal_slot", "lunch", "昼"), today] }),
    event("milk", "purchase", "牛乳を2本買って290円だった", { attributes: [attr("item", "牛乳", "牛乳"), attr("quantity", 2, "2本"), attr("unit", "本", "2本"), attr("amount", 290, "290円"), today] }),
    event("pay", "payment", "代金はPayPayで290円払った", { attributes: [attr("amount", 290, "290円", "代金"), attr("method", "PayPay", "PayPay"), today], relations: [{ type: "paid_for", target_id: "milk", evidence: [at("代金")] }] }),
    event("fridge", "stock_change", "牛乳2本を冷蔵庫に入れた", { attributes: [attr("item", "牛乳", "牛乳", "牛乳2本を冷蔵庫")], relations: [{ type: "stock_from", target_id: "milk", evidence: [at("牛乳2本", "牛乳2本を冷蔵庫")] }] }),
    event("movie", "activity", "明日は映画に行く予定", { factuality: "planned" }),
    event("gym", "activity", "ジムには行かなかった", { factuality: "not_occurred" }),
    event("cake", "activity", "妹がケーキを焼いた", { actor: "other" }),
  ];
}
/** A model that throws each queued failure once, then answers the mixed diary for the text it receives. */
function model(failures: Error[] = []): DiaryExtractionModel & { calls: number } {
  return { model: "fixture", model_version: "1", calls: 0, async complete(request) {
    this.calls++;
    const failure = failures.shift();
    if (failure) throw failure;
    return { raw: JSON.stringify({ events: mixedEvents(request.input) }) };
  } };
}
const failure = (kind: string) => Object.assign(new Error(`synthetic ${kind}`), { kind });

describe("permissioned diary ingestion bridge (#230 C05)", () => {
  const store = new EmbeddedLp2Store(), ingestion = new Lp2IngestionService(store);
  let clock = new Date();
  const diary = new Lp2DiaryIngestionService(store, ingestion, { now: () => clock });
  beforeAll(() => store.initialize(), 120_000);
  afterAll(() => store.close());

  const count = async (owner: string, table: string) => Number((await store.query<{ n: string }>(owner, `SELECT count(*)::int AS n FROM lp2.${table} WHERE owner_id=$1`, [owner])).rows[0].n);
  const permit = async (owner: string, extra: Record<string, unknown> = {}, expected: RecordRef[] = []) =>
    diary.savePermission(owner, { operation_key: key(), expected_revisions: expected, enabled: true, allow_external_ai: false, destination: "local_only", expires_at: null, ...extra });
  const permissionRef = async (owner: string) => (await diary.getPermission(owner))!.ref;
  const save = (owner: string, raw_text = text, source?: { id: string; ref: RecordRef }) =>
    diary.saveSource(owner, { operation_key: key(), expected_revisions: source ? [source.ref] : [], ...(source ? { source_id: source.id } : {}), raw_text, observed_at: observed, timezone: "Asia/Tokyo" });
  const enqueue = async (owner: string, sourceId: string, destination = "local_only") =>
    diary.enqueueExtraction(owner, { operation_key: key(), expected_revisions: [(await diary.getSource(owner, sourceId)).ref], source_id: sourceId, destination });
  const extract = async (owner: string, sourceId: string, m = model()) => diary.runExtractionJob(owner, (await enqueue(owner, sourceId)).id, m);
  const byType = async (owner: string, sourceId: string, revision: number) =>
    Object.fromEntries((await diary.listProvenanceForSource(owner, sourceId)).filter(p => p.diary_source_revision === revision).map(p => [p.event_classification, p]));
  const preview = (owner: string, id: string) => ingestion.preview(owner, { source_item_id: id });

  it("installs the diary tables at physical version 36", async () => {
    const owner = key();
    expect((await store.query<{ version: number }>(owner, "SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: physicalSchemaVersion }]);
    expect(physicalSchemaVersion).toBe(36);
    for (const table of ["diary_ingestion_permissions", "diary_ingestion_sources", "diary_ingestion_jobs", "diary_ingestion_provenance"]) expect(await count(owner, table)).toBe(0);
  });

  it("saves diary text durably with no AI permission at all, and versions only a changed text", async () => {
    const owner = key(), first = await save(owner);
    expect(first).toMatchObject({ source_revision: 1, content_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await diary.getPermission(owner)).toBeNull();
    const source = await diary.getSource(owner, first.source_id);
    expect(source).toMatchObject({ raw_text: text, source_revision: 1, timezone: "Asia/Tokyo", observed_at: "2026-12-03T12:00:00.000Z" });
    expect((await save(owner, text, source)).source_revision).toBe(1);
    const edited = await save(owner, `${text}夜は早く寝た。`, source);
    expect(edited).toMatchObject({ source_id: first.source_id, source_revision: 2 });
    expect((await diary.getSource(owner, first.source_id)).raw_text).toBe(`${text}夜は早く寝た。`);
    expect(await count(owner, "source_items")).toBe(0);
  });

  it("is isolated from food_planning: that permission neither allows diary extraction nor revokes it, and no AI Context is touched", async () => {
    const owner = key(), ai = new Lp2AiContextService(store, { now: () => new Date("2093-05-31T20:00:00+09:00") });
    const grant = () => ai.grant(owner, { operation_key: key(), expected_revisions: [], purpose: "food_planning", destination: "synthetic", period: { from: "2093-05-25", to: "2093-06-07" }, timezone: "Asia/Tokyo" });
    const food = await grant(), source = await save(owner);
    await expect(enqueue(owner, source.source_id)).rejects.toMatchObject({ code: "source_stopped" });
    await permit(owner);
    const job = await enqueue(owner, source.source_id);
    await ai.revoke(owner, { operation_key: key(), expected_revisions: food.refs.filter(r => r.type === "ai_permission"), permission_id: food.permission_id });
    expect((await diary.runExtractionJob(owner, job.id, model())).state).toBe("extracted");
    // Revoking the diary permission leaves a food_planning permission as it is.
    const again = await grant();
    await diary.revokePermission(owner, { operation_key: key(), expected_revisions: [await permissionRef(owner)] });
    expect((await store.query<{ status: string }>(owner, "SELECT status FROM lp2.records WHERE owner_id=$1 AND id=$2", [owner, again.permission_id])).rows).toEqual([{ status: "active" }]);
    expect(await count(owner, "ai_contexts")).toBe(0);
    // The diary items went to the diary's own manual connection, never the AI consultation connection.
    const connections = (await store.query<{ method: string; n: number }>(owner, "SELECT k.method,count(*)::int AS n FROM lp2.source_items s JOIN lp2.ingestion_connections k ON k.owner_id=s.owner_id AND k.id=s.connection_id WHERE s.owner_id=$1 GROUP BY k.method", [owner])).rows;
    expect(connections).toEqual([{ method: "manual", n: 5 }]);
  });

  it("refuses external AI without allow_external_ai, an expired permission and a revoked one, at queueing and again when running", async () => {
    const owner = key(), source = await save(owner);
    clock = new Date("2026-12-03T21:00:00+09:00");
    try {
      await permit(owner, { expires_at: "2026-12-03T22:00:00+09:00" });
      await expect(enqueue(owner, source.source_id, "external_ai")).rejects.toMatchObject({ code: "source_stopped" });
      await expect(permit(owner, { destination: "external_ai", allow_external_ai: false }, [await permissionRef(owner)])).rejects.toMatchObject({ code: "invalid_input" });
      const queued = await enqueue(owner, source.source_id);
      clock = new Date("2026-12-03T22:30:00+09:00");
      const m = model();
      await expect(diary.runExtractionJob(owner, queued.id, m)).rejects.toMatchObject({ code: "ai_permission_expired" });
      expect(await diary.getJob(owner, queued.id)).toMatchObject({ state: "failed", error_kind: "ai_permission_expired", retryable: false });
      await expect(enqueue(owner, source.source_id)).rejects.toMatchObject({ code: "ai_permission_expired" });
      await permit(owner, { expires_at: null }, [await permissionRef(owner)]);
      const second = await enqueue(owner, source.source_id);
      await diary.revokePermission(owner, { operation_key: key(), expected_revisions: [await permissionRef(owner)] });
      await expect(diary.runExtractionJob(owner, second.id, m)).rejects.toMatchObject({ code: "source_stopped" });
      await expect(enqueue(owner, source.source_id)).rejects.toMatchObject({ code: "source_stopped" });
      // No text was sent to the model and nothing was received.
      expect(m.calls).toBe(0);
      expect(await count(owner, "source_items")).toBe(0);
      expect(await diary.getSource(owner, source.source_id)).toMatchObject({ raw_text: text });
    } finally { clock = new Date(); }
  });

  it("ingests a mixed diary once, keeps a changed diary for review, blocks a blind payment, and undoes while keeping text and provenance", async () => {
    const owner = key(), source = await save(owner);
    await permit(owner);
    const run = await extract(owner, source.source_id);
    expect(run).toMatchObject({ state: "extracted", error: null, summary: { candidate_count: 4, manual_only_count: 1, excluded_count: 3, received_count: 5, duplicate_count: 0 } });
    expect(run.summary!.excluded.map(e => [e.classification, e.reasons])).toEqual([["activity", ["planned"]], ["activity", ["not_occurred"]], ["activity", ["non_author_actor"]]]);
    const items = await byType(owner, source.source_id, 1);
    expect(Object.keys(items).sort()).toEqual(["activity", "meal", "payment", "purchase", "stock_change"]);
    expect(items.stock_change).toMatchObject({ disposition: "manual_only", reason: "stock_change_requires_manual_inventory_action", related_fingerprints: [items.purchase.event_fingerprint] });
    expect(items.payment.warnings.map(w => w.code)).toContain("paid_for_purchase");
    for (const item of Object.values(items)) expect((await ingestion.get(owner, item.source_item_id)).state).toBe("needs_review");
    expect((await ingestion.get(owner, items.purchase.source_item_id))).toMatchObject({ raw_text: "牛乳を2本買って290円だった", external_id: items.purchase.event_fingerprint, source_revision: "1", observed_on: "2026-12-03" });

    // The same source revision again: every item is a duplicate and nothing new is received.
    const rerun = await extract(owner, source.source_id);
    expect(rerun.summary).toMatchObject({ received_count: 0, duplicate_count: 5 });
    expect(rerun.source_item_ids.sort()).toEqual(run.source_item_ids.sort());
    expect(await count(owner, "source_items")).toBe(5);

    // A payment is never linked blindly: it previews as a conflict and refuses a batch.
    const pay = await preview(owner, items.payment.source_item_id);
    expect(pay.conflict).toBe(true);
    const ready = await Promise.all([items.activity, items.meal, items.purchase].map(i => preview(owner, i.source_item_id)));
    for (const p of ready) expect([p.conflict, p.similar.length, p.version_selection_required]).toEqual([false, 0, false]);
    await expect(ingestion.applyBatch(owner, { operation_key: key(), expected_revisions: [], items: [...ready, pay].map(p => ({ source_item_id: p.item.id, preview_digest: p.digest })) })).rejects.toMatchObject({ code: "source_batch_review" });
    expect(await count(owner, "purchases")).toBe(0);
    await ingestion.applyBatch(owner, { operation_key: key(), expected_revisions: [], items: ready.map(p => ({ source_item_id: p.item.id, preview_digest: p.digest })) });
    expect([await count(owner, "activities"), await count(owner, "food_entries"), await count(owner, "purchases"), await count(owner, "transactions")]).toEqual([1, 1, 1, 1]);
    // The purchase received no stock, and the stock change moved nothing.
    expect(await count(owner, "stock_movements")).toBe(0);
    expect((await store.query<{ stock_effect: string }>(owner, "SELECT stock_effect FROM lp2.purchase_lines WHERE owner_id=$1", [owner])).rows).toEqual([{ stock_effect: "none" }]);

    // Undo the purchase: its facts are cancelled, the received text and the diary provenance stay.
    const undo = await ingestion.cancelPreview(owner, items.purchase.source_item_id);
    await ingestion.cancel(owner, { operation_key: key(), source_item_id: items.purchase.source_item_id, expected_revisions: undo.refs, preview_digest: undo.digest });
    expect(await ingestion.get(owner, items.purchase.source_item_id)).toMatchObject({ state: "rejected", raw_text: "牛乳を2本買って290円だった" });
    expect((await store.query<{ status: string }>(owner, "SELECT r.status FROM lp2.purchases p JOIN lp2.records r USING(owner_id,id) WHERE p.owner_id=$1", [owner])).rows).toEqual([{ status: "cancelled" }]);
    expect((await byType(owner, source.source_id, 1)).purchase).toMatchObject({ event_fingerprint: items.purchase.event_fingerprint, source_item_state: "rejected" });

    // The diary edited after these sentences: each event is a new version of the same identity, to be reviewed.
    await save(owner, `${text}夜は早く寝た。`, await diary.getSource(owner, source.source_id));
    const edited = await extract(owner, source.source_id);
    expect(edited.summary).toMatchObject({ received_count: 5, duplicate_count: 0 });
    const versions = await byType(owner, source.source_id, 2);
    expect(versions.activity.event_fingerprint).toBe(items.activity.event_fingerprint);
    expect(await ingestion.get(owner, versions.activity.source_item_id)).toMatchObject({ state: "needs_review", source_revision: "2" });
    expect((await preview(owner, versions.activity.source_item_id)).conflict).toBe(true);
    expect((await preview(owner, versions.meal.source_item_id)).conflict).toBe(true);
    expect((await preview(owner, versions.payment.source_item_id))).toMatchObject({ conflict: true, version_selection_required: true });
    expect(await count(owner, "activities")).toBe(1);
  });

  it("marks a failed model call failed and retryable with nothing received, and a retry of the same job succeeds", async () => {
    const owner = key(), source = await save(owner);
    await permit(owner);
    const job = await enqueue(owner, source.source_id), m = model([failure("timeout")]);
    const failed = await diary.runExtractionJob(owner, job.id, m);
    expect(failed).toMatchObject({ state: "failed", error: { kind: "timeout", retryable: true }, source_item_ids: [] });
    expect(await count(owner, "source_items")).toBe(0);
    expect(await count(owner, "diary_ingestion_provenance")).toBe(0);
    const retried = await diary.runExtractionJob(owner, job.id, m);
    expect(retried).toMatchObject({ state: "extracted", error: null, summary: { received_count: 5 } });
    expect(await diary.getJob(owner, job.id)).toMatchObject({ state: "extracted", attempt: 2, error_kind: null, model: "fixture", resolver_version: "diary-resolution/v1" });
    expect(await count(owner, "source_items")).toBe(5);
    // An extracted job is not run again, and a refused answer is not retried.
    await expect(diary.runExtractionJob(owner, job.id, m)).rejects.toMatchObject({ code: "diary_job_not_runnable" });
    const refused = await diary.runExtractionJob(owner, (await enqueue(owner, source.source_id)).id, model([failure("refused")]));
    expect(refused).toMatchObject({ state: "failed", error: { kind: "refused", retryable: false } });
  });

  it("does not run a job for an older text, and a cancelled job receives nothing", async () => {
    const owner = key(), source = await save(owner);
    await permit(owner);
    const stale = await enqueue(owner, source.source_id);
    await save(owner, `${text}夜は早く寝た。`, await diary.getSource(owner, source.source_id));
    expect(await diary.runExtractionJob(owner, stale.id, model())).toMatchObject({ state: "failed", error: { kind: "stale", retryable: false } });
    const job = await enqueue(owner, source.source_id);
    await diary.cancelJob(owner, { operation_key: key(), expected_revisions: [(await diary.getJob(owner, job.id)).ref], job_id: job.id });
    await expect(diary.runExtractionJob(owner, job.id, model())).rejects.toMatchObject({ code: "diary_job_not_runnable" });
    expect(await count(owner, "source_items")).toBe(0);
  });

  it("exports an owner with diary permissions, texts and jobs, leaving diary records out of the recovery bundle", async () => {
    const owner = key(), source = await save(owner);
    await permit(owner);
    expect((await extract(owner, source.source_id)).state).toBe("extracted");
    const bundle = await exportLp2(store, owner);
    expect(bundle.schema_version).toBe(exportFormatVersion);
    expect(bundle.tables.records.some(r => (r.record_type as string).startsWith("diary_ingestion_"))).toBe(false);
    expect(bundle.tables.source_items).toHaveLength(5);
    const restored = key();
    await restoreLp2(store, restored, bundle, owner);
    expect(await count(restored, "source_items")).toBe(5);
    expect(await count(restored, "diary_ingestion_sources")).toBe(0);
  });
});
