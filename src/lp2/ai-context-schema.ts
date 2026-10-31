import { z } from "zod";
import { aiContextStates, aiDestinations, aiFailureReasons, aiPurposes, aiStopReasons, claimLeaseMinutes, contextLifetimeMinutes, maximumAnswerLines, maximumAttempts, maximumPermissionDays } from "../contracts/lp2-ai-context";
import { fail } from "./kernel";
import { zoneNamePattern } from "./time";

/** #103: purpose-limited AI permissions and Context manifests. Appended after the ingestion tables exist. */
export const aiContextDetailTypes = { ai_permissions: "ai_permission", ai_contexts: "ai_context" } as const;
export const aiContextRecoveryTables = ["ai_permissions", "ai_contexts", "ai_context_refs", "ai_context_gaps", "ai_context_proposals"] as const;
export const aiGapKinds = ["shortage_unknown", "nutrient_unknown", "coverage_unknown"] as const;
const values = (list: readonly string[]) => list.map(v => `'${v}'`).join(",");
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const raiser = (s: string) => `RAISE EXCEPTION 'LP2 ai context invariant: ${s}' USING ERRCODE='23514';`;

/**
 * #182 (physical version 32): the queue columns of a Context and their rules. Named, so the 31 -> 32 migration adds exactly
 * what a fresh table has. A claim's columns exist only while claimed or answered (a revoke keeps them, a restore clears them).
 */
const queueColumns = [
  "requested_at timestamptz", `attempts integer NOT NULL DEFAULT 0`, "claim_token uuid", "claimed_at timestamptz", "lease_expires_at timestamptz",
  "answered_at timestamptz", "finished_at timestamptz", "stop_reason text", "failure_reason text",
];
const queueChecks: [string, string][] = [
  ["ai_contexts_queue_instants", "(requested_at IS NULL OR isfinite(requested_at)) AND (claimed_at IS NULL OR isfinite(claimed_at)) AND (lease_expires_at IS NULL OR isfinite(lease_expires_at)) AND (answered_at IS NULL OR isfinite(answered_at)) AND (finished_at IS NULL OR isfinite(finished_at))"],
  ["ai_contexts_attempts", `attempts BETWEEN 0 AND ${maximumAttempts}`],
  ["ai_contexts_reasons", `(stop_reason IS NULL OR stop_reason IN (${values(aiStopReasons)})) AND (failure_reason IS NULL OR failure_reason IN (${values(aiFailureReasons)}))`],
  // The synthetic destination answers inside the send; only an external one is queued.
  ["ai_contexts_destination_path", "(sent_at IS NULL OR destination='synthetic') AND (requested_at IS NULL OR destination<>'synthetic')"],
  ["ai_contexts_claim", `(claim_token IS NULL)=(claimed_at IS NULL) AND (claim_token IS NULL)=(lease_expires_at IS NULL) AND (claimed_at IS NULL OR (requested_at IS NOT NULL AND claimed_at>=requested_at
 AND lease_expires_at>claimed_at AND lease_expires_at<=expires_at AND lease_expires_at<=claimed_at+interval '${claimLeaseMinutes} minutes'))`],
  ["ai_contexts_queue_order", `(requested_at IS NULL OR (requested_at>=created_at AND requested_at<expires_at)) AND (answered_at IS NULL OR (answered_at>=claimed_at AND answered_at<lease_expires_at))
 AND (finished_at IS NULL OR (requested_at IS NOT NULL AND finished_at>=requested_at))`],
  ["ai_contexts_state_shape", `CASE state
 WHEN 'built' THEN requested_at IS NULL AND sent_at IS NULL AND attempts=0 AND claim_token IS NULL AND answered_at IS NULL AND finished_at IS NULL AND stop_reason IS NULL AND failure_reason IS NULL AND model_version IS NULL
 WHEN 'sent' THEN sent_at IS NOT NULL AND requested_at IS NULL AND attempts=0 AND claim_token IS NULL AND answered_at IS NULL AND finished_at IS NULL AND stop_reason IS NULL AND failure_reason IS NULL
 WHEN 'queued' THEN requested_at IS NOT NULL AND attempts<${maximumAttempts} AND claim_token IS NULL AND answered_at IS NULL AND finished_at IS NULL AND stop_reason IS NULL AND failure_reason IS NULL AND model_version IS NULL
 WHEN 'claimed' THEN attempts>=1 AND claim_token IS NOT NULL AND answered_at IS NULL AND finished_at IS NULL AND stop_reason IS NULL AND failure_reason IS NULL AND model_version IS NULL
 WHEN 'answered' THEN attempts>=1 AND claim_token IS NOT NULL AND answered_at IS NOT NULL AND model_version IS NOT NULL AND finished_at IS NULL AND stop_reason IS NULL AND failure_reason IS NULL
 WHEN 'failed' THEN attempts>=1 AND claim_token IS NULL AND answered_at IS NULL AND finished_at IS NOT NULL AND failure_reason IS NOT NULL AND stop_reason IS NULL
 WHEN 'stopped' THEN requested_at IS NOT NULL AND claim_token IS NULL AND answered_at IS NULL AND finished_at IS NOT NULL AND stop_reason IS NOT NULL AND failure_reason IS NULL
 WHEN 'expired' THEN requested_at IS NOT NULL AND claim_token IS NULL AND answered_at IS NULL AND finished_at IS NOT NULL AND stop_reason IS NULL AND failure_reason IS NULL
 ELSE true END`],
];
const destinationCheck = `CHECK(destination IN (${values(aiDestinations)}))`;
const stateCheck = `CHECK(state IN (${values(aiContextStates)}))`;
const queueIndexesSql = `CREATE INDEX IF NOT EXISTS ai_contexts_requested_idx ON lp2.ai_contexts(owner_id,requested_at) WHERE requested_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ai_contexts_claim_idx ON lp2.ai_contexts(owner_id,claim_token) WHERE claim_token IS NOT NULL;`;
/**
 * Outside the restore bundle and the history guard (ai-async-consultation-design-20261029.md): the answer text until it is
 * acknowledged or its Context expires, the worker's liveness, the hash of the worker token, and one settled outcome per claim.
 */
