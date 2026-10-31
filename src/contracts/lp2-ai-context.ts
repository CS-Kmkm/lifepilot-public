import { z } from "zod";
import { expectedRevisions, operationKey, recordRef } from "../lp2/kernel";
import type { RecordRef } from "../lp2/types";

/**
 * #103: the five uses of purpose-limited AI (ai-context-gates-design-20261020.md). A permission may name any of them; only
 * food_planning has a Context builder so far, the others are refused until their materials and evaluation are defined.
 */
export const aiPurposes = ["food_planning", "short_text_candidates", "learning_plan", "spending_review", "search_help"] as const;
export type AiPurpose = typeof aiPurposes[number];
/**
 * synthetic answers inside LifePilot. codex_pc is the owner's PC: a send queues the Context, and the resident worker claims
 * it and answers through a locked-down Codex app-server (ai-async-consultation-design-20261029.md, #182).
 */
export const aiDestinations = ["synthetic", "codex_pc"] as const;
export type AiDestination = typeof aiDestinations[number];
/** The life domains a use may read; money is not a domain, and the others choose theirs when their builder is defined. */
export const purposeDomains: Record<AiPurpose, readonly string[]> = { food_planning: ["food"], short_text_candidates: [], learning_plan: ["learning"], spending_review: [], search_help: [] };
/** The person's decision of 2026-10-26, counted as decided on 2026-10-29: at most this many external sends queued in the last 24 hours. */
export const externalDailyLimit = 5;
/** The person's decision of 2026-10-26: a Context is valid for 30 minutes from its creation. */
export const contextLifetimeMinutes = 30;
export const maximumPermissionDays = 31;
/**
 * #182: states of a Context. built, sent (synthetic answered) and revoked as before; an external send goes through queued,
 * claimed and answered, or ends failed, stopped or expired.
 */
export const aiContextStates = ["built", "queued", "claimed", "answered", "sent", "failed", "stopped", "expired", "revoked"] as const;
export type AiContextState = typeof aiContextStates[number];
export const aiFailureReasons = ["no_answer", "invalid_answer", "tool_use", "codex_error"] as const;
export type AiFailureReason = typeof aiFailureReasons[number];
/** Why the claim or answer gate stopped a Context: an expiry is `expired` and a revoke `revoked`, never a stop. */
export const aiStopReasons = ["source_stopped", "revision_conflict"] as const;
export type AiStopReason = typeof aiStopReasons[number];
/** The person's decisions of 2026-10-29: a claim lasts 10 minutes, and a Context is sent at most twice (the first time and one resend). */
export const claimLeaseMinutes = 10;
export const maximumAttempts = 2;
/** A Context with less time than this before its expiry is not handed out: there is no time left to answer it. */
export const minimumClaimMinutes = 2;
/** The worker's liveness row is written at most this often; the screens show the PC as running when seen within a minute. */
export const workerSeenWriteSeconds = 30;
export const workerAliveSeconds = 60;
export const maximumAnswerLines = 200;
export const maximumAnswerLineLength = 2000;
export const maximumProposals = 20;

const date = z.iso.date();
const period = z.strictObject({ from: date, to: date });
export const grantPermissionInput = z.strictObject({ operation_key: operationKey, expected_revisions: expectedRevisions, purpose: z.enum(aiPurposes), destination: z.enum(aiDestinations), period, timezone: z.string().min(1).max(64) });
export const revokePermissionInput = z.strictObject({ operation_key: operationKey, expected_revisions: expectedRevisions, permission_id: z.uuid() });
export const buildContextInput = z.strictObject({ operation_key: operationKey, permission: recordRef, shopping: period, nutrition: period.nullable().default(null) });
export const sendContextInput = z.strictObject({ operation_key: operationKey, context: recordRef });
/** Sent after the answer was shown: deletes its text. It changes no record, so it names the Context without a revision. */
export const ackAnswerInput = z.strictObject({ operation_key: operationKey, context_id: z.uuid().transform(v => v.toLowerCase()) });
const claimToken = z.uuid().transform(v => v.toLowerCase());
// No NUL and no lone UTF-16 surrogate: neither can be stored in text or jsonb, and the database error would quote the text.
const noNul = (v: string) => !v.includes("\u0000") && v.isWellFormed();
const answerLine = z.strictObject({ text: z.string().max(maximumAnswerLineLength).refine(noNul), refs: z.array(recordRef).max(200) });
/** What the worker returns for one claim: answer lines quoting the material, proposals as values only, and the model that answered. */
export const workerAnswerInput = z.strictObject({ claim_token: claimToken, answer: z.array(answerLine).max(maximumAnswerLines), proposals: z.array(z.unknown()).max(maximumProposals),
  model_version: z.string().min(1).max(200).refine(noNul) });
