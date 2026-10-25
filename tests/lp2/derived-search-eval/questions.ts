import { readFileSync } from "node:fs";

// The 47 questions of eval-set-v1, parsed from the evaluation document (the single source; never copied here).
export const evalSetDocUrl = new URL("../../../docs/refactoring/derived-search-eval-set-20261023.md", import.meta.url);

export type Category = "structured" | "fulltext" | "semantic" | "outofscope";
export type Setting = "P0" | "P1" | "P2";
export interface QuestionConditions { type?: string; domain?: string; from?: string; to?: string; undated: boolean; status: "active" | "cancelled" | "all" }
export interface Question {
  id: string; category: Category;
  /** The question sentence without its 【P1】/【P2】 setting tag. */
  text: string;
  conditions: QuestionConditions;
  /** The raw 入力語 cell (spaces kept; the baseline gives it as one q), or null for —. */
  input: string | null;
  /** Expected unit labels; empty for 該当なし. */
  expected: string[];
  forbiddenUnits: string[];
  /** Words that must not appear in any returned title or snippet (「…」 in the 禁止結果 cell). */
  forbiddenTerms: string[];
  setting: Setting;
}

const categories: Record<string, Category> = { 構造化: "structured", 全文: "fulltext", 意味: "semantic", 対象外: "outofscope" };
const unitToken = /S\d{2}[a-z]?(?:\/S\d{2}[a-z]?)?/g;

/** A unit written with its companion (S06/S06a) is the unit S06; S15/S16 is itself one unit label. */
export function normalizeUnit(token: string) {
  const [first, second] = token.split("/");
  return second !== undefined && second.startsWith(first) ? first : token;
}

function parseConditions(cell: string): QuestionConditions {
  const conditions: QuestionConditions = { undated: true, status: "active" };
  if (cell === "—") return conditions;
  for (const part of cell.split("、").map(p => p.trim())) {
    const period = /^(\d{4}-\d{2}-\d{2})〜(\d{4}-\d{2}-\d{2})$/.exec(part);
    if (period) { conditions.from = period[1]; conditions.to = period[2]; continue; }
    const pair = /^(type|domain|status|undated)=(\S+)$/.exec(part);
    if (!pair) throw new Error(`unknown condition: ${part}`);
    const [, key, value] = pair;
    if (key === "type") conditions.type = value;
    else if (key === "domain") conditions.domain = value;
    else if (key === "undated") { if (value !== "true" && value !== "false") throw new Error(`bad undated: ${value}`); conditions.undated = value === "true"; }
    else { if (value !== "active" && value !== "cancelled" && value !== "all") throw new Error(`bad status: ${value}`); conditions.status = value; }
  }
  return conditions;
}

export function parseQuestions(doc: string): Question[] {
  return doc.split(/\r?\n/).filter(line => /^\| Q\d{2} \|/.test(line)).map(line => {
    const cells = line.split("|").slice(1, -1).map(cell => cell.trim());
    const [id, categoryLabel, rawText, conditionCell, inputCell, expectedCell, forbiddenCell] = cells;
    const category = categories[categoryLabel];
    if (!category) throw new Error(`${id}: unknown category ${categoryLabel}`);
    const tag = /^【(P[12])】/.exec(rawText);
    const expected = expectedCell === "該当なし" ? [] : expectedCell.split("、").map(token => {
      if (!new RegExp(`^${unitToken.source}$`).test(token.trim())) throw new Error(`${id}: bad expected unit ${token}`);
      return normalizeUnit(token.trim());
    });
    return {
      id, category, text: tag ? rawText.slice(tag[0].length) : rawText, conditions: parseConditions(conditionCell),
      input: inputCell === "—" ? null : inputCell, expected,
      forbiddenUnits: forbiddenCell === "—" ? [] : (forbiddenCell.match(unitToken) ?? []).map(normalizeUnit),
      forbiddenTerms: [...forbiddenCell.matchAll(/「([^」]+)」/g)].map(match => match[1]),
      setting: (tag?.[1] ?? "P0") as Setting,
    };
  });
}

export function loadQuestions() { return parseQuestions(readFileSync(evalSetDocUrl, "utf8")); }
