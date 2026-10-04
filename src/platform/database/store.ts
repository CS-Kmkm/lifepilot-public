import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import path from "node:path";
import { emptyState, type AppState } from "@/contracts/domain";
import type { StateStore } from "@/contracts/ports";
import { schemaSql } from "./schema";

type Row = {state: AppState};
type SqlConnection = {query<T extends object>(text: string, values?: unknown[]): Promise<{rows: T[]}>};
async function mutate<T>(sql: SqlConnection, ownerId: string, work: (state: AppState) => Promise<T> | T): Promise<T> {
  await sql.query("INSERT INTO lifepilot_state (owner_id, state) VALUES ($1, $2::jsonb) ON CONFLICT (owner_id) DO NOTHING", [ownerId, JSON.stringify(emptyState())]);
  const result = await sql.query<Row>("SELECT state FROM lifepilot_state WHERE owner_id=$1 FOR UPDATE", [ownerId]);
  const state = result.rows[0].state;
  const value = await work(state);
  await sql.query("UPDATE lifepilot_state SET state=$2::jsonb, revision=$3, updated_at=now() WHERE owner_id=$1", [ownerId, JSON.stringify(state), state.revision]);
  return value;
}

export class EmbeddedPostgresStore implements StateStore {
  private db: PGlite;
  private ready: Promise<unknown>;
  constructor(dataDir?: string) {
    this.db = new PGlite(dataDir);
    this.ready = this.db.exec(schemaSql);
  }
  async read(ownerId: string): Promise<AppState> {
    await this.ready;
    const result = await this.db.query<Row>("SELECT state FROM lifepilot_state WHERE owner_id=$1", [ownerId]);
    return result.rows[0]?.state ?? emptyState();
  }
  async transact<T>(ownerId: string, work: (state: AppState) => Promise<T> | T): Promise<T> {
    await this.ready;
    return this.db.transaction(tx => mutate(tx, ownerId, work));
  }
  async close() { await this.ready; await this.db.close(); }
}

export class PostgresStore implements StateStore {
  private pool: pg.Pool;
  private ready: Promise<unknown>;
  constructor(connectionString: string) {
    this.pool = new pg.Pool({connectionString, max: 5, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000});
    this.ready = this.pool.query(schemaSql);
  }
  async read(ownerId: string): Promise<AppState> {
    await this.ready;
    const result = await this.pool.query<Row>("SELECT state FROM lifepilot_state WHERE owner_id=$1", [ownerId]);
    return result.rows[0]?.state ?? emptyState();
  }
  async transact<T>(ownerId: string, work: (state: AppState) => Promise<T> | T): Promise<T> {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const value = await mutate(client, ownerId, work);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  async close() { await this.pool.end(); }
}

const runtime = globalThis as typeof globalThis & {lifePilotStore?: StateStore};
export function getStore(): StateStore {
  if (!runtime.lifePilotStore) {
    if (process.env.DATABASE_URL) runtime.lifePilotStore = new PostgresStore(process.env.DATABASE_URL);
    else if (process.env.NODE_ENV !== "production" || process.env.LIFEPILOT_LOCAL_ONLY === "1") {
      runtime.lifePilotStore = new EmbeddedPostgresStore(path.resolve(/* turbopackIgnore: true */ process.env.LIFEPILOT_DATA_DIR ?? ".data/lifepilot"));
    } else throw new Error("DATABASE_URL is required for production.");
  }
  return runtime.lifePilotStore;
}
