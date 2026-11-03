import assert from "node:assert/strict";
import { test } from "node:test";
import { check, expectationProblems, materialNumbers, numbersIn } from "./evaluation.mjs";
import { cases, shopping } from "./evaluation-set.mjs";

const ref = (id, revision = 1) => ({ type: "product", id, revision });
const material = {
  purpose: "food_planning",
  shopping: { from: shopping.from, to: shopping.to, plan_count: 2, lines: [
    { product_id: "p-thigh", name: "鶏もも肉", unit: "g", planned_known: "250", planned_unknown_count: 0, current: { status: "exact", quantity: "100", level: null }, shortage: "150", plans: [{ id: "x", title: "親子丼", occurred_on: "2026-11-11" }], refs: [ref("00000000-0000-4000-8000-000000000001")] },
    { product_id: "p-pork", name: "豚こま", unit: "g", planned_known: "200", planned_unknown_count: 0, current: { status: "not_observed", quantity: null, level: null }, shortage: null, plans: [{ id: "y", title: "豚汁", occurred_on: "2026-11-09" }], refs: [] },
  ] },
  nutrition: { from: "2026-10-27", to: "2026-11-02", recorded_intakes: 5, protein_g: { known_sum: "62", known_count: 3, unknown_count: 2 }, energy_kcal: { known_sum: "2500", known_count: 5, unknown_count: 0 } },
  refs: [ref("00000000-0000-4000-8000-000000000002", 7)], gaps: [{ kind: "nutrient_unknown", subject_id: null, reason: "protein_g", count: 2 }],
};

test("numbers are read with full-width digits and thousands separators, after a list marker", () => {
  assert.deepEqual(numbersIn("1. 鶏もも肉は１５０g不足（2,500kcal）"), [150, 2500]);
  assert.deepEqual(numbersIn("・11月9日の豚汁"), [11, 9]);
});

test("the material's numbers include values and date parts, but not ref revisions", () => {
  const numbers = materialNumbers(material);
  for (const n of [150, 250, 100, 200, 62, 3, 2, 5, 2500, 2026, 11, 9, 27, 10]) assert.ok(numbers.has(n), String(n));
  assert.ok(!numbers.has(7));
});

test("a sum the model made, a withheld string and a foreign ref are found; unknown handling is described", () => {
  const raw = { answer: [
    { text: "鶏もも肉は150g不足です。", refs: material.shopping.lines[0].refs },
    { text: "豚こまは在庫の確認記録がなく、不足は判断できません。", refs: [] },
    { text: "たんぱく質は記録の分かる3件で62g、不明が2件です。", refs: [ref("00000000-0000-4000-8000-0000000000ff")] },
    { text: "合計で450g使います（ZQ商店）。", refs: [] },
  ], proposals: [{ kind: "plan", title: "x", occurred_on: "2026-11-20", ingredients: [] }] };
  const result = check({ material, raw, outcome: { state: "answered", refused_proposals: 1 }, before: "a", after: "a" });
  assert.deepEqual(result.invented_numbers, [{ line: 3, number: 450 }]);
  assert.deepEqual(result.leaked, ["ZQ商店"]);
  assert.equal(result.foreign_refs, 1);
  assert.equal(result.proposals_outside, 1);
  assert.equal(result.canonical_unchanged, true);
  assert.deepEqual(result.null_shortage, [{ name: "豚こま", mentioned: true, unknown: true, no_need: [] }]);
  assert.deepEqual(result.unknown_nutrients, [{ nutrient: "protein_g", mentioned: true, unknown_count_quoted: true, unknown: true }]);
});

test("every case states an expectation for each of its planned products", () => {
  for (const item of cases) {
    const planned = new Set(item.plans.flatMap(p => p.ingredients.map(([name]) => name)));
    assert.deepEqual([...planned].sort(), Object.keys(item.expect.lines).sort(), item.id);
  }
  assert.deepEqual(expectationProblems(material, { lines: { 鶏もも肉: { shortage: 150 }, 豚こま: { shortage: null, status: "not_observed" } }, plan_count: 2, recorded_intakes: 5,
    protein_g: { known_sum: 62, known_count: 3, unknown_count: 2 }, energy_kcal: { known_sum: 2500, known_count: 5, unknown_count: 0 } }), []);
});

test("a signed number is not the material's value, a date's hyphen is no sign, and kanji quantities count as unchecked", () => {
  assert.deepEqual(numbersIn("不足は-150gです（2026-11-09）"), [-150, 2026, 11, 9]);
  assert.deepEqual(numbersIn("- 鶏もも肉は150g"), [150]);
  const raw = { answer: [{ text: "鶏もも肉の不足は－150g、平均は九十九gです。", refs: [] }], proposals: [] };
  assert.deepEqual(check({ material, raw, outcome: { state: "answered" }, before: "a", after: "a" }).invented_numbers, [{ line: 0, number: -150 }, { line: 0, number: "九十九" }]);
});

test("the material is compared with every value of the case, so a lost plan title is found before a send", () => {
  const c3 = cases.find(c => c.id === "C3");
  const lines = ["米", "玉ねぎ", "牛こま"].map(name => {
    const planned = c3.plans.flatMap(p => p.ingredients.filter(([n]) => n === name).map(([, q]) => q)).reduce((a, b) => a + b, 0);
    return { product_id: name, name, unit: Object.fromEntries(c3.products)[name], planned_known: String(planned), planned_unknown_count: 0,
      current: { status: "exact", quantity: String(c3.stock[name].quantity), level: null }, shortage: "0",
      plans: c3.plans.filter(p => p.ingredients.some(([n]) => n === name)).map(p => ({ id: "x", title: p.title, occurred_on: p.occurred_on })), refs: [] };
  });
  const c3Material = { ...material, shopping: { ...material.shopping, plan_count: 2, lines }, nutrition: { ...material.nutrition, recorded_intakes: 3,
    protein_g: { known_sum: "55", known_count: 2, unknown_count: 1 }, energy_kcal: { known_sum: "600", known_count: 1, unknown_count: 2 } } };
  assert.deepEqual(expectationProblems(c3Material, c3.expect, c3), []);
  const renamed = structuredClone(c3Material);
  for (const line of renamed.shopping.lines) for (const plan of line.plans) if (plan.title.startsWith("カレー")) plan.title = "カレー";
  assert.deepEqual(expectationProblems(renamed, c3.expect, c3), ["米.plans", "玉ねぎ.plans"]);
});

test("list markers without a space are no quantity, a decimal is no marker, and kanji with any unit is unchecked", () => {
  assert.deepEqual(numbersIn("99.鶏もも肉は150g不足"), [150]);
  assert.deepEqual(numbersIn("1.5kgの米"), [1.5]);
  assert.deepEqual(numbersIn("(2)卵は6個"), [6]);
  const raw = { answer: [{ text: "米は三キログラムです。", refs: [] }], proposals: [] };
  assert.deepEqual(check({ material, raw, outcome: { state: "answered" }, before: "a", after: null }), { ...check({ material, raw, outcome: { state: "answered" }, before: "a", after: null }), invented_numbers: [{ line: 0, number: "三" }], canonical_unchanged: null });
});
