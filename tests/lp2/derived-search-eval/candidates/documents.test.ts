import { randomBytes, randomUUID as key } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProductLifecycleContent } from "../../../../src/contracts/lp2-product-lifecycle";
import { Lp2ProductLifecycleService } from "../../../../src/lp2/product-lifecycle";
import { Lp2ProductService } from "../../../../src/lp2/products";
import { Lp2ReviewSearchService } from "../../../../src/lp2/review-search";
import { PgLp2Store } from "../../../../src/lp2/store";
import type { SqlConnection } from "../../../../src/lp2/types";
import type { MethodContext } from "../method";
import type { Question } from "../questions";
import { isPending, refreshDocuments, searchDocuments, setupSchema, type DocumentStore } from "./documents";
import { normalizeText } from "./normalize";

// The two refresh gaps of documents.ts v1 (.ai/tasks/derived-search-eval-102.md, candidates audit), on real PostgreSQL:
// text that changes through another record, and a Command whose transaction started before the refresh but commits after it.
// Only undated products are written, under a random owner; the derived schema is random and dropped afterwards.

const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;

describe.skipIf(!url)("#102 derived documents refresh (v1.1)", () => {
  const pool = new Pool({ connectionString: url, max: 4 }), store = new PgLp2Store(pool);
  const db: SqlConnection = { query: async <T extends object>(sql: string, values?: unknown[]) => ({ rows: (await pool.query(sql, values)).rows as T[] }) };
  const schema = `lp2_eval_refresh_${randomBytes(6).toString("hex")}`;
  const documents: DocumentStore = { schema, documentType: "text", indexSql: `CREATE INDEX IF NOT EXISTS documents_owner_idx ON ${schema}.documents(owner_id)`,
    documents: async rows => rows.map(row => normalizeText(`${row.full_title} ${row.full_snippet}`)), documentSql: "x.document #>> '{}'" };
  const products = new Lp2ProductService(store), lifecycle = new Lp2ProductLifecycleService(store);
  const create = (owner: string, name: string) => products.createProduct(owner, { operation_key: key(), name, unit: "個", product_kind: "material", domains: ["food"] });
  async function change(owner: string, content: ProductLifecycleContent) {
    const preview = await lifecycle.preview(owner, content);
    await lifecycle.apply(owner, { operation_key: key(), content, expected_revisions: preview.refs, impact_acknowledgement: preview.acknowledgement });
  }
  /** IDs of the owner's products whose current document contains the word, as the candidates search them. */
  async function found(owner: string, word: string) {
    const question = { conditions: { type: "product", undated: true, status: "all" }, input: word } as Question;
    // searchDocuments reads only owner, db and store.
    const ctx = { store, owner, db } as unknown as MethodContext;
    const result = await searchDocuments(ctx, documents, question, first => ({ match: `strpos(d.document,$${first})>0`, score: "0::real", values: [normalizeText(word)] }));
    return { ids: result.records.map(r => r.id).sort(), pending: result.pending };
  }

  beforeAll(async () => { await store.initialize(); await setupSchema(db, documents); }, 120000);
  afterAll(async () => { try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); } });

  it("rebuilds a document whose text changed through another record and never returns the old text meanwhile", async () => {
    const owner = `refresh-${key()}`, source = await create(owner, "旧米"), target = await create(owner, "正本米");
    await change(owner, { action: "merge", source_id: source.product_id, target_id: target.product_id });
    await refreshDocuments(store, documents, owner);
    expect(await found(owner, "正本米")).toEqual({ ids: [source.product_id, target.product_id].sort(), pending: false });

    // Renaming the target changes the source's snippet (統合先: …) without touching the source record.
    await change(owner, { action: "correct", product_id: target.product_id, name: "新米", unit: "個" });
    expect(await found(owner, "正本米")).toEqual({ ids: [], pending: true });
    await refreshDocuments(store, documents, owner);
    expect(await found(owner, "正本米")).toEqual({ ids: [], pending: false });
    expect(await found(owner, "新米")).toEqual({ ids: [source.product_id, target.product_id].sort(), pending: false });
  });

  it("sees a Command that started before a refresh and committed after it as pending", async () => {
    const owner = `refresh-${key()}`, early = await create(owner, "早い品"), late = await create(owner, "遅い品");
    await refreshDocuments(store, documents, owner);
    const client = await pool.connect();
    try {
      // Its now(), and so the updated_at it writes, is fixed here, before the other Command and the refresh.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await new Promise(resolve => setTimeout(resolve, 50));
      await change(owner, { action: "correct", product_id: early.product_id, name: "早い品改", unit: "個" });
      await refreshDocuments(store, documents, owner);
      expect(await isPending(db, documents, owner)).toBe(false);
      // The same writes as a Command (establish, then the record), committed after the refresh with the older updated_at.
      await client.query("INSERT INTO lp2.owner_scopes(owner_id) VALUES($1) ON CONFLICT DO NOTHING", [owner]);
      await client.query("UPDATE lp2.owner_scopes SET owner_id=owner_id WHERE owner_id=$1", [owner]);
      await client.query("UPDATE lp2.products SET name='遅い品改' WHERE owner_id=$1 AND id=$2", [owner, late.product_id]);
      await client.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, late.product_id]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    const marks = (await pool.query<{ late: boolean }>("SELECT (SELECT updated_at FROM lp2.records WHERE owner_id=$1 AND id=$2)<(SELECT updated_at FROM lp2.records WHERE owner_id=$1 AND id=$3) AS late",
      [owner, late.product_id, early.product_id])).rows[0];
    expect(marks.late).toBe(true);
    expect(await found(owner, "遅い品改")).toEqual({ ids: [], pending: true });
    await refreshDocuments(store, documents, owner);
    expect(await found(owner, "遅い品改")).toEqual({ ids: [late.product_id], pending: false });
  });

  it("waits for a Command that holds the owner scope and includes its change", async () => {
    const owner = `refresh-${key()}`, item = await create(owner, "保留品");
    await refreshDocuments(store, documents, owner);
    const client = await pool.connect();
    let refreshed: Promise<unknown> | null = null;
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await client.query("INSERT INTO lp2.owner_scopes(owner_id) VALUES($1) ON CONFLICT DO NOTHING", [owner]);
      await client.query("UPDATE lp2.owner_scopes SET owner_id=owner_id WHERE owner_id=$1", [owner]);
      await client.query("UPDATE lp2.products SET name='保留品改' WHERE owner_id=$1 AND id=$2", [owner, item.product_id]);
      await client.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, item.product_id]);
      refreshed = refreshDocuments(store, documents, owner);
      refreshed.catch(() => undefined);
      // The refresh waits on the scope row this transaction holds.
      let waiting = 0;
      for (let tries = 0; tries < 100 && !waiting; tries++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        waiting = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n;
      }
      expect(waiting).toBeGreaterThan(0);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    await refreshed;
    expect(await found(owner, "保留品改")).toEqual({ ids: [item.product_id], pending: false });
  });

  it("names the products merged into one in a stable order, so its source hash does not change by itself", async () => {
    const owner = `refresh-${key()}`, b = await create(owner, "Bmix"), a = await create(owner, "Amix"), target = await create(owner, "Target");
    await change(owner, { action: "merge", source_id: b.product_id, target_id: target.product_id });
    await change(owner, { action: "merge", source_id: a.product_id, target_id: target.product_id });
    const hits = await new Lp2ReviewSearchService(store).search(owner, { q: "Target", type: "product", status: "all" });
    expect(hits.items.find(item => item.id === target.product_id)?.snippet).toBe("Amix（統合元） Bmix（統合元）");
    await refreshDocuments(store, documents, owner);
    expect(await found(owner, "Amix")).toEqual({ ids: [a.product_id, target.product_id].sort(), pending: false });
  });

  it("refuses a derived schema an earlier version made instead of reusing it", async () => {
    const old = `${schema}_v1`;
    try {
      await pool.query(`CREATE SCHEMA ${old}`);
      await pool.query(`CREATE TABLE ${old}.documents(owner_id text NOT NULL,record_id uuid NOT NULL,revision integer NOT NULL,type text NOT NULL,document text NOT NULL,PRIMARY KEY(owner_id,record_id))`);
      await pool.query(`CREATE TABLE ${old}.refreshes(owner_id text PRIMARY KEY,refreshed_at timestamptz NOT NULL)`);
      await expect(setupSchema(db, { ...documents, schema: old, indexSql: `CREATE INDEX IF NOT EXISTS documents_owner_idx ON ${old}.documents(owner_id)` }))
        .rejects.toThrow(`missing documents.source_hash, refreshes.scope_xmin, refreshes.refresh_xid`);
    } finally { await pool.query(`DROP SCHEMA IF EXISTS ${old} CASCADE`); }
  });
});
