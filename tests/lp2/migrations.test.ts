import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { baselineSchemaVersion, initializeSchema, migrateSchema, schemaLockKey, schemaMigrations, type SchemaConnection, type SchemaPlan } from "../../src/lp2/migrations";
import { physicalSchemaVersion } from "../../src/lp2/schema";
import { settingsConfigSchema } from "../../src/contracts/lp2-settings";
import { PgLp2Store } from "../../src/lp2/store";
import { dropTestDatabase } from "../postgres-database";

// A CRLF checkout (core.autocrlf on Windows) would otherwise put \r into the frozen function bodies.
const frozenBaseline = readFileSync(new URL("./fixtures/physical-schema-v30.sql", import.meta.url), "utf8").replace(/\r\n/g, "\n");
type Query = <R extends object>(sql: string) => Promise<{ rows: R[] }>;

/**
 * The layout a migration must reproduce in lp2: relations and their RLS flags, columns (exact type with
 * modifiers, nullability, default, identity, generated, collation, including composite-type attributes; compared by name, so column order and
 * dropped-column gaps do not count), constraints, indexes, triggers with their enabled state, functions,
 * views and materialized views, types (with domain defaults), sequences and policies. Privileges and ownership are outside this comparison.
 */
async function catalog(query: Query) {
  const parts = await Promise.all([
    "SELECT c.relname AS name, c.relkind::text AS kind, c.relpersistence::text AS persistence, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced_rls, c.reloptions::text AS options FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='lp2' AND c.relkind IN ('r','v','m','S','p','f') ORDER BY 1",
    `SELECT c.relname AS table_name, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default_value,
       a.attidentity::text AS identity, a.attgenerated::text AS generated, co.collname
     FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum LEFT JOIN pg_collation co ON co.oid=a.attcollation
     WHERE n.nspname='lp2' AND c.relkind IN ('r','v','m','p','f','c') AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,2`,
    "SELECT coalesce(t.relname, ty.typname) AS owner_name, c.conname, pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace LEFT JOIN pg_class t ON t.oid=c.conrelid LEFT JOIN pg_type ty ON ty.oid=c.contypid WHERE n.nspname='lp2' ORDER BY 1,2,3",
    "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname='lp2' ORDER BY 1,2",
    "SELECT c.relname AS table_name, t.tgname, t.tgenabled::text AS enabled, pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='lp2' AND NOT t.tgisinternal ORDER BY 1,2",
    "SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='lp2' ORDER BY 1,2",
    "SELECT viewname AS name, definition FROM pg_views WHERE schemaname='lp2' UNION ALL SELECT matviewname, definition FROM pg_matviews WHERE schemaname='lp2' ORDER BY 1",
    `SELECT t.typname, t.typtype::text AS kind, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull, pg_get_expr(t.typdefaultbin, 0) AS default_value,
       (SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid=t.oid) AS labels
     FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace LEFT JOIN pg_class r ON r.oid=t.typrelid
     WHERE n.nspname='lp2' AND (t.typtype IN ('e','d','r','m') OR (t.typtype='c' AND r.relkind='c')) ORDER BY 1`,
    "SELECT sequencename, data_type::text AS data_type, start_value::text AS start_value, min_value::text AS min_value, max_value::text AS max_value, increment_by::text AS increment_by, cycle, cache_size::text AS cache_size FROM pg_sequences WHERE schemaname='lp2' ORDER BY 1",
    "SELECT tablename, policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies WHERE schemaname='lp2' ORDER BY 1,2",
  ].map(sql => query(sql)));
  return parts.map(part => part.rows);
}
function connection(db: Pick<PGlite, "exec" | "query">): SchemaConnection {
  return { exec: sql => db.exec(sql), query: async <R extends object>(sql: string) => ({ rows: (await db.query<R>(sql)).rows }) };
}
/** Same shape as EmbeddedLp2Store.initialize: one transaction around the whole upgrade. */
const initializeIn = (db: PGlite, plan?: SchemaPlan) => db.transaction(tx => initializeSchema(connection(tx), plan));
const migrateIn = (db: PGlite) => db.transaction(tx => migrateSchema(connection(tx)));
const pgliteQuery = (db: PGlite): Query => async <R extends object>(sql: string) => ({ rows: (await db.query<R>(sql)).rows });

