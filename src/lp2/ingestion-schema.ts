import { z } from "zod";
import { ingestionCandidate } from "../contracts/lp2-ingestion";
import { fail, uuid } from "./kernel";
import { quantityToScaled } from "./quantities";

export const ingestionDetailTypes = { source_rules: "source_rule" } as const;
/**
 * #200: what one import of a file covered, kept on lp2.coverage: the timezone its days were read in, the one source chosen
 * for a summed type (steps) and how many samples it found. A period with no samples is still a covered period.
 */
export const coverageDetailsSql = "timezone text CHECK(length(timezone) BETWEEN 1 AND 64), source_label text CHECK(length(btrim(source_label)) BETWEEN 1 AND 200), sample_count integer CHECK(sample_count>=0)";
export const ingestionRecoveryTables = ["ingestion_connections", "ingestion_items", "ingestion_interpretations", "ingestion_effects", "source_rules", "source_rule_products", "ingestion_rule_applications", "ingestion_link_decisions", "ingestion_links"] as const;
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
export const ingestionSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.ingestion_connections(owner_id text NOT NULL,id uuid NOT NULL,method text NOT NULL CHECK(method IN ('manual','file','synthetic','ai')),PRIMARY KEY(owner_id,id),${fk("id", "source_connections")});
CREATE TABLE IF NOT EXISTS lp2.ingestion_items(owner_id text NOT NULL,id uuid NOT NULL,observed_on date,received_at timestamptz NOT NULL DEFAULT now(),interpretation_revision integer NOT NULL CHECK(interpretation_revision>0),reason text NOT NULL,PRIMARY KEY(owner_id,id),${fk("id", "source_items")});
CREATE TABLE IF NOT EXISTS lp2.ingestion_interpretations(owner_id text NOT NULL,source_item_id uuid NOT NULL,revision integer NOT NULL CHECK(revision>0),candidate jsonb,PRIMARY KEY(owner_id,source_item_id,revision),${fk("source_item_id", "source_items")});
CREATE TABLE IF NOT EXISTS lp2.ingestion_effects(owner_id text NOT NULL,source_item_id uuid NOT NULL,record_id uuid NOT NULL,applied_revision integer NOT NULL CHECK(applied_revision>0),PRIMARY KEY(owner_id,source_item_id,record_id),${fk("source_item_id", "source_items")},${fk("record_id", "records")});
CREATE TABLE IF NOT EXISTS lp2.source_rules(owner_id text NOT NULL,id uuid NOT NULL,connection_id uuid NOT NULL,max_amount double precision NOT NULL CHECK(max_amount BETWEEN 1 AND 9007199254740991 AND max_amount=floor(max_amount)),max_quantity numeric NOT NULL CHECK(max_quantity>0 AND max_quantity<=1000000000 AND max_quantity=round(max_quantity,6)),valid_from date NOT NULL,valid_to date NOT NULL,enabled boolean NOT NULL,CHECK(valid_from<=valid_to),PRIMARY KEY(owner_id,id),${fk("id", "records")},${fk("connection_id", "source_connections")});
CREATE TABLE IF NOT EXISTS lp2.source_rule_products(owner_id text NOT NULL,rule_id uuid NOT NULL,product_id uuid NOT NULL,PRIMARY KEY(owner_id,rule_id,product_id),${fk("rule_id", "source_rules")},${fk("product_id", "products")});
-- Durable evidence of the exact rule version and conditions that applied an item without confirmation.
CREATE TABLE IF NOT EXISTS lp2.ingestion_rule_applications(owner_id text NOT NULL,source_item_id uuid NOT NULL,rule_id uuid NOT NULL,rule_revision integer NOT NULL CHECK(rule_revision>0),connection_id uuid NOT NULL,
 max_amount double precision NOT NULL CHECK(max_amount BETWEEN 1 AND 9007199254740991 AND max_amount=floor(max_amount)),max_quantity numeric NOT NULL CHECK(max_quantity>0 AND max_quantity<=1000000000 AND max_quantity=round(max_quantity,6)),
 valid_from date NOT NULL,valid_to date NOT NULL,product_ids uuid[] NOT NULL CHECK(cardinality(product_ids) BETWEEN 1 AND 100),CHECK(valid_from<=valid_to),
 PRIMARY KEY(owner_id,source_item_id),${fk("source_item_id", "source_items")},${fk("rule_id", "source_rules")},${fk("connection_id", "source_connections")});
-- A changed source version reviewed against the facts an earlier version created: the exact record revisions it was compared with.
CREATE TABLE IF NOT EXISTS lp2.ingestion_link_decisions(owner_id text NOT NULL,source_item_id uuid NOT NULL,decision_revision integer NOT NULL CHECK(decision_revision>0),action text NOT NULL CHECK(action IN ('link','unlink')),
 PRIMARY KEY(owner_id,source_item_id,decision_revision),${fk("source_item_id", "source_items")});
