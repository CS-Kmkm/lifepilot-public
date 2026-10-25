import { Lp2ReviewSearchService } from "../../../src/lp2/review-search";
import type { SearchItem } from "../../../src/contracts/lp2-review-search";
import type { Method, MethodContext, MethodResult } from "./method";
import type { Question } from "./questions";

/** All pages of the current search for one question; pageSize is 100 in the evaluation (smaller only to test paging). */
export async function searchAllPages(ctx: MethodContext, question: Question, pageSize = 100): Promise<MethodResult> {
  const search = new Lp2ReviewSearchService(ctx.store), { conditions } = question;
  const query = { status: conditions.status, undated: conditions.undated, limit: pageSize,
    ...(conditions.type ? { type: conditions.type } : {}), ...(conditions.domain ? { domain: conditions.domain } : {}),
    ...(conditions.from ? { from: conditions.from } : {}), ...(conditions.to ? { to: conditions.to } : {}), ...(question.input !== null ? { q: question.input } : {}) };
  const items: SearchItem[] = [];
  let cursor: string | null = null;
  do {
    const page = await search.search(ctx.owner, cursor ? { ...query, cursor } : query);
    items.push(...page.items); cursor = page.next_cursor;
  } while (cursor);
  return { records: items.map(item => ({ type: item.type, id: item.id, score: 0, title: item.title, snippet: item.snippet })), count: items.length, countDisplay: null, pending: false };
}

/**
 * 評価の手順 3: the current search with the question's conditions and q = the raw input words (one substring), limit 100,
 * following next_cursor until exhausted. It orders by record ID, not relevance, so every result has the same score. It reads
 * the canonical tables directly, so it is never pending and refresh does nothing.
 */
export const baseline: Method = {
  name: "baseline", version: "review-search", settings: { q: "raw input words as one substring", limit: 100, pages: "all", score: "one tie group" },
  setup: async () => {}, refresh: async () => {}, rebuild: async () => {}, clear: async () => {}, sizeRelations: async () => [],
  search: (ctx, question) => searchAllPages(ctx, question),
};
