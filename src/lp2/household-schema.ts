import { z } from "zod";
import { maximumHouseholdLinks } from "../contracts/lp2-household";
import { planningNote } from "../contracts/lp2-planning";
import { fail } from "./kernel";

export const householdDetailTypes = { household_chores: "household_chore" } as const;
export const householdRecoveryTables = ["household_chores", "household_chore_routines", "household_task_links", "household_product_links", "household_task_product_links"] as const;
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const raise = (reason: string) => `RAISE EXCEPTION 'LP2 household invariant: ${reason}' USING ERRCODE='23514';`;
/** Exactly the characters ECMAScript String.prototype.trim removes; plain btrim() would strip only ASCII spaces. */
const householdTrimCharacters ="\t\n\v\f\r                  　﻿";
const trimmed = (column: string) => `${column}=btrim(${column},U&'${[...householdTrimCharacters].map(c => `\\${c.codePointAt(0)!.toString(16).padStart(4, "0")}`).join("")}')`;
// A chore copies no frequency, state, completion, time, stock or money: those stay on canonical Routine, Task, Activity and Product rows.
// Every validator is scoped to one chore, Task or Product key, never to the whole owner.
export const householdSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.household_chores(owner_id text NOT NULL,id uuid NOT NULL,name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND ${trimmed("name")}),note text NOT NULL DEFAULT '' CHECK(length(note)<=10000),location text CHECK(length(location) BETWEEN 1 AND 100 AND ${trimmed("location")}),current_routine_id uuid,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.household_chore_routines(owner_id text NOT NULL,chore_id uuid NOT NULL,routine_id uuid NOT NULL,PRIMARY KEY(owner_id,chore_id,routine_id),UNIQUE(owner_id,routine_id),${fk("chore_id", "household_chores")},${fk("routine_id", "routines")});
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='lp2_household_current_routine_fk' AND conrelid='lp2.household_chores'::regclass) THEN
 ALTER TABLE lp2.household_chores ADD CONSTRAINT lp2_household_current_routine_fk FOREIGN KEY(owner_id,id,current_routine_id) REFERENCES lp2.household_chore_routines(owner_id,chore_id,routine_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED; END IF; END $$;
CREATE TABLE IF NOT EXISTS lp2.household_task_links(owner_id text NOT NULL,chore_id uuid NOT NULL,task_id uuid NOT NULL,PRIMARY KEY(owner_id,task_id),UNIQUE(owner_id,chore_id,task_id),${fk("chore_id", "household_chores")},${fk("task_id", "tasks")});
CREATE TABLE IF NOT EXISTS lp2.household_product_links(owner_id text NOT NULL,chore_id uuid NOT NULL,product_id uuid NOT NULL,PRIMARY KEY(owner_id,chore_id,product_id),${fk("chore_id", "household_chores")},${fk("product_id", "products")});
CREATE TABLE IF NOT EXISTS lp2.household_task_product_links(owner_id text NOT NULL,task_id uuid NOT NULL,product_id uuid NOT NULL,PRIMARY KEY(owner_id,task_id,product_id),${fk("task_id", "tasks")},${fk("product_id", "products")});
CREATE INDEX IF NOT EXISTS lp2_household_location_idx ON lp2.household_chores(owner_id,location);
CREATE INDEX IF NOT EXISTS lp2_household_current_routine_idx ON lp2.household_chores(owner_id,current_routine_id);
CREATE INDEX IF NOT EXISTS lp2_household_product_target_idx ON lp2.household_product_links(owner_id,product_id);
CREATE INDEX IF NOT EXISTS lp2_household_task_product_target_idx ON lp2.household_task_product_links(owner_id,product_id);
CREATE OR REPLACE FUNCTION lp2.check_household_task(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF target IS NULL THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM lp2.household_task_links l JOIN lp2.tasks t ON t.owner_id=l.owner_id AND t.id=l.task_id WHERE l.owner_id=scope AND l.task_id=target AND t.routine_id IS NOT NULL) THEN ${raise("scheduled task cannot have standalone membership")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.household_task_product_links p WHERE p.owner_id=scope AND p.task_id=target) THEN
  IF NOT EXISTS(SELECT 1 FROM lp2.household_task_links l WHERE l.owner_id=scope AND l.task_id=target)
   AND NOT EXISTS(SELECT 1 FROM lp2.tasks t JOIN lp2.household_chore_routines a ON a.owner_id=t.owner_id AND a.routine_id=t.routine_id WHERE t.owner_id=scope AND t.id=target) THEN ${raise("performance product needs household membership")} END IF;
  IF (SELECT count(*) FROM lp2.household_task_product_links WHERE owner_id=scope AND task_id=target)>${maximumHouseholdLinks} THEN ${raise("performance product limit")} END IF;
  IF EXISTS(SELECT 1 FROM lp2.household_task_product_links l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id WHERE l.owner_id=scope AND l.task_id=target AND p.product_kind='durable') THEN ${raise("durable product is not a consumable")} END IF;
 END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_household_chore(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF (SELECT count(*) FROM lp2.household_product_links WHERE owner_id=scope AND chore_id=target)>${maximumHouseholdLinks} THEN ${raise("default product limit")} END IF;
 IF (SELECT count(*) FROM lp2.household_chore_routines WHERE owner_id=scope AND chore_id=target)>${maximumHouseholdLinks} THEN ${raise("routine association limit")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.household_product_links l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id WHERE l.owner_id=scope AND l.chore_id=target AND p.product_kind='durable') THEN ${raise("durable product is not a consumable")} END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_household_product(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.products p WHERE p.owner_id=scope AND p.id=target AND p.product_kind='durable'
  AND (EXISTS(SELECT 1 FROM lp2.household_product_links l WHERE l.owner_id=scope AND l.product_id=target) OR EXISTS(SELECT 1 FROM lp2.household_task_product_links l WHERE l.owner_id=scope AND l.product_id=target))) THEN ${raise("durable product is not a consumable")} END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_household_rules() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME IN ('household_task_links','household_task_product_links') THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_household_task(NEW.owner_id,NEW.task_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_household_task(OLD.owner_id,OLD.task_id); END IF;
 ELSIF TG_TABLE_NAME IN ('household_product_links','household_chore_routines') THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_household_chore(NEW.owner_id,NEW.chore_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_household_chore(OLD.owner_id,OLD.chore_id); END IF;
 ELSIF TG_TABLE_NAME='tasks' THEN
  PERFORM lp2.check_household_task(NEW.owner_id,NEW.id); PERFORM lp2.check_household_task(OLD.owner_id,OLD.id);
 ELSIF TG_TABLE_NAME='products' THEN
  PERFORM lp2.check_household_product(NEW.owner_id,NEW.id);
 END IF; RETURN NULL;
END $$;
${["household_task_links", "household_task_product_links", "household_product_links", "household_chore_routines"].map(table => `DROP TRIGGER IF EXISTS household_rules ON lp2.${table}; CREATE CONSTRAINT TRIGGER household_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_household_rules();`).join("\n")}
DROP TRIGGER IF EXISTS household_rules ON lp2.tasks;
CREATE CONSTRAINT TRIGGER household_rules AFTER UPDATE ON lp2.tasks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.routine_id IS DISTINCT FROM NEW.routine_id OR OLD.id IS DISTINCT FROM NEW.id OR OLD.owner_id IS DISTINCT FROM NEW.owner_id) EXECUTE FUNCTION lp2.check_household_rules();
DROP TRIGGER IF EXISTS household_rules ON lp2.products;
CREATE CONSTRAINT TRIGGER household_rules AFTER UPDATE ON lp2.products DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.product_kind IS DISTINCT FROM NEW.product_kind) EXECUTE FUNCTION lp2.check_household_rules();
-- Routine associations and performance memberships are history: they are never rewritten or removed.
CREATE OR REPLACE FUNCTION lp2.immutable_household_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${raise("history is immutable")} END $$;
${["household_chore_routines", "household_task_links", "household_task_product_links"].map(table => `DROP TRIGGER IF EXISTS household_history_immutable ON lp2.${table}; CREATE TRIGGER household_history_immutable BEFORE UPDATE OR DELETE ON lp2.${table} FOR EACH ROW EXECUTE FUNCTION lp2.immutable_household_history();`).join("\n")}
`;

const id = z.uuid(), owner_id = z.string().min(1);
const storedName = z.string().refine(value => value.length > 0 && value === value.trim() && [...value].length <= 500 && !value.includes("\0"));
const storedLocation = z.string().refine(value => value.length > 0 && value === value.trim() && [...value].length <= 100 && !value.includes("\0")).nullable();
export const householdRecoveryRows = {
  household_chores: z.object({ owner_id, id, name: storedName, note: planningNote, location: storedLocation, current_routine_id: id.nullable() }).strict(),
  household_chore_routines: z.object({ owner_id, chore_id: id, routine_id: id }).strict(),
  household_task_links: z.object({ owner_id, chore_id: id, task_id: id }).strict(),
  household_product_links: z.object({ owner_id, chore_id: id, product_id: id }).strict(),
  household_task_product_links: z.object({ owner_id, task_id: id, product_id: id }).strict(),
};
/** All lookups include the source owner; this validator never repairs, infers or reattaches facts. */
export function validateHouseholdRecovery(tables: Record<string, unknown[]>) {
  const invalid = (): never => fail("invalid_recovery_facts", "復元データの家事・繰返し・タスク・品目の型や関係を確認してください。", 422);
  const rows = Object.fromEntries(householdRecoveryTables.map(table => [table, (tables[table] ?? []).map(row => { const parsed = householdRecoveryRows[table].safeParse(row); return parsed.success ? parsed.data : invalid(); })])) as { [K in keyof typeof householdRecoveryRows]: z.infer<typeof householdRecoveryRows[K]>[] };
  const key = (owner: string, value: string) => `${owner}\0${value}`;
  const records = new Map((tables.records ?? []).map(value => { const row = value as { owner_id: string; id: string; record_type: string; status: string }; return [key(row.owner_id, row.id), row]; }));
  const typed = (owner: string, value: string, type: string) => { if (records.get(key(owner, value))?.record_type !== type) invalid(); };
  const tasks = new Map((tables.tasks ?? []).map(value => { const row = value as { owner_id: string; id: string; routine_id: string | null }; return [key(row.owner_id, row.id), row]; }));
  const products = new Map((tables.products ?? []).map(value => { const row = value as { owner_id: string; id: string; product_kind: string }; return [key(row.owner_id, row.id), row]; }));
  const consumable = (owner: string, product: string) => { typed(owner, product, "product"); const row = products.get(key(owner, product)); if (!row || row.product_kind === "durable") invalid(); };
  const counted = (counts: Map<string, number>, value: string) => { const next = (counts.get(value) ?? 0) + 1; if (next > maximumHouseholdLinks) invalid(); counts.set(value, next); };
  const chores = new Map<string, z.infer<typeof householdRecoveryRows.household_chores>>();
  for (const row of rows.household_chores) {
    const k = key(row.owner_id, row.id); if (chores.has(k)) invalid();
    typed(row.owner_id, row.id, "household_chore"); if (!["active", "cancelled"].includes(records.get(k)?.status ?? "")) invalid();
    chores.set(k, row);
  }
  const associations = new Map<string, string>(), routineCounts = new Map<string, number>();
  for (const row of rows.household_chore_routines) {
    if (!chores.has(key(row.owner_id, row.chore_id))) invalid();
    typed(row.owner_id, row.routine_id, "routine");
    const k = key(row.owner_id, row.routine_id); if (associations.has(k)) invalid();
    associations.set(k, row.chore_id); counted(routineCounts, key(row.owner_id, row.chore_id));
  }
  // The current pointer names an association of exactly this owner and chore, not merely an existing Routine.
  for (const chore of chores.values()) if (chore.current_routine_id !== null && associations.get(key(chore.owner_id, chore.current_routine_id)) !== chore.id) invalid();
  const standalone = new Set<string>();
  for (const row of rows.household_task_links) {
    if (!chores.has(key(row.owner_id, row.chore_id))) invalid();
    typed(row.owner_id, row.task_id, "task");
    const k = key(row.owner_id, row.task_id), task = tasks.get(k);
    if (!task || task.routine_id !== null || standalone.has(k)) invalid();
    standalone.add(k);
  }
  const defaults = new Set<string>(), defaultCounts = new Map<string, number>();
  for (const row of rows.household_product_links) {
    if (!chores.has(key(row.owner_id, row.chore_id))) invalid();
    consumable(row.owner_id, row.product_id);
    const pair = JSON.stringify([row.owner_id, row.chore_id, row.product_id]); if (defaults.has(pair)) invalid(); defaults.add(pair);
    counted(defaultCounts, key(row.owner_id, row.chore_id));
  }
  const performed = new Set<string>(), performedCounts = new Map<string, number>();
  for (const row of rows.household_task_product_links) {
    typed(row.owner_id, row.task_id, "task"); consumable(row.owner_id, row.product_id);
    const k = key(row.owner_id, row.task_id), task = tasks.get(k);
    const scheduled = !!task && task.routine_id !== null && associations.has(key(row.owner_id, task.routine_id));
    if (!standalone.has(k) && !scheduled) invalid();
    const pair = JSON.stringify([row.owner_id, row.task_id, row.product_id]); if (performed.has(pair)) invalid(); performed.add(pair);
    counted(performedCounts, k);
  }
}
