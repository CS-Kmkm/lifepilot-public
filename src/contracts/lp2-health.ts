import type { RecordRef } from "../lp2/types";

export type HealthMetric = "body_weight" | "body_temperature" | "resting_heart_rate" | "condition" | "step_count";
export type HealthUnit = "kg" | "celsius" | "bpm" | "score_1_5" | "steps";
export interface HealthMetadata { id: string; revision: number; status: "active" | "cancelled"; certainty: string; source_item_id: string | null }
export interface BedActivityView {
  activity: HealthMetadata & { activity_kind: string; title: string | null; domains: string[]; time: { kind: "interval"; start: string; end: string; timezone: string; minutes: number } };
  refs: RecordRef[];
}
export interface SleepRecord extends HealthMetadata { sleep_date: string; timezone: string; sleep_minutes: number | null; quality: number | null; note: string | null; bed_activity_id: string | null }
export interface SleepView { sleep: SleepRecord; bed: BedActivityView | null; refs: RecordRef[] }
export interface MeasurementRecord extends HealthMetadata { measured_on: string; measured_at: string | null; timezone: string; metric: HealthMetric; value: number; unit: HealthUnit; method: "manual" | "file" | "synthetic" | "device"; source_label: string | null; note: string | null }
export interface MeasurementView { measurement: MeasurementRecord; refs: RecordRef[] }
export interface HealthListQuery { from: string; to: string; tz: string; status?: "active" | "cancelled" | "all"; limit?: number; cursor?: string }
export interface MeasurementListQuery extends HealthListQuery { metric?: HealthMetric }
export interface HealthPage<T> { period: { from: string; to: string; timezone: string }; items: T[]; total: number; has_more: boolean; next_cursor: string | null }
export interface SleepSummary {
  recorded_count: number; sleep_minutes_known: number; sleep_minutes_unknown_count: number;
  quality_known_count: number; quality_unknown_count: number; bed_interval_union_minutes: number;
  bed_missing_or_excluded_count: number; excluded: { cancelled: number; not_user_confirmed: number };
}
export interface SleepPage extends HealthPage<SleepView> { summary: SleepSummary }
export interface MeasurementPage extends HealthPage<MeasurementView> { summary: { recorded_count: number; excluded: { cancelled: number; not_user_confirmed: number } } }
export interface SleepResult { sleep_id: string; activity_id?: string; refs: RecordRef[] }
export interface MeasurementResult { measurement_id: string; refs: RecordRef[] }
