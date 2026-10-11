import { expect, it } from "vitest";
import { evaluateReceipts, type ReceiptEvaluationCase } from "../src/contracts/receipt-evaluation";
const sample: ReceiptEvaluationCase = { id: "synthetic", ground_truth: { date: "2026-10-08", total: 200, items: [{ name: " MILK ", amount: 100, product_id: "milk", quantity: 1, unit: "L" }, { name: "discount", amount: -10, product_id: null }] }, extracted: { date: null, total: 200, items: [{ name: "milk", amount: 100 }, { name: "discount", amount: null }, { name: "extra", amount: 10 }] }, suggestions: [{ index: 0, product_id: "milk", quantity: 1000, unit: "g" }, { index: 1, product_id: "milk" }], correction: { seconds: 12, actions: 3 } };
it("counts extra rows, unknown amounts, false product suggestions and unsafe conversions", () => {
  expect(evaluateReceipts([sample])).toMatchObject({ rows: 3, extraction: { name_match_rate: 2 / 3, known_amount_match_rate: 0.5, known_amount_rows: 2, extra_rows: 1, unknown_amount_guesses: 1, date_match_rate: 0, total_match_rate: 1 }, inventory: { false_positives: 1, false_positive_rate: 0.5, proposed_stock_error_rate: 1, proposed_stock_errors: 1, stock_proposals: 1, manual_quantity_rows: 1, eligible_match_rate: 1, quantity_unit_match_rate: 0 }, correction: { measured_cases: 1, mean_seconds: 12, mean_actions: 3 } });
});
it("does not report invented accuracy or timing when no evidence is available", () => {
  expect(evaluateReceipts([])).toMatchObject({ extraction: { name_match_rate: null }, inventory: { false_positive_rate: null }, correction: { mean_seconds: null } });
  expect(() => evaluateReceipts([sample, sample])).toThrow("unique");
  expect(() => evaluateReceipts([{ ...sample, correction: { seconds: -1, actions: 0 } }])).toThrow("nonnegative");
  expect(() => evaluateReceipts([{ ...sample, suggestions: [sample.suggestions![0], sample.suggestions![0]] }])).toThrow("one nonnegative");
});

it("treats a correct product with unknown quantity as safe abstention for manual review", () => {
  const result = evaluateReceipts([{ ...sample, suggestions: [{ index: 0, product_id: "milk", quantity: null, unit: "L" }] }]);
  expect(result.inventory).toMatchObject({ correct_suggestions: 1, false_positives: 0, manual_quantity_rows: 1, stock_proposals: 0, proposed_stock_errors: 0, proposed_stock_error_rate: null, quantity_unit_match_rate: null });
});
