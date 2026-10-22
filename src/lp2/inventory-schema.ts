import { z } from "zod";
import { movementKinds, observationLevels, observationValueKinds, positionKinds, stockEffects, trackingModes } from "../contracts/lp2-inventory";
import { fail } from "./kernel";
import { quantityToScaled } from "./quantities";
import { maximumLocalDate, minimumLocalDate } from "./time";

export const inventoryDetailTypes = { inventory_states: "inventory_state", stock_observations: "stock_observation" } as const;
export const inventoryRecoveryTables = ["inventory_states", "stock_observations"] as const;
const raise = (reason: string) => `RAISE EXCEPTION 'LP2 inventory invariant: ${reason}' USING ERRCODE='23514';`;
const keys = `PRIMARY KEY(owner_id,id), FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;

// One metadata state per consumable Product (no balance), current-snapshot observations with an immutable
// Product-local sequence and coverage frontier, and the scoped validator every writer and restore passes.
// stock_movements and purchase_lines are core tables (schema.ts); their inventory rules are checked here.
export const inventorySchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.inventory_states(owner_id text NOT NULL, id uuid NOT NULL, product_id uuid NOT NULL,
 tracking text NOT NULL CHECK(tracking IN ('tracked','catalog_only')), UNIQUE(owner_id,product_id), ${keys});
CREATE TABLE IF NOT EXISTS lp2.stock_observations(owner_id text NOT NULL, id uuid NOT NULL, product_id uuid NOT NULL,
 sequence integer NOT NULL CHECK(sequence>0), introduction_revision integer NOT NULL CHECK(introduction_revision>1),
 covered_through_revision integer NOT NULL CHECK(covered_through_revision=introduction_revision-1),
 value_kind text NOT NULL CHECK(value_kind IN ('exact','level','unknown')),
 quantity numeric CHECK(quantity>=0 AND quantity<=1000000000 AND quantity=round(quantity,6)),
 level text CHECK(level IN ('plenty','enough','low','none')),
 observed_on date CHECK(observed_on BETWEEN '${minimumLocalDate}' AND '${maximumLocalDate}'),
 CHECK((value_kind='exact')=(quantity IS NOT NULL)), CHECK((value_kind='level')=(level IS NOT NULL)),
 UNIQUE(owner_id,product_id,sequence), UNIQUE(owner_id,product_id,introduction_revision), ${keys});
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='lp2_stock_movement_anchor_fk' AND conrelid='lp2.stock_movements'::regclass) THEN
 ALTER TABLE lp2.stock_movements ADD CONSTRAINT lp2_stock_movement_anchor_fk FOREIGN KEY(owner_id,anchor_observation_id) REFERENCES lp2.stock_observations(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED; END IF; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_receipt_idx ON lp2.stock_movements(owner_id,purchase_line_id) WHERE purchase_line_id IS NOT NULL;
CREATE OR REPLACE FUNCTION lp2.check_inventory_product(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE kind text; states integer; state_tracking text; state_revision integer; state_status text; BEGIN
 IF target IS NULL THEN RETURN; END IF;
 SELECT product_kind INTO kind FROM lp2.products WHERE owner_id=scope AND id=target;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT count(*) INTO states FROM lp2.inventory_states WHERE owner_id=scope AND product_id=target;
 IF kind='durable' THEN
  IF states>0 OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=scope AND product_id=target)
   OR EXISTS(SELECT 1 FROM lp2.purchase_lines WHERE owner_id=scope AND product_id=target AND stock_effect='receive') THEN ${raise("durable product has no stock")} END IF;
  RETURN;
 END IF;
 IF states<>1 THEN ${raise("consumable product needs one state")} END IF;
 SELECT s.tracking,r.revision,r.status INTO state_tracking,state_revision,state_status FROM lp2.inventory_states s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id WHERE s.owner_id=scope AND s.product_id=target;
 IF state_status IS DISTINCT FROM 'active' THEN ${raise("state is metadata and stays active")} END IF;
 IF state_tracking='catalog_only' AND (EXISTS(SELECT 1 FROM lp2.stock_movements WHERE owner_id=scope AND product_id=target)
  OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=scope AND product_id=target)) THEN ${raise("stock history requires tracking")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements WHERE owner_id=scope AND product_id=target AND introduction_revision>state_revision)
  OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=scope AND product_id=target AND introduction_revision>state_revision) THEN ${raise("introduction after state revision")} END IF;
 IF EXISTS(SELECT 1 FROM (SELECT sequence,introduction_revision,lag(introduction_revision) OVER (ORDER BY sequence) AS previous,row_number() OVER (ORDER BY sequence) AS ordinal
  FROM lp2.stock_observations WHERE owner_id=scope AND product_id=target) o WHERE o.previous>=o.introduction_revision OR o.sequence<>o.ordinal) THEN ${raise("observation sequence")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_observations o JOIN lp2.stock_movements m ON m.owner_id=o.owner_id AND m.product_id=o.product_id AND m.introduction_revision=o.introduction_revision
  WHERE o.owner_id=scope AND o.product_id=target) THEN ${raise("movement and observation share a command")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements m LEFT JOIN lp2.stock_observations a ON a.owner_id=m.owner_id AND a.id=m.anchor_observation_id
  WHERE m.owner_id=scope AND m.product_id=target AND m.anchor_observation_id IS NOT NULL
  AND (a.id IS NULL OR a.product_id<>m.product_id OR a.introduction_revision>=m.coverage_revision)) THEN ${raise("anchor")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements m LEFT JOIN lp2.stock_movements p ON p.owner_id=m.owner_id AND p.id=m.supersedes_id
  LEFT JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id
  WHERE m.owner_id=scope AND m.product_id=target AND m.supersedes_id IS NOT NULL AND (p.id IS NULL OR p.product_id<>m.product_id OR (p.purchase_line_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM lp2.purchase_line_replacements x WHERE x.owner_id=m.owner_id AND x.old_line_id=p.purchase_line_id AND x.new_line_id=m.purchase_line_id)) OR (p.purchase_line_id IS NOT NULL AND (p.position_kind<>m.position_kind OR p.anchor_observation_id IS DISTINCT FROM m.anchor_observation_id)) OR (p.purchase_line_id IS NULL AND m.purchase_line_id IS NOT NULL)
  OR p.introduction_revision>=m.introduction_revision OR p.coverage_revision<>m.coverage_revision OR pr.status IS DISTINCT FROM 'cancelled')) THEN ${raise("lineage")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements m JOIN lp2.records mr ON mr.owner_id=m.owner_id AND mr.id=m.id
  JOIN lp2.purchase_lines l ON l.owner_id=m.owner_id AND l.id=m.purchase_line_id JOIN lp2.records lr ON lr.owner_id=l.owner_id AND lr.id=l.id
  WHERE m.owner_id=scope AND m.product_id=target AND (l.product_id<>m.product_id OR l.stock_effect<>'receive' OR mr.status<>lr.status OR m.quantity IS DISTINCT FROM l.quantity)) THEN ${raise("receipt")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.purchase_lines l WHERE l.owner_id=scope AND l.product_id=target AND l.stock_effect='receive'
  AND NOT EXISTS(SELECT 1 FROM lp2.stock_movements m WHERE m.owner_id=l.owner_id AND m.purchase_line_id=l.id)) THEN ${raise("receive line without receipt")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements m JOIN lp2.purchase_lines l ON l.owner_id=m.owner_id AND l.id=m.return_proof_line_id
  WHERE m.owner_id=scope AND m.product_id=target AND l.product_id<>m.product_id) THEN ${raise("return proof product")} END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_inventory_rules() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; BEGIN
 IF TG_TABLE_NAME='records' THEN
  SELECT t.product_id INTO target FROM (SELECT product_id FROM lp2.inventory_states WHERE owner_id=NEW.owner_id AND id=NEW.id
   UNION ALL SELECT product_id FROM lp2.stock_movements WHERE owner_id=NEW.owner_id AND id=NEW.id
   UNION ALL SELECT product_id FROM lp2.stock_observations WHERE owner_id=NEW.owner_id AND id=NEW.id
   UNION ALL SELECT product_id FROM lp2.purchase_lines WHERE owner_id=NEW.owner_id AND id=NEW.id) t LIMIT 1;
  PERFORM lp2.check_inventory_product(NEW.owner_id,target);
 ELSIF TG_TABLE_NAME='products' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_inventory_product(NEW.owner_id,NEW.id); END IF;
 ELSE
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_inventory_product(NEW.owner_id,NEW.product_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_inventory_product(OLD.owner_id,OLD.product_id); END IF;
 END IF; RETURN NULL;
END $$;
${["inventory_states", "stock_observations", "stock_movements", "purchase_lines", "products"].map(table => `DROP TRIGGER IF EXISTS inventory_rules ON lp2.${table};
CREATE CONSTRAINT TRIGGER inventory_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_inventory_rules();`).join("\n")}
DROP TRIGGER IF EXISTS inventory_rules ON lp2.records;
CREATE CONSTRAINT TRIGGER inventory_rules AFTER UPDATE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NEW.record_type IN ('inventory_state','stock_movement','stock_observation','purchase_line') AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.revision IS DISTINCT FROM NEW.revision))
 EXECUTE FUNCTION lp2.check_inventory_rules();
-- Movements are immutable instances (correction is cancel-and-replace); an observation keeps its identity,
-- sequence and frontier while its value and date change or it is cancelled; a state keeps its Product and never stops tracking.
CREATE OR REPLACE FUNCTION lp2.inventory_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN ${raise("history is immutable")} END IF;
 IF TG_TABLE_NAME='stock_movements' THEN ${raise("movement instances are immutable")}
 ELSIF TG_TABLE_NAME='stock_observations' THEN
  IF (NEW.owner_id,NEW.id,NEW.product_id,NEW.sequence,NEW.introduction_revision,NEW.covered_through_revision) IS DISTINCT FROM (OLD.owner_id,OLD.id,OLD.product_id,OLD.sequence,OLD.introduction_revision,OLD.covered_through_revision) THEN ${raise("observation identity and frontier are immutable")} END IF;
 ELSIF (NEW.owner_id,NEW.id,NEW.product_id) IS DISTINCT FROM (OLD.owner_id,OLD.id,OLD.product_id) OR (OLD.tracking='tracked' AND NEW.tracking<>'tracked') THEN ${raise("state identity and tracking")}
 END IF; RETURN NEW;
END $$;
${["inventory_states", "stock_observations", "stock_movements"].map(table => `DROP TRIGGER IF EXISTS inventory_history ON lp2.${table};
CREATE TRIGGER inventory_history BEFORE UPDATE OR DELETE ON lp2.${table} FOR EACH ROW EXECUTE FUNCTION lp2.inventory_history_guard();`).join("\n")}
-- Write context: the static rules above admit any coherent past cohort, so a normal fact INSERT must also use the
-- state revision created (1) or raised in its own transaction. The context is a transaction-local setting keyed by
-- owner and state, never a stored journal; COMMIT and ROLLBACK end it. A validated empty-owner restore instead
-- enables trusted historical insertion for that owner only, within its transaction.
CREATE OR REPLACE FUNCTION lp2.mark_inventory_write_context() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE context jsonb; BEGIN
 IF coalesce(current_setting('lp2.inventory_restore_owner',true),'')=NEW.owner_id THEN RETURN NULL; END IF;
 IF TG_OP='UPDATE' THEN
  IF NEW.revision<OLD.revision THEN ${raise("state revision never decreases")} END IF;
  IF NEW.revision=OLD.revision THEN RETURN NULL; END IF;
 ELSIF NEW.revision<>1 THEN RETURN NULL;
 END IF;
 context:=coalesce(nullif(current_setting('lp2.inventory_write_context',true),'')::jsonb,'{}'::jsonb);
 PERFORM set_config('lp2.inventory_write_context',(context||jsonb_build_object(NEW.owner_id,coalesce(context->NEW.owner_id,'{}'::jsonb)||jsonb_build_object(NEW.id::text,NEW.revision)))::text,true);
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS inventory_write_context ON lp2.records;
CREATE TRIGGER inventory_write_context AFTER INSERT OR UPDATE OF revision ON lp2.records FOR EACH ROW
 WHEN (NEW.record_type='inventory_state') EXECUTE FUNCTION lp2.mark_inventory_write_context();
CREATE OR REPLACE FUNCTION lp2.inventory_write_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text; state_id uuid; state_revision integer; context integer; cancelled integer; BEGIN
 IF coalesce(current_setting('lp2.inventory_restore_owner',true),'')=NEW.owner_id THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='inventory_states' THEN
  -- A state starts at revision 1 in its creating transaction, before any fact of its Product.
  context:=(nullif(current_setting('lp2.inventory_write_context',true),'')::jsonb->NEW.owner_id->>NEW.id::text)::integer;
  IF context IS DISTINCT FROM 1 OR NOT EXISTS(SELECT 1 FROM lp2.records WHERE owner_id=NEW.owner_id AND id=NEW.id AND revision=1)
   OR (NOT EXISTS(SELECT 1 FROM lp2.inventory_states WHERE owner_id=NEW.owner_id AND product_id=NEW.product_id)
   AND (EXISTS(SELECT 1 FROM lp2.stock_movements WHERE owner_id=NEW.owner_id AND product_id=NEW.product_id)
   OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=NEW.owner_id AND product_id=NEW.product_id))) THEN ${raise("write context of a new state")} END IF;
  RETURN NEW;
 END IF;
 SELECT s.id,r.revision INTO state_id,state_revision FROM lp2.inventory_states s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
  WHERE s.owner_id=NEW.owner_id AND s.product_id=NEW.product_id;
 IF state_id IS NULL THEN
  SELECT product_kind INTO kind FROM lp2.products WHERE owner_id=NEW.owner_id AND id=NEW.product_id;
  -- Durable stock has no state: the deferred product rules refuse it.
  IF kind='durable' THEN RETURN NEW; END IF;
 END IF;
 context:=(nullif(current_setting('lp2.inventory_write_context',true),'')::jsonb->NEW.owner_id->>state_id::text)::integer;
 IF state_id IS NULL OR context IS DISTINCT FROM state_revision OR NEW.introduction_revision IS DISTINCT FROM state_revision THEN
  ${raise("write context requires the state revision raised by this transaction")} END IF;
 -- A replacement inherits its predecessor's cohort only by cancelling that live instance in this same transaction,
 -- at the very state revision it is introduced at: no later bump may carry the cohort past an intervening fact.
 IF TG_TABLE_NAME='stock_movements' THEN
  IF NEW.supersedes_id IS NOT NULL THEN
   cancelled:=(nullif(current_setting('lp2.inventory_cancelled_movements',true),'')::jsonb->NEW.owner_id->>NEW.supersedes_id::text)::integer;
   IF cancelled IS NULL THEN ${raise("write context requires the predecessor cancelled by this transaction")} END IF;
   IF cancelled IS DISTINCT FROM NEW.introduction_revision THEN ${raise("write context requires the predecessor cancelled at this state revision")} END IF;
  END IF;
 END IF;
 RETURN NEW;
END $$;
${["inventory_states", "stock_observations", "stock_movements"].map(table => `DROP TRIGGER IF EXISTS inventory_write ON lp2.${table};
CREATE TRIGGER inventory_write BEFORE INSERT ON lp2.${table} FOR EACH ROW EXECUTE FUNCTION lp2.inventory_write_guard();`).join("\n")}
-- Only an actual active-to-cancelled movement transition marks its owner and record for this transaction, with its
-- Product state's current revision, and only when this transaction created or raised the state to that revision;
-- without that fresh context it leaves no mark. A no-op status write does not mark, and COMMIT, ROLLBACK or a
-- rolled-back savepoint discard the mark with the setting.
CREATE OR REPLACE FUNCTION lp2.mark_inventory_cancellation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE context jsonb; state_id uuid; state_revision integer; fresh integer; BEGIN
 SELECT s.id,r.revision INTO state_id,state_revision FROM lp2.stock_movements m JOIN lp2.inventory_states s ON s.owner_id=m.owner_id AND s.product_id=m.product_id
  JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id WHERE m.owner_id=NEW.owner_id AND m.id=NEW.id;
 fresh:=(nullif(current_setting('lp2.inventory_write_context',true),'')::jsonb->NEW.owner_id->>state_id::text)::integer;
 context:=coalesce(nullif(current_setting('lp2.inventory_cancelled_movements',true),'')::jsonb,'{}'::jsonb);
 IF state_id IS NULL OR fresh IS DISTINCT FROM state_revision THEN context:=context #- ARRAY[NEW.owner_id,NEW.id::text];
 ELSE context:=context||jsonb_build_object(NEW.owner_id,coalesce(context->NEW.owner_id,'{}'::jsonb)||jsonb_build_object(NEW.id::text,state_revision));
 END IF;
 PERFORM set_config('lp2.inventory_cancelled_movements',context::text,true);
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS inventory_cancellation ON lp2.records;
CREATE TRIGGER inventory_cancellation AFTER UPDATE ON lp2.records FOR EACH ROW
 WHEN (OLD.record_type='stock_movement' AND NEW.record_type='stock_movement' AND OLD.status='active' AND NEW.status='cancelled')
 EXECUTE FUNCTION lp2.mark_inventory_cancellation();
-- Cancelled movements and observations are terminal historical instances; only trusted restore is exempt.
CREATE OR REPLACE FUNCTION lp2.inventory_terminal_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF coalesce(current_setting('lp2.inventory_restore_owner',true),'')=OLD.owner_id THEN RETURN NEW; END IF;
 ${raise("cancelled history is terminal")}
END $$;
DROP TRIGGER IF EXISTS inventory_terminal ON lp2.records;
CREATE TRIGGER inventory_terminal BEFORE UPDATE ON lp2.records FOR EACH ROW
 WHEN (OLD.record_type IN ('stock_movement','stock_observation') AND OLD.status='cancelled' AND NEW.status IS DISTINCT FROM 'cancelled')
 EXECUTE FUNCTION lp2.inventory_terminal_guard();
CREATE OR REPLACE FUNCTION lp2.enable_inventory_restore(scope text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF coalesce(scope,'')='' OR EXISTS(SELECT 1 FROM lp2.records WHERE owner_id=scope) OR EXISTS(SELECT 1 FROM lp2.inventory_states WHERE owner_id=scope)
  OR EXISTS(SELECT 1 FROM lp2.stock_movements WHERE owner_id=scope) OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=scope) THEN
  RAISE EXCEPTION 'LP2 inventory restore context requires an empty owner' USING ERRCODE='55000'; END IF;
 PERFORM set_config('lp2.inventory_restore_owner',scope,true);
END $$;
`;