describe("LP2 physical schema migrations", () => {
  it("has exactly one step for every version from the baseline to the current version", () => {
    expect(baselineSchemaVersion).toBeLessThanOrEqual(physicalSchemaVersion);
    const expected = Array.from({ length: physicalSchemaVersion - baselineSchemaVersion }, (_, index) => String(baselineSchemaVersion + index));
    expect(Object.keys(schemaMigrations).sort((a, b) => Number(a) - Number(b))).toEqual(expected);
  });

  it("upgrades the frozen baseline DDL to the same layout as a fresh database, keeping its rows", async () => {
    const fresh = new PGlite(), upgraded = new PGlite();
    try {
      await initializeIn(fresh);
      await upgraded.exec(frozenBaseline);
      await upgraded.exec("INSERT INTO lp2.owner_scopes(owner_id) VALUES('baseline-owner')");
      // Migrations only: running the current schemaSql here would add a missing table or replace a changed
      // function and hide a DDL change made without a version bump and a migration step.
      await migrateIn(upgraded);
      expect((await upgraded.query<{ version: number }>("SELECT version FROM lp2.schema_version")).rows[0].version).toBe(physicalSchemaVersion);
      expect(await catalog(pgliteQuery(upgraded))).toEqual(await catalog(pgliteQuery(fresh)));
      await initializeIn(upgraded);
      expect((await upgraded.query("SELECT owner_id FROM lp2.owner_scopes")).rows).toEqual([{ owner_id: "baseline-owner" }]);
    } finally { await fresh.close(); await upgraded.close(); }
  }, 120_000);

  it("upgrades 31 to 32 keeping a synthetic Context, and stops on a row of the replaced destination sign_in_with_chatgpt", async () => {
    const to31: SchemaPlan = { baseline: baselineSchemaVersion, target: 31, migrations: schemaMigrations, schema: "SELECT 1" };
    for (const destination of ["synthetic", "sign_in_with_chatgpt"]) {
      const db = new PGlite();
      try {
        await db.exec(frozenBaseline);
        await db.transaction(tx => migrateSchema(connection(tx), to31));
        // Rows as version 31 stored them; replica mode skips the relation triggers that need the rest of the owner's records.
        await db.exec(`SET session_replication_role=replica;
INSERT INTO lp2.owner_scopes VALUES('o');
INSERT INTO lp2.ai_permissions VALUES('o','00000000-0000-4000-8000-000000000001','food_planning','${destination}','2093-05-25','2093-06-07','Asia/Tokyo','2093-05-31T11:00:00Z','2093-05-31T14:59:00Z','00000000-0000-4000-8000-000000000002');
INSERT INTO lp2.ai_contexts(owner_id,id,permission_id,permission_revision,purpose,destination,shopping_from,shopping_to,rule_version,created_at,expires_at,state,sent_at)
 VALUES('o','00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000001',1,'food_planning','${destination}','2093-06-01','2093-06-07','food_planning/v1','2093-05-31T11:00:00Z','2093-05-31T11:30:00Z','sent','2093-05-31T11:01:00Z');
SET session_replication_role=origin;`);
        if (destination === "synthetic") {
          await migrateIn(db);
          expect((await db.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: physicalSchemaVersion }]);
          expect((await db.query("SELECT state,attempts,requested_at,claim_token FROM lp2.ai_contexts")).rows).toEqual([{ state: "sent", attempts: 0, requested_at: null, claim_token: null }]);
        } else {
          await expect(migrateIn(db)).rejects.toThrow(/sign_in_with_chatgpt/);
          expect((await db.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: 31 }]);
        }
      } finally { await db.close(); }
    }
  }, 120_000);

  it("upgrades 32 to 33 keeping a synthetic posting, whose counterparty, description and method stay unknown", async () => {
    const to32: SchemaPlan = { baseline: baselineSchemaVersion, target: 32, migrations: schemaMigrations, schema: "SELECT 1" };
    const db = new PGlite();
    try {
      await db.exec(frozenBaseline);
      await db.transaction(tx => migrateSchema(connection(tx), to32));
      // A row as version 32 stored it; replica mode skips the relation triggers that need the rest of the owner's records.
      await db.exec(`SET session_replication_role=replica;
INSERT INTO lp2.owner_scopes VALUES('o');
INSERT INTO lp2.account_postings(owner_id,id,transaction_id,account_id,direction,amount,paid_on)
 VALUES('o','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000003','out',600,'2093-06-01');
SET session_replication_role=origin;`);
      await migrateIn(db);
      expect((await db.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: physicalSchemaVersion }]);
      expect((await db.query("SELECT amount,counterparty,description,method FROM lp2.account_postings")).rows).toEqual([{ amount: 600, counterparty: null, description: null, method: null }]);
      // A blank or over-long detail is refused like a title; unknown stays NULL, never an empty string.
      await expect(db.exec("SET session_replication_role=replica; UPDATE lp2.account_postings SET counterparty=' '")).rejects.toThrow(/check/i);
    } finally { await db.close(); }
  }, 120_000);

  it("keeps the shipped 34 to 35 step frozen, independent of the current settings constants", () => {
    // A later change to the settings check needs a new step; editing this one would break upgrades from 34.
    const step = schemaMigrations[34].replace(/\r\n/g, "\n");
    expect(step).toContain("ARRAY['food','sleep','exercise','household','chores','wardrobe','work','learning']::text[]");
    expect(createHash("sha256").update(step).digest("hex")).toBe("a2c3232f151e99ae3e9b7215b8a73f58f64dbdd262b35400021be9ff445b2375");
  });

  it("upgrades 34 to 35 giving stored settings chores right after household, visible only where household was", async () => {
    const to34: SchemaPlan = { baseline: baselineSchemaVersion, target: 34, migrations: schemaMigrations, schema: "SELECT 1" };
    const flags = { home_health: true, home_work: false, search_health: true, search_work: true, external_ai_health: false, external_ai_work: false };
    const stored = {
      visible: { domain_order: ["learning", "household", "food", "sleep", "exercise", "wardrobe", "work"], visible_domains: ["work", "household", "food"], pinned_domains: ["food"] },
      hidden: { domain_order: ["food", "sleep", "exercise", "wardrobe", "work", "learning", "household"], visible_domains: ["food", "sleep"], pinned_domains: [] },
      pinned: { domain_order: ["household", "food", "sleep", "exercise", "wardrobe", "work", "learning"], visible_domains: ["household"], pinned_domains: ["household"] },
    };
    const db = new PGlite();
    try {
      await db.exec(frozenBaseline);
      await db.transaction(tx => migrateSchema(connection(tx), to34));
      // A version-34 check refuses an eighth area, so chores cannot already be stored.
      await expect(db.query("SELECT lp2.valid_settings_config($1::jsonb) AS valid", [JSON.stringify({ ...flags, ...stored.hidden, domain_order: [...stored.hidden.domain_order, "chores"] })])).resolves.toMatchObject({ rows: [{ valid: false }] });
      // Rows as version 34 stored them; replica mode skips the relation triggers that need the rest of the owner's records.
      const ids = Object.keys(stored).map((_, index) => `00000000-0000-4000-8000-00000000000${index + 1}`);
      await db.exec("SET session_replication_role=replica");
      for (const [index, config] of Object.values(stored).entries()) {
        await db.query("INSERT INTO lp2.owner_scopes VALUES($1)", [`o${index}`]);
        await db.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'owner_settings')", [`o${index}`, ids[index]]);
        await db.query("INSERT INTO lp2.owner_settings(owner_id,id,config) VALUES($1,$2,$3::jsonb)", [`o${index}`, ids[index], JSON.stringify({ ...config, ...flags })]);
      }
      await db.exec("SET session_replication_role=origin");
      await migrateIn(db);
      expect((await db.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: physicalSchemaVersion }]);
      const rows = (await db.query<{ owner_id: string; config: Record<string, unknown> }>("SELECT owner_id,config FROM lp2.owner_settings ORDER BY owner_id")).rows;
      expect(rows.map(row => row.config)).toEqual([
        { ...flags, domain_order: ["learning", "household", "chores", "food", "sleep", "exercise", "wardrobe", "work"], visible_domains: ["work", "household", "chores", "food"], pinned_domains: ["food"] },
        { ...flags, domain_order: ["food", "sleep", "exercise", "wardrobe", "work", "learning", "household", "chores"], visible_domains: ["food", "sleep"], pinned_domains: [] },
        { ...flags, domain_order: ["household", "chores", "food", "sleep", "exercise", "wardrobe", "work", "learning"], visible_domains: ["household", "chores"], pinned_domains: ["household"] },
      ]);
      // Every migrated configuration is one the app reads, and chores can now be pinned on its own.
      for (const row of rows) expect(settingsConfigSchema.safeParse(row.config).success).toBe(true);
      await expect(db.query("UPDATE lp2.owner_settings SET config=jsonb_set(config,'{pinned_domains}','[\"chores\"]') WHERE owner_id='o2'")).resolves.toBeDefined();
    } finally { await db.close(); }
  }, 120_000);

  it("keeps the shipped 36 to 37 step frozen, independent of the current settings constants", () => {
    // #231 B08: the settings check of recording_depth and hidden_management ships as this text; a later change is a new step.
    const step = schemaMigrations[36].replace(/\r\n/g, "\n");
    expect(step).toContain("ARRAY['auto_only','diff_only','detailed']::text[]");
    expect(step).toContain("ARRAY['time','reviews','goals','procedures','projects','products']::text[]");
    expect(createHash("sha256").update(step).digest("hex")).toBe("960e3a6656fb213a3db20118f2adb4af0db27acf090425eb02d0e73b5f0a6f2d");
  });

  it("upgrades 36 to 37 leaving stored settings rows and revisions unchanged, all still valid", async () => {
    const to36: SchemaPlan = { baseline: baselineSchemaVersion, target: 36, migrations: schemaMigrations, schema: "SELECT 1" };
    const flags = { home_health: true, home_work: false, search_health: false, search_work: true, external_ai_health: false, external_ai_work: false };
    const order = ["food", "sleep", "exercise", "household", "chores", "wardrobe", "work", "learning"];
    // Configurations as version 36 stored them: no recording_depth and no hidden_management, any order, hidden areas and pins.
    const stored = [
      { ...flags, domain_order: order, visible_domains: order, pinned_domains: [] },
      { ...flags, domain_order: [...order].reverse(), visible_domains: ["work", "food", "chores"], pinned_domains: ["work", "chores"] },
      { ...flags, domain_order: order, visible_domains: [], pinned_domains: [] },
    ];
    const db = new PGlite();
    try {
      await db.exec(frozenBaseline);
      await db.transaction(tx => migrateSchema(connection(tx), to36));
      // A version-36 check refuses the new keys, so no row can hold them yet.
      await expect(db.query("SELECT lp2.valid_settings_config($1::jsonb) AS valid", [JSON.stringify({ ...stored[0], hidden_management: [] })])).resolves.toMatchObject({ rows: [{ valid: false }] });
      const ids = stored.map((_, index) => `00000000-0000-4000-8000-00000000001${index}`);
      await db.exec("SET session_replication_role=replica");
      for (const [index, config] of stored.entries()) {
        await db.query("INSERT INTO lp2.owner_scopes VALUES($1)", [`o${index}`]);
        await db.query("INSERT INTO lp2.records(owner_id,id,record_type) VALUES($1,$2,'owner_settings')", [`o${index}`, ids[index]]);
        await db.query("INSERT INTO lp2.owner_settings(owner_id,id,config) VALUES($1,$2,$3::jsonb)", [`o${index}`, ids[index], JSON.stringify(config)]);
      }
      await db.exec("SET session_replication_role=origin");
      const text = async () => (await db.query<{ owner_id: string; config: string; revision: number }>("SELECT s.owner_id,s.config::text AS config,r.revision FROM lp2.owner_settings s JOIN lp2.records r USING(owner_id,id) ORDER BY s.owner_id")).rows;
      const before = await text();
      await migrateIn(db);
      expect((await db.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: physicalSchemaVersion }]);
      // Neither the stored text nor the revision changes: the step only replaces the check.
      expect(await text()).toEqual(before);
      const rows = (await db.query<{ config: Record<string, unknown> }>("SELECT config FROM lp2.owner_settings ORDER BY owner_id")).rows;
      expect(rows.map(row => row.config)).toEqual(stored);
      for (const row of rows) {
        expect(row.config).not.toHaveProperty("recording_depth");
        expect(settingsConfigSchema.safeParse(row.config).success).toBe(true);
        await expect(db.query("SELECT lp2.valid_settings_config($1::jsonb) AS valid", [JSON.stringify(row.config)])).resolves.toMatchObject({ rows: [{ valid: true }] });
      }
      // The version 37 check accepts the new keys on an upgraded store.
      await expect(db.query("SELECT lp2.valid_settings_config($1::jsonb) AS valid", [JSON.stringify({ ...stored[0], hidden_management: ["goals"], recording_depth: Object.fromEntries(order.map(area => [area, "diff_only"])) })])).resolves.toMatchObject({ rows: [{ valid: true }] });
    } finally { await db.close(); }
  }, 120_000);

  it("applies steps in order and rolls every step back when a later one fails", async () => {
    const schema = `CREATE SCHEMA IF NOT EXISTS lp2;
CREATE TABLE IF NOT EXISTS lp2.schema_version(singleton boolean PRIMARY KEY DEFAULT true, version integer NOT NULL);
INSERT INTO lp2.schema_version VALUES(true,3) ON CONFLICT DO NOTHING;
DO $$ BEGIN IF (SELECT version FROM lp2.schema_version) <> 3 THEN RAISE EXCEPTION 'LP2 physical schema version is incompatible'; END IF; END $$;
CREATE TABLE IF NOT EXISTS lp2.items(id integer PRIMARY KEY, label text NOT NULL);`;
    const plan = (second: string): SchemaPlan => ({ baseline: 1, target: 3, schema, migrations: {
      1: "CREATE TABLE lp2.items(id integer PRIMARY KEY); INSERT INTO lp2.items VALUES(1)",
      2: second,
    } });
    const db = new PGlite();
    try {
      await db.exec("CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY DEFAULT true, version integer NOT NULL); INSERT INTO lp2.schema_version VALUES(true,1)");
      await expect(initializeIn(db, plan("SELECT synthetic_failure()"))).rejects.toThrow();
      expect((await db.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: 1 }]);
      expect((await db.query("SELECT to_regclass('lp2.items') IS NULL AS absent")).rows).toEqual([{ absent: true }]);

      await initializeIn(db, plan("ALTER TABLE lp2.items ADD COLUMN label text NOT NULL DEFAULT 'kept'"));
      expect((await db.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: 3 }]);
      expect((await db.query("SELECT id, label FROM lp2.items")).rows).toEqual([{ id: 1, label: "kept" }]);
    } finally { await db.close(); }
  });

  it("refuses a missing step instead of skipping it", async () => {
    const db = new PGlite();
    try {
      await db.exec("CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY DEFAULT true, version integer NOT NULL); INSERT INTO lp2.schema_version VALUES(true,1)");
      await expect(initializeSchema(connection(db), { baseline: 1, target: 3, schema: "SELECT 1", migrations: { 1: "SELECT 1" } })).rejects.toThrow(/migration from version 2 is missing/);
    } finally { await db.close(); }
  });

  it("refuses a layout older than the baseline without migrating or changing it", async () => {
    const db = new PGlite();
    try {
      await db.exec(`CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY,version integer); INSERT INTO lp2.schema_version VALUES(true,${baselineSchemaVersion - 1})`);
      await expect(initializeIn(db)).rejects.toThrow(/version is incompatible/);
      expect((await db.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: baselineSchemaVersion - 1 }]);
      expect((await db.query("SELECT 1 FROM pg_tables WHERE schemaname='lp2' AND tablename='records'")).rows).toHaveLength(0);
    } finally { await db.close(); }
  });
});

