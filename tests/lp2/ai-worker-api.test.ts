import { randomUUID as key } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Lp2AiContextService } from "@/lp2/ai-context";
import { Lp2AiWorkerCredentials } from "@/lp2/ai-worker";
import { requireWorker } from "@/platform/ai-worker-auth";
import { Lp2SettingsService } from "@/lp2/settings";
import { EmbeddedLp2Store } from "@/lp2/store";
import { createSession } from "@/platform/auth/session";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock("@/lp2/runtime", () => ({ getLp2Runtime: async () => context.runtime }));
import { POST as claimRoute } from "@/app/api/lp2/ai-worker/claim/route";
import { POST as answerRoute } from "@/app/api/lp2/ai-worker/answer/route";
import { POST as failRoute } from "@/app/api/lp2/ai-worker/fail/route";
import { POST as heartbeatRoute } from "@/app/api/lp2/ai-worker/heartbeat/route";
import { DELETE as revokeToken, GET as tokenStatus, POST as issueToken } from "@/app/api/lp2/ai-worker-token/route";
import { POST as commandRoute } from "@/app/api/lp2/commands/route";
import { GET as aiContextRoute } from "@/app/api/lp2/ai-context/route";

/**
 * #182 step 2 (ai-async-consultation-design-20261029.md, PC用のAPI): the four worker routes take the worker token only, the
 * token opens nothing else, failed credentials are rate limited, and the token is issued once and stored as a hash.
 */
