// #231 A08: staged extraction and the IE comparison runner (scripts/eval/ie/staged.mjs, scripts/eval/compare.mjs).
// Deterministic and offline. Run with `node --test scripts/eval/compare.test.mjs` (also part of `pnpm eval:smoke`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mockAdapter, recording, replayAdapter, writeReplayStore } from "./adapters/adapters.mjs";
import { OUTPUT_SCHEMAS, budget, parseJsonOutput } from "./adapters/contract.mjs";
import { COMPARE_MANIFEST_SCHEMA, COMPARE_REPORT_SCHEMA, ERROR_CATEGORIES, aggregate, compareSystems, decideIteration, inputHash, modelSeedOf, promptHash, resolveCompareSplits, runCompare, scoreDoc } from "./compare.mjs";
import { LEDGER_SCHEMA, appendLedger, checkTestPins, experimentState, readLedger, readPins, systemVariables, variableCheck } from "./compare-iterations.mjs";
import { extract as ruleExtract } from "./ie/rule.mjs";
import { STAGED_PROMPTS, runStaged, stagedMockSystems, stagedModelSystem, stagedSystem } from "./ie/staged.mjs";
import { SYSTEMS, adapterSystem } from "./ie/systems.mjs";
import { generate } from "./scenarios/generate.mjs";

const atus = { available: false, reason: "test" };
const docs = generate({ seed: 229, atus }).docs.filter(doc => doc.split === "dev");
const items = docs.map(doc => ({ doc_id: doc.doc_id, text: doc.text, gold: doc, external_inference: "allowed" }));
const validOutput = raw => OUTPUT_SCHEMAS["lifepilot.eval.ie-output/v2"].safeParse(parseJsonOutput(raw)).success;
const permissions = { synthetic: "allowed" };
const tempDir = () => mkdtempSync(join(tmpdir(), "lp-compare-test-"));

test("c02-staged-rule writes valid ie-output/v2 with stage metadata and reproduces the rule baseline", async () => {
  const { "c02-staged-rule": staged } = stagedMockSystems();
  for (const item of items) {
    const answer = await staged.predict("diary", item);
    assert.ok(validOutput(answer.raw), item.doc_id);
    const output = JSON.parse(answer.raw), rule = ruleExtract(item.text);
    assert.deepEqual(output, { events: rule.events, relations: rule.relations }, item.doc_id);
    assert.equal(answer.staged.stages.events.calls, 1);
    assert.equal(answer.staged.stages.attributes.calls, rule.events.length);
    assert.equal(answer.staged.retries, 0);
    assert.equal(answer.staged.verify, false);
    // The rule model sends nothing: no tokens, no cost.
    assert.equal(answer.tokens, null);
    assert.ok(answer.staged.stages.events.latency_ms >= 0);
  }
});

