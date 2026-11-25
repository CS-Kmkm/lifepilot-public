import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHALLENGE_PEOPLE, CHALLENGE_PERSONAS, CHALLENGE_PHENOMENA, CHALLENGE_POOL, challengeDocs } from "./ie/challenge.mjs";
import { extract } from "./ie/rule.mjs";
import { DEV_SPLITS, FINAL_SPLITS, resolveSplits, runIe } from "./ie/run.mjs";
import { PREDICTION_SCHEMA, SYSTEMS, goldOutput, predictAll, readReplay, visibleInput } from "./ie/systems.mjs";
import { POOLS } from "./scenarios/diary.mjs";
import { generate } from "./scenarios/generate.mjs";
import { canonicalJson } from "./scenarios/util.mjs";

const noAtus = { available: false, reason: "not in this test", days: [] };
const spansOf = event => [...event.mentions, ...Object.values(event.evidence).flat(), ...(event.corrections ?? []).flatMap(c => c.evidence)];

test("challenge docs are deterministic, in their own split and pool, with valid spans", () => {
  const docs = challengeDocs(229);
  assert.equal(canonicalJson(challengeDocs(229)), canonicalJson(docs));
  assert.equal(docs.length, CHALLENGE_PERSONAS.length * CHALLENGE_PHENOMENA.length);
  for (const doc of docs) {
    assert.equal(doc.split, "challenge");
    assert.equal(doc.template_pool, "challenge");
    for (const event of doc.events) for (const span of spansOf(event)) assert.ok(span.start >= 0 && span.end <= doc.text.length && span.start < span.end, doc.doc_id);
    for (const event of doc.events) for (const key of ["title", "item"]) if (key in event.attributes) assert.equal(doc.text.slice(event.evidence[key][0].start, event.evidence[key][0].end), event.attributes[key]);
    for (const d of doc.distractors ?? []) { assert.ok(doc.text.slice(d.span.start, d.span.end).includes(d.anchor)); assert.ok(!doc.events.some(e => (e.attributes.title ?? e.attributes.item) === d.anchor && e.status === "actual"), "the other person's thing is not a gold event"); }
  }
  assert.ok(docs.some(doc => doc.events.some(e => e.status === "negated" && e.type === "purchase_item")));
  assert.ok(docs.some(doc => doc.events.some(e => e.status === "planned")));
  assert.equal(docs.filter(doc => doc.distractors).length, 2 * CHALLENGE_PERSONAS.length);
});

test("the challenge wording shares no frame with the dev/validation/test pools", () => {
  const frames = pool => Object.values(pool).filter(value => typeof value === "string").flatMap(frame => frame.split(/\{\w+\}/)).map(part => part.trim()).filter(part => part.length >= 2);
  const others = new Set(POOLS.flatMap(frames));
  const shared = frames(CHALLENGE_POOL).filter(part => others.has(part));
  assert.deepEqual(shared, []);
  for (const sentence of CHALLENGE_POOL.filler) assert.ok(!POOLS.some(pool => pool.filler.includes(sentence)));
  // The other-person wording of the splits (#240) names no person the challenge split uses.
  assert.deepEqual(POOLS.flatMap(pool => pool.people).filter(person => CHALLENGE_PEOPLE.includes(person)), []);
});

test("A03 docs are unchanged by the challenge split (no challenge doc in generate)", () => {
  const { docs } = generate({ seed: 229, atus: noAtus });
  assert.ok(docs.every(doc => ["dev", "validation", "test"].includes(doc.split)));
});

test("held-out splits need --final, and --final scores only test and challenge", () => {
  assert.deepEqual(resolveSplits(), DEV_SPLITS);
  assert.deepEqual(resolveSplits({ final: true }), FINAL_SPLITS);
  assert.deepEqual(resolveSplits({ split: "dev" }), ["dev"]);
  assert.throws(() => resolveSplits({ split: "test" }), /held out/);
  assert.throws(() => resolveSplits({ split: ["dev", "challenge"] }), /held out/);
  assert.throws(() => resolveSplits({ final: true, split: "dev" }), /--final scores only/);
  assert.throws(() => resolveSplits({ split: "train" }), /unknown split/);
});