/** A failure carries its kind only: no Codex output reaches LifePilot. */
export const workerFailInput = z.strictObject({ claim_token: claimToken, reason: z.enum(aiFailureReasons) });
export const workerHeartbeatInput = z.strictObject({ claim_token: claimToken });

export interface AiPermission {
  id: string; purpose: AiPurpose; destination: AiDestination; domains: readonly string[]; period: { from: string; to: string }; timezone: string;
  granted_at: string; expires_at: string; status: "active" | "cancelled"; expired: boolean; connection_id: string; ref: RecordRef;
}
export interface AiContextGap { kind: "shortage_unknown" | "nutrient_unknown" | "coverage_unknown"; subject_id: string | null; reason: string; count: number | null }
/** The manifest: what was read, from where and at which revision. The material itself is never stored. */
export interface AiContextManifest {
  id: string; purpose: AiPurpose; permission_ref: RecordRef; destination: AiDestination; shopping: { from: string; to: string }; nutrition: { from: string; to: string } | null;
  rule_version: string; model_version: string | null; created_at: string; expires_at: string; expired: boolean;
  /** The state as of now, computed from the stored state and the clock without writing (queued past its expiry shows expired, and so on). */
  state: AiContextState; sent_at: string | null; requested_at: string | null;
  /** How many times the worker claimed it, and the current claim's end while claimed. */
  attempts: number; lease_expires_at: string | null; answered_at: string | null; finished_at: string | null;
  stop_reason: AiStopReason | null; failure_reason: AiFailureReason | null;
  /** An answer is stored and can still be shown: answered, not acknowledged, and before the Context's expiry. */
  answer_available: boolean;
  /** When the owner's worker was last seen, for the screens' "the PC is running" line; null when never. */
  worker_last_seen_at: string | null;
  /** Seen within workerAliveSeconds by the server's clock, so a skewed browser clock does not decide it. */
  worker_alive: boolean;
  /** Queued with less than minimumClaimMinutes to its expiry by the server's clock: no claim takes it any more, so it expires unsent. */
  claim_closed: boolean;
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
/** A synthetic send answers at once (`sent`); an external send only queues (`queued`), with no answer and no proposals yet. */
export interface AiContextSendResult { context_id: string; refs: RecordRef[]; state: "sent" | "queued"; answer: AiAnswerLine[] | null; source_item_ids: string[]; refused_proposals: number }
/**
 * A consultation the food page offers again after it was left (#182): an external send still waiting or answering, or one
 * whose stored answer was not shown yet. The state is the computed one, as in the manifest.
 */
export interface AiConsultationSummary {
  id: string; ref: RecordRef; state: "queued" | "claimed" | "answered"; attempts: number; requested_at: string; expires_at: string;
  answer_available: boolean; claim_closed: boolean; shopping: { from: string; to: string }; nutrition: { from: string; to: string } | null;
}
export interface AiConsultationList { items: AiConsultationSummary[]; worker_alive: boolean }
/** A stored answer read for display; stale when its evidence changed after it was stored. */
export interface AiContextAnswer { context_id: string; lines: AiAnswerLine[]; stored_at: string; expires_at: string; stale: boolean; model_version: string | null; ref: RecordRef }
export interface AiAnswerAckResult { context_id: string; deleted: boolean }
/** The one proposal a food_planning answer may make, described for the worker's prompt: a new plan inside the shopping period. */
export const foodPlanningProposalShape = {
  kind: "plan", title: "string, at most 100 characters", occurred_on: "YYYY-MM-DD inside the shopping period",
  ingredients: [{ product_id: "a product_id of the material", quantity: "number or null", position: { kind: "before_first" } }],
  forbidden: ["note", "items", "outputs", "nutrition", "plan_id", "recipe_id"],
} as const;
/** The version of the worker's instruction text; a change of what the worker is told is a new version. */
export const workerInstructionVersion = "food_planning/worker-v1";
/** What a claim hands to the worker. The material lives only in this response: never in the database or the operation journal. */
export interface AiWorkerClaim {
  claim_token: string; context_id: string; attempt: number; lease_expires_at: string; expires_at: string; server_now: string;
  material: FoodPlanningMaterial; proposal_shape: typeof foodPlanningProposalShape; instruction_version: string;
}
/** The settled outcome of one claim token, which a repeated report returns as is. It never holds answer text. */
export type AiWorkerOutcome = { context_id: string; state: "answered"; source_item_ids: string[]; refused_proposals: number; answer_lines: number }
  | { context_id: string; state: "queued" | "failed" | "stopped" | "expired"; reason: AiFailureReason | AiStopReason | null };
export interface AiWorkerHeartbeat { context_id: string; lease_expires_at: string; expires_at: string; server_now: string }
export interface AiPermissionResult { permission_id: string; refs: RecordRef[] }
