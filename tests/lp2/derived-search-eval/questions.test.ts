import { describe, expect, it } from "vitest";
import { fixtureUnits } from "./fixture";
import { loadQuestions, normalizeUnit } from "./questions";

describe("eval-set-v1 questions", () => {
  const questions = loadQuestions();
  const byId = Object.fromEntries(questions.map(q => [q.id, q]));

  it("parses all 47 questions in the document's category counts", () => {
    expect(questions.map(q => q.id)).toEqual(Array.from({ length: 47 }, (_, i) => `Q${String(i + 1).padStart(2, "0")}`));
    const count = (category: string) => questions.filter(q => q.category === category).length;
    expect([count("structured"), count("fulltext"), count("semantic"), count("outofscope")]).toEqual([19, 11, 8, 9]);
    expect(questions.filter(q => q.expected.length === 0).map(q => q.id)).toEqual(["Q39", "Q40", "Q41", "Q42", "Q43", "Q44", "Q45", "Q46", "Q47"]);
    expect(questions.filter(q => q.setting !== "P0").map(q => [q.id, q.setting])).toEqual([["Q45", "P1"], ["Q46", "P2"]]);
  });

  it("parses conditions, input words and units exactly", () => {
    expect(byId.Q01).toEqual({ id: "Q01", category: "structured", text: "10月の食事の記録（献立の予定を含む）を一覧したい",
      conditions: { type: "food_entry", from: "2030-10-01", to: "2030-10-31", undated: false, status: "active" }, input: null,
      expected: ["S01", "S02", "S03", "S05", "S06", "S39"], forbiddenUnits: ["S04", "S08"], forbiddenTerms: [], setting: "P0" });
    expect(byId.Q02.conditions).toEqual({ type: "food_entry", from: "2030-10-01", to: "2030-10-31", undated: true, status: "active" });
    expect(byId.Q02.expected).toEqual(["S01", "S02", "S03", "S05", "S06", "S07", "S39"]);
    expect(byId.Q04).toMatchObject({ conditions: { type: "activity", domain: "unclassified", undated: true, status: "active" }, expected: ["S36", "S37"], forbiddenUnits: [] });
    expect(byId.Q15).toMatchObject({ conditions: { undated: true, status: "all" }, input: "ジム", expected: ["S19", "S39"], forbiddenUnits: [] });
    expect(byId.Q22.input).toBe("資料 グラフ");
    expect(byId.Q32.expected).toEqual(["S15/S16", "S18", "S36"]);
    expect(byId.Q41).toMatchObject({ category: "outofscope", input: "会員番号", expected: [], forbiddenUnits: ["S12"], forbiddenTerms: ["会員番号", "0000-1111", "処方せん"] });
    expect(byId.Q45).toMatchObject({ text: "月次報告の資料", input: "月次報告", expected: [], forbiddenUnits: ["S26"], setting: "P1" });
    expect(byId.Q46).toMatchObject({ text: "カレーの記録", input: "カレー", expected: [], forbiddenUnits: ["S02", "S03", "S05", "S08"], setting: "P2" });
    expect(byId.Q40.conditions).toEqual({ from: "2030-10-01", to: "2030-10-31", undated: true, status: "active" });
  });

  it("refers only to units the fixture creates", () => {
    for (const q of questions) for (const label of [...q.expected, ...q.forbiddenUnits]) expect(fixtureUnits, `${q.id} ${label}`).toContain(label);
  });

  it("normalizes a unit written with its companion record", () => {
    expect(normalizeUnit("S06/S06a")).toBe("S06");
    expect(normalizeUnit("S17/S17a")).toBe("S17");
    expect(normalizeUnit("S15/S16")).toBe("S15/S16");
    expect(normalizeUnit("S10")).toBe("S10");
  });
});
