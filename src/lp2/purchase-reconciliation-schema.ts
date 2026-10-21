import { z } from "zod";
import { fail } from "./kernel";
export const purchaseReplacementRow = z.object({ owner_id: z.string().min(1), purchase_id: z.uuid(), old_line_id: z.uuid(), new_line_id: z.uuid().nullable() }).strict();
/**
 * A replacement maps one cancelled old line of a Purchase to at most one line of the same Purchase. The rule is checked
 * whenever the mapping, either line's registry record or either line's row changes, so no later write can resurrect a
 * replaced line or move it to another Purchase; restore validates the same facts (validatePurchaseReplacements).
 */
export const purchaseReconciliationSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.purchase_line_replacements(owner_id text NOT NULL,purchase_id uuid NOT NULL,old_line_id uuid NOT NULL,new_line_id uuid,
 PRIMARY KEY(owner_id,old_line_id),UNIQUE(owner_id,new_line_id),CHECK(old_line_id IS DISTINCT FROM new_line_id),
 FOREIGN KEY(owner_id,purchase_id) REFERENCES lp2.purchases(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,old_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,new_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS purchase_line_replacements_new_idx ON lp2.purchase_line_replacements(owner_id,new_line_id);
CREATE OR REPLACE FUNCTION lp2.check_purchase_replacement(scope text,line uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.purchase_line_replacements x JOIN lp2.purchase_lines o ON o.owner_id=x.owner_id AND o.id=x.old_line_id
 JOIN lp2.records r ON r.owner_id=o.owner_id AND r.id=o.id LEFT JOIN lp2.purchase_lines n ON n.owner_id=x.owner_id AND n.id=x.new_line_id
 WHERE x.owner_id=scope AND (x.old_line_id=line OR x.new_line_id=line)
 AND (o.purchase_id<>x.purchase_id OR r.status<>'cancelled' OR (x.new_line_id IS NOT NULL AND (n.id IS NULL OR n.purchase_id<>x.purchase_id)))) THEN
 RAISE EXCEPTION 'LP2 inventory invariant: purchase replacement ownership' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_purchase_replacements() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='purchase_line_replacements' THEN PERFORM lp2.check_purchase_replacement(NEW.owner_id,NEW.old_line_id);
 ELSE
  PERFORM lp2.check_purchase_replacement(NEW.owner_id,NEW.id);
  IF TG_OP='UPDATE' AND OLD.id IS DISTINCT FROM NEW.id THEN PERFORM lp2.check_purchase_replacement(OLD.owner_id,OLD.id); END IF;
 END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS purchase_replacement_rules ON lp2.purchase_line_replacements;
CREATE CONSTRAINT TRIGGER purchase_replacement_rules AFTER INSERT ON lp2.purchase_line_replacements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_purchase_replacements();
DROP TRIGGER IF EXISTS purchase_replacement_rules ON lp2.purchase_lines;
CREATE CONSTRAINT TRIGGER purchase_replacement_rules AFTER UPDATE ON lp2.purchase_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_purchase_replacements();
DROP TRIGGER IF EXISTS purchase_replacement_rules ON lp2.records;
CREATE CONSTRAINT TRIGGER purchase_replacement_rules AFTER UPDATE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NEW.record_type='purchase_line') EXECUTE FUNCTION lp2.check_purchase_replacements();
CREATE OR REPLACE FUNCTION lp2.purchase_replacement_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 RAISE EXCEPTION 'LP2 inventory invariant: purchase replacement history is immutable' USING ERRCODE='23514'; END $$;
DROP TRIGGER IF EXISTS purchase_replacement_history ON lp2.purchase_line_replacements;
CREATE TRIGGER purchase_replacement_history BEFORE UPDATE OR DELETE ON lp2.purchase_line_replacements FOR EACH ROW EXECUTE FUNCTION lp2.purchase_replacement_history();
`;
export function validatePurchaseReplacements(t: { purchase_line_replacements: z.infer<typeof purchaseReplacementRow>[]; purchase_lines: { id: string; purchase_id: string }[]; records: { id: string; status: string }[] }) {
  const lines = new Map(t.purchase_lines.map(l => [l.id, l])), records = new Map(t.records.map(r => [r.id, r]));
  const old = new Set<string>(), next = new Set<string>();
  for (const x of t.purchase_line_replacements) {
    if (old.has(x.old_line_id) || x.old_line_id === x.new_line_id || lines.get(x.old_line_id)?.purchase_id !== x.purchase_id || records.get(x.old_line_id)?.status !== "cancelled" || (x.new_line_id !== null && (next.has(x.new_line_id) || lines.get(x.new_line_id)?.purchase_id !== x.purchase_id))) fail("invalid_recovery_facts", "購入の明細差替えが一致しません。", 422);
    old.add(x.old_line_id); if (x.new_line_id) next.add(x.new_line_id);
  }
}
