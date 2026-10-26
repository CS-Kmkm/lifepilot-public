import type { Method } from "../method";
import { clearDocuments, documentRelations, refreshAllOwners, requireDb, searchDocuments, setupSchema, type DocumentStore } from "./documents";
import { inputWords, likeSubstring, normalizeText, wordAlternatives } from "./normalize";

// Candidate (a) `trgm-v1.1`: `trgm-v1` (.ai/tasks/derived-search-eval-102.md, "Candidate settings") with the refresh and
// pending of documents.ts v1.1; the search settings are unchanged. The document is the normalized
// title || ' ' || snippet under a GIN gin_trgm_ops index; every input word (or its alias alternative) must be a substring
// (LIKE with %, _ and \ escaped); score is similarity(document, normalized whole input). The % operator and the similarity
// threshold are not used.

const store: DocumentStore = {
  schema: "lp2_eval_trgm", documentType: "text",
  indexSql: "CREATE INDEX IF NOT EXISTS documents_trgm_idx ON lp2_eval_trgm.documents USING gin (document gin_trgm_ops)",
  documents: async rows => rows.map(row => normalizeText(`${row.full_title} ${row.full_snippet}`)),
  documentSql: "x.document #>> '{}'",
};

const settings: Record<string, unknown> = {
  schema: store.schema, extension: "pg_trgm (CREATE EXTENSION IF NOT EXISTS in the evaluation database; version below and in database.extensions)",
  eligibility: "eligibleSearchRowsSql (canonical structured search without q) joined on (record id, revision, md5 of title || ' ' || snippet)",
  document: "NFKC + lowercase of title || ' ' || snippet (untruncated), for the current revision", index: "GIN (document gin_trgm_ops)",
  words: "NFKC + lowercase input split on whitespace; a word equal to one side of 珈琲 = コーヒー also matches the other side",
  match: "AND over words of (document LIKE '%word%' ESCAPE '\\' OR the same for its alias alternative); % _ \\ escaped",
  score: "similarity(document, NFKC + lowercase whole input); 0 for a question without input; % operator and similarity threshold not used",
  order: "score desc, record id asc; all matches returned; count = number returned",
  refresh: "one owner transaction (Lp2Store.transact): rebuilds missing documents and those whose revision, type or source md5 differs, deletes those no longer eligible, records the owner scope row's xmin",
  pending: "the owner scope row's xmin differs from the one recorded by the owner's last refresh (every writing transaction replaces that row), or that refresh is 2^31 or more transaction IDs old; read in the same snapshot (Lp2Store.read) as the results",
};

export const trgm: Method = {
  name: "trgm", version: "trgm-v1.1", settings,
  setup: async ctx => {
    const db = requireDb(ctx);
    await db.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    settings.pg_trgm_version = (await db.query<{ extversion: string }>("SELECT extversion FROM pg_extension WHERE extname='pg_trgm'")).rows[0].extversion;
    await setupSchema(db, store);
  },
  refresh: async ctx => { await refreshAllOwners(requireDb(ctx), ctx.store, store); },
  rebuild: async ctx => { const db = requireDb(ctx); await clearDocuments(db, store); await refreshAllOwners(db, ctx.store, store); },
  clear: async ctx => clearDocuments(requireDb(ctx), store),
  sizeRelations: async ctx => documentRelations(requireDb(ctx), store),
  search: (ctx, question) => searchDocuments(ctx, store, question, first => {
    if (question.input === null) return { match: null, score: "0::real", values: [] };
    const values: unknown[] = [], p = (v: unknown) => { values.push(v); return `$${first + values.length - 1}`; };
    const words = inputWords(question.input);
    const match = words.length ? words.map(word => `(${wordAlternatives(word).map(alt => `d.document LIKE ${p(likeSubstring(alt))} ESCAPE '\\'`).join(" OR ")})`).join(" AND ") : "false";
    return { match, score: `similarity(d.document,${p(normalizeText(question.input))})`, values };
  }),
};
