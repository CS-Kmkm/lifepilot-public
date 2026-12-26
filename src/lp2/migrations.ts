import { aiQueueMigrationSql } from "./ai-context-schema";
import { postingDetailsSql } from "./finance-schema";
import { measurementMetricCheck } from "./health-schema";
import { coverageDetailsSql } from "./ingestion-schema";
import { diaryIngestionDetailTriggersSql, diaryIngestionSchemaSql } from "./diary-ingestion-schema";
import { physicalSchemaVersion, rateLimitsTableSql, schemaSql } from "./schema";

/** Oldest physical version that is upgraded in place; older layouts stay refused by schemaSql. */
export const baselineSchemaVersion = 30;
/**
 * 34 -> 35 (#214), frozen as it shipped: the settings check accepts the eight navigation areas (chores right after
 * household) and the nine keys of that version, and each stored configuration gets chores after household in the
 * order, and among the visible areas exactly when household is visible. Pins are unchanged. Never derive this text
 * from current constants: a later change to the settings check is a new step.
 */
const settingsAreasMigrationV35 = `CREATE OR REPLACE FUNCTION lp2.valid_settings_config(config jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE ordered text[]; visible text[]; pinned text[]; BEGIN
 IF jsonb_typeof(config) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 IF ARRAY(SELECT k FROM jsonb_object_keys(config) k ORDER BY k COLLATE "C") IS DISTINCT FROM ARRAY['domain_order','external_ai_health','external_ai_work','home_health','home_work','pinned_domains','search_health','search_work','visible_domains']::text[] THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM unnest(ARRAY['home_health','home_work','search_health','search_work','external_ai_health','external_ai_work']::text[]) k WHERE jsonb_typeof(config->k)<>'boolean') THEN RETURN false; END IF;
 ordered := lp2.settings_domains(config->'domain_order'); visible := lp2.settings_domains(config->'visible_domains'); pinned := lp2.settings_domains(config->'pinned_domains');
 IF ordered IS NULL OR visible IS NULL OR pinned IS NULL THEN RETURN false; END IF;
 IF cardinality(ordered)<>8 OR NOT ordered <@ ARRAY['food','sleep','exercise','household','chores','wardrobe','work','learning']::text[] OR NOT ARRAY['food','sleep','exercise','household','chores','wardrobe','work','learning']::text[] <@ ordered THEN RETURN false; END IF;
 IF NOT visible <@ ARRAY['food','sleep','exercise','household','chores','wardrobe','work','learning']::text[] OR cardinality(visible)<>(SELECT count(DISTINCT v) FROM unnest(visible) v) THEN RETURN false; END IF;
 IF cardinality(pinned)>2 OR NOT pinned <@ visible OR cardinality(pinned)<>(SELECT count(DISTINCT v) FROM unnest(pinned) v) THEN RETURN false; END IF;
 RETURN true;
END $$;
UPDATE lp2.owner_settings SET config=config||jsonb_build_object('domain_order',(SELECT jsonb_agg(e ORDER BY n,k) FROM (SELECT e,n,0 AS k FROM jsonb_array_elements(config->'domain_order') WITH ORDINALITY AS t(e,n)
 UNION ALL SELECT '"chores"'::jsonb,n,1 FROM jsonb_array_elements(config->'domain_order') WITH ORDINALITY AS t(e,n) WHERE e='"household"'::jsonb) s))
 ||CASE WHEN config->'visible_domains' ? 'household' THEN jsonb_build_object('visible_domains',(SELECT jsonb_agg(e ORDER BY n,k) FROM (SELECT e,n,0 AS k FROM jsonb_array_elements(config->'visible_domains') WITH ORDINALITY AS t(e,n)
 UNION ALL SELECT '"chores"'::jsonb,n,1 FROM jsonb_array_elements(config->'visible_domains') WITH ORDINALITY AS t(e,n) WHERE e='"household"'::jsonb) s)) ELSE '{}'::jsonb END;`;
/**
 * 35 -> 36 (#230 C05): the diary ingestion tables, their detail type checks, and the record types they register. The record
 * type list is frozen as it ships: a later record type is a new step that replaces this constraint again.
 */
