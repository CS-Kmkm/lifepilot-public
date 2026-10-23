import { randomUUID as key } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IngestionCandidate, IngestionPreview } from "../../src/contracts/lp2-ingestion";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ExerciseService } from "../../src/lp2/exercise";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";

/** #94: one workout observed by synthetic sources and recorded by the person stays separate records until the person decides. */
// A random far-future day keeps a shared database free of records on real near dates; every case also has its own owner.
const day = new Date(Date.UTC(2180, 0, 1) + Math.floor(Math.random() * 6000) * 86_400_000).toISOString().slice(0, 10);
const zone = "Asia/Tokyo";
const at = (time: string) => `${day}T${time}:00+09:00`;
const interval = (start: string, end: string) => ({ kind: "interval" as const, start: at(start), end: at(end), timezone: zone });
const period = { from: day, to: day, tz: zone };
const entries = { ...period, status: "active" };
type ObservedTime = Extract<IngestionCandidate, { kind: "activity" }>["content"]["time"];
const observation = (title: string, time: ObservedTime): IngestionCandidate => ({ kind: "activity", content: { title, activity_kind: "generic", domains: ["exercise"], time } });
const plan = (title: string, estimated_minutes = 45) => ({ operation_key: key(), title, items: [{ name: title, distance_m: "5000" }],
  time: { kind: "date", local_date: day, estimated_minutes }, domains: ["exercise"] });
