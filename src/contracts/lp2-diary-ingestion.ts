import { z } from "zod";
import { expectedRevisions, operationKey, uuid } from "../lp2/kernel";
import { canonicalTimezone } from "../lp2/time";
import type { RecordRef } from "../lp2/types";
import type { IngestionCandidate } from "./lp2-ingestion";
import type { InferenceErrorKind } from "./lp2-inference";
import { diaryIngestionDestinations, diaryIngestionEventTypes, diaryIngestionJobStates, maximumDiaryTextCodePoints } from "../lp2/diary-ingestion-schema";

/**
 * #230 C05: the permissioned bridge from a stored diary text to source items of Lp2IngestionService. Its permission, text
 * store and queue are its own: the food_planning AI permission, its Contexts and the external_ai_health setting never
 * decide anything here. The model never chooses an owner, source, revision, connection, operation key or expected revision.
 */
export { diaryIngestionDestinations, diaryIngestionEventTypes, diaryIngestionJobStates, maximumDiaryTextCodePoints };
export type DiaryIngestionDestination = (typeof diaryIngestionDestinations)[number];
export type DiaryIngestionJobState = (typeof diaryIngestionJobStates)[number];
export type DiaryEventType = (typeof diaryIngestionEventTypes)[number];
export const diarySendScope = "single_diary_text_only" as const;
/** The name of the dedicated diary source connection. */
export const diaryConnectionName = "日記取り込み";

const key = { operation_key: operationKey, expected_revisions: expectedRevisions };
const instant = z.iso.datetime({ offset: true }).refine(v => Number.isFinite(Date.parse(v)));
const timezone = z.string().min(1).max(64).refine(v => { try { canonicalTimezone(v); return true; } catch { return false; } });
const diaryText = z.string().refine(v => v.trim().length > 0 && !v.includes("\0") && Array.from(v).length <= maximumDiaryTextCodePoints);

/** An explicit owner permission. external_ai needs allow_external_ai; a null expiry lasts until revoked. */
export const diaryPermissionSaveInput = z.strictObject({ ...key, enabled: z.boolean(), allow_external_ai: z.boolean(), destination: z.enum(diaryIngestionDestinations),
  send_scope: z.literal(diarySendScope).default(diarySendScope), expires_at: instant.nullable() }).refine(v => v.destination !== "external_ai" || v.allow_external_ai);
export const diaryPermissionRevokeInput = z.strictObject({ ...key });
/** Saving a text needs no AI permission: a source_id saves a new revision of that text. */
export const diarySourceSaveInput = z.strictObject({ ...key, source_id: uuid.optional(), raw_text: diaryText, observed_at: instant, timezone });
export const diaryExtractEnqueueInput = z.strictObject({ ...key, source_id: uuid, destination: z.enum(diaryIngestionDestinations) });
export const diaryExtractCancelInput = z.strictObject({ ...key, job_id: uuid });

export interface DiaryPermission { id: string; enabled: boolean; allow_external_ai: boolean; destination: DiaryIngestionDestination; send_scope: typeof diarySendScope;
  expires_at: string | null; connection_id: string; ref: RecordRef; connection_ref: RecordRef }
export interface DiarySource { id: string; source_revision: number; raw_text: string; content_hash: string; observed_at: string; timezone: string; ref: RecordRef }
export interface DiarySourceResult { id: string; source_id: string; source_revision: number; content_hash: string; refs: RecordRef[] }
export interface DiaryJobSummary { candidate_count: number; manual_only_count: number; excluded_count: number; received_count: number; duplicate_count: number; issue_count: number;
  excluded: { event_id: string; fingerprint: string; classification: DiaryEventType; reasons: string[] }[] }
export interface DiaryJob { id: string; source_id: string; source_revision: number; destination: DiaryIngestionDestination; state: DiaryIngestionJobState; attempt: number;
  error_kind: string | null; retryable: boolean | null; error_detail: string | null; model: string | null; model_version: string | null; prompt_version: string | null;
  resolver_version: string | null; summary: DiaryJobSummary | null; finished_at: string | null; ref: RecordRef }
export interface DiaryCommandResult { id: string; refs: RecordRef[] }
export interface DiaryRunResult { job_id: string; state: DiaryIngestionJobState; error: { kind: InferenceErrorKind | string; retryable: boolean; detail: string } | null;
  summary: DiaryJobSummary | null; source_item_ids: string[] }

/** #231 B09: diary warnings that ask for a value to be checked before it is applied (never in a batch). */
export const diaryConfirmationWarningCodes = ["values_need_confirmation", "time_check", "time_not_recorded", "tax_excluded_amount", "sleep_date_from_local_date", "candidate_schema_invalid"] as const;
/** #231 B09: diary warnings that make a candidate one to compare and apply by hand. */
export const diaryManualReviewWarningCodes = ["health_revision_requires_review"] as const;

export interface DiarySpan { start: number; end: number; quote: string }
export interface DiaryWarning { code: string; detail: string; candidate?: IngestionCandidate }
/** One recordable diary event: a validated candidate, or (candidate null) a source item kept for manual entry. */
export interface DiaryMappedItem {
  fingerprint: string; event_id: string; classification: DiaryEventType; candidate: IngestionCandidate | null;
  reason: string | null; missing_fields: string[]; evidence_spans: DiarySpan[]; evidence_text: string; observed_on: string | null;
  warnings: DiaryWarning[]; related_fingerprints: string[];
}
/** An event C04 ruled out (planned, not occurred, another actor and so on). Never received, never a candidate. */
export interface DiaryExcludedEvent { fingerprint: string; event_id: string; classification: DiaryEventType; reasons: string[] }
export interface DiaryMapping { candidates: DiaryMappedItem[]; manual_only: DiaryMappedItem[]; excluded: DiaryExcludedEvent[] }
export interface DiaryProvenance { source_item_id: string; diary_source_id: string; diary_source_revision: number; job_id: string; event_fingerprint: string;
  event_classification: DiaryEventType; disposition: "candidate" | "manual_only"; reason: string | null; missing_fields: string[]; evidence_spans: DiarySpan[];
  warnings: DiaryWarning[]; related_fingerprints: string[]; source_item_state: string }
