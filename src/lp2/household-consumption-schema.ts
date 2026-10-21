import { z } from "zod";
import { movementQuantity } from "./inventory-store";
import { fail, text } from "./kernel";
import { maximumLocalDate, minimumLocalDate } from "./time";

export const householdConsumptionDetailTypes = { household_consumptions: "household_consumption" } as const;
export const householdConsumptionRecoveryTables = ["household_consumptions"] as const;
const raise = (message: string) => `RAISE EXCEPTION 'LP2 household consumption invariant: ${message}' USING ERRCODE='23514';`;
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
export const householdConsumptionSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.household_consumptions(owner_id text NOT NULL,id uuid NOT NULL,chore_id uuid NOT NULL,task_id uuid NOT NULL,activity_id uuid,product_id uuid NOT NULL,movement_id uuid NOT NULL,product_name text NOT NULL CHECK(length(product_name) BETWEEN 1 AND 500),unit text NOT NULL CHECK(length(unit) BETWEEN 1 AND 100),occurred_on date NOT NULL CHECK(occurred_on BETWEEN '${minimumLocalDate}' AND '${maximumLocalDate}'),PRIMARY KEY(owner_id,id),UNIQUE(owner_id,movement_id),${fk("id", "records")},${fk("chore_id", "household_chores")},${fk("task_id", "tasks")},${fk("activity_id", "activities")},${fk("product_id", "products")},${fk("movement_id", "stock_movements")});
CREATE INDEX IF NOT EXISTS household_consumptions_task_idx ON lp2.household_consumptions(owner_id,task_id,id);
CREATE INDEX IF NOT EXISTS household_consumptions_chore_idx ON lp2.household_consumptions(owner_id,chore_id,id);
CREATE INDEX IF NOT EXISTS household_consumptions_product_idx ON lp2.household_consumptions(owner_id,product_id);
CREATE OR REPLACE FUNCTION lp2.check_household_consumption(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.household_consumptions c JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id JOIN lp2.stock_movements m ON m.owner_id=c.owner_id AND m.id=c.movement_id JOIN lp2.records mr ON mr.owner_id=m.owner_id AND mr.id=m.id JOIN lp2.products p ON p.owner_id=c.owner_id AND p.id=c.product_id WHERE c.owner_id=scope AND c.id=target AND (r.record_type<>'household_consumption' OR r.status NOT IN ('active','cancelled') OR mr.status<>r.status OR m.movement_kind<>'use' OR m.product_id<>c.product_id OR m.purchase_line_id IS NOT NULL OR m.return_proof_line_id IS NOT NULL OR m.occurred_on IS DISTINCT FROM c.occurred_on OR p.product_kind='durable' OR EXISTS(SELECT 1 FROM lp2.food_parts f WHERE f.owner_id=c.owner_id AND f.movement_id=c.movement_id) OR NOT EXISTS(SELECT 1 FROM lp2.household_task_product_links l WHERE l.owner_id=c.owner_id AND l.task_id=c.task_id AND l.product_id=c.product_id) OR NOT (EXISTS(SELECT 1 FROM lp2.household_task_links l WHERE l.owner_id=c.owner_id AND l.task_id=c.task_id AND l.chore_id=c.chore_id) OR EXISTS(SELECT 1 FROM lp2.tasks t JOIN lp2.household_chore_routines a ON a.owner_id=t.owner_id AND a.routine_id=t.routine_id WHERE t.owner_id=c.owner_id AND t.id=c.task_id AND a.chore_id=c.chore_id)))) THEN ${raise("owned use and historical source agreement")} END IF;

