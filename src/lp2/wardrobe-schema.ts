import { z } from "zod";
import { careKinds, imageUrl, itemKinds, possessions, seasons, wardrobeNote } from "../contracts/lp2-wardrobe";
import { fail } from "./kernel";
import { canonicalTimezone, checkLocalDate, maximumLocalDate, minimumLocalDate, zoneNamePattern } from "./time";

export const wardrobeDetailTypes = { owned_items: "owned_item", outfits: "outfit", wears: "wear", care_records: "care" } as const;
const detail = (name: string, columns: string) => `CREATE TABLE IF NOT EXISTS lp2.${name}(owner_id text NOT NULL,id uuid NOT NULL,${columns},PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);`;
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const values = (values: readonly string[]) => values.map(value => `'${value}'`).join(",");
const label = (column: string, max: number, nullable = false) => `${column} text ${nullable ? "" : "NOT NULL"} CHECK(length(${column}) BETWEEN 1 AND ${max} AND ${column}=btrim(${column}))`;
const date = (column: string, required = false) => `${column} date ${required ? "NOT NULL" : ""} CHECK(${column} BETWEEN '${minimumLocalDate}'::date AND '${maximumLocalDate}'::date)`;
const note = "note text NOT NULL CHECK(length(note)<=10000)";
export const wardrobeSchemaSql = `
${detail("owned_items", `${label("name", 500)},${note},item_kind text NOT NULL CHECK(item_kind IN (${values(itemKinds)})),possession text NOT NULL CHECK(possession IN (${values(possessions)})),${date("disposed_on")},${date("acquired_on")},${label("location", 100, true)},purchase_line_id uuid,${fk("purchase_line_id", "purchase_lines")},CHECK(possession='disposed' OR disposed_on IS NULL),CHECK(acquired_on IS NULL OR disposed_on IS NULL OR acquired_on<=disposed_on)`)}
CREATE TABLE IF NOT EXISTS lp2.clothing_details(owner_id text NOT NULL,id uuid NOT NULL,${["category", "colors", "size", "material", "purpose"].map(column => label(column, 100, true)).join(",")},PRIMARY KEY(owner_id,id),${fk("id", "owned_items")});
CREATE TABLE IF NOT EXISTS lp2.clothing_seasons(owner_id text NOT NULL,owned_item_id uuid NOT NULL,season text NOT NULL CHECK(season IN (${values(seasons)})),PRIMARY KEY(owner_id,owned_item_id,season),${fk("owned_item_id", "clothing_details")});
CREATE TABLE IF NOT EXISTS lp2.owned_item_images(owner_id text NOT NULL,owned_item_id uuid NOT NULL,position smallint NOT NULL CHECK(position BETWEEN 0 AND 9),url text NOT NULL CHECK(length(url)<=2048 AND url ~ '^https?://[^/[:space:]]+'),PRIMARY KEY(owner_id,owned_item_id,position),${fk("owned_item_id", "owned_items")});
${detail("outfits", `${label("name", 500)},${note}`)}
CREATE TABLE IF NOT EXISTS lp2.outfit_items(owner_id text NOT NULL,outfit_id uuid NOT NULL,owned_item_id uuid NOT NULL,PRIMARY KEY(owner_id,outfit_id,owned_item_id),${fk("outfit_id", "outfits")},${fk("owned_item_id", "owned_items")});
${detail("wears", `${date("worn_on", true)},timezone text NOT NULL CHECK(timezone ~ '${zoneNamePattern}'),${note},outfit_id uuid,activity_id uuid,${fk("outfit_id", "outfits")},${fk("activity_id", "activities")}`)}
CREATE TABLE IF NOT EXISTS lp2.wear_items(owner_id text NOT NULL,wear_id uuid NOT NULL,owned_item_id uuid NOT NULL,${label("item_name", 500)},item_revision integer NOT NULL CHECK(item_revision BETWEEN 1 AND 2147483647),PRIMARY KEY(owner_id,wear_id,owned_item_id),${fk("wear_id", "wears")},${fk("owned_item_id", "owned_items")});
${detail("care_records", `owned_item_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN (${values(careKinds)})),${date("performed_on")},timezone text NOT NULL CHECK(timezone ~ '${zoneNamePattern}'),${note},task_id uuid,activity_id uuid,transaction_id uuid,${fk("owned_item_id", "owned_items")},${fk("task_id", "tasks")},${fk("activity_id", "activities")},${fk("transaction_id", "transactions")}`)}
CREATE INDEX IF NOT EXISTS lp2_outfit_item_target_idx ON lp2.outfit_items(owner_id,owned_item_id,outfit_id);
CREATE INDEX IF NOT EXISTS lp2_wear_item_target_idx ON lp2.wear_items(owner_id,owned_item_id,wear_id);
CREATE INDEX IF NOT EXISTS lp2_care_item_idx ON lp2.care_records(owner_id,owned_item_id,id);
CREATE INDEX IF NOT EXISTS lp2_owned_item_proof_idx ON lp2.owned_items(owner_id,purchase_line_id);
CREATE OR REPLACE FUNCTION lp2.check_wardrobe_item(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE kind text; live boolean; BEGIN
 SELECT t.item_kind,r.status='active' INTO kind,live FROM lp2.owned_items t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=scope AND t.id=target;
 IF kind IS NULL THEN RETURN; END IF;
 IF (kind='clothing')<>EXISTS(SELECT 1 FROM lp2.clothing_details c WHERE c.owner_id=scope AND c.id=target) THEN RAISE EXCEPTION 'LP2 clothing extension shape invalid' USING ERRCODE='23514'; END IF;
 IF live AND kind='clothing' AND NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=scope AND d.record_id=target AND d.domain='wardrobe' AND d.confirmed) THEN RAISE EXCEPTION 'LP2 active clothing needs wardrobe domain' USING ERRCODE='23514'; END IF;
 IF live AND kind<>'clothing' AND EXISTS(SELECT 1 FROM lp2.outfit_items i JOIN lp2.records r ON r.owner_id=i.owner_id AND r.id=i.outfit_id WHERE i.owner_id=scope AND i.owned_item_id=target AND r.status='active') THEN RAISE EXCEPTION 'LP2 active outfit member must remain clothing' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.owned_items t JOIN lp2.purchase_lines l ON l.owner_id=t.owner_id AND l.id=t.purchase_line_id JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id WHERE t.owner_id=scope AND t.id=target AND p.product_kind<>'durable') THEN RAISE EXCEPTION 'LP2 owned item proof must be durable purchase line' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.owned_item_images i WHERE i.owner_id=scope AND i.owned_item_id=target HAVING count(*)>0 AND max(position)<>count(*)-1) THEN RAISE EXCEPTION 'LP2 image order must be contiguous' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_wardrobe_outfit(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF (SELECT count(*) FROM lp2.outfit_items WHERE owner_id=scope AND outfit_id=target)>50 THEN RAISE EXCEPTION 'LP2 outfit member limit' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.outfit_items i JOIN lp2.records r ON r.owner_id=i.owner_id AND r.id=i.outfit_id JOIN lp2.owned_items t ON t.owner_id=i.owner_id AND t.id=i.owned_item_id JOIN lp2.records ir ON ir.owner_id=t.owner_id AND ir.id=t.id WHERE i.owner_id=scope AND i.outfit_id=target AND r.status='active' AND ir.status='active' AND t.item_kind<>'clothing') THEN RAISE EXCEPTION 'LP2 active outfit member must remain clothing' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_wardrobe_wear(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM lp2.wears WHERE owner_id=scope AND id=target) AND (SELECT count(*) FROM lp2.wear_items WHERE owner_id=scope AND wear_id=target) NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'LP2 wear snapshot member limit' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.wear_items i JOIN lp2.records r ON r.owner_id=i.owner_id AND r.id=i.owned_item_id WHERE i.owner_id=scope AND i.wear_id=target AND i.item_revision>r.revision) THEN RAISE EXCEPTION 'LP2 wear snapshot revision is in future' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_wardrobe_rules() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text; BEGIN
 IF TG_OP='DELETE' THEN scope=OLD.owner_id; ELSE scope=NEW.owner_id; END IF;
 IF TG_TABLE_NAME='records' THEN
  IF TG_OP='DELETE' THEN RETURN NULL; END IF;
  IF NEW.record_type IN ('owned_item','outfit','wear','care') AND NEW.status NOT IN ('active','cancelled') THEN RAISE EXCEPTION 'LP2 wardrobe status invalid' USING ERRCODE='23514'; END IF;
  IF NEW.record_type='owned_item' THEN PERFORM lp2.check_wardrobe_item(scope,NEW.id); ELSIF NEW.record_type='outfit' THEN PERFORM lp2.check_wardrobe_outfit(scope,NEW.id); ELSIF NEW.record_type='wear' THEN PERFORM lp2.check_wardrobe_wear(scope,NEW.id); END IF;
 ELSIF TG_TABLE_NAME IN ('owned_items','clothing_details') THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_item(NEW.owner_id,NEW.id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_item(OLD.owner_id,OLD.id); END IF;
 ELSIF TG_TABLE_NAME='domain_assignments' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_item(NEW.owner_id,NEW.record_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_item(OLD.owner_id,OLD.record_id); END IF;
 ELSIF TG_TABLE_NAME='owned_item_images' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_item(NEW.owner_id,NEW.owned_item_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_item(OLD.owner_id,OLD.owned_item_id); END IF;
 ELSIF TG_TABLE_NAME='outfit_items' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_outfit(NEW.owner_id,NEW.outfit_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_outfit(OLD.owner_id,OLD.outfit_id); END IF;
 ELSIF TG_TABLE_NAME='outfits' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_outfit(NEW.owner_id,NEW.id); END IF;
 ELSIF TG_TABLE_NAME='wear_items' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_wear(NEW.owner_id,NEW.wear_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_wear(OLD.owner_id,OLD.wear_id); END IF;
 ELSIF TG_TABLE_NAME='wears' AND TG_OP<>'DELETE' THEN
  PERFORM lp2.check_wardrobe_wear(scope,NEW.id);
 END IF; RETURN NULL;
END $$;
${["records", "owned_items", "clothing_details", "owned_item_images", "domain_assignments", "outfits", "outfit_items", "wears", "wear_items", "care_records"].map(table => `DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.${table}; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();`).join("\n")}
CREATE OR REPLACE FUNCTION lp2.immutable_wear_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LP2 wear snapshots require explicit replacement' USING ERRCODE='23514'; END $$;
DROP TRIGGER IF EXISTS immutable_snapshot ON lp2.wear_items;
CREATE TRIGGER immutable_snapshot BEFORE UPDATE ON lp2.wear_items FOR EACH ROW EXECUTE FUNCTION lp2.immutable_wear_snapshot();
`;

