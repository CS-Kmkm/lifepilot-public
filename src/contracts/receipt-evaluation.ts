/** Offline evaluation only: synthetic cases establish invariants, never OCR accuracy. */
export interface EvaluationRow { name: string; amount: number | null; product_id?: string | null; quantity?: number | null; unit?: string; }
export interface EvaluationReceipt { date: string | null; total: number | null; items: EvaluationRow[]; }
export interface ReceiptEvaluationCase {
  id: string; ground_truth: EvaluationReceipt; extracted: EvaluationReceipt;
  suggestions?: { index: number; product_id: string; quantity?: number | null; unit?: string }[];
  correction?: { seconds: number; actions: number };
}
const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, "").toLocaleLowerCase("ja-JP");
const rate = (n: number, d: number) => d ? n / d : null;
export function evaluateReceipts(cases: ReceiptEvaluationCase[]) {
  let rows = 0, matchedNames = 0, matchedAmounts = 0, knownAmountRows = 0, extraRows = 0, unknownAmountGuesses = 0, stockErrors = 0, manualQuantityRows = 0, stockProposals = 0, dates = 0, totals = 0, eligible = 0, suggestions = 0, correctSuggestions = 0, falsePositives = 0, correctConversions = 0, conversions = 0, corrected = 0, seconds = 0, actions = 0;
  const ids = new Set<string>();
  for (const c of cases) {
    if (!c.id || ids.has(c.id)) throw new Error("Evaluation case IDs must be unique and nonempty");
    ids.add(c.id);
    if (c.correction && (!Number.isFinite(c.correction.seconds) || c.correction.seconds < 0 || !Number.isInteger(c.correction.actions) || c.correction.actions < 0)) throw new Error("Correction timing/actions must be nonnegative");
    dates += Number(c.ground_truth.date !== null && c.ground_truth.date === c.extracted.date);
    totals += Number(c.ground_truth.total !== null && c.ground_truth.total === c.extracted.total);
    // Row order is explicit: missing/extra/reordered rows count as mismatches, never guessed alignments.
    rows += Math.max(c.ground_truth.items.length, c.extracted.items.length);
    extraRows += Math.max(c.extracted.items.length - c.ground_truth.items.length, 0);
    unknownAmountGuesses += c.extracted.items.filter((item, index) => item.amount !== null && c.ground_truth.items[index]?.amount == null).length;
    c.ground_truth.items.forEach((expected, index) => {
      const actual = c.extracted.items[index];
      knownAmountRows += Number(expected.amount !== null);
      matchedNames += Number(!!actual && normalize(expected.name) === normalize(actual.name));
      matchedAmounts += Number(!!actual && expected.amount !== null && expected.amount === actual.amount);
      eligible += Number(!!expected.product_id);
    });
    const seen = new Set<number>();
    for (const suggested of c.suggestions ?? []) {
      if (!Number.isInteger(suggested.index) || suggested.index < 0 || !suggested.product_id || seen.has(suggested.index)) throw new Error("Suggestions require one nonnegative row index and product ID per row");
      seen.add(suggested.index); suggestions++;
      const expected = c.ground_truth.items[suggested.index];
      const correct = !!expected?.product_id && expected.product_id === suggested.product_id;
      correctSuggestions += Number(correct); falsePositives += Number(!correct);
      // Unknown quantity is an abstention for manual review, never a proposed stock mutation.
      if (suggested.quantity == null) { manualQuantityRows++; continue; }
      stockProposals++;
      const safeStock = correct && expected.quantity != null && expected.quantity === suggested.quantity && !!expected.unit && expected.unit === suggested.unit;
      stockErrors += Number(!safeStock);
      conversions++;
      correctConversions += Number(safeStock);
    }
    if (c.correction) { corrected++; seconds += c.correction.seconds; actions += c.correction.actions; }
  }
  return {
    cases: cases.length, rows, row_alignment: "position" as const,
    extraction: { name_match_rate: rate(matchedNames, rows), known_amount_rows: knownAmountRows, extra_rows: extraRows, unknown_amount_guesses: unknownAmountGuesses, known_amount_match_rate: rate(matchedAmounts, knownAmountRows), date_match_rate: rate(dates, cases.length), total_match_rate: rate(totals, cases.length) },
    inventory: { suggestions, eligible_rows: eligible, correct_suggestions: correctSuggestions, false_positives: falsePositives, suggestion_match_rate: rate(correctSuggestions, suggestions), false_positive_rate: rate(falsePositives, suggestions), stock_proposals: stockProposals, manual_quantity_rows: manualQuantityRows, proposed_stock_errors: stockErrors, proposed_stock_error_rate: rate(stockErrors, stockProposals), eligible_match_rate: rate(correctSuggestions, eligible), quantity_unit_match_rate: rate(correctConversions, conversions) },
    correction: { measured_cases: corrected, total_seconds: seconds, total_actions: actions, mean_seconds: rate(seconds, corrected), mean_actions: rate(actions, corrected) },
  };
}