const diaryIngestionMigrationV36 = `${diaryIngestionSchemaSql}
${diaryIngestionDetailTriggersSql}
ALTER TABLE lp2.records DROP CONSTRAINT records_record_type_check, ADD CONSTRAINT records_record_type_check CHECK(record_type IN ('owner_settings','ai_permission','ai_context','product','purchase','purchase_line','stock_movement','account','transaction','allocation','source_connection','source_item','coverage','activity','schedule','context','routine','task','goal','goal_progress','goal_milestone','procedure','procedure_step','sleep_observation','health_measurement','exercise_menu','exercise_entry','work_session','learning_material','learning_session','owned_item','outfit','wear','care','household_chore','inventory_state','stock_observation','food_entry','household_consumption','account_posting','transaction_domain_allocation','finance_budget','finance_contract','finance_bill','bill_match','source_rule','diary_ingestion_permission','diary_ingestion_source','diary_ingestion_job'));`;
/**
 * 36 -> 37 (#218), frozen as it ships: the settings check also accepts recording_depth (the depth of every area while
 * used) and hidden_management (hidden whole-life menu entries), each optional. Stored configurations are not
 * rewritten: one without them behaves as every shown area 詳しく and nothing hidden, as before. Never derive this text
 * from current constants: a later change to the settings check is a new step.
 */
const settingsDepthMigrationV37 = `CREATE OR REPLACE FUNCTION lp2.valid_settings_config(config jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE ordered text[]; visible text[]; pinned text[]; hidden text[]; BEGIN
 IF jsonb_typeof(config) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 IF ARRAY(SELECT k FROM jsonb_object_keys(config) k WHERE k<>ALL(ARRAY['hidden_management','recording_depth']::text[]) ORDER BY k COLLATE "C") IS DISTINCT FROM ARRAY['domain_order','external_ai_health','external_ai_work','home_health','home_work','pinned_domains','search_health','search_work','visible_domains']::text[] THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM unnest(ARRAY['home_health','home_work','search_health','search_work','external_ai_health','external_ai_work']::text[]) k WHERE jsonb_typeof(config->k)<>'boolean') THEN RETURN false; END IF;
 ordered := lp2.settings_domains(config->'domain_order'); visible := lp2.settings_domains(config->'visible_domains'); pinned := lp2.settings_domains(config->'pinned_domains');
 IF ordered IS NULL OR visible IS NULL OR pinned IS NULL THEN RETURN false; END IF;
 IF cardinality(ordered)<>8 OR NOT ordered <@ ARRAY['food','sleep','exercise','household','chores','wardrobe','work','learning']::text[] OR NOT ARRAY['food','sleep','exercise','household','chores','wardrobe','work','learning']::text[] <@ ordered THEN RETURN false; END IF;
 IF NOT visible <@ ARRAY['food','sleep','exercise','household','chores','wardrobe','work','learning']::text[] OR cardinality(visible)<>(SELECT count(DISTINCT v) FROM unnest(visible) v) THEN RETURN false; END IF;
 IF cardinality(pinned)>2 OR NOT pinned <@ visible OR cardinality(pinned)<>(SELECT count(DISTINCT v) FROM unnest(pinned) v) THEN RETURN false; END IF;
 IF config ? 'recording_depth' THEN
  IF jsonb_typeof(config->'recording_depth') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF ARRAY(SELECT k FROM jsonb_object_keys(config->'recording_depth') k ORDER BY k COLLATE "C") IS DISTINCT FROM ARRAY['chores','exercise','food','household','learning','sleep','wardrobe','work']::text[] THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_each(config->'recording_depth') d WHERE jsonb_typeof(d.value)<>'string' OR NOT (d.value#>>'{}')=ANY(ARRAY['auto_only','diff_only','detailed']::text[])) THEN RETURN false; END IF;
 END IF;
 IF config ? 'hidden_management' THEN
  hidden := lp2.settings_domains(config->'hidden_management');
  IF hidden IS NULL OR NOT hidden <@ ARRAY['time','reviews','goals','procedures','projects','products']::text[] OR cardinality(hidden)<>(SELECT count(DISTINCT v) FROM unnest(hidden) v) THEN RETURN false; END IF;
 END IF;
 RETURN true;
END $$;`;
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
  34: settingsAreasMigrationV35,
  // 36: the permissioned diary ingestion bridge (#230 C05), separate from the food_planning AI permission. No rows change.
  35: diaryIngestionMigrationV36,
  // 37: recording depth per area and hidden whole-life menu entries in the display settings (#218). No rows change.
  36: settingsDepthMigrationV37,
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
