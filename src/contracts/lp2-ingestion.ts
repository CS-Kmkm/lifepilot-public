import { z } from "zod";
import { activityInputSchema } from "../lp2/activity";
import { exerciseAttachDetail } from "../lp2/exercise";
import { foodContentInput } from "../lp2/food-schema";
import { sleepContent } from "../lp2/health";
import { healthMetrics, measurementContent } from "../lp2/health-schema";
import { purchaseInputSchema } from "../lp2/service";
import { expectedRevisions, operationKey, text, uuid } from "../lp2/kernel";
import type { RecordRef } from "../lp2/types";
import { quantityToScaled } from "../lp2/quantities";
import type { FoodPreview } from "./lp2-food";

const key = { operation_key: operationKey, expected_revisions: expectedRevisions };
const yen = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const logDetails = { counterparty: text(500).nullable().optional(), description: text(500).nullable().optional(), method: text(500).nullable().optional() };
export const ingestionCandidate = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("purchase"), content: purchaseInputSchema.omit({ operation_key: true }) }),
  // #180: a payment log's counterparty, description and method are optional with no default, so a payment candidate
  // without them normalizes and hashes exactly as before; when present they are stored on the account posting.
  z.strictObject({ kind: z.literal("payment"), amount: yen, paid_on: z.iso.date().nullable(), transaction_id: uuid.nullable(), account_id: uuid.nullable(), ...logDetails }),
  // #180: money returned for a purchase: a refund of its expense (as transaction.refund, unallocated) and one incoming
  // posting to the account. The original purchase is chosen by the owner; a log's numbers never decide it.
  z.strictObject({ kind: z.literal("refund"), amount: yen, refunded_on: z.iso.date().nullable(), transaction_id: uuid.nullable(), account_id: uuid.nullable(), ...logDetails }),
  // #161: optional with no default, so an activity candidate without it normalizes and hashes exactly as before.
  z.strictObject({ kind: z.literal("activity"), content: activityInputSchema.omit({ operation_key: true }), exercise: exerciseAttachDetail.optional() }),
  z.strictObject({ kind: z.literal("food"), content: foodContentInput }),
  // #200: one night's sleep from a health export (sleep_minutes and an optional bed interval), and one measurement.
  z.strictObject({ kind: z.literal("sleep"), content: sleepContent }),
  z.strictObject({ kind: z.literal("measurement"), content: measurementContent }),
]);
export type IngestionCandidate = z.infer<typeof ingestionCandidate>;
export const connectionInput = z.strictObject({ ...key, id: uuid.optional(), name: text(200), method: z.enum(["manual", "file", "synthetic"]), authorized: z.boolean(), auto_apply: z.boolean(), external_send: z.literal(false) });
export const receiveInput = z.strictObject({ ...key, connection_id: uuid, external_id: text(500).nullable(), source_revision: text(200).nullable(), raw_text: z.string().max(200000).refine(v => !v.includes("\0")), observed_on: z.iso.date().nullable(), candidate: ingestionCandidate.nullable(), distinct_event: z.boolean().default(false) });
export const sourceRuleInput = z.strictObject({ ...key, id: uuid.optional(), connection_id: uuid, product_ids: uuid.array().min(1).max(100), max_amount: yen, max_quantity: z.number().finite().positive().max(1e9).refine(v=>quantityToScaled(v)!==null), valid_from: z.iso.date(), valid_to: z.iso.date(), enabled: z.boolean() }).refine(v => v.valid_from <= v.valid_to);
export const sourceActionInput = z.strictObject({ ...key, source_item_id: uuid, candidate: ingestionCandidate.optional(), acknowledge_similar: z.boolean().default(false), acknowledge_versions: z.boolean().default(false), preview_digest: z.string().regex(/^[a-f0-9]{64}$/).optional() });
/**
 * #200: what one import covered for one data type: the period read, the timezone its days were read in, the one source
 * chosen for a summed type, and how many samples were found. Zero samples is a covered period with nothing recorded.
 */
export const coverageDataTypes = ["sleep", "activity", ...healthMetrics.filter(m => m !== "condition")] as const;
export const coverageInput = z.strictObject({ ...key, connection_id: uuid, periods: z.array(z.strictObject({
  data_type: z.enum(coverageDataTypes), from_date: z.iso.date(), to_date: z.iso.date(), state: z.enum(["success", "partial"]),
  timezone: z.string().min(1).max(64), source_label: text(200).nullable(), sample_count: z.number().int().min(0).max(2147483647),
}).refine(v => v.from_date <= v.to_date)).min(1).max(20) });
/**
 * #200: candidates applied together after the owner checked them in one list. Each item is previewed as for ingestion.apply;
 * one with a similar record, a changed version or anything missing refuses the whole batch, so those are reviewed one by one.
 */
