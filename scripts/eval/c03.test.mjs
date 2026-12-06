// #230 C03: the app diary resolver in eval:ie (scripts/eval/ie/c03.mjs). Run with `node --test scripts/eval/c03.test.mjs`.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { budget } from "./adapters/contract.mjs";
import { fromIeOutput } from "./ie/c02.mjs";
import { C03_RESOLVER_VERSION, maskRelativeDates } from "./ie/c03.mjs";
import { modelSystems } from "./ie/models.mjs";
import { c02Totals } from "./ie/run.mjs";
import { DEFAULT_SYSTEMS, SYSTEMS, goldOutput, predictAll } from "./ie/systems.mjs";
import { generate } from "./scenarios/generate.mjs";
import { importAppTs } from "./ts/import.mjs";

const allSynthetic = generate({ seed: 229, atus: { available: false, reason: "test" } }).docs;
const devItems = allSynthetic.filter(doc => doc.split === "dev").map(doc => ({ doc_id: doc.doc_id, text: doc.text, gold: doc, external_inference: "allowed" }));
const valItems = allSynthetic.filter(doc => doc.split === "validation").map(doc => ({ doc_id: doc.doc_id, text: doc.text, gold: doc, external_inference: "allowed" }));
const local = { LIFEPILOT_EVAL_OPENAI_BASE_URL: "http://127.0.0.1:8080/v1", LIFEPILOT_EVAL_OPENAI_MODEL: "local-model" };
const answer = content => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }) });

test("C03 systems are opt-in and carry the app resolver version", async () => {
  assert.deepEqual(DEFAULT_SYSTEMS, ["oracle", "empty", "rule"]);
  for (const name of ["c03-oracle", "c03-rule", "c02-oracle-masked", "c03-oracle-masked"]) assert.ok(SYSTEMS[name]?.optIn, name);
  const mod = await importAppTs("src/lp2/diary-resolution.ts");
  assert.equal(C03_RESOLVER_VERSION, mod.diaryResolverVersion);
  assert.match(SYSTEMS["c03-oracle"].version, /^c03-1\+diary-resolution\/v1\+c02-/);
});

test("c03-oracle preserves 100% of gold on synthetic dev and validation (no derived attributes leak)", async () => {
  for (const items of [devItems, valItems]) {
    const lines = await predictAll(SYSTEMS["c03-oracle"], "diary", items);
    assert.equal(lines.length, items.length);
    for (const [at, line] of lines.entries()) {
      assert.equal(line.error, null, line.doc_id);
      const expected = goldOutput("diary", items[at]);
      assert.deepEqual(JSON.parse(line.raw), { relations: [], ...expected }, line.doc_id);
      assert.equal(line.c02.c03.version, C03_RESOLVER_VERSION);
    }
  }
});

test("c03-oracle-masked restores 100% of masked relative dates while c02-oracle-masked misses them", async () => {
  for (const [label, items] of [["dev", devItems], ["validation", valItems]]) {
    const maskedCount = items.reduce((sum, item) => sum + maskRelativeDates(fromIeOutput(item.text, goldOutput("diary", item))).masked, 0);
    assert.ok(maskedCount > 0, `${label} should have masked relative dates`);
    const c02Lines = await predictAll(SYSTEMS["c02-oracle-masked"], "diary", items);
    const c03Lines = await predictAll(SYSTEMS["c03-oracle-masked"], "diary", items);
    const c02TotalsSummary = c02Totals(c02Lines);
    const c03TotalsSummary = c02Totals(c03Lines);
    assert.equal(c02TotalsSummary.dropped["attribute:unknown"], maskedCount, `${label} c02-oracle-masked drops all masked dates`);
    assert.equal(c03TotalsSummary.dropped["attribute:unknown"] ?? 0, 0, `${label} c03-oracle-masked drops 0`);
    assert.equal(c03TotalsSummary.c03.statuses.resolved, maskedCount, `${label} c03 resolves every masked date`);
    for (const [at, line] of c03Lines.entries()) {
      assert.equal(line.error, null, line.doc_id);
      assert.deepEqual(JSON.parse(line.raw), { relations: [], ...goldOutput("diary", items[at]) }, line.doc_id);
    }
  }
});

test("c03-rule produces identical ie-output to c02-rule", async () => {
  const c02Lines = await predictAll(SYSTEMS["c02-rule"], "diary", devItems);
  const c03Lines = await predictAll(SYSTEMS["c03-rule"], "diary", devItems);
  c03Lines.forEach((line, at) => {
    assert.deepEqual(JSON.parse(line.raw), JSON.parse(c02Lines[at].raw), line.doc_id);
    assert.equal(line.c02.c03.version, C03_RESOLVER_VERSION);
  });
});

test("c03-replay-store replays a c02-openai recording with zero network calls and aggregates c02.c03 totals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c03-"));
  try {
    const store = join(dir, "store.jsonl");
    const sent = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      sent.push(body);
      const text = body.messages[1].content.match(/<diary>([\s\S]*)<\/diary>$/)[1];
      const { extract } = await import("./ie/rule.mjs");
      return answer(JSON.stringify(fromIeOutput(text, extract(text))));
    };
    const limits = budget({ maxRequests: 100 });
    const live = modelSystems(["c02-openai"], { record: store }, { env: local, limits, fetchImpl });
    const [first] = devItems;
    const liveLines = await predictAll(live.systems[0], "diary", [first]);
    live.finish();
    assert.ok(existsSync(store));
    assert.equal(sent.length, 1);

    const replay = modelSystems(["c03-replay-store"], { "replay-store": store }, { env: {} });
    assert.equal(replay.systems[0].name, "c03-replay-store");
    assert.equal(replay.systems[0].kind, "replay");
    const replayed = await predictAll(replay.systems[0], "diary", [first]);
    assert.equal(sent.length, 1, "replay sends nothing");
    assert.equal(replayed[0].error, null);
    assert.equal(replayed[0].raw, liveLines[0].raw);
    assert.equal(replayed[0].c02.c03.version, C03_RESOLVER_VERSION);
    const totals = c02Totals(replayed);
    assert.equal(totals.c03.resolved, 1);
    assert.equal(totals.c03.version, C03_RESOLVER_VERSION);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
