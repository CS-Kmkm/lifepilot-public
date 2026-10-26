import { z } from "zod";
import { expectedRevisions, operationKey, recordRef } from "../lp2/kernel";
import type { RecordRef } from "../lp2/types";

/**
 * #103: the five uses of purpose-limited AI (ai-context-gates-design-20261020.md). A permission may name any of them; only
 * food_planning has a Context builder so far, the others are refused until their materials and evaluation are defined.
 */
export const aiPurposes = ["food_planning", "short_text_candidates", "learning_plan", "spending_review", "search_help"] as const;
export type AiPurpose = typeof aiPurposes[number];
/** synthetic answers inside LifePilot; sign_in_with_chatgpt is the chosen provider, refused until #2 starts external sending. */
export const aiDestinations = ["synthetic", "sign_in_with_chatgpt"] as const;
export type AiDestination = typeof aiDestinations[number];
/** The life domains a use may read; money is not a domain, and the others choose theirs when their builder is defined. */
export const purposeDomains: Record<AiPurpose, readonly string[]> = { food_planning: ["food"], short_text_candidates: [], learning_plan: ["learning"], spending_review: [], search_help: [] };
/** The person's decision of 2026-10-26: at most this many sends a day to an external destination. */
export const externalDailyLimit = 5;
/** The person's decision of 2026-10-26: a Context is valid for 30 minutes from its creation. */
export const contextLifetimeMinutes = 30;
export const maximumPermissionDays = 31;

const date = z.iso.date();
const period = z.strictObject({ from: date, to: date });
export const grantPermissionInput = z.strictObject({ operation_key: operationKey, expected_revisions: expectedRevisions, purpose: z.enum(aiPurposes), destination: z.enum(aiDestinations), period, timezone: z.string().min(1).max(64) });
export const revokePermissionInput = z.strictObject({ operation_key: operationKey, expected_revisions: expectedRevisions, permission_id: z.uuid() });
export const buildContextInput = z.strictObject({ operation_key: operationKey, permission: recordRef, shopping: period, nutrition: period.nullable().default(null) });
export const sendContextInput = z.strictObject({ operation_key: operationKey, context: recordRef });

export interface AiPermission {
  id: string; purpose: AiPurpose; destination: AiDestination; domains: readonly string[]; period: { from: string; to: string }; timezone: string;
  granted_at: string; expires_at: string; status: "active" | "cancelled"; expired: boolean; connection_id: string; ref: RecordRef;
}
export interface AiContextGap { kind: "shortage_unknown" | "nutrient_unknown" | "coverage_unknown"; subject_id: string | null; reason: string; count: number | null }
/** The manifest: what was read, from where and at which revision. The material itself is never stored. */
export interface AiContextManifest {
  id: string; purpose: AiPurpose; permission_ref: RecordRef; destination: AiDestination; shopping: { from: string; to: string }; nutrition: { from: string; to: string } | null;
  rule_version: string; model_version: string | null; created_at: string; expires_at: string; expired: boolean; state: "built" | "sent" | "revoked"; sent_at: string | null;
  refs: RecordRef[]; gaps: AiContextGap[]; proposals: { source_item_id: string; state: string }[]; ref: RecordRef;
}
export interface AiShoppingLine {
  product_id: string; name: string; unit: string; planned_known: string; planned_unknown_count: number;
  current: { status: string; quantity: string | null; level: string | null }; shortage: string | null; plans: { id: string; title: string; occurred_on: string | null }[];
  /** This line's own evidence: its Product and inventory state at their current revisions. */
  refs: RecordRef[];
}
export interface AiNutrient { known_sum: string; known_count: number; unknown_count: number }
/** What a responder receives for food_planning: canonical Query values only, never notes, purchase amounts or shop names. */
export interface FoodPlanningMaterial {
  purpose: "food_planning"; shopping: { from: string; to: string; lines: AiShoppingLine[]; plan_count: number };
  nutrition: { from: string; to: string; recorded_intakes: number; protein_g: AiNutrient; energy_kcal: AiNutrient } | null;
  refs: RecordRef[]; gaps: AiContextGap[];
}
/** One answer line: a value quoted from the material with the refs it came from. Never stored. */
export interface AiAnswerLine { text: string; refs: RecordRef[] }
export interface AiContextBuildResult { context_id: string; refs: RecordRef[]; material: FoodPlanningMaterial }
export interface AiContextSendResult { context_id: string; refs: RecordRef[]; answer: AiAnswerLine[]; source_item_ids: string[]; refused_proposals: number }
export interface AiPermissionResult { permission_id: string; refs: RecordRef[] }
