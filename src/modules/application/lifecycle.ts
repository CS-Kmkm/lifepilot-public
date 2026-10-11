import { receiptMappingSchema } from "./receipt-mappings-schema";
import { receiptMappingTombstones, validateReceiptMappings } from "./receipt-mappings";
import { goalsSchema } from "./goals-schema";
import { goalTombstones, validateGoals } from "./goals";
import { normalizeSubscriptions, subscriptionTombstones, validateSubscriptionTasks } from "./subscriptions";
import { assistantStateSchema } from "../../contracts/assistant";
import { assistantTombstones } from "./assistant";
import { healthSchema } from "./health-schema";
import { emptyHealth } from "../../contracts/health";
import { healthTombstones, validateHealth } from "./health";
import { emptyLifestyle } from "../../contracts/lifestyle";
import { receiptPortableSchema } from "../../contracts/receipts";
import type { ReceiptOriginalBlob } from "../../contracts/ports";
import { portableReceiptMetadata, validateReceipts } from "./receipts";
import { emptyWorkSchedule } from "../../contracts/workdays";
import { ensureDependencies, validateDependencies } from "../../contracts/dependencies";
import { procedureSchema, taskIds } from "./dependency-schema";
import { lifestyleSchema } from "./lifestyle-schema";
import { ensureLifestyle, normalizeMealExpenses, normalizeNutrition, normalizeInventory, validateLifestyle } from "./lifestyle";
import { normalizeFinance } from "./finance";
import { normalizePayments } from "./payments";
import { createHash } from "node:crypto";
import { z } from "zod";
import { DomainError, type AppState, type ExportBundle, type JournalEntry, type Proposal } from "../../contracts/domain";
import { calendarBlock, dateOnly, deadline, dayOverride, instant, minutes, notificationSettings, rawText, title, timezone, uuid, version, weeklyTemplate, workSchedule, workdayCondition } from "./commands";

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
/** Unstructured reasons have no trustworthy entity provenance; tombstones require conservative removal. */
export function proposalReferencesDeleted(proposal: Proposal, deleted: ReadonlySet<string>): boolean {
  return proposal.placements.some((placement) => deleted.has(placement.task_id)) || (deleted.size > 0 && proposal.reasons.length > 0);
}
export function journalReferencesDeleted(entry: JournalEntry, deleted: ReadonlySet<string>): boolean {
  return entry.refs.some((ref) => deleted.has(ref.slice(ref.indexOf(":") + 1))) || Object.values(entry.before).some((item) =>
    item !== null && (deleted.has(item.id) || ("task_id" in item && item.task_id !== null && deleted.has(item.task_id)) ||
      ("inbox_id" in item && item.inbox_id !== null && deleted.has(item.inbox_id)) ||
      ("prerequisite_ids" in item && item.prerequisite_ids?.some(id => deleted.has(id))) ||
      ("task_ids" in item && item.task_ids.some(id => deleted.has(id))) ||
      ("routine_id" in item && item.routine_id !== null && deleted.has(item.routine_id))));
}
export const inboxSchema = z.object({ id: uuid, raw_text: rawText, source: z.enum(["app", "capture"]),
  captured_at: instant, observed_at: instant.nullable(), status: z.enum(["open", "organized", "archived"]), version,
  task_id: uuid.nullable(), deleted_at: instant.nullable() }).strict();
export const taskSchema = z.object({ workday_condition: workdayCondition.nullable().optional(), id: uuid, title, state: z.enum(["unscheduled", "scheduled", "completed", "skipped", "cancelled", "missed"]),
  intended_on: dateOnly.nullable(), deadline, duration_minutes: minutes, preparation_minutes: minutes,
  planned_start: instant.nullable(), planned_end: instant.nullable(), priority: z.number().int().min(0).max(5), version,
  completed_at: instant.nullable(), routine_id: uuid.nullable(), occurrence_key: z.string().max(200).nullable(), inbox_id: uuid.nullable(), deleted_at: instant.nullable(), prerequisite_ids: taskIds.optional(),
}).strict().refine((value) => (value.planned_start === null) === (value.planned_end === null) && (!value.planned_start || value.planned_start < value.planned_end!), "Invalid plan interval")
  .refine((value) => (value.state === "completed") === (value.completed_at !== null), "Completion state mismatch")
  .refine((value) => (value.routine_id === null) === (value.occurrence_key === null), "Routine occurrence mismatch");