const workerTablesSql = `CREATE TABLE IF NOT EXISTS lp2.ai_context_answers(owner_id text NOT NULL,context_id uuid NOT NULL,lines jsonb NOT NULL,stored_at timestamptz NOT NULL,
 PRIMARY KEY(owner_id,context_id),${fk("context_id", "ai_contexts")},CONSTRAINT ai_context_answers_lines CHECK(jsonb_typeof(lines)='array' AND jsonb_array_length(lines)<=${maximumAnswerLines}),CONSTRAINT ai_context_answers_stored CHECK(isfinite(stored_at)));
CREATE TABLE IF NOT EXISTS lp2.ai_worker_status(owner_id text PRIMARY KEY REFERENCES lp2.owner_scopes(owner_id) ON DELETE RESTRICT,last_seen_at timestamptz NOT NULL,CONSTRAINT ai_worker_status_seen CHECK(isfinite(last_seen_at)));
CREATE TABLE IF NOT EXISTS lp2.ai_worker_credentials(owner_id text PRIMARY KEY REFERENCES lp2.owner_scopes(owner_id) ON DELETE RESTRICT,token_hash text NOT NULL,issued_at timestamptz NOT NULL,revoked_at timestamptz,
 CONSTRAINT ai_worker_credentials_hash CHECK(token_hash ~ '^[0-9a-f]{64}$'),CONSTRAINT ai_worker_credentials_times CHECK(isfinite(issued_at) AND (revoked_at IS NULL OR (isfinite(revoked_at) AND revoked_at>=issued_at))));
CREATE TABLE IF NOT EXISTS lp2.ai_worker_reports(owner_id text NOT NULL,claim_token uuid NOT NULL,context_id uuid NOT NULL,kind text NOT NULL,outcome jsonb NOT NULL,reported_at timestamptz NOT NULL,
 PRIMARY KEY(owner_id,claim_token),${fk("context_id", "ai_contexts")},CONSTRAINT ai_worker_reports_kind CHECK(kind IN ('answer','fail')),CONSTRAINT ai_worker_reports_outcome CHECK(jsonb_typeof(outcome)='object'),CONSTRAINT ai_worker_reports_instant CHECK(isfinite(reported_at)));
CREATE INDEX IF NOT EXISTS ai_worker_reports_context_idx ON lp2.ai_worker_reports(owner_id,context_id);
-- Deletes every answer whose Context has expired. Production runs it every minute through pg_cron (docs/deployment.md).
CREATE OR REPLACE FUNCTION lp2.purge_expired_ai_answers(cutoff timestamptz DEFAULT now()) RETURNS integer LANGUAGE sql AS $$
 WITH gone AS (DELETE FROM lp2.ai_context_answers a USING lp2.ai_contexts x WHERE x.owner_id=a.owner_id AND x.id=a.context_id AND x.expires_at<=cutoff RETURNING 1) SELECT count(*)::integer FROM gone $$;`;