describe("LP2 PostgreSQL schema initialization", () => {
  it("runs the upgrade under a transaction-scoped advisory lock and commits", async () => {
    const statements: string[] = [];
    let released = false;
    const pool = { connect: async () => ({
      query: async (sql: string) => {
        statements.push(sql.trim().split("\n")[0]);
        if (sql.includes("to_regclass('lp2.schema_version') IS NOT NULL")) return { rows: [{ present: false }] };
        return { rows: [] };
      },
      release: () => { released = true; },
    }) } as unknown as Pool;
    await new PgLp2Store(pool).initialize();
    expect(statements.slice(0, 2)).toEqual(["BEGIN", `SELECT pg_advisory_xact_lock(${schemaLockKey})`]);
    expect(statements.at(-1)).toBe("COMMIT");
    expect(released).toBe(true);
  });

  it("rolls back and rethrows the original failure", async () => {
    const original = new Error("synthetic schema failure");
    const statements: string[] = [];
    let released: Error | undefined | null = null;
    const pool = { connect: async () => ({
      query: async (sql: string) => {
        statements.push(sql);
        if (sql.includes("to_regclass")) throw original;
        return { rows: [] };
      },
      release: (error?: Error) => { released = error; },
    }) } as unknown as Pool;
    await expect(new PgLp2Store(pool).initialize()).rejects.toBe(original);
    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(released).toBeUndefined();
  });

  const url = process.env.LIFEPILOT_LP2_TEST_DATABASE_URL;
  /** Runs work against a new empty database on the test cluster and drops it afterwards. */
  async function withDatabase(work: (connectionString: string) => Promise<void>) {
    const admin = new Pool({ connectionString: url, max: 1 });
    const name = `lifepilot_lp2_migration_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const target = new URL(url!); target.pathname = `/${name}`;
    try { await work(target.toString()); }
    finally { await dropTestDatabase(admin, name); await admin.end(); }
  }
  const pgQuery = (pool: Pool): Query => async <R extends object>(sql: string) => ({ rows: (await pool.query(sql)).rows as R[] });

  it.skipIf(!url)("applies a non-idempotent step exactly once when two instances start together on real PostgreSQL", async () => {
    // Step 1 inserts a fixed key: a second application would violate the primary key and fail that instance.
    const plan: SchemaPlan = { baseline: 1, target: 2, migrations: { 1: "INSERT INTO lp2.applied(step) VALUES(1); SELECT pg_sleep(0.5)" }, schema: `CREATE SCHEMA IF NOT EXISTS lp2;
CREATE TABLE IF NOT EXISTS lp2.schema_version(singleton boolean PRIMARY KEY DEFAULT true, version integer NOT NULL);
INSERT INTO lp2.schema_version VALUES(true,2) ON CONFLICT DO NOTHING;
DO $$ BEGIN IF (SELECT version FROM lp2.schema_version) <> 2 THEN RAISE EXCEPTION 'LP2 physical schema version is incompatible'; END IF; END $$;` };
    await withDatabase(async connectionString => {
      const seed = new Pool({ connectionString, max: 1 });
      const stores = [0, 1].map(() => new PgLp2Store(new Pool({ connectionString, max: 2 }), { schemaPlan: plan }));
      try {
        await seed.query("CREATE SCHEMA lp2; CREATE TABLE lp2.schema_version(singleton boolean PRIMARY KEY DEFAULT true, version integer NOT NULL); INSERT INTO lp2.schema_version VALUES(true,1); CREATE TABLE lp2.applied(step integer PRIMARY KEY)");
        await Promise.all(stores.map(store => store.initialize()));
        expect((await seed.query("SELECT step FROM lp2.applied")).rows).toEqual([{ step: 1 }]);
        expect((await seed.query("SELECT version FROM lp2.schema_version")).rows).toEqual([{ version: 2 }]);
      } finally { await Promise.all(stores.map(store => store.close())); await seed.end(); }
    });
  }, 60_000);

  it.skipIf(!url)("migrates the frozen baseline to the fresh layout on real PostgreSQL", async () => {
    await withDatabase(async upgradedUrl => withDatabase(async freshUrl => {
      const upgraded = new Pool({ connectionString: upgradedUrl, max: 1 }), freshPool = new Pool({ connectionString: freshUrl, max: 1 });
      const fresh = new PgLp2Store(new Pool({ connectionString: freshUrl, max: 1 }));
      try {
        await upgraded.query(frozenBaseline);
        const client = await upgraded.connect();
        try {
          await client.query("BEGIN");
          await migrateSchema({ exec: sql => client.query(sql), query: async <R extends object>(sql: string) => ({ rows: (await client.query(sql)).rows as R[] }) });
          await client.query("COMMIT");
        } finally { client.release(); }
        await fresh.initialize();
        expect(await catalog(pgQuery(upgraded))).toEqual(await catalog(pgQuery(freshPool)));
      } finally { await fresh.close(); await upgraded.end(); await freshPool.end(); }
    }));
  }, 120_000);
});
