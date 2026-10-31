import type { Domain, PlanOccupancy } from "./model";

// Browser client for the authenticated /api/lp2 boundary. Response shapes mirror the
// server DTOs; nothing here imports server modules.
export interface RecordRef { type: string; id: string; revision: number }
export type IntervalTime = { kind: "interval"; start: string; end: string; timezone: string; minutes: number };
export type ActivityTime = IntervalTime | { kind: "duration"; local_date: string; duration_minutes: number } | { kind: "unknown"; local_date: string };
export type ScheduleTime = IntervalTime | { kind: "date"; local_date: string; estimated_minutes: number | null };
export interface ActivityView {
  activity: { id: string; title: string | null; activity_kind: string; time: ActivityTime; domains: Domain[]; schedules: (RecordRef & { status: string })[]; status: string; revision: number; certainty: string; source_item_id: string | null };
  refs: RecordRef[];
  /** Active food entries whose current version holds their time in this Activity (at most 50); not part of its refs. */
  foods: { id: string; kind: string; title: string; occurred_on: string | null; status: string }[];
  /** #161: the active exercise session holding its detail in this Activity, if any. */
  exercise_session: RecordRef | null;
}
/**
 * A linked actual as the plan read returns it, from the same snapshot as the plan's actual
 * figures. activity_kind is read as optional: without it a missing title is not called a bed interval.
 */
export type LinkedActual = RecordRef & { status: string; certainty: string; title: string | null; activity_kind?: string; time: ActivityTime };
export interface ScheduleView {
  /** occupancy "background" (work background) and "protected" (protected slot) reserve no time (#97) and are never recorded as an actual. */
  schedule: { id: string; title: string; time: ScheduleTime; planned_minutes: number | null; occupancy: PlanOccupancy; domains: Domain[]; status: string; revision: number; certainty: string; source_item_id: string | null;
    /** A Routine occurrence (2026-10-27): its Routine and date; null for an ordinary plan. */
    routine: { ref: RecordRef; occurrence_on: string } | null };
  actual: { interval_union_minutes: number; duration_only_minutes: number; unknown_time_count: number; recorded_count: number; records: RecordRef[]; excluded: { cancelled: number; not_user_confirmed: number }; activities: LinkedActual[] };
  /** Active protected slots an active reserved interval plan overlaps; empty for any other plan. */
  protected_overlaps: ProtectedOverlap[];
  refs: RecordRef[];
}
/** A protected slot (#97) with its interval in its own zone. */
export interface ProtectedOverlap { ref: RecordRef; title: string; start: string; end: string; timezone: string }
export interface TimelineItem {
  type: "activity" | "schedule"; id: string; revision: number; status: string; certainty: string; title: string | null; activity_kind: string | null;
  time: ActivityTime | ScheduleTime; domains: Domain[]; occupancy: PlanOccupancy | null;
  /** An active reserved interval plan overlapping an active protected slot; null for an Activity. Read as optional. */
  protected_overlap?: boolean | null;
  day: string; ref: RecordRef;
}
export interface TimelineView { period: { from: string; to: string; timezone: string }; items: TimelineItem[]; has_more: boolean; next_cursor: string | null }
type DomainNumbers = Partial<Record<Domain, number>>;
export interface Totals {
  recorded_count: number; interval_union_minutes: number; interval_domain_minutes: DomainNumbers; interval_unclassified_minutes: number; bed_interval_minutes: number;
  duration_only_minutes: number; duration_only_domain_minutes: DomainNumbers; duration_only_unclassified_minutes: number;
  unknown_time_count: number; unknown_time_domain_counts: DomainNumbers; unknown_time_unclassified_count: number;
}
export interface TimeSummary {
  period: { from: string; to: string; timezone: string }; domain_minutes_additive: boolean; completeness: string;
  totals: Totals; days: (Totals & { date: string })[]; overlaps: { activity_ids: string[]; start: string; end: string; overlap_minutes: number }[];
  excluded: { cancelled: number; not_user_confirmed: number }; records: RecordRef[];
  plan: { totals: Totals; days: (Totals & { date: string })[]; excluded: { cancelled: number; not_user_confirmed: number; background: number }; records: RecordRef[] };
  coverage: { connection_id: string; from_date: string; to_date: string; state: string }[];
}
/** What any LP2 Command returns: the IDs its kind creates or changes, and the refs it leaves. */
export interface CommandResult { activity_id?: string; schedule_id?: string; purchase_id?: string; transaction_id?: string; refs: RecordRef[] }

export type Outcome<T> =
  | { kind: "ok"; data: T }
  | { kind: "unauthenticated" }
  | { kind: "not_found"; message: string }
  | { kind: "rejected"; status: number; code: string; message: string }
  | { kind: "unknown"; message: string };
const unknownMessage = "保存できたか確認できません。入力はそのまま残しています。同じ操作で再試行してください。";
/**
 * 401 means the request was refused before any work. not_found is only the canonical answer
 * {code:"not_found"} with 404; a 404 without it (a missing route, an HTML page) is a plain
 * refusal of this request. Other 4xx are refusals of this request; whether a refusal also
 * settles a Command is decided by isDomainRefusal. 5xx or a missing answer leaves the outcome unknown.
 */