test("the rule baseline reads dev wording and does not guess unknown sentences", () => {
  const dev = generate({ seed: 229, atus: noAtus }).docs.filter(doc => doc.split === "dev" && doc.phenomena[0] === "basic");
  for (const doc of dev) assert.equal(extract(doc.text).events.length, doc.events.length, doc.doc_id);
  assert.deepEqual(extract("2101/4/1\nジョギング、30分間。").events, []);
  const sleep = extract("2101年4月1日\n23時に寝て、翌朝6時半に起きた。").events[0];
  assert.deepEqual(sleep.attributes, { start: "23:00", end: "06:30", local_date: "2101-04-01", end_local_date: "2101-04-02" });
});

test("#248: the rule baseline skips another person's actions, links uses, and returns ATUS sleep as sleep", () => {
  const other = extract("2107年10月1日\n姉が英語の勉強をやっていた。15時半から17時15分まで読書をした。父が納豆を買って帰ってきた。");
  assert.deepEqual(other.events.map(event => event.attributes.title ?? event.attributes.item), ["読書"]);
  const linked = extract("2107年10月4日\n牛乳を1本買って290円だった。少し眠い。その牛乳で料理をした。");
  assert.deepEqual(linked.events.map(event => [event.type, event.attributes.title ?? event.attributes.item]), [["purchase_item", "牛乳"], ["activity", "料理"]]);
  assert.deepEqual(linked.relations, [{ type: "uses", head: 1, tail: 0 }]);
  const sleep = extract("2025年1月31日\n22時半から7時10分まで睡眠をした。").events[0];
  assert.equal(sleep.type, "sleep");
  assert.deepEqual(sleep.attributes, { start: "22:30", end: "07:10", local_date: "2025-01-31" });
});

test("systems see no gold except the oracle, and a throwing system yields a typed error line", async () => {
  const item = { doc_id: "d1", text: "x", gold: { events: [] } };
  assert.equal(visibleInput(SYSTEMS.rule, item).gold, undefined);
  assert.equal(visibleInput(SYSTEMS.oracle, item).gold, item.gold);
  const failing = { name: "f", version: "1", kind: "mock", predict: () => { throw Object.assign(new Error("slow"), { kind: "timeout" }); } };
  const [line] = await predictAll(failing, "diary", [item]);
  assert.equal(line.schema, PREDICTION_SCHEMA);
  assert.deepEqual(line.error, { kind: "timeout", message: "slow" });
  assert.equal(line.raw, null);
  assert.equal(line.cost_usd, null);
  assert.deepEqual(JSON.parse((await predictAll(SYSTEMS.empty, "massive", [item]))[0].raw), { slots: [] });
  const receipt = { header: Object.fromEntries(["store_name", "store_address", "receipt_id", "date", "time", "total_amount", "tax_amount"].map(k => [k, { value: k === "store_address" ? null : "v" }])), line_items: [{ item_name: { value: "a" }, item_price: { value: "¥1" }, item_quantity: { value: null } }] };
  assert.deepEqual(goldOutput("receipt", { gold: receipt }).line_items, [{ item_name: "a", item_price: "¥1", item_quantity: null }]);
});

