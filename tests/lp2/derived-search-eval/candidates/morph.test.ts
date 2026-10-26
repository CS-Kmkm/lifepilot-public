import { beforeAll, describe, expect, it } from "vitest";
import { contentTokens, kuromojiVersion, loadTokenizer, quoteLexeme, tsqueryText, type Tokenizer } from "./morph";

describe("#102 morph-v1 tokens and tsquery (no database)", () => {
  let t: Tokenizer;
  beforeAll(async () => { t = await loadTokenizer(); }, 60_000);

  it("uses kuromoji 0.1.2 and loads the tokenizer once", async () => {
    expect(kuromojiVersion).toBe("0.1.2");
    expect(await loadTokenizer()).toBe(t);
  });
  it("keeps 名詞, 動詞, 形容詞 and 副詞 as basic forms and drops particles, auxiliaries and symbols", () => {
    expect(contentTokens(t, "膝が痛んだ")).toEqual(["膝", "痛む"]);
    expect(contentTokens(t, "膝の痛み")).toEqual(["膝", "痛み"]);
    expect(contentTokens(t, "とても辛かった。")).toEqual(["とても", "辛い"]);
  });
  it("normalizes with NFKC and lowercase before analysis and removes duplicates", () => {
    expect(contentTokens(t, "ｶﾚｰ と カレー")).toEqual(["カレー"]);
    expect(contentTokens(t, "５ＫＭ")).toEqual(contentTokens(t, "5km"));
  });
  it("uses the surface when the basic form is *", () => {
    const unknown = t.tokenize("ｚｚｑｘ".normalize("NFKC")).find(m => m.basic_form === "*");
    expect(unknown).toBeDefined();
    expect(contentTokens(t, "ｚｚｑｘ")).toContain(unknown!.surface_form);
  });
  it("quotes lexemes so no token is read as tsquery syntax", () => {
    expect(quoteLexeme("ごみ")).toBe("'ごみ'");
    expect(quoteLexeme("it's")).toBe("'it''s'");
    expect(quoteLexeme("a\\b & !c:*")).toBe("'a\\\\b & !c:*'");
  });
  it("ANDs the words' tokens, ORs an alias alternative, ignores words without tokens", () => {
    const fake = (text: string) => ({ 資料: ["資料"], グラフ: ["グラフ"], 膝の痛み: ["膝", "痛み"], 珈琲: ["珈琲"], コーヒー: ["コーヒー"], の: [] as string[] })[text] ?? [text];
    expect(tsqueryText("資料 グラフ", fake)).toBe("('資料') & ('グラフ')");
    expect(tsqueryText("膝の痛み", fake)).toBe("('膝' & '痛み')");
    expect(tsqueryText("珈琲", fake)).toBe("(('珈琲') | ('コーヒー'))");
    expect(tsqueryText("の 資料", fake)).toBe("('資料')");
    expect(tsqueryText("の", fake)).toBeNull();
    expect(tsqueryText("   ", fake)).toBeNull();
  });
  it("builds the query from the real tokenizer", () => {
    const tokens = (text: string) => contentTokens(t, text);
    expect(tsqueryText("珈琲", tokens)).toBe("(('珈琲') | ('コーヒー'))");
    expect(tsqueryText("袖 ほつれ", tokens)).toBe(`(${tokens("袖").map(quoteLexeme).join(" & ")}) & (${tokens("ほつれ").map(quoteLexeme).join(" & ")})`);
  });
});