const activityOf = (result: { refs: RecordRef[] }) => result.refs.find(ref => ref.type === "activity")!.id;
const similarIds = (preview: IngestionPreview) => preview.similar.map(value => value.id).sort();

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, exercise: Lp2ExerciseService, activities: Lp2ActivityService, ingestion: Lp2IngestionService;
    beforeAll(async () => { store = factory(); await store.initialize(); exercise = new Lp2ExerciseService(store); activities = new Lp2ActivityService(store); ingestion = new Lp2IngestionService(store); }, 120_000);
    afterAll(async () => { await store?.close(); });
    const connection = async (owner: string, name: string, auto_apply = false) =>
      (await ingestion.saveConnection(owner, { operation_key: key(), expected_revisions: [], name, method: "synthetic", authorized: true, auto_apply, external_send: false })).id;
    const receive = (owner: string, connection_id: string, candidate: IngestionCandidate, raw_text: string, external_id: string = key(), source_revision = "1") =>
      ingestion.receive(owner, { operation_key: key(), expected_revisions: [], connection_id, external_id, source_revision, raw_text, observed_on: day, candidate });
    const apply = (owner: string, preview: IngestionPreview, acknowledge_similar: boolean) =>
      ingestion.apply(owner, { operation_key: key(), source_item_id: preview.item.id, expected_revisions: preview.refs, preview_digest: preview.digest, acknowledge_similar });

    it("offers same-day records across time kinds: an interval observation and a duration-only record, a duration observation and an interval session", async () => {
      const owner = key(), watch = await connection(owner, "Watch");
      const planned = await exercise.createPlan(owner, plan("Morning walk", 30));
      const recorded = await exercise.recordFromPlan(owner, { operation_key: key(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [], changes: { duration_minutes: 20 } });
      const session = await exercise.createSession(owner, { operation_key: key(), title: "Run", items: [{ name: "Run" }], time: interval("18:00", "18:30"), domains: ["exercise"] });
      const before = await activities.timeSummary(owner, period);
      const timed = await ingestion.preview(owner, { source_item_id: (await receive(owner, watch, observation("Walk (watch)", interval("07:00", "07:22")), "watch walk")).id });
      expect(similarIds(timed)).toEqual([activityOf(recorded)]);
      await expect(apply(owner, timed, false)).rejects.toMatchObject({ code: "source_similar" });
      const untimed = await ingestion.preview(owner, { source_item_id: (await receive(owner, watch, observation("Run (steps)", { kind: "duration", local_date: day, duration_minutes: 30 }), "steps run")).id });
      expect(similarIds(untimed)).toEqual([activityOf(recorded), activityOf(session)].sort());
      // Another local day is not offered.
      const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      const elsewhere = await ingestion.preview(owner, { source_item_id: (await receive(owner, watch, observation("Walk (watch)", { kind: "interval", start: `${next}T07:00:00+09:00`, end: `${next}T07:20:00+09:00`, timezone: zone }), "watch next day")).id });
      expect(elsewhere.similar).toEqual([]);
      expect(await activities.timeSummary(owner, period)).toEqual(before);
    });

    it("offers a same-day untimed exercise record to duration-only and unknown-time observations and changes nothing until the person decides", async () => {
      const owner = key(), steps = await connection(owner, "Steps");
      const planned = await exercise.createPlan(owner, plan("Evening walk", 30));
      const recorded = await exercise.recordFromPlan(owner, { operation_key: key(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [], changes: { duration_minutes: 20 } });
      const own = activityOf(recorded), before = await activities.timeSummary(owner, period), planBefore = await exercise.getEntry(owner, planned.entry_id);
      expect(before.totals).toMatchObject({ recorded_count: 1, duration_only_minutes: 20, duration_only_domain_minutes: { exercise: 20 } });
      expect(planBefore).toMatchObject({ outcome: "performed", planned_minutes: 30, actual: { recorded_count: 1, duration_only_minutes: 20 } });
      for (const time of [{ kind: "duration" as const, local_date: day, duration_minutes: 22 }, { kind: "unknown" as const, local_date: day }]) {
        const raw = `steps ${time.kind}`, received = await receive(owner, steps, observation("Walk (steps)", time), raw);
        const preview = await ingestion.preview(owner, { source_item_id: received.id });
        expect(similarIds(preview)).toEqual([own]);
        await expect(apply(owner, preview, false)).rejects.toMatchObject({ code: "source_similar" });
        await ingestion.reject(owner, { operation_key: key(), source_item_id: received.id, expected_revisions: [preview.item.ref] });
        expect(await ingestion.get(owner, received.id)).toMatchObject({ state: "rejected", raw_text: raw, effects: [] });
      }
      expect(await activities.timeSummary(owner, period)).toEqual(before);
      expect(await exercise.getEntry(owner, planned.entry_id)).toEqual(planBefore);
      // The person can instead take the observed minutes into their own record; the plan and the time summary follow.
      const session = await exercise.getEntry(owner, recorded.entry_id);
      await exercise.correctEntry(owner, { operation_key: key(), entry_id: session.id, expected_revisions: session.decision_refs, title: "Evening walk", note: null, items: session.items,
        time: { kind: "duration", local_date: day, duration_minutes: 22 }, domains: ["exercise"] });
      expect(await exercise.getEntry(owner, planned.entry_id)).toMatchObject({ outcome: "performed", planned_minutes: 30, actual: { recorded_count: 1, duration_only_minutes: 22 } });
      expect((await exercise.listEntries(owner, entries)).summary).toEqual({ plans: 1, sessions: 1, pending: 0, skipped: 0, performed_plans: 1 });
      expect((await activities.timeSummary(owner, period)).totals).toMatchObject({ recorded_count: 1, duration_only_minutes: 22 });
    });

    it("offers the person's record and a second source as candidates, never merges overlapping runs, and follows each decision", async () => {
      const owner = key(), watch = await connection(owner, "Watch"), phone = await connection(owner, "Phone", true);
      const planned = await exercise.createPlan(owner, plan("Morning run"));
      const recorded = await exercise.recordFromPlan(owner, { operation_key: key(), plan: planned.refs[0], schedule: planned.refs[1], linked_activities: [], changes: { time: interval("07:00", "07:40") } });
      const own = activityOf(recorded), before = await activities.timeSummary(owner, period);
      // Two sources report the same run; arrival creates or changes nothing, even on a connection that may apply automatically.
      const watchRun = await receive(owner, watch, observation("Run (watch)", interval("07:02", "07:45")), "watch run");
      const phoneRun = await receive(owner, phone, observation("Run (phone)", interval("07:05", "07:40")), "phone run");
      expect([watchRun.state, phoneRun.state]).toEqual(["needs_review", "needs_review"]);
      expect(await activities.timeSummary(owner, period)).toEqual(before);
      // Each observation offers the person's record as a candidate and refuses adoption without a decision.
      const watchPreview = await ingestion.preview(owner, { source_item_id: watchRun.id });
      const phonePreview = await ingestion.preview(owner, { source_item_id: phoneRun.id });
      expect([similarIds(watchPreview), similarIds(phonePreview)]).toEqual([[own], [own]]);
      await expect(apply(owner, watchPreview, false)).rejects.toMatchObject({ code: "source_similar" });
      // Adopted as a separate record, the watch run is its own confirmed Activity and the person's record is untouched.
      const watchActivity = activityOf(await apply(owner, watchPreview, true));
      expect((await activities.getActivity(owner, own)).refs).toEqual([{ type: "activity", id: own, revision: 1 }]);
      expect((await activities.getActivity(owner, watchActivity)).activity).toMatchObject({ certainty: "user_confirmed", source_item_id: watchRun.id, schedules: [] });
      // The time summary reports the pair as an unreconciled overlap and counts the shared minutes once.
      const both = await activities.timeSummary(owner, period);
      expect(both.totals).toMatchObject({ recorded_count: 2, interval_union_minutes: 45, interval_domain_minutes: { exercise: 45 } });
      expect(both.overlaps).toEqual([{ activity_ids: [own, watchActivity], start: at("07:00"), end: at("07:45"), overlap_minutes: 38 }]);
      // The exercise views still show one workout: the plan keeps its own actual and no typed session is added.
      expect(await exercise.getEntry(owner, planned.entry_id)).toMatchObject({ outcome: "performed", actual: { recorded_count: 1, interval_union_minutes: 40 } });
      expect((await exercise.listEntries(owner, entries)).summary).toEqual({ plans: 1, sessions: 1, pending: 0, skipped: 0, performed_plans: 1 });
      // The phone's earlier preview is stale; its fresh preview offers both records, and rejecting it keeps the raw text and changes nothing.
      await expect(apply(owner, phonePreview, true)).rejects.toMatchObject({ code: "revision_conflict" });
      const phoneAgain = await ingestion.preview(owner, { source_item_id: phoneRun.id });
      expect(similarIds(phoneAgain)).toEqual([own, watchActivity].sort());
      await ingestion.reject(owner, { operation_key: key(), source_item_id: phoneRun.id, expected_revisions: [phoneAgain.item.ref] });
      expect(await ingestion.get(owner, phoneRun.id)).toMatchObject({ state: "rejected", raw_text: "phone run", effects: [] });
      expect(await activities.timeSummary(owner, period)).toEqual(both);
      // The person settles the duplicate: undo the watch's fact, keeping its raw text, then adopt its times in their own record.
      const undo = await ingestion.cancelPreview(owner, watchRun.id);
      await ingestion.cancel(owner, { operation_key: key(), source_item_id: watchRun.id, expected_revisions: undo.refs, preview_digest: undo.digest });
      expect(await ingestion.get(owner, watchRun.id)).toMatchObject({ state: "rejected", raw_text: "watch run", effects: [{ id: watchActivity, status: "cancelled" }] });
      const session = await exercise.getEntry(owner, recorded.entry_id);
      await exercise.correctEntry(owner, { operation_key: key(), entry_id: session.id, expected_revisions: session.decision_refs, title: "Morning run", note: null, items: session.items,
        time: interval("07:02", "07:45"), domains: ["exercise"] });
      expect(await exercise.getEntry(owner, recorded.entry_id)).toMatchObject({ revision: 2, time: { kind: "interval", start: at("07:02"), end: at("07:45"), minutes: 43 } });
      const settledPlan = await exercise.getEntry(owner, planned.entry_id);
      expect(settledPlan).toMatchObject({ outcome: "performed", actual: { recorded_count: 1, interval_union_minutes: 43, excluded: { cancelled: 0, not_user_confirmed: 0 } } });
      expect(settledPlan.actual?.activities.map(value => [value.ref.id, value.ref.revision, value.entry_ref?.revision])).toEqual([[own, 2, 2]]);
      expect((await exercise.listEntries(owner, entries)).summary).toEqual({ plans: 1, sessions: 1, pending: 0, skipped: 0, performed_plans: 1 });
      const settled = await activities.timeSummary(owner, period);
      expect(settled).toMatchObject({ totals: { recorded_count: 1, interval_union_minutes: 43 }, overlaps: [], excluded: { cancelled: 1, not_user_confirmed: 0 } });
    });

    it("reconciles an applied observation with an exercise plan and keeps the person's correction through a changed source version", async () => {
      const owner = key(), watch = await connection(owner, "Watch"), external = key();
      const planned = await exercise.createPlan(owner, plan("Run"));
      const planBefore = await exercise.getEntry(owner, planned.entry_id);
      const first = await receive(owner, watch, observation("Run (watch)", interval("07:00", "07:45")), "watch run v1", external, "1");
      const firstPreview = await ingestion.preview(owner, { source_item_id: first.id });
      expect(firstPreview).toMatchObject({ similar: [], conflict: false });
      const observed = activityOf(await apply(owner, firstPreview, false));
      // Applied but not yet reconciled with the plan: the minutes count as time, while the plan stays pending.
      expect(await exercise.getEntry(owner, planned.entry_id)).toMatchObject({ outcome: "pending", actual: { recorded_count: 0, activities: [] } });
      expect((await activities.timeSummary(owner, period)).totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 45 });
      // Linking the observation to the plan makes it the plan's actual, without a typed session or invented items.
      const linked = await activities.setSchedules(owner, { operation_key: key(), activity_id: observed, expected_revisions: [{ type: "activity", id: observed, revision: 1 }], schedule_ids: [planned.refs[1].id] });
      const performed = await exercise.getEntry(owner, planned.entry_id);
      expect(performed).toMatchObject({ outcome: "performed", planned_minutes: 45, items: planBefore.items, actual: { recorded_count: 1, interval_union_minutes: 45, duration_only_minutes: 0 } });
      expect(performed.actual?.activities).toEqual([{ ref: linked.refs[0], title: "Run (watch)", time: { ...interval("07:00", "07:45"), minutes: 45 }, status: "active", certainty: "user_confirmed",
        source_item_id: first.id, entry_ref: null }]);
      expect((await exercise.listEntries(owner, entries)).summary).toEqual({ plans: 1, sessions: 0, pending: 0, skipped: 0, performed_plans: 1 });
      expect((await activities.timeSummary(owner, period)).totals).toMatchObject({ recorded_count: 1, interval_union_minutes: 45 });
      // The person corrects the observed run; the source shows the later change and refuses an undo that would drop it.
      const corrected = await activities.correctActivity(owner, { operation_key: key(), activity_id: observed, expected_revisions: linked.refs, title: "Run", activity_kind: "generic",
        time: interval("07:00", "07:40"), domains: ["exercise"] });
      expect(await exercise.getEntry(owner, planned.entry_id)).toMatchObject({ outcome: "performed", actual: { recorded_count: 1, interval_union_minutes: 40 } });
      expect((await ingestion.get(owner, first.id)).effects).toMatchObject([{ id: observed, revision: 3, applied_revision: 1, status: "active" }]);
      await expect(ingestion.cancelPreview(owner, first.id)).rejects.toMatchObject({ code: "source_conflict" });
      // A changed version of the observation is compared with the corrected record and linked without rewriting it; the link can be undone.
      const second = await receive(owner, watch, observation("Run (watch)", interval("07:00", "07:46")), "watch run v2", external, "2");
      const secondPreview = await ingestion.preview(owner, { source_item_id: second.id });
      expect(secondPreview).toMatchObject({ conflict: true, linkable: true });
      expect(similarIds(secondPreview)).toEqual([observed]);
      await expect(apply(owner, secondPreview, true)).rejects.toMatchObject({ code: "source_conflict" });
      await ingestion.link(owner, { operation_key: key(), source_item_id: second.id, expected_revisions: secondPreview.refs, preview_digest: secondPreview.digest });
      const reconciled = await ingestion.get(owner, second.id);
      expect(reconciled).toMatchObject({ state: "reconciled", links: [{ id: observed, linked_revision: 3 }] });
      expect((await activities.getActivity(owner, observed)).activity).toMatchObject({ title: "Run", revision: 3, time: { start: at("07:00"), end: at("07:40") } });
      const afterLink = await exercise.getEntry(owner, planned.entry_id);
      expect(afterLink.actual).toMatchObject({ recorded_count: 1, interval_union_minutes: 40 });
      await ingestion.unlink(owner, { operation_key: key(), source_item_id: second.id, expected_revisions: [reconciled.ref] });
      expect(await ingestion.get(owner, second.id)).toMatchObject({ state: "needs_review", links: [], link_decisions: [{ action: "link" }, { action: "unlink" }] });
      expect(await exercise.getEntry(owner, planned.entry_id)).toEqual(afterLink);
      // Cancelling the observed run returns the plan to pending and removes its minutes; the link stays as history.
      await activities.cancelActivity(owner, { operation_key: key(), activity_id: observed, expected_revisions: corrected.refs });
      const cancelled = await exercise.getEntry(owner, planned.entry_id);
      expect(cancelled).toMatchObject({ outcome: "pending", actual: { recorded_count: 0, excluded: { cancelled: 1, not_user_confirmed: 0 } } });
      expect(cancelled.actual?.activities).toMatchObject([{ ref: { id: observed, revision: 4 }, status: "cancelled", source_item_id: first.id }]);
      expect((await exercise.listEntries(owner, entries)).summary).toEqual({ plans: 1, sessions: 0, pending: 1, skipped: 0, performed_plans: 0 });
      expect(await activities.timeSummary(owner, period)).toMatchObject({ totals: { recorded_count: 0, interval_union_minutes: 0 }, excluded: { cancelled: 1, not_user_confirmed: 0 } });
    });

    it("counts no observed actual as performed in a plan or the time summary, and lets the person decide beside it", async () => {
      const owner = key();
      const walkPlan = await exercise.createPlan(owner, plan("Walk")), runPlan = await exercise.createPlan(owner, plan("Run"));
      const walk = await activities.recordFromSchedule(owner, { operation_key: key(), schedule: walkPlan.refs[1], changes: { time: interval("07:00", "07:30") } });
      const run = await exercise.recordFromPlan(owner, { operation_key: key(), plan: runPlan.refs[0], schedule: runPlan.refs[1], linked_activities: [], changes: { time: interval("07:10", "07:40") } });
      const stretch = await activities.createActivity(owner, { operation_key: key(), title: "Stretch", time: interval("07:20", "07:50"), domains: ["exercise"] });
      // A bundle that carries both linked actuals as observed facts restores them verbatim.
      const bundle = await exportLp2(store, owner), observed = [walk.activity_id, activityOf(run)];
      for (const id of observed) bundle.tables.records.find(row => row.id === id)!.certainty = "observed";
      const target = key();
      await restoreLp2(store, target, bundle, owner);
      for (const [entry, activity] of [[walkPlan.entry_id, observed[0]], [runPlan.entry_id, observed[1]]]) {
        const view = await exercise.getEntry(target, entry);
        expect(view).toMatchObject({ outcome: "pending", actual: { recorded_count: 0, interval_union_minutes: 0, excluded: { cancelled: 0, not_user_confirmed: 1 } } });
        expect(view.actual?.activities).toMatchObject([{ ref: { type: "activity", id: activity, revision: 1 }, status: "active", certainty: "observed" }]);
      }
      expect((await exercise.listEntries(target, { ...entries, kind: "plan" })).summary).toEqual({ plans: 2, sessions: 0, pending: 2, skipped: 0, performed_plans: 0 });
      // The observed typed session is not a confirmed actual either: it shows pending and leaves the session count and the performed filter.
      expect(await exercise.getEntry(target, run.entry_id)).toMatchObject({ kind: "session", outcome: "pending", certainty: "observed" });
      expect((await exercise.listEntries(target, { ...entries, kind: "session" })).summary).toEqual({ plans: 0, sessions: 0, pending: 0, skipped: 0, performed_plans: 0 });
      expect((await exercise.listEntries(target, { ...entries, outcome: "performed" })).total).toBe(0);
      // Only the confirmed record counts as time, and the observed ones form no overlap with it.
      expect(await activities.timeSummary(target, period)).toMatchObject({ totals: { recorded_count: 1, interval_union_minutes: 30 }, excluded: { cancelled: 0, not_user_confirmed: 2 },
        overlaps: [], records: [{ type: "activity", id: stretch.activity_id, revision: 1 }] });
      // The person decides: one plan was not done, and the other gets a confirmed actual beside the observed one.
      const walkView = await exercise.getEntry(target, walkPlan.entry_id);
      await exercise.setPlanOutcome(target, { operation_key: key(), plan_id: walkPlan.entry_id, outcome: "skipped", expected_revisions: walkView.decision_refs });
      const runView = await exercise.getEntry(target, runPlan.entry_id);
      const confirmed = await exercise.recordFromPlan(target, { operation_key: key(), plan: runView.ref, schedule: runView.time_ref,
        linked_activities: runView.decision_refs.filter(ref => ref.type === "activity"), changes: { time: interval("07:10", "07:40") } });
      expect(await exercise.getEntry(target, runPlan.entry_id)).toMatchObject({ outcome: "performed", actual: { recorded_count: 1, interval_union_minutes: 30, excluded: { cancelled: 0, not_user_confirmed: 1 } } });
      expect((await exercise.listEntries(target, { ...entries, kind: "plan" })).summary).toEqual({ plans: 2, sessions: 0, pending: 0, skipped: 1, performed_plans: 1 });
      expect((await exercise.listEntries(target, entries)).summary).toEqual({ plans: 2, sessions: 1, pending: 0, skipped: 1, performed_plans: 1 });
      expect((await exercise.listEntries(target, { ...entries, outcome: "performed" })).items.map(item => item.id).sort()).toEqual([runPlan.entry_id, confirmed.entry_id].sort());
      const after = await activities.timeSummary(target, period);
      expect(after.totals).toMatchObject({ recorded_count: 2, interval_union_minutes: 40 });
      expect(after.overlaps).toEqual([{ activity_ids: [activityOf(confirmed), stretch.activity_id], start: at("07:10"), end: at("07:50"), overlap_minutes: 20 }]);
    });
  });
}

suite("LP2 embedded Exercise observations", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL Exercise observations", () => new PgLp2Store(new Pool({ connectionString: url, options: "-c timezone=America/Los_Angeles" })));