test("verify retries only the failing stage call, counts the reasons and drops what still fails", async () => {
  const text = "2026年1月2日\n牛乳を1本買って200円だった。";
  const item = { doc_id: "t1", text, external_inference: "allowed" };
  const good = { type: "purchase_item", status: "actual", attributes: { item: "牛乳", amount: 200 }, evidence: { item: [{ start: 10, end: 12 }], amount: [{ start: 17, end: 21 }] } };
  let attributeCalls = 0;
  const flaky = {
    async call(stage, request) {
      if (stage === "events") return { raw: JSON.stringify({ events: [{ type: "purchase_item", status: "actual", mentions: [{ start: 10, end: 12 }] }, { type: "meal", status: "actual", mentions: [{ start: 0, end: 2 }] }], relations: [{ type: "uses", head: 0, tail: 1 }] }), tokens: { input: 10, output: 5 }, cost_usd: 0.001 };
      attributeCalls++;
      // First answer: an unknown attribute, evidence outside the text and a name that is not in it; the retry is clean.
      if (!request.feedback) return { raw: JSON.stringify({ events: [{ ...good, attributes: { item: "豆乳", amount: 200, store: "駅前" }, evidence: { item: [{ start: 10, end: 12 }], amount: [{ start: 17, end: 99 }] } }] }), tokens: { input: 20, output: 8 }, cost_usd: 0.002 };
      assert.match(request.feedback, /schema:unknown_attribute\(store\)/);
      return { raw: JSON.stringify({ events: [good] }), tokens: { input: 20, output: 8 }, cost_usd: 0.002 };
    },
  };
  const result = await runStaged(flaky, item, { verify: true, maxRetries: 1 });
  // The invalid "meal" event is dropped at stage 1 (its retry repeats the same answer); the relation to it is dropped.
  assert.deepEqual(result.output, { events: [{ ...good, mentions: [{ start: 10, end: 12 }] }], relations: [] });
  assert.equal(attributeCalls, 2);
  assert.equal(result.staged.stages.events.retries, 1);
  assert.equal(result.staged.stages.attributes.retries, 1);
  assert.equal(result.staged.retries, 2);
  assert.equal(result.staged.failures["schema:invalid_type"], 2);
  assert.equal(result.staged.failures["schema:unknown_attribute"], 1);
  assert.equal(result.staged.failures["grounding:evidence_out_of_range"], 1);
  assert.equal(result.staged.failures["grounding:value_not_in_text"], 1);
  assert.deepEqual(result.staged.dropped, { "event:invalid": 1, "relation:dropped_event": 1 });
  assert.deepEqual(result.staged.stages.events.tokens, { input: 20, output: 10 });
  assert.deepEqual(result.staged.stages.attributes.tokens, { input: 40, output: 16 });
  assert.deepEqual(result.tokens, { input: 60, output: 26 });
  assert.ok(Math.abs(result.cost_usd - 0.006) < 1e-12);

  // Without verify nothing is retried and the answer goes on as given (the failure reasons are still recorded).
  attributeCalls = 0;
  const plain = await runStaged(flaky, item, { verify: false });
  assert.equal(plain.staged.retries, 0);
  assert.equal(plain.output.events.length, 2);
  assert.equal(plain.output.events[0].attributes.store, "駅前");
  assert.ok(plain.staged.failures["schema:unknown_attribute"] >= 1);

  // A stage 1 answer that is not JSON fails the document with a schema_error carrying the stage record.
  const broken = { async call() { return { raw: "not json", tokens: null }; } };
  await assert.rejects(runStaged(broken, item, { verify: true, maxRetries: 2 }), error => error.kind === "schema_error" && error.staged.stages.events.calls === 3 && error.staged.retries === 2);
});