END $$;
CREATE OR REPLACE FUNCTION lp2.household_consumption_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE scope text; key uuid; target uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME='food_parts' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.movement_id ELSE NEW.movement_id END;
 ELSIF TG_TABLE_NAME='household_task_product_links' OR TG_TABLE_NAME='task_activity_links' OR TG_TABLE_NAME='household_task_links' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.task_id ELSE NEW.task_id END;
 ELSIF TG_TABLE_NAME='household_chore_routines' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.chore_id ELSE NEW.chore_id END;
 ELSE key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END; END IF;
 FOR target IN SELECT c.id FROM lp2.household_consumptions c WHERE c.owner_id=scope AND (c.id=key OR c.movement_id=key OR c.task_id=key OR c.product_id=key OR c.chore_id=key) LOOP PERFORM lp2.check_household_consumption(scope,target); END LOOP; RETURN NULL;
END $$;
${["household_consumptions", "records", "stock_movements", "products", "tasks", "household_task_product_links", "task_activity_links", "household_task_links", "household_chore_routines", "food_parts"].map(t => `DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.${t}; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${t} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();`).join("\n")}
CREATE OR REPLACE FUNCTION lp2.household_consumption_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${raise("source history is immutable")} END $$;
DROP TRIGGER IF EXISTS household_consumption_history ON lp2.household_consumptions;
CREATE TRIGGER household_consumption_history BEFORE UPDATE OR DELETE ON lp2.household_consumptions FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_history();
`;
const id = z.uuid();
export const householdConsumptionRecoveryRows = { household_consumptions: z.strictObject({ owner_id: z.string().min(1), id, chore_id: id, task_id: id, activity_id: id.nullable(), product_id: id, movement_id: id, product_name: text(500), unit: text(100), occurred_on: z.iso.date() }) };
type Tables = { household_consumptions: z.infer<typeof householdConsumptionRecoveryRows.household_consumptions>[]; records: { id: string; record_type: string; status: string }[]; stock_movements: { id: string; product_id: string; movement_kind: string; quantity: number | null; purchase_line_id: string | null; return_proof_line_id: string | null; occurred_on: string | null }[]; household_task_product_links: { task_id: string; product_id: string }[]; household_task_links: { chore_id: string; task_id: string }[]; tasks: { id: string; routine_id: string | null }[]; household_chore_routines: { chore_id: string; routine_id: string }[]; task_activity_links: { task_id: string; activity_id: string }[]; food_parts: { movement_id: string | null }[] };
export function validateHouseholdConsumptionRecovery(t: Tables) {
  const invalid = () => fail("invalid_recovery_facts", "家事の実消費と在庫・元の記録の関係が一致しません。", 422);
  const records = new Map(t.records.map(r => [r.id, r])), movements = new Map(t.stock_movements.map(r => [r.id, r])), tasks = new Map(t.tasks.map(r => [r.id, r]));
  const ids = new Set<string>(), used = new Set<string>(), foodOwned = new Set(t.food_parts.map(p => p.movement_id));
  for (const c of t.household_consumptions) {
    const r = records.get(c.id), m = movements.get(c.movement_id), task = tasks.get(c.task_id);
    if (ids.has(c.id) || used.has(c.movement_id) || foodOwned.has(c.movement_id) || r?.record_type !== "household_consumption" || !["active", "cancelled"].includes(r.status) || records.get(c.chore_id)?.record_type !== "household_chore" || records.get(c.product_id)?.record_type !== "product" || records.get(c.task_id)?.record_type !== "task" || !m || m.product_id !== c.product_id || m.movement_kind !== "use" || m.purchase_line_id !== null || m.return_proof_line_id !== null || m.occurred_on !== c.occurred_on || records.get(m.id)?.status !== r.status || (m.quantity !== null && !movementQuantity.safeParse(m.quantity).success)) invalid();
    if (!t.household_task_product_links.some(l => l.task_id === c.task_id && l.product_id === c.product_id) || !(t.household_task_links.some(l => l.chore_id === c.chore_id && l.task_id === c.task_id) || t.household_chore_routines.some(l => l.chore_id === c.chore_id && l.routine_id === task?.routine_id))) invalid();
    if (c.activity_id && (records.get(c.activity_id)?.record_type !== "activity")) invalid();
    ids.add(c.id); used.add(c.movement_id);
  }
}
