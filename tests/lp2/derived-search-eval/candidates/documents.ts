import { eligibleSearchRowsSql } from "../../../../src/lp2/review-search";
import type { SqlConnection } from "../../../../src/lp2/types";
import type { MethodContext, MethodResult } from "../method";
import type { Question } from "../questions";

// The derived-document bookkeeping shared by the #102 full-text candidates ("Candidate settings", common part):
// one schema per candidate holding documents keyed by (owner_id, record_id) with the record's revision and type, and the
// owner's last refresh. Documents are built from the canonical rows the structured search may show (any status), from the
// same untruncated title and snippet the baseline matches, and are joined back on (id, revision) at search time.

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
    document ${store.documentType} NOT NULL,PRIMARY KEY(owner_id,record_id))`);
  await db.query(store.indexSql);
  await db.query(`CREATE TABLE IF NOT EXISTS ${s}.refreshes(owner_id text PRIMARY KEY,refreshed_at timestamptz NOT NULL)`);
}

const batchSize = 1000;
/**
 * refresh(): rebuilds the documents of changed (updated_at after the last refresh, or another revision or type) or
 * missing records, deletes the documents of records no longer in the canonical rows, then records the refresh mark: the
 * newest updated_at of the owner's records read before the canonical rows, so a later Command is always seen as pending.
 */
export async function refreshDocuments(db: SqlConnection, store: DocumentStore, owner: string) {
  const s = store.schema;
  // Timestamps stay text: a JS Date would drop the microseconds and leave the owner pending forever.
  const mark = (await db.query<{ mark: string | null }>("SELECT max(updated_at)::text AS mark FROM lp2.records WHERE owner_id=$1", [owner])).rows[0].mark;
  const previous = (await db.query<{ refreshed_at: string }>(`SELECT refreshed_at::text AS refreshed_at FROM ${s}.refreshes WHERE owner_id=$1`, [owner])).rows[0]?.refreshed_at ?? null;
  const { sql, values } = indexable(owner), since = `$${values.length + 1}`;
  const changed = (await db.query<CanonicalRow>(`WITH e AS (${sql}) SELECT e.id,e.type,e.revision,e.full_title,e.full_snippet FROM e
    LEFT JOIN ${s}.documents d ON d.owner_id=$1 AND d.record_id=e.id
    WHERE d.record_id IS NULL OR d.revision<>e.revision OR d.type<>e.type OR ${since}::timestamptz IS NULL OR e.updated_at>${since}::timestamptz ORDER BY e.id`, [...values, previous])).rows;
  for (let start = 0; start < changed.length; start += batchSize) {
    const rows = changed.slice(start, start + batchSize), documents = await store.documents(rows);
    const payload = rows.map((row, i) => ({ id: row.id, revision: row.revision, type: row.type, document: documents[i] }));
    await db.query(`INSERT INTO ${s}.documents(owner_id,record_id,revision,type,document)
      SELECT $1,x.id,x.revision,x.type,${store.documentSql} FROM jsonb_to_recordset($2::jsonb) AS x(id uuid,revision integer,type text,document jsonb)
      ON CONFLICT(owner_id,record_id) DO UPDATE SET revision=EXCLUDED.revision,type=EXCLUDED.type,document=EXCLUDED.document`, [owner, JSON.stringify(payload)]);
  }
  await db.query(`WITH e AS (${sql}) DELETE FROM ${s}.documents d WHERE d.owner_id=$1 AND NOT EXISTS(SELECT 1 FROM e WHERE e.id=d.record_id)`, values);
  await db.query(`INSERT INTO ${s}.refreshes(owner_id,refreshed_at) VALUES($1,COALESCE($2::timestamptz,'-infinity')) ON CONFLICT(owner_id) DO UPDATE SET refreshed_at=EXCLUDED.refreshed_at`, [owner, mark]);
  return { changed: changed.length };
}

/** Refreshes every owner that has records, so another owner's documents exist and owner scoping is actually exercised. */
export async function refreshAllOwners(db: SqlConnection, store: DocumentStore) {
  const owners = (await db.query<{ owner_id: string }>("SELECT DISTINCT owner_id FROM lp2.records ORDER BY owner_id")).rows;
  for (const { owner_id } of owners) await refreshDocuments(db, store, owner_id);
}

/** clear(): empties the derived schema (documents and refresh marks of every owner). */
export async function clearDocuments(db: SqlConnection, store: DocumentStore) {
  await db.query(`TRUNCATE ${store.schema}.documents, ${store.schema}.refreshes`);
}

/** pending: some record of the owner changed after the owner's last refresh (or the owner was never refreshed). */
export async function isPending(db: SqlConnection, store: DocumentStore, owner: string) {
  return (await db.query<{ pending: boolean }>(`SELECT EXISTS(SELECT 1 FROM lp2.records r WHERE r.owner_id=$1
    AND r.updated_at>COALESCE((SELECT f.refreshed_at FROM ${store.schema}.refreshes f WHERE f.owner_id=$1),'-infinity'::timestamptz)) AS pending`, [owner])).rows[0].pending;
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
 * The canonical eligible rows of the question joined with the current documents on (id, revision); `match` and `score`
 * are SQL over `d.document` using parameters from `first` on. Ordered by score descending, then record id ascending, all
 * matches returned. A null match returns every eligible row that has a current document.
 */
export async function searchDocuments(ctx: MethodContext, store: DocumentStore, question: Question,
  build: (first: number) => { match: string | null; score: string; values: unknown[] }): Promise<MethodResult> {
  const db = requireDb(ctx), pending = await isPending(db, store, ctx.owner);
  const { sql, values } = eligibleSearchRowsSql(ctx.owner, questionConditions(question)), text = build(values.length + 1);
  const rows = (await db.query<{ type: string; id: string; title: string; snippet: string; score: number }>(`WITH e AS (${sql})
    SELECT e.type,e.id,e.title,e.snippet,${text.score} AS score FROM e JOIN ${store.schema}.documents d ON d.owner_id=$1 AND d.record_id=e.id AND d.revision=e.revision
    ${text.match ? `WHERE ${text.match}` : ""} ORDER BY score DESC,e.id ASC`, [...values, ...text.values])).rows;
  const records = rows.map(row => ({ type: row.type, id: row.id, title: row.title, snippet: row.snippet, score: Number(row.score) }));
  return { records, count: records.length, countDisplay: null, pending };
}