const checkFunctionSql = `CREATE OR REPLACE FUNCTION lp2.check_ai_context(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.ai_permissions p LEFT JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id LEFT JOIN lp2.ingestion_connections c ON c.owner_id=p.owner_id AND c.id=p.connection_id
  WHERE p.owner_id=scope AND (p.id=key OR p.connection_id=key) AND (r.record_type IS DISTINCT FROM 'ai_permission' OR r.status NOT IN ('active','cancelled') OR c.method IS DISTINCT FROM 'ai')) THEN ${raiser("permission")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.ai_contexts x JOIN lp2.ai_permissions p ON p.owner_id=x.owner_id AND p.id=x.permission_id LEFT JOIN lp2.records r ON r.owner_id=x.owner_id AND r.id=x.id
  WHERE x.owner_id=scope AND (x.id=key OR x.permission_id=key) AND (r.record_type IS DISTINCT FROM 'ai_context' OR x.purpose<>p.purpose OR x.destination<>p.destination OR x.expires_at>p.expires_at
  OR x.shopping_from<p.period_from OR x.shopping_to>p.period_to OR x.nutrition_from<p.period_from OR x.nutrition_to>p.period_to)) THEN ${raiser("context")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.ai_context_proposals a JOIN lp2.ai_contexts x ON x.owner_id=a.owner_id AND x.id=a.context_id JOIN lp2.ai_permissions p ON p.owner_id=x.owner_id AND p.id=x.permission_id
  JOIN lp2.source_items s ON s.owner_id=a.owner_id AND s.id=a.source_item_id WHERE a.owner_id=scope AND (a.context_id=key OR a.source_item_id=key) AND (s.connection_id<>p.connection_id OR x.state IN ('built','queued','claimed'))) THEN ${raiser("proposal")} END IF;
 IF EXISTS(SELECT 1 FROM lp2.ai_context_answers a JOIN lp2.ai_contexts x ON x.owner_id=a.owner_id AND x.id=a.context_id WHERE a.owner_id=scope AND a.context_id=key AND x.state<>'answered') THEN ${raiser("answer")} END IF;
END $$;`;
const rulesTrigger = (t: string) => `DROP TRIGGER IF EXISTS ai_context_rules ON lp2.${t}; CREATE CONSTRAINT TRIGGER ai_context_rules AFTER INSERT OR UPDATE ON lp2.${t} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW${t === "records" ? " WHEN (NEW.record_type IN ('ai_permission','ai_context'))" : ""} EXECUTE FUNCTION lp2.check_ai_context_trigger();`;
// Columns a state change may write; everything else a manifest recorded stays as it was.
const queueState = ["state", "sent_at", "model_version", ...queueColumns.map(c => c.split(" ")[0])].map(c => `-'${c}'`).join("");
const transitions = ["built>sent", "built>queued", "queued>claimed", "queued>expired", "queued>stopped", "claimed>answered", "claimed>queued", "claimed>failed", "claimed>expired", "claimed>stopped"];
const historyGuardSql = `-- A permission and what a manifest read never change; a Context only moves its state forward, and a revoke changes nothing else.
CREATE OR REPLACE FUNCTION lp2.ai_context_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE step text; BEGIN
 IF TG_TABLE_NAME='ai_contexts' AND TG_OP='UPDATE' AND OLD.state<>'revoked' THEN
  step:=OLD.state||'>'||NEW.state;
  IF NEW.state='revoked' AND (to_jsonb(NEW)-'state')=(to_jsonb(OLD)-'state') THEN RETURN NEW; END IF;
  IF step IN (${values(transitions)}) AND (to_jsonb(NEW)${queueState})=(to_jsonb(OLD)${queueState})
   AND (OLD.requested_at IS NULL OR NEW.requested_at=OLD.requested_at) AND (NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at OR step='built>sent')
   AND (NEW.model_version IS NOT DISTINCT FROM OLD.model_version OR step='claimed>answered')
   AND (step='queued>claimed' OR NEW.claim_token IS NULL OR (NEW.claim_token=OLD.claim_token AND NEW.claimed_at=OLD.claimed_at AND NEW.lease_expires_at=OLD.lease_expires_at)) AND NEW.attempts=OLD.attempts+(CASE WHEN step='queued>claimed' THEN 1 ELSE 0 END) THEN RETURN NEW; END IF;
 END IF;
 ${raiser("permissions and manifests are immutable")}
END $$;`;

