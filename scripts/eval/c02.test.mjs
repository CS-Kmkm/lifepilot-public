// #230 C02: the app diary extractor in eval:ie (scripts/eval/ie/c02.mjs). Run with `node --test scripts/eval/c02.test.mjs`.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { budget } from "./adapters/contract.mjs";
import { C02_PROMPT_VERSION, evalSource, fromIeOutput, toIeOutput } from "./ie/c02.mjs";
import { importAppTs } from "./ts/import.mjs";
import { modelSystems } from "./ie/models.mjs";
import { c02Totals } from "./ie/run.mjs";
import { DEFAULT_SYSTEMS, SYSTEMS, goldOutput, predictAll } from "./ie/systems.mjs";
import { generate } from "./scenarios/generate.mjs";

const docs = generate({ seed: 229, atus: { available: false, reason: "test" } }).docs.filter(doc => doc.split === "dev");
const items = docs.map(doc => ({ doc_id: doc.doc_id, text: doc.text, gold: doc, external_inference: "allowed" }));
const local = { LIFEPILOT_EVAL_OPENAI_BASE_URL: "http://127.0.0.1:8080/v1", LIFEPILOT_EVAL_OPENAI_MODEL: "local-model" };
const answer = content => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }) });

test("C02 systems are opt-in: a default eval:ie run keeps the Phase 1 systems", () => {
  assert.deepEqual(DEFAULT_SYSTEMS, ["oracle", "empty", "rule"]);
  for (const name of ["c02-oracle", "c02-rule", "short-text-rule"]) assert.ok(SYSTEMS[name]?.optIn, name);
});

test("the mapping to ie-output/v2 counts everything it cannot carry", () => {
  const span = { start: 0, end: 1, quote: "x" };
  const event = (id, type, extra = {}) => ({ id, classification: { type }, factuality: "occurred", actor: "author", qualifiers: [], evidence: [span], attributes: [], relations: [], ...extra });
  const { output, dropped } = toIeOutput({ events: [
    event("a", "purchase", { attributes: [
      { name: "item", certainty: "explicit", value: "牛乳", evidence: [span] },
      { name: "store", certainty: "explicit", value: "駅前", evidence: [span] },
      { name: "amount", certainty: "unknown", value: null, evidence: [] },
      { name: "quantity", certainty: "inferred", value: 1, evidence: [span] },
    ] }),
    event("b", "meal", { relations: [{ type: "uses", target_id: "a", evidence: [span] }] }),
    event("c", "activity", { relations: [{ type: "uses", target_id: "a", evidence: [span] }] }),
    event("d", "activity", { actor: "other" }),
    event("e", "activity", { factuality: "uncertain" }),
    event("f", "activity", { qualifiers: ["superseded"] }),
    event("g", "activity", { factuality: "not_occurred" }),
    { ...event("h", "unsupported"), classification: { type: "unsupported", label: "通院", reason: "対象外" } },
  ] });
  assert.deepEqual(output.events.map(item => [item.type, item.status]), [["purchase_item", "actual"], ["activity", "actual"], ["activity", "negated"]]);
  assert.deepEqual(output.events[0].attributes, { item: "牛乳", quantity: 1 });
  assert.deepEqual(output.relations, [{ type: "uses", head: 1, tail: 0 }]);
  assert.deepEqual(dropped, {
    "attribute:purchase_item.store": 1, "attribute:unknown": 1, inferred_values: 1, "event:type_meal": 1, "event:actor_other": 1,
    "event:factuality_uncertain": 1, "event:qualifier_superseded": 1, "event:type_unsupported": 1, "relation:uses_unmapped_event": 1,
  });
});

test("gold put through the C01 answer, the extractor and the mapping comes back unchanged", async () => {
  const lines = await predictAll(SYSTEMS["c02-oracle"], "diary", items);
  assert.equal(lines.length, 78);
  for (const [at, line] of lines.entries()) {
    assert.equal(line.error, null, line.doc_id);
    const expected = goldOutput("diary", items[at]);
    assert.deepEqual(JSON.parse(line.raw), { relations: [], ...expected }, line.doc_id);
    assert.deepEqual(line.c02.dropped, {}, line.doc_id);
  }
  // The rule baseline through the same pipeline answers exactly what it answers on its own.
  const rule = await predictAll(SYSTEMS["c02-rule"], "diary", items);
  const own = await predictAll(SYSTEMS.rule, "diary", items);
  rule.forEach((line, at) => assert.deepEqual(JSON.parse(line.raw), JSON.parse(own[at].raw), line.doc_id));
  assert.deepEqual(c02Totals(rule), { docs: 78, extracted: 78, failed: 0, chunks: 78, events: rule.reduce((sum, line) => sum + JSON.parse(line.raw).events.length, 0), issues: {}, dropped: {}, failures: {} });
});

test("c02-<model>: chunked calls through the adapter are recorded, replayed without sending, and failures stay typed lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c02-"));
  try {
    const store = join(dir, "store.jsonl");
    const sent = [];
    // A loopback stand-in that answers the C01 form of the rule baseline for whatever chunk it is sent.
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      sent.push(body);
      const text = body.messages[1].content.match(/<diary>([\s\S]*)<\/diary>$/)[1];
      const { extract } = await import("./ie/rule.mjs");
      return answer(JSON.stringify(fromIeOutput(text, extract(text))));
    };
    const limits = budget({ maxRequests: 100 });
    const live = modelSystems(["c02-openai"], { record: store }, { env: local, limits, fetchImpl });
    assert.equal(live.systems[0].name, "c02-openai");
    const [first] = items;
    const lines = await predictAll(live.systems[0], "diary", [first]);
    assert.equal(lines[0].error, null);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].messages[0].content.includes("抽出器"), true);
    assert.deepEqual(lines[0].tokens, { input: 100, output: 20 });
    assert.equal(limits.state.requests, 1);
    live.finish();
    assert.ok(existsSync(store));
    const replay = modelSystems(["c02-replay-store"], { "replay-store": store }, { env: {} });
    assert.equal(replay.systems[0].kind, "replay");
    const replayed = await predictAll(replay.systems[0], "diary", [first, items[1]]);
    assert.equal(replayed[0].raw, lines[0].raw);
    // No recording for the second document: a typed failure, kept in the denominator with its c02 record.
    assert.equal(replayed[1].error.kind, "unavailable");
    assert.equal(replayed[1].c02.status, "failed");
    assert.equal(sent.length, 1, "replay sends nothing");
    // A non-JSON answer is a schema error of the document, not an empty success.
    const garbage = modelSystems(["c02-openai"], {}, { env: local, fetchImpl: async () => answer("了解しました") });
    const [bad] = await predictAll(garbage.systems[0], "diary", [first]);
    assert.equal(bad.error.kind, "schema_error");
    assert.equal(bad.raw, null);
    // Subscription CLIs still need --allow-external.
    assert.match(modelSystems(["c02-claude-cli"], {}, { env: {} }).unevaluated[0].reason, /allow-external/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the C02 system version carries the app prompt version", async () => {
  assert.equal(C02_PROMPT_VERSION, (await importAppTs("src/lp2/diary-extraction.ts")).diaryExtractionPromptVersion);
  assert.match(SYSTEMS["c02-rule"].version, /diary-extraction\/v2/);
});

test("each document gets a stable UUID-shaped source", () => {
  assert.equal(evalSource("a").id, evalSource("a").id);
  assert.notEqual(evalSource("a").id, evalSource("b").id);
  assert.match(evalSource("a").id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});
