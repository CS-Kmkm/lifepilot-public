import { PGlite } from "@electric-sql/pglite";
import type { Pool, PoolClient } from "pg";
import type { Lp2Store, SqlConnection } from "./types";
import { initializeSchema, schemaLockKey, type SchemaPlan } from "./migrations";
import { attemptsExhausted, consumeAttempt } from "./login-limiter";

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

/** Total attempts for a transaction that fails with a serialization failure or deadlock. */
export const maximumTransactionAttempts = 5;
const retryBaseMs = 25, retryCapMs = 400, retryJitterMs = 25;
/** Delay before retry n (1-based): bounded exponential backoff plus a small jitter. */
export const retryDelayMs = (retry: number, random: () => number = Math.random) =>
  Math.min(retryBaseMs * 2 ** (retry - 1), retryCapMs) + Math.floor(random() * retryJitterMs);
const retryable = (error: unknown) => typeof error === "object" && error !== null && "code" in error && (error.code === "40001" || error.code === "40P01");

export class EmbeddedLp2Store implements Lp2Store {
  private readonly db: PGlite;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(dataDir?: string) { this.db = new PGlite(dataDir); }
  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work);
    this.tail = result.catch(() => undefined);
    return result;
  }
  private run<T>(prepare: (tx: SqlConnection) => Promise<void>, work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    return this.serialized(() => this.db.transaction(async raw => {
      const tx: SqlConnection = { query: async <R extends object>(sql: string, values?: unknown[]) => {
        const result = await raw.query<R>(sql, values); return { rows: result.rows };
      } };
      await prepare(tx);
      return work(tx);
    }));
  }
  initialize() {
    return this.serialized(() => this.db.transaction(tx => initializeSchema({
      exec: sql => tx.exec(sql),
      query: async <R extends object>(sql: string) => ({ rows: (await tx.query<R>(sql)).rows }),
    })));
  }
  transact<T>(owner: string, work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    return this.run(tx => establish(tx, owner), work);
  }
  read<T>(owner: string, work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    // Same read-only mode as PostgreSQL so a write through the read path fails in both stores.
    return this.run(async tx => { checkOwner(owner); await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"); }, work);
  }
  query<T extends object>(owner: string, sql: string, values?: unknown[]) {
    return this.read(owner, tx => tx.query<T>(sql, values));
  }
  consumeAttempt(key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
    return this.run(async () => undefined, tx => consumeAttempt(tx, key, now, limit, windowMs));
  }
  attemptsExhausted(key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
    return this.run(async tx => { await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"); }, tx => attemptsExhausted(tx, key, now, limit, windowMs));
  }
  close() { return this.serialized(() => this.db.close()); }
}

export interface PgLp2StoreOptions { sleep?: (ms: number) => Promise<void>; random?: () => number; schemaPlan?: SchemaPlan }

export class PgLp2Store implements Lp2Store {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly schemaPlan?: SchemaPlan;
  constructor(private readonly pool: Pool, options: PgLp2StoreOptions = {}) {
    this.schemaPlan = options.schemaPlan;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
  }
  /**
   * Upgrades and initializes the schema in one transaction, serialized across instances by an advisory lock.
   * Keep READ COMMITTED: a waiter must read the version its predecessor committed, not a pre-lock snapshot.
   */
  async initialize() {
    const client = await this.pool.connect();
    let discard: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(${schemaLockKey})`);
      await initializeSchema({
        exec: sql => client.query(sql),
        query: async <R extends object>(sql: string) => ({ rows: (await client.query(sql)).rows as R[] }),
      }, this.schemaPlan);
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); }
      catch { discard = error instanceof Error ? error : new Error("LP2 schema connection failed"); }
      throw error;
    } finally { client.release(discard); }
  }
  /**
   * One transaction per attempt on a fresh client. A retryable failure is rolled back and the
   * client released before the backoff wait; anything else, or the last failure, is rethrown as is.
   */
  private async run<T>(owner: string | null, begin: string, prepare: (tx: SqlConnection) => Promise<void>, work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    if (owner !== null) checkOwner(owner);
    for (let attempt = 1; ; attempt++) {
      const client: PoolClient = await this.pool.connect();
      let discard: Error | undefined;
      try {
        await client.query(begin);
        await client.query("SET LOCAL statement_timeout='30s'");
        await client.query("SET LOCAL lock_timeout='5s'");
        const tx: SqlConnection = { query: async <R extends object>(sql: string, values?: unknown[]) => {
          const result = await client.query(sql, values); return { rows: result.rows as R[] };
        } };
        await prepare(tx);
        const result = await work(tx);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); }
        catch { discard = error instanceof Error ? error : new Error("LP2 transaction connection failed"); }
        if (discard || attempt >= maximumTransactionAttempts || !retryable(error)) throw error;
      } finally { client.release(discard); }
      await this.sleep(retryDelayMs(attempt, this.random));
    }
  }
  /** Mutating owner transaction: establishes and write-locks the owner scope, serializing same-owner writers. */
  transact<T>(owner: string, work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    return this.run(owner, "BEGIN ISOLATION LEVEL REPEATABLE READ", tx => establish(tx, owner), work);
  }
  /** Snapshot read: one read-only repeatable-read transaction, no owner scope write or lock. */
  read<T>(owner: string, work: (tx: SqlConnection) => Promise<T>): Promise<T> {
    return this.run(owner, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", async () => undefined, work);
  }
  query<T extends object>(owner: string, sql: string, values?: unknown[]) {
    return this.read(owner, tx => tx.query<T>(sql, values));
  }
  /** Login limit outside any owner scope. READ COMMITTED, so a waiter on the row lock reads the committed window. */
  consumeAttempt(key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
    return this.run(null, "BEGIN ISOLATION LEVEL READ COMMITTED", async () => undefined, tx => consumeAttempt(tx, key, now, limit, windowMs));
  }
  /** Reads the limit's window without recording an attempt or taking the row lock. */
  attemptsExhausted(key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
    return this.run(null, "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY", async () => undefined, tx => attemptsExhausted(tx, key, now, limit, windowMs));
  }
  close() { return this.pool.end(); }
}
