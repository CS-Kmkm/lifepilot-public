import { settingsDetailTypes, settingsSchemaSql } from "./settings-schema";
import { routineScheduleSchemaSql } from "./routine-schedules";
import { aiContextDetailTypes, aiContextSchemaSql } from "./ai-context-schema";
import { productLifecycleSchemaSql } from "./product-lifecycle-schema";
import { purchaseReconciliationSchemaSql } from "./purchase-reconciliation-schema";
import { coverageDetailsSql, ingestionDetailTypes, ingestionSchemaSql } from "./ingestion-schema";
import { householdConsumptionDetailTypes, householdConsumptionSchemaSql } from "./household-consumption-schema";
import { foodDetailTypes, foodSchemaSql } from "./food-schema";
import { financeDetailTypes, financeSchemaSql } from "./finance-schema";
import { wardrobeDetailTypes, wardrobeSchemaSql } from "./wardrobe-schema";
import { workLearningDetailTypes, workLearningSchemaSql } from "./work-learning-schema";
import { exerciseDetailTypes, exerciseSchemaSql } from "./exercise-schema";
import { healthDetailTypes, healthSchemaSql } from "./health-schema";
import { advancedPlanningDetailTypes, advancedPlanningSchemaSql } from "./advanced-planning-schema";
import { planningDetailTypes, planningSchemaSql } from "./planning-schema";
import { householdDetailTypes, householdSchemaSql } from "./household-schema";
import { inventoryDetailTypes, inventorySchemaSql } from "./inventory-schema";
import { diaryIngestionDetailTriggersSql, diaryIngestionDetailTypes, diaryIngestionSchemaSql } from "./diary-ingestion-schema";

export const detailTypes = {
  ...settingsDetailTypes, ...aiContextDetailTypes,
  products: "product", purchases: "purchase", purchase_lines: "purchase_line",
  stock_movements: "stock_movement", accounts: "account", transactions: "transaction",
  allocations: "allocation", source_connections: "source_connection", source_items: "source_item", coverage: "coverage",
  activities: "activity", schedules: "schedule",
  ...planningDetailTypes, ...advancedPlanningDetailTypes, ...healthDetailTypes, ...exerciseDetailTypes, ...workLearningDetailTypes, ...wardrobeDetailTypes, ...householdDetailTypes, ...inventoryDetailTypes, ...foodDetailTypes, ...householdConsumptionDetailTypes, ...financeDetailTypes, ...ingestionDetailTypes,
} as const;
/** Every lp2.records type: the detail types, then the #230 diary ingestion types (registered, outside detailTypes). */
export const recordTypes = [...Object.values(detailTypes), ...Object.values(diaryIngestionDetailTypes)] as const;
/**
 * Physical layout version. Versions from baselineSchemaVersion upgrade in place through schemaMigrations
 * (migrations.ts); older versions are refused, never converted.
 */
export const physicalSchemaVersion = 36;

import { activityKinds, maximumActivityTitleLength } from "./types";
import { maximumDurationMinutes, maximumInstant, maximumIntervalMinutes, maximumLocalDate, minimumInstant, minimumLocalDate, minuteMs, zoneNamePattern } from "./time";

export { maximumQuantity, maximumQuantityScaled, quantityScale, quantityToScaled } from "./quantities";

const money = "double precision NOT NULL CHECK (amount >= 0 AND amount <= 9007199254740991 AND amount = floor(amount))";
// Float8 represents every supported JPY integer exactly; checks reject fractions,
// NaN and infinities while both pg and PGlite return the same JavaScript number.
// Shared by Activity and Schedule intervals: whole minutes, supported range, end after start, at most 31 days.
const intervalCheck = `CHECK(start_at IS NULL OR (start_at >= timestamptz '${new Date(minimumInstant * minuteMs).toISOString()}' AND end_at <= timestamptz '${new Date(maximumInstant * minuteMs).toISOString()}' AND end_at > start_at
 AND extract(epoch FROM start_at) % 60 = 0 AND extract(epoch FROM end_at) % 60 = 0
 AND extract(epoch FROM end_at) - extract(epoch FROM start_at) <= ${maximumIntervalMinutes * 60}))`;