export const batchApplyInput = z.strictObject({ ...key, items: z.array(z.strictObject({ source_item_id: uuid, preview_digest: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(100) });
export const ingestionPreviewInput = z.strictObject({ source_item_id: uuid, candidate: ingestionCandidate.optional() });
/**
 * Received items page newest first (order "received"); order "review" (#231 B09) pages them by review priority first
 * (conflict, ambiguous, needs review, clear, settled), newest first inside a priority, so the first page of a queue holds
 * what must be decided by hand.
 */
export const ingestionListInput = z.strictObject({ kind: z.enum(["items", "connections", "rules", "coverage", "periods"]).default("items"), id: uuid.optional(), connection_id: uuid.optional(), state: z.enum(["received", "parsed", "needs_review", "ready", "applied", "reconciled", "rejected", "failed", "all"]).default("all"), order: z.enum(["received", "review"]).default("received"), limit: z.coerce.number().int().min(1).max(100).default(30), cursor: z.string().max(2000).optional() });
/**
 * #231 B09: why a received item is decided by hand, read from stored structure (its versions, effects, candidate and diary
 * provenance), never from its reason text. Conflict flags are those the preview always refuses; ambiguous ones ask for a
 * comparison; needs-review ones ask for a value to be entered or checked.
 */
export const ingestionReviewFlags = {
  /** Facts were already applied from this item. */
  applied_effects: "conflict",
  /** A later version of the same source identity is still waiting: this one is not the version to apply. */
  superseded_version: "conflict",
  /** An earlier version of the same source identity created or was linked to facts. */
  prior_version_facts: "conflict",
  /** A payment or refund whose purchase expense or account is not chosen yet. */
  missing_match: "conflict",
  /** Other versions of the same source identity: the latest one is chosen after a comparison. */
  changed_version: "ambiguous",
  /** The same content was received before without a source identity. */
  duplicate_content: "ambiguous",
  /** The diary asks for this candidate to be compared and applied by hand. */
  diary_manual_review: "ambiguous",
  /** No candidate: the content is entered by hand. */
  no_candidate: "needs_review",
  failed: "needs_review",
  /** The diary did not give a required value. */
  diary_missing_fields: "needs_review",
  /** The diary flagged a value to check (an approximate or tax-excluded amount, a time to confirm…). */
  diary_confirmation: "needs_review",
} as const satisfies Record<string, "conflict" | "ambiguous" | "needs_review">;
export type IngestionReviewFlag = keyof typeof ingestionReviewFlags;
export type IngestionReviewPriority = "conflict" | "ambiguous" | "needs_review" | "clear" | "settled";
export interface IngestionReview { priority: IngestionReviewPriority; flags: IngestionReviewFlag[] }
/** Review order, most urgent first; the list's order "review" sorts by the same ranks. */
export const ingestionReviewRank: Readonly<Record<IngestionReviewPriority, number>> = { conflict: 0, ambiguous: 1, needs_review: 2, clear: 3, settled: 4 };
const settledItemStates = new Set(["applied", "reconciled", "rejected"]);
/** The priority a state and its flags fold into: settled items last, otherwise the most urgent flag. */
export function ingestionReviewPriority(state: string, flags: readonly IngestionReviewFlag[]): IngestionReviewPriority {
  if (settledItemStates.has(state)) return "settled";
  const kinds = new Set(flags.map(f => ingestionReviewFlags[f]));
  return kinds.has("conflict") ? "conflict" : kinds.has("ambiguous") ? "ambiguous" : kinds.has("needs_review") ? "needs_review" : "clear";
}
export interface IngestionResult { id: string; source_item_id?: string; duplicate?: boolean; state?: string; refs: RecordRef[] }
export interface IngestionEffect { id: string; type: string; revision: number; status: string; applied_revision: number; href: string | null }
export interface IngestionItem { id: string; connection_id: string; connection_name: string; method: string; state: string; external_id: string | null; source_revision: string | null; content_hash: string; raw_text: string; observed_on: string | null; received_at: string; candidate: IngestionCandidate | null; interpretation_revision: number; reason: string; effects: IngestionEffect[]; ref: RecordRef;
  /** #231 B09: the review priority and why, from stored structure. */
  review: IngestionReview;
  /** The rule version and conditions that applied this item without confirmation, when one did. */
  rule_application: IngestionRuleApplication | null;
  /** Facts a reviewed changed version was linked to, with the revisions compared. */
  links: IngestionReviewedLink[];
  /** Append-only link/unlink decisions; undo never erases the comparison that was made. */
  link_decisions: { decision_revision: number; action: "link" | "unlink" }[];
  link_history: IngestionReviewedLink[] }
export interface IngestionReviewedLink extends IngestionEffect { linked_revision: number; decision_revision: number }
/** An earlier version of the same source identity: its interpretation and the facts it created, with any later user edit visible. */
export interface IngestionVersion { id: string; source_revision: string | null; candidate: IngestionCandidate | null; state: string; effects: IngestionEffect[]; links: IngestionReviewedLink[] }
export interface IngestionRuleApplication { rule_id: string; rule_revision: number; max_amount: number; max_quantity: number; valid_from: string; valid_to: string; product_ids: string[] }
export interface IngestionPreview { item: IngestionItem; candidate: IngestionCandidate; refs: RecordRef[]; similar: { id: string; title: string; amount: string; href: string }[]; effects: string[]; conflict: boolean; digest: string;
  /** Earlier versions of a changed source; linkable when they created facts this version can be reviewed against without changing them. */
  versions: IngestionVersion[]; linkable: boolean;
  /** Latest received pending candidate; source revisions are opaque and do not establish provider chronology. */
  version_selection_required: boolean; latest_version_id: string }
export interface IngestionCancelPreview { refs: RecordRef[]; digest: string; effects: string[]; food: FoodPreview | null }
export interface IngestionPage<T> { items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }
