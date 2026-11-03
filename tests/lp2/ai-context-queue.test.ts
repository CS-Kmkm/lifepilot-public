import { randomUUID as key } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FoodContent } from "../../src/contracts/lp2-food";
import type { AiWorkerClaim } from "../../src/contracts/lp2-ai-context";
import { Lp2AiContextService, syntheticResponder } from "../../src/lp2/ai-context";
import { Lp2FoodService } from "../../src/lp2/food";
import { Lp2IngestionService } from "../../src/lp2/ingestion";
import { Lp2InventoryService } from "../../src/lp2/inventory";
import { Lp2ProductService } from "../../src/lp2/products";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2SettingsService } from "../../src/lp2/settings";
import { EmbeddedLp2Store, PgLp2Store } from "../../src/lp2/store";
import type { Lp2Store, RecordRef } from "../../src/lp2/types";

/**
 * #182 server queue (ai-async-consultation-design-20261029.md, 試験): an external send is queued, claimed by the worker,
 * answered or failed, resent once, and its answer kept until acknowledged or expired. The worker paths are called directly;
 * the routes come in step 2. Same synthetic scenario as ai-context.test.ts: Sunday 2093-05-31 20:00 in Asia/Tokyo.
 */
const zone = "Asia/Tokyo";
const start = new Date("2093-05-31T20:00:00+09:00");
const next = { from: "2093-06-01", to: "2093-06-07" }, last = { from: "2093-05-25", to: "2093-05-31" };
const position = { kind: "before_first" as const };
const at = (minutes: number, seconds = 0) => new Date(start.getTime() + minutes * 60_000 + seconds * 1000);
const iso = (d: Date) => d.toISOString();

