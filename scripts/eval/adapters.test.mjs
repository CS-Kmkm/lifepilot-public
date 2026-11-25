import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mockAdapter, openAiAdapter, openAiConfig, recordedDescriptor, recording, replayAdapter, requestHash, writeReplayStore } from "./adapters/adapters.mjs";
import { ERROR_KINDS, InferenceError, WORKER_FAILURE_KINDS, WORKER_STOP_KINDS, budget, fromWorkerFailure, invoke } from "./adapters/contract.mjs";
import { PROMPTS } from "./adapters/prompts.mjs";
import { modelSystems } from "./ie/models.mjs";
import { externalInference, runIe } from "./ie/run.mjs";
import { adapterSystem, predictAll } from "./ie/systems.mjs";
import { isolatedEnv } from "./lib.mjs";

const EVENTS = '{"events":[]}';
const request = { task: "diary", input: "x", prompt_version: "diary/v1", output_schema: "lifepilot.eval.ie-output/v1", system: "s", prompt: "p", external_inference: "allowed" };
const noSleep = async () => {};
const kindOf = async promise => { try { await promise; return "ok"; } catch (error) { return error.kind; } };

test("the typed error kinds match the app contract (src/contracts/lp2-inference.ts)", async () => {
  const app = await import("../../src/contracts/lp2-inference.ts");
  assert.deepEqual([...app.inferenceErrorKinds], ERROR_KINDS);
  for (const kind of ERROR_KINDS) assert.equal(app.inferenceErrorPayload.parse(app.inferenceError(kind)).kind, kind);
});

test("invoke validates the structured output and keeps the raw text of a schema error", async () => {
  const ok = await invoke(mockAdapter("m", () => EVENTS), request);
  assert.deepEqual(ok.output, { events: [] });
  assert.equal(ok.cost_usd, null);
  assert.equal(ok.attempts, 1);
  for (const raw of ["not json", '{"items":[]}']) {
    const error = await invoke(mockAdapter("m", () => raw), request).catch(caught => caught);
    assert.equal(error.kind, "schema_error");
    assert.equal(error.raw, raw);
  }
});

test("invoke: timeout, caller cancel, stale answers and retries of rate limits only", async () => {
  const never = { descriptor: mockAdapter("slow", () => "").descriptor, call: () => new Promise(() => {}) };
  assert.equal(await kindOf(invoke(never, request, { timeoutMs: 20 })), "timeout");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  assert.equal(await kindOf(invoke(never, request, { signal: controller.signal, timeoutMs: 5_000 })), "cancelled");
  let clock = 0;
  const late = mockAdapter("late", () => { clock = 10_000; return EVENTS; });
  assert.equal(await kindOf(invoke(late, { ...request, deadline: new Date(5_000).toISOString() }, { now: () => clock })), "stale");
  let calls = 0; const waits = [];
  const limited = { descriptor: { ...mockAdapter("rl", () => "").descriptor, retries: 2 }, call: async () => { calls++; if (calls < 3) throw new InferenceError("rate_limited", "429", { retryAfterMs: 120_000 }); return { raw: EVENTS, tokens: { input: 10, output: 5 } }; } };
  const result = await invoke(limited, request, { sleep: async ms => waits.push(ms) });
  assert.equal(result.attempts, 3);
  assert.deepEqual(waits, [30_000, 30_000]); // Retry-After honoured but capped
  calls = 0;
  const refused = { descriptor: { ...limited.descriptor }, call: async () => { calls++; throw new InferenceError("refused", "403"); } };
  assert.equal(await kindOf(invoke(refused, request, { sleep: noSleep })), "refused");
  assert.equal(calls, 1, "a refusal is not retried");
});

test("budget stops a run at its limits with a typed cancel", () => {
  let now = 0;
  const limits = budget({ maxRequests: 2, maxCostUsd: 1, timeLimitMs: 1_000, now: () => now });
  limits.check(); limits.spend({ cost_usd: 0.4 }); limits.check(); limits.spend({ attempts: 0 }); limits.check(); limits.spend({ cost_usd: 0.1, attempts: 3 });
  assert.throws(() => limits.check(), error => error.kind === "cancelled" && /max requests 2/.test(error.message));
  assert.deepEqual(limits.state, { max_requests: 2, max_cost_usd: 1, time_limit_ms: 1_000, requests: 4, cost_usd: 0.5, cost_unknown: 0, stopped: "max requests 2" });
  const unknown = budget({ maxCostUsd: 5 });
  unknown.spend({});
  assert.equal(unknown.state.cost_usd, null, "an unknown cost is never reported as 0");
  assert.throws(() => unknown.check(), /cost is unknown/);
  const timed = budget({ timeLimitMs: 1_000, now: () => now });
  now = 1_000;
  assert.throws(() => timed.check(), /time limit/);
});

