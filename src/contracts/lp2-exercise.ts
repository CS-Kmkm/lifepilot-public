import type { Domain, RecordRef } from "../lp2/types";

/** Decimal measurements are canonical strings with exactly three fractional digits. */
export interface ExerciseItem {
  name: string;
  note: string | null;
  sets: number | null;
  reps: number | null;
  distance_m: string | null;
  load_kg: string | null;
}
export interface ExerciseMenu {
  id: string;
  name: string;
  note: string | null;
  items: ExerciseItem[];
  status: string;
  revision: number;
  ref: RecordRef;
}
export type ExerciseTime =
  | { kind: "interval"; start: string; end: string; timezone: string; minutes: number }
  | { kind: "date"; local_date: string; estimated_minutes: number | null }
  | { kind: "duration"; local_date: string; duration_minutes: number }
  | { kind: "unknown"; local_date: string };
export interface ExerciseActual {
  ref: RecordRef;
  title: string | null;
  time: Exclude<ExerciseTime, { kind: "date" }>;
  status: string;
  certainty: string;
  source_item_id: string | null;
  entry_ref: RecordRef | null;
}
export interface ExerciseActualSeries {
  interval_union_minutes: number;
  duration_only_minutes: number;
  unknown_time_count: number;
  recorded_count: number;
  excluded: { cancelled: number; not_user_confirmed: number };
  activities: ExerciseActual[];
}
export interface ExerciseEntry {
  id: string;
  kind: "plan" | "session";
  title: string | null;
  note: string | null;
  items: ExerciseItem[];
  menu_ref: RecordRef | null;
  from_plan_ref: RecordRef | null;
  outcome: "pending" | "skipped" | "performed";
  time: ExerciseTime;
  planned_minutes: number | null;
  actual: ExerciseActualSeries | null;
  domains: Domain[];
  status: string;
  revision: number;
  certainty: string;
  source_item_id: string | null;
  time_ref: RecordRef;
  ref: RecordRef;
  /** Plan: Entry, Schedule and every linked Activity; session: Entry and Activity. */
  decision_refs: RecordRef[];
  /** Exact refs for cancellation, including the source plan decision when present. */
  cancel_refs: RecordRef[];
}
export interface ExerciseMenuResult { menu_id: string; refs: RecordRef[] }
export interface ExerciseEntryResult { entry_id: string; refs: RecordRef[] }
export interface ExerciseList<T> { items: T[]; total: number; has_more: boolean; next_cursor: string | null }
export interface ExerciseEntryList extends ExerciseList<ExerciseEntry> {
  /** Full matching entries: performed_plans and typed sessions are separate, never a combined workout count. */
  summary: { plans: number; sessions: number; pending: number; skipped: number; performed_plans: number };
}
export interface ExerciseMenuQuery { cursor?: string; limit?: number; status?: "active" | "cancelled" | "all" }
export interface ExerciseEntryQuery { cursor?: string; limit?: number; kind?: "plan" | "session"; status: "active" | "cancelled" | "all"; outcome?: "pending" | "skipped" | "performed"; from: string; to: string; tz: string }
