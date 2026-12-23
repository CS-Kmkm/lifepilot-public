// #231 A07: the E2E benchmark (scripts/eval/e2e-benchmark.mjs). Deterministic and offline (no network, no DB).
// Run with `node --test scripts/eval/e2e-benchmark.test.mjs` (also part of `pnpm eval:smoke`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CanonicalStore, E2E_REPORT_SCHEMA, MISOPERATIONS, POLICIES, criticalMisapplies, goldRecordsOf, renderE2eMarkdown, runE2eBenchmark, scoreCanonical } from "./e2e-benchmark.mjs";
import { entryDateOf, projectRecord, recordsOfAppContent, toAppInput } from "./e2e-app-driver.mjs";
import { repoRoot } from "./lib.mjs";
import { generate } from "./scenarios/generate.mjs";

const fixedClock = () => { let t = 0; return () => (t += 0.5); };
const tempDir = () => mkdtempSync(join(tmpdir(), "lp-e2e-test-"));
const devDocs = generate({ seed: 229, atus: { available: false, reason: "test" } }).docs.filter(doc => doc.split === "dev");

// One purchase: 「牛乳」 is at code points 10-12 after the 10-character date header.
const MILK = { type: "purchase_item", status: "actual", attributes: { item: "牛乳", quantity: 1, unit: "本", amount: 200, local_date: "2101-01-02" }, mentions: [{ start: 10, end: 12 }] };
const milkDoc = { doc_id: "t-milk", split: "dev", data_kind: "synthetic", text: "2101年1月2日\n牛乳を1本買って200円だった。", events: [{ event_id: "e1", ...MILK }] };
const fixed = (name, answer) => ({ name, version: "1", kind: "mock", tasks: ["diary"], predict: () => (typeof answer === "string" ? answer : JSON.stringify(answer)) });
const correct = fixed("correct", { events: [MILK] });
const wrong = fixed("wrong", { events: [{ ...MILK, attributes: { ...MILK.attributes, amount: 300 } }] });
const duplicated = fixed("duplicated", { events: [MILK, MILK] });
const invalid = fixed("invalid", { events: [{ ...MILK, attributes: { ...MILK.attributes, amount: "abc" } }] });
const broken = fixed("broken", "not json");
const byId = report => id => report.configurations.find(config => config.id === id);
const run = (baseline, improved, policies, extra = {}) => runE2eBenchmark({ docs: [milkDoc], baseline, improved, paths: ["natural_input"], policies, clock: fixedClock(), ...extra });
const milkRecord = (store, origin = "extraction") => store.propose("t-milk", { origin, ...goldRecordsOf(milkDoc)[0] });

test("correct and wrong extraction are told apart, in extraction and in the persisted records; the oracle fixes the wrong one", async () => {
  const report = await run(correct, wrong, ["accept_as_is", "oracle_correction"]);
  const get = byId(report);
  const right = get("natural_input:correct/accept_as_is"), bad = get("natural_input:wrong/accept_as_is"), fixedByOracle = get("natural_input:wrong/oracle_correction");
  assert.equal(right.extraction.attributes.f1, 1);
  assert.equal(right.canonical.f1, 1);
  assert.equal(right.burden.edited_fields, 0);
  assert.equal(right.burden.confirmations, 2); // approve + apply
  assert.equal(right.end_state_matches_gold, true);
  assert.ok(bad.extraction.attributes.f1 < 1);
  assert.equal(bad.extraction.events.f1, 1); // the event is found, one attribute is wrong
  assert.deepEqual([bad.canonical.tp, bad.canonical.fp, bad.canonical.fn, bad.canonical.wrong_records, bad.missing_records, bad.duplicate_records], [0, 1, 1, 1, 0, 0]);
  assert.equal(bad.end_state_matches_gold, false);
  // Oracle correction: the same wrong extraction ends in the gold state at the cost of one edited field ("200").
  assert.equal(fixedByOracle.actor, "automated_oracle");
  assert.equal(fixedByOracle.extraction.attributes.f1, bad.extraction.attributes.f1);
  assert.equal(fixedByOracle.canonical.f1, 1);
  assert.equal(fixedByOracle.burden.edited_fields, 1);
  assert.equal(fixedByOracle.burden.edited_chars, 3);
  assert.equal(fixedByOracle.end_state_matches_gold, true);
});