function suite(name: string, factory: () => Lp2Store) {
  describe(name, () => {
    let store: Lp2Store, food: Lp2FoodService, products: Lp2ProductService, inventory: Lp2InventoryService, ingestion: Lp2IngestionService, settings: Lp2SettingsService;
    let writes = 0;
    /** The same store, counting the write transactions, so a test can show that a read path writes nothing. */
    let counted: Lp2Store, ai: Lp2AiContextService;
    let clock = start;
    beforeAll(async () => {
      store = factory(); await store.initialize();
      food = new Lp2FoodService(store); products = new Lp2ProductService(store); inventory = new Lp2InventoryService(store); ingestion = new Lp2IngestionService(store); settings = new Lp2SettingsService(store);
      counted = { initialize: () => store.initialize(), close: () => store.close(), transact: (owner, work) => { writes++; return store.transact(owner, work); }, read: (owner, work) => store.read(owner, work), query: (owner, sql, values) => store.query(owner, sql, values) };
      ai = new Lp2AiContextService(counted, { now: () => clock });
    }, 120_000);
    afterAll(async () => { await store?.close(); });
    const product = async (owner: string, name: string, unit = "g") => (await products.createProduct(owner, { operation_key: key(), name, unit, product_kind: "material", domains: ["food"] })).product_id;
    const observe = async (owner: string, id: string, quantity: number) => {
      const impact = await inventory.previewImpact(owner, { action: "observation.record_current", product_id: id, value: { kind: "exact", quantity } });
      await inventory.recordCurrentObservation(owner, { operation_key: key(), product_id: id, value: { kind: "exact", quantity }, covers_all_recorded_actuals: true, expected_revisions: impact.refs, impact_acknowledgement: impact.acknowledgement });
    };
    const record = async (owner: string, content: FoodContent) => food.record(owner, { ...content, operation_key: key(), expected_revisions: (await food.preview(owner, content)).refs });
    /** The scenario of ai-context.test.ts, with the health setting allowing external AI and a codex_pc permission. */
    async function setup(owner: string, timezone = zone) {
      clock = start;
      const pork = await product(owner, "豚こま"), thigh = await product(owner, "鶏もも肉"), egg = await product(owner, "卵", "個"), breast = await product(owner, "鶏むね肉");
      await observe(owner, thigh, 100); await observe(owner, egg, 6); await observe(owner, breast, 300);
      await record(owner, { kind: "plan", title: "豚汁", occurred_on: "2093-06-01", ingredients: [{ product_id: pork, quantity: 200, position }] });
      await record(owner, { kind: "plan", title: "親子丼", occurred_on: "2093-06-03", ingredients: [{ product_id: thigh, quantity: 250, position }, { product_id: egg, quantity: 3, position }] });
      await allowExternal(owner, true);
      const granted = await grant(owner, timezone);
      return { pork, thigh, egg, breast, granted };
    }
    async function allowExternal(owner: string, allowed: boolean) {
      const current = await settings.get(owner);
      await settings.save(owner, { operation_key: key(), expected_revision: current.revision, config: { ...current.config, external_ai_health: allowed } });
    }
    const grant = (owner: string, timezone = zone) => ai.grant(owner, { operation_key: key(), expected_revisions: [], purpose: "food_planning", destination: "codex_pc", period: { from: last.from, to: next.to }, timezone });
    /** Builds and sends one Context at the current clock; returns its id. */
    async function queue(owner: string, permission: RecordRef) {
      const built = await ai.build(owner, { operation_key: key(), permission, shopping: next, nutrition: last });
      const sent = await ai.send(owner, { operation_key: key(), context: built.refs[0] });
      expect(sent).toMatchObject({ state: "queued", answer: null, source_item_ids: [] });
      return built.context_id;
    }
    const permissionRef = async (owner: string, id: string) => (await ai.getPermission(owner, id)).ref;
    const claimAt = async (owner: string, when: Date) => { clock = when; return ai.claim(owner); };
    const stored = async (owner: string, id: string) => (await store.query<{ state: string; attempts: number; claim_token: string | null; finished_at: Date | null; stop_reason: string | null; failure_reason: string | null }>(owner,
      "SELECT state,attempts,claim_token,finished_at,stop_reason,failure_reason FROM lp2.ai_contexts WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
    const answerCount = async (owner: string) => (await store.query<{ n: number }>(owner, "SELECT count(*)::int AS n FROM lp2.ai_context_answers WHERE owner_id=$1", [owner])).rows[0].n;
    const breastPlan = (s: { breast: string }, day = "2093-06-04") => ({ kind: "plan", title: "鶏むね肉のソテー", occurred_on: day, ingredients: [{ product_id: s.breast, quantity: 300, position }] });
    const workerAnswer = async (claim: AiWorkerClaim, proposals: unknown[] = []) => ({ claim_token: claim.claim_token, answer: (await syntheticResponder(claim.material)).answer, proposals, model_version: "gpt-6.1-sol" });

    it("queues an external send, hands it to one claim, and keeps the answer until the person acknowledges it", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "queued", requested_at: iso(start), attempts: 0, lease_expires_at: null, answer_available: false, worker_last_seen_at: null });
      // A queued Context is not sent again, and its material is not read again.
      await expect(ai.send(owner, { operation_key: key(), context: (await ai.getContext(owner, id)).ref })).rejects.toMatchObject({ code: "ai_conflict" });
      await expect(ai.material(owner, id)).rejects.toMatchObject({ code: "ai_conflict" });
      const claim = (await claimAt(owner, at(1)))!;
      expect(claim).toMatchObject({ context_id: id, attempt: 1, lease_expires_at: iso(at(11)), expires_at: iso(at(30)), server_now: iso(at(1)), instruction_version: "food_planning/worker-v1" });
      expect(claim.proposal_shape.kind).toBe("plan");
      expect(claim.material.refs).toEqual((await ai.getContext(owner, id)).refs);
      // One Context, one claim: the next poll finds nothing.
      expect(await claimAt(owner, at(1, 10))).toBeNull();
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "claimed", attempts: 1, lease_expires_at: iso(at(11)), worker_last_seen_at: iso(at(1)) });
      // The answer may quote a ref outside the manifest and propose another kind: both are dropped, as for any responder.
      const reply = await workerAnswer(claim, [breastPlan(s), { kind: "cooking", title: "調理", occurred_on: "2093-06-02" }]);
      reply.answer[0].refs.push({ type: "food_entry", id: key(), revision: 1 });
      clock = at(2);
      const outcome = await ai.answer(owner, reply);
      expect(outcome).toMatchObject({ context_id: id, state: "answered", refused_proposals: 1, answer_lines: reply.answer.length });
      expect(outcome).toHaveProperty("source_item_ids", [expect.any(String)]);
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "answered", answered_at: iso(at(2)), model_version: "gpt-6.1-sol", answer_available: true });
      const shown = await ai.getAnswer(owner, id), known = new Set(claim.material.refs.map(r => r.id));
      expect(shown).toMatchObject({ context_id: id, stale: false, stored_at: iso(at(2)), expires_at: iso(at(30)), model_version: "gpt-6.1-sol" });
      expect(shown.lines.map(l => l.text)).toEqual(reply.answer.map(l => l.text));
      expect(shown.lines.flatMap(l => l.refs).every(r => known.has(r.id))).toBe(true);
      // Shown twice when the first acknowledgement never arrived; deleted by the acknowledgement; a second one changes nothing.
      expect((await ai.getAnswer(owner, id)).lines).toEqual(shown.lines);
      expect(await ai.ackAnswer(owner, { operation_key: key(), context_id: id })).toEqual({ context_id: id, deleted: true });
      await expect(ai.getAnswer(owner, id)).rejects.toMatchObject({ code: "ai_answer_unavailable", status: 404 });
      expect(await ai.ackAnswer(owner, { operation_key: key(), context_id: id })).toEqual({ context_id: id, deleted: false });
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "answered", answer_available: false });
      // The proposal is a review item like any AI proposal, and applies while the Context passes the gate.
      const item = (outcome as { source_item_ids: string[] }).source_item_ids[0];
      const preview = await ingestion.preview(owner, { source_item_id: item });
      expect((await ingestion.apply(owner, { operation_key: key(), source_item_id: item, expected_revisions: preview.refs, preview_digest: preview.digest })).state).toBe("applied");
    });

    it("queues a send handled on an instance whose clock is behind the build no earlier than the Context's creation", async () => {
      const owner = key(), s = await setup(owner);
      clock = at(0, 30);
      const built = await ai.build(owner, { operation_key: key(), permission: s.granted.refs[0], shopping: next, nutrition: last });
      clock = start;
      expect(await ai.send(owner, { operation_key: key(), context: built.refs[0] })).toMatchObject({ state: "queued" });
      expect(await ai.getContext(owner, built.context_id)).toMatchObject({ state: "queued", requested_at: iso(at(0, 30)) });
    });

    it("computes the state on read without writing, and stores it on the next claim", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      const first = (await claimAt(owner, at(1)))!;
      // Past the first claim's end: shown queued again, while the row still says claimed.
      clock = at(12); writes = 0;
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "queued", attempts: 1, lease_expires_at: null });
      expect(writes).toBe(0);
      expect(await stored(owner, id)).toMatchObject({ state: "claimed", attempts: 1 });
      // The resend: a new token; the first one is stale for every report.
      const second = (await claimAt(owner, at(12)))!;
      expect(second).toMatchObject({ context_id: id, attempt: 2, lease_expires_at: iso(at(22)) });
      expect(second.claim_token).not.toBe(first.claim_token);
      clock = at(13);
      await expect(ai.answer(owner, await workerAnswer(first))).rejects.toMatchObject({ code: "ai_claim_stale", status: 409 });
      await expect(ai.failClaim(owner, { claim_token: first.claim_token, reason: "codex_error" })).rejects.toMatchObject({ code: "ai_claim_stale" });
      await expect(ai.heartbeat(owner, { claim_token: first.claim_token })).rejects.toMatchObject({ code: "ai_claim_stale" });
      // No answer for the second claim either, and no further claim comes: shown failed (no_answer) from the end of the claim.
      clock = at(23); writes = 0;
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "failed", failure_reason: "no_answer", finished_at: iso(at(22)), lease_expires_at: null });
      expect(writes).toBe(0);
      // Still failed after the Context's expiry: the last claim ended before it, so the state does not flip to expired.
      clock = at(31);
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "failed", failure_reason: "no_answer", finished_at: iso(at(22)) });
      expect(await stored(owner, id)).toMatchObject({ state: "claimed", attempts: 2 });
      expect(await claimAt(owner, at(23))).toBeNull();
      expect(await stored(owner, id)).toMatchObject({ state: "failed", attempts: 2, claim_token: null, failure_reason: "no_answer" });
      expect(new Date((await stored(owner, id)).finished_at!).toISOString()).toBe(iso(at(22)));
      // A Context nobody claims is shown expired from its expiry, and stored so by the next claim.
      clock = at(24);
      const unclaimed = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      // With less than minimumClaimMinutes left no claim takes it: the screens say so before the expiry (#191).
      clock = at(52);
      expect(await ai.getContext(owner, unclaimed)).toMatchObject({ state: "queued", claim_closed: false });
      clock = at(52, 1);
      expect(await ai.getContext(owner, unclaimed)).toMatchObject({ state: "queued", claim_closed: true });
      expect((await ai.listConsultations(owner)).items.find(item => item.id === unclaimed)).toMatchObject({ state: "queued", claim_closed: true });
      clock = at(54); writes = 0;
      expect(await ai.getContext(owner, unclaimed)).toMatchObject({ state: "expired", expired: true, finished_at: iso(at(54)) });
      expect(writes).toBe(0);
      expect((await stored(owner, unclaimed)).state).toBe("queued");
      expect(await claimAt(owner, at(55))).toBeNull();
      expect(await stored(owner, unclaimed)).toMatchObject({ state: "expired", claim_token: null });
    });

    it("resends once after a reported failure, then fails; every report is settled once per claim token", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      const first = (await claimAt(owner, at(1)))!;
      clock = at(2);
      const requeued = await ai.failClaim(owner, { claim_token: first.claim_token, reason: "codex_error" });
      expect(requeued).toEqual({ context_id: id, state: "queued", reason: "codex_error" });
      // The same report again, or an answer for the same token after it, returns the settled outcome and changes nothing.
      expect(await ai.failClaim(owner, { claim_token: first.claim_token, reason: "codex_error" })).toEqual(requeued);
      expect(await ai.answer(owner, await workerAnswer(first, [breastPlan(s)]))).toEqual(requeued);
      expect(await answerCount(owner)).toBe(0);
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "queued", attempts: 1, proposals: [] });
      const second = (await claimAt(owner, at(3)))!;
      expect(second.attempt).toBe(2);
      clock = at(4);
      const answered = await ai.answer(owner, await workerAnswer(second, [breastPlan(s)]));
      // A network failure makes the worker send the same answer again: the stored outcome, no second candidate.
      clock = at(5);
      expect(await ai.answer(owner, await workerAnswer(second, [breastPlan(s), breastPlan(s, "2093-06-05")]))).toEqual(answered);
      expect(await ai.failClaim(owner, { claim_token: second.claim_token, reason: "tool_use" })).toEqual(answered);
      expect((await ai.getContext(owner, id)).proposals).toHaveLength(1);
      // Two failures end the Context with the last reported kind; a token never issued is stale.
      const other = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      for (const [n, when] of [[1, at(6)], [2, at(8)]] as const) {
        const claim = (await claimAt(owner, when))!;
        expect(claim).toMatchObject({ context_id: other, attempt: n });
        expect((await ai.failClaim(owner, { claim_token: claim.claim_token, reason: "tool_use" })).state).toBe(n === 1 ? "queued" : "failed");
      }
      expect(await ai.getContext(owner, other)).toMatchObject({ state: "failed", failure_reason: "tool_use", attempts: 2, finished_at: iso(at(8)) });
      await expect(ai.failClaim(owner, { claim_token: key(), reason: "no_answer" })).rejects.toMatchObject({ code: "ai_claim_stale" });
      const reports = (await store.query<{ n: number }>(owner, "SELECT count(*)::int AS n FROM lp2.ai_worker_reports WHERE owner_id=$1", [owner])).rows[0].n;
      expect(reports).toBe(4);
    });

    it("gate 2 stops a Context on the setting or a change of its evidence and hands out none with under two minutes left; gate 3 drops the answer", async () => {
      const owner = key(), s = await setup(owner);
      const a = await queue(owner, s.granted.refs[0]), b = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      await allowExternal(owner, false);
      expect(await claimAt(owner, at(1))).toBeNull();
      for (const id of [a, b]) {
        expect(await stored(owner, id)).toMatchObject({ state: "stopped", stop_reason: "source_stopped", claim_token: null });
        expect(await ai.getContext(owner, id)).toMatchObject({ state: "stopped", stop_reason: "source_stopped", finished_at: iso(at(1)) });
      }
      await allowExternal(owner, true);
      clock = at(2);
      const c = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      await observe(owner, s.thigh, 120);
      expect(await claimAt(owner, at(3))).toBeNull();
      expect(await ai.getContext(owner, c)).toMatchObject({ state: "stopped", stop_reason: "revision_conflict" });
      // Gate 3: the evidence changes while the worker answers. Neither the answer nor a proposal is kept.
      clock = at(4);
      const e = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      const claim = (await claimAt(owner, at(5)))!;
      expect(claim.context_id).toBe(e);
      await observe(owner, s.egg, 5);
      clock = at(6);
      expect(await ai.answer(owner, await workerAnswer(claim, [breastPlan(s)]))).toEqual({ context_id: e, state: "stopped", reason: "revision_conflict" });
      expect(await ai.getContext(owner, e)).toMatchObject({ state: "stopped", stop_reason: "revision_conflict", proposals: [], answer_available: false });
      expect(await answerCount(owner)).toBe(0);
      await expect(ai.getAnswer(owner, e)).rejects.toMatchObject({ code: "ai_answer_unavailable" });
      // Under two minutes before the expiry there is no time to answer: not handed out, and it expires in the queue.
      clock = at(7);
      const d = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      expect(await claimAt(owner, at(35, 1))).toBeNull();
      expect(await ai.getContext(owner, d)).toMatchObject({ state: "queued", attempts: 0 });
      clock = at(37);
      expect(await ai.getContext(owner, d)).toMatchObject({ state: "expired", finished_at: iso(at(37)) });
    });

    it("a revoke ends the claim, deletes the unread answers, and refuses the late answer and heartbeat", async () => {
      const owner = key(), s = await setup(owner);
      const x = await queue(owner, s.granted.refs[0]);
      const first = (await claimAt(owner, at(1)))!;
      clock = at(2); await ai.answer(owner, await workerAnswer(first));
      const y = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      const second = (await claimAt(owner, at(3)))!;
      expect(second.context_id).toBe(y);
      expect(await answerCount(owner)).toBe(1);
      await ai.revoke(owner, { operation_key: key(), expected_revisions: [await permissionRef(owner, s.granted.permission_id)], permission_id: s.granted.permission_id });
      expect(await answerCount(owner)).toBe(0);
      await expect(ai.getAnswer(owner, x)).rejects.toMatchObject({ code: "ai_answer_unavailable" });
      clock = at(4);
      await expect(ai.heartbeat(owner, { claim_token: second.claim_token })).rejects.toMatchObject({ code: "ai_claim_stale" });
      await expect(ai.answer(owner, await workerAnswer(second, [breastPlan(s)]))).rejects.toMatchObject({ code: "ai_claim_stale" });
      for (const id of [x, y]) expect((await ai.getContext(owner, id)).state).toBe("revoked");
      expect(await claimAt(owner, at(5))).toBeNull();
    });

    it("records the worker's liveness at most every 30 seconds, and writes nothing when idle", async () => {
      const owner = key(), s = await setup(owner);
      writes = 0;
      expect(await claimAt(owner, at(1))).toBeNull();
      expect(writes).toBe(1);
      const seen = async () => (await store.query<{ last_seen_at: Date }>(owner, "SELECT last_seen_at FROM lp2.ai_worker_status WHERE owner_id=$1", [owner])).rows[0]?.last_seen_at;
      expect(new Date((await seen())!).toISOString()).toBe(iso(at(1)));
      writes = 0;
      expect(await claimAt(owner, at(1, 10))).toBeNull();
      expect(await claimAt(owner, at(1, 20))).toBeNull();
      expect(writes).toBe(0);
      expect(await claimAt(owner, at(1, 30))).toBeNull();
      expect(writes).toBe(1);
      expect(new Date((await seen())!).toISOString()).toBe(iso(at(1, 30)));
      // While answering, heartbeats keep the same rhythm and report the claim's end by the server's clock.
      clock = at(2);
      const id = await queue(owner, s.granted.refs[0]);
      const claim = (await claimAt(owner, at(2, 10)))!;
      writes = 0; clock = at(2, 20);
      expect(await ai.heartbeat(owner, { claim_token: claim.claim_token })).toEqual({ context_id: id, lease_expires_at: iso(at(12, 10)), expires_at: iso(at(32)), server_now: iso(at(2, 20)) });
      expect(writes).toBe(0);
      clock = at(2, 40);
      await ai.heartbeat(owner, { claim_token: claim.claim_token });
      expect(writes).toBe(1);
      expect((await ai.getContext(owner, id)).worker_last_seen_at).toBe(iso(at(2, 40)));
    });

    it("shows no answer after the Context's expiry, and the purge function and the next write delete it", async () => {
      const owner = key(), later = key(), s = await setup(owner), t = await setup(later);
      const id = await queue(owner, s.granted.refs[0]);
      const claim = (await claimAt(owner, at(1)))!;
      clock = at(2); await ai.answer(owner, await workerAnswer(claim));
      // The other owner's Context starts 10 minutes later, so its answer outlives the first one.
      clock = at(10);
      const kept = await queue(later, t.granted.refs[0]);
      const other = (await claimAt(later, at(11)))!;
      clock = at(12); await ai.answer(later, await workerAnswer(other));
      clock = at(29, 59);
      expect((await ai.getAnswer(owner, id)).context_id).toBe(id);
      clock = at(30);
      await expect(ai.getAnswer(owner, id)).rejects.toMatchObject({ code: "ai_answer_unavailable" });
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "answered", expired: true, answer_available: false });
      expect(await answerCount(owner)).toBe(1);
      const purged = (await store.transact(owner, tx => tx.query<{ n: number }>("SELECT lp2.purge_expired_ai_answers($1) AS n", [iso(at(30))]))).rows[0].n;
      expect(purged).toBeGreaterThanOrEqual(1);
      expect(await answerCount(owner)).toBe(0);
      expect(await answerCount(later)).toBe(1);
      expect((await ai.getAnswer(later, kept)).context_id).toBe(kept);
      // Without the scheduled purge, the next write of the owner deletes an expired answer too.
      clock = at(40);
      await ai.ackAnswer(later, { operation_key: key(), context_id: kept });
      clock = at(41);
      const again = await queue(later, await permissionRef(later, t.granted.permission_id));
      const reclaim = (await claimAt(later, at(42)))!;
      clock = at(43); await ai.answer(later, await workerAnswer(reclaim));
      expect(await answerCount(later)).toBe(1);
      expect(await claimAt(later, at(71, 1))).toBeNull();
      expect(await answerCount(later)).toBe(0);
      await expect(ai.getAnswer(later, again)).rejects.toMatchObject({ code: "ai_answer_unavailable" });
    });

    it("keeps the material and the answer out of the operation journal, the export and the reports", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      const claim = (await claimAt(owner, at(1)))!;
      clock = at(2);
      const reply = await workerAnswer(claim, [breastPlan(s)]);
      reply.answer.push({ text: "回答だけにある目印の文", refs: [] });
      await ai.answer(owner, reply);
      await ai.getAnswer(owner, id);
      const journal = (await store.query<{ result: unknown }>(owner, "SELECT result FROM lp2.operations WHERE owner_id=$1", [owner])).rows.map(r => JSON.stringify(r.result)).join("\n");
      const reports = (await store.query<{ outcome: unknown }>(owner, "SELECT outcome FROM lp2.ai_worker_reports WHERE owner_id=$1", [owner])).rows.map(r => JSON.stringify(r.outcome)).join("\n");
      const bundle = JSON.stringify(await exportLp2(store, owner));
      for (const text of ["鶏もも肉", "豚こま", "不足", "目印の文", "shopping"]) {
        expect(journal).not.toContain(text);
        expect(reports).not.toContain(text);
      }
      for (const text of ["目印の文", "不足", "ai_context_answers", "ai_worker"]) expect(bundle).not.toContain(text);
    });

    it("counts every queued send against the cap whatever happened to it, and not the resend", async () => {
      const owner = key(), s = await setup(owner), other = await grant(owner);
      const p = () => permissionRef(owner, s.granted.permission_id);
      await queue(owner, s.granted.refs[0]);
      // Claimed, failed and claimed again: still one send.
      clock = at(1);
      await queue(owner, await p());
      const claim = (await claimAt(owner, at(2)))!;
      clock = at(3); await ai.failClaim(owner, { claim_token: claim.claim_token, reason: "codex_error" });
      expect((await claimAt(owner, at(4)))!.attempt).toBe(2);
      clock = at(5);
      await queue(owner, other.refs[0]);
      await ai.revoke(owner, { operation_key: key(), expected_revisions: [await permissionRef(owner, other.permission_id)], permission_id: other.permission_id });
      clock = at(40);
      await queue(owner, await p());
      await queue(owner, await p());
      await expect(queue(owner, await p())).rejects.toMatchObject({ code: "ai_daily_limit" });
    });

    it("a permission about to end shortens the Context and its claim", async () => {
      const owner = key(), s = await setup(owner);
      clock = new Date("2093-05-31T23:50:00+09:00");
      const fresh = await grant(owner), id = await queue(owner, fresh.refs[0]);
      expect((await ai.getContext(owner, id)).expires_at).toBe("2093-05-31T14:59:00.000Z");
      const claim = (await claimAt(owner, new Date("2093-05-31T23:51:00+09:00")))!;
      expect(claim).toMatchObject({ context_id: id, lease_expires_at: "2093-05-31T14:59:00.000Z", expires_at: "2093-05-31T14:59:00.000Z" });
      clock = new Date("2093-05-31T23:58:59+09:00");
      expect((await ai.answer(owner, await workerAnswer(claim))).state).toBe("answered");
      expect(s.granted.permission_id).not.toBe(fresh.permission_id);
    });

    it("refuses a worker answer outside the size limits without changing the claim", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      const claim = (await claimAt(owner, at(1)))!;
      clock = at(2);
      const reply = await workerAnswer(claim);
      for (const bad of [{ ...reply, proposals: Array.from({ length: 21 }, () => breastPlan(s)) }, { ...reply, answer: [{ text: "あ".repeat(2001), refs: [] }] },
        { ...reply, answer: Array.from({ length: 201 }, () => ({ text: "x", refs: [] })) }, { ...reply, model_version: "" }, { ...reply, owner_id: key() }]) {
        await expect(ai.answer(owner, bad)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      }
      expect(await ai.getContext(owner, id)).toMatchObject({ state: "claimed", attempts: 1 });
      expect((await ai.answer(owner, reply)).state).toBe("answered");
    });

    it("restores queued, claimed and answered Contexts revoked with no claim and no answer, and refuses a tampered queue state", async () => {
      const owner = key(), s = await setup(owner);
      const answered = await queue(owner, s.granted.refs[0]);
      const first = (await claimAt(owner, at(1)))!;
      clock = at(2); await ai.answer(owner, await workerAnswer(first, [breastPlan(s)]));
      const claimed = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      await claimAt(owner, at(3));
      const queued = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      const bundle = await exportLp2(store, owner), destination = key();
      expect(bundle.schema_version).toBe(29);
      expect(bundle.tables.ai_contexts.find(x => x.id === claimed)).toMatchObject({ state: "claimed", attempts: 1, claim_token: expect.any(String) });
      await restoreLp2(store, destination, bundle, owner);
      for (const id of [answered, claimed, queued]) expect(await ai.getContext(destination, id)).toMatchObject({ state: "revoked", lease_expires_at: null, answer_available: false });
      expect((await store.query<{ n: number }>(destination, "SELECT count(*)::int AS n FROM lp2.ai_contexts WHERE owner_id=$1 AND claim_token IS NOT NULL", [destination])).rows[0].n).toBe(0);
      expect(await answerCount(destination)).toBe(0);
      expect(await claimAt(destination, at(4))).toBeNull();
      // The cap still counts the restored sends.
      clock = at(5);
      const restored = await grant(destination);
      await allowExternal(destination, true);
      await queue(destination, restored.refs[0]);
      await queue(destination, await permissionRef(destination, restored.permission_id));
      await expect(queue(destination, await permissionRef(destination, restored.permission_id))).rejects.toMatchObject({ code: "ai_daily_limit" });
      const row = (b: typeof bundle, id: string) => b.tables.ai_contexts.find(x => x.id === id)!;
      for (const mutate of [
        (b: typeof bundle) => { row(b, answered).answered_at = null; },
        (b: typeof bundle) => { row(b, claimed).lease_expires_at = null; },
        (b: typeof bundle) => { row(b, queued).state = "failed"; },
        (b: typeof bundle) => { row(b, queued).requested_at = null; },
        (b: typeof bundle) => { Object.assign(row(b, queued), { state: "built", requested_at: null }); b.tables.ai_context_proposals[0].context_id = queued; },
        (b: typeof bundle) => { row(b, claimed).state = "queued"; },
      ]) {
        const tampered = structuredClone(bundle); mutate(tampered);
        await expect(restoreLp2(store, key(), tampered, owner)).rejects.toMatchObject({ code: "invalid_recovery_facts" });
      }
    });

    it("keeps the history guard: a claim token, the request time and the attempts move only forward", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      await claimAt(owner, at(1));
      for (const change of ["attempts=0", "requested_at=requested_at+interval '1 minute'", "state='built'", "claim_token=gen_random_uuid()", "expires_at=expires_at+interval '1 minute'",
        // An answer keeps the claim it was given for: no new token or claim times on the way.
        "state='answered',answered_at=claimed_at+interval '1 second',model_version='m',claim_token=gen_random_uuid()"]) {
        await expect(store.transact(owner, tx => tx.query(`UPDATE lp2.ai_contexts SET ${change} WHERE owner_id=$1 AND id=$2`, [owner, id]))).rejects.toThrow(/ai context invariant/);
      }
      await expect(store.transact(owner, tx => tx.query("INSERT INTO lp2.ai_context_answers(owner_id,context_id,lines,stored_at) VALUES($1,$2,'[]'::jsonb,now())", [owner, id]))).rejects.toThrow(/ai context invariant: answer/);
    });

    it("marks a stored answer stale after its evidence changes, refuses a report at the end of its claim, stops on the setting at gate 3, and replays settled reports later", async () => {
      const owner = key(), s = await setup(owner);
      const first = await queue(owner, s.granted.refs[0]);
      const one = (await claimAt(owner, at(1)))!;
      clock = at(2);
      const answered = await ai.answer(owner, await workerAnswer(one));
      await observe(owner, s.thigh, 120);
      expect(await ai.getAnswer(owner, first)).toMatchObject({ stale: true });
      // The current token at the very end of its claim, with no resend yet: refused, and the Context is shown queued again.
      clock = at(3);
      const second = await queue(owner, await permissionRef(owner, s.granted.permission_id));
      const two = (await claimAt(owner, at(4)))!;
      clock = at(14);
      await expect(ai.answer(owner, await workerAnswer(two))).rejects.toMatchObject({ code: "ai_claim_stale" });
      await expect(ai.failClaim(owner, { claim_token: two.claim_token, reason: "no_answer" })).rejects.toMatchObject({ code: "ai_claim_stale" });
      await expect(ai.heartbeat(owner, { claim_token: two.claim_token })).rejects.toMatchObject({ code: "ai_claim_stale" });
      expect(await ai.getContext(owner, second)).toMatchObject({ state: "queued", attempts: 1 });
      // Gate 3 reads the setting again: turned off while the worker answers, the answer is dropped.
      const three = (await claimAt(owner, at(15)))!;
      expect(three).toMatchObject({ context_id: second, attempt: 2 });
      await allowExternal(owner, false);
      clock = at(16);
      const stopped = await ai.answer(owner, await workerAnswer(three, [breastPlan(s)]));
      expect(stopped).toEqual({ context_id: second, state: "stopped", reason: "source_stopped" });
      expect(await ai.getContext(owner, second)).toMatchObject({ state: "stopped", proposals: [], answer_available: false });
      // A synthetic send purges an expired answer as well.
      clock = at(40);
      expect(await answerCount(owner)).toBe(1);
      const local = await ai.grant(owner, { operation_key: key(), expected_revisions: [], purpose: "food_planning", destination: "synthetic", period: { from: last.from, to: next.to }, timezone: zone });
      const built = await ai.build(owner, { operation_key: key(), permission: local.refs[0], shopping: next, nutrition: last });
      expect((await ai.send(owner, { operation_key: key(), context: built.refs[0] })).state).toBe("sent");
      expect(await answerCount(owner)).toBe(0);
      // A settled report is replayed after the expiry and after a revoke, whatever happened since.
      expect(await ai.answer(owner, await workerAnswer(three))).toEqual(stopped);
      await ai.revoke(owner, { operation_key: key(), expected_revisions: [await permissionRef(owner, s.granted.permission_id)], permission_id: s.granted.permission_id });
      expect(await ai.answer(owner, await workerAnswer(one))).toEqual(answered);
    });

    it("restores again a bundle exported from a restored owner", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      const claim = (await claimAt(owner, at(1)))!;
      clock = at(2); await ai.answer(owner, await workerAnswer(claim, [breastPlan(s)]));
      const b = key(), c = key();
      await restoreLp2(store, b, await exportLp2(store, owner), owner);
      const again = await exportLp2(store, b);
      expect(again.tables.ai_contexts.find(x => x.id === id)).toMatchObject({ state: "revoked", claim_token: null, answered_at: expect.any(String) });
      await restoreLp2(store, c, again, b);
      expect((await ai.getContext(c, id)).state).toBe("revoked");
    });

    it("refuses lone surrogates in the worker's answer and drops a proposal carrying one", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      const claim = (await claimAt(owner, at(1)))!;
      clock = at(2);
      const reply = await workerAnswer(claim);
      for (const bad of [{ ...reply, answer: [{ text: "献立\ud800", refs: [] }] }, { ...reply, model_version: "gpt\udc00" }]) {
        await expect(ai.answer(owner, bad)).rejects.toMatchObject({ code: "invalid_input", status: 422 });
      }
      expect((await ai.getContext(owner, id)).state).toBe("claimed");
      const outcome = await ai.answer(owner, { ...reply, proposals: [{ ...breastPlan(s), title: "ソテー\ud800" }, breastPlan(s)] });
      expect(outcome).toMatchObject({ state: "answered", refused_proposals: 1 });
    });

    it("settles concurrent claims and repeated reports once", async () => {
      const owner = key(), s = await setup(owner);
      const id = await queue(owner, s.granted.refs[0]);
      clock = at(1);
      const claims = await Promise.all([ai.claim(owner), ai.claim(owner), ai.claim(owner)]);
      const given = claims.filter(c => c !== null);
      expect(given).toHaveLength(1);
      expect(given[0]).toMatchObject({ context_id: id, attempt: 1 });
      clock = at(2);
      const reply = await workerAnswer(given[0]!, [breastPlan(s)]);
      const outcomes = await Promise.all([ai.answer(owner, reply), ai.answer(owner, reply), ai.failClaim(owner, { claim_token: reply.claim_token, reason: "codex_error" })]);
      for (const other of outcomes.slice(1)) expect(other).toEqual(outcomes[0]);
      expect((await ai.getContext(owner, id)).proposals.length).toBe(outcomes[0].state === "answered" ? 1 : 0);
      expect(await answerCount(owner)).toBe(outcomes[0].state === "answered" ? 1 : 0);
    });
    it("lists the consultations still waiting or with an answer not shown, newest first, and the PC as alive for a minute, without writing", async () => {
      const owner = key(), s = await setup(owner);
      const first = await queue(owner, s.granted.refs[0]);
      clock = at(0, 30);
      const second = await queue(owner, s.granted.refs[0]);
      writes = 0;
      expect(await ai.listConsultations(owner)).toEqual({ worker_alive: false, items: [
        expect.objectContaining({ id: second, state: "queued", attempts: 0, requested_at: iso(at(0, 30)), expires_at: iso(at(30, 30)), answer_available: false, shopping: next, nutrition: last }),
        expect.objectContaining({ id: first, state: "queued", requested_at: iso(start), expires_at: iso(at(30)) })] });
      expect(writes).toBe(0);
      const claim = (await claimAt(owner, at(1)))!;
      expect(claim.context_id).toBe(first);
      // Alive while seen within the last minute by the server's clock.
      clock = at(1, 59);
      expect((await ai.listConsultations(owner)).worker_alive).toBe(true);
      expect(await ai.getContext(owner, first)).toMatchObject({ state: "claimed", worker_alive: true });
      clock = at(2);
      expect((await ai.listConsultations(owner)).worker_alive).toBe(false);
      expect((await ai.getContext(owner, first)).worker_alive).toBe(false);
      await ai.answer(owner, await workerAnswer(claim));
      expect((await ai.listConsultations(owner)).items.map(x => [x.id, x.state, x.answer_available])).toEqual([[second, "queued", false], [first, "answered", true]]);
      // Shown and acknowledged: no longer offered. Past its expiry the waiting one is not offered either.
      await ai.ackAnswer(owner, { operation_key: key(), context_id: first });
      writes = 0;
      expect((await ai.listConsultations(owner)).items.map(x => x.id)).toEqual([second]);
      clock = at(30, 30);
      expect((await ai.listConsultations(owner)).items).toEqual([]);
      expect(writes).toBe(0);
    });
  });
}
suite("LP2 embedded AI queue", () => new EmbeddedLp2Store());
const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
if (url) suite("LP2 PostgreSQL AI queue", () => new PgLp2Store(new Pool({ connectionString: url })));
