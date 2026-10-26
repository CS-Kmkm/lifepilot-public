import { z } from "zod";
import { aiDestinations, aiPurposes, contextLifetimeMinutes, maximumPermissionDays } from "../contracts/lp2-ai-context";
import { fail } from "./kernel";
import { zoneNamePattern } from "./time";

/** #103: purpose-limited AI permissions and Context manifests. Appended after the ingestion tables exist. */
export const aiContextDetailTypes = { ai_permissions: "ai_permission", ai_contexts: "ai_context" } as const;
export const aiContextRecoveryTables = ["ai_permissions", "ai_contexts", "ai_context_refs", "ai_context_gaps", "ai_context_proposals"] as const;
export const aiGapKinds = ["shortage_unknown", "nutrient_unknown", "coverage_unknown"] as const;
const values = (list: readonly string[]) => list.map(v => `'${v}'`).join(",");
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const raiser = (s: string) => `RAISE EXCEPTION 'LP2 ai context invariant: ${s}' USING ERRCODE='23514';`;
export const aiContextSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.ai_permissions(owner_id text NOT NULL,id uuid NOT NULL,purpose text NOT NULL CHECK(purpose IN (${values(aiPurposes)})),destination text NOT NULL CHECK(destination IN (${values(aiDestinations)})),
 period_from date NOT NULL,period_to date NOT NULL,timezone text NOT NULL CHECK(timezone ~ '${zoneNamePattern}'),granted_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,connection_id uuid NOT NULL,
 PRIMARY KEY(owner_id,id),UNIQUE(owner_id,connection_id),${fk("id", "records")},${fk("connection_id", "source_connections")},
 CHECK(period_from<=period_to AND period_to-period_from<${maximumPermissionDays}),CHECK(isfinite(granted_at) AND isfinite(expires_at) AND expires_at>granted_at));
CREATE TABLE IF NOT EXISTS lp2.ai_contexts(owner_id text NOT NULL,id uuid NOT NULL,permission_id uuid NOT NULL,permission_revision integer NOT NULL CHECK(permission_revision>0),
 purpose text NOT NULL CHECK(purpose IN (${values(aiPurposes)})),destination text NOT NULL CHECK(destination IN (${values(aiDestinations)})),
 shopping_from date NOT NULL,shopping_to date NOT NULL,nutrition_from date,nutrition_to date,rule_version text NOT NULL CHECK(length(rule_version) BETWEEN 1 AND 100),model_version text CHECK(length(model_version) BETWEEN 1 AND 200),
 created_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,state text NOT NULL CHECK(state IN ('built','sent','revoked')),sent_at timestamptz,
 PRIMARY KEY(owner_id,id),${fk("id", "records")},${fk("permission_id", "ai_permissions")},
 CHECK(shopping_from<=shopping_to),CHECK((nutrition_from IS NULL)=(nutrition_to IS NULL) AND (nutrition_from IS NULL OR nutrition_from<=nutrition_to)),
 CHECK(isfinite(created_at) AND isfinite(expires_at) AND (sent_at IS NULL OR isfinite(sent_at))),CHECK(expires_at>created_at AND expires_at<=created_at+interval '${contextLifetimeMinutes} minutes'),CHECK(state<>'built' OR sent_at IS NULL),CHECK(state<>'sent' OR sent_at IS NOT NULL));
CREATE INDEX IF NOT EXISTS ai_contexts_permission_idx ON lp2.ai_contexts(owner_id,permission_id);
CREATE TABLE IF NOT EXISTS lp2.ai_context_refs(owner_id text NOT NULL,context_id uuid NOT NULL,record_id uuid NOT NULL,record_type text NOT NULL CHECK(length(record_type) BETWEEN 1 AND 100),revision integer NOT NULL CHECK(revision>0),
 PRIMARY KEY(owner_id,context_id,record_id),${fk("context_id", "ai_contexts")},${fk("record_id", "records")});
CREATE TABLE IF NOT EXISTS lp2.ai_context_gaps(owner_id text NOT NULL,context_id uuid NOT NULL,ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 999),kind text NOT NULL CHECK(kind IN (${values(aiGapKinds)})),
 subject_id uuid,reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 100),count integer CHECK(count>=0),PRIMARY KEY(owner_id,context_id,ordinal),${fk("context_id", "ai_contexts")});
