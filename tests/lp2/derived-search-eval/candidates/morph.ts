import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import kuromoji from "kuromoji";
import type { Method } from "../method";
import { clearDocuments, documentRelations, refreshAllOwners, requireDb, searchDocuments, setupSchema, type DocumentStore } from "./documents";
import { inputWords, normalizeText, wordAlternatives } from "./normalize";

// Candidate (b) `morph-v1.1`: `morph-v1` (.ai/tasks/derived-search-eval-102.md, "Candidate settings") with the refresh and
// pending of documents.ts v1.1; the search settings are unchanged. kuromoji 0.1.2 with its bundled
// IPADIC splits the NFKC + lowercase text in Node; the tokens are the morphemes whose part of speech is 名詞, 動詞, 形容詞 or
// 副詞, each as its basic form unless that is `*` (then its surface), duplicates removed. The document is
// array_to_tsvector(tokens) (no text-search parser) under GIN; the query is the AND of the input words' tokens with an alias
// alternative OR-ed; score is ts_rank(document, query).

const require = createRequire(import.meta.url);
const packageDir = path.dirname(require.resolve("kuromoji/package.json"));
export const kuromojiVersion = (require("kuromoji/package.json") as { version: string }).version;
export const dictionaryPath = path.join(packageDir, "dict");
const contentPos = new Set(["名詞", "動詞", "形容詞", "副詞"]);

export type Tokenizer = kuromoji.Tokenizer<kuromoji.IpadicFeatures>;
let tokenizer: Promise<Tokenizer> | null = null;
/** The tokenizer, built once per process from the package's bundled dictionary. */
export function loadTokenizer(): Promise<Tokenizer> {
  if (kuromojiVersion !== "0.1.2") throw new Error(`morph-v1 needs kuromoji 0.1.2, found ${kuromojiVersion}`);
  tokenizer ??= new Promise((resolve, reject) => kuromoji.builder({ dicPath: dictionaryPath }).build((error, built) => (error ? reject(error) : resolve(built))));
  return tokenizer;
}

/** Content tokens of a text: NFKC + lowercase first, then 名詞/動詞/形容詞/副詞 as basic form (surface when `*`), deduplicated in order. */
export function contentTokens(t: Tokenizer, text: string): string[] {
  const tokens = new Set<string>();
  for (const morpheme of t.tokenize(normalizeText(text))) {
    if (!contentPos.has(morpheme.pos)) continue;
    const token = morpheme.basic_form && morpheme.basic_form !== "*" ? morpheme.basic_form : morpheme.surface_form;
    if (token) tokens.add(token);
  }
  return [...tokens];
}

