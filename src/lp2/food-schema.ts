import { z } from "zod";
import { householdActivityChoice } from "../contracts/lp2-household";
import { foodKinds } from "../contracts/lp2-food";
import { movementQuantity, stockPositionInput } from "./inventory-store";
import { quantityToScaled } from "./quantities";
import { expectedRevisions, fail, operationKey, recordRef, text, uuid } from "./kernel";
import { checkLocalDate, maximumLocalDate, minimumLocalDate } from "./time";

const date = z.iso.date().refine(v => { try { checkLocalDate(v); return true; } catch { return false; } });
const magnitude = movementQuantity.nullable();
export const foodStockInput = z.strictObject({ product_id: uuid, quantity: magnitude, position: stockPositionInput });
export const foodItemInput = z.discriminatedUnion("kind", [foodStockInput.extend({ kind: z.literal("stock"), cooking_id: uuid.nullable().default(null) }),
  z.strictObject({ kind: z.literal("external"), description: text(500), quantity: magnitude, unit: text(100).nullable() })]);
const nutrient = z.number().finite().min(0).max(1000000000).refine(v => quantityToScaled(v) !== null).nullable();
export const foodNutritionInput = z.strictObject({ basis_quantity: movementQuantity, basis_unit: text(100), source: text(1000), certainty: z.enum(["label", "estimated", "measured"]), energy_kcal: nutrient, protein_g: nutrient, fat_g: nutrient, carbohydrate_g: nutrient });
export const foodContentInput = z.strictObject({ kind: z.enum(foodKinds), title: text(500), occurred_on: date.nullable(), note: z.string().max(10000).refine(v => !v.includes("\0")).default(""),
  ingredients: foodStockInput.array().max(100).default([]), outputs: foodStockInput.array().max(100).default([]), items: foodItemInput.array().max(100).default([]), recipe_id: uuid.nullable().default(null), recipe_revision: z.number().int().positive().nullable().default(null), plan_id: uuid.nullable().default(null), nutrition: foodNutritionInput.nullable().default(null) });
/** The digest of the exact stock impact the person reviewed; required only when the change has one. */
export const foodImpactAcknowledgement = z.string().regex(/^[0-9a-f]{32}$/).nullable().default(null);
/**
 * The Activity holding a cooking's or intake's time: the same none/create/existing choice and content as a household
 * performance. It is optional with no default, so a request without it normalizes and hashes exactly as before #92.
 * Omitted means none when recording and keeping the current link when correcting.
 */
export const foodActivityChoice = householdActivityChoice;
export type FoodActivityChoice = z.infer<typeof foodActivityChoice>;
/**
 * #231 B07: the active records carrying out plan_id as the person was shown them (a quick record from an open plan sends
 * []). When given, a plan carried out since, or no longer as shown, is refused: an old plan is never recorded silently and
 * its materials are not used twice. Optional with no default, so a request without it parses and hashes as before.
 */