test("replay: recorded outputs come back by request hash; changed input, prompt or version is not replayed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-"));
  try {
    const entries = [];
    const live = mockAdapter("live", r => `{"events":[],"echo":${JSON.stringify(r.input)}}`, { version: "7" });
    await invoke(recording(live, entries), request);
    const store = join(dir, "store.jsonl");
    writeReplayStore(store, entries);
    const [entry] = readFileSync(store, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(entry.request_sha256, requestHash(live.descriptor, request));
    assert.match(entry.output_sha256, /^[0-9a-f]{64}$/);
    const replay = replayAdapter(store, recordedDescriptor(store, live.descriptor));
    assert.equal(replay.descriptor.destination, "none");
    assert.equal((await invoke(replay, request)).raw, entry.output);
    assert.equal(await kindOf(invoke(replay, { ...request, input: "y" })), "unavailable");
    assert.equal(await kindOf(invoke(replay, { ...request, prompt_version: "diary/v2" })), "unavailable");
    writeFileSync(store, `${JSON.stringify({ ...entry, output: `${entry.output} ` })}\n`);
    assert.equal(await kindOf(invoke(replayAdapter(store, live.descriptor), request)), "stale");
    assert.throws(() => replayAdapter(join(dir, "missing.jsonl"), live.descriptor), error => error.kind === "unconfigured");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A fetch stand-in that answers from a list and records what was sent. */
function fakeFetch(answers, sent = []) {
  return async (url, init) => {
    sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body), redirect: init.redirect });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    const { status = 200, body = {}, headers = {} } = next;
    return { ok: status >= 200 && status < 300, status, headers: { get: name => headers[name] ?? null }, json: async () => body };
  };
}
const answer = (content, usage = { prompt_tokens: 100, completion_tokens: 20 }) => ({ body: { choices: [{ message: { content }, finish_reason: "stop" }], usage } });
const local = { LIFEPILOT_EVAL_OPENAI_BASE_URL: "http://127.0.0.1:8080/v1", LIFEPILOT_EVAL_OPENAI_MODEL: "local-model" };

test("OpenAI-compatible adapter: off by default, evaluation credentials only", async () => {
  const unset = openAiConfig({ OPENAI_API_KEY: "sk-prod", LIFEPILOT_PASSWORD: "x" });
  assert.equal(unset.configured, false);
  assert.equal(unset.apiKey, null, "OPENAI_API_KEY is never read");
  assert.equal(await kindOf(invoke(openAiAdapter(unset), request)), "unconfigured");
  const { systems, unevaluated } = modelSystems(["openai"], {}, { env: {} });
  assert.deepEqual(systems, []);
  assert.match(unevaluated[0].reason, /not configured/);
  // The app server and every child of the runner never get evaluation credentials.
  const env = isolatedEnv({ LIFEPILOT_EVAL_OPENAI_API_KEY: "k", LIFEPILOT_EVAL_OPENAI_BASE_URL: "u", PATH: "p" });
  assert.equal(env.LIFEPILOT_EVAL_OPENAI_API_KEY, undefined);
  assert.equal(env.LIFEPILOT_EVAL_OPENAI_BASE_URL, undefined);
});

test("OpenAI-compatible adapter: external endpoints need --allow-external and approved data", async () => {
  const external = openAiConfig({ LIFEPILOT_EVAL_OPENAI_BASE_URL: "https://api.example.test/v1", LIFEPILOT_EVAL_OPENAI_MODEL: "m" });
  const sent = [];
  const fetchImpl = fakeFetch([answer(EVENTS)], sent);
  assert.equal(openAiAdapter(external, { fetchImpl }).descriptor.destination, "external");
  assert.equal(await kindOf(invoke(openAiAdapter(external, { fetchImpl }), request)), "refused");
  assert.equal(await kindOf(invoke(openAiAdapter(external, { allowExternal: true, fetchImpl }), { ...request, external_inference: "not-approved" })), "refused");
  assert.equal(sent.length, 0, "nothing was sent");
  assert.equal((await invoke(openAiAdapter(external, { allowExternal: true, fetchImpl }), request)).raw, EVENTS);
  assert.equal(sent.length, 1);
  const permissions = externalInference();
  // Owner approval 2026-11-25 (#248): the public datasets may go to external inference; HappyDB stays excluded.
  assert.equal(permissions["massive-ja-jp"], "allowed");
  assert.equal(permissions["atus-2025"], "allowed");
  assert.equal(permissions["jawildtext-receipt-kie"], "allowed");
  assert.equal(permissions.happydb, "not-approved");
});

