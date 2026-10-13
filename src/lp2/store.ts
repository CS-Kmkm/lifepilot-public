import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import type { Lp2Store, SqlConnection } from "./types";
import { schemaSql } from "./schema";

function checkOwner(owner: string) {
  if (typeof owner !== "string" || !owner.trim()) throw new Error("LP2 owner is required");
}
async function establish(tx: SqlConnection, owner: string) {
  checkOwner(owner);
  await tx.query("INSERT INTO lp2.owner_scopes(owner_id) VALUES($1) ON CONFLICT DO NOTHING", [owner]);
  // A real write forces an RR waiter to retry with a fresh snapshot. A lock-only
  // SELECT FOR UPDATE would leave established owners on the stale snapshot.
  await tx.query("UPDATE lp2.owner_scopes SET owner_id=owner_id WHERE owner_id=$1", [owner]);
}

export class EmbeddedLp2Store implements Lp2Store {
  private readonly db: PGlite;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(dataDir?: string) { this.db = new PGlite(dataDir); }
  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result.catch(() => undefined);
    return result;
  }
  initialize() { return this.serialized(async () => { await this.db.exec(schemaSql); }); }
  transact<T>(owner: string, work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    return this.serialized(() => this.db.transaction(async raw => {
      const tx: SqlConnection = { query: async <R extends object>(sql: string, values?: unknown[]) => {
        const result = await raw.query<R>(sql, values); return { rows: result.rows };
      } };
      await establish(tx, owner);
      return work(tx);
    }));
  }
  query<T extends object>(owner: string, sql: string, values?: unknown[]) {
    return this.transact(owner, tx => tx.query<T>(sql, values));
  }
  close() { return this.serialized(() => this.db.close()); }
}

export class PgLp2Store implements Lp2Store {
  constructor(private readonly pool: Pool) {}
  async initialize() { await this.pool.query(schemaSql); }
  async transact<T>(owner: string, work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    checkOwner(owner);
    for (let attempt = 0; ; attempt++) {
      const client = await this.pool.connect();
      let discard: Error | undefined;
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await client.query("SET LOCAL statement_timeout='30s'");
        await client.query("SET LOCAL lock_timeout='5s'");
        const tx: SqlConnection = { query: async <R extends object>(sql: string, values?: unknown[]) => {
          const result = await client.query(sql, values); return { rows: result.rows as R[] };
        } };
        await establish(tx, owner);
        const result = await work(tx);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); }
        catch { discard = error instanceof Error ? error : new Error("LP2 transaction connection failed"); }
        if (!discard && attempt < 4 && typeof error === "object" && error !== null && "code" in error && (error.code === "40001" || error.code === "40P01")) continue;
        throw error;
      } finally { client.release(discard); }
    }
  }
  query<T extends object>(owner: string, sql: string, values?: unknown[]) {
    return this.transact(owner, tx => tx.query<T>(sql, values));
  }
  close() { return this.pool.end(); }
}