export const foodPlanFulfilledBy = uuid.array().max(50).refine(ids => new Set(ids).size === ids.length);
export const foodRecordInput = foodContentInput.extend({ operation_key: operationKey, expected_revisions: expectedRevisions, activity: foodActivityChoice.optional(), plan_fulfilled_by: foodPlanFulfilledBy.optional() });
export const foodCorrectInput = foodRecordInput.extend({ entry_id: uuid, impact_acknowledgement: foodImpactAcknowledgement });
/** Omitted or keep leaves the linked Activity as it is; cancel also cancels it while it is active. */
export const foodCancelInput = z.strictObject({ operation_key: operationKey, expected_revisions: expectedRevisions, entry_id: uuid, impact_acknowledgement: foodImpactAcknowledgement, activity_action: z.enum(["keep", "cancel"]).optional() });
// Basis: the entry, its plan, up to 100 Products and the linked and chosen Activities.
const basisRefs = recordRef.array().max(104).default([]);
export const foodPreviewInput = z.union([foodContentInput.extend({ action: z.enum(["record", "correct"]).default("record"), entry_id: uuid.optional(), basis_refs: basisRefs, activity: foodActivityChoice.optional(), plan_fulfilled_by: foodPlanFulfilledBy.optional() }), z.strictObject({ action: z.literal("cancel"), entry_id: uuid, basis_refs: basisRefs })]);
export const foodDetailTypes = { food_entries: "food_entry" } as const;
export const foodRecoveryTables = ["food_entries", "food_versions", "food_parts", "food_nutrition"] as const;
const fk = (col: string, table: string) => `FOREIGN KEY(owner_id,${col}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const versionFk = "FOREIGN KEY(owner_id,entry_id,entry_revision) REFERENCES lp2.food_versions(owner_id,entry_id,revision) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED";
const positive = "numeric CHECK(quantity>0 AND quantity<=1000000000 AND quantity=round(quantity,6))";
const raiser = (s: string) => `RAISE EXCEPTION 'LP2 food invariant: ${s}' USING ERRCODE='23514';`;
export const foodSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.food_entries(owner_id text NOT NULL,id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('recipe','preset','plan','cooking','intake')),schedule_id uuid,PRIMARY KEY(owner_id,id),UNIQUE(owner_id,schedule_id),${fk("id", "records")},${fk("schedule_id", "schedules")},CHECK((kind='plan')=(schedule_id IS NOT NULL)));
CREATE TABLE IF NOT EXISTS lp2.food_versions(owner_id text NOT NULL,entry_id uuid NOT NULL,revision integer NOT NULL CHECK(revision>0),title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500),note text NOT NULL CHECK(length(note)<=10000),occurred_on date CHECK(occurred_on BETWEEN '${minimumLocalDate}' AND '${maximumLocalDate}'),recipe_id uuid,recipe_revision integer,recipe_title text,plan_id uuid,activity_id uuid,PRIMARY KEY(owner_id,entry_id,revision),${fk("entry_id", "food_entries")},${fk("plan_id", "food_entries")},${fk("activity_id", "activities")},CHECK(plan_id IS DISTINCT FROM entry_id),FOREIGN KEY(owner_id,recipe_id,recipe_revision) REFERENCES lp2.food_versions(owner_id,entry_id,revision) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK((recipe_id IS NULL AND recipe_revision IS NULL AND recipe_title IS NULL) OR (recipe_id IS NOT NULL AND recipe_revision IS NOT NULL AND recipe_title IS NOT NULL)));
CREATE TABLE IF NOT EXISTS lp2.food_parts(owner_id text NOT NULL,entry_id uuid NOT NULL,entry_revision integer NOT NULL,ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 299),role text NOT NULL CHECK(role IN ('ingredient','output','stock_intake','external')),product_id uuid,quantity ${positive},unit text,description text CHECK(length(description) BETWEEN 1 AND 500),position_kind text CHECK(position_kind IN ('before_first','after_observation','unresolved')),anchor_observation_id uuid,cooking_id uuid,movement_id uuid,PRIMARY KEY(owner_id,entry_id,entry_revision,ordinal),UNIQUE(owner_id,movement_id),${versionFk},${fk("product_id", "products")},${fk("anchor_observation_id", "stock_observations")},${fk("cooking_id", "food_entries")},${fk("movement_id", "stock_movements")},CHECK((role='external' AND product_id IS NULL AND description IS NOT NULL AND position_kind IS NULL AND anchor_observation_id IS NULL AND cooking_id IS NULL AND movement_id IS NULL) OR (role<>'external' AND product_id IS NOT NULL AND unit IS NOT NULL AND description IS NOT NULL AND position_kind IS NOT NULL AND ((position_kind='after_observation')=(anchor_observation_id IS NOT NULL)))),CHECK(cooking_id IS NULL OR role='stock_intake'));
CREATE TABLE IF NOT EXISTS lp2.food_nutrition(owner_id text NOT NULL,entry_id uuid NOT NULL,entry_revision integer NOT NULL,basis_quantity numeric NOT NULL CHECK(basis_quantity>0 AND basis_quantity<=1000000000 AND basis_quantity=round(basis_quantity,6)),basis_unit text NOT NULL CHECK(length(basis_unit) BETWEEN 1 AND 100),source text NOT NULL CHECK(length(source) BETWEEN 1 AND 1000),certainty text NOT NULL CHECK(certainty IN ('label','estimated','measured')),${["energy_kcal", "protein_g", "fat_g", "carbohydrate_g"].map(k => `${k} numeric CHECK(${k}>=0 AND ${k}<=1000000000 AND ${k}=round(${k},6))`).join(",")},PRIMARY KEY(owner_id,entry_id,entry_revision),${versionFk});
CREATE INDEX IF NOT EXISTS food_parts_cooking_idx ON lp2.food_parts(owner_id,cooking_id);
CREATE INDEX IF NOT EXISTS food_parts_product_idx ON lp2.food_parts(owner_id,product_id);
CREATE INDEX IF NOT EXISTS food_versions_activity_idx ON lp2.food_versions(owner_id,activity_id);
CREATE OR REPLACE FUNCTION lp2.check_food(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) LEFT JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision WHERE e.owner_id=scope AND e.id=target AND (r.record_type<>'food_entry' OR r.status NOT IN ('active','cancelled') OR v.entry_id IS NULL)) THEN ${raiser("entry version")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_versions v JOIN lp2.food_entries e ON e.owner_id=v.owner_id AND e.id=v.entry_id JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.id WHERE e.owner_id=scope AND e.id=target AND (v.revision>r.revision OR (e.kind='plan' AND v.occurred_on IS NULL))) THEN ${raiser("version bounds")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision JOIN lp2.schedules s ON s.owner_id=e.owner_id AND s.id=e.schedule_id JOIN lp2.records sr ON sr.owner_id=s.owner_id AND sr.id=s.id WHERE e.owner_id=scope AND e.id=target AND (sr.status<>r.status OR s.title<>v.title OR s.time_kind<>'date' OR s.local_date IS DISTINCT FROM v.occurred_on)) THEN ${raiser("plan schedule agreement")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts p JOIN lp2.food_entries e ON e.owner_id=p.owner_id AND e.id=p.entry_id JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.id LEFT JOIN lp2.stock_movements m ON m.owner_id=p.owner_id AND m.id=p.movement_id LEFT JOIN lp2.records mr ON mr.owner_id=m.owner_id AND mr.id=m.id LEFT JOIN lp2.products pr ON pr.owner_id=p.owner_id AND pr.id=p.product_id WHERE p.owner_id=scope AND p.entry_id=target AND
 ((p.role='ingredient' AND e.kind NOT IN ('recipe','preset','plan','cooking')) OR (p.role='output' AND e.kind NOT IN ('recipe','preset','plan','cooking')) OR (p.role IN ('stock_intake','external') AND e.kind NOT IN ('recipe','preset','plan','cooking','intake')) OR
 (p.product_id IS NOT NULL AND pr.product_kind='durable') OR (p.role='output' AND pr.product_kind<>'prepared') OR
 ((e.kind IN ('cooking','intake') AND p.role<>'external')<>(p.movement_id IS NOT NULL)) OR
 (p.movement_id IS NOT NULL AND (m.purchase_line_id IS NOT NULL OR m.product_id<>p.product_id OR m.quantity IS DISTINCT FROM p.quantity OR m.position_kind<>p.position_kind OR m.anchor_observation_id IS DISTINCT FROM p.anchor_observation_id OR m.movement_kind<>CASE WHEN p.role='output' THEN 'receive' ELSE 'use' END OR (mr.status='active')<>(r.status='active' AND p.entry_revision=r.revision))))) THEN ${raiser("owned movement agreement")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts p JOIN lp2.food_entries c ON c.owner_id=p.owner_id AND c.id=p.cooking_id JOIN lp2.records cr ON cr.owner_id=c.owner_id AND cr.id=c.id JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.entry_id WHERE p.owner_id=scope AND p.entry_id=target AND (c.kind<>'cooking' OR NOT EXISTS(SELECT 1 FROM lp2.food_parts o WHERE o.owner_id=c.owner_id AND o.entry_id=c.id AND o.role='output' AND o.product_id=p.product_id) OR (r.status='active' AND p.entry_revision=r.revision AND (cr.status<>'active' OR NOT EXISTS(SELECT 1 FROM lp2.food_parts o WHERE o.owner_id=c.owner_id AND o.entry_id=c.id AND o.entry_revision=cr.revision AND o.role='output' AND o.product_id=p.product_id))))) THEN ${raiser("cooking allocation parent")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts o JOIN lp2.records cr ON cr.owner_id=o.owner_id AND cr.id=o.entry_id WHERE o.owner_id=scope AND o.entry_id=target AND o.role='output' AND o.entry_revision=cr.revision AND o.quantity IS NOT NULL AND o.quantity < (SELECT COALESCE(sum(p.quantity),0) FROM lp2.food_parts p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.entry_id WHERE p.owner_id=o.owner_id AND p.cooking_id=o.entry_id AND p.product_id=o.product_id AND p.entry_revision=r.revision AND r.status='active')) THEN ${raiser("allocation exceeds output")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts p JOIN lp2.food_entries e ON e.owner_id=p.owner_id AND e.id=p.entry_id LEFT JOIN lp2.stock_observations o ON o.owner_id=p.owner_id AND o.id=p.anchor_observation_id WHERE p.owner_id=scope AND p.entry_id=target AND ((e.kind='intake' AND p.role IN ('ingredient','output')) OR (p.cooking_id IS NOT NULL AND e.kind NOT IN ('cooking','intake')) OR (p.anchor_observation_id IS NOT NULL AND o.product_id<>p.product_id))) THEN ${raiser("part shape")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_versions v JOIN lp2.food_entries recipe ON recipe.owner_id=v.owner_id AND recipe.id=v.recipe_id JOIN lp2.food_versions original ON original.owner_id=v.owner_id AND original.entry_id=v.recipe_id AND original.revision=v.recipe_revision WHERE v.owner_id=scope AND v.entry_id=target AND (recipe.kind NOT IN ('recipe','preset') OR original.title<>v.recipe_title)) THEN ${raiser("recipe snapshot")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_versions v JOIN lp2.food_entries e ON e.owner_id=v.owner_id AND e.id=v.entry_id JOIN lp2.food_entries plan ON plan.owner_id=v.owner_id AND plan.id=v.plan_id WHERE v.owner_id=scope AND v.entry_id=target AND (plan.kind<>'plan' OR e.kind NOT IN ('cooking','intake'))) THEN ${raiser("plan fulfilment")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_versions v JOIN lp2.food_entries e ON e.owner_id=v.owner_id AND e.id=v.entry_id WHERE v.owner_id=scope AND v.entry_id=target AND v.activity_id IS NOT NULL AND e.kind NOT IN ('cooking','intake')) THEN ${raiser("activity time")} END IF;
 -- #159: while its plan is active, a carried-out plan's time is linked to the plan's Schedule.
 IF EXISTS(SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision JOIN lp2.food_entries plan ON plan.owner_id=v.owner_id AND plan.id=v.plan_id JOIN lp2.records pr ON pr.owner_id=plan.owner_id AND pr.id=plan.id WHERE e.owner_id=scope AND e.id=target AND r.status='active' AND pr.status='active' AND v.activity_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM lp2.schedule_activity_links l WHERE l.owner_id=e.owner_id AND l.activity_id=v.activity_id AND l.schedule_id=plan.schedule_id)) THEN ${raiser("plan activity link")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) WHERE e.owner_id=scope AND e.id=target AND ((SELECT count(*) FROM lp2.food_versions v WHERE v.owner_id=e.owner_id AND v.entry_id=e.id)<>r.revision OR (r.status='active' AND e.kind='cooking' AND NOT EXISTS(SELECT 1 FROM lp2.food_parts p WHERE p.owner_id=e.owner_id AND p.entry_id=e.id AND p.entry_revision=r.revision AND p.role='output')) OR (r.status='active' AND e.kind='intake' AND NOT EXISTS(SELECT 1 FROM lp2.food_parts p WHERE p.owner_id=e.owner_id AND p.entry_id=e.id AND p.entry_revision=r.revision AND p.role IN ('stock_intake','external'))))) THEN ${raiser("complete versions and content")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts p JOIN lp2.food_versions v ON v.owner_id=p.owner_id AND v.entry_id=p.entry_id AND v.revision=p.entry_revision JOIN lp2.stock_movements m ON m.owner_id=p.owner_id AND m.id=p.movement_id WHERE p.owner_id=scope AND p.entry_id=target AND m.occurred_on IS DISTINCT FROM v.occurred_on) THEN ${raiser("movement date")} END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_food_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text; key uuid; targets uuid[]; affected uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME IN ('food_versions','food_parts','food_nutrition') THEN
  key:=CASE WHEN TG_OP='DELETE' THEN OLD.entry_id ELSE NEW.entry_id END;
  SELECT array_agg(DISTINCT id) INTO targets FROM (SELECT key AS id UNION ALL SELECT cooking_id FROM lp2.food_parts WHERE owner_id=scope AND entry_id=key AND cooking_id IS NOT NULL) q;
 ELSIF TG_TABLE_NAME='food_entries' THEN
  key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  SELECT array_agg(DISTINCT id) INTO targets FROM (SELECT key AS id UNION ALL SELECT entry_id FROM lp2.food_parts WHERE owner_id=scope AND cooking_id=key) q;
 ELSIF TG_TABLE_NAME='schedule_activity_links' THEN
  key:=CASE WHEN TG_OP='DELETE' THEN OLD.activity_id ELSE NEW.activity_id END;
  SELECT array_agg(DISTINCT entry_id) INTO targets FROM lp2.food_versions WHERE owner_id=scope AND activity_id=key;
 ELSE
  key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  SELECT array_agg(DISTINCT id) INTO targets FROM (
   SELECT e.id FROM lp2.food_entries e WHERE e.owner_id=scope AND (e.id=key OR e.schedule_id=key)
   UNION ALL SELECT p.entry_id FROM lp2.food_parts p WHERE p.owner_id=scope AND (p.movement_id=key OR p.product_id=key OR p.cooking_id=key)
   UNION ALL SELECT p.cooking_id FROM lp2.food_parts p WHERE p.owner_id=scope AND p.movement_id=key AND p.cooking_id IS NOT NULL) q;
 END IF;
 IF targets IS NOT NULL THEN FOREACH affected IN ARRAY targets LOOP PERFORM lp2.check_food(scope,affected); END LOOP; END IF;
 RETURN NULL;
END $$;
${["food_entries", "food_versions", "food_parts", "food_nutrition", "records", "stock_movements", "schedules", "products", "schedule_activity_links"].map(t => `DROP TRIGGER IF EXISTS food_rules ON lp2.${t}; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${t} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();`).join("\n")}
CREATE OR REPLACE FUNCTION lp2.food_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${raiser("food versions and parts are immutable")} END $$;
${["food_entries", "food_versions", "food_parts", "food_nutrition"].map(t => `DROP TRIGGER IF EXISTS food_history ON lp2.${t}; CREATE TRIGGER food_history BEFORE UPDATE OR DELETE ON lp2.${t} FOR EACH ROW EXECUTE FUNCTION lp2.food_history_guard();`).join("\n")}
`;
const owner_id = z.string().min(1), id = z.uuid();
export const foodRecoveryRows = {
  food_entries: z.strictObject({ owner_id, id, kind: z.enum(foodKinds), schedule_id: id.nullable() }),
  food_versions: z.strictObject({ owner_id, entry_id: id, revision: z.number().int().positive(), title: text(500), note: z.string().max(10000), occurred_on: date.nullable(), recipe_id: id.nullable(), recipe_revision: z.number().int().positive().nullable(), recipe_title: text(500).nullable(), plan_id: id.nullable(), activity_id: id.nullable() }),
  food_parts: z.strictObject({ owner_id, entry_id: id, entry_revision: z.number().int().positive(), ordinal: z.number().int().min(0).max(299), role: z.enum(["ingredient", "output", "stock_intake", "external"]), product_id: id.nullable(), quantity: magnitude, unit: text(100).nullable(), description: text(500).nullable(), position_kind: z.enum(["before_first", "after_observation", "unresolved"]).nullable(), anchor_observation_id: id.nullable(), cooking_id: id.nullable(), movement_id: id.nullable() }),
  food_nutrition: foodNutritionInput.extend({ owner_id, entry_id: id, entry_revision: z.number().int().positive() }),
};
type Recovery = { [K in keyof typeof foodRecoveryRows]: z.infer<(typeof foodRecoveryRows)[K]>[] } & { records: { id: string; record_type: string; revision: number; status: string }[]; products: { id: string; product_kind: string }[]; schedules: { id: string; title: string; time_kind: string; local_date: string | null }[]; schedule_activity_links: { activity_id: string; schedule_id: string }[]; stock_observations: { id: string; product_id: string }[]; stock_movements: { id: string; product_id: string; quantity: number | null; movement_kind: string; position_kind: string; anchor_observation_id: string | null; purchase_line_id: string | null; occurred_on: string | null }[] };
export function validateFoodRecovery(t: Recovery) {
  const invalid = () => fail("invalid_recovery_facts", "食事の履歴・在庫との関係が一致しません。", 422);
  const records = new Map(t.records.map(r => [r.id, r]));
  const entries = new Map(t.food_entries.map(r => [r.id, r]));
  const versions = new Map(t.food_versions.map(r => [`${r.entry_id}/${r.revision}`, r]));
  const movements = new Map(t.stock_movements.map(r => [r.id, r]));
  const seen = new Set<string>();
  if (entries.size !== t.food_entries.length || versions.size !== t.food_versions.length) invalid();
  for (const e of t.food_entries) { const r = records.get(e.id); if (!r || !versions.has(`${e.id}/${r.revision}`) || !["active", "cancelled"].includes(r.status) || (e.kind === "plan") !== (e.schedule_id !== null)) invalid(); }
  for (const v of t.food_versions) { if (!entries.has(v.entry_id) || v.revision > records.get(v.entry_id)!.revision || (entries.get(v.entry_id)!.kind === "plan" && v.occurred_on === null)) invalid(); if (v.recipe_id !== null && !versions.has(`${v.recipe_id}/${v.recipe_revision}`)) invalid(); }
  for (const p of t.food_parts) {
    if (!versions.has(`${p.entry_id}/${p.entry_revision}`)) invalid();
    const e = entries.get(p.entry_id)!, r = records.get(p.entry_id)!;
    if ((["cooking", "intake"].includes(e.kind) && p.role !== "external") !== (p.movement_id !== null)) invalid();
    if (p.movement_id) { const m = movements.get(p.movement_id); if (seen.has(p.movement_id) || !m || m.product_id !== p.product_id || m.quantity !== p.quantity || m.movement_kind !== (p.role === "output" ? "receive" : "use") || (records.get(p.movement_id)?.status === "active") !== (r.status === "active" && p.entry_revision === r.revision)) invalid(); seen.add(p.movement_id); }
    if (p.cooking_id && (entries.get(p.cooking_id)?.kind !== "cooking" || !t.food_parts.some(o => o.entry_id === p.cooking_id && o.role === "output" && o.product_id === p.product_id))) invalid();
  }
  const products = new Map(t.products.map(p => [p.id, p]));
  const schedules = new Map(t.schedules.map(p => [p.id, p]));
  const observations = new Map(t.stock_observations.map(p => [p.id, p]));
  const partKeys = new Set<string>(), nutritionKeys = new Set<string>();
  const links = new Set(t.schedule_activity_links.map(l => `${l.activity_id}/${l.schedule_id}`));
  for (const e of t.food_entries) {
    const r = records.get(e.id)!, current = versions.get(`${e.id}/${r.revision}`)!;
    // #159: while its plan is active, a carried-out plan's time is linked to the plan's Schedule.
    const plan = current.plan_id === null ? undefined : entries.get(current.plan_id);
    if (r.status === "active" && current.activity_id !== null && plan?.schedule_id && records.get(plan.id)?.status === "active" && !links.has(`${current.activity_id}/${plan.schedule_id}`)) invalid();
    if (t.food_versions.filter(v => v.entry_id === e.id).length !== r.revision) invalid();
    if (e.schedule_id) { const s = schedules.get(e.schedule_id); if (!s || records.get(s.id)?.status !== r.status || s.title !== current.title || s.time_kind !== "date" || s.local_date !== current.occurred_on) invalid(); }
    const currentParts = t.food_parts.filter(p => p.entry_id === e.id && p.entry_revision === r.revision);
    if (r.status === "active" && ((e.kind === "cooking" && !currentParts.some(p => p.role === "output")) || (e.kind === "intake" && !currentParts.some(p => ["stock_intake", "external"].includes(p.role))))) invalid();
  }
  for (const v of t.food_versions) {
    if (v.recipe_id !== null) { const source = versions.get(`${v.recipe_id}/${v.recipe_revision}`); if (!source || !["recipe", "preset"].includes(entries.get(v.recipe_id)?.kind ?? "") || source.title !== v.recipe_title) invalid(); }
    else if (v.recipe_revision !== null || v.recipe_title !== null) invalid();
    if (v.plan_id !== null && (v.plan_id === v.entry_id || entries.get(v.plan_id)?.kind !== "plan" || !["cooking", "intake"].includes(entries.get(v.entry_id)!.kind))) invalid();
    // Only a cooking or intake holds its time in an Activity; a link to a since-cancelled Activity is a kept fact.
    if (v.activity_id !== null && (records.get(v.activity_id)?.record_type !== "activity" || !["cooking", "intake"].includes(entries.get(v.entry_id)!.kind))) invalid();
  }
  for (const p of t.food_parts) {
    const key = `${p.entry_id}/${p.entry_revision}/${p.ordinal}`, e = entries.get(p.entry_id)!, r = records.get(p.entry_id)!;
    if (partKeys.has(key)) invalid(); partKeys.add(key);
    if (p.role === "external") { if (p.product_id !== null || !p.description || p.position_kind !== null || p.anchor_observation_id !== null || p.cooking_id !== null || p.movement_id !== null) invalid(); }
    else { if (!p.product_id || !products.has(p.product_id) || products.get(p.product_id)!.product_kind === "durable" || !p.description || !p.unit || !p.position_kind || (p.position_kind === "after_observation") !== (p.anchor_observation_id !== null)) invalid(); if (p.role === "output" && products.get(p.product_id!)?.product_kind !== "prepared") invalid(); }
    if (p.anchor_observation_id && observations.get(p.anchor_observation_id)?.product_id !== p.product_id) invalid();
    if (e.kind === "intake" && ["ingredient", "output"].includes(p.role)) invalid();
    if (p.cooking_id && (p.role !== "stock_intake" || !["cooking", "intake"].includes(e.kind))) invalid();
    if (p.movement_id) { const m = movements.get(p.movement_id)!; const v = versions.get(`${p.entry_id}/${p.entry_revision}`)!; if (m.position_kind !== p.position_kind || m.anchor_observation_id !== p.anchor_observation_id || m.purchase_line_id !== null || m.occurred_on !== v.occurred_on) invalid(); }
    if (p.cooking_id && p.entry_revision === r.revision && r.status === "active" && (records.get(p.cooking_id)?.status !== "active" || !t.food_parts.some(o => o.entry_id === p.cooking_id && o.entry_revision === records.get(p.cooking_id)?.revision && o.product_id === p.product_id && o.role === "output"))) invalid();
    if (p.role === "output" && p.entry_revision === r.revision && r.status === "active" && p.quantity !== null) {
      const consumed = t.food_parts.filter(q => q.cooking_id === p.entry_id && q.product_id === p.product_id && records.get(q.entry_id)?.status === "active" && records.get(q.entry_id)?.revision === q.entry_revision).reduce((sum, q) => sum + (q.quantity === null ? 0n : quantityToScaled(q.quantity)!), 0n);
      if (consumed > quantityToScaled(p.quantity)!) invalid();
    }
  }
  for (const n of t.food_nutrition) { const key = `${n.entry_id}/${n.entry_revision}`; if (!versions.has(key) || nutritionKeys.has(key)) invalid(); nutritionKeys.add(key); }
}