const titleCheck = `length(title) BETWEEN 1 AND ${maximumActivityTitleLength} AND title=btrim(title)`;
const localDateCheck = `local_date date CHECK(local_date BETWEEN '${minimumLocalDate}' AND '${maximumLocalDate}')`;
const detail = (name: string, columns: string) => `CREATE TABLE IF NOT EXISTS lp2.${name} (
 owner_id text NOT NULL, id uuid NOT NULL, ${columns}, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);`;

/** Login attempt windows, shared before any owner is known, so outside owner scopes. Added in version 31. */
export const rateLimitsTableSql = `CREATE TABLE IF NOT EXISTS lp2.rate_limits(limiter_key text PRIMARY KEY CHECK(length(limiter_key) BETWEEN 1 AND 200),
 attempts jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(attempts)='array'), updated_at timestamptz NOT NULL DEFAULT now());`;

export const schemaSql = `
CREATE SCHEMA IF NOT EXISTS lp2;
DO $$ BEGIN
 IF to_regclass('lp2.schema_version') IS NULL AND EXISTS(SELECT 1 FROM pg_tables WHERE schemaname='lp2') THEN
 RAISE EXCEPTION 'LP2 unversioned schema is incompatible; initialize a new database'; END IF;
END $$;
CREATE TABLE IF NOT EXISTS lp2.schema_version(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), version integer NOT NULL);
INSERT INTO lp2.schema_version(singleton,version) VALUES(true,${physicalSchemaVersion}) ON CONFLICT DO NOTHING;
DO $$ BEGIN
 IF (SELECT version FROM lp2.schema_version WHERE singleton) IS DISTINCT FROM ${physicalSchemaVersion} THEN
 RAISE EXCEPTION 'LP2 physical schema version is incompatible'; END IF;
END $$;
-- A retained draft layout used permanent session/activity uniqueness. Refuse it rather than silently preserving incompatible semantics.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
 WHERE n.nspname='lp2' AND t.relname IN ('work_sessions','learning_sessions') AND c.contype='u'
 AND pg_get_constraintdef(c.oid) LIKE 'UNIQUE (owner_id, activity_id)%') THEN
 RAISE EXCEPTION 'LP2 draft permanent session uniqueness is incompatible; initialize a new database'; END IF;
END $$;
CREATE TABLE IF NOT EXISTS lp2.owner_scopes(owner_id text PRIMARY KEY CHECK(length(owner_id)>0));
${rateLimitsTableSql}
CREATE TABLE IF NOT EXISTS lp2.records(
 owner_id text NOT NULL REFERENCES lp2.owner_scopes(owner_id) ON DELETE RESTRICT,
 id uuid NOT NULL, record_type text NOT NULL CHECK(record_type IN (${recordTypes.map(t => `'${t}'`).join(",")})),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','cancelled','deleted')),
 CHECK(record_type NOT IN ('activity','schedule','context','task','routine','goal','goal_progress','goal_milestone','procedure','procedure_step','sleep_observation','health_measurement','exercise_menu','exercise_entry','work_session','learning_material','learning_session','household_chore','inventory_state','stock_movement','stock_observation','food_entry','household_consumption') OR status IN ('active','cancelled')),
 certainty text NOT NULL DEFAULT 'user_confirmed' CHECK(certainty IN ('unknown','estimated','observed','user_confirmed')),
 source_item_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,id));
${detail("products", "name text NOT NULL, unit text NOT NULL, product_kind text NOT NULL CHECK(product_kind IN ('material','prepared','durable'))")}
${detail("purchases", "title text NOT NULL, purchased_on date")}
${detail("purchase_lines", `purchase_id uuid NOT NULL, product_id uuid NOT NULL,
 quantity numeric CHECK(quantity>0 AND quantity<=1000000000 AND quantity=round(quantity,6)), amount ${money},
 stock_effect text NOT NULL CHECK(stock_effect IN ('receive','none')),
 FOREIGN KEY(owner_id,purchase_id) REFERENCES lp2.purchases(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT`)}
-- A movement is a positive magnitude or explicit unknown; its sign comes from its kind. Placement is explicit;
-- the coverage cohort is the root introduction revision and every replacement inherits it (inventory-schema.ts).
${detail("stock_movements", `product_id uuid NOT NULL, purchase_line_id uuid,
 movement_kind text NOT NULL CHECK(movement_kind IN ('receive','use','discard','return')),
 quantity numeric CHECK(quantity>0 AND quantity<=1000000000 AND quantity=round(quantity,6)),
 position_kind text NOT NULL CHECK(position_kind IN ('before_first','after_observation','unresolved')), anchor_observation_id uuid,
 introduction_revision integer NOT NULL CHECK(introduction_revision>0),
 coverage_revision integer NOT NULL CHECK(coverage_revision>0 AND coverage_revision<=introduction_revision),
 supersedes_id uuid, return_proof_line_id uuid, occurred_on date CHECK(occurred_on BETWEEN '${minimumLocalDate}' AND '${maximumLocalDate}'),
 CHECK((position_kind='after_observation')=(anchor_observation_id IS NOT NULL)),
 CHECK(purchase_line_id IS NULL OR movement_kind='receive'), CHECK(return_proof_line_id IS NULL OR movement_kind='return'),
 CHECK(supersedes_id IS DISTINCT FROM id),
 CHECK((supersedes_id IS NULL AND coverage_revision=introduction_revision) OR (supersedes_id IS NOT NULL AND coverage_revision<introduction_revision)),
 UNIQUE(owner_id,supersedes_id),
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,purchase_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,supersedes_id) REFERENCES lp2.stock_movements(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,return_proof_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`)}
${detail("accounts", "name text NOT NULL")}
${detail("transactions", `purchase_id uuid, account_id uuid, kind text NOT NULL CHECK(kind IN ('income','expense','refund','transfer')),
 amount ${money}, refund_of uuid, CHECK((kind='refund')=(refund_of IS NOT NULL)), CHECK(id IS DISTINCT FROM refund_of),
 FOREIGN KEY(owner_id,purchase_id) REFERENCES lp2.purchases(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,account_id) REFERENCES lp2.accounts(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,refund_of) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`)}
${detail("allocations", `transaction_id uuid NOT NULL, purchase_line_id uuid NOT NULL, refund_of_allocation_id uuid, amount ${money},
 FOREIGN KEY(owner_id,refund_of_allocation_id) REFERENCES lp2.allocations(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,transaction_id) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,purchase_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT`)}
CREATE TABLE IF NOT EXISTS lp2.domain_assignments(owner_id text NOT NULL,record_id uuid NOT NULL,
 domain text NOT NULL CHECK(domain IN ('food','sleep','exercise','household','wardrobe','work','learning')),
 basis text NOT NULL CHECK(basis IN ('user','explicit_context','confirmed_relation','rule_candidate')), confirmed boolean NOT NULL,
 PRIMARY KEY(owner_id,record_id,domain), FOREIGN KEY(owner_id,record_id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT);
CREATE TABLE IF NOT EXISTS lp2.operations(owner_id text NOT NULL REFERENCES lp2.owner_scopes(owner_id) ON DELETE RESTRICT,
 operation_key text NOT NULL CHECK(length(operation_key)>0), request_hash text NOT NULL, result jsonb NOT NULL,
 PRIMARY KEY(owner_id,operation_key));
${detail("source_connections", "name text NOT NULL, authorized boolean NOT NULL DEFAULT false, auto_apply boolean NOT NULL DEFAULT false, external_send boolean NOT NULL DEFAULT false")}
${detail("source_items", `connection_id uuid NOT NULL, external_id text, source_revision text, content_hash text NOT NULL, raw_text text NOT NULL,
 state text NOT NULL CHECK(state IN ('received','parsed','needs_review','ready','applied','reconciled','rejected','failed')),
 FOREIGN KEY(owner_id,connection_id) REFERENCES lp2.source_connections(owner_id,id) ON DELETE RESTRICT`)}
${detail("coverage", `connection_id uuid NOT NULL, data_type text NOT NULL, from_date date NOT NULL, to_date date NOT NULL,
 state text NOT NULL CHECK(state IN ('unconnected','success','partial','failed','stopped')), CHECK(from_date<=to_date), ${coverageDetailsSql},
 FOREIGN KEY(owner_id,connection_id) REFERENCES lp2.source_connections(owner_id,id) ON DELETE RESTRICT`)}
${detail("activities", `title text CHECK(${titleCheck}),
 activity_kind text NOT NULL CHECK(activity_kind IN (${activityKinds.map(k => `'${k}'`).join(",")})),
 time_kind text NOT NULL CHECK(time_kind IN ('interval','duration','unknown')),
 start_at timestamptz, end_at timestamptz, timezone text CHECK(timezone ~ '${zoneNamePattern}'),
 ${localDateCheck}, duration_minutes integer CHECK(duration_minutes BETWEEN 1 AND ${maximumDurationMinutes}),
 CHECK((time_kind='interval' AND start_at IS NOT NULL AND end_at IS NOT NULL AND timezone IS NOT NULL AND local_date IS NULL AND duration_minutes IS NULL)
 OR (time_kind='duration' AND start_at IS NULL AND end_at IS NULL AND timezone IS NULL AND local_date IS NOT NULL AND duration_minutes IS NOT NULL)
 OR (time_kind='unknown' AND start_at IS NULL AND end_at IS NULL AND timezone IS NULL AND local_date IS NOT NULL AND duration_minutes IS NULL)),
 ${intervalCheck},
 CHECK(activity_kind<>'bed_interval' OR time_kind='interval'), CHECK(activity_kind<>'generic' OR title IS NOT NULL)`)}
${detail("schedules", `title text NOT NULL CHECK(${titleCheck}),
 time_kind text NOT NULL CHECK(time_kind IN ('interval','date')),
 start_at timestamptz, end_at timestamptz, timezone text CHECK(timezone ~ '${zoneNamePattern}'),
 ${localDateCheck}, estimated_minutes integer CHECK(estimated_minutes BETWEEN 1 AND ${maximumDurationMinutes}),
 occupancy text NOT NULL DEFAULT 'reserved' CHECK(occupancy IN ('reserved','background','protected')),
 CHECK((time_kind='interval' AND start_at IS NOT NULL AND end_at IS NOT NULL AND timezone IS NOT NULL AND local_date IS NULL AND estimated_minutes IS NULL)
 OR (time_kind='date' AND start_at IS NULL AND end_at IS NULL AND timezone IS NULL AND local_date IS NOT NULL)),
 CHECK(occupancy='reserved' OR estimated_minutes IS NULL),
 ${intervalCheck}`)}
-- The link set belongs to the Activity; both ends are same-owner typed records.
CREATE TABLE IF NOT EXISTS lp2.schedule_activity_links(owner_id text NOT NULL, activity_id uuid NOT NULL, schedule_id uuid NOT NULL,
 PRIMARY KEY(owner_id,activity_id,schedule_id),
 FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,schedule_id) REFERENCES lp2.schedules(owner_id,id) ON DELETE RESTRICT);
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='lp2_records_source_fk' AND conrelid='lp2.records'::regclass) THEN
 ALTER TABLE lp2.records ADD CONSTRAINT lp2_records_source_fk FOREIGN KEY(owner_id,source_item_id)
 REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED; END IF;
END $$;
${planningSchemaSql}
${advancedPlanningSchemaSql}
${healthSchemaSql}
${exerciseSchemaSql}
${workLearningSchemaSql}
${wardrobeSchemaSql}
${householdSchemaSql}
${purchaseReconciliationSchemaSql}
${inventorySchemaSql}
${foodSchemaSql}
${routineScheduleSchemaSql}
${productLifecycleSchemaSql}
${householdConsumptionSchemaSql}
${settingsSchemaSql}
${financeSchemaSql}
${ingestionSchemaSql}
${aiContextSchemaSql}
${diaryIngestionSchemaSql}
-- A work background or a protected slot (#97, occupancy <> 'reserved') occupies no time: its kind is fixed at creation, and it is never
-- the plan of an actual, a Task's reserved time, a food plan or an exercise plan, whichever writer links it.
CREATE OR REPLACE FUNCTION lp2.check_schedule_occupancy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.occupancy IS DISTINCT FROM OLD.occupancy THEN RAISE EXCEPTION 'LP2 schedule occupancy is immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS immutable_occupancy ON lp2.schedules;
CREATE TRIGGER immutable_occupancy BEFORE UPDATE ON lp2.schedules FOR EACH ROW EXECUTE FUNCTION lp2.check_schedule_occupancy();
CREATE OR REPLACE FUNCTION lp2.check_background_relations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid := (to_jsonb(NEW)->>CASE WHEN TG_TABLE_NAME='schedules' THEN 'id' ELSE 'schedule_id' END)::uuid;
BEGIN
 IF target IS NULL OR NOT EXISTS(SELECT 1 FROM lp2.schedules s WHERE s.owner_id=NEW.owner_id AND s.id=target AND s.occupancy<>'reserved') THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM lp2.schedule_activity_links WHERE owner_id=NEW.owner_id AND schedule_id=target)
 OR EXISTS(SELECT 1 FROM lp2.task_schedule_links WHERE owner_id=NEW.owner_id AND schedule_id=target)
 OR EXISTS(SELECT 1 FROM lp2.food_entries WHERE owner_id=NEW.owner_id AND schedule_id=target)
 OR EXISTS(SELECT 1 FROM lp2.exercise_entries WHERE owner_id=NEW.owner_id AND schedule_id=target) THEN
 RAISE EXCEPTION 'LP2 background schedules cannot be related to actuals, tasks or specialist plans' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
${["schedules", "schedule_activity_links", "task_schedule_links", "food_entries", "exercise_entries"].map(table => `DROP TRIGGER IF EXISTS background_relations ON lp2.${table};
CREATE CONSTRAINT TRIGGER background_relations AFTER INSERT OR UPDATE ON lp2.${table}
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_background_relations();`).join("\n")}
-- Durable purchases are acquisition evidence, never consumable stock. Check only affected products.
CREATE OR REPLACE FUNCTION lp2.check_durable_stock(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM lp2.products p JOIN lp2.stock_movements m ON m.owner_id=p.owner_id AND m.product_id=p.id
 WHERE p.owner_id=scope AND p.id=target AND p.product_kind='durable') THEN
 RAISE EXCEPTION 'LP2 durable products cannot have consumable stock movements' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_durable_stock_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='products' THEN
  IF TG_OP<>'DELETE' THEN
   PERFORM lp2.check_durable_stock(NEW.owner_id,NEW.id);
   PERFORM lp2.check_wardrobe_item(t.owner_id,t.id) FROM lp2.owned_items t JOIN lp2.purchase_lines l ON l.owner_id=t.owner_id AND l.id=t.purchase_line_id
    WHERE l.owner_id=NEW.owner_id AND l.product_id=NEW.id;
  END IF;
 ELSE
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_durable_stock(NEW.owner_id,NEW.product_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_durable_stock(OLD.owner_id,OLD.product_id); END IF;
 END IF; RETURN NULL;
END $$;
${["products", "stock_movements"].map(table => `DROP TRIGGER IF EXISTS durable_stock ON lp2.${table};
CREATE CONSTRAINT TRIGGER durable_stock AFTER INSERT OR UPDATE OR DELETE ON lp2.${table}
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_durable_stock_trigger();`).join("\n")}
CREATE OR REPLACE FUNCTION lp2.check_detail_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM lp2.records WHERE owner_id=NEW.owner_id AND id=NEW.id AND record_type=TG_ARGV[0]) THEN
 RAISE EXCEPTION 'LP2 detail record type mismatch' USING ERRCODE='23514'; END IF; RETURN NEW;
END $$;
${Object.entries(detailTypes).map(([table, type]) => `DROP TRIGGER IF EXISTS detail_type ON lp2.${table};
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.${table}
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('${type}');`).join("\n")}
${diaryIngestionDetailTriggersSql}
CREATE OR REPLACE FUNCTION lp2.check_record_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.record_type IS DISTINCT FROM OLD.record_type THEN RAISE EXCEPTION 'LP2 record type is immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS immutable_type ON lp2.records;
CREATE TRIGGER immutable_type BEFORE UPDATE ON lp2.records FOR EACH ROW EXECUTE FUNCTION lp2.check_record_type();
${[
 ["records", "source_item_id"], ["purchase_lines", "purchase_id"], ["purchase_lines", "product_id"],
 ["stock_movements", "product_id"], ["stock_movements", "purchase_line_id"], ["stock_movements", "anchor_observation_id"], ["stock_movements", "return_proof_line_id"],
 ["transactions", "purchase_id"], ["transactions", "account_id"], ["transactions", "refund_of"],
 ["allocations", "transaction_id"], ["allocations", "purchase_line_id"], ["allocations", "refund_of_allocation_id"],
 ["source_items", "connection_id"], ["coverage", "connection_id"],
].map(([table, column]) => `CREATE INDEX IF NOT EXISTS ${table}_${column}_idx ON lp2.${table}(owner_id,${column});`).join("\n")}
CREATE INDEX IF NOT EXISTS activities_interval_idx ON lp2.activities(owner_id,start_at) WHERE time_kind='interval';
CREATE INDEX IF NOT EXISTS activities_local_date_idx ON lp2.activities(owner_id,local_date) WHERE time_kind<>'interval';
CREATE INDEX IF NOT EXISTS schedules_interval_idx ON lp2.schedules(owner_id,start_at) WHERE time_kind='interval';
CREATE INDEX IF NOT EXISTS schedules_local_date_idx ON lp2.schedules(owner_id,local_date) WHERE time_kind='date';
CREATE INDEX IF NOT EXISTS schedule_activity_links_schedule_idx ON lp2.schedule_activity_links(owner_id,schedule_id);
CREATE OR REPLACE FUNCTION lp2.check_transaction(scope text, key uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t lp2.transactions%ROWTYPE; active boolean; BEGIN
 SELECT * INTO t FROM lp2.transactions WHERE owner_id=scope AND id=key;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT status='active' INTO active FROM lp2.records WHERE owner_id=scope AND id=key;
 IF active AND (SELECT COALESCE(sum(a.amount),0) FROM lp2.allocations a JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id
 WHERE a.owner_id=scope AND a.transaction_id=key AND ar.status='active')>t.amount THEN
 RAISE EXCEPTION 'LP2 allocations exceed transaction' USING ERRCODE='23514'; END IF;
 IF (SELECT COALESCE(sum(r.amount),0) FROM lp2.transactions r JOIN lp2.records rr ON rr.owner_id=r.owner_id AND rr.id=r.id
 WHERE r.owner_id=scope AND r.refund_of=key AND rr.status='active')>t.amount THEN
 RAISE EXCEPTION 'LP2 refund exceeds original expense' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.transactions r JOIN lp2.records rr ON rr.owner_id=r.owner_id AND rr.id=r.id
 WHERE r.owner_id=scope AND r.refund_of=key AND rr.status='active' AND (t.kind<>'expense' OR NOT active)) THEN
 RAISE EXCEPTION 'LP2 refund original must be active expense' USING ERRCODE='23514'; END IF;
 IF active AND t.kind='refund' AND NOT EXISTS(SELECT 1 FROM lp2.transactions original JOIN lp2.records ore ON ore.owner_id=original.owner_id AND ore.id=original.id
 WHERE original.owner_id=scope AND original.id=t.refund_of AND original.kind='expense' AND ore.status='active') THEN
 RAISE EXCEPTION 'LP2 refund original must be active expense' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.allocations a JOIN lp2.purchase_lines l ON l.owner_id=a.owner_id AND l.id=a.purchase_line_id
 WHERE a.owner_id=scope AND a.transaction_id=key AND t.purchase_id IS DISTINCT FROM l.purchase_id) THEN
 RAISE EXCEPTION 'LP2 allocation purchase mismatch' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.allocations a LEFT JOIN lp2.allocations original ON original.owner_id=a.owner_id AND original.id=a.refund_of_allocation_id
 WHERE a.owner_id=scope AND a.transaction_id=key AND ((t.kind='refund' AND (original.transaction_id IS DISTINCT FROM t.refund_of OR original.purchase_line_id IS DISTINCT FROM a.purchase_line_id))
 OR (t.kind<>'refund' AND a.refund_of_allocation_id IS NOT NULL))) THEN
 RAISE EXCEPTION 'LP2 refund allocation reference mismatch' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.allocations original WHERE original.owner_id=scope AND original.transaction_id=key AND
 (SELECT COALESCE(sum(a.amount),0) FROM lp2.allocations a JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id
 WHERE a.owner_id=scope AND a.refund_of_allocation_id=original.id AND ar.status='active')>original.amount) THEN
 RAISE EXCEPTION 'LP2 refunded allocations exceed original' USING ERRCODE='23514'; END IF;
END $$;
-- Stock has no lifetime nonnegative rule: a recorded actual use is never refused by a ledger balance.
-- Receipt/Product agreement and every causal stock rule live in lp2.check_inventory_product.
CREATE OR REPLACE FUNCTION lp2.check_affected(scope text, family text, key uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE linked uuid; BEGIN
 IF family='transaction' THEN
 PERFORM lp2.check_transaction(scope,key);
 SELECT refund_of INTO linked FROM lp2.transactions WHERE owner_id=scope AND id=key;
 IF linked IS NOT NULL THEN PERFORM lp2.check_transaction(scope,linked); END IF;
 ELSIF family='allocation' THEN
 FOR linked IN SELECT transaction_id FROM lp2.allocations WHERE owner_id=scope AND id=key
 UNION SELECT original.transaction_id FROM lp2.allocations a JOIN lp2.allocations original ON original.owner_id=a.owner_id AND original.id=a.refund_of_allocation_id WHERE a.owner_id=scope AND a.id=key
 LOOP PERFORM lp2.check_transaction(scope,linked); END LOOP;
 ELSIF family='purchase_line' THEN
 FOR linked IN SELECT transaction_id FROM lp2.allocations WHERE owner_id=scope AND purchase_line_id=key
 LOOP PERFORM lp2.check_transaction(scope,linked); END LOOP;
 END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_money_totals() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE family text; BEGIN
 IF TG_TABLE_NAME='records' THEN family := COALESCE(NEW.record_type,OLD.record_type);
 ELSE family := CASE TG_TABLE_NAME WHEN 'transactions' THEN 'transaction' WHEN 'allocations' THEN 'allocation'
 WHEN 'purchase_lines' THEN 'purchase_line' END; END IF;
 IF TG_OP<>'DELETE' THEN PERFORM lp2.check_affected(NEW.owner_id,family,NEW.id); END IF;
 IF TG_OP<>'INSERT' THEN
 PERFORM lp2.check_affected(OLD.owner_id,family,OLD.id);
 IF TG_TABLE_NAME='transactions' THEN
 IF OLD.refund_of IS NOT NULL THEN PERFORM lp2.check_transaction(OLD.owner_id,OLD.refund_of); END IF;
 ELSIF TG_TABLE_NAME='allocations' THEN
 PERFORM lp2.check_transaction(OLD.owner_id,OLD.transaction_id);
 PERFORM lp2.check_affected(OLD.owner_id,'allocation',OLD.refund_of_allocation_id);
 END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_bed_sleep(scope text, key uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM lp2.activities a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id
 WHERE a.owner_id=scope AND a.id=key AND a.activity_kind='bed_interval' AND r.status='active'
 AND NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.domain='sleep' AND d.confirmed)) THEN
 RAISE EXCEPTION 'LP2 bed interval requires confirmed sleep' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_bed_sleep_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='domain_assignments' THEN
 IF TG_OP<>'DELETE' THEN PERFORM lp2.check_bed_sleep(NEW.owner_id,NEW.record_id); END IF;
 IF TG_OP<>'INSERT' THEN PERFORM lp2.check_bed_sleep(OLD.owner_id,OLD.record_id); END IF;
 ELSIF TG_OP<>'DELETE' THEN PERFORM lp2.check_bed_sleep(NEW.owner_id,NEW.id); END IF;
 RETURN NULL;
END $$;
-- An active bed interval is a sleep record by definition, whichever writer changes it.
${["activities", "records", "domain_assignments"].map(table => `DROP TRIGGER IF EXISTS bed_sleep ON lp2.${table};
CREATE CONSTRAINT TRIGGER bed_sleep AFTER INSERT OR UPDATE${table === "domain_assignments" ? " OR DELETE" : ""} ON lp2.${table}
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_bed_sleep_trigger();`).join("\n")}
${["transactions", "allocations", "records", "purchase_lines"].map(table => `DROP TRIGGER IF EXISTS money_totals ON lp2.${table};
CREATE CONSTRAINT TRIGGER money_totals AFTER INSERT OR UPDATE OR DELETE ON lp2.${table}
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_money_totals();`).join("\n")}
`;
