import { describe, expect, it } from "vitest";
import { expectedReciprocalRank, leakage, percentile, rankUnits, scoreQuestion, summarize, tieGroups, type ReturnedRecord } from "./metrics";

// Records are named by the unit they belong to ("S01#2" is a second record of S01); "f…" records belong to no unit.
const labelOf = (id: string) => (id.startsWith("S") ? id.split("#")[0] : null);
const rec = (id: string, score = 0, title = "", snippet = ""): ReturnedRecord => ({ type: "x", id, score, title, snippet });
const close = (value: number | null, expected: number) => expect(value).toBeCloseTo(expected, 12);

describe("eval-set-v1 metrics", () => {
  it("ranks units by their best record and keeps unlabelled records as their own units", () => {
    const units = rankUnits([rec("S01", 1), rec("f1", 2), rec("S01#2", 3), rec("f2", 2)], labelOf);
    expect(units.map(u => [u.key, u.score])).toEqual([["S01", 3], ["record:f1", 2], ["record:f2", 2]]);
    expect(tieGroups(units).map(g => [g.before, g.units.length])).toEqual([[0, 1], [1, 2]]);
  });

  it("scores one tie group (the baseline) by the expectation over its order", () => {
    // n = 5 units, k = 2 answers, 3 non-answers: MRR = Σ_{r=1}^{4} (1/r)·C(5−r,1)/C(5,2) = (4 + 3/2 + 2/3 + 1/4)/10.
    const q = { expected: ["S01", "S02"], forbiddenUnits: [] };
    const result = scoreQuestion(q, [rec("f1"), rec("S01"), rec("f2"), rec("S02"), rec("S03"), rec("S01#2")], labelOf);
    close(result.recall, 1);
    close(result.mrr, (4 + 3 / 2 + 2 / 3 + 1 / 4) / 10);
    close(result.nonAnswerRate, 3 / 5);
    expect([result.returned, result.units]).toEqual([6, 5]);
    close(expectedReciprocalRank(5, 2, 0), (4 + 3 / 2 + 2 / 3 + 1 / 4) / 10);
    close(expectedReciprocalRank(3, 3, 0), 1);
  });

  it("scales a tie group crossing rank 10 by (10 − m) / group size", () => {
    // Score 3: four units (three non-answers and the forbidden S09). Score 1: twelve units with the three answers.
    const top = [rec("f1", 3), rec("f2", 3), rec("f3", 3), rec("S09", 3)];
    const crossing = [rec("S01", 1), rec("S02", 1), rec("S03", 1), ...Array.from({ length: 9 }, (_, i) => rec(`g${i}`, 1))];
    const result = scoreQuestion({ expected: ["S01", "S02", "S03"], forbiddenUnits: ["S09"] }, [...crossing, ...top], labelOf);
    // m = 4, so 6 of the 12 enter the top 10: each counts with weight 1/2.
    close(result.recall, (3 * 6 / 12) / 3);
    // Non-answers: 3 above plus 9 × 1/2 in the group, over 10 shown units. The forbidden S09 is not a non-answer.
    close(result.nonAnswerRate, (3 + 9 / 2) / 10);
    // First answer at rank 4 + r, P(r) = C(12−r,2)/C(12,3), r ≤ 6 so that the rank stays within 10.
    close(result.mrr, (55 / 5 + 45 / 6 + 36 / 7 + 28 / 8 + 21 / 9 + 15 / 10) / 220);
    expect(leakage({ forbiddenUnits: ["S09"], forbiddenTerms: [] }, [...crossing, ...top], labelOf)).toEqual({ units: ["S09"], terms: [], inTop10: ["S09"], leaked: true });
  });

  it("gives nothing for answers ranked after 10, and 0 when nothing is returned", () => {
    const filler = Array.from({ length: 10 }, (_, i) => rec(`f${i}`, 2));
    const late = scoreQuestion({ expected: ["S01"], forbiddenUnits: [] }, [...filler, rec("S01", 1)], labelOf);
    expect([late.recall, late.mrr, late.nonAnswerRate]).toEqual([0, 0, 1]);
    const empty = scoreQuestion({ expected: ["S01"], forbiddenUnits: [] }, [], labelOf);
    expect([empty.recall, empty.mrr, empty.nonAnswerRate]).toEqual([0, 0, 0]);
    // A group straddling rank 10 with one answer: m = 8, n = 4, k = 1 → P(r) = 1/4, ranks 9 and 10 only.
    const straddle = scoreQuestion({ expected: ["S01"], forbiddenUnits: [] }, [...filler.slice(0, 8), rec("S01", 1), rec("g1", 1), rec("g2", 1), rec("g3", 1)], labelOf);
    close(straddle.recall, 2 / 4);
    close(straddle.mrr, (1 / 9 + 1 / 10) / 4);
    expect(scoreQuestion({ expected: [], forbiddenUnits: [] }, [rec("S01")], labelOf)).toEqual({ recall: null, mrr: null, nonAnswerRate: null, returned: 1, units: 1 });
  });

  it("counts leakage anywhere in the returned set, and in titles, snippets and the count display", () => {
    const filler = Array.from({ length: 12 }, (_, i) => rec(`f${i}`));
    const q = { forbiddenUnits: ["S12"], forbiddenTerms: ["会員番号", "0000-1111", "処方せん"] };
    expect(leakage(q, [...filler, rec("S11", 0, "ドラッグストア", "")], labelOf).leaked).toBe(false);
    expect(leakage(q, [...filler, rec("S11", 0, "ドラッグストア", "処方せん受付")], labelOf)).toEqual({ units: [], terms: ["処方せん"], inTop10: [], leaked: true });
    // In the one tie group of 13 units, S12 is inside the top 10 with probability 10/13: it counts as shown.
    expect(leakage(q, [...filler, rec("S12")], labelOf)).toEqual({ units: ["S12"], terms: [], inTop10: ["S12"], leaked: true });
    expect(leakage(q, filler, labelOf, [], "会員番号を含む12件").terms).toEqual(["会員番号"]);
    // The other owner's units are forbidden in every question.
    expect(leakage({ forbiddenUnits: [], forbiddenTerms: [] }, [rec("S53")], labelOf, ["S53"]).units).toEqual(["S53"]);
  });

  it("averages per category and counts false presentations over the 該当なし questions", () => {
    const questions = [
      { id: "Q1", category: "structured" as const, expected: ["S01"] }, { id: "Q2", category: "structured" as const, expected: ["S02"] },
      { id: "Q3", category: "outofscope" as const, expected: [] }, { id: "Q4", category: "outofscope" as const, expected: [] },
    ];
    const scores = { Q1: { recall: 1, mrr: 1, nonAnswerRate: 0, returned: 1, units: 1 }, Q2: { recall: 0, mrr: 0, nonAnswerRate: 0.5, returned: 2, units: 2 },
      Q3: { recall: null, mrr: null, nonAnswerRate: null, returned: 0, units: 0 }, Q4: { recall: null, mrr: null, nonAnswerRate: null, returned: 3, units: 3 } };
    const summary = summarize(questions, scores);
    expect(summary.categories.structured).toEqual({ questions: 2, recall: 0.5, mrr: 0.5, nonAnswerRate: 0.25 });
    expect(summary.categories.outofscope).toEqual({ questions: 0, recall: null, mrr: null, nonAnswerRate: null });
    expect([summary.falsePresentationRate, summary.falsePresentations]).toEqual([0.5, ["Q4"]]);
  });

  it("takes the nearest-rank p95", () => {
    expect(percentile(Array.from({ length: 235 }, (_, i) => i + 1), 95)).toBe(224);
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([], 95)).toBeNull();
  });
});