const store = new EmbeddedLp2Store();
const owner = "lifepilot-owner", origin = "http://localhost:3000";
const config = { password: "synthetic-local", secret: "synthetic-lp2-session-".repeat(3), localDevelopment: true };
let clock = new Date("2093-05-31T20:00:00+09:00");
const ai = new Lp2AiContextService(store, { now: () => clock });
const worker = (path: string, token: string | null, body?: unknown, extra: Record<string, string> = {}) => new Request(`${origin}/api/lp2/ai-worker/${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
const tokenRequest = (method: string, withOrigin = true, body?: unknown) => new Request(`${origin}/api/lp2/ai-worker-token`, {
  method, headers: { ...(withOrigin ? { origin } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const shown = async () => { const { issued_at, revoked_at } = await (await tokenStatus(tokenRequest("GET"))).json(); return { expected: { issued_at, revoked_at } }; };
/** Issues from the status the screen would show, as the settings panel does. */
async function issue() {
  const response = await issueToken(tokenRequest("POST", true, await shown()));
  expect(response.status).toBe(200);
  return (await response.json()) as { token: string; active: boolean; issued_at: string };
}
/** A food_planning Context of an owner without food records, queued for the PC. */
async function queue() {
  const granted = await ai.grant(owner, { operation_key: key(), expected_revisions: [], purpose: "food_planning", destination: "codex_pc", period: { from: "2093-06-01", to: "2093-06-07" }, timezone: "Asia/Tokyo" });
  const built = await ai.build(owner, { operation_key: key(), permission: granted.refs[0], shopping: { from: "2093-06-01", to: "2093-06-07" }, nutrition: null });
  await ai.send(owner, { operation_key: key(), context: built.refs[0] });
  return built.context_id;
}
beforeAll(async () => {
  await store.initialize();
  context.runtime = { store, aiContext: ai, aiWorker: new Lp2AiWorkerCredentials(store), settings: new Lp2SettingsService(store) };
  const settings = new Lp2SettingsService(store), current = await settings.get(owner);
  await settings.save(owner, { operation_key: key(), expected_revision: current.revision, config: { ...current.config, external_ai_health: true } });
}, 120_000);
beforeEach(() => {
  vi.stubEnv("LIFEPILOT_PASSWORD", config.password);
  vi.stubEnv("LIFEPILOT_SESSION_SECRET", config.secret);
  context.cookie = createSession(config);
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });

describe("LP2 PC worker routes", () => {
  it("issues a token once from the owner's same-origin request and keeps only its hash", async () => {
    expect(await (await tokenStatus(tokenRequest("GET"))).json()).toEqual({ active: false, issued_at: null, revoked_at: null });
    expect((await issueToken(tokenRequest("POST", false, await shown()))).status).toBe(403);
    expect((await issueToken(tokenRequest("POST", true, {}))).status).toBe(422);
    const before = await shown();
    context.cookie = undefined;
    expect((await issueToken(tokenRequest("POST", true, before))).status).toBe(401);
    context.cookie = createSession(config);
    const issued = await issue();
    expect(issued).toMatchObject({ active: true, token: expect.stringMatching(/^lpw_[A-Za-z0-9_-]{43}$/) });
    expect(await (await tokenStatus(tokenRequest("GET"))).json()).toEqual({ active: true, issued_at: issued.issued_at, revoked_at: null });
    // The token itself is nowhere in the database: not in the credential row, not in the operation journal.
    const dump = JSON.stringify((await store.query(owner, "SELECT to_jsonb(c) AS row FROM lp2.ai_worker_credentials c")).rows) + JSON.stringify((await store.query(owner, "SELECT result FROM lp2.operations")).rows);
    expect(dump).not.toContain(issued.token);
    expect(dump).not.toContain(issued.token.slice(4));
  });

  it("refuses a request that passed the token check before a revoke or a new issue committed", async () => {
    const { token } = await issue(), id = await queue();
    // The route has checked the token; the owner's revoke commits before the claim's transaction runs.
    const passed = await requireWorker(worker("claim", token));
    expect((await revokeToken(tokenRequest("DELETE"))).status).toBe(200);
    await expect(ai.claim(passed.owner, passed.recheck)).rejects.toMatchObject({ code: "WORKER_UNAUTHENTICATED", status: 401 });
    expect(await ai.getContext(owner, id)).toMatchObject({ state: "queued", attempts: 0 });
    // A new issue stops the older token in the same way, for reports too.
    const second = await issue(), claimed = await requireWorker(worker("claim", second.token));
    const claim = (await ai.claim(claimed.owner, claimed.recheck))!;
    const before = await requireWorker(worker("fail", second.token));
    await issue();
    await expect(ai.failClaim(before.owner, { claim_token: claim.claim_token, reason: "codex_error" }, before.recheck)).rejects.toMatchObject({ code: "WORKER_UNAUTHENTICATED" });
    expect(await ai.getContext(owner, id)).toMatchObject({ state: "claimed", attempts: 1 });
  });

  it("takes only the worker token: no cookie, no other credential, and no origin check", async () => {
    const { token } = await issue();
    expect((await claimRoute(worker("claim", null))).status).toBe(401);
    expect((await claimRoute(worker("claim", "lpw_" + "x".repeat(43)))).status).toBe(401);
    expect((await claimRoute(worker("claim", token.toUpperCase()))).status).toBe(401);
    expect((await claimRoute(new Request(`${origin}/api/lp2/ai-worker/claim`, { method: "POST", headers: { authorization: `Basic ${token}` } }))).status).toBe(401);
    // The owner's session alone opens nothing here; the worker token from a foreign origin does, since browsers never send it.
    expect((await heartbeatRoute(worker("heartbeat", null, { claim_token: key() }))).status).toBe(401);
    context.cookie = undefined;
    const empty = await claimRoute(worker("claim", token, undefined, { origin: "https://foreign.example" }));
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe("");
    // The development server answers loopback hosts only, as for the owner's routes.
    expect((await claimRoute(new Request("http://lifepilot.example/api/lp2/ai-worker/claim", { method: "POST", headers: { authorization: `Bearer ${token}` } }))).status).toBe(403);
  });

  it("opens no other route with the worker token", async () => {
    const { token } = await issue(), id = await queue();
    context.cookie = undefined;
    const bearer = { authorization: `Bearer ${token}`, origin, "content-type": "application/json" };
    expect((await commandRoute(new Request(`${origin}/api/lp2/commands`, { method: "POST", headers: bearer, body: JSON.stringify({ kind: "ai.context.answer.ack", payload: { operation_key: key(), context_id: id } }) }))).status).toBe(401);
    expect((await aiContextRoute(new Request(`${origin}/api/lp2/ai-context?context=${id}`, { headers: bearer }))).status).toBe(401);
    expect((await aiContextRoute(new Request(`${origin}/api/lp2/ai-context?kind=consultations`, { headers: bearer }))).status).toBe(401);
    expect((await tokenStatus(new Request(`${origin}/api/lp2/ai-worker-token`, { headers: bearer }))).status).toBe(401);
    expect((await issueToken(new Request(`${origin}/api/lp2/ai-worker-token`, { method: "POST", headers: bearer }))).status).toBe(401);
    // Drain the queue for the next test.
    clock = new Date(clock.getTime() + 60_000);
    expect((await claimRoute(worker("claim", token))).status).toBe(200);
  });

  it("claims, beats and answers through the routes, refuses a stale report, and bounds the body", async () => {
    const { token } = await issue();
    clock = new Date("2093-05-31T21:00:00+09:00");
    const id = await queue();
    clock = new Date(clock.getTime() + 60_000);
    const response = await claimRoute(worker("claim", token));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const claim = await response.json();
    expect(claim).toMatchObject({ context_id: id, attempt: 1, material: { purpose: "food_planning" }, instruction_version: "food_planning/worker-v1" });
    const beat = await heartbeatRoute(worker("heartbeat", token, { claim_token: claim.claim_token }));
    expect(await beat.json()).toMatchObject({ context_id: id, lease_expires_at: claim.lease_expires_at });
    // An answer over 256 KiB is refused before it is read, and changes nothing.
    const huge = { claim_token: claim.claim_token, answer: [{ text: "x".repeat(2000), refs: [] }], proposals: [], model_version: "m".repeat(200), padding: "y".repeat(262_144) };
    expect((await answerRoute(worker("answer", token, huge))).status).toBe(413);
    expect((await ai.getContext(owner, id)).state).toBe("claimed");
    const answer = { claim_token: claim.claim_token, answer: [{ text: "合成の回答", refs: [] }], proposals: [], model_version: "gpt-6.1-sol" };
    const first = await answerRoute(worker("answer", token, answer));
    expect(first.status).toBe(200);
    const outcome = await first.json();
    expect(outcome).toMatchObject({ context_id: id, state: "answered", answer_lines: 1 });
    expect(await (await answerRoute(worker("answer", token, answer))).json()).toEqual(outcome);
    const stale = await failRoute(worker("fail", token, { claim_token: key(), reason: "codex_error" }));
    expect(stale.status).toBe(409);
    expect((await stale.json()).code).toBe("ai_claim_stale");
    expect((await failRoute(worker("fail", token, { claim_token: claim.claim_token, reason: "tool_output" }))).status).toBe(422);
    // The owner finds it again in the list of consultations, reads the answer through the read route, then acknowledges it.
    context.cookie = createSession(config);
    const listed = await (await aiContextRoute(new Request(`${origin}/api/lp2/ai-context?kind=consultations`))).json();
    expect(listed.items).toContainEqual(expect.objectContaining({ id, state: "answered", answer_available: true }));
    expect((await (await aiContextRoute(new Request(`${origin}/api/lp2/ai-context?answer=${id}`))).json()).lines).toEqual([{ text: "合成の回答", refs: [] }]);
  });

  it("stops the previous token at a new issue and every token at a revoke", async () => {
    const old = (await issue()).token, current = (await issue()).token;
    expect((await claimRoute(worker("claim", old))).status).toBe(401);
    expect([200, 204]).toContain((await claimRoute(worker("claim", current))).status);
    expect((await revokeToken(tokenRequest("DELETE", false))).status).toBe(403);
    const revoked = await (await revokeToken(tokenRequest("DELETE"))).json();
    expect(revoked).toMatchObject({ active: false, revoked_at: expect.any(String) });
    expect((await claimRoute(worker("claim", current))).status).toBe(401);
    expect(await (await revokeToken(tokenRequest("DELETE"))).json()).toEqual(revoked);
  });

  it("refuses an issue from a status that changed since it was read: a delayed issue neither replaces a later one nor undoes a revoke", async () => {
    const read = await shown();
    const later = await issue();
    const delayed = await issueToken(tokenRequest("POST", true, read));
    expect(delayed.status).toBe(409);
    expect((await delayed.json()).code).toBe("ai_worker_token_changed");
    expect([200, 204]).toContain((await claimRoute(worker("claim", later.token))).status);
    const beforeRevoke = await shown();
    await revokeToken(tokenRequest("DELETE"));
    expect((await issueToken(tokenRequest("POST", true, beforeRevoke))).status).toBe(409);
    expect((await (await tokenStatus(tokenRequest("GET"))).json()).active).toBe(false);
  });

  it("accepts the scheme in any case and nothing but one well-formed token", async () => {
    const { token } = await issue();
    for (const scheme of ["bearer", "BEARER"]) expect([200, 204]).toContain((await claimRoute(new Request(`${origin}/api/lp2/ai-worker/claim`, { method: "POST", headers: { authorization: `${scheme} ${token}` } }))).status);
    const twice = new Headers(); twice.append("authorization", `Bearer ${token}`); twice.append("authorization", `Bearer ${token}`);
    expect((await claimRoute(new Request(`${origin}/api/lp2/ai-worker/claim`, { method: "POST", headers: twice }))).status).toBe(401);
    expect((await claimRoute(worker("claim", `${token}${"a".repeat(200)}`))).status).toBe(401);
  });

  it("limits failed credentials to 10 a minute in their own window, and checks no token while it is full", async () => {
    // A fresh database, so no earlier failure counts.
    const fresh = new EmbeddedLp2Store(), kept = context.runtime;
    await fresh.initialize();
    try {
      const credentials = new Lp2AiWorkerCredentials(fresh);
      context.runtime = { store: fresh, aiContext: new Lp2AiContextService(fresh, { now: () => clock }), aiWorker: credentials };
      const { token } = await credentials.issue(owner, { expected: { issued_at: null, revoked_at: null } });
      const attempts = async () => (await fresh.query<{ attempts: number[] }>(owner, "SELECT attempts FROM lp2.rate_limits WHERE limiter_key='ai-worker-auth'")).rows[0]?.attempts.length ?? 0;
      const start = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(start);
      try {
        // The correct token passes uncounted while the window has room.
        expect((await claimRoute(worker("claim", token))).status).toBe(204);
        expect(await attempts()).toBe(0);
        for (let n = 0; n < 10; n++) expect((await claimRoute(worker("claim", n % 2 ? null : "lpw_wrong"))).status).toBe(401);
        expect((await claimRoute(worker("claim", "lpw_wrong"))).status).toBe(429);
        expect(await attempts()).toBe(10);
        // A full window refuses before the token is checked, so even the correct one waits: guessing cannot go on.
        const verify = vi.spyOn(credentials, "verify");
        expect((await claimRoute(worker("claim", token))).status).toBe(429);
        expect(verify).not.toHaveBeenCalled();
        verify.mockRestore();
        expect(await attempts()).toBe(10);
        // The login's window is another key: still open.
        expect(await fresh.consumeAttempt("login:lifepilot-owner", start, 10, 60_000)).toBe(true);
        // After the window the failures no longer count.
        now.mockReturnValue(start + 60_001);
        expect((await claimRoute(worker("claim", token))).status).toBe(204);
        expect((await claimRoute(worker("claim", "lpw_wrong"))).status).toBe(401);
      } finally { now.mockRestore(); }
    } finally { context.runtime = kept; await fresh.close(); }
  }, 120_000);
});