CREATE TABLE IF NOT EXISTS lp2.ingestion_links(owner_id text NOT NULL,source_item_id uuid NOT NULL,decision_revision integer NOT NULL CHECK(decision_revision>0),record_id uuid NOT NULL,linked_revision integer NOT NULL CHECK(linked_revision>0),
 PRIMARY KEY(owner_id,source_item_id,decision_revision,record_id),${fk("source_item_id", "source_items")},${fk("record_id", "records")},
 FOREIGN KEY(owner_id,source_item_id,decision_revision) REFERENCES lp2.ingestion_link_decisions(owner_id,source_item_id,decision_revision) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS ingestion_source_identity ON lp2.source_items(owner_id,connection_id,external_id,source_revision,content_hash);
CREATE INDEX IF NOT EXISTS ingestion_effect_target ON lp2.ingestion_effects(owner_id,record_id);
CREATE INDEX IF NOT EXISTS source_rule_connection ON lp2.source_rules(owner_id,connection_id);
CREATE OR REPLACE FUNCTION lp2.check_ingestion_item(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.ingestion_items i JOIN lp2.source_items s USING(owner_id,id) LEFT JOIN lp2.ingestion_interpretations c ON c.owner_id=i.owner_id AND c.source_item_id=i.id AND c.revision=i.interpretation_revision WHERE i.owner_id=scope AND i.id=target AND (c.source_item_id IS NULL OR (s.state='applied' AND NOT EXISTS(SELECT 1 FROM lp2.ingestion_effects e WHERE e.owner_id=i.owner_id AND e.source_item_id=i.id)))) THEN RAISE EXCEPTION 'LP2 ingestion invariant: interpretation or application' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.ingestion_items i WHERE i.owner_id=scope AND i.id=target AND
  ((SELECT count(*) FROM lp2.ingestion_interpretations v WHERE v.owner_id=i.owner_id AND v.source_item_id=i.id)<>i.interpretation_revision
   OR EXISTS(SELECT 1 FROM lp2.ingestion_interpretations v WHERE v.owner_id=i.owner_id AND v.source_item_id=i.id AND v.revision>i.interpretation_revision)))
  OR EXISTS(SELECT 1 FROM lp2.ingestion_interpretations v WHERE v.owner_id=scope AND v.source_item_id=target AND NOT EXISTS(SELECT 1 FROM lp2.ingestion_items i WHERE i.owner_id=v.owner_id AND i.id=v.source_item_id)) THEN
  RAISE EXCEPTION 'LP2 ingestion invariant: continuous interpretation history' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.ingestion_effects e JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.record_id WHERE e.owner_id=scope AND e.source_item_id=target AND (r.source_item_id IS DISTINCT FROM e.source_item_id OR r.revision<e.applied_revision)) THEN RAISE EXCEPTION 'LP2 ingestion invariant: effect provenance' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.source_items s WHERE s.owner_id=scope AND s.id=target AND ((s.state='reconciled')<>COALESCE((SELECT d.action='link' FROM lp2.ingestion_link_decisions d WHERE d.owner_id=s.owner_id AND d.source_item_id=s.id ORDER BY d.decision_revision DESC LIMIT 1),false)
  OR (s.state='reconciled' AND EXISTS(SELECT 1 FROM lp2.ingestion_effects e WHERE e.owner_id=s.owner_id AND e.source_item_id=s.id))))
  OR EXISTS(SELECT 1 FROM lp2.ingestion_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.record_id WHERE l.owner_id=scope AND l.source_item_id=target AND r.revision<l.linked_revision)
  OR EXISTS(SELECT 1 FROM lp2.ingestion_rule_applications a JOIN lp2.source_items s ON s.owner_id=a.owner_id AND s.id=a.source_item_id WHERE a.owner_id=scope AND a.source_item_id=target AND a.connection_id<>s.connection_id) THEN
  RAISE EXCEPTION 'LP2 ingestion invariant: reviewed link or rule evidence' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.ingestion_link_decisions d JOIN lp2.records r ON r.owner_id=d.owner_id AND r.id=d.source_item_id WHERE d.owner_id=scope AND d.source_item_id=target AND
  (d.decision_revision>r.revision OR (d.action='link' AND NOT EXISTS(SELECT 1 FROM lp2.ingestion_links l WHERE l.owner_id=d.owner_id AND l.source_item_id=d.source_item_id AND l.decision_revision=d.decision_revision))))
  OR EXISTS(SELECT 1 FROM lp2.ingestion_links l JOIN lp2.ingestion_link_decisions d USING(owner_id,source_item_id,decision_revision) WHERE l.owner_id=scope AND l.source_item_id=target AND d.action<>'link')
  OR EXISTS(SELECT 1 FROM (SELECT action,lag(action) OVER(ORDER BY decision_revision) AS previous FROM lp2.ingestion_link_decisions WHERE owner_id=scope AND source_item_id=target) d WHERE (d.action='unlink' AND d.previous IS DISTINCT FROM 'link') OR (d.action='link' AND d.previous='link')) THEN
  RAISE EXCEPTION 'LP2 ingestion invariant: link decision history' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.ingestion_rules_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE scope text; target uuid; linked uuid; previous_scope text; previous_target uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME IN ('ingestion_interpretations','ingestion_effects','ingestion_links','ingestion_link_decisions','ingestion_rule_applications') THEN target:=CASE WHEN TG_OP='DELETE' THEN OLD.source_item_id ELSE NEW.source_item_id END;
 ELSE target:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END; END IF;
 PERFORM lp2.check_ingestion_item(scope,target);
 IF TG_OP='UPDATE' THEN
  previous_scope:=OLD.owner_id;
  IF TG_TABLE_NAME IN ('ingestion_interpretations','ingestion_effects','ingestion_links','ingestion_link_decisions','ingestion_rule_applications') THEN previous_target:=OLD.source_item_id; ELSE previous_target:=OLD.id; END IF;
  IF previous_scope IS DISTINCT FROM scope OR previous_target IS DISTINCT FROM target THEN PERFORM lp2.check_ingestion_item(previous_scope,previous_target); END IF;
 END IF;
 IF TG_TABLE_NAME='records' THEN FOR linked IN SELECT source_item_id FROM lp2.ingestion_effects WHERE owner_id=scope AND record_id=target UNION SELECT source_item_id FROM lp2.ingestion_links WHERE owner_id=scope AND record_id=target LOOP PERFORM lp2.check_ingestion_item(scope,linked); END LOOP; END IF;
 RETURN NULL; END $$;