export const aiContextSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.ai_permissions(owner_id text NOT NULL,id uuid NOT NULL,purpose text NOT NULL CHECK(purpose IN (${values(aiPurposes)})),destination text NOT NULL ${destinationCheck},
 period_from date NOT NULL,period_to date NOT NULL,timezone text NOT NULL CHECK(timezone ~ '${zoneNamePattern}'),granted_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,connection_id uuid NOT NULL,
 PRIMARY KEY(owner_id,id),UNIQUE(owner_id,connection_id),${fk("id", "records")},${fk("connection_id", "source_connections")},
 CHECK(period_from<=period_to AND period_to-period_from<${maximumPermissionDays}),CHECK(isfinite(granted_at) AND isfinite(expires_at) AND expires_at>granted_at));
CREATE TABLE IF NOT EXISTS lp2.ai_contexts(owner_id text NOT NULL,id uuid NOT NULL,permission_id uuid NOT NULL,permission_revision integer NOT NULL CHECK(permission_revision>0),
 purpose text NOT NULL CHECK(purpose IN (${values(aiPurposes)})),destination text NOT NULL ${destinationCheck},
 shopping_from date NOT NULL,shopping_to date NOT NULL,nutrition_from date,nutrition_to date,rule_version text NOT NULL CHECK(length(rule_version) BETWEEN 1 AND 100),model_version text CHECK(length(model_version) BETWEEN 1 AND 200),
 created_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,state text NOT NULL ${stateCheck},sent_at timestamptz,${queueColumns.join(",")},
 PRIMARY KEY(owner_id,id),${fk("id", "records")},${fk("permission_id", "ai_permissions")},
 CHECK(shopping_from<=shopping_to),CHECK((nutrition_from IS NULL)=(nutrition_to IS NULL) AND (nutrition_from IS NULL OR nutrition_from<=nutrition_to)),
 CHECK(isfinite(created_at) AND isfinite(expires_at) AND (sent_at IS NULL OR isfinite(sent_at))),CHECK(expires_at>created_at AND expires_at<=created_at+interval '${contextLifetimeMinutes} minutes'),
 ${queueChecks.map(([name, check]) => `CONSTRAINT ${name} CHECK(${check})`).join(",\n ")});
CREATE INDEX IF NOT EXISTS ai_contexts_permission_idx ON lp2.ai_contexts(owner_id,permission_id);
${queueIndexesSql}
CREATE TABLE IF NOT EXISTS lp2.ai_context_refs(owner_id text NOT NULL,context_id uuid NOT NULL,record_id uuid NOT NULL,record_type text NOT NULL CHECK(length(record_type) BETWEEN 1 AND 100),revision integer NOT NULL CHECK(revision>0),
 PRIMARY KEY(owner_id,context_id,record_id),${fk("context_id", "ai_contexts")},${fk("record_id", "records")});
CREATE TABLE IF NOT EXISTS lp2.ai_context_gaps(owner_id text NOT NULL,context_id uuid NOT NULL,ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 999),kind text NOT NULL CHECK(kind IN (${values(aiGapKinds)})),
 subject_id uuid,reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 100),count integer CHECK(count>=0),PRIMARY KEY(owner_id,context_id,ordinal),${fk("context_id", "ai_contexts")});
CREATE TABLE IF NOT EXISTS lp2.ai_context_proposals(owner_id text NOT NULL,source_item_id uuid NOT NULL,context_id uuid NOT NULL,ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 99),
 PRIMARY KEY(owner_id,source_item_id),UNIQUE(owner_id,context_id,ordinal),${fk("source_item_id", "source_items")},${fk("context_id", "ai_contexts")});
