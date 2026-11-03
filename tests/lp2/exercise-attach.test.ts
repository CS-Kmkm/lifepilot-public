import { randomUUID as key } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IngestionCandidate, IngestionPreview } from "../../src/contracts/lp2-ingestion";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { pastSessionsUrl } from "../../src/features/lp2/exercise/exerciseApi";
import { Lp2ExerciseService } from "../../src/lp2/exercise";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { z } from "zod";
import { expectedRevisions, operationKey, requestHash, uuid } from "../../src/lp2/kernel";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store } from "../../src/lp2/types";

/** #161: an exercise detail on an existing generic Activity, a cancellation that keeps the Activity, and an observation confirmed as an actual. */
// A random far-future day keeps a shared database free of records on real near dates; every case also has its own owner.
const day = new Date(Date.UTC(2180, 0, 1) + Math.floor(Math.random() * 6000) * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const period = { from: day, to: day, tz: zone };
const duration = (duration_minutes: number) => ({ kind: "duration" as const, local_date: day, duration_minutes });
const items = [{ name: "Squat", sets: 3, reps: 10 }];
const plan = (title = "Evening run") => ({ operation_key: key(), title, items: [{ name: title, distance_m: "5000" }], time: { kind: "date", local_date: day, estimated_minutes: 30 }, domains: ["exercise"] });

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, exercise: Lp2ExerciseService, activities: Lp2ActivityService, ingestion: Lp2IngestionService;
    beforeAll(async () => { store = factory(); await store.initialize(); exercise = new Lp2ExerciseService(store); activities = new Lp2ActivityService(store); ingestion = new Lp2IngestionService(store); }, 120_000);
    afterAll(async () => { await store?.close(); });
    const generic = (owner: string, title = "Gym", domains: string[] = []) => activities.createActivity(owner, { operation_key: key(), title, time: duration(40), domains });
    const current = async (owner: string, id: string) => (await activities.getActivity(owner, id)).refs[0];
    const attach = async (owner: string, activity: string, detail: object = { items }) => exercise.attachSession(owner, { operation_key: key(), activity: await current(owner, activity), ...detail });
    const planDecision = async (owner: string, planId: string) => { const refs = (await exercise.getEntry(owner, planId)).decision_refs; return { plan: refs[0], schedule: refs[1], linked_activities: refs.slice(2) }; };
    const cancel = async (owner: string, entry: string, activity_action?: "keep" | "cancel") =>
      exercise.cancelEntry(owner, { operation_key: key(), entry_id: entry, expected_revisions: (await exercise.getEntry(owner, entry)).cancel_refs, ...(activity_action ? { activity_action } : {}) });
    const sessions = async (owner: string, status = "active", outcome?: string) => exercise.listEntries(owner, { ...period, status, kind: "session", ...(outcome ? { outcome } : {}) });

    it("attaches an exercise detail to an existing generic Activity once, adding the exercise Domain through its correction", async () => {
      const owner = key(), gym = await generic(owner);
      const attached = await attach(owner, gym.activity_id);
      expect(attached.refs).toEqual([{ type: "exercise_entry", id: attached.entry_id, revision: 1 }, { type: "activity", id: gym.activity_id, revision: 2 }]);
      const view = await activities.getActivity(owner, gym.activity_id);
      expect(view.activity).toMatchObject({ title: "Gym", status: "active", revision: 2, domains: ["exercise"], time: duration(40) });
      expect(view.exercise_session).toEqual({ type: "exercise_entry", id: attached.entry_id, revision: 1 });
      expect(await exercise.getEntry(owner, attached.entry_id)).toMatchObject({ kind: "session", title: "Gym", outcome: "performed", from_plan_ref: null, items: [{ name: "Squat", sets: 3, reps: 10 }] });
      expect((await sessions(owner)).summary.sessions).toBe(1);
      // An Activity that already has the Domain keeps its revision; a second active detail is refused.
      const run = await generic(owner, "Run", ["exercise"]);
      expect((await attach(owner, run.activity_id)).refs[1]).toEqual({ type: "activity", id: run.activity_id, revision: 1 });
      await expect(attach(owner, gym.activity_id)).rejects.toMatchObject({ code: "exercise_conflict", status: 409 });
      // Stale, cancelled, non-generic and foreign Activities are refused without a partial write.
      await expect(exercise.attachSession(owner, { operation_key: key(), activity: gym.refs[0], items })).rejects.toMatchObject({ code: "revision_conflict" });
      const gone = await generic(owner, "Gone");
      await activities.cancelActivity(owner, { operation_key: key(), activity_id: gone.activity_id, expected_revisions: gone.refs });
      await expect(attach(owner, gone.activity_id)).rejects.toMatchObject({ code: "exercise_conflict", status: 409 });
      const bed = await activities.createActivity(owner, { operation_key: key(), title: null, activity_kind: "bed_interval", time: { kind: "interval", start: `${day}T23:00:00+09:00`, end: `${day}T23:30:00+09:00`, timezone: zone }, domains: ["sleep"] });
      await expect(attach(owner, bed.activity_id)).rejects.toMatchObject({ code: "exercise_conflict", status: 409 });
      const foreign = await generic(key(), "Foreign");
      await expect(exercise.attachSession(owner, { operation_key: key(), activity: foreign.refs[0], items })).rejects.toMatchObject({ code: "not_found", status: 404 });
      expect((await sessions(owner)).summary.sessions).toBe(2);
    });

    it("attaches from a pending plan: the plan's snapshot, the plan link and a performed plan, with the same plan checks as record_from_plan", async () => {
      const owner = key(), planned = await exercise.createPlan(owner, plan()), walk = await generic(owner, "Run outside");
      await expect(attach(owner, walk.activity_id, { plan: await planDecision(owner, planned.entry_id), menu_ref: { type: "exercise_menu", id: key(), revision: 1 } })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      await expect(attach(owner, walk.activity_id, { plan: await planDecision(owner, planned.entry_id), items })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      const attached = await attach(owner, walk.activity_id, { plan: await planDecision(owner, planned.entry_id) });
      // The Domain correction and the new plan link are two revisions of the Activity.
      expect(attached.refs.map(r => [r.type, r.revision])).toEqual([["exercise_entry", 1], ["activity", 3], ["exercise_entry", 1]]);
      const entry = await exercise.getEntry(owner, attached.entry_id);
      expect(entry).toMatchObject({ from_plan_ref: { type: "exercise_entry", id: planned.entry_id }, items: [{ name: "Evening run", distance_m: "5000.000" }] });
      const detail = await exercise.getEntry(owner, planned.entry_id);
      expect(detail.outcome).toBe("performed");
      expect(detail.actual!.activities.map(a => a.entry_ref?.id)).toEqual([attached.entry_id]);
      expect((await activities.getActivity(owner, walk.activity_id)).activity.schedules.map(s => s.id)).toEqual([planned.refs[1].id]);
      // An Activity already linked to a plan (an unconfirmed candidate) takes the plan's detail without a second link.
      const second = await exercise.createPlan(owner, plan("Second plan")), candidate = await generic(owner, "Linked candidate", ["exercise"]);
      await store.transact(owner, async tx => { await tx.query("INSERT INTO lp2.schedule_activity_links(owner_id,activity_id,schedule_id) VALUES($1,$2,$3)", [owner, candidate.activity_id, second.refs[1].id]); await tx.query("UPDATE lp2.records SET certainty='estimated' WHERE owner_id=$1 AND id=$2", [owner, candidate.activity_id]); });
      const linkedAttach = await attach(owner, candidate.activity_id, { plan: await planDecision(owner, second.entry_id) });
      expect(linkedAttach.refs[1]).toEqual({ type: "activity", id: candidate.activity_id, revision: 1 });
      expect((await activities.getActivity(owner, candidate.activity_id)).activity.schedules.map(s => s.id)).toEqual([second.refs[1].id]);
      // Its time is still unconfirmed, so the session reads as unconfirmed and the plan stays pending (the #94 rule).
      expect((await exercise.getEntry(owner, linkedAttach.entry_id)).outcome).toBe("pending");
      expect((await exercise.getEntry(owner, second.entry_id)).outcome).toBe("pending");
      // 2026-10-27 「記録Xと同じ」: the exact Query of the past-session list offers the confirmed session, never the unconfirmed one.
      const offered = Object.fromEntries(new URL(pastSessionsUrl({ from: day, to: day }, zone), "http://local").searchParams);
      const past = await exercise.listEntries(owner, { ...offered, limit: Number(offered.limit) });
      expect(past.items.map(entry => entry.id)).toEqual([attached.entry_id]);
      expect((await sessions(owner)).items.map(entry => entry.id).sort()).toEqual([attached.entry_id, linkedAttach.entry_id].sort());
      // A plan with an actual is not carried out again.
      const other = await generic(owner, "Second run");
      await expect(attach(owner, other.activity_id, { plan: await planDecision(owner, planned.entry_id) })).rejects.toMatchObject({ code: "exercise_conflict", status: 409 });
    });

    it("cancels a session keeping its Activity, which stays a generic actual of the plan and can take a new detail", async () => {
      const owner = key(), planned = await exercise.createPlan(owner, plan());
      const recorded = await exercise.recordFromPlan(owner, { operation_key: key(), ...(await planDecision(owner, planned.entry_id)), changes: { duration_minutes: 20 } });
      const time = recorded.refs[1].id;
      await expect(exercise.cancelEntry(owner, { operation_key: key(), entry_id: planned.entry_id, expected_revisions: (await exercise.getEntry(owner, planned.entry_id)).cancel_refs, activity_action: "keep" })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      const kept = await cancel(owner, recorded.entry_id, "keep");
      expect(kept.refs[1]).toEqual(await current(owner, time));
      const view = await activities.getActivity(owner, time);
      expect(view.activity).toMatchObject({ status: "active", domains: ["exercise"], time: duration(20) });
      expect(view.exercise_session).toBeNull();
      expect(view.activity.schedules.map(s => s.id)).toEqual([planned.refs[1].id]);
      // The kept Activity is still a confirmed actual of the plan; the cancelled session is neither a session nor performed.
      expect((await exercise.getEntry(owner, planned.entry_id)).outcome).toBe("performed");
      expect((await exercise.getEntry(owner, planned.entry_id)).actual!.activities.map(a => a.entry_ref)).toEqual([null]);
      expect((await sessions(owner, "all")).summary.sessions).toBe(0);
      expect((await sessions(owner, "all", "performed")).items).toEqual([]);
      expect((await sessions(owner, "cancelled")).items.map(e => e.id)).toEqual([recorded.entry_id]);
      // A new detail on the same Activity, beside the cancelled one.
      const again = await attach(owner, time, { items: [{ name: "Intervals" }] });
      expect((await activities.getActivity(owner, time)).exercise_session?.id).toBe(again.entry_id);
      expect((await exercise.getEntry(owner, planned.entry_id)).actual!.activities.map(a => a.entry_ref?.id)).toEqual([again.entry_id]);
      expect((await sessions(owner, "all", "performed")).items.map(e => e.id)).toEqual([again.entry_id]);
      // The Activity of an active session still cannot be cancelled on its own.
      await expect(activities.cancelActivity(owner, { operation_key: key(), activity_id: time, expected_revisions: [await current(owner, time)] })).rejects.toThrow();
      // Omitted still cancels the Activity, as before #161.
      await cancel(owner, again.entry_id);
      expect((await activities.getActivity(owner, time)).activity.status).toBe("cancelled");
      // A cancelled Activity shows its last cancelled session as history in the plan, as before #161.
      expect((await exercise.getEntry(owner, planned.entry_id)).actual!.activities.map(a => a.entry_ref?.id)).toEqual([again.entry_id]);
    });

    it("keeps the request of an omitted activity_action as before #161, and an explicit cancel is a different request", async () => {
      const owner = key(), made = await exercise.createSession(owner, { operation_key: key(), title: "Swim", items, time: duration(30), domains: ["exercise"] });
      const body = { operation_key: key(), entry_id: made.entry_id, expected_revisions: (await exercise.getEntry(owner, made.entry_id)).cancel_refs };
      // The request as the schema before #161 normalized it, with no activity_action property.
      const before = requestHash("exercise.entry.cancel", z.strictObject({ operation_key: operationKey, entry_id: uuid, expected_revisions: expectedRevisions }).parse(body));
      const first = await exercise.cancelEntry(owner, body);
      const stored = (await store.query<{ request_hash: string }>(owner, "SELECT request_hash FROM lp2.operations WHERE owner_id=$1 AND operation_key=$2", [owner, body.operation_key])).rows[0];
      expect(stored.request_hash).toBe(before);
      expect(await exercise.cancelEntry(owner, body)).toEqual(first);
      await expect(exercise.cancelEntry(owner, { ...body, activity_action: "cancel" })).rejects.toMatchObject({ status: 409 });
    });

    it("restores kept and attached sessions and refuses two active details or an active detail on a cancelled Activity", async () => {
      const owner = key(), gym = await generic(owner);
      const first = await attach(owner, gym.activity_id);
      await cancel(owner, first.entry_id, "keep");
      const second = await attach(owner, gym.activity_id, { items: [{ name: "Bench" }] });
      const bundle = await exportLp2(store, owner), destination = key();
      expect(bundle.schema_version).toBe(29);
      await restoreLp2(store, destination, bundle, owner);
      expect(await activities.getActivity(destination, gym.activity_id)).toEqual(await activities.getActivity(owner, gym.activity_id));
      for (const id of [first.entry_id, second.entry_id]) expect(await exercise.getEntry(destination, id)).toEqual(await exercise.getEntry(owner, id));
      for (const mutate of [
        (b: typeof bundle) => { b.tables.records.find(r => r.id === first.entry_id)!.status = "active"; },
        (b: typeof bundle) => { b.tables.records.find(r => r.id === gym.activity_id)!.status = "cancelled"; },
      ]) {
        const tampered = structuredClone(bundle); mutate(tampered);
        await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      }
    });

    const connection = async (owner: string) => (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name: "Watch", method: "synthetic", authorized: true, auto_apply: false, external_send: false })).id;
    const observed = (exercise?: object): IngestionCandidate => ({ kind: "activity", content: { title: "Watch workout", activity_kind: "generic", domains: [], time: duration(35) }, ...(exercise ? { exercise } : {}) } as IngestionCandidate);
    const receive = async (owner: string, candidate: IngestionCandidate) => (await ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id: await connection(owner), external_id: key(), source_revision: "1", raw_text: "workout", observed_on: day, candidate })).id;
    const apply = (owner: string, preview: IngestionPreview) => ingestion.apply(owner, { operation_key: key(), source_item_id: preview.item.id, expected_revisions: preview.refs, preview_digest: preview.digest, acknowledge_similar: true });

    it("confirms an observed Activity as an exercise actual in one step, with provenance on both, and cancels both together", async () => {
      const owner = key(), planned = await exercise.createPlan(owner, plan());
      const decision = await planDecision(owner, planned.entry_id);
      const source = await receive(owner, observed({ plan: decision, note: "watch" }));
      const preview = await ingestion.preview(owner, { source_item_id: source });
      expect(preview.effects.some(e => e.includes("運動の実績を一緒に追加"))).toBe(true);
      expect(preview.refs.map(r => r.id)).toEqual(expect.arrayContaining([planned.entry_id, planned.refs[1].id]));
      const applied = await apply(owner, preview);
      const entry = applied.refs.find(r => r.type === "exercise_entry")!, time = applied.refs.find(r => r.type === "activity")!;
      expect((await exercise.getEntry(owner, entry.id))).toMatchObject({ from_plan_ref: { id: planned.entry_id }, note: "watch", source_item_id: source, domains: ["exercise"] });
      expect((await exercise.getEntry(owner, planned.entry_id)).outcome).toBe("performed");
      const records = (await store.query<{ id: string; source_item_id: string | null }>(owner, "SELECT id,source_item_id FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id", [owner, [entry.id, time.id]])).rows;
      expect(records.map(r => r.source_item_id)).toEqual([source, source]);
      expect((await ingestion.get(owner, source)).effects.map(e => e.type).sort()).toEqual(["activity", "exercise_entry"]);
      // Cancelling the applied facts cancels the session with its Activity; the plan is pending again.
      const cancellation = await ingestion.cancelPreview(owner, source);
      await ingestion.cancel(owner, { operation_key: key(), source_item_id: source, expected_revisions: cancellation.refs, preview_digest: cancellation.digest });
      expect((await exercise.getEntry(owner, entry.id)).status).toBe("cancelled");
      expect((await activities.getActivity(owner, time.id)).activity.status).toBe("cancelled");
      expect((await exercise.getEntry(owner, planned.entry_id)).outcome).toBe("pending");
    });

    it("rolls the whole confirmation back when the exercise detail is refused, and leaves a candidate without it unchanged", async () => {
      const owner = key(), planned = await exercise.createPlan(owner, plan());
      const stale = await planDecision(owner, planned.entry_id);
      await exercise.setPlanOutcome(owner, { operation_key: key(), plan_id: planned.entry_id, outcome: "skipped", expected_revisions: (await exercise.getEntry(owner, planned.entry_id)).decision_refs });
      const source = await receive(owner, observed({ plan: stale }));
      const preview = await ingestion.preview(owner, { source_item_id: source });
      await expect(apply(owner, preview)).rejects.toMatchObject({ status: 409 });
      expect((await ingestion.get(owner, source)).effects).toEqual([]);
      expect((await activities.timeSummary(owner, period)).totals).toEqual((await activities.timeSummary(key(), period)).totals);
      // Only a generic Activity candidate takes an exercise detail.
      const bed: IngestionCandidate = { kind: "activity", content: { title: null, activity_kind: "bed_interval", domains: ["sleep"], time: { kind: "interval", start: `${day}T23:00:00+09:00`, end: `${day}T23:30:00+09:00`, timezone: zone } }, exercise: { plan: null, menu_ref: null, items: [{ name: "Squat", note: null, sets: 3, reps: 10, distance_m: null, load_kg: null }], note: null } };
      await expect(ingestion.preview(owner, { source_item_id: await receive(owner, bed) })).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      // Without the exercise detail the candidate applies a generic Activity only, as before.
      const plain = await ingestion.preview(owner, { source_item_id: await receive(owner, observed()) });
      const applied = await apply(owner, plain);
      expect(applied.refs.filter(r => r.type !== "source_item").map(r => r.type)).toEqual(["activity"]);
    });
  });
}
suite("LP2 embedded exercise attach", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL exercise attach", () => new PgLp2Store(new Pool({ connectionString: url })));

