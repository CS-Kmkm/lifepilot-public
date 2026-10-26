import { eligibleSearchRowsSql } from "../../../../src/lp2/review-search";
import type { Lp2Store, SqlConnection } from "../../../../src/lp2/types";
import type { MethodContext, MethodResult } from "../method";
import type { Question } from "../questions";

// The derived-document bookkeeping shared by the #102 full-text candidates ("Candidate settings", common part):
// one schema per candidate holding documents keyed by (owner_id, record_id) with the record's revision and type, the hash
// of the source text, and the owner's last refresh. Documents are built from the canonical rows the structured search may
// show (any status), from the same untruncated title and snippet the baseline matches, and are joined back on
// (id, revision, source hash) at search time.
//
// Two refresh gaps the evaluation found are closed here (v1.1):
// - Text that changes through another record (a product's snippet names the products merged into it): change detection
//   compares the source hash of every canonical row instead of trusting the record's own updated_at or revision, and
//   search never returns a document whose source text is no longer the canonical one.
// - A Command committing after the refresh mark was read (updated_at is the transaction start, not the commit): the mark
//   is the xmin of the owner's lp2.owner_scopes row. Every writing transaction replaces that row first (Lp2Store.transact,
//   establish), so writers are serialized on it and each committed write leaves a new xmin. refresh runs as an owner
//   transaction itself: it waits for writers in progress, sees every committed one, blocks new ones until it commits, and
//   records its own xmin; any later write changes the row and is pending. An xmin is a 32-bit value that comes round again
//   after about 2^31 transactions, so the refresh's own 64-bit transaction ID is recorded too and a mark that old is pending.
// search reads pending and the results in one snapshot (Lp2Store.read), so they always describe the same committed state.

export interface CanonicalRow { id: string; type: string; revision: number; full_title: string; full_snippet: string }
export interface DocumentStore {
  /** The candidate's own schema in the evaluation database (a fixed identifier, never request text). */
  schema: string;
  /** SQL type of the document column and the index DDL on it (the table is `${schema}.documents`). */
  documentType: string;
  indexSql: string;
  /**
   * The documents of a batch of rows, as one JSON value per row; documentSql turns `x.document` (jsonb) of
   * jsonb_to_recordset into the column value.
   */
  documents(rows: CanonicalRow[]): Promise<unknown[]>;
  documentSql: string;
}

export function requireDb(ctx: MethodContext): SqlConnection {
  if (!ctx.db) throw new Error("this candidate needs the PostgreSQL evaluation database (ctx.db)");
  return ctx.db;
}

/** Every row the derived index may hold for the owner: the canonical search rows without q, of any status. */
const indexable = (owner: string) => eligibleSearchRowsSql(owner, { status: "all", undated: true });