${workerTablesSql}
${checkFunctionSql}
CREATE OR REPLACE FUNCTION lp2.check_ai_context_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row jsonb; BEGIN
 row:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END);
 PERFORM lp2.check_ai_context(row->>'owner_id',COALESCE(row->>'context_id',row->>'id')::uuid);
 IF TG_TABLE_NAME='ai_context_proposals' THEN PERFORM lp2.check_ai_context(row->>'owner_id',(row->>'source_item_id')::uuid); END IF;
 IF TG_TABLE_NAME='ai_permissions' THEN PERFORM lp2.check_ai_context(row->>'owner_id',(row->>'connection_id')::uuid); END IF;
 RETURN NULL;
END $$;
${["ai_permissions", "ai_contexts", "ai_context_proposals", "ai_context_answers", "records"].map(rulesTrigger).join("\n")}
${historyGuardSql}
${["ai_permissions", "ai_contexts", "ai_context_refs", "ai_context_gaps", "ai_context_proposals"].map(t => `DROP TRIGGER IF EXISTS ai_context_history ON lp2.${t}; CREATE TRIGGER ai_context_history BEFORE UPDATE OR DELETE ON lp2.${t} FOR EACH ROW EXECUTE FUNCTION lp2.ai_context_history_guard();`).join("\n")}
`;
/**
 * 31 -> 32 (#182): the destination sign_in_with_chatgpt becomes codex_pc, Contexts gain the queue columns and states, and the
 * answer, worker status, credential and report tables are added. No stored permission or Context is rewritten to another
 * destination without the owner: a row of the old value stops the upgrade. The four constraints replaced had these names in 31.
 */
export const aiQueueMigrationSql = `
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.ai_permissions WHERE destination='sign_in_with_chatgpt') OR EXISTS(SELECT 1 FROM lp2.ai_contexts WHERE destination='sign_in_with_chatgpt') THEN
 RAISE EXCEPTION 'LP2 migration 32: AI permissions or Contexts of sign_in_with_chatgpt exist; decide their destination before upgrading'; END IF;
END $$;
ALTER TABLE lp2.ai_permissions DROP CONSTRAINT ai_permissions_destination_check, ADD CONSTRAINT ai_permissions_destination_check ${destinationCheck};
ALTER TABLE lp2.ai_contexts DROP CONSTRAINT ai_contexts_destination_check, DROP CONSTRAINT ai_contexts_state_check, DROP CONSTRAINT ai_contexts_check4, DROP CONSTRAINT ai_contexts_check5,
 ${queueColumns.map(c => `ADD COLUMN ${c}`).join(", ")};
ALTER TABLE lp2.ai_contexts ADD CONSTRAINT ai_contexts_destination_check ${destinationCheck}, ADD CONSTRAINT ai_contexts_state_check ${stateCheck},
 ${queueChecks.map(([name, check]) => `ADD CONSTRAINT ${name} CHECK(${check})`).join(",\n ")};