CREATE TABLE IF NOT EXISTS lp2.ai_context_proposals(owner_id text NOT NULL,source_item_id uuid NOT NULL,context_id uuid NOT NULL,ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 99),
 PRIMARY KEY(owner_id,source_item_id),UNIQUE(owner_id,context_id,ordinal),${fk("source_item_id", "source_items")},${fk("context_id", "ai_contexts")});
CREATE OR REPLACE FUNCTION lp2.check_ai_context(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.ai_permissions p LEFT JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id LEFT JOIN lp2.ingestion_connections c ON c.owner_id=p.owner_id AND c.id=p.connection_id
  WHERE p.owner_id=scope AND (p.id=key OR p.connection_id=key) AND (r.record_type IS DISTINCT FROM 'ai_permission' OR r.status NOT IN ('active','cancelled') OR c.method IS DISTINCT FROM 'ai')) THEN ${raiser("permission")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.ai_contexts x JOIN lp2.ai_permissions p ON p.owner_id=x.owner_id AND p.id=x.permission_id LEFT JOIN lp2.records r ON r.owner_id=x.owner_id AND r.id=x.id
  WHERE x.owner_id=scope AND (x.id=key OR x.permission_id=key) AND (r.record_type IS DISTINCT FROM 'ai_context' OR x.purpose<>p.purpose OR x.destination<>p.destination OR x.expires_at>p.expires_at
  OR x.shopping_from<p.period_from OR x.shopping_to>p.period_to OR x.nutrition_from<p.period_from OR x.nutrition_to>p.period_to)) THEN ${raiser("context")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.ai_context_proposals a JOIN lp2.ai_contexts x ON x.owner_id=a.owner_id AND x.id=a.context_id JOIN lp2.ai_permissions p ON p.owner_id=x.owner_id AND p.id=x.permission_id
  JOIN lp2.source_items s ON s.owner_id=a.owner_id AND s.id=a.source_item_id WHERE a.owner_id=scope AND (a.context_id=key OR a.source_item_id=key) AND (s.connection_id<>p.connection_id OR x.state='built')) THEN ${raiser("proposal")} END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_ai_context_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row jsonb; BEGIN
 row:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END);
 PERFORM lp2.check_ai_context(row->>'owner_id',COALESCE(row->>'context_id',row->>'id')::uuid);
 IF TG_TABLE_NAME='ai_context_proposals' THEN PERFORM lp2.check_ai_context(row->>'owner_id',(row->>'source_item_id')::uuid); END IF;
 IF TG_TABLE_NAME='ai_permissions' THEN PERFORM lp2.check_ai_context(row->>'owner_id',(row->>'connection_id')::uuid); END IF;
 RETURN NULL;
END $$;
${["ai_permissions", "ai_contexts", "ai_context_proposals", "records"].map(t => `DROP TRIGGER IF EXISTS ai_context_rules ON lp2.${t}; CREATE CONSTRAINT TRIGGER ai_context_rules AFTER INSERT OR UPDATE ON lp2.${t} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW${t === "records" ? " WHEN (NEW.record_type IN ('ai_permission','ai_context'))" : ""} EXECUTE FUNCTION lp2.check_ai_context_trigger();`).join("\n")}
-- A permission and what a manifest read never change; a Context only moves its state forward.
CREATE OR REPLACE FUNCTION lp2.ai_context_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='ai_contexts' AND TG_OP='UPDATE' AND (to_jsonb(NEW)-'state'-'sent_at')=(to_jsonb(OLD)-'state'-'sent_at') AND OLD.state<>'revoked' AND (NEW.state='revoked' OR (OLD.state='built' AND NEW.state='sent')) THEN RETURN NEW; END IF;
 ${raiser("permissions and manifests are immutable")}