const id = z.uuid(), owner_id = z.string().min(1);
const revision = z.number().int().positive().max(2147483647);
const storedDate = z.iso.date().refine(value => value >= minimumLocalDate && value <= maximumLocalDate);
const storedQuantity = z.number().refine(value => quantityToScaled(value) !== null);
export const inventoryRecoveryRows = {
  inventory_states: z.object({ owner_id, id, product_id: id, tracking: z.enum(trackingModes) }).strict(),
  stock_observations: z.object({ owner_id, id, product_id: id, sequence: revision, introduction_revision: revision, covered_through_revision: revision, value_kind: z.enum(observationValueKinds),
    quantity: storedQuantity.refine(value => value >= 0).nullable(), level: z.enum(observationLevels).nullable(), observed_on: storedDate.nullable() }).strict()
    .refine(row => row.covered_through_revision === row.introduction_revision - 1 && (row.value_kind === "exact") === (row.quantity !== null) && (row.value_kind === "level") === (row.level !== null)),
};
/** Core rows extended for inventory; registered by recovery.ts with the core tables. */
export const movementRecoveryRow = z.object({ owner_id, id, product_id: id, purchase_line_id: id.nullable(), movement_kind: z.enum(movementKinds),
  quantity: storedQuantity.refine(value => value > 0).nullable(), position_kind: z.enum(positionKinds), anchor_observation_id: id.nullable(),
  introduction_revision: revision, coverage_revision: revision, supersedes_id: id.nullable(), return_proof_line_id: id.nullable(), occurred_on: storedDate.nullable() }).strict()
  .refine(row => (row.position_kind === "after_observation") === (row.anchor_observation_id !== null) && (row.purchase_line_id === null || (row.movement_kind === "receive"))
    && (row.return_proof_line_id === null || row.movement_kind === "return") && row.supersedes_id !== row.id
    && (row.supersedes_id === null ? row.coverage_revision === row.introduction_revision : row.coverage_revision < row.introduction_revision));
