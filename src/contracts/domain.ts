import type { ReceiptMapping } from "./receipt-suggestions";
import { emptyGoals, type GoalsState } from "./goals";
import { emptyLifestyle, type Lifestyle } from "./lifestyle";
import type { PortableReceipt, Receipt, ReceiptSummary } from "./receipts";
import { emptyWorkSchedule, type WorkSchedule, type WorkdayCondition } from "./workdays";
import type { Procedure } from "./dependencies";
import type { AssistantState } from "./assistant";
import { emptyHealth, type Health } from "./health";
export type TaskState = "unscheduled" | "scheduled" | "completed" | "skipped" | "cancelled" | "missed";
export type Deadline = { kind: "none" | "unknown" } | { kind: "date"; value: string } | { kind: "instant"; value: string };
export interface InboxItem { id: string; raw_text: string; source: "app" | "capture"; captured_at: string; observed_at: string | null; status: "open" | "organized" | "archived"; version: number; task_id: string | null; deleted_at: string | null; }
export interface Task { workday_condition?: WorkdayCondition | null; id: string; title: string; state: TaskState; intended_on: string | null; deadline: Deadline; duration_minutes: number | null; preparation_minutes: number | null; planned_start: string | null; planned_end: string | null; priority: number; version: number; completed_at: string | null; routine_id: string | null; occurrence_key: string | null; inbox_id: string | null; deleted_at: string | null; prerequisite_ids?: string[]; }
export interface Routine { id: string; title: string; kind: "weekly" | "after_completion"; weekdays: number[]; interval_days: number; anchor_on: string; active: boolean; version: number; }
export interface TimeWindow { start: string; end: string; reserve_minutes: number; }
export interface WeeklyTemplate { weekdays: Record<string, TimeWindow[]>; }
export interface DayOverride { date: string; windows: TimeWindow[]; }
export interface CalendarBlock { id: string; start: string; end: string; kind: "fixed" | "protected"; title: string; }
export interface Placement { task_id: string; start: string; end: string; preparation_minutes: number; }
export interface Proposal { id: string; input_revision: number; expires_at: string; placements: Placement[]; reasons: string[]; state: "pending" | "applied" | "rejected"; }
export interface CaptureCredential { id: string; label: string; secret_hash: string; created_at: string; revoked_at: string | null; }
export interface NotificationSettings { enabled: boolean; send_time: string; timezone: string; channel: "local_preview" | "webhook"; webhook_url: string | null; }
export interface NotificationDelivery { id: string; local_date: string; timezone: string; slot_start: string; slot_end: string; count_local_date: string; count_timezone: string; state: "pending" | "sent" | "failed" | "skipped_empty"; counts: TodayCounts; sent_at: string | null; detail: string | null; }
export interface TodayCounts { today: number; overdue: number; carryover: number; inbox: number; }
export interface TodayView { date: string; timezone: string; today: Task[]; overdue: Task[]; carryover: Task[]; undated: Task[]; inbox: InboxItem[]; blocks: CalendarBlock[]; counts: TodayCounts; }
export interface JournalEntry { id: string; kind: string; at: string; refs: string[]; before: Record<string, InboxItem | Task | Routine | Procedure | null>; after_versions: Record<string, number>; undone: boolean; }
export interface OperationReceipt { digest: string; result: CommandResult; }
export interface Reflection { id: string; date: string; helpful: string; burden: number | null; }
export interface AppState {
  assistant?: AssistantState;
  health?: Health;
  goals?: GoalsState;
  receipts?: Receipt[];
  receipt_mappings?: ReceiptMapping[];
  work_schedule?: WorkSchedule; lifestyle: Lifestyle; schema_version: 1; revision: number; timezone: string;
  inbox: InboxItem[]; tasks: Task[]; routines: Routine[]; procedures: Procedure[];
  weekly_template: WeeklyTemplate; day_overrides: DayOverride[]; calendar_blocks: CalendarBlock[];
  proposals: Proposal[]; credentials: CaptureCredential[];
  notification_settings: NotificationSettings; notification_deliveries: NotificationDelivery[];
  journal: JournalEntry[]; operations: Record<string, OperationReceipt>; reflections: Reflection[];
  deleted_ids: string[]; suppress_notifications_on: string | null;
  /** Owner revision at which meal, stock, shopping, expense or budget data last changed. */
  lifestyle_revision?: number;
  /** Local restore/clear boundary; legacy rows start at their first read revision. */
  data_reset_revision?: number;
}
export interface AppSnapshot { state: Omit<AppState, "operations" | "credentials" | "receipts"> & { receipts?: ReceiptSummary[] }; credentials: Omit<CaptureCredential, "secret_hash">[]; today: TodayView; }
export interface ExportBundle { schema_version: 1; exported_at: string; state: Omit<AppState, "credentials" | "operations" | "receipts"> & { receipts?: PortableReceipt[] }; manifest: {sha256: string; inbox_count: number; task_count: number}; }
export interface CommandResult { revision: number; id?: string; token?: string; proposal?: Proposal; message?: string; }
export interface Command { kind: string; operation_key: string; expected_version?: number; payload: Record<string, unknown>; }
export interface CommandContext { now: Date; owner_id: string; source?: "app" | "capture"; }
export class DomainError extends Error { constructor(public code: string, message: string, public status = 422) { super(message); this.name = "DomainError"; } }
export function emptyState(): AppState { return {
  assistant: {consent:null,messages:[]},
  health: emptyHealth(),
  receipts: [],
  receipt_mappings: [],
  goals: emptyGoals(),
  work_schedule: emptyWorkSchedule(), lifestyle: emptyLifestyle(), schema_version: 1, revision: 0, timezone: "Asia/Tokyo", inbox: [], tasks: [], routines: [], procedures: [],
  weekly_template: {weekdays: {}}, day_overrides: [], calendar_blocks: [], proposals: [], credentials: [],
  notification_settings: {enabled: false, send_time: "08:00", timezone: "Asia/Tokyo", channel: "local_preview", webhook_url: null},
  notification_deliveries: [], journal: [], operations: {}, reflections: [], deleted_ids: [], suppress_notifications_on: null, lifestyle_revision: 0, data_reset_revision: 0,
}; }