test("OpenAI-compatible adapter: tokens, cost, typed HTTP failures and refusals", async () => {
  const config = openAiConfig({ ...local, LIFEPILOT_EVAL_OPENAI_API_KEY: "eval-key", LIFEPILOT_EVAL_PRICE_INPUT_PER_MTOK: "1", LIFEPILOT_EVAL_PRICE_OUTPUT_PER_MTOK: "4" });
  const sent = [];
  const ok = await invoke(openAiAdapter(config, { fetchImpl: fakeFetch([answer(EVENTS)], sent) }), request);
  assert.deepEqual(ok.tokens, { input: 100, output: 20 });
  assert.equal(ok.cost_usd, (100 * 1 + 20 * 4) / 1e6);
  assert.equal(sent[0].url, "http://127.0.0.1:8080/v1/chat/completions");
  assert.equal(sent[0].headers.authorization, "Bearer eval-key");
  assert.equal(sent[0].body.temperature, 0);
  const noPrice = await invoke(openAiAdapter(openAiConfig(local), { fetchImpl: fakeFetch([answer(EVENTS, null)]) }), request);
  assert.equal(noPrice.cost_usd, null);
  assert.equal(noPrice.tokens, null);
  const cases = [[{ status: 401 }, "refused"], [{ status: 500 }, "unavailable"], [{ status: 408 }, "timeout"], [{ body: { choices: [{ message: { content: null, refusal: "no" } }] } }, "refused"], [{ body: { choices: [{ message: { content: "" }, finish_reason: "content_filter" }] } }, "refused"], [new TypeError("fetch failed"), "unavailable"]];
  for (const [response, kind] of cases) assert.equal(await kindOf(invoke(openAiAdapter(openAiConfig(local), { retries: 0, fetchImpl: fakeFetch([response]) }), request, { sleep: noSleep })), kind, kind);
  const retried = await invoke(openAiAdapter(openAiConfig(local), { retries: 1, fetchImpl: fakeFetch([{ status: 429, headers: { "retry-after": "2" } }, answer(EVENTS)]) }), request, { sleep: noSleep });
  assert.equal(retried.attempts, 2);
});

test("adapter systems: typed failures become prediction errors, schema errors reach the scorer as raw text, limits cancel the rest", async () => {
  const items = ["a", "b", "c"].map(doc_id => ({ doc_id, text: doc_id, gold: { secret: true }, external_inference: "allowed" }));
  const seen = [];
  const adapter = mockAdapter("m", r => { seen.push(r); return r.input === "b" ? "not json" : EVENTS; });
  const lines = await predictAll(adapterSystem({ name: "m", adapter, limits: budget({ maxRequests: 2 }) }), "diary", items);
  assert.equal(lines[0].raw, EVENTS);
  assert.equal(lines[1].raw, "not json");
  assert.equal(lines[1].error, null, "the scorer decides the parse failure");
  assert.equal(lines[2].error.kind, "cancelled");
  assert.ok(seen.every(r => !("gold" in r) && !JSON.stringify(r).includes("secret")), "no gold reaches a model");
  assert.equal(seen[0].prompt_version, PROMPTS.diary.version);
});