${["ingestion_items", "ingestion_interpretations", "ingestion_effects", "ingestion_links", "ingestion_link_decisions", "ingestion_rule_applications", "source_items", "records"].map(table => `DROP TRIGGER IF EXISTS ingestion_rules ON lp2.${table}; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();`).join("\n")}
CREATE OR REPLACE FUNCTION lp2.keep_ingestion_interpretations() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 -- Full erasure (ingestion.erase) may only empty an interpretation's candidate; every other change stays refused.
 -- Nested so that NEW.candidate is read only on the table that has it.
 IF TG_TABLE_NAME='ingestion_interpretations' AND TG_OP='UPDATE' THEN
  IF NEW.candidate IS NULL AND NEW.owner_id=OLD.owner_id AND NEW.source_item_id=OLD.source_item_id AND NEW.revision=OLD.revision THEN RETURN NEW; END IF;
 END IF;
 RAISE EXCEPTION 'LP2 ingestion invariant: interpretations are immutable' USING ERRCODE='23514'; END $$;
${["ingestion_interpretations", "ingestion_links", "ingestion_link_decisions", "ingestion_rule_applications"].map(table => `DROP TRIGGER IF EXISTS ${table}_immutable ON lp2.${table};
CREATE TRIGGER ${table}_immutable BEFORE UPDATE OR DELETE ON lp2.${table} FOR EACH ROW EXECUTE FUNCTION lp2.keep_ingestion_interpretations();`).join("\n")}
`;
const base = { owner_id: z.string().min(1), id: uuid };
const date = z.iso.date();
export const ingestionRecoveryRows = {
  ingestion_connections: z.strictObject({ ...base, method: z.enum(["manual", "file", "synthetic", "ai"]) }),
  ingestion_items: z.strictObject({ ...base, observed_on: date.nullable(), received_at: z.iso.datetime({ offset: true }), interpretation_revision: z.number().int().positive(), reason: z.string().max(2000) }),
  ingestion_interpretations: z.strictObject({ owner_id: base.owner_id, source_item_id: uuid, revision: z.number().int().positive(), candidate: ingestionCandidate.nullable() }),
  ingestion_effects: z.strictObject({ owner_id: base.owner_id, source_item_id: uuid, record_id: uuid, applied_revision: z.number().int().positive() }),
  source_rules: z.strictObject({ ...base, connection_id: uuid, max_amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), max_quantity: z.number().positive().refine(v => quantityToScaled(v) !== null), valid_from: date, valid_to: date, enabled: z.boolean() }).refine(row => row.valid_from <= row.valid_to),
  source_rule_products: z.strictObject({ owner_id: base.owner_id, rule_id: uuid, product_id: uuid }),
  ingestion_rule_applications: z.strictObject({ owner_id: base.owner_id, source_item_id: uuid, rule_id: uuid, rule_revision: z.number().int().positive(), connection_id: uuid, max_amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), max_quantity: z.number().positive().refine(v => quantityToScaled(v) !== null), valid_from: date, valid_to: date, product_ids: z.array(uuid).min(1).max(100) }).refine(row => row.valid_from <= row.valid_to),
  ingestion_link_decisions: z.strictObject({ owner_id: base.owner_id, source_item_id: uuid, decision_revision: z.number().int().positive().max(2147483647), action: z.enum(["link", "unlink"]) }),
  ingestion_links: z.strictObject({ owner_id: base.owner_id, source_item_id: uuid, decision_revision: z.number().int().positive().max(2147483647), record_id: uuid, linked_revision: z.number().int().positive() }),
};
export function validateIngestionRecovery(tables: Record<string, unknown[]>) {
  const invalid = (): never => fail("invalid_recovery_facts", "取得元・候補・反映先の関係を確認してください。", 422);
  type Row = Record<string, unknown>;
  const rows = (table: string) => (tables[table] ?? []) as Row[];
  const key = (row: Row, id: unknown = row.id) => `${row.owner_id}:${id}`;
  const map = (table: string) => new Map(rows(table).map(row => [key(row), row]));
  const records = map("records"), sources = map("source_items"), connections = map("source_connections"), rules = map("source_rules"), products = map("products");
  for (const row of rows("ingestion_connections")) if (!connections.has(key(row))) invalid();
  for (const row of rows("source_rules")) if (!connections.has(key(row, row.connection_id)) || records.get(key(row))?.record_type !== "source_rule" || !rows("source_rule_products").some(p => key(p,p.rule_id) === key(row))) invalid();
  for (const row of rows("source_rule_products")) if (!rules.has(key(row,row.rule_id)) || !products.has(key(row,row.product_id))) invalid();
  for (const row of rows("ingestion_items")) {
    const source = sources.get(key(row)); if (!source) return invalid();
    const versions = rows("ingestion_interpretations").filter(v => key(v,v.source_item_id) === key(row));
    if (versions.length !== row.interpretation_revision || !versions.some(v => v.revision === row.interpretation_revision) || versions.some(v => Number(v.revision) > Number(row.interpretation_revision))) invalid();
    if (source.state === "applied" && !rows("ingestion_effects").some(e => key(e,e.source_item_id) === key(row))) invalid();
  }
  for (const row of rows("ingestion_interpretations")) if (!sources.has(key(row,row.source_item_id)) || !map("ingestion_items").has(key(row,row.source_item_id))) invalid();
  for (const row of rows("ingestion_effects")) { const record = records.get(key(row,row.record_id)); if (!sources.has(key(row,row.source_item_id)) || !record || record.source_item_id !== row.source_item_id || Number(record.revision) < Number(row.applied_revision)) invalid(); }
  const decisions = (source: Row) => rows("ingestion_link_decisions").filter(d => key(d,d.source_item_id) === key(source)).sort((a,b) => Number(a.decision_revision)-Number(b.decision_revision));
  for (const source of rows("source_items")) {
    const history=decisions(source), linked=history.at(-1)?.action === "link";
    if ((source.state === "reconciled") !== linked || (linked && rows("ingestion_effects").some(e => key(e,e.source_item_id) === key(source)))) invalid();
    history.forEach((d,index) => {
      if (Number(d.decision_revision)>Number(records.get(key(source))?.revision ?? 0) || (d.action === "link" && history[index-1]?.action === "link") || (d.action === "unlink" && history[index-1]?.action !== "link") || (d.action === "link" && !rows("ingestion_links").some(l => key(l,l.source_item_id) === key(source) && l.decision_revision === d.decision_revision))) invalid();
    });
  }
  for (const row of rows("ingestion_link_decisions")) if (!sources.has(key(row,row.source_item_id))) invalid();
  for (const row of rows("ingestion_links")) { const record=records.get(key(row,row.record_id)), decision=rows("ingestion_link_decisions").find(d => key(d,d.source_item_id) === key(row,row.source_item_id) && d.decision_revision === row.decision_revision); if (!record || Number(record.revision)<Number(row.linked_revision) || decision?.action !== "link") invalid(); }
  for (const row of rows("ingestion_rule_applications")) { const source = sources.get(key(row,row.source_item_id)); if (!source || source.connection_id !== row.connection_id || !rules.has(key(row,row.rule_id)) || Number(records.get(key(row,row.rule_id))?.revision ?? 0) < Number(row.rule_revision)) invalid(); }
}