test("replay files are checked line by line", () => {
  const dir = mkdtempSync(join(tmpdir(), "ie-replay-"));
  try {
    const good = join(dir, "good.jsonl"), bad = join(dir, "bad.jsonl");
    writeFileSync(good, `${JSON.stringify({ schema: PREDICTION_SCHEMA, task: "diary", doc_id: "d1", system: { name: "m" }, raw: "{}" })}\n`);
    writeFileSync(bad, `${JSON.stringify({ task: "diary", doc_id: "d1" })}\n`);
    assert.equal(readReplay(good).diary.length, 1);
    assert.throws(() => readReplay(bad), /bad\.jsonl:1/);
    const line = (name, doc) => JSON.stringify({ schema: PREDICTION_SCHEMA, task: "diary", doc_id: doc, system: { name }, raw: "{}" });
    for (const [file, text, pattern] of [["path.jsonl", `${line("../x", "d1")}\n`, /system\.name/], ["two.jsonl", `${line("a", "d1")}\n${line("b", "d2")}\n`, /second system/]]) {
      writeFileSync(join(dir, file), text);
      assert.throws(() => readReplay(join(dir, file)), pattern);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A stand-in for `lpeval ie score`: records what it was given and writes the minimal score shape. */
function fakeScorer(calls) {
  const prf = { micro: { f1: 1 } };
  return async ({ task, gold, predictions, out, details }) => {
    calls.push({ task, gold, details, golds: readFileSync(gold, "utf8").split("\n").filter(Boolean).length, predictions: readFileSync(predictions, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) });
    writeFileSync(out, JSON.stringify({ predictions: { unknown_count: 0 }, series: { "synthetic/x": { docs: 1, outcomes: { ok: 1 }, events: prf, events_strict: prf, attributes: prf, exact: prf } } }));
    if (details) writeFileSync(details, "");
    return 0;
  };
}

test("runIe scores dev+validation with details, reports unavailable public data and keeps series apart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ie-run-"));
  try {
    const calls = [];
    const report = await runIe({ dir, seed: 229, atus: noAtus, dataDir: join(dir, "no-data"), scorer: fakeScorer(calls) });
    assert.deepEqual(report.splits, DEV_SPLITS);
    assert.equal(report.independence.claimed, false);
    assert.deepEqual(report.unavailable.map(u => u.task), ["receipt", "massive"]);
    assert.deepEqual(calls.map(call => call.predictions[0].system.name), ["oracle", "empty", "rule"]);
    assert.equal(calls[0].golds, 117); // 6 dev + 3 validation personas x 13 phenomena; no ATUS here
    assert.ok(calls.every(call => call.details && call.gold.startsWith(join(dir, "ie"))));
    assert.ok(existsSync(join(dir, "ie-report.json")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a final run scores test+challenge and leaves no gold, predictions or details behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ie-final-"));
  try {
    const calls = [];
    const cleanups = [];
    const report = await runIe({ dir, seed: 229, atus: noAtus, dataDir: join(dir, "no-data"), final: true, tasks: ["diary"], systems: ["empty"], scorer: fakeScorer(calls), registerCleanup: cleanup => cleanups.push(cleanup) });
    assert.equal(cleanups.length, 1, "an interrupted final run still removes its temporary gold");
    assert.deepEqual(report.splits, FINAL_SPLITS);
    assert.equal(calls[0].golds, 39 + 12);
    assert.equal(calls[0].details, null);
    assert.ok(!existsSync(calls[0].gold), "the final gold is removed after scoring");
    assert.deepEqual(readdirSync(dir), ["ie-report.json"]);
    assert.match(report.details, /omitted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a replay named like a mock does not overwrite the mock's files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ie-replay-run-"));
  try {
    const calls = [];
    const replay = { diary: [{ schema: PREDICTION_SCHEMA, task: "diary", doc_id: "syn-P01-basic", system: { name: "oracle", version: "x" }, raw: "{}" }], path: "r.jsonl" };
    const report = await runIe({ dir, seed: 229, atus: noAtus, dataDir: dir, tasks: ["diary"], systems: ["oracle"], replay, scorer: fakeScorer(calls) });
    assert.deepEqual(calls.map(call => call.predictions.length), [117, 1]);
    assert.ok(existsSync(join(dir, "ie", "predictions-diary-oracle.jsonl")) && existsSync(join(dir, "ie", "predictions-diary-replay-oracle.jsonl")));
    assert.equal(report.results[1].system.kind, "replay");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a scorer failure fails the run (harness error, not a low score)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ie-fail-"));
  try {
    await assert.rejects(runIe({ dir, seed: 229, atus: noAtus, dataDir: dir, tasks: ["diary"], systems: ["empty"], scorer: async () => 2 }), /scorer exited 2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
