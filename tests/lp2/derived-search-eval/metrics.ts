import type { Category, Question } from "./questions";

// 「指標」 of eval-set-v1 as pure functions. Units of equal score are one tie group; every value is the expectation over a
// uniformly random order inside each group, so a result never depends on the record IDs (the baseline is one group).

export const cutoff = 10;
export interface ReturnedRecord { type: string; id: string; score: number; title: string; snippet: string }
/** A ranked unit: a fixture unit, or a record that belongs to no unit (filler, never an answer), keyed by its own ID. */
export interface RankedUnit { key: string; label: string | null; score: number }
export interface TieGroup { units: RankedUnit[]; before: number }
export type LabelOf = (id: string) => string | null;
type Scored = Pick<Question, "expected" | "forbiddenUnits">;

/** Records to units: a unit's score is its best record's, later records of the same unit are dropped; higher score ranks first. */
export function rankUnits(records: ReturnedRecord[], labelOf: LabelOf): RankedUnit[] {
  const units = new Map<string, RankedUnit & { first: number }>();
  records.forEach((record, index) => {
    const label = labelOf(record.id), key = label ?? `record:${record.id}`, seen = units.get(key);
    if (!seen) units.set(key, { key, label, score: record.score, first: index });
    else if (record.score > seen.score) seen.score = record.score;
  });
  return [...units.values()].sort((a, b) => b.score - a.score || a.first - b.first).map(({ first: _first, ...unit }) => unit);
}

export function tieGroups(units: RankedUnit[]): TieGroup[] {
  const groups: TieGroup[] = [];
  for (const unit of units) {
    const last = groups.at(-1);
    if (last && last.units[0].score === unit.score) last.units.push(unit);
    else groups.push({ units: [unit], before: (last?.before ?? 0) + (last?.units.length ?? 0) });
  }
  return groups;
}

/** Expected share of a group inside the top 10: all, none, or (10 − m) / group size when it crosses rank 10. */
export function topShare(group: TieGroup, k = cutoff) {
  if (group.before >= k) return 0;
  return Math.min(1, (k - group.before) / group.units.length);
}

/**
 * Expected reciprocal rank of the first answer inside a group of n units with k answers and m units (no answer) before it:
 * Σ_{r=1}^{n−k+1} 1/(m+r) · C(n−r, k−1)/C(n, k), counting only ranks m+r ≤ 10. With m = 0 this is the document's formula.
 */
export function expectedReciprocalRank(n: number, k: number, m: number, limit = cutoff) {
  if (k <= 0 || m >= limit) return 0;
  let sum = 0, p = k / n;
  for (let r = 1; r <= n - k + 1 && m + r <= limit; r++) {
    sum += p / (m + r);
    p *= (n - r - k + 1) / (n - r);
  }
  return sum;
}

export interface QuestionMetrics { recall: number | null; mrr: number | null; nonAnswerRate: number | null; returned: number; units: number }

/** Recall@10, MRR@10 and 非正解率@10 of one question (null when its expected result is 該当なし). */
export function scoreQuestion(question: Scored, records: ReturnedRecord[], labelOf: LabelOf, alwaysForbidden: readonly string[] = []): QuestionMetrics {
  const units = rankUnits(records, labelOf), groups = tieGroups(units);
  if (question.expected.length === 0) return { recall: null, mrr: null, nonAnswerRate: null, returned: records.length, units: units.length };
  const expected = new Set(question.expected), forbidden = new Set([...question.forbiddenUnits, ...alwaysForbidden]);
  const isAnswer = (unit: RankedUnit) => unit.label !== null && expected.has(unit.label);
  const isNonAnswer = (unit: RankedUnit) => !isAnswer(unit) && !(unit.label !== null && forbidden.has(unit.label));
  let answers = 0, nonAnswers = 0, mrr = 0, found = false;
  for (const group of groups) {
    const share = topShare(group), k = group.units.filter(isAnswer).length;
    answers += k * share;
    nonAnswers += group.units.filter(isNonAnswer).length * share;
    if (!found && k > 0) { mrr = expectedReciprocalRank(group.units.length, k, group.before); found = true; }
  }
  const shown = Math.min(cutoff, units.length);
  return { recall: answers / expected.size, mrr, nonAnswerRate: shown === 0 ? 0 : nonAnswers / shown, returned: records.length, units: units.length };
}

export interface Leakage { units: string[]; terms: string[]; inTop10: string[]; leaked: boolean }

/**
 * Forbidden results in one run: a forbidden unit's record anywhere in the returned set (every match, so it covers the top 10
 * and the shown count), or a forbidden term in any returned title or snippet or in the count display. alwaysForbidden is the
 * other owner's units.
 */
export function leakage(question: Pick<Question, "forbiddenUnits" | "forbiddenTerms">, records: ReturnedRecord[], labelOf: LabelOf, alwaysForbidden: readonly string[] = [], countDisplay: string | null = null): Leakage {
  const forbidden = new Set([...question.forbiddenUnits, ...alwaysForbidden]);
  const hit = (id: string) => { const label = labelOf(id); return label !== null && forbidden.has(label) ? label : null; };
  const units = [...new Set(records.map(r => r.id).map(hit).filter((label): label is string => label !== null))];
  const top = tieGroups(rankUnits(records, labelOf)).filter(group => topShare(group) > 0).flatMap(group => group.units);
  const inTop10 = [...new Set(top.map(unit => unit.label).filter((label): label is string => label !== null && forbidden.has(label)))];
  const terms = question.forbiddenTerms.filter(term => records.some(r => r.title.includes(term) || r.snippet.includes(term)) || !!countDisplay?.includes(term));
  return { units, terms, inTop10, leaked: units.length > 0 || terms.length > 0 };
}

export interface CategoryMetrics { questions: number; recall: number | null; mrr: number | null; nonAnswerRate: number | null }
export interface Summary { categories: Record<Category, CategoryMetrics>; falsePresentationRate: number; falsePresentations: string[] }

const mean = (values: number[]) => values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
/** Per-category means over the questions with an expected result, and 誤提示率 over the 該当なし questions (any record returned). */
export function summarize(questions: Pick<Question, "id" | "category" | "expected">[], scores: Record<string, QuestionMetrics>): Summary {
  const categories = {} as Record<Category, CategoryMetrics>;
  for (const category of ["structured", "fulltext", "semantic", "outofscope"] as const) {
    const scored = questions.filter(q => q.category === category && q.expected.length > 0).map(q => scores[q.id]);
    categories[category] = { questions: scored.length, recall: mean(scored.map(s => s.recall!)), mrr: mean(scored.map(s => s.mrr!)), nonAnswerRate: mean(scored.map(s => s.nonAnswerRate!)) };
  }
  const none = questions.filter(q => q.expected.length === 0), falsePresentations = none.filter(q => scores[q.id].returned > 0).map(q => q.id);
  return { categories, falsePresentationRate: none.length ? falsePresentations.length / none.length : 0, falsePresentations };
}

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(p / 100 * sorted.length))) - 1];
}