const id = z.uuid(), owner_id = z.string().min(1), base = { owner_id, id };
const recoveryDate = z.string().refine(v => { try { return checkLocalDate(v) === v; } catch { return false; } });
const recoveryZone = z.string().max(64).refine(v => { try { return canonicalTimezone(v) === v; } catch { return false; } });
const recoveryLabel = z.string().refine(v => !!v && v.trim() === v && [...v].length <= 500 && !v.includes("\0"));
const recoveryAttribute = z.string().refine(v => v.length > 0 && v.trim() === v && [...v].length <= 100 && !v.includes("\0")).nullable();
export const wardrobeRecoveryRows = {
  owned_items: z.object({ ...base, name: recoveryLabel, note: wardrobeNote, item_kind: z.enum(itemKinds), possession: z.enum(possessions), disposed_on: recoveryDate.nullable(), acquired_on: recoveryDate.nullable(), location: recoveryAttribute, purchase_line_id: id.nullable() }).strict().refine(v => (v.possession === "disposed" || v.disposed_on === null) && !(v.acquired_on && v.disposed_on && v.acquired_on > v.disposed_on)),
  clothing_details: z.object({ ...base, category: recoveryAttribute, colors: recoveryAttribute, size: recoveryAttribute, material: recoveryAttribute, purpose: recoveryAttribute }).strict(),
  clothing_seasons: z.object({ owner_id, owned_item_id: id, season: z.enum(seasons) }).strict(),
  owned_item_images: z.object({ owner_id, owned_item_id: id, position: z.number().int().min(0).max(9), url: imageUrl }).strict(),
  outfits: z.object({ ...base, name: recoveryLabel, note: wardrobeNote }).strict(),
  outfit_items: z.object({ owner_id, outfit_id: id, owned_item_id: id }).strict(),
  wears: z.object({ ...base, worn_on: recoveryDate, timezone: recoveryZone, note: wardrobeNote, outfit_id: id.nullable(), activity_id: id.nullable() }).strict(),
  wear_items: z.object({ owner_id, wear_id: id, owned_item_id: id, item_name: recoveryLabel, item_revision: z.number().int().min(1).max(2147483647) }).strict(),
  care_records: z.object({ ...base, owned_item_id: id, kind: z.enum(careKinds), performed_on: recoveryDate.nullable(), timezone: recoveryZone, note: wardrobeNote, task_id: id.nullable(), activity_id: id.nullable(), transaction_id: id.nullable() }).strict(),
};
export const wardrobeRecoveryTables = ["owned_items", "clothing_details", "clothing_seasons", "owned_item_images", "outfits", "outfit_items", "wears", "wear_items", "care_records"] as const;
/** All lookups include the source owner; this validator never repairs or infers facts. */
export function validateWardrobeRecovery(tables: Record<string, unknown[]>) {
  const invalid = (): never => fail("invalid_recovery_facts", "復元データの所有物・衣服・着用・手入れの型や関係を確認してください。", 422);
  const rows = Object.fromEntries(wardrobeRecoveryTables.map(table => [table, (tables[table] ?? []).map(row => { const parsed = wardrobeRecoveryRows[table].safeParse(row); return parsed.success ? parsed.data : invalid(); })])) as { [K in keyof typeof wardrobeRecoveryRows]: z.infer<typeof wardrobeRecoveryRows[K]>[] };
  const key = (owner: string, id: string) => `${owner}\0${id}`;
  const records = new Map((tables.records ?? []).map(value => { const row = value as { owner_id: string; id: string; record_type: string; status: string; revision: number }; return [key(row.owner_id, row.id), row]; }));
  const typed = (owner: string, id: string | null, type: string) => { if (id !== null && records.get(key(owner, id))?.record_type !== type) invalid(); };
  const primaryKeys = { owned_items: ["id"], clothing_details: ["id"], clothing_seasons: ["owned_item_id", "season"], owned_item_images: ["owned_item_id", "position"], outfits: ["id"], outfit_items: ["outfit_id", "owned_item_id"], wears: ["id"], wear_items: ["wear_id", "owned_item_id"], care_records: ["id"] };
  for (const table of wardrobeRecoveryTables) { const seen = new Set<string>(); for (const row of rows[table]) { const value = row as Record<string, unknown>, pk = JSON.stringify([value.owner_id, ...primaryKeys[table].map(column => value[column])]); if (seen.has(pk)) invalid(); seen.add(pk); } }
  for (const [table, type] of Object.entries(wardrobeDetailTypes)) for (const row of rows[table as keyof typeof wardrobeDetailTypes]) { typed(row.owner_id, row.id, type); if (!["active", "cancelled"].includes(records.get(key(row.owner_id, row.id))?.status ?? "")) invalid(); }
  const items = new Map(rows.owned_items.map(row => [key(row.owner_id, row.id), row]));
  const clothes = new Set(rows.clothing_details.map(row => key(row.owner_id, row.id)));
  const wardrobes = new Set((tables.domain_assignments ?? []).flatMap(value => { const row = value as { owner_id: string; record_id: string; domain: string; confirmed: boolean }; return row.domain === "wardrobe" && row.confirmed ? [key(row.owner_id, row.record_id)] : []; }));
  const lines = new Map((tables.purchase_lines ?? []).map(value => { const row = value as { owner_id: string; id: string; product_id: string }; return [key(row.owner_id, row.id), row]; }));
  const products = new Map((tables.products ?? []).map(value => { const row = value as { owner_id: string; id: string; product_kind: string }; return [key(row.owner_id, row.id), row]; }));
  for (const row of rows.owned_items) {
    const k = key(row.owner_id, row.id); if ((row.item_kind === "clothing") !== clothes.has(k)) invalid();
    if (records.get(k)?.status === "active" && row.item_kind === "clothing" && !wardrobes.has(k)) invalid();
    typed(row.owner_id, row.purchase_line_id, "purchase_line");
    if (row.purchase_line_id) { const line = lines.get(key(row.owner_id, row.purchase_line_id)); if (!line || products.get(key(row.owner_id, line.product_id))?.product_kind !== "durable") invalid(); }
  }
  for (const row of rows.clothing_details) if (!items.has(key(row.owner_id, row.id))) invalid();
  for (const row of rows.clothing_seasons) if (!clothes.has(key(row.owner_id, row.owned_item_id))) invalid();
  const imagePositions = new Map<string, number[]>();
  for (const row of rows.owned_item_images) { typed(row.owner_id, row.owned_item_id, "owned_item"); if (!items.has(key(row.owner_id, row.owned_item_id))) invalid(); const k = key(row.owner_id, row.owned_item_id); imagePositions.set(k, [...(imagePositions.get(k) ?? []), row.position]); }
  for (const positions of imagePositions.values()) if (positions.sort((a, b) => a - b).some((position, index) => position !== index)) invalid();
  const outfitCounts = new Map<string, number>(), wearCounts = new Map<string, number>();
  for (const row of rows.outfit_items) {
    typed(row.owner_id, row.outfit_id, "outfit"); typed(row.owner_id, row.owned_item_id, "owned_item");
    const k = key(row.owner_id, row.outfit_id), itemKey = key(row.owner_id, row.owned_item_id), item = items.get(itemKey); if (!item) invalid();
    outfitCounts.set(k, (outfitCounts.get(k) ?? 0) + 1);
    if (records.get(k)?.status === "active" && records.get(itemKey)?.status === "active" && item?.item_kind !== "clothing") invalid();
  }
  if ([...outfitCounts.values()].some(count => count > 50)) invalid();
  for (const row of rows.wears) { typed(row.owner_id, row.outfit_id, "outfit"); typed(row.owner_id, row.activity_id, "activity"); }
  for (const row of rows.wear_items) { typed(row.owner_id, row.wear_id, "wear"); typed(row.owner_id, row.owned_item_id, "owned_item"); if (!items.has(key(row.owner_id, row.owned_item_id)) || row.item_revision > (records.get(key(row.owner_id, row.owned_item_id))?.revision ?? 0)) invalid(); const k = key(row.owner_id, row.wear_id); wearCounts.set(k, (wearCounts.get(k) ?? 0) + 1); }
  for (const row of rows.wears) { const count = wearCounts.get(key(row.owner_id, row.id)) ?? 0; if (count < 1 || count > 50) invalid(); }
  for (const row of rows.care_records) { typed(row.owner_id, row.owned_item_id, "owned_item"); typed(row.owner_id, row.task_id, "task"); typed(row.owner_id, row.activity_id, "activity"); typed(row.owner_id, row.transaction_id, "transaction"); if (!items.has(key(row.owner_id, row.owned_item_id))) invalid(); }
}