test("a model-backed staged system goes through invoke and the run limits, and replays from a recorded store", async () => {
  const item = items.find(candidate => ruleExtract(candidate.text).events.length >= 2);
  assert.ok(item, "a dev doc with two rule events");
  const rule = ruleExtract(item.text);
  // A mock adapter answering each stage from the rule (what a model following the stage prompts would return).
  const answer = request => {
    if (request.prompt_version === STAGED_PROMPTS.events.version) return JSON.stringify({ events: rule.events.map(({ type, status, mentions }) => ({ type, status, mentions })), relations: rule.relations });
    const index = JSON.parse(request.prompt.split("対象の出来事: ")[1]).index, found = rule.events[index];
    return JSON.stringify({ events: [{ type: found.type, status: found.status, attributes: found.attributes, evidence: found.evidence }] });
  };
  const entries = [];
  const live = recording(mockAdapter("stage-mock", answer), entries);
  const base = adapterSystem({ name: "openai", adapter: live, kind: "model", note: "mock endpoint" });
  const limits = budget({ maxRequests: 100 });
  const system = stagedModelSystem("c02-staged-verify-openai", base, { limits });
  assert.equal(system.kind, "model");
  const result = await system.predict("diary", item);
  assert.deepEqual(JSON.parse(result.raw), { events: rule.events, relations: rule.relations });
  assert.equal(limits.state.requests, 1 + rule.events.length);
  assert.equal(entries.length, 1 + rule.events.length);

  // The same requests replay from the store (nothing sent, kind replay, no limits).
  const dir = tempDir();
  try {
    const path = join(dir, "store.jsonl");
    writeReplayStore(path, entries);
    const replayed = adapterSystem({ name: "replay-store", adapter: replayAdapter(path, live.descriptor), kind: "replay" });
    const again = await stagedModelSystem("c02-staged-verify-replay-store", replayed, { limits }).predict("diary", item);
    assert.equal(again.raw, result.raw);
    assert.equal(limits.state.requests, 1 + rule.events.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }

  // A request cap is never raised: the document fails as `cancelled` once the cap is reached.
  const tight = budget({ maxRequests: 1 });
  const capped = stagedModelSystem("c02-staged-openai", adapterSystem({ name: "openai", adapter: mockAdapter("stage-mock", answer), kind: "model" }), { limits: tight });
  await assert.rejects(capped.predict("diary", item), error => error.kind === "cancelled" && error.staged.stages.events.calls === 1 && error.staged.stages.attributes.calls === 0);
  assert.equal(tight.state.requests, 1);
  assert.equal(tight.state.max_requests, 1);
  assert.match(tight.state.stopped, /max requests 1/);
});

test("an unconfigured real model is unevaluated, never run or replaced", () => {
  const built = compareSystems(["rule", "openai", "c02-staged-openai", "c02-staged-verify-rule"], {}, { env: {} });
  assert.deepEqual(built.systems.map(system => system.name), ["rule", "c02-staged-verify-rule"]);
  assert.deepEqual(built.unevaluated.map(entry => [entry.name, entry.evaluation_mode]), [["openai", "unevaluated"], ["c02-staged-openai", "unevaluated"]]);
  assert.throws(() => compareSystems(["nope"]), /unknown system nope/);
});

test("manifest hashes are deterministic", () => {
  const shuffled = [...items].reverse();
  assert.equal(inputHash(items), inputHash(shuffled));
  assert.match(inputHash(items), /^[0-9a-f]{64}$/);
  assert.notEqual(inputHash(items), inputHash([{ ...items[0], text: `${items[0].text}。` }, ...items.slice(1)]));
  const stagedModel = stagedSystem({ name: "c02-staged-openai", version: "1", kind: "model", prompts: STAGED_PROMPTS, makeModel: () => null });
  assert.equal(promptHash(stagedModel), promptHash(stagedSystem({ name: "c02-staged-openai", version: "1", kind: "model", prompts: STAGED_PROMPTS, makeModel: () => null })));
  assert.match(promptHash(stagedModel), /^[0-9a-f]{64}$/);
  const single = { name: "openai", kind: "model" };
  assert.notEqual(promptHash(single), promptHash(stagedModel));
  assert.notEqual(promptHash({ name: "c02-openai", kind: "model" }), promptHash({ name: "c03-openai", kind: "model" }));
  assert.equal(promptHash(SYSTEMS.rule), null);
});

test("the error taxonomy classifies type, attribute, negation, date, duplicate, schema_failure, missing and spurious", () => {
  const text = "2026年1月2日\nジョギングをした。牛乳を買った。テニスをしなかった。読書をした。";
  const span = (word, at = 0) => { const start = Array.from(text).join("").indexOf(word, at); return { start, end: start + Array.from(word).length }; };
  const doc = { doc_id: "tax", split: "dev", text, events: [
    { event_id: "e1", type: "activity", status: "actual", attributes: { title: "ジョギング", local_date: "2026-01-02" }, evidence: { title: [span("ジョギング")] }, mentions: [span("ジョギング")] },
    { event_id: "e2", type: "purchase_item", status: "actual", attributes: { item: "牛乳" }, evidence: { item: [span("牛乳")] }, mentions: [span("牛乳")] },
    { event_id: "e3", type: "activity", status: "negated", attributes: { title: "テニス" }, evidence: { title: [span("テニス")] }, mentions: [span("テニス")] },
    { event_id: "e4", type: "activity", status: "actual", attributes: { title: "読書" }, evidence: { title: [span("読書")] }, mentions: [span("読書")] },
  ] };
  const raw = JSON.stringify({ events: [
    // e1: a wrong date and a wrong title-free attribute (an unsupported duration) -> date + attribute.
    { type: "activity", status: "actual", attributes: { title: "ジョギング", local_date: "2026-01-03", duration_minutes: 30 }, mentions: [span("ジョギング")] },
    // the same jogging again -> duplicate.
    { type: "activity", status: "actual", attributes: { title: "ジョギング" }, mentions: [span("ジョギング")] },
    // e2 as an activity on the same words -> type.
    { type: "activity", status: "actual", attributes: { title: "牛乳" }, mentions: [span("牛乳")] },
    // e3 as actual -> negation.
    { type: "activity", status: "actual", attributes: { title: "テニス" }, mentions: [span("テニス")] },
    // e4 missing; an event nowhere in the text -> spurious; an unknown type -> schema_failure.
    { type: "activity", status: "actual", attributes: { title: "水泳" } },
    { type: "meal", status: "actual", attributes: {} },
  ] });
  const score = scoreDoc(doc, { raw, error: null });
  const by = Object.fromEntries(ERROR_CATEGORIES.map(category => [category, score.errors.filter(entry => entry.category === category)]));
  assert.deepEqual(by.date.map(entry => [entry.attribute, entry.kind]), [["local_date", "wrong"]]);
  assert.deepEqual(by.attribute.map(entry => [entry.attribute, entry.kind]), [["duration_minutes", "unsupported"]]);
  assert.deepEqual(by.duplicate.map(entry => entry.index), [1]);
  assert.deepEqual(by.type.map(entry => [entry.event_id, entry.gold, entry.predicted]), [["e2", "purchase_item", "activity"]]);
  assert.deepEqual(by.negation.map(entry => [entry.event_id, entry.gold, entry.predicted]), [["e3", "negated", "actual"]]);
  assert.deepEqual(by.missing.map(entry => entry.event_id), ["e4"]);
  assert.deepEqual(by.spurious.map(entry => entry.index), [4]);
  assert.deepEqual(by.schema_failure.map(entry => entry.reason), ["invalid_event"]);
  assert.deepEqual(score.counts.events, { tp: 2, fp: 4, fn: 2 });
  assert.ok(score.burden.fields_to_fix > 0 && score.burden.review_actions === 7);

  // Document-level schema failures: not JSON, no events array, a schema_error line.
  for (const line of [{ raw: "oops", error: null }, { raw: "{\"items\":[]}", error: null }, { raw: null, error: { kind: "schema_error", message: "bad" } }]) {
    const failed = scoreDoc(doc, line);
    assert.equal(failed.outcome, "schema_failure");
    assert.deepEqual(failed.errors.map(entry => entry.category), ["schema_failure"]);
    assert.equal(failed.counts.events.fn, 4);
  }
  // An unknown attribute and an invalid value are schema failures (counted once each).
  const values = scoreDoc(doc, { raw: JSON.stringify({ events: [{ type: "activity", status: "actual", attributes: { title: "読書", place: "家", start: "25時" }, mentions: [span("読書")] }] }), error: null });
  assert.deepEqual(values.errors.filter(entry => entry.category === "schema_failure").map(entry => entry.reason), ["unknown_attribute", "invalid_value"]);
  // A system error is a failure without a taxonomy entry.
  assert.equal(scoreDoc(doc, { raw: null, error: { kind: "timeout", message: "t" } }).outcome, "system_error");
  const totals = aggregate([score, values]);
  assert.deepEqual(Object.keys(totals.errors), ERROR_CATEGORIES);
});

test("the test split is refused without --final-test and never mixed with selection splits", () => {
  assert.deepEqual(resolveCompareSplits(), ["dev", "validation"]);
  assert.throws(() => resolveCompareSplits({ split: "test" }), /held out .*--final-test/);
  assert.throws(() => resolveCompareSplits({ split: "dev,challenge" }), /held out/);
  assert.deepEqual(resolveCompareSplits({ finalTest: true }), ["test"]);
  assert.throws(() => resolveCompareSplits({ split: "dev,test", finalTest: true }), /selection run/);
  assert.throws(() => resolveCompareSplits({ split: "train" }), /unknown split/);
  const cli = join(import.meta.dirname, "cli.mjs");
  for (const args of [["--split", "test"], ["--final-test", "test"], ["--final-test", "--baseline", "rule", "--candidate", "c02-staged-rule"]]) {
    const run = spawnSync(process.execPath, [cli, "compare", ...args], { encoding: "utf8" });
    assert.equal(run.status, 2, `${args.join(" ")}: ${run.stderr}`);
    assert.doesNotMatch(run.stdout, /^run /m);
  }
});

test("stop conditions: no_improvement, budget_exceeded, trial_limit_reached, quality_gate_failed; adopt and reject", () => {
  const agg = (f1, { failures = 0, schema = 0, negation = 0 } = {}) => ({ metrics: { attributes_f1: f1 }, failures, errors: { ...Object.fromEntries(ERROR_CATEGORIES.map(category => [category, 0])), schema_failure: schema, negation } });
  const base = { hypothesis: "staging helps attributes", changedVariable: "extraction stages", baselineSystem: "rule", candidateSystem: "c02-staged-rule" };
  const adopt = decideIteration({ ...base, baseline: agg(0.5), candidate: agg(0.6), noImprovementStreak: 1 });
  assert.equal(adopt.decision, "adopt"); assert.equal(adopt.no_improvement_streak, 0); assert.equal(adopt.stop_reason, null);
  assert.equal(adopt.hypothesis, "staging helps attributes"); assert.equal(adopt.changed_variable, "extraction stages");
  const reject = decideIteration({ ...base, baseline: agg(0.5), candidate: agg(0.5), patience: 2 });
  assert.equal(reject.decision, "reject"); assert.equal(reject.no_improvement_streak, 1);
  const small = decideIteration({ ...base, baseline: agg(0.5), candidate: agg(0.501), minImprovement: 0.01, patience: 3 });
  assert.equal(small.decision, "reject");
  const noImprovement = decideIteration({ ...base, baseline: agg(0.5), candidate: agg(0.4), patience: 2, noImprovementStreak: 1 });
  assert.deepEqual([noImprovement.decision, noImprovement.stop_reason], ["stop", "no_improvement"]);
  const trials = decideIteration({ ...base, baseline: agg(0.5), candidate: agg(0.5), trial: 5, maxTrials: 5, patience: 3 });
  assert.deepEqual([trials.decision, trials.stop_reason], ["stop", "trial_limit_reached"]);
  const limits = budget({ maxRequests: 1 });
  limits.spend({ cost_usd: 0, attempts: 1 });
  assert.throws(() => limits.check());
  const spent = decideIteration({ ...base, baseline: agg(0.5), candidate: agg(0.9), limitsState: limits.state });
  assert.deepEqual([spent.decision, spent.stop_reason], ["stop", "budget_exceeded"]);
  assert.equal(limits.state.max_requests, 1);
  const gate = decideIteration({ ...base, baseline: agg(0.5), candidate: agg(0.9, { negation: 1 }) });
  assert.deepEqual([gate.decision, gate.stop_reason], ["stop", "quality_gate_failed"]);
  assert.deepEqual(gate.quality_gate.failed, ["negation 1 > 0"]);
  const missing = decideIteration({ ...base, baseline: agg(0.5), candidate: null });
  assert.equal(missing.stop_reason, "quality_gate_failed");
});

test("runCompare writes compare-results.jsonl, compare-report.json, compare-report.html and the manifest", async () => {
  const dir = tempDir();
  try {
    const mocks = stagedMockSystems();
    const hostile = { name: "hostile<script>", version: "1", kind: "mock", tasks: ["diary"], note: "<script>alert(1)</script>", predict: () => "not json" };
    const systems = [SYSTEMS.oracle, SYSTEMS.rule, SYSTEMS.empty, mocks["c02-staged-rule"], mocks["c02-staged-verify-rule"], hostile];
    const report = await runCompare({ dir, runId: "test-run", seed: 229, atus, splits: ["dev", "validation"], systems, unevaluated: [{ name: "openai", evaluation_mode: "unevaluated", reason: "not configured" }], permissions,
      iteration: { hypothesis: "staging", changedVariable: "stages", baselineSystem: "rule", candidateSystem: "c02-staged-rule", metric: "attributes_f1", minImprovement: 0, trial: 1, maxTrials: 3, patience: 1, noImprovementStreak: 0 } });
    assert.equal(report.schema, COMPARE_REPORT_SCHEMA);
    const byName = Object.fromEntries(report.systems.map(entry => [entry.name, entry]));
    // The in-process matcher gives the gold a perfect score with no taxonomy entry.
    assert.equal(byName.oracle.aggregate.metrics.events_f1, 1);
    assert.equal(byName.oracle.aggregate.metrics.attributes_f1, 1);
    assert.deepEqual(Object.values(byName.oracle.aggregate.errors), ERROR_CATEGORIES.map(() => 0));
    // Same corpus for every system; staged-rule scores exactly as the rule it splits.
    assert.equal(new Set(report.systems.map(entry => entry.manifest.input_hash)).size, 1);
    assert.deepEqual(byName["c02-staged-rule"].aggregate.metrics, byName.rule.aggregate.metrics);
    assert.ok(byName["c02-staged-rule"].staged.stages.attributes.calls > 0);
    assert.equal(byName["hostile<script>"].aggregate.failures, byName["hostile<script>"].aggregate.docs);
    for (const entry of report.systems) {
      const m = entry.manifest;
      for (const key of ["model", "temperature", "seed", "prompt_hash", "schema", "input_hash", "inference_config", "doc_count", "failure_count", "elapsed_ms", "tokens", "estimated_cost_usd", "estimated_correction_burden", "evaluation_mode"]) assert.ok(key in m, `${entry.name} ${key}`);
      assert.equal(m.evaluation_mode, "mock-or-replay");
      assert.deepEqual(m.tokens, { input: 0, output: 0, total: 0 });
    }
    assert.equal(report.iteration.decision, "stop");
    assert.equal(report.iteration.stop_reason, "no_improvement");
    const lines = readFileSync(join(dir, "compare-results.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(lines.length, report.doc_count * systems.length);
    assert.ok(lines.every(line => line.level === "doc" && line.doc_id));
    const written = JSON.parse(readFileSync(join(dir, "compare-report.json"), "utf8"));
    assert.equal(written.input_hash, report.input_hash);
    const manifest = JSON.parse(readFileSync(join(dir, "compare-manifest.json"), "utf8"));
    assert.equal(manifest.schema, COMPARE_MANIFEST_SCHEMA);
    assert.equal(manifest.access.mode, "selection");
    assert.equal(manifest.unevaluated[0].evaluation_mode, "unevaluated");
    const html = readFileSync(join(dir, "compare-report.html"), "utf8");
    assert.match(html, /^<!doctype html>/);
    assert.doesNotMatch(html, /<script/);
    assert.match(html, /c02-staged-verify-rule/);
    assert.ok(!existsSync(join(dir, "compare-manifest.final-test.json")));
    // A second run on the same inputs pins the same hashes.
    const again = await runCompare({ dir: tempDirFor(dir), seed: 229, atus, splits: ["dev", "validation"], systems: [mocks["c02-staged-rule"]], permissions });
    assert.equal(again.input_hash, report.input_hash);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A fresh directory inside `parent` (removed with it). */
function tempDirFor(parent) { return mkdtempSync(join(parent, "again-")); }

test("a final test keeps aggregates only, in a separate manifest record, with no iteration decision", async () => {
  const dir = tempDir();
  try {
    const report = await runCompare({ dir, runId: "final", seed: 229, atus, splits: resolveCompareSplits({ finalTest: true }), finalTest: true, dataKinds: ["synthetic"], systems: [SYSTEMS.rule], permissions,
      iteration: { baselineSystem: "rule", candidateSystem: "rule" } });
    assert.equal(report.final_test, true);
    // The held-out set matched its committed pin (scripts/eval/compare-test-pins.json).
    assert.deepEqual(report.test_pins.map(pin => [pin.split, pin.data_kind, pin.matches]), [["test", "synthetic", true]]);
    assert.equal(report.iteration, null);
    assert.equal(report.systems[0].by_split, null);
    assert.ok(existsSync(join(dir, "compare-manifest.final-test.json")));
    assert.ok(!existsSync(join(dir, "compare-manifest.json")));
    const manifest = JSON.parse(readFileSync(join(dir, "compare-manifest.final-test.json"), "utf8"));
    assert.deepEqual([manifest.access.mode, manifest.access.selection_use], ["final-test", "forbidden"]);
    const lines = readFileSync(join(dir, "compare-results.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(lines.map(line => [line.level, line.system, "doc_id" in line]), [["system", "rule", false]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a final test on a held-out set that differs from its pin, or has no pin, is refused before any system runs", async () => {
  const dir = tempDir();
  try {
    let called = 0;
    const counting = { ...SYSTEMS.rule, name: "counting", predict: (...args) => { called++; return SYSTEMS.rule.predict(...args); } };
    const wrong = [{ seed: 229, split: "test", data_kind: "synthetic", docs: 39, input_hash: "0".repeat(64) }];
    await assert.rejects(runCompare({ dir, seed: 229, atus, splits: ["test"], finalTest: true, dataKinds: ["synthetic"], systems: [counting], permissions, pins: wrong }), /differs from the pinned/);
    await assert.rejects(runCompare({ dir, seed: 7, atus, splits: ["test"], finalTest: true, dataKinds: ["synthetic"], systems: [counting], permissions }), /no pinned input_hash/);
    // semi-synthetic needs the ATUS sample: without it there is nothing to score, which is refused rather than passed.
    await assert.rejects(runCompare({ dir, seed: 229, atus, splits: ["test"], finalTest: true, systems: [counting], permissions }), /no docs/);
    assert.equal(called, 0);
    const pins = readPins();
    assert.ok(pins.every(pin => /^[0-9a-f]{64}$/.test(pin.input_hash) && pin.docs > 0));
    assert.equal(checkTestPins([], { seed: 229, splits: ["test"], dataKinds: ["synthetic"], pins }).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the iteration ledger derives the trial and streak, refuses after a stop or at the trial limit, and fixes the settings", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "ledger.jsonl"), settings = { metric: "attributes_f1", min_improvement: 0, max_trials: 3, patience: 2, splits: ["dev", "validation"], data_kinds: ["synthetic"], seed: 229 };
    assert.deepEqual(readLedger(path), []);
    let state = experimentState(readLedger(path), "exp", settings);
    assert.deepEqual([state.trial, state.noImprovementStreak, state.refusal], [1, 0, null]);
    appendLedger(path, { experiment: "exp", run_id: "r1", settings, trial: 1, decision: "reject", no_improvement_streak: 1 });
    appendLedger(path, { experiment: "other", run_id: "o1", settings, trial: 1, decision: "adopt", no_improvement_streak: 0 });
    state = experimentState(readLedger(path), "exp", settings);
    assert.deepEqual([state.trial, state.noImprovementStreak, state.refusal], [2, 1, null]);
    assert.equal(readLedger(path)[0].schema, LEDGER_SCHEMA);
    // Raising the trial limit (or changing another fixed setting) mid-experiment is refused.
    assert.match(experimentState(readLedger(path), "exp", { ...settings, max_trials: 9 }).refusal, /fixed max_trials=3/);
    appendLedger(path, { experiment: "exp", run_id: "r2", settings, trial: 2, decision: "adopt", no_improvement_streak: 0 });
    state = experimentState(readLedger(path), "exp", settings);
    assert.deepEqual([state.trial, state.noImprovementStreak], [3, 0]);
    appendLedger(path, { experiment: "exp", run_id: "r3", settings, trial: 3, decision: "reject", no_improvement_streak: 1 });
    assert.match(experimentState(readLedger(path), "exp", settings).refusal, /trial_limit_reached: experiment exp has 3 of 3/);
    appendLedger(path, { experiment: "stopped", run_id: "s1", settings, trial: 1, decision: "stop", stop_reason: "no_improvement", no_improvement_streak: 2 });
    assert.match(experimentState(readLedger(path), "stopped", settings).refusal, /stopped at trial 1 \(no_improvement\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the one-variable check names the single changed variable and refuses several unless one is declared", () => {
  const built = compareSystems(["rule", "c02-rule", "c02-staged-rule", "c02-staged-verify-rule"]);
  const vars = Object.fromEntries(built.systems.map(system => [system.name, systemVariables(system, { promptHash: promptHash(system) })]));
  assert.deepEqual(variableCheck(vars.rule, vars["c02-rule"]), { ok: true, differing: ["architecture"], changed_variable: "architecture", status: "single", error: null });
  assert.equal(variableCheck(vars["c02-staged-rule"], vars["c02-staged-verify-rule"]).changed_variable, "verify");
  assert.equal(variableCheck(vars.rule, vars.rule).status, "no_difference");
  assert.equal(variableCheck(vars.rule, vars["c02-rule"], "verify").status, "declared_mismatch");
  const several = variableCheck(vars.rule, vars["c02-staged-verify-rule"]);
  assert.deepEqual([several.ok, several.differing], [false, ["architecture", "verify"]]);
  const declared = variableCheck(vars.rule, vars["c02-staged-verify-rule"], "pipeline");
  assert.deepEqual([declared.ok, declared.status, declared.changed_variable], [true, "declared_override", "pipeline"]);
  // A rule backend sends no prompt: swapping it for a model in the same architecture is the backend change alone,
  // while two prompted backends in the same architecture still compare their prompts.
  const model = { ...vars["c02-rule"], backend: "replay:claude-cli:claude-sonnet-5-5", prompt: "p1" };
  assert.deepEqual([variableCheck(vars["c02-rule"], model).status, variableCheck(vars["c02-rule"], model).changed_variable], ["single", "backend"]);
  assert.deepEqual(variableCheck(model, { ...model, prompt: "p2" }).differing, ["prompt"]);
});

test("the manifest records the model sampling seed apart from the corpus seed, and the iteration with its context", async () => {
  assert.deepEqual(modelSeedOf(SYSTEMS.rule), { model_seed: null, model_seed_status: "not_applicable" });
  assert.deepEqual(modelSeedOf({ kind: "model", descriptor: { id: "openai-compatible" } }), { model_seed: null, model_seed_status: "not_sent" });
  assert.deepEqual(modelSeedOf({ kind: "model", descriptor: { id: "claude-cli" } }), { model_seed: null, model_seed_status: "unsupported" });
  const dir = tempDir();
  try {
    await runCompare({ dir, runId: "m", seed: 229, atus, splits: ["dev"], systems: [SYSTEMS.rule, stagedMockSystems()["c02-staged-rule"]], permissions,
      iteration: { experiment: "exp", hypothesis: "h", changedVariable: "architecture", variableCheck: { status: "single" }, ledger: { trial: 2 }, baselineSystem: "rule", candidateSystem: "c02-staged-rule", trial: 2, maxTrials: 5, patience: 2, noImprovementStreak: 1 } });
    const manifest = JSON.parse(readFileSync(join(dir, "compare-manifest.json"), "utf8"));
    assert.deepEqual([manifest.iteration.experiment, manifest.iteration.hypothesis, manifest.iteration.changed_variable, manifest.iteration.trial, manifest.iteration.variable_check.status], ["exp", "h", "architecture", 2, "single"]);
    assert.ok(["adopt", "reject", "stop"].includes(manifest.iteration.decision));
    assert.deepEqual([manifest.systems[0].corpus_seed, manifest.systems[0].model_seed, manifest.systems[0].model_seed_status], [229, null, "not_applicable"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("eval:compare takes the trial from the ledger: --trial and --no-improvement-streak are refused, and a stopped experiment does not run", () => {
  const dir = tempDir();
  try {
    const cli = join(import.meta.dirname, "cli.mjs"), ledger = join(dir, "ledger.jsonl");
    const settings = { metric: "attributes_f1", min_improvement: 0, max_trials: 5, patience: 2, splits: ["dev", "validation"], data_kinds: ["synthetic", "semi-synthetic"], seed: 229 };
    appendLedger(ledger, { experiment: "done", run_id: "x", settings, trial: 2, decision: "stop", stop_reason: "no_improvement", no_improvement_streak: 2 });
    const base = ["--system", "rule,c02-rule", "--baseline", "rule", "--candidate", "c02-rule", "--hypothesis", "h", "--ledger", ledger];
    for (const [args, message] of [[[...base, "--trial", "1"], /derived from the iteration ledger/], [[...base, "--no-improvement-streak", "0"], /derived from the iteration ledger/], [[...base, "--experiment", "done"], /stopped at trial 2/], [["--system", "rule,c02-rule", "--baseline", "rule", "--candidate", "c02-rule", "--ledger", ledger], /--hypothesis is required/], [["--system", "rule,c02-staged-verify-rule", "--baseline", "rule", "--candidate", "c02-staged-verify-rule", "--hypothesis", "h", "--ledger", ledger], /one-variable check/]]) {
      const run = spawnSync(process.execPath, [cli, "compare", ...args], { encoding: "utf8" });
      assert.equal(run.status, 2, `${args.join(" ")}: ${run.stderr}`);
      assert.match(run.stderr, message);
      assert.doesNotMatch(run.stdout, /^run /m);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
