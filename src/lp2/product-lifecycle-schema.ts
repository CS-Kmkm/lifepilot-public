import { z } from "zod";
import { fail } from "./kernel";
import { domains } from "./types";
const key={owner_id:z.string().min(1),product_id:z.uuid()};
const snapshot={name:z.string().min(1).max(500),unit:z.string().min(1).max(100),product_kind:z.enum(["material","prepared","durable"]),retired:z.boolean(),canonical_id:z.uuid().nullable(),domains:z.array(z.enum(domains)).max(7)};
export const productLifecycleRecoveryRows={
 product_lifecycle:z.object({...key,retired:z.boolean(),canonical_id:z.uuid().nullable()}).strict(),
 product_lifecycle_history:z.object({...key,revision:z.number().int().positive().max(2147483647),action:z.enum(["baseline","correct","retire","reactivate","classify","merge","merge_target"]),...snapshot}).strict(),
};
export const productLifecycleRecoveryTables=["product_lifecycle","product_lifecycle_history"] as const;
export const productLifecycleSchemaSql=`
CREATE TABLE IF NOT EXISTS lp2.product_lifecycle(owner_id text NOT NULL,product_id uuid NOT NULL,retired boolean NOT NULL DEFAULT false,canonical_id uuid,
 PRIMARY KEY(owner_id,product_id),CHECK(product_id IS DISTINCT FROM canonical_id),CHECK(canonical_id IS NULL OR retired),
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,canonical_id) REFERENCES lp2.products(owner_id,id) DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.product_lifecycle_history(owner_id text NOT NULL,product_id uuid NOT NULL,revision integer NOT NULL CHECK(revision>0),
 action text NOT NULL CHECK(action IN ('baseline','correct','retire','reactivate','classify','merge','merge_target')),
 name text NOT NULL CHECK(length(name)>0 AND length(name)<=500),unit text NOT NULL CHECK(length(unit)>0 AND length(unit)<=100),
 product_kind text NOT NULL CHECK(product_kind IN ('material','prepared','durable')),retired boolean NOT NULL,canonical_id uuid,domains text[] NOT NULL,
 CHECK(domains<@ARRAY['food','sleep','exercise','household','wardrobe','work','learning']::text[]),
 PRIMARY KEY(owner_id,product_id,revision),FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,canonical_id) REFERENCES lp2.products(owner_id,id) DEFERRABLE INITIALLY DEFERRED);
CREATE OR REPLACE FUNCTION lp2.product_lifecycle_check(scope text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.product_id WHERE l.owner_id=scope AND
 (r.status<>'active' OR NOT EXISTS(SELECT 1 FROM lp2.product_lifecycle_history h WHERE h.owner_id=l.owner_id AND h.product_id=l.product_id))) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: metadata requires active historical identity and snapshot' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle_history h JOIN lp2.records r ON r.owner_id=h.owner_id AND r.id=h.product_id WHERE h.owner_id=scope AND
 (h.revision>r.revision OR h.product_id=h.canonical_id OR (h.canonical_id IS NOT NULL AND NOT h.retired) OR h.domains IS DISTINCT FROM ARRAY(SELECT DISTINCT d FROM unnest(h.domains) d ORDER BY d))) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: historical snapshot shape' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id
 LEFT JOIN lp2.products t ON t.owner_id=l.owner_id AND t.id=l.canonical_id LEFT JOIN lp2.product_lifecycle tl ON tl.owner_id=l.owner_id AND tl.product_id=l.canonical_id
 LEFT JOIN lp2.records tr ON tr.owner_id=l.owner_id AND tr.id=l.canonical_id
 WHERE l.owner_id=scope AND l.canonical_id IS NOT NULL AND (t.id IS NULL OR tr.status<>'active' OR coalesce(tl.retired,false) OR tl.canonical_id IS NOT NULL OR t.unit<>p.unit OR t.product_kind<>p.product_kind)) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: canonical target' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle_history h JOIN lp2.products p ON p.owner_id=h.owner_id AND p.id=h.product_id
 JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id LEFT JOIN lp2.product_lifecycle l ON l.owner_id=p.owner_id AND l.product_id=p.id
 WHERE h.owner_id=scope AND h.revision=(SELECT max(x.revision) FROM lp2.product_lifecycle_history x WHERE x.owner_id=h.owner_id AND x.product_id=h.product_id)
 AND (h.revision<>r.revision OR h.name<>p.name OR h.unit<>p.unit OR h.product_kind<>p.product_kind OR h.retired<>coalesce(l.retired,false) OR h.canonical_id IS DISTINCT FROM l.canonical_id
 OR h.domains IS DISTINCT FROM ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=p.owner_id AND d.record_id=p.id AND d.confirmed ORDER BY d.domain))) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: latest snapshot' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.product_lifecycle_rules() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='records' THEN
  IF TG_OP='DELETE' THEN IF OLD.record_type<>'product' THEN RETURN NULL; END IF;
  ELSE IF NEW.record_type<>'product' AND (TG_OP='INSERT' OR OLD.record_type<>'product') THEN RETURN NULL; END IF; END IF;
 END IF;
 IF TG_TABLE_NAME='domain_assignments' THEN
  IF TG_OP='DELETE' THEN IF NOT EXISTS(SELECT 1 FROM lp2.products WHERE owner_id=OLD.owner_id AND id=OLD.record_id) THEN RETURN NULL; END IF;
  ELSE IF NOT EXISTS(SELECT 1 FROM lp2.products WHERE owner_id=NEW.owner_id AND id=NEW.record_id) THEN RETURN NULL; END IF; END IF;
 END IF;
 IF TG_OP<>'DELETE' THEN PERFORM lp2.product_lifecycle_check(NEW.owner_id); END IF;
 IF TG_OP<>'INSERT' THEN PERFORM lp2.product_lifecycle_check(OLD.owner_id); END IF; RETURN NULL; END $$;
${["product_lifecycle","product_lifecycle_history","products","records","domain_assignments"].map(t=>`DROP TRIGGER IF EXISTS product_lifecycle_rules ON lp2.${t}; CREATE CONSTRAINT TRIGGER product_lifecycle_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.${t} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_rules();`).join("\n")}
CREATE OR REPLACE FUNCTION lp2.product_lifecycle_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='product_lifecycle_history' OR TG_OP='DELETE' OR (OLD.canonical_id IS NOT NULL AND (NEW.canonical_id IS DISTINCT FROM OLD.canonical_id OR NOT NEW.retired)) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: immutable history' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS product_lifecycle_immutable ON lp2.product_lifecycle_history;
CREATE TRIGGER product_lifecycle_immutable BEFORE UPDATE OR DELETE ON lp2.product_lifecycle_history FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_immutable();
DROP TRIGGER IF EXISTS product_lifecycle_immutable ON lp2.product_lifecycle;
CREATE TRIGGER product_lifecycle_immutable BEFORE UPDATE OR DELETE ON lp2.product_lifecycle FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_immutable();
CREATE OR REPLACE FUNCTION lp2.product_new_purchase_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF coalesce(current_setting('lp2.inventory_restore_owner',true),'')=NEW.owner_id THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle l WHERE l.owner_id=NEW.owner_id AND l.product_id=NEW.product_id AND l.retired)
 AND NOT EXISTS(SELECT 1 FROM lp2.purchase_lines p WHERE p.owner_id=NEW.owner_id AND p.purchase_id=NEW.purchase_id AND p.product_id=NEW.product_id) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: select available canonical product' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS product_new_purchase_guard ON lp2.purchase_lines;
CREATE TRIGGER product_new_purchase_guard BEFORE INSERT ON lp2.purchase_lines FOR EACH ROW EXECUTE FUNCTION lp2.product_new_purchase_guard();
`;
export function validateProductLifecycleRecovery(t:Record<string,unknown[]>){
 const invalid=()=>fail("invalid_recovery_facts","品目の統合・使用終了・訂正履歴が一致しません。",422);
 const products=new Map((t.products as {id:string;name:string;unit:string;product_kind:string}[]).map(p=>[p.id,p]));
 const records=new Map((t.records as {id:string;revision:number;status:string}[]).map(p=>[p.id,p]));
 const lifecycle=new Map<string,z.infer<typeof productLifecycleRecoveryRows.product_lifecycle>>();
 for(const l of t.product_lifecycle as z.infer<typeof productLifecycleRecoveryRows.product_lifecycle>[]){if(lifecycle.has(l.product_id)||!products.has(l.product_id)||records.get(l.product_id)?.status!=="active"||l.product_id===l.canonical_id||l.canonical_id&&!l.retired)invalid();lifecycle.set(l.product_id,l);}
 for(const l of lifecycle.values())if(l.canonical_id){const p=products.get(l.product_id)!,c=products.get(l.canonical_id),cl=lifecycle.get(l.canonical_id);if(!c||records.get(c.id)?.status!=="active"||cl?.retired||cl?.canonical_id||p.unit!==c.unit||p.product_kind!==c.product_kind)invalid();}
 const history=new Map<string,z.infer<typeof productLifecycleRecoveryRows.product_lifecycle_history>[]>();
 for(const h of t.product_lifecycle_history as z.infer<typeof productLifecycleRecoveryRows.product_lifecycle_history>[]){if(!products.has(h.product_id)||h.product_id===h.canonical_id||h.canonical_id&&(!products.has(h.canonical_id)||!h.retired)||JSON.stringify(h.domains)!==JSON.stringify([...new Set(h.domains)].sort()))invalid();const a=history.get(h.product_id)??[];if(a.some(x=>x.revision===h.revision)||h.revision>records.get(h.product_id)!.revision)invalid();a.push(h);history.set(h.product_id,a);}
 for(const l of lifecycle.values())if(!history.has(l.product_id))invalid();
 for(const [id,a] of history){const h=a.sort((x,y)=>y.revision-x.revision)[0],p=products.get(id)!,l=lifecycle.get(id);const ds=(t.domain_assignments as {record_id:string;domain:string;confirmed:boolean}[]).filter(d=>d.record_id===id&&d.confirmed).map(d=>d.domain).sort();if(h.revision!==records.get(id)?.revision||h.name!==p.name||h.unit!==p.unit||h.product_kind!==p.product_kind||h.retired!==(l?.retired??false)||h.canonical_id!==(l?.canonical_id??null)||JSON.stringify(h.domains)!==JSON.stringify(ds))invalid();}
}