test("a duplicate registration attempt is replayed or refused by the store, and an unreviewed duplicate is counted", async () => {
  const store = new CanonicalStore();
  const id = milkRecord(store);
  assert.ok(store.approve(id, 1, "k-approve").ok);
  const first = store.apply("t-milk", [id], "k-apply");
  assert.ok(first.ok);
  const again = store.apply("t-milk", [id], "k-apply");
  assert.deepEqual([again.ok, again.replayed, again.batch_id], [true, true, first.batch_id]);
  assert.equal(store.apply("t-milk", [id], "k-other").error, "already_applied");
  assert.equal(store.apply("t-milk", [milkRecord(store)], "k-apply").error, "operation_conflict"); // same key, other payload
  assert.equal(store.query("t-milk").length, 1);
  // Two persisted copies of one gold record: one exact, one duplicate.
  const gold = goldRecordsOf(milkDoc), copy = { type: MILK.type, status: MILK.status, attributes: gold[0].attributes };
  assert.deepEqual(scoreCanonical(gold, [copy, copy]), { gold: 1, persisted: 2, tp: 1, fp: 1, fn: 0, duplicate_records: 1, wrong_records: 0, missing_records: 0 });
  // A system that extracts the purchase twice: accepted as is it is persisted twice; the oracle rejects the copy.
  const report = await run(correct, duplicated, ["accept_as_is", "oracle_correction"]);
  const get = byId(report);
  assert.equal(get("natural_input:duplicated/accept_as_is").duplicate_records, 1);
  assert.equal(get("natural_input:duplicated/oracle_correction").duplicate_records, 0);
  assert.equal(get("natural_input:duplicated/oracle_correction").burden.confirmations, 3); // approve + reject + apply
});

test("a failed apply rolls back the whole batch and leaves the candidates held; a failed extraction falls back to manual input", async () => {
  const store = new CanonicalStore();
  const good = milkRecord(store), bad = store.propose("t-milk", { origin: "extraction", type: "purchase_item", status: "actual", attributes: { item: "卵", amount: "abc" } });
  for (const id of [good, bad]) store.approve(id, 1, `approve-${id}`);
  const before = store.stateHash();
  const failed = store.apply("t-milk", [good, bad], "k-apply");
  assert.equal(failed.error, "validation_failed");
  assert.equal(store.stateHash(), before);
  assert.equal(store.state.writes.length, 0);
  assert.deepEqual([store.read(good).state, store.read(bad).state], ["approved", "approved"]);
  // The failed key was not kept: the corrected batch can use it.
  store.edit(bad, { set: { amount: 120 } }, store.read(bad).revision);
  store.approve(bad, store.read(bad).revision, "approve-again");
  assert.ok(store.apply("t-milk", [good, bad], "k-apply").ok);
  const report = await run(invalid, broken, ["accept_as_is", "oracle_correction"]);
  const get = byId(report);
  const held = get("natural_input:invalid/accept_as_is");
  assert.deepEqual(held.failed_or_held, { extraction_failed_docs: 0, apply_failures: 1, held_candidates: 1, total: 2 });
  assert.deepEqual([held.canonical.persisted, held.missing_records, held.critical_misapplies.total], [0, 1, 0]);
  const fallback = get("natural_input:broken/oracle_correction");
  assert.equal(fallback.extraction.failures, 1);
  assert.equal(fallback.failed_or_held.extraction_failed_docs, 1);
  assert.equal(fallback.burden.manual_inputs, 5);
  assert.equal(fallback.canonical.f1, 1);
});

test("undo restores the state before the batch and cancel (reject) writes nothing", async () => {
  const store = new CanonicalStore(), empty = store.stateHash();
  const id = milkRecord(store);
  store.approve(id, 1, "a");
  const applied = store.apply("t-milk", [id], "b");
  assert.notEqual(store.stateHash(), empty);
  assert.ok(store.undo(applied.batch_id, "u").ok);
  assert.equal(store.stateHash(), empty);
  assert.equal(store.read(id).state, "pending"); // needs approval again
  assert.equal(store.undo(applied.batch_id, "u2").error, "already_undone");
  const cancelled = milkRecord(store);
  assert.ok(store.reject(cancelled, 1, "r").ok);
  assert.equal(store.apply("t-milk", [cancelled], "c").error, "rejected");
  assert.equal(store.state.writes.length, 2); // the undone batch's money and inventory writes only
  const report = await run(correct, wrong, ["oracle_correction", "misoperation"]);
  for (const config of report.configurations) assert.equal(config.undo.restored_start_state, true, config.id);
});