END $$;
${["ai_permissions", "ai_contexts", "ai_context_refs", "ai_context_gaps", "ai_context_proposals"].map(t => `DROP TRIGGER IF EXISTS ai_context_history ON lp2.${t}; CREATE TRIGGER ai_context_history BEFORE UPDATE OR DELETE ON lp2.${t} FOR EACH ROW EXECUTE FUNCTION lp2.ai_context_history_guard();`).join("\n")}
`;
// Finite instants only: "infinity" is a PostgreSQL timestamp but no instant of a permission or a Context.
const owner_id = z.string().min(1), id = z.uuid(), date = z.iso.date(), timestamp = z.string().min(1).refine(v => Number.isFinite(Date.parse(v)));
export const aiContextRecoveryRows = {
  ai_permissions: z.strictObject({ owner_id, id, purpose: z.enum(aiPurposes), destination: z.enum(aiDestinations), period_from: date, period_to: date, timezone: z.string().min(1).max(64), granted_at: timestamp, expires_at: timestamp, connection_id: id }),
  ai_contexts: z.strictObject({ owner_id, id, permission_id: id, permission_revision: z.number().int().positive(), purpose: z.enum(aiPurposes), destination: z.enum(aiDestinations), shopping_from: date, shopping_to: date,
    nutrition_from: date.nullable(), nutrition_to: date.nullable(), rule_version: z.string().min(1).max(100), model_version: z.string().min(1).max(200).nullable(), created_at: timestamp, expires_at: timestamp,
    state: z.enum(["built", "sent", "revoked"]), sent_at: timestamp.nullable() }),
  ai_context_refs: z.strictObject({ owner_id, context_id: id, record_id: id, record_type: z.string().min(1).max(100), revision: z.number().int().positive() }),
  ai_context_gaps: z.strictObject({ owner_id, context_id: id, ordinal: z.number().int().min(0).max(999), kind: z.enum(aiGapKinds), subject_id: id.nullable(), reason: z.string().min(1).max(100), count: z.number().int().min(0).nullable() }),
  ai_context_proposals: z.strictObject({ owner_id, source_item_id: id, context_id: id, ordinal: z.number().int().min(0).max(99) }),
};
type Tables = { [K in keyof typeof aiContextRecoveryRows]: z.infer<(typeof aiContextRecoveryRows)[K]>[] } & {
  records: { id: string; record_type: string; status: string; revision: number }[]; ingestion_connections: { id: string; method: string }[]; source_items: { id: string; connection_id: string }[];
};
/** Relations and states before a restore writes anything; the restore then stops every permission (see recovery). */
export function validateAiContextRecovery(t: Tables) {
  const invalid = () => fail("invalid_recovery_facts", "AIの許可・相談の記録が一致しません。", 422);
  const records = new Map(t.records.map(r => [r.id, r]));
  const methods = new Map(t.ingestion_connections.map(c => [c.id, c.method]));
  const permissions = new Map(t.ai_permissions.map(p => [p.id, p]));
  const contexts = new Map(t.ai_contexts.map(x => [x.id, x]));
  const items = new Map(t.source_items.map(s => [s.id, s]));
  for (const p of t.ai_permissions) if (records.get(p.id)?.record_type !== "ai_permission" || methods.get(p.connection_id) !== "ai" || p.period_from > p.period_to || Date.parse(p.expires_at) <= Date.parse(p.granted_at)) invalid();
  for (const x of t.ai_contexts) {
    const p = permissions.get(x.permission_id);
    if (records.get(x.id)?.record_type !== "ai_context" || !p || x.purpose !== p.purpose || x.destination !== p.destination || Date.parse(x.expires_at) > Date.parse(p.expires_at)) invalid();
    if (x.shopping_from < p!.period_from || x.shopping_to > p!.period_to || (x.nutrition_from !== null && (x.nutrition_from < p!.period_from || x.nutrition_to! > p!.period_to))) invalid();
    if ((x.state === "built") !== (x.sent_at === null) && x.state !== "revoked") invalid();
  }
  for (const r of t.ai_context_refs) if (!contexts.has(r.context_id) || records.get(r.record_id)?.record_type !== r.record_type || records.get(r.record_id)!.revision < r.revision) invalid();
  for (const g of t.ai_context_gaps) if (!contexts.has(g.context_id)) invalid();
  for (const a of t.ai_context_proposals) { const x = contexts.get(a.context_id); if (!x || x.state === "built" || items.get(a.source_item_id)?.connection_id !== permissions.get(x.permission_id)!.connection_id) invalid(); }
}