export const stockEffect = z.enum(stockEffects);

type Row = Record<string, unknown> & { owner_id: string; id: string };
type Movement = z.infer<typeof movementRecoveryRow>;
type Observation = z.infer<typeof inventoryRecoveryRows.stock_observations>;
/**
 * The same rules as lp2.check_inventory_product over a whole bundle, scoped by source owner. Nothing is
 * repaired, reordered or inferred; cancelled anchors, receipts and proof lines remain valid history.
 */
export function validateInventoryRecovery(tables: Record<string, unknown[]>) {
  const invalid = (): never => fail("invalid_recovery_facts", "復元データの在庫状態・入出庫・残量確認の関係を確認してください。", 422);
  const parse = <T>(schema: z.ZodType<T>, rows: unknown[] | undefined) => (rows ?? []).map(row => { const parsed = schema.safeParse(row); return parsed.success ? parsed.data : invalid(); });
  const key = (owner: string, value: string) => `${owner}\0${value}`;
  const states = parse(inventoryRecoveryRows.inventory_states, tables.inventory_states), observations = parse(inventoryRecoveryRows.stock_observations, tables.stock_observations);
  const movements = parse(movementRecoveryRow, tables.stock_movements);
  const records = new Map((tables.records ?? []).map(value => { const row = value as Row & { record_type: string; status: string; revision: number }; return [key(row.owner_id, row.id), row]; }));
  const products = new Map((tables.products ?? []).map(value => { const row = value as Row & { product_kind: string }; return [key(row.owner_id, row.id), row]; }));
  const lines = new Map((tables.purchase_lines ?? []).map(value => { const row = value as Row & { product_id: string; quantity: number | null; stock_effect: string }; return [key(row.owner_id, row.id), row]; }));
  const status = (owner: string, value: string) => records.get(key(owner, value))?.status;
  const byProduct = new Map<string, { state: (typeof states)[number] | null; observations: Observation[]; movements: Movement[] }>();
  const group = (owner: string, product: string) => {
    const k = key(owner, product); if (!products.has(k)) invalid();
    const value = byProduct.get(k) ?? { state: null, observations: [], movements: [] }; byProduct.set(k, value); return value;
  };
  for (const state of states) { const target = group(state.owner_id, state.product_id); if (target.state) invalid(); target.state = state; }
  for (const observation of observations) group(observation.owner_id, observation.product_id).observations.push(observation);
  for (const movement of movements) group(movement.owner_id, movement.product_id).movements.push(movement);
  const receivingLines = new Map<string, string[]>();
  for (const line of lines.values()) if (line.stock_effect === "receive") { const k = key(line.owner_id, line.product_id); receivingLines.set(k, [...(receivingLines.get(k) ?? []), line.id]); }
  for (const [k, product] of products) {
    const facts = byProduct.get(k) ?? { state: null, observations: [], movements: [] };
    const receiving = receivingLines.get(k) ?? [];
    if (product.product_kind === "durable") { if (facts.state || facts.observations.length || facts.movements.length || receiving.length) invalid(); continue; }
    const state = facts.state ?? invalid(), stateRecord = records.get(key(state.owner_id, state.id));
    if (stateRecord?.record_type !== "inventory_state" || stateRecord.status !== "active") invalid();
    const current = stateRecord!.revision;
    if (state.tracking === "catalog_only" && (facts.observations.length || facts.movements.length)) invalid();
    const ordered = [...facts.observations].sort((a, b) => a.sequence - b.sequence);
    ordered.forEach((observation, index) => {
      if (observation.sequence !== index + 1 || observation.introduction_revision > current || (index > 0 && ordered[index - 1].introduction_revision >= observation.introduction_revision)) invalid();
    });
    const anchors = new Map(ordered.map(observation => [observation.id, observation]));
    const introductions = new Set(ordered.map(observation => observation.introduction_revision));
    const instances = new Map(facts.movements.map(movement => [movement.id, movement])), successors = new Set<string>();
    for (const movement of facts.movements) {
      if (movement.introduction_revision > current || introductions.has(movement.introduction_revision)) invalid();
      if (movement.anchor_observation_id !== null) { const anchor = anchors.get(movement.anchor_observation_id); if (!anchor || anchor.introduction_revision >= movement.coverage_revision) invalid(); }
      if (movement.supersedes_id !== null) {
        const previous = instances.get(movement.supersedes_id);
        if (!previous || successors.has(previous.id) || (previous.purchase_line_id !== null && !(tables.purchase_line_replacements ?? []).some(value => { const x = value as { owner_id:string; old_line_id:string; new_line_id:string|null }; return x.owner_id===movement.owner_id && x.old_line_id===previous.purchase_line_id && x.new_line_id===movement.purchase_line_id; })) || (previous.purchase_line_id !== null && (previous.position_kind !== movement.position_kind || previous.anchor_observation_id !== movement.anchor_observation_id)) || (previous.purchase_line_id === null && movement.purchase_line_id !== null) || previous.introduction_revision >= movement.introduction_revision
          || previous.coverage_revision !== movement.coverage_revision || status(previous.owner_id, previous.id) !== "cancelled") invalid();
        successors.add(previous!.id);
      }
      if (movement.purchase_line_id !== null) {
        const line = lines.get(key(movement.owner_id, movement.purchase_line_id));
        if (!line || line.product_id !== movement.product_id || line.stock_effect !== "receive" || status(line.owner_id, line.id) !== status(movement.owner_id, movement.id)
          || (line.quantity === null ? movement.quantity !== null : movement.quantity === null || quantityToScaled(line.quantity) !== quantityToScaled(movement.quantity))) invalid();
      }
      if (movement.return_proof_line_id !== null && lines.get(key(movement.owner_id, movement.return_proof_line_id))?.product_id !== movement.product_id) invalid();
    }
    const receipts = new Map<string, number>();
    for (const movement of facts.movements) if (movement.purchase_line_id !== null) receipts.set(movement.purchase_line_id, (receipts.get(movement.purchase_line_id) ?? 0) + 1);
    if (receiving.some(line => receipts.get(line) !== 1) || [...receipts.values()].some(count => count !== 1)) invalid();
  }
}