export const routineSchema = z.object({ id: uuid, title, kind: z.enum(["weekly", "after_completion"]), weekdays: z.array(z.number().int().min(0).max(6)).max(7),
  interval_days: z.number().int().min(1).max(3650), anchor_on: dateOnly, active: z.boolean(), version }).strict()
  .refine((value) => new Set(value.weekdays).size === value.weekdays.length && (value.kind !== "weekly" || value.weekdays.length > 0));
const counts = z.object({ today: version, overdue: version, carryover: version, inbox: version }).strict();
const placement = z.object({ task_id: uuid, start: instant, end: instant, preparation_minutes: z.number().int().min(0).max(1440) }).strict()
  .refine((value) => value.start < value.end);
const journal = z.object({ id: uuid, kind: z.string().max(100), at: instant, refs: z.array(z.string().max(250)).max(10000),
  before: z.record(z.string(), z.union([inboxSchema, taskSchema, routineSchema, procedureSchema, z.null()])),
  after_versions: z.record(z.string(), version), undone: z.boolean() }).strict();
const stateSchema = z.object({ receipt_mappings: z.array(receiptMappingSchema).max(10000).optional(), health: healthSchema.optional(), goals: goalsSchema.optional(), assistant: assistantStateSchema.optional(), receipts: z.array(receiptPortableSchema).max(200).optional(), work_schedule: workSchedule.optional(), lifestyle: lifestyleSchema.optional(), schema_version: z.literal(1), revision: version, timezone, inbox: z.array(inboxSchema).max(100000),
  tasks: z.array(taskSchema).max(100000), routines: z.array(routineSchema).max(10000), procedures: z.array(procedureSchema).max(100000).optional(), weekly_template: weeklyTemplate,
  day_overrides: z.array(dayOverride).max(3660), calendar_blocks: z.array(calendarBlock).max(10000),
  proposals: z.array(z.object({ id: uuid, input_revision: version, expires_at: instant, placements: z.array(placement).max(10000),
    reasons: z.array(z.string().max(10000)).max(10000), state: z.enum(["pending", "applied", "rejected"]) }).strict()).max(10000),
  notification_settings: notificationSettings,
  notification_deliveries: z.array(z.object({ id: z.string().max(250), local_date: dateOnly, timezone, slot_start: instant, slot_end: instant,
    count_local_date: dateOnly, count_timezone: timezone, state: z.enum(["pending", "sent", "failed", "skipped_empty"]), counts,
    sent_at: instant.nullable(), detail: z.string().max(10000).nullable() }).strict()).max(100000),
  journal: z.array(journal).max(100), reflections: z.array(z.object({ id: uuid, date: dateOnly, helpful: z.string().refine((value) => [...value].length <= 10000), burden: z.number().int().min(1).max(5).nullable() }).strict()).max(100000),
  deleted_ids: z.array(uuid).max(100000), suppress_notifications_on: dateOnly.nullable(), lifestyle_revision: version.optional(), data_reset_revision: version.optional(),
}).strict();
const bundleSchema = z.object({ schema_version: z.literal(1), exported_at: instant, state: stateSchema,
  manifest: z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), inbox_count: version, task_count: version }).strict(),
}).strict();

