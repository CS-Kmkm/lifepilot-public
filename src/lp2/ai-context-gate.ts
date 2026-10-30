import { foodPlanningMaterial } from "./ai-context-material";
import { canonical, fail } from "./kernel";
import { readSettings } from "./settings";
import type { AiContextState, AiFailureReason, AiStopReason, FoodPlanningMaterial } from "../contracts/lp2-ai-context";
import type { RecordRef, SqlConnection } from "./types";

export type ContextRow = {
  id: string; revision: number; permission_id: string; permission_revision: number; purpose: string; destination: string; shopping_from: string; shopping_to: string;
  nutrition_from: string | null; nutrition_to: string | null; rule_version: string; model_version: string | null; created_at: Date; expires_at: Date; state: AiContextState; sent_at: Date | null;
  requested_at: Date | null; attempts: number; claim_token: string | null; claimed_at: Date | null; lease_expires_at: Date | null; answered_at: Date | null; finished_at: Date | null;
  stop_reason: AiStopReason | null; failure_reason: AiFailureReason | null;
  permission_status: string; permission_expires_at: Date; connection_id: string; timezone: string;
};
export const contextSql = `SELECT x.id,r.revision,x.permission_id,x.permission_revision,x.purpose,x.destination,x.shopping_from::text,x.shopping_to::text,x.nutrition_from::text,x.nutrition_to::text,x.rule_version,x.model_version,
  x.created_at,x.expires_at,x.state,x.sent_at,x.requested_at,x.attempts,x.claim_token,x.claimed_at,x.lease_expires_at,x.answered_at,x.finished_at,x.stop_reason,x.failure_reason,
  pr.status AS permission_status,p.expires_at AS permission_expires_at,p.connection_id,p.timezone
  FROM lp2.ai_contexts x JOIN lp2.records r ON r.owner_id=x.owner_id AND r.id=x.id JOIN lp2.ai_permissions p ON p.owner_id=x.owner_id AND p.id=x.permission_id JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id`;
const refKey = (r: RecordRef) => `${r.type}/${r.id}/${r.revision}`;

/**
 * The same Queries read again, and whether they give exactly the RecordRefs the manifest recorded. Plans this Context's own
 * applied proposals created are not a change of its evidence. Not a gate by itself: checkContext is the one gate.
 */
export async function rereadContext(tx: SqlConnection, owner: string, context: ContextRow): Promise<{ material: FoodPlanningMaterial; unchanged: boolean }> {
  const own = new Set((await tx.query<{ record_id: string }>("SELECT e.record_id FROM lp2.ingestion_effects e JOIN lp2.ai_context_proposals a ON a.owner_id=e.owner_id AND a.source_item_id=e.source_item_id JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.record_id WHERE e.owner_id=$1 AND a.context_id=$2 AND r.record_type='food_entry'", [owner, context.id])).rows.map(r => r.record_id));
  const material = await foodPlanningMaterial(tx, owner, { from: context.shopping_from, to: context.shopping_to }, context.nutrition_from ? { from: context.nutrition_from, to: context.nutrition_to! } : null, own);
  const recorded = (await tx.query<{ record_type: string; record_id: string; revision: number }>("SELECT record_type,record_id,revision FROM lp2.ai_context_refs WHERE owner_id=$1 AND context_id=$2", [owner, context.id])).rows
    .map(r => refKey({ type: r.record_type, id: r.record_id, revision: Number(r.revision) })).sort();
  return { material, unchanged: canonical(material.refs.map(refKey).sort()) === canonical(recorded) };
}
/**
 * The checks right before a send, a claim, an answer is stored, or an apply (#103 steps 2 and 5, #182 gates 1-3): the
 * permission is still granted, the Context has not expired, an external destination is still allowed by the domain setting,
 * and the same Queries read again give exactly the RecordRefs the manifest recorded. Any change means the answer is stale.
 */
export async function checkContext(tx: SqlConnection, owner: string, context: ContextRow, now: Date): Promise<FoodPlanningMaterial> {
  if (context.state === "revoked" || context.permission_status !== "active") fail("source_stopped", "この用途のAIの許可は取り消されています。送信も候補の反映もしません。");
  if (now.getTime() >= new Date(context.expires_at).getTime()) fail("ai_context_expired", "相談の期限が切れています。最新の記録から相談を作り直してください。");
  // food_planning reads the food domain, which the settings show under health.
  if (context.destination !== "synthetic" && !(await readSettings(tx, owner)).config.external_ai_health) fail("source_stopped", "健康（食事を含む）の外部AIへの送信が許可されていません。");
  const { material, unchanged } = await rereadContext(tx, owner, context);
  if (!unchanged) fail("revision_conflict", "相談の根拠にした記録が更新されています。最新の記録から相談を作り直してください。");
  return material;
}
/** An AI proposal is applied only while its Context passes the same checks; an item without a Context is never applied. */
export async function checkAiProposal(tx: SqlConnection, owner: string, sourceItemId: string, now: Date): Promise<void> {
  const context = (await tx.query<ContextRow>(`${contextSql} JOIN lp2.ai_context_proposals a ON a.owner_id=x.owner_id AND a.context_id=x.id WHERE x.owner_id=$1 AND a.source_item_id=$2`, [owner, sourceItemId])).rows[0];
  if (!context) fail("source_conflict", "AIの相談の記録がない候補は反映できません。");
  await checkContext(tx, owner, context!, now);
}
