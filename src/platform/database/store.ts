import type { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import path from "node:path";
import { emptyState, type AppState } from "@/contracts/domain";
import type { StateStore } from "@/contracts/ports";
import { schemaSql } from "./schema";

type Row = {state: AppState};
type SqlConnection = {query<T extends object>(text: string, values?: unknown[]): Promise<{rows: T[]}>};
/** Shared counters for limits that must hold across serverless instances. Stores timestamps only. */
export interface AttemptLimiter { consumeAttempt(key: string, now: number, limit: number, windowMs: number): Promise<boolean>; }
export type ManagedStore = StateStore & AttemptLimiter;
async function mutate<T>(sql: SqlConnection, ownerId: string, work: (state: AppState) => Promise<T> | T): Promise<T> {
  await sql.query("INSERT INTO lifepilot_state (owner_id, state) VALUES ($1, $2::jsonb) ON CONFLICT (owner_id) DO NOTHING", [ownerId, JSON.stringify(emptyState())]);
  const result = await sql.query<Row>("SELECT state FROM lifepilot_state WHERE owner_id=$1 FOR UPDATE", [ownerId]);
  const state = result.rows[0].state;
  const value = await work(state);
  await sql.query("UPDATE lifepilot_state SET state=$2::jsonb, revision=$3, updated_at=now() WHERE owner_id=$1", [ownerId, JSON.stringify(state), state.revision]);
  return value;
}
// The row lock serializes instances; a rejected attempt is not recorded, so retries cannot extend the window.
async function consume(sql: SqlConnection, key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
  await sql.query("INSERT INTO lifepilot_rate_limits (limiter_key) VALUES ($1) ON CONFLICT (limiter_key) DO NOTHING", [key]);
  const result = await sql.query<{attempts: number[]}>("SELECT attempts FROM lifepilot_rate_limits WHERE limiter_key=$1 FOR UPDATE", [key]);
  // Entries far ahead of this clock (skew, faked test time) are dropped so they cannot pin the limit.
  const recent = result.rows[0].attempts.filter(at => at >= now - windowMs && at <= now + windowMs);
  if (recent.length >= limit) return false;
  recent.push(now);
  await sql.query("UPDATE lifepilot_rate_limits SET attempts=$2::jsonb, updated_at=now() WHERE limiter_key=$1", [key, JSON.stringify(recent)]);
  return true;
}

export class EmbeddedPostgresStore implements ManagedStore {
  private db: Promise<PGlite>;
  constructor(dataDir?: string) {
    // Loaded on demand so DATABASE_URL deployments never evaluate the WASM engine.
    this.db = import("@electric-sql/pglite").then(async ({PGlite}) => { const db = new PGlite(dataDir); await db.exec(schemaSql); return db; });
  }
  async read(ownerId: string): Promise<AppState> {
    const result = await (await this.db).query<Row>("SELECT state FROM lifepilot_state WHERE owner_id=$1", [ownerId]);
    return result.rows[0]?.state ?? emptyState();
  }
  async transact<T>(ownerId: string, work: (state: AppState) => Promise<T> | T): Promise<T> {
    return (await this.db).transaction(tx => mutate(tx, ownerId, work));
  }
  async consumeAttempt(key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
    return (await this.db).transaction(tx => consume(tx, key, now, limit, windowMs));
  }
  async close() { await (await this.db).close(); }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Every query parameter pg-connection-string turns into TLS options (or that libpq treats as such) is ignored for remote hosts.
const TLS_PARAMS = ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "sslcrl", "sslcrldir", "sslpassword", "sslnegotiation", "sslcompression", "sslsni", "ssl_min_protocol_version", "ssl_max_protocol_version", "requiressl", "uselibpqcompat"];
// pg copies every query parameter into its config, so remote URLs may carry nothing beyond these.
const REMOTE_PARAMS = new Set(["application_name"]);
/**
 * Local hosts are decided from the URL hostname alone and keep their URL as given. Any other host always gets verified TLS:
 * TLS parameters are stripped so pg cannot override the explicit ssl option, and LIFEPILOT_DATABASE_CA (PEM) pins the CA.
 * Error messages name parameters only; the URL holds the password.
 */
export function postgresPoolConfig(connectionString: string, env: Record<string, string | undefined> = process.env): pg.PoolConfig {
  const max = Number(env.LIFEPILOT_DB_POOL_MAX || 2);
  if (!Number.isInteger(max) || max < 1 || max > 20) throw new Error("LIFEPILOT_DB_POOL_MAX must be an integer from 1 to 20.");
  const base = {max, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000};
  let url: URL;
  try {url = new URL(connectionString);} catch {throw new Error("DATABASE_URL must be a postgres:// URL.");}
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || !url.hostname) throw new Error("DATABASE_URL must be a postgres:// URL with a host name.");
  // pg lets these parameters replace the URL authority (and the last duplicate wins), so they could slip past the local check.
  const hostParams = ["host", "hostaddr", "port"].filter(name => url.searchParams.has(name));
  if (hostParams.length) throw new Error(`DATABASE_URL must not set ${hostParams.join(", ")} as query parameters.`);
  if (LOCAL_HOSTS.has(url.hostname)) return {...base, connectionString};
  for (const name of TLS_PARAMS) url.searchParams.delete(name);
  const unsupported = [...new Set(url.searchParams.keys())].filter(name => !REMOTE_PARAMS.has(name));
  if (unsupported.length) throw new Error(`DATABASE_URL has unsupported parameters for a remote host: ${unsupported.join(", ")}.`);
  // Dashboards often store a PEM on one line with literal "\n" separators.
  const ca = env.LIFEPILOT_DATABASE_CA?.replace(/\\n/g, "\n").trim();
  return {...base, connectionString: url.toString(), ssl: {rejectUnauthorized: true, ...(ca ? {ca} : {})}};
}

// Transaction-pooler safe: unnamed statements only, and every multi-statement unit runs inside BEGIN/COMMIT.
export class PostgresStore implements ManagedStore {
  private pool: pg.Pool;
  private ready: Promise<unknown>;
  constructor(connectionString: string) {
    this.pool = new pg.Pool(postgresPoolConfig(connectionString));
    this.ready = this.pool.query(schemaSql);
  }
  async read(ownerId: string): Promise<AppState> {
    await this.ready;
    const result = await this.pool.query<Row>("SELECT state FROM lifepilot_state WHERE owner_id=$1", [ownerId]);
    return result.rows[0]?.state ?? emptyState();
  }
  async transact<T>(ownerId: string, work: (state: AppState) => Promise<T> | T): Promise<T> {
    return this.inTransaction(client => mutate(client, ownerId, work));
  }
  async consumeAttempt(key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
    return this.inTransaction(client => consume(client, key, now, limit, windowMs));
  }
  private async inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    await this.ready;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const value = await work(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  async close() { await this.pool.end(); }
}

const runtime = globalThis as typeof globalThis & {lifePilotStore?: ManagedStore};
export function getStore(): ManagedStore {
  if (!runtime.lifePilotStore) {
    if (process.env.DATABASE_URL) runtime.lifePilotStore = new PostgresStore(process.env.DATABASE_URL);
    else if (process.env.NODE_ENV !== "production" || process.env.LIFEPILOT_LOCAL_ONLY === "1") {
      runtime.lifePilotStore = new EmbeddedPostgresStore(path.resolve(/* turbopackIgnore: true */ process.env.LIFEPILOT_DATA_DIR ?? ".data/lifepilot"));
    } else throw new Error("DATABASE_URL is required for production.");
  }
  return runtime.lifePilotStore;
}