${queueIndexesSql}
${workerTablesSql}
${checkFunctionSql}
${rulesTrigger("ai_context_answers")}
${historyGuardSql}
`;
// Finite instants only: "infinity" is a PostgreSQL timestamp but no instant of a permission or a Context.
const owner_id = z.string().min(1), id = z.uuid(), date = z.iso.date(), timestamp = z.string().min(1).refine(v => Number.isFinite(Date.parse(v)));
export const aiContextRecoveryRows = {
  ai_permissions: z.strictObject({ owner_id, id, purpose: z.enum(aiPurposes), destination: z.enum(aiDestinations), period_from: date, period_to: date, timezone: z.string().min(1).max(64), granted_at: timestamp, expires_at: timestamp, connection_id: id }),
  ai_contexts: z.strictObject({ owner_id, id, permission_id: id, permission_revision: z.number().int().positive(), purpose: z.enum(aiPurposes), destination: z.enum(aiDestinations), shopping_from: date, shopping_to: date,
    nutrition_from: date.nullable(), nutrition_to: date.nullable(), rule_version: z.string().min(1).max(100), model_version: z.string().min(1).max(200).nullable(), created_at: timestamp, expires_at: timestamp,
    state: z.enum(aiContextStates), sent_at: timestamp.nullable(), requested_at: timestamp.nullable(), attempts: z.number().int().min(0).max(maximumAttempts), claim_token: id.nullable(), claimed_at: timestamp.nullable(),
    lease_expires_at: timestamp.nullable(), answered_at: timestamp.nullable(), finished_at: timestamp.nullable(), stop_reason: z.enum(aiStopReasons).nullable(), failure_reason: z.enum(aiFailureReasons).nullable() }),
  ai_context_refs: z.strictObject({ owner_id, context_id: id, record_id: id, record_type: z.string().min(1).max(100), revision: z.number().int().positive() }),
  ai_context_gaps: z.strictObject({ owner_id, context_id: id, ordinal: z.number().int().min(0).max(999), kind: z.enum(aiGapKinds), subject_id: id.nullable(), reason: z.string().min(1).max(100), count: z.number().int().min(0).nullable() }),
  ai_context_proposals: z.strictObject({ owner_id, source_item_id: id, context_id: id, ordinal: z.number().int().min(0).max(99) }),
};
type ContextRecoveryRow = z.infer<typeof aiContextRecoveryRows.ai_contexts>;
/** The same rules as the queue checks of the table, for the state a bundle carries before the restore revokes it. */
function validContextTimes(x: ContextRecoveryRow): boolean {
  const t = (v: string | null) => v === null ? null : Date.parse(v);
  const created = t(x.created_at)!, expires = t(x.expires_at)!, requested = t(x.requested_at), claimed = t(x.claimed_at), lease = t(x.lease_expires_at), answered = t(x.answered_at), finished = t(x.finished_at);
  const claim = x.claim_token !== null, none = (...v: unknown[]) => v.every(value => value === null);
  if (claim !== (claimed !== null) || claim !== (lease !== null)) return false;
  if (claimed !== null && (requested === null || claimed < requested || lease! <= claimed || lease! > expires || lease! > claimed + claimLeaseMinutes * 60_000)) return false;
  if (requested !== null && (requested < created || requested >= expires || x.destination === "synthetic")) return false;
  if (x.sent_at !== null && x.destination !== "synthetic") return false;
  // A restore clears the claim of a revoked Context and keeps answered_at: as in the table, the order applies only with a claim.
  if (answered !== null && claimed !== null && (answered < claimed || answered >= lease!)) return false;
  if (finished !== null && (requested === null || finished < requested)) return false;
  const quiet = none(x.stop_reason, x.failure_reason);
  switch (x.state) {
    case "built": return none(x.requested_at, x.sent_at, x.claim_token, x.answered_at, x.finished_at, x.model_version) && quiet && x.attempts === 0;
    case "sent": return x.sent_at !== null && none(x.requested_at, x.claim_token, x.answered_at, x.finished_at) && quiet && x.attempts === 0;
    case "queued": return requested !== null && x.attempts < maximumAttempts && none(x.claim_token, x.answered_at, x.finished_at, x.model_version) && quiet;
    case "claimed": return x.attempts >= 1 && claim && none(x.answered_at, x.finished_at, x.model_version) && quiet;
    case "answered": return x.attempts >= 1 && claim && answered !== null && x.model_version !== null && finished === null && quiet;
    case "failed": return x.attempts >= 1 && !claim && answered === null && finished !== null && x.failure_reason !== null && x.stop_reason === null;
    case "stopped": return requested !== null && !claim && answered === null && finished !== null && x.stop_reason !== null && x.failure_reason === null;
    case "expired": return requested !== null && !claim && answered === null && finished !== null && quiet;
    case "revoked": return true;
  }
}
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
    if (!validContextTimes(x)) invalid();
  }
  for (const r of t.ai_context_refs) if (!contexts.has(r.context_id) || records.get(r.record_id)?.record_type !== r.record_type || records.get(r.record_id)!.revision < r.revision) invalid();
  for (const g of t.ai_context_gaps) if (!contexts.has(g.context_id)) invalid();
  // Proposals exist only once an answer was received: never while built, queued or claimed (the same rule as lp2.check_ai_context).
  for (const a of t.ai_context_proposals) { const x = contexts.get(a.context_id); if (!x || ["built", "queued", "claimed"].includes(x.state) || items.get(a.source_item_id)?.connection_id !== permissions.get(x.permission_id)!.connection_id) invalid(); }
}
