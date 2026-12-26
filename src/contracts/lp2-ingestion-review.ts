// #231 B09/B11: the review flags of received items and the diary warning codes behind them. Plain constants without
// schemas or server imports, so the review screens in the browser use them without loading the ingestion contract's
// schema graph (which reaches server modules and, through node:crypto, a crypto polyfill of several hundred KB).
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

/** #231 B09: diary warnings that ask for a value to be checked before it is applied (never in a batch). */
export const diaryConfirmationWarningCodes = ["values_need_confirmation", "time_check", "time_not_recorded", "tax_excluded_amount", "sleep_date_from_local_date", "candidate_schema_invalid"] as const;
/** #231 B09: diary warnings that make a candidate one to compare and apply by hand. */
export const diaryManualReviewWarningCodes = ["health_revision_requires_review"] as const;