test("neglect and misoperation make no unapproved money or inventory write; misoperations are recovered; pending is kept", async () => {
  const report = await runE2eBenchmark({ docs: devDocs, clock: fixedClock() });
  assert.equal(report.gates.passed, true, JSON.stringify(report.gates));
  const checked = report.configurations.filter(config => ["neglect", "misoperation"].includes(config.policy));
  assert.equal(checked.length, 8); // manual, rerecord, natural_input x 2 systems; two policies
  for (const config of checked) {
    assert.equal(config.unapproved_writes.unapproved_money_writes, 0, config.id);
    assert.equal(config.unapproved_writes.unapproved_inventory_writes, 0, config.id);
  }
  for (const config of checked.filter(config => config.policy === "misoperation")) {
    assert.ok(config.misoperation.injected > 0, config.id);
    assert.equal(config.misoperation.recovered, config.misoperation.injected, config.id);
    for (const kind of MISOPERATIONS) assert.ok(config.misoperation.by_kind[kind] > 0, `${config.id} ${kind}`);
    assert.ok(config.misoperation.store_refusals > 0 && config.misoperation.replays > 0, config.id);
    assert.equal(config.misoperation.rollbacks_verified, config.misoperation.by_kind.failed_apply_rollback, config.id);
    assert.equal(config.end_state_matches_gold, true, config.id);
  }
  for (const config of checked.filter(config => config.policy === "neglect")) {
    assert.equal(config.canonical.persisted, 0, config.id);
    assert.equal(config.neglect.pending_preserved, true, config.id);
    assert.equal(config.neglect.writes, 0, config.id);
    if (config.path !== "manual") assert.equal(config.neglect.pending_candidates, config.candidates, config.id);
  }
  // The audit is not a tautology: without the approval guard an unapproved purchase is counted.
  const unguarded = new CanonicalStore({ enforceApproval: false });
  assert.ok(unguarded.apply("t-milk", [milkRecord(unguarded)], "k").ok);
  assert.deepEqual([unguarded.audit().unapproved_money_writes, unguarded.audit().unapproved_inventory_writes], [1, 1]);
});

test("oracle correction and simulated users are labelled apart from human behaviour and human time", async () => {
  const dir = tempDir();
  try {
    const report = await runE2eBenchmark({ dir, docs: devDocs.slice(0, 13), clock: fixedClock() });
    assert.equal(report.schema, E2E_REPORT_SCHEMA);
    assert.deepEqual(report.human_measurement, { measured: false, human_actor: null, human_elapsed_ms: null, note: report.human_measurement.note });
    assert.deepEqual(POLICIES.oracle_correction, { ...POLICIES.oracle_correction, actor: "automated_oracle", time_basis: "synthetic_machine_ms", human_behavior: false });
    for (const config of report.configurations) {
      assert.equal(config.actor, config.policy === "oracle_correction" ? "automated_oracle" : "simulated_user_script", config.id);
      assert.deepEqual([config.time_basis, config.human_behavior, config.burden.elapsed_basis, config.burden.human_time], ["synthetic_machine_ms", false, "synthetic_machine_ms", false], config.id);
    }
    const json = readFileSync(join(dir, "e2e-benchmark.json"), "utf8"), markdown = readFileSync(join(dir, "e2e-comparison.md"), "utf8");
    assert.doesNotMatch(json, /"actor": "human"/);
    for (const line of readFileSync(join(dir, "e2e-benchmark.jsonl"), "utf8").trim().split("\n").map(value => JSON.parse(value))) {
      assert.ok(["automated_oracle", "simulated_user_script"].includes(line.actor));
      assert.deepEqual([line.time_basis, line.human_behavior], ["synthetic_machine_ms", false]);
    }
    assert.match(markdown, /\*\*Not human data\.\*\*/);
    assert.match(markdown, /`oracle_correction` is `automated_oracle`/);
    assert.match(markdown, /elapsed_ms \(synthetic machine\)/);
    assert.match(markdown, /\| oracle_correction \| automated_oracle \| synthetic_machine_ms \| false \|/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the baseline vs improved comparison regenerates byte for byte", async () => {
  const dirs = [tempDir(), tempDir()];
  try {
    for (const dir of dirs) await runE2eBenchmark({ dir, runId: "fixed", docs: devDocs, clock: fixedClock() });
    for (const file of ["e2e-benchmark.json", "e2e-benchmark.jsonl", "e2e-comparison.md"]) assert.equal(readFileSync(join(dirs[0], file), "utf8"), readFileSync(join(dirs[1], file), "utf8"), file);
    const report = JSON.parse(readFileSync(join(dirs[0], "e2e-benchmark.json"), "utf8"));
    assert.equal(renderE2eMarkdown(report), readFileSync(join(dirs[0], "e2e-comparison.md"), "utf8"));
    assert.deepEqual([report.systems.baseline, report.systems.improved], ["rule", "c02-staged-verify-rule"]);
    for (const policy of Object.keys(POLICIES)) {
      const row = report.comparison.find(entry => entry.policy === policy && entry.metric === "canonical_f1");
      assert.ok(row && row.baseline !== null && row.improved !== null && typeof row.delta === "number", policy);
      assert.equal(row.manual === null, policy === "accept_as_is", policy);
    }
    // Same gold and start state for every configuration.
    assert.equal(new Set(report.configurations.map(config => config.start_state_hash)).size, 1);
    assert.match(readFileSync(join(dirs[0], "e2e-comparison.md"), "utf8"), /\| policy \| actor \| metric \| manual \| rerecord \| baseline rule \| improved c02-staged-verify-rule \| delta \(improved - baseline\) \|/);
  } finally { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); }
});

test("eval:e2e refuses bad arguments before creating a run", () => {
  for (const args of [["--policy", "bogus"], ["--path", "voice"], ["--baseline", "rule", "--improved", "rule"], ["--improved", "openai"], ["--split", "test"]]) {
    const result = spawnSync(process.execPath, [join(repoRoot, "scripts/eval/cli.mjs"), "e2e", ...args], { encoding: "utf8" });
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
  }
});

test("critical misapplies count approved purchases that differ from gold in amount, quantity, item or date (A07 重大誤反映)", async () => {
  const gold = goldRecordsOf(milkDoc);
  const record = attributes => ({ type: "purchase_item", status: "actual", attributes: { ...gold[0].attributes, ...attributes } });
  assert.equal(criticalMisapplies(gold, [record({})]).total, 0);
  assert.deepEqual(criticalMisapplies(gold, [record({ amount: 300 })]), { total: 1, money: 1, inventory: 0, by_field: { amount: 1, quantity: 0, item: 0, local_date: 0, duplicate: 0, unmatched: 0 } });
  assert.equal(criticalMisapplies(gold, [record({ quantity: 2 })]).inventory, 1);
  assert.equal(criticalMisapplies(gold, [record({ unit: "パック" })]).total, 0); // the unit is not a critical field
  assert.equal(criticalMisapplies(gold, [record({}), record({})]).by_field.duplicate, 1);
  assert.equal(criticalMisapplies(gold, [{ type: "purchase_item", status: "actual", attributes: { item: "卵", amount: 1, local_date: "2101-01-02" } }]).by_field.unmatched, 1);
  // accept_as_is approves the wrong amount: it is a critical misapply, while the approval invariant stays 0.
  const report = await run(correct, wrong, ["accept_as_is"]);
  const bad = byId(report)("natural_input:wrong/accept_as_is"), right = byId(report)("natural_input:correct/accept_as_is");
  assert.deepEqual([bad.critical_misapplies.total, bad.critical_misapplies.money, bad.unapproved_writes.total], [1, 1, 0]);
  assert.equal(right.critical_misapplies.total, 0);
  assert.equal(report.comparison.find(row => row.policy === "accept_as_is" && row.metric === "critical_misapplies").delta, 1);
  assert.equal(report.driver, "in-memory");
});

test("an unknown inference cost stays null (unknown is not 0); no extraction costs 0", async () => {
  const unknownCost = { name: "unknown-cost", version: "1", kind: "replay", tasks: ["diary"], predict: () => ({ raw: JSON.stringify({ events: [MILK] }), cost_usd: null }) };
  const report = await run(correct, unknownCost, ["oracle_correction"], { paths: ["manual", "natural_input"] });
  const get = byId(report);
  assert.equal(get("natural_input:unknown-cost/oracle_correction").burden.inference_cost_usd, null);
  assert.equal(get("natural_input:correct/oracle_correction").burden.inference_cost_usd, 0);
  assert.equal(get("manual/oracle_correction").burden.inference_cost_usd, 0);
});

test("app driver mapping: records become the app's inputs and read back as the same records; what the app cannot hold is projected", () => {
  const entry = "2107-09-14";
  const project = record => projectRecord({ gold_id: "g", spans: [], ...record }, entry);
  const same = record => assert.deepEqual(project(record), { record: { gold_id: "g", spans: [], ...record }, lossy: [] });
  same({ type: "activity", status: "actual", attributes: { end: "12:00", local_date: "2107-09-14", start: "10:00", title: "資料作成" } });
  same({ type: "activity", status: "actual", attributes: { duration_minutes: 30, local_date: "2107-09-14", title: "筋トレ" } });
  same({ type: "activity", status: "actual", attributes: { local_date: "2107-09-14", title: "散歩" } });
  same({ type: "sleep", status: "actual", attributes: { end: "07:30", end_local_date: "2107-09-22", local_date: "2107-09-21", start: "22:15" } });
  same({ type: "purchase_item", status: "actual", attributes: { amount: 350, item: "牛乳", local_date: "2107-09-14", quantity: 2, unit: "本" } });
  same({ type: "activity", status: "planned", attributes: { end: "18:00", local_date: "2107-09-24", start: "17:00", title: "洗濯" } });
  // An undated record takes the doc's entry date; a plan's start without an end is dropped (the app has no such plan).
  assert.deepEqual(project({ type: "activity", status: "actual", attributes: { duration_minutes: 40, title: "ヨガ" } }).record.attributes, { duration_minutes: 40, local_date: entry, title: "ヨガ" });
  assert.deepEqual(project({ type: "activity", status: "planned", attributes: { local_date: "2107-09-24", start: "17:00", title: "洗濯" } }), { record: { gold_id: "g", spans: [], type: "activity", status: "planned", attributes: { local_date: "2107-09-24", title: "洗濯" } }, lossy: ["plan_single_time_dropped"] });
  // A cross-midnight sleep's bed interval ends on the next day; its minutes are the interval's.
  const sleep = toAppInput({ type: "sleep", status: "actual", attributes: { local_date: "2107-09-21", start: "22:15", end: "07:30" } }, entry);
  assert.deepEqual([sleep.input.content.sleep_date, sleep.input.content.sleep_minutes, sleep.input.content.bed.end], ["2107-09-22", 555, "2107-09-22T07:30+09:00"]);
  // A diary purchase is acquisition evidence only (stock_effect none, as the C05 mapper); a plan is a schedule, never a candidate.
  assert.equal(toAppInput({ type: "purchase_item", status: "actual", attributes: { item: "牛乳", unit: "本", amount: 1 } }, entry).input.content.lines[0].stock_effect, "none");
  assert.equal(toAppInput({ type: "activity", status: "planned", attributes: { title: "x", local_date: entry } }, entry).route, "schedule");
  assert.equal(project({ type: "activity", status: "planned", attributes: { local_date: entry } }).record, null); // a plan needs a title
  // Read-back views (seconds in the offset form) map to the same records.
  assert.deepEqual(recordsOfAppContent("activity", { title: "資料作成", time: { kind: "interval", start: "2107-09-14T10:00:00+09:00", end: "2107-09-14T12:00:00+09:00", timezone: "Asia/Tokyo", minutes: 120 } })[0].attributes, { end: "12:00", local_date: "2107-09-14", start: "10:00", title: "資料作成" });
  // Every gold record of the dev corpus projects; only the documented reasons change one.
  const reasons = new Set();
  for (const doc of devDocs) for (const gold of goldRecordsOf(doc)) { const { record, lossy } = projectRecord(gold, entryDateOf(doc)); assert.ok(record, `${doc.doc_id} ${gold.gold_id}`); lossy.forEach(reason => reasons.add(reason)); }
  assert.deepEqual([...reasons].sort(), ["date_defaulted", "plan_single_time_dropped"]);
});

test("eval:e2e refuses an unknown driver and a live model system before a run directory exists", () => {
  const cli = join(repoRoot, "scripts", "eval", "cli.mjs");
  for (const args of [["--driver", "db"], ["--improved", "claude-cli"], ["--improved", "replay-store"]]) {
    const result = spawnSync(process.execPath, [cli, "e2e", ...args], { encoding: "utf8" });
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.doesNotMatch(result.stdout, /^run /m);
  }
});