/** A tsquery lexeme literal: single-quoted, with `\` and `'` escaped, so the cast never reads operators from the token. */
export function quoteLexeme(lexeme: string) {
  return `'${lexeme.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/**
 * The tsquery text for an input: per whitespace word, the AND of its tokens, OR-ed with the AND of its alias alternative's
 * tokens; the words AND-ed. A word yielding no token (nor its alternative) is ignored; null when no word yields a token
 * (the input then matches nothing).
 */
export function tsqueryText(input: string, tokensOf: (text: string) => string[]): string | null {
  const groups: string[] = [];
  for (const word of inputWords(input)) {
    const seen = new Set<string>(), alternatives: string[] = [];
    for (const alternative of wordAlternatives(word)) {
      const tokens = tokensOf(alternative);
      if (!tokens.length) continue;
      const and = tokens.map(quoteLexeme).join(" & ");
      if (!seen.has(and)) { seen.add(and); alternatives.push(and); }
    }
    if (!alternatives.length) continue;
    groups.push(alternatives.length === 1 ? `(${alternatives[0]})` : `(${alternatives.map(a => `(${a})`).join(" | ")})`);
  }
  return groups.length ? groups.join(" & ") : null;
}

/** SHA-256 over the bundled dictionary files (name and content hash per file, sorted by name). */
async function dictionarySha256() {
  const hash = createHash("sha256");
  for (const name of (await readdir(dictionaryPath)).sort()) hash.update(`${name} ${createHash("sha256").update(await readFile(path.join(dictionaryPath, name))).digest("hex")}\n`);
  return hash.digest("hex");
}

const store: DocumentStore = {
  schema: "lp2_eval_morph", documentType: "tsvector",
  indexSql: "CREATE INDEX IF NOT EXISTS documents_tsvector_idx ON lp2_eval_morph.documents USING gin (document)",
  documents: async rows => { const t = await loadTokenizer(); return rows.map(row => contentTokens(t, `${row.full_title} ${row.full_snippet}`)); },
  documentSql: "array_to_tsvector(ARRAY(SELECT jsonb_array_elements_text(x.document)))",
};

const settings: Record<string, unknown> = {
  schema: store.schema, analyzer: `kuromoji ${kuromojiVersion} (devDependency, exact)`,
  dictionary: "IPADIC bundled in kuromoji 0.1.2 dict/ (mecab-ipadic-2.7.0-20070801 per the package NOTICE.md); SHA-256 of the files below",
  eligibility: "eligibleSearchRowsSql (canonical structured search without q) joined on (record id, revision, md5 of title || ' ' || snippet)",
  tokens: "NFKC + lowercase, then morphemes with pos 名詞/動詞/形容詞/副詞; basic_form unless '*', else surface; duplicates removed",
  document: "array_to_tsvector(tokens of title || ' ' || snippet, untruncated, current revision)", index: "GIN (document)",
  words: "NFKC + lowercase input split on whitespace; a word equal to one side of 珈琲 = コーヒー also matches the other side",
  query: "AND over words of (AND of the word's tokens) | (AND of its alias alternative's tokens); quoted lexemes cast with ::tsquery; a word without tokens is ignored; no token at all matches nothing",
  score: "ts_rank(document, query); 0 for a question without input. array_to_tsvector documents carry no positions or weights, so the score depends only on the query and all matches of a question tie: morph-v1 does not rank (audit 2026-10-25; the fixed setting is kept, a ranking variant would be a separately pre-registered morph-v2)",
  order: "score desc, record id asc; all matches returned; count = number returned",
  refresh: "one owner transaction (Lp2Store.transact): rebuilds missing documents and those whose revision, type or source md5 differs, deletes those no longer eligible, records the owner scope row's xmin",
  pending: "the owner scope row's xmin differs from the one recorded by the owner's last refresh (every writing transaction replaces that row), or that refresh is 2^31 or more transaction IDs old; read in the same snapshot (Lp2Store.read) as the results",
};

export const morph: Method = {
  name: "morph", version: "morph-v1.1", settings,
  setup: async ctx => {
    await loadTokenizer();
    settings.kuromoji_version = kuromojiVersion;
    settings.dictionary_sha256 = await dictionarySha256();
    await setupSchema(requireDb(ctx), store);
  },
  refresh: async ctx => { await refreshAllOwners(requireDb(ctx), ctx.store, store); },
  rebuild: async ctx => { const db = requireDb(ctx); await clearDocuments(db, store); await refreshAllOwners(db, ctx.store, store); },
  clear: async ctx => clearDocuments(requireDb(ctx), store),
  sizeRelations: async ctx => documentRelations(requireDb(ctx), store),
  search: async (ctx, question) => {
    const t = question.input === null ? null : await loadTokenizer();
    const query = question.input === null || t === null ? null : tsqueryText(question.input, text => contentTokens(t, text));
    return searchDocuments(ctx, store, question, first => {
      if (question.input === null) return { match: null, score: "0::real", values: [] };
      if (query === null) return { match: "false", score: "0::real", values: [] };
      return { match: `d.document @@ $${first}::tsquery`, score: `ts_rank(d.document,$${first}::tsquery)`, values: [query] };
    });
  },
};