/** Export exactly the portable public schema, never credentials, operation receipts, or webhook secrets. */
export function portableState(state: AppState, originals: ReadonlyMap<string, ReceiptOriginalBlob> = new Map()): ExportBundle["state"] {
  const { receipts, ...rest } = state;
  const copy = structuredClone(rest) as AppState; ensureLifestyle(copy); ensureDependencies(copy);
  // Concurrency boundaries are local; restore always assigns new ones.
  const { credentials: _credentials, operations: _operations, lifestyle_revision: _lifestyleRevision, data_reset_revision: _dataResetRevision, ...portable } = copy;
  const deleted = new Set([...portable.deleted_ids, ...[...portable.inbox, ...portable.tasks, ...portable.procedures].filter((item) => item.deleted_at).map((item) => item.id)]);
  assistantTombstones(portable as AppState, deleted, true);
  portable.inbox = portable.inbox.filter((item) => !item.deleted_at && !deleted.has(item.id));
  portable.tasks = portable.tasks.filter((item) => !item.deleted_at && !deleted.has(item.id));
  portable.procedures = portable.procedures.filter((item) => !item.deleted_at && !deleted.has(item.id));
  for (const task of portable.tasks) task.prerequisite_ids = (task.prerequisite_ids ?? []).filter(id => !deleted.has(id));
  for (const item of portable.procedures) item.task_ids = item.task_ids.filter(id => !deleted.has(id));
  const inboxIds = new Set(portable.inbox.map((item) => item.id)), taskIds = new Set(portable.tasks.map((item) => item.id));
  for (const item of portable.inbox) if (item.task_id && !taskIds.has(item.task_id)) { item.task_id = null; if (item.status === "organized") item.status = "open"; }
  for (const task of portable.tasks) if (task.inbox_id && !inboxIds.has(task.inbox_id)) task.inbox_id = null;
  receiptMappingTombstones(portable, deleted);
  goalTombstones(portable, deleted);
  subscriptionTombstones(portable.lifestyle, deleted);
  healthTombstones(portable.health, deleted);
  portable.journal = portable.journal.filter((entry) => !journalReferencesDeleted(entry, deleted));
  portable.proposals = portable.proposals.filter((proposal) => !proposalReferencesDeleted(proposal, deleted) && proposal.placements.every((item) => taskIds.has(item.task_id)));
  portable.notification_settings.webhook_url = null;
  // An export is disabled for external sends and requires explicit reconfiguration after import.
  portable.notification_settings.enabled = false;
  portable.notification_settings.channel = "local_preview";
  // Originals are stored outside the state row; a backup embeds them so it stays self-contained.
  const portableReceipts = (receipts ?? []).filter(r => !deleted.has(r.id)).map(r => {
    const blob = originals.get(r.original.sha256);
    if (!blob) throw new DomainError("receipt_original_missing", "レシート原本を読み込めないため出力を中止しました。");
    return { ...structuredClone(r), original: { ...r.original, base64: Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength).toString("base64") },
      job: null, status: r.status === "processing" ? "failed" as const : r.status, error: r.status === "processing" ? "解析中に出力しました。再試行または手入力を選んでください。" : r.error };
  });
  return { ...portable, receipts: portableReceipts };
}
export function makeExport(state: AppState, now: Date, originals: ReadonlyMap<string, ReceiptOriginalBlob> = new Map()): ExportBundle {
  const portable = portableState(state, originals);
  return { schema_version: 1, exported_at: now.toISOString(), state: portable,
    manifest: { sha256: digest(portable), inbox_count: portable.inbox.length, task_count: portable.tasks.length } };
}
export function validateExport(value: unknown): ExportBundle {
  const parsed = bundleSchema.safeParse(value);
  if (!parsed.success) throw new DomainError("invalid_backup", "バックアップの形式が不正です");
  const bundle = parsed.data;
  if (bundle.manifest.sha256 !== digest(bundle.state) || bundle.manifest.inbox_count !== bundle.state.inbox.length || bundle.manifest.task_count !== bundle.state.tasks.length)
    throw new DomainError("invalid_backup", "バックアップのハッシュまたは件数が一致しません");
  const state = { ...bundle.state, health: bundle.state.health ?? emptyHealth(), work_schedule: bundle.state.work_schedule ?? emptyWorkSchedule(), lifestyle: bundle.state.lifestyle ?? emptyLifestyle(), procedures: bundle.state.procedures ?? [] };
  for (const task of state.tasks) task.prerequisite_ids ??= [];
  try { validateDependencies(state); }
  catch (error) { if (error instanceof DomainError) throw new DomainError("invalid_backup", `バックアップの前提・手続き参照が不正です: ${error.message}`); throw error; }
  try { validateGoals(state); } catch { throw new DomainError("invalid_backup", "目標や管理の参照が不正です"); }
  validateReceiptMappings(state);
  normalizeMealExpenses(state.lifestyle);
  normalizeNutrition(state.lifestyle);
  normalizeInventory(state.lifestyle);
  normalizeFinance(state.lifestyle);
  normalizePayments(state.lifestyle);
  normalizeSubscriptions(state.lifestyle);
  validateSubscriptionTasks(state, true);
  validateLifestyle(state.lifestyle);
  validateHealth(state.health);
  validateReceipts(portableReceiptMetadata(state.receipts ?? []).receipts);
  for (const collection of [state.inbox, state.tasks, state.routines, state.procedures, state.proposals, state.journal, state.reflections, state.calendar_blocks, state.notification_deliveries]) {
    if (new Set(collection.map((item) => item.id)).size !== collection.length) throw new DomainError("invalid_backup", "バックアップのIDが重複しています");
  }
  // Tombstones are one shared ID set, so IDs must be unique across domain and lifestyle collections too.
  const life = state.lifestyle;
  const lifestyleIds = ([life.meals, life.products, life.stock_events, life.expenses, life.shopping, life.cooking, life.accounts, life.meal_templates, life.meal_tradeoffs,
    life.replenishment_rules, life.meal_proposals, life.meal_preparations, life.payment_plans, life.payment_matches, life.subscriptions, (life.subscriptions ?? []).flatMap(s => [{ id: s.cycle.id }, ...s.events, ...s.previous_cycles.map(c => ({ id: c.cycle.id }))])] as ({ id: string }[] | null | undefined)[]).flatMap((items) => (items ?? []).map((item) => item.id));
  const entityIds = [...state.inbox, ...state.tasks, ...state.routines, ...state.procedures, ...(state.receipts ?? []), ...(state.assistant?.messages ?? [])].map((item) => item.id).concat(lifestyleIds, [...(state.health?.records ?? []), ...(state.health?.plans ?? []), ...(state.health?.results ?? [])].map(x=>x.id), (state.goals?.goals ?? []).flatMap(g=>[g.id,...g.milestones.map(m=>m.id)]), (state.goals?.management ?? []).map(m=>m.id));
  if (new Set(entityIds).size !== entityIds.length) throw new DomainError("invalid_backup", "異なる項目でIDが重複しています");
  if (new Set(state.day_overrides.map((item) => item.date)).size !== state.day_overrides.length) throw new DomainError("invalid_backup", "日別設定が重複しています");
  const inboxById = new Map(state.inbox.map((item) => [item.id, item]));
  const taskById = new Map(state.tasks.map((item) => [item.id, item]));
  const routineIds = new Set(state.routines.map((item) => item.id));
  const occurrences = new Set<string>();
  for (const item of state.inbox) if ((item.status === "organized" && item.task_id === null) || (item.task_id && taskById.get(item.task_id)?.inbox_id !== item.id)) throw new DomainError("invalid_backup", "メモのリンクが不正です");
  for (const task of state.tasks) {
    if (task.inbox_id && inboxById.get(task.inbox_id)?.task_id !== task.id) throw new DomainError("invalid_backup", "タスクのリンクが不正です");
    if (task.routine_id) {
      if (!routineIds.has(task.routine_id)) throw new DomainError("invalid_backup", "参照先のルーティンがありません");
      const key = `${task.routine_id}:${task.occurrence_key}`;
      if (occurrences.has(key)) throw new DomainError("invalid_backup", "ルーティンの回が重複しています");
      occurrences.add(key);
    }
    // Existing intended dates retain their identity when the display timezone changes.
  }
  for (const proposal of state.proposals) if (new Set(proposal.placements.map((item) => item.task_id)).size !== proposal.placements.length || proposal.placements.some((item) => !taskById.has(item.task_id))) throw new DomainError("invalid_backup", "提案の参照先が不正です");
  for (const routine of state.routines) if (routine.kind === "after_completion" && state.tasks.filter((task) => task.routine_id === routine.id && !task.deleted_at && (task.state === "unscheduled" || task.state === "scheduled")).length > 1)
    throw new DomainError("invalid_backup", "完了後ルーティンの未完了の回が重複しています");
  for (const entry of state.journal) {
    if (new Set(entry.refs).size !== entry.refs.length || Object.keys(entry.before).length !== entry.refs.length || Object.keys(entry.after_versions).length !== entry.refs.length)
      throw new DomainError("invalid_backup", "操作履歴の参照先が不正です");
    for (const ref of entry.refs) {
      const [kind, id, extra] = ref.split(":"), prior = entry.before[ref];
      const schema = kind === "inbox" ? inboxSchema : kind === "task" ? taskSchema : kind === "routine" ? routineSchema : kind === "procedure" ? procedureSchema : null;
      if (extra !== undefined || !schema || !uuid.safeParse(id).success || !(ref in entry.before) || !(ref in entry.after_versions) ||
        (prior !== null && (prior.id !== id || !schema.safeParse(prior).success))) throw new DomainError("invalid_backup", "操作履歴の項目が不正です");
    }
  }
  return { ...bundle, state };
}