export async function setupSchema(db: SqlConnection, store: DocumentStore) {
  const s = store.schema;
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${s}`);
  await db.query(`CREATE TABLE IF NOT EXISTS ${s}.documents(owner_id text NOT NULL,record_id uuid NOT NULL,revision integer NOT NULL,type text NOT NULL,
    source_hash text NOT NULL,document ${store.documentType} NOT NULL,PRIMARY KEY(owner_id,record_id))`);
  await db.query(store.indexSql);
  await db.query(`CREATE TABLE IF NOT EXISTS ${s}.refreshes(owner_id text PRIMARY KEY,scope_xmin text NOT NULL,refresh_xid xid8 NOT NULL)`);
  // IF NOT EXISTS keeps tables an earlier version made; their documents carry no source hash, so they are refused, not migrated.
  const missing = (await db.query<{ column: string }>(`SELECT c.t || '.' || c.n AS column FROM (VALUES ('documents','source_hash'),('refreshes','scope_xmin'),('refreshes','refresh_xid')) AS c(t,n)
    WHERE NOT EXISTS(SELECT 1 FROM information_schema.columns i WHERE i.table_schema=$1 AND i.table_name=c.t AND i.column_name=c.n)`, [s])).rows.map(row => row.column);
  if (missing.length) throw new Error(`${s} was made by an earlier version (missing ${missing.join(", ")}); run on a fresh copy of the creation`);
}

/** SQL over an eligible row `e`: the hash of the exact text a document is built from (MD5 only detects change, it guards nothing). */
const sourceHashSql = "md5(e.full_title || ' ' || e.full_snippet)";
/** SQL: the xmin of the owner's ($1) scope row, which every committed writing transaction of the owner replaces. */
const scopeXminSql = "(SELECT o.xmin::text FROM lp2.owner_scopes o WHERE o.owner_id=$1)";

const batchSize = 1000;
/**
 * refresh(): in one owner transaction (see the header), rebuilds the documents of missing records and of records whose
 * revision, type or source hash differs, deletes the documents of records no longer in the canonical rows, then records the
 * owner scope's xmin as the refresh mark.
 */
export async function refreshDocuments(lp2: Lp2Store, store: DocumentStore, owner: string) {
  const s = store.schema;
  return lp2.transact(owner, async db => {
    const { sql, values } = indexable(owner);
    const changed = (await db.query<CanonicalRow & { source_hash: string }>(`WITH e AS (${sql}) SELECT e.id,e.type,e.revision,e.full_title,e.full_snippet,${sourceHashSql} AS source_hash FROM e
      LEFT JOIN ${s}.documents d ON d.owner_id=$1 AND d.record_id=e.id
      WHERE d.record_id IS NULL OR d.revision<>e.revision OR d.type<>e.type OR d.source_hash<>${sourceHashSql} ORDER BY e.id`, values)).rows;
    for (let start = 0; start < changed.length; start += batchSize) {
      const rows = changed.slice(start, start + batchSize), documents = await store.documents(rows);
      const payload = rows.map((row, i) => ({ id: row.id, revision: row.revision, type: row.type, source_hash: row.source_hash, document: documents[i] }));
      await db.query(`INSERT INTO ${s}.documents(owner_id,record_id,revision,type,source_hash,document)
        SELECT $1,x.id,x.revision,x.type,x.source_hash,${store.documentSql} FROM jsonb_to_recordset($2::jsonb) AS x(id uuid,revision integer,type text,source_hash text,document jsonb)
        ON CONFLICT(owner_id,record_id) DO UPDATE SET revision=EXCLUDED.revision,type=EXCLUDED.type,source_hash=EXCLUDED.source_hash,document=EXCLUDED.document`, [owner, JSON.stringify(payload)]);
    }
    await db.query(`WITH e AS (${sql}) DELETE FROM ${s}.documents d WHERE d.owner_id=$1 AND NOT EXISTS(SELECT 1 FROM e WHERE e.id=d.record_id)`, values);
    // establish() already replaced the scope row in this transaction, so this is the xmin the row keeps once committed.
    await db.query(`INSERT INTO ${s}.refreshes(owner_id,scope_xmin,refresh_xid) VALUES($1,${scopeXminSql},pg_current_xact_id())
      ON CONFLICT(owner_id) DO UPDATE SET scope_xmin=EXCLUDED.scope_xmin,refresh_xid=EXCLUDED.refresh_xid`, [owner]);
    return { changed: changed.length };
  });
}

/** Refreshes every owner that has records, so another owner's documents exist and owner scoping is actually exercised. */
export async function refreshAllOwners(db: SqlConnection, lp2: Lp2Store, store: DocumentStore) {
  const owners = (await db.query<{ owner_id: string }>("SELECT DISTINCT owner_id FROM lp2.records ORDER BY owner_id")).rows;
  for (const { owner_id } of owners) await refreshDocuments(lp2, store, owner_id);
}

/** clear(): empties the derived schema (documents and refresh marks of every owner). */
export async function clearDocuments(db: SqlConnection, store: DocumentStore) {
  await db.query(`TRUNCATE ${store.schema}.documents, ${store.schema}.refreshes`);
}

/**
 * pending: a writing transaction of the owner committed after the owner's last refresh, the owner was never refreshed, or
 * the last refresh is 2^31 or more transaction IDs old (its xmin may have come round again).
 */
export async function isPending(db: SqlConnection, store: DocumentStore, owner: string) {
  return (await db.query<{ pending: boolean }>(`SELECT NOT EXISTS(SELECT 1 FROM ${store.schema}.refreshes f WHERE f.owner_id=$1
    AND f.scope_xmin=${scopeXminSql} AND pg_snapshot_xmax(pg_current_snapshot())::text::numeric-f.refresh_xid::text::numeric<2147483648) AS pending`, [owner])).rows[0].pending;
}

/** sizeRelations(): each derived table once, with pg_total_relation_size (its indexes and TOAST included). */
export async function documentRelations(db: SqlConnection, store: DocumentStore) {
  const names = [`${store.schema}.documents`, `${store.schema}.refreshes`];
  const rows = (await db.query<{ name: string; bytes: string }>("SELECT n AS name,pg_total_relation_size(n::regclass)::text AS bytes FROM unnest($1::text[]) AS n", [names])).rows;
  return rows.map(row => ({ name: row.name, bytes: Number(row.bytes) }));
}

/** The question's structured conditions, the same ones the baseline gives the current search (without q). */
export function questionConditions(question: Question) {
  const { conditions } = question;
  return { status: conditions.status, undated: conditions.undated, ...(conditions.type ? { type: conditions.type } : {}), ...(conditions.domain ? { domain: conditions.domain } : {}),
    ...(conditions.from ? { from: conditions.from } : {}), ...(conditions.to ? { to: conditions.to } : {}) };
}

/**
 * The canonical eligible rows of the question joined with the current documents on (id, revision, source hash), so a
 * document is never returned for text that is no longer the record's (the owner is pending then); `match` and `score`
 * are SQL over `d.document` using parameters from `first` on. Ordered by score descending, then record id ascending, all
 * matches returned. A null match returns every eligible row that has a current document. pending and the rows come from one
 * snapshot.
 */
export async function searchDocuments(ctx: MethodContext, store: DocumentStore, question: Question,
  build: (first: number) => { match: string | null; score: string; values: unknown[] }): Promise<MethodResult> {
  requireDb(ctx);
  const { sql, values } = eligibleSearchRowsSql(ctx.owner, questionConditions(question)), text = build(values.length + 1);
  const { pending, rows } = await ctx.store.read(ctx.owner, async db => ({ pending: await isPending(db, store, ctx.owner), rows: (await db.query<{ type: string; id: string; title: string; snippet: string; score: number }>(`WITH e AS (${sql})
    SELECT e.type,e.id,e.title,e.snippet,${text.score} AS score FROM e JOIN ${store.schema}.documents d ON d.owner_id=$1 AND d.record_id=e.id AND d.revision=e.revision
    AND d.source_hash=${sourceHashSql} ${text.match ? `WHERE ${text.match}` : ""} ORDER BY score DESC,e.id ASC`, [...values, ...text.values])).rows }));
  const records = rows.map(row => ({ type: row.type, id: row.id, title: row.title, snippet: row.snippet, score: Number(row.score) }));
  return { records, count: records.length, countDisplay: null, pending };
}