export function classify<T>(status: number, body: unknown): Outcome<T> {
  if (status >= 200 && status < 300) return { kind: "ok", data: body as T };
  const value = (body && typeof body === "object" ? body : {}) as { code?: unknown; message?: unknown };
  const message = typeof value.message === "string" ? value.message : "入力内容を確認してください。";
  const code = typeof value.code === "string" ? value.code : "rejected";
  if (status === 401) return { kind: "unauthenticated" };
  if (status === 404 && code === "not_found") return { kind: "not_found", message };
  if (status >= 400 && status < 500) return { kind: "rejected", status, code, message };
  return { kind: "unknown", message: unknownMessage };
}
/**
 * The refusals the LP2 Commands themselves give, by status: the strict parse and normalization of
 * the payload (src/lp2/kernel.ts parse, fields.ts, time.ts, activity.ts; service.ts total for a
 * purchase sum beyond a safe integer) and, inside the owner transaction after the operation key was
 * checked, a key used for other content, a missing record, stale refs, a cancelled record or an
 * exhausted revision (kernel.ts, fields.ts, activity.ts, schedule.ts), and for purchases a product
 * whose name/unit/kind differ, a cancelled or refunded purchase, a receipt Product that was ever observed,
 * a missing inventory context or an invalid stock effect, or a refund beyond its original (service.ts), and
 * for inventory a changed stock relation or impact (inventory.ts), and for AI consultations a period, use or
 * destination that cannot be used, an expired or revoked permission or Context, or the daily cap (ai-context.ts). Each is decided by the identical request body and
 * the stored facts, so the same operation sent earlier cannot have been stored either. Anything
 * else, including the route's own refusals (origin, content type, size, JSON) and any proxy or
 * infrastructure 4xx, refuses only that request and says nothing about an earlier send.
 */
const commandRefusals: Readonly<Record<number, readonly string[]>> = {
  404: ["not_found"],
  409: ["household_consumption_conflict", "purchase_correction_required", "food_conflict", "finance_conflict", "household_conflict", "household_scheduled", "household_unscheduled", "candidate_not_due", "routine_running", "active_outfit_item", "unavailable_item", "outfit_selection_conflict", "invalid_acquisition_proof", "acquisition_proof_conflict", "wardrobe_conflict", "work_learning_conflict", "health_conflict", "exercise_conflict", "invalid_routine", "planning_conflict", "prerequisite_unmet", "routine_pending", "routine_paused", "dependency_cycle", "operation_conflict", "revision_conflict", "product_lifecycle_conflict", "revision_exhausted", "activity_conflict", "schedule_conflict",
    "purchase_conflict", "stock_conflict", "product_conflict", "refund_exceeds_original", "refund_allocation_exceeded",
    "inventory_conflict", "inventory_context_required", "inventory_reconciliation_required", "impact_changed",
    "settings_conflict", "source_stopped", "source_rule_unconfirmed", "source_conflict", "source_preview_changed", "source_similar", "source_match_required", "source_version_selection_required",
    "ai_conflict", "ai_context_expired", "ai_permission_expired", "ai_daily_limit"],
  422: ["invalid_transfer", "invalid_posting", "invalid_allocation", "invalid_refund", "invalid_match", "purchase_refund_required", "food_conflict", "household_consumption_conflict","invalid_sleep_date", "invalid_measurement_date", "invalid_exercise_domain", "unit_conflict", "invalid_dependencies", "invalid_routine", "invalid_resume_date", "invalid_input", "invalid_time", "invalid_time_range", "invalid_date", "invalid_timezone", "unsupported_timezone", "inconsistent_offset", "invalid_activity_kind",
    "invalid_amount", "unsupported_refund", "invalid_refund_allocation", "invalid_stock_effect", "source_candidate_required",
    "invalid_period", "ai_purpose_unavailable", "ai_out_of_scope", "ai_destination_unavailable"],
};
export const isDomainRefusal = (outcome: Outcome<unknown>) =>
  outcome.kind === "not_found" || (outcome.kind === "rejected" && (commandRefusals[outcome.status]?.includes(outcome.code) ?? false));
/** A Command answer: only a domain refusal is a refusal; any other 4xx leaves the outcome unknown. */
export function commandOutcome<T>(outcome: Outcome<T>): Outcome<T> {
  return (outcome.kind === "rejected" || outcome.kind === "not_found") && !isDomainRefusal(outcome) ? { kind: "unknown", message: unknownMessage } : outcome;
}
async function call<T>(path: string, init?: RequestInit): Promise<Outcome<T>> {
  let response: Response;
  try { response = await fetch(path, { cache: "no-store", credentials: "same-origin", ...init }); }
  catch { return { kind: "unknown", message: unknownMessage }; }
  let body: unknown = null;
  try { body = await response.json(); }
  catch {
    // A success whose body cannot be read hides what the server stored: unknown, never an empty success.
    // A refusal stays a refusal; its message falls back to the generic one.
    if (response.status >= 200 && response.status < 300) return { kind: "unknown", message: unknownMessage };
  }
  return classify<T>(response.status, body);
}
const postText = <T>(path: string, body: string) => call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body });
export const getJson = <T>(path: string) => call<T>(path);
export const postJson = <T>(path: string, body: unknown) => postText<T>(path, JSON.stringify(body));
export const deleteJson = <T>(path: string) => call<T>(path, { method: "DELETE" });
/** The exact request body of one Command; a resend of the same operation sends these bytes again. */
export const commandBody = (kind: string, payload: unknown) => JSON.stringify({ kind, payload });
export const sendCommandBody = async <T = CommandResult>(body: string) => commandOutcome(await postText<T>("/api/lp2/commands", body));
export const sendCommand = <T = CommandResult>(kind: string, payload: unknown) => sendCommandBody<T>(commandBody(kind, payload));
/**
 * Whether the answer to a resend of an operation key settles what happened to that key. A stored
 * or replayed result does; so does a domain refusal, because the server checks the key before the
 * work and identical content is refused identically. 401, any other 4xx and an unknown answer
 * refuse or lose only this request: an earlier send of the key may still commit.
 */
export const settles = (outcome: Outcome<unknown>) => outcome.kind === "ok" || isDomainRefusal(outcome);

/** One key per intended operation; a retry of the same operation reuses it. */
export function newOperationKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
