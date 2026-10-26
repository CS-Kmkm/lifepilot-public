import { describe, expect, it } from "vitest";
import { inputWords, likeSubstring, normalizeText, wordAlternatives } from "./normalize";

describe("#102 candidate text normalization", () => {
  it("applies NFKC and lowercase", () => {
    expect(normalizeText("５ｋｍ")).toBe("5km");
    expect(normalizeText("ｶﾚｰうどん")).toBe("カレーうどん");
    expect(normalizeText("ABC Ｄ")).toBe("abc d");
  });
  it("splits the normalized input on whitespace, full-width spaces included", () => {
    expect(inputWords("資料 グラフ")).toEqual(["資料", "グラフ"]);
    expect(inputWords("  論点　整理\t ")).toEqual(["論点", "整理"]);
    expect(inputWords("膝の痛み")).toEqual(["膝の痛み"]);
    expect(inputWords("   ")).toEqual([]);
  });
  it("gives a word equal to one side of the alias pair the other side as an alternative", () => {
    expect(wordAlternatives("珈琲")).toEqual(["珈琲", "コーヒー"]);
    expect(wordAlternatives("コーヒー")).toEqual(["コーヒー", "珈琲"]);
    expect(wordAlternatives(inputWords("ｺｰﾋｰ")[0])).toEqual(["コーヒー", "珈琲"]);
    expect(wordAlternatives("珈琲豆")).toEqual(["珈琲豆"]);
  });
  it("escapes LIKE wildcards and the escape character", () => {
    expect(likeSubstring("ごみ")).toBe("%ごみ%");
    expect(likeSubstring("100%_a\\b")).toBe("%100\\%\\_a\\\\b%");
  });
});