test("#240: the diary prompt is diary/v2 with ie-output/v2 (optional relations); ie-output/v1 stays accepted", async () => {
  assert.equal(PROMPTS.diary.version, "diary/v2");
  assert.equal(PROMPTS.diary.output_schema, "lifepilot.eval.ie-output/v2");
  assert.match(PROMPTS.diary.system, /relations/);
  const v2 = { ...request, prompt_version: "diary/v2", output_schema: "lifepilot.eval.ie-output/v2" };
  const withRelations = '{"events":[{"type":"activity","status":"actual"},{"type":"purchase_item","status":"actual"}],"relations":[{"type":"uses","head":0,"tail":1}]}';
  assert.deepEqual((await invoke(mockAdapter("m", () => withRelations), v2)).output.relations, [{ type: "uses", head: 0, tail: 1 }]);
  assert.ok(await invoke(mockAdapter("m", () => EVENTS), v2), "relations are optional");
  assert.equal((await invoke(mockAdapter("m", () => '{"events":[],"relations":[{"type":"uses","head":"0","tail":1}]}'), v2).catch(caught => caught)).kind, "schema_error");
  assert.ok(await invoke(mockAdapter("m", () => EVENTS), request), "v1 is still a known output schema");
});

test("runIe with a model system records it as kind model; an unconfigured one is reported unevaluated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ie-model-"));
  try {
    const prf = { micro: { f1: 0 } };
    const scorer = async ({ out }) => { writeFileSync(out, JSON.stringify({ predictions: { unknown_count: 0 }, series: { "synthetic/dev": { docs: 1, outcomes: { ok: 1 }, events: prf, events_strict: prf, attributes: prf, exact: prf } } })); return 0; };
    const system = adapterSystem({ name: "m", adapter: mockAdapter("m", () => EVENTS) });
    const report = await runIe({ dir, seed: 229, atus: { available: false, reason: "test", days: [] }, dataDir: dir, tasks: ["diary"], systems: [], extraSystems: [system], unevaluatedSystems: [{ name: "openai", reason: "not configured" }], limits: budget({}), scorer });
    assert.equal(report.results[0].system.kind, "model");
    assert.equal(report.results[0].system.adapter.destination, "none");
    assert.deepEqual(report.systems_unevaluated, [{ name: "openai", reason: "not configured" }]);
    assert.ok(!report.unevaluated.some(line => line.startsWith("real models")));
    assert.ok(report.unevaluated.some(line => line.startsWith("real-model baseline: not decided by the runner")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("audit r1: schema errors keep raw, tokens and cost; the line records the failed validation and the cost is spent", async () => {
  const bad = '{"events":[{"type":"activity"}]}';
  const priced = { ...mockAdapter("p", () => bad).descriptor, cost: { input_per_mtok: 1e6, output_per_mtok: 0 } };
  const adapter = { descriptor: priced, call: async () => ({ raw: bad, tokens: { input: 1, output: 0 } }) };
  const error = await invoke(adapter, request).catch(caught => caught);
  assert.equal(error.kind, "schema_error");
  assert.deepEqual([error.tokens, error.cost_usd, error.attempts], [{ input: 1, output: 0 }, 1, 1]);
  const limits = budget({ maxCostUsd: 1.5 });
  const lines = await predictAll(adapterSystem({ name: "p", adapter, limits }), "diary", ["a", "b", "c"].map(doc_id => ({ doc_id, text: doc_id })));
  assert.deepEqual(lines[0].validation, { kind: "schema_error", message: "output does not match lifepilot.eval.ie-output/v2" });
  assert.equal(lines[0].cost_usd, 1);
  assert.equal(lines[2].error.kind, "cancelled", "the cost limit stops the run");
  await assert.rejects(invoke(mockAdapter("m", () => EVENTS), { ...request, output_schema: "nope" }), /unknown output schema/);
});

test("audit r1: redirects are refused, 404 is unconfigured, refusals before sending are not counted", async () => {
  const sent = [];
  const redirected = await invoke(openAiAdapter(openAiConfig(local), { retries: 0, fetchImpl: fakeFetch([{ status: 307, headers: { location: "https://elsewhere.test" } }], sent) }), request).catch(caught => caught);
  assert.equal(redirected.kind, "refused");
  assert.equal(sent[0].redirect, "manual");
  assert.equal(await kindOf(invoke(openAiAdapter(openAiConfig(local), { retries: 0, fetchImpl: fakeFetch([{ status: 404 }]) }), request)), "unconfigured");
  const external = openAiConfig({ LIFEPILOT_EVAL_OPENAI_BASE_URL: "https://api.example.test/v1", LIFEPILOT_EVAL_OPENAI_MODEL: "m" });
  const refused = await invoke(openAiAdapter(external), request).catch(caught => caught);
  assert.equal(refused.attempts, 0);
});

test("audit r1: a cancel during the retry backoff ends the wait at once", async () => {
  const controller = new AbortController();
  const failing = { descriptor: { ...mockAdapter("u", () => "").descriptor, retries: 3 }, call: async () => { throw new InferenceError("unavailable", "503"); } };
  const started = Date.now();
  setTimeout(() => controller.abort(), 30);
  const error = await invoke(failing, request, { signal: controller.signal }).catch(caught => caught);
  assert.ok(Date.now() - started < 900, `waited ${Date.now() - started} ms`);
  assert.equal(error.kind, "cancelled");
  assert.equal(error.attempts, 1);
});

test("audit r1: replay is stale for another adapter version, misses an edited prompt, and --record is guarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-v-"));
  try {
    const entries = [];
    const live = mockAdapter("live", () => EVENTS, { version: "1" });
    await invoke(recording(live, entries), request);
    const store = join(dir, "s.jsonl");
    writeReplayStore(store, entries);
    assert.equal(await kindOf(invoke(replayAdapter(store, recordedDescriptor(store, live.descriptor), { currentVersion: "2" }), request)), "stale");
    assert.equal(await kindOf(invoke(replayAdapter(store, live.descriptor), { ...request, prompt: "edited" })), "unavailable");
    assert.throws(() => modelSystems(["openai"], { record: store }, { env: local }), /never overwritten/);
    assert.throws(() => modelSystems([], { record: join(dir, "new.jsonl") }, { env: local }), /needs a live model system/);
    assert.throws(() => modelSystems(["openai"], {}, { env: local, limits: budget({ maxCostUsd: 1 }) }), /--max-cost-usd needs/);
    const replay = modelSystems(["replay-store"], { "replay-store": store }, { env: {} });
    assert.equal(replay.systems[0].kind, "replay");
    assert.deepEqual(modelSystems([], { "allow-external": true }, { env: {} }).warnings, ["--allow-external has no effect without a live model system"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("audit r2: an HTTP error answer costs 0 and does not stop a cost-limited run; backoff listeners do not leak", async () => {
  const config = openAiConfig({ ...local, LIFEPILOT_EVAL_PRICE_INPUT_PER_MTOK: "1", LIFEPILOT_EVAL_PRICE_OUTPUT_PER_MTOK: "1" });
  const adapter = openAiAdapter(config, { retries: 0, fetchImpl: fakeFetch([answer(EVENTS), { status: 429 }, answer(EVENTS), answer(EVENTS)]) });
  const limits = budget({ maxCostUsd: 1 });
  const lines = await predictAll(adapterSystem({ name: "o", adapter, limits }), "diary", ["a", "b", "c", "d"].map(doc_id => ({ doc_id, text: doc_id, external_inference: "allowed" })));
  assert.deepEqual(lines.map(line => line.error?.kind ?? "ok"), ["ok", "rate_limited", "ok", "ok"]);
  assert.equal(limits.state.cost_unknown, 0);
  assert.ok(limits.state.cost_usd > 0);
  const controller = new AbortController();
  const failing = { descriptor: { ...mockAdapter("u", () => "").descriptor, retries: 3 }, call: async () => { throw new InferenceError("unavailable", "503"); } };
  for (let i = 0; i < 3; i++) await invoke(failing, request, { signal: controller.signal, sleep: async () => {} }).catch(() => {});
  const { getEventListeners } = await import("node:events");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("audit r1: the worker mapping covers exactly the worker's reasons", () => {
  // The app contract imports other modules without extensions, so its source text is read instead of importing it.
  const source = readFileSync(new URL("../../src/contracts/lp2-ai-context.ts", import.meta.url), "utf8");
  const list = name => JSON.parse(source.match(new RegExp(`export const ${name} = (\\[[^\\]]*\\])`))[1]);
  assert.deepEqual(Object.keys(WORKER_FAILURE_KINDS).sort(), list("aiFailureReasons").sort());
  assert.deepEqual(Object.keys(WORKER_STOP_KINDS).sort(), list("aiStopReasons").sort());
});

test("the existing PC worker's outcomes map to typed kinds (boundary only)", () => {
  assert.equal(fromWorkerFailure({ failure_reason: "no_answer" }).kind, "timeout");
  assert.equal(fromWorkerFailure({ failure_reason: "invalid_answer" }).kind, "schema_error");
  assert.equal(fromWorkerFailure({ stop_reason: "revision_conflict" }).kind, "stale");
  assert.throws(() => fromWorkerFailure({ failure_reason: "other" }), /unknown worker outcome/);
});
