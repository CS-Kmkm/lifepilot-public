import { aiQueueMigrationSql } from "./ai-context-schema";
import { postingDetailsSql } from "./finance-schema";
import { measurementMetricCheck } from "./health-schema";
import { coverageDetailsSql } from "./ingestion-schema";
import { physicalSchemaVersion, rateLimitsTableSql, schemaSql } from "./schema";
import { settingsAreasMigrationSql } from "./settings-schema";

/** Oldest physical version that is upgraded in place; older layouts stay refused by schemaSql. */
export const baselineSchemaVersion = 30;
/**
 * schemaMigrations[v] upgrades a database at physical version v to v + 1 inside the initialization
 * transaction. Raising physicalSchemaVersion requires the step from the previous version: the tests
 * apply every step to the frozen version-30 DDL and compare the result with a fresh schemaSql database.
 */
export const schemaMigrations: Readonly<Record<number, string>> = {
  // 31: the login limit moves from public.lifepilot_rate_limits into lp2. Old windows are not copied.
  30: rateLimitsTableSql,
  // 32: the asynchronous AI consultation (#182): queue columns and states, answers, worker status, credentials and reports.
  31: aiQueueMigrationSql,
  // 33: a payment log's counterparty, description and method on each account posting (#180). Existing postings keep NULL.
  32: `ALTER TABLE lp2.account_postings ${postingDetailsSql.split(",").map(column => `ADD COLUMN ${column}`).join(",")};`,
  // 34: a day's step count as a measurement, and what each Apple Health import covered (#200). Existing rows keep NULL.
  33: `ALTER TABLE lp2.health_measurements DROP CONSTRAINT health_measurements_check, ADD CONSTRAINT health_measurements_check ${measurementMetricCheck};
ALTER TABLE lp2.coverage ${coverageDetailsSql.split(", ").map(column => `ADD COLUMN ${column}`).join(",")};`,
  // 35: chores becomes its own navigation area in the display settings (#214); stored settings get it after household.
  34: settingsAreasMigrationSql,
};
/** Transaction-scoped advisory lock key, so concurrent cold starts upgrade once (works behind a transaction pooler). */
export const schemaLockKey = 0x4c503253; // "LP2S"

export interface SchemaConnection {
  exec(sql: string): Promise<unknown>;
  query<R extends object>(sql: string): Promise<{ rows: R[] }>;
}
export interface SchemaPlan { baseline: number; target: number; migrations: Readonly<Record<number, string>>; schema: string }
const currentPlan: SchemaPlan = { baseline: baselineSchemaVersion, target: physicalSchemaVersion, migrations: schemaMigrations, schema: schemaSql };

/** Upgrades a supported older layout step by step; any other version is left for schemaSql to refuse. */
export async function migrateSchema(db: SchemaConnection, plan: SchemaPlan = currentPlan) {
  const [{ present }] = (await db.query<{ present: boolean }>("SELECT to_regclass('lp2.schema_version') IS NOT NULL AS present")).rows;
  if (!present) return;
  const rows = (await db.query<{ version: number }>("SELECT version FROM lp2.schema_version WHERE singleton")).rows;
  const found = rows.length ? Number(rows[0].version) : undefined;
  if (found === undefined || found < plan.baseline || found >= plan.target) return;
  for (let version = found; version < plan.target; version++) {
    const step = plan.migrations[version];
    if (step === undefined) throw new Error(`LP2 physical schema migration from version ${version} is missing`);
    await db.exec(step);
    await db.exec(`UPDATE lp2.schema_version SET version=${version + 1} WHERE singleton`);
  }
}

/**
 * Migrates, then runs the idempotent schema, which refuses any version other than the target.
 * The caller owns the transaction, so a failed step leaves nothing behind.
 */
export async function initializeSchema(db: SchemaConnection, plan: SchemaPlan = currentPlan) {
  await migrateSchema(db, plan);
  await db.exec(plan.schema);
}
