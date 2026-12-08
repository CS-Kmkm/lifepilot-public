import { settingsRecoveryRows, validateSettingsRecovery } from "./settings-schema";
import { productLifecycleRecoveryRows, productLifecycleRecoveryTables, validateProductLifecycleRecovery } from "./product-lifecycle-schema";
import { purchaseReplacementRow, validatePurchaseReplacements } from "./purchase-reconciliation-schema";
import { ingestionRecoveryRows, ingestionRecoveryTables, validateIngestionRecovery } from "./ingestion-schema";
import { aiContextRecoveryRows, aiContextRecoveryTables, validateAiContextRecovery } from "./ai-context-schema";
import { routineScheduleRecoveryRows, routineScheduleRecoveryTables, validateRoutineScheduleRecovery } from "./routine-schedules";
import { householdConsumptionRecoveryRows, householdConsumptionRecoveryTables, validateHouseholdConsumptionRecovery } from "./household-consumption-schema";
import { foodRecoveryRows, foodRecoveryTables, validateFoodRecovery } from "./food-schema";
import { financeRecoveryRows, financeRecoveryTables, validateFinanceRecovery } from "./finance-schema";
import { wardrobeRecoveryRows, wardrobeRecoveryTables, validateWardrobeRecovery } from "./wardrobe-schema";
import { workLearningRecoveryRows, workLearningRecoveryTables, validateWorkLearningRecovery } from "./work-learning-schema";
import { exerciseRecoveryRows, exerciseRecoveryTables, validateExerciseRecovery } from "./exercise-schema";
import { healthRecoveryRows, healthRecoveryTables, validateHealthRecovery } from "./health-schema";
import { advancedPlanningRecoveryRows, advancedPlanningRecoveryTables, validateAdvancedPlanningRecovery } from "./advanced-planning-schema";
import { z } from "zod";
import type { Lp2Store } from "./types";
import { DomainError } from "../contracts/domain";
import { detailTypes, quantityToScaled } from "./schema";
import { canonicalTimezone, checkLocalDate, maximumDurationMinutes, maximumInstant, maximumIntervalMinutes, minimumInstant, minuteMs } from "./time";
import { activityKinds, maximumActivityTitleLength, maximumLinkedSchedules } from "./types";
import { planningRecoveryRows, planningRecoveryTables, validatePlanningRecovery } from "./planning-schema";
import { householdRecoveryRows, householdRecoveryTables, validateHouseholdRecovery } from "./household-schema";
import { inventoryRecoveryRows, inventoryRecoveryTables, movementRecoveryRow, stockEffect, validateInventoryRecovery } from "./inventory-schema";

const id = z.uuid().transform(value => value.toLowerCase());
const owner_id = z.string().min(1);
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const quantity = z.number().refine(value => quantityToScaled(value) !== null, "Quantity exceeds supported range or six decimal places");
const base = { owner_id, id };
type RecordType = (typeof detailTypes)[keyof typeof detailTypes];
const recordTypes = Object.values(detailTypes) as [RecordType, ...RecordType[]];
const activityTitle = z.string().refine(v => v.length > 0 && v === v.trim() && [...v].length <= maximumActivityTitleLength);
/** Same rules as the interval columns: whole minutes, supported range, end after start, at most 31 days, resolvable zone kept verbatim. */
function validTime(row: { time_kind: string; start_at: string | null; end_at: string | null; timezone: string | null; local_date: string | null }) {
  try {
    if (row.time_kind !== "interval") { checkLocalDate(row.local_date!); return true; }
    const start = Date.parse(row.start_at!) / minuteMs, end = Date.parse(row.end_at!) / minuteMs;
    canonicalTimezone(row.timezone!);
    return Number.isInteger(start) && Number.isInteger(end) && start >= minimumInstant && end <= maximumInstant && end > start && end - start <= maximumIntervalMinutes;
  } catch { return false; }
}
const timedShape = (row: { start_at: string | null; end_at: string | null; timezone: string | null }) => row.start_at !== null && row.end_at !== null && row.timezone !== null;
const untimedShape = (row: { start_at: string | null; end_at: string | null; timezone: string | null }) => row.start_at === null && row.end_at === null && row.timezone === null;
const activityRow = z.strictObject({ ...base, title: activityTitle.nullable(), activity_kind: z.enum(activityKinds), time_kind: z.enum(["interval", "duration", "unknown"]),
  start_at: timestamp.nullable(), end_at: timestamp.nullable(), timezone: z.string().nullable(), local_date: date.nullable(), duration_minutes: z.number().int().min(1).max(maximumDurationMinutes).nullable() }).superRefine((row, context) => {
  const shaped = row.time_kind === "interval" ? timedShape(row) && row.local_date === null && row.duration_minutes === null
    : row.time_kind === "duration" ? untimedShape(row) && row.local_date !== null && row.duration_minutes !== null : untimedShape(row) && row.local_date !== null && row.duration_minutes === null;
  if (!shaped || (row.activity_kind === "bed_interval" && row.time_kind !== "interval") || (row.activity_kind === "generic" && row.title === null) || !validTime(row)) context.addIssue({ code: "custom", message: "Activity time shape, range or timezone is invalid" });
});
const scheduleRow = z.strictObject({ ...base, title: activityTitle, time_kind: z.enum(["interval", "date"]),
  start_at: timestamp.nullable(), end_at: timestamp.nullable(), timezone: z.string().nullable(), local_date: date.nullable(), estimated_minutes: z.number().int().min(1).max(maximumDurationMinutes).nullable(),
  occupancy: z.enum(["reserved", "background", "protected"]) }).superRefine((row, context) => {
  const shaped = row.time_kind === "interval" ? timedShape(row) && row.local_date === null && row.estimated_minutes === null : untimedShape(row) && row.local_date !== null;
  // A work background or protected slot holds no estimate.
  if (!shaped || !validTime(row) || (row.occupancy !== "reserved" && row.estimated_minutes !== null)) context.addIssue({ code: "custom", message: "Schedule time shape, range or timezone is invalid" });
});
const rowSchemas = {
  records: z.strictObject({ ...base, record_type: z.enum(recordTypes), revision: z.number().int().positive().max(2147483647), status: z.enum(["active", "cancelled", "deleted"]), certainty: z.enum(["unknown", "estimated", "observed", "user_confirmed"]), source_item_id: id.nullable(), created_at: timestamp, updated_at: timestamp }),
  products: z.strictObject({ ...base, name: z.string(), unit: z.string(), product_kind: z.enum(["material", "prepared", "durable"]) }),
  purchases: z.strictObject({ ...base, title: z.string(), purchased_on: date.nullable() }),
  purchase_lines: z.strictObject({ ...base, purchase_id: id, product_id: id, quantity: quantity.refine(value => value > 0).nullable(), amount, stock_effect: stockEffect }),
  stock_movements: movementRecoveryRow,
  accounts: z.strictObject({ ...base, name: z.string() }),
  transactions: z.strictObject({ ...base, purchase_id: id.nullable(), account_id: id.nullable(), kind: z.enum(["income", "expense", "refund", "transfer"]), amount, refund_of: id.nullable() }),
  allocations: z.strictObject({ ...base, transaction_id: id, purchase_line_id: id, amount, refund_of_allocation_id: id.nullable() }),
  domain_assignments: z.strictObject({ owner_id, record_id: id, domain: z.enum(["food", "sleep", "exercise", "household", "wardrobe", "work", "learning"]), basis: z.enum(["user", "explicit_context", "confirmed_relation", "rule_candidate"]), confirmed: z.boolean() }),
  operations: z.strictObject({ owner_id, operation_key: z.string().min(1), request_hash: z.string(), result: z.json() }),
  source_connections: z.strictObject({ ...base, name: z.string(), authorized: z.boolean(), auto_apply: z.boolean(), external_send: z.boolean() }),
  source_items: z.strictObject({ ...base, connection_id: id, external_id: z.string().nullable(), source_revision: z.string().nullable(), content_hash: z.string(), raw_text: z.string(), state: z.enum(["received", "parsed", "needs_review", "ready", "applied", "reconciled", "rejected", "failed"]) }),
  coverage: z.strictObject({ ...base, connection_id: id, data_type: z.string(), from_date: date, to_date: date, state: z.enum(["unconnected", "success", "partial", "failed", "stopped"]),
    timezone: z.string().min(1).max(64).nullable(), source_label: z.string().max(200).refine(v => v.trim().length > 0).nullable(), sample_count: z.number().int().min(0).max(2147483647).nullable() }),
  activities: activityRow,
  schedules: scheduleRow,
  schedule_activity_links: z.strictObject({ owner_id, activity_id: id, schedule_id: id }),
  ...planningRecoveryRows, ...advancedPlanningRecoveryRows, ...healthRecoveryRows, ...exerciseRecoveryRows, ...workLearningRecoveryRows, ...wardrobeRecoveryRows, ...householdRecoveryRows, ...inventoryRecoveryRows, ...foodRecoveryRows, ...householdConsumptionRecoveryRows, ...financeRecoveryRows,
  purchase_line_replacements: purchaseReplacementRow, ...ingestionRecoveryRows, ...aiContextRecoveryRows, ...routineScheduleRecoveryRows, ...productLifecycleRecoveryRows, ...settingsRecoveryRows,
};
const currentTables = {
  purchase_line_replacements: rowSchemas.purchase_line_replacements.array(),
  ...Object.fromEntries(Object.entries(ingestionRecoveryRows).map(([key, schema]) => [key, schema.array()])) as { [K in keyof typeof ingestionRecoveryRows]: z.ZodArray<(typeof ingestionRecoveryRows)[K]> },
  ...Object.fromEntries(Object.entries(aiContextRecoveryRows).map(([key, schema]) => [key, schema.array()])) as { [K in keyof typeof aiContextRecoveryRows]: z.ZodArray<(typeof aiContextRecoveryRows)[K]> },
  ...Object.fromEntries(Object.entries(routineScheduleRecoveryRows).map(([key, schema]) => [key, schema.array()])) as { [K in keyof typeof routineScheduleRecoveryRows]: z.ZodArray<(typeof routineScheduleRecoveryRows)[K]> },
  product_lifecycle: rowSchemas.product_lifecycle.array(), product_lifecycle_history: rowSchemas.product_lifecycle_history.array(),
  owner_settings: rowSchemas.owner_settings.array().max(1),
  ...Object.fromEntries(Object.entries(financeRecoveryRows).map(([key, schema]) => [key, schema.array()])) as { [K in keyof typeof financeRecoveryRows]: z.ZodArray<(typeof financeRecoveryRows)[K]> },
  household_consumptions: rowSchemas.household_consumptions.array(),
  food_entries: rowSchemas.food_entries.array(), food_versions: rowSchemas.food_versions.array(), food_parts: rowSchemas.food_parts.array(), food_nutrition: rowSchemas.food_nutrition.array(),
  ...Object.fromEntries(Object.entries(wardrobeRecoveryRows).map(([key, schema]) => [key, schema.array()])) as { [K in keyof typeof wardrobeRecoveryRows]: z.ZodArray<(typeof wardrobeRecoveryRows)[K]> },
  ...Object.fromEntries(Object.entries(householdRecoveryRows).map(([key, schema]) => [key, schema.array()])) as { [K in keyof typeof householdRecoveryRows]: z.ZodArray<(typeof householdRecoveryRows)[K]> },
  work_sessions: rowSchemas.work_sessions.array(), learning_materials: rowSchemas.learning_materials.array(), material_purchase_links: rowSchemas.material_purchase_links.array(), learning_sessions: rowSchemas.learning_sessions.array(),
  records: rowSchemas.records.array(), products: rowSchemas.products.array(), purchases: rowSchemas.purchases.array(),
  purchase_lines: rowSchemas.purchase_lines.array(), stock_movements: rowSchemas.stock_movements.array(),
  accounts: rowSchemas.accounts.array(), transactions: rowSchemas.transactions.array(), allocations: rowSchemas.allocations.array(),
  domain_assignments: rowSchemas.domain_assignments.array(), operations: rowSchemas.operations.array(),
  source_connections: rowSchemas.source_connections.array(), source_items: rowSchemas.source_items.array(), coverage: rowSchemas.coverage.array(),
  activities: rowSchemas.activities.array(), schedules: rowSchemas.schedules.array(), schedule_activity_links: rowSchemas.schedule_activity_links.array(),
  exercise_menus: rowSchemas.exercise_menus.array(),
  exercise_menu_items: rowSchemas.exercise_menu_items.array(),
  exercise_entries: rowSchemas.exercise_entries.array(),
  exercise_entry_items: rowSchemas.exercise_entry_items.array(),
  sleep_observations: rowSchemas.sleep_observations.array(), health_measurements: rowSchemas.health_measurements.array(),
  goals: rowSchemas.goals.array(),
  goal_progress: rowSchemas.goal_progress.array(),
  goal_milestones: rowSchemas.goal_milestones.array(),
  goal_task_links: rowSchemas.goal_task_links.array(),
  procedures: rowSchemas.procedures.array(),
  procedure_steps: rowSchemas.procedure_steps.array(),
  procedure_deadlines: rowSchemas.procedure_deadlines.array(),
  contexts: rowSchemas.contexts.array(),
  routines: rowSchemas.routines.array(),
  routine_weekdays: rowSchemas.routine_weekdays.array(),
  tasks: rowSchemas.tasks.array(),
  task_deadlines: rowSchemas.task_deadlines.array(),
  task_dependencies: rowSchemas.task_dependencies.array(),
  task_activity_links: rowSchemas.task_activity_links.array(),
  task_schedule_links: rowSchemas.task_schedule_links.array(),
  context_record_links: rowSchemas.context_record_links.array(),
  inventory_states: rowSchemas.inventory_states.array(), stock_observations: rowSchemas.stock_observations.array(),
};
export const exportFormatVersion = 30;
const currentBundleSchema = z.strictObject({ schema_version: z.literal(exportFormatVersion), source_owner: owner_id, exported_at: timestamp,
  tables: z.strictObject(currentTables) });
// Fresh schema only: never silently drop specialist facts from an earlier bundle.
export const recoveryBundleSchema = currentBundleSchema;
export type Lp2Export = z.infer<typeof currentBundleSchema>;
// Dependency ordering is fixed here, never taken from untrusted export keys.
const tables = ["records", "owner_settings", "products", "purchases", "purchase_lines", "purchase_line_replacements", "stock_movements", "accounts", "transactions", "allocations", "domain_assignments", "operations", "source_connections", "source_items", "coverage", "activities", "schedules", "schedule_activity_links", ...planningRecoveryTables, ...advancedPlanningRecoveryTables, ...healthRecoveryTables, ...exerciseRecoveryTables, ...workLearningRecoveryTables, ...wardrobeRecoveryTables, ...householdRecoveryTables, ...inventoryRecoveryTables, ...foodRecoveryTables, ...householdConsumptionRecoveryTables, ...financeRecoveryTables, ...productLifecycleRecoveryTables, ...ingestionRecoveryTables, ...aiContextRecoveryTables, ...routineScheduleRecoveryTables] as const;

function validateFacts(bundle: Lp2Export) {
  const invalid = (): never => { throw new DomainError("invalid_recovery_facts", "復元データの記録・関係・状態に不整合があります。", 422); };
  const noNul = (value: unknown): void => {
    if (typeof value === "string" && value.includes("\0")) invalid();
    if (Array.isArray(value)) value.forEach(noNul);
    else if (value && typeof value === "object") Object.entries(value).forEach(([key, child]) => { noNul(key); noNul(child); });
  };
  noNul(bundle);
  const registry = new Map(bundle.tables.records.map(row => [row.id, row]));
  if (registry.size !== bundle.tables.records.length) invalid();
  const detailed = new Set<string>();
  for (const [table, type] of Object.entries(detailTypes) as [keyof typeof detailTypes, string][]) {
    for (const row of bundle.tables[table]) {
      if (detailed.has(row.id) || registry.get(row.id)?.record_type !== type) invalid();
      detailed.add(row.id);
    }
  }
  if (detailed.size !== registry.size) invalid();
  const active = (key: string) => registry.get(key)?.status === "active";
  const parent = (child: string, key: string | null) => { if (active(child) && key !== null && !active(key)) invalid(); };
  const transactions = new Map(bundle.tables.transactions.map(row => [row.id, row]));
  for (const row of bundle.tables.purchase_lines) { parent(row.id, row.purchase_id); parent(row.id, row.product_id); }
  const products = new Map(bundle.tables.products.map(row => [row.id, row]));
  // No lifetime balance rule: a signed recorded change may be negative. Anchors and return proofs are
  // historical links, so a cancelled target is kept evidence, not an inactive parent.
  for (const row of bundle.tables.stock_movements) {
    parent(row.id, row.product_id); parent(row.id, row.purchase_line_id);
    if (products.get(row.product_id)?.product_kind === "durable") invalid();
  }
  for (const row of bundle.tables.transactions) {
    parent(row.id, row.purchase_id); parent(row.id, row.account_id); parent(row.id, row.refund_of);
    if (active(row.id) && row.kind === "refund" && transactions.get(row.refund_of ?? "")?.kind !== "expense") invalid();
  }
  for (const row of bundle.tables.allocations) { parent(row.id, row.transaction_id); parent(row.id, row.purchase_line_id); parent(row.id, row.refund_of_allocation_id); }
  for (const row of bundle.tables.source_items) parent(row.id, row.connection_id);
  for (const row of bundle.tables.coverage) parent(row.id, row.connection_id);
  // Activities are only active or cancelled; an active bed interval is a sleep record by definition.
  if (bundle.tables.activities.some(row => !["active", "cancelled"].includes(registry.get(row.id)?.status ?? ""))) invalid();
  const sleep = new Set(bundle.tables.domain_assignments.filter(row => row.domain === "sleep" && row.confirmed).map(row => row.record_id));
  for (const row of bundle.tables.activities) if (active(row.id) && row.activity_kind === "bed_interval" && !sleep.has(row.id)) invalid();
  if (bundle.tables.schedules.some(row => !["active", "cancelled"].includes(registry.get(row.id)?.status ?? ""))) invalid();
  // Links join an Activity to a Schedule of the same bundle, once per pair and at most 20 per Activity;
  // a link to a cancelled plan or from a cancelled actual is a kept fact.
  const pairs = new Set<string>(), perActivity = new Map<string, number>();
  for (const row of bundle.tables.schedule_activity_links) {
    if (registry.get(row.activity_id)?.record_type !== "activity" || registry.get(row.schedule_id)?.record_type !== "schedule" || pairs.has(`${row.activity_id}/${row.schedule_id}`)) invalid();
    pairs.add(`${row.activity_id}/${row.schedule_id}`);
    perActivity.set(row.activity_id, (perActivity.get(row.activity_id) ?? 0) + 1);
  }
  if ([...perActivity.values()].some(count => count > maximumLinkedSchedules)) invalid();
  // A work background or protected slot reserves no time: no actual, Task, food plan or exercise plan refers to it.
  const background = new Set(bundle.tables.schedules.filter(row => row.occupancy !== "reserved").map(row => row.id));
  if ([...bundle.tables.schedule_activity_links, ...bundle.tables.task_schedule_links, ...bundle.tables.food_entries, ...bundle.tables.exercise_entries].some(row => row.schedule_id !== null && background.has(row.schedule_id))) invalid();
  validatePlanningRecovery(bundle.tables);
  validateAdvancedPlanningRecovery(bundle.tables);
  validateHealthRecovery(bundle.tables);
  validateExerciseRecovery(bundle.tables);
  validateWorkLearningRecovery(bundle.tables);
  validateWardrobeRecovery(bundle.tables);
  validateHouseholdRecovery(bundle.tables);
  validateInventoryRecovery(bundle.tables);
  validateFoodRecovery(bundle.tables);
  validateHouseholdConsumptionRecovery(bundle.tables);
  validateFinanceRecovery(bundle.tables);
  validatePurchaseReplacements(bundle.tables);
  validateProductLifecycleRecovery(bundle.tables);
  validateIngestionRecovery(bundle.tables);
  validateAiContextRecovery(bundle.tables);
  validateRoutineScheduleRecovery(bundle.tables);
  validateSettingsRecovery(bundle.tables);
}

export async function exportLp2(store: Lp2Store, owner: string): Promise<Lp2Export> {
  // One read snapshot keeps every table of the bundle consistent with the others.
  return store.read(owner, async tx => {
    const exported: Record<string, unknown> = {};
    for (const table of tables) {
      // Records of types outside this format (diary permissions, sources and jobs) are not recovery facts.
      const onlyRecoveryTypes = table === "records";
      const result = await tx.query<{ row: unknown }>(`SELECT row_to_json(t) AS row FROM lp2.${table} t WHERE owner_id=$1${onlyRecoveryTypes ? " AND record_type = ANY($2::text[])" : ""} ORDER BY ${table === "operations" ? "operation_key" : table === "domain_assignments" ? "record_id,domain" : table === "schedule_activity_links" ? "activity_id,schedule_id" : table === "owned_items" ? "id" : Object.keys(rowSchemas[table].shape).filter(column => column !== "owner_id").join(",")}`, onlyRecoveryTypes ? [owner, recordTypes] : [owner]);
      exported[table] = result.rows.map(value => value.row);
    }
    return currentBundleSchema.parse({ schema_version: exportFormatVersion, source_owner: owner, exported_at: new Date().toISOString(), tables: exported });
  });
}

export async function restoreLp2(store: Lp2Store, owner: string, input: unknown, confirmedSourceOwner: string) {
  const parsed = recoveryBundleSchema.safeParse(input);
  if (!parsed.success) throw new DomainError("invalid_recovery_bundle", "復元形式・版・値を確認してください。", 422);
  const bundle = parsed.data;
  validateFacts(bundle);
  if (confirmedSourceOwner !== bundle.source_owner) throw new DomainError("invalid_owner_mapping", "復元元の所有者との対応を確認してください。", 422);
  for (const table of tables) {
    for (const row of bundle.tables[table]) {
      if (row.owner_id !== bundle.source_owner) throw new DomainError("invalid_recovery_owner", "復元データに別の所有者の記録が含まれています。", 422);
    }
  }
  try { return await store.transact(owner, async tx => {
    for (const table of tables) {
      const existing = await tx.query(`SELECT 1 FROM lp2.${table} WHERE owner_id=$1 LIMIT 1`, [owner]);
      if (existing.rows.length) throw new DomainError("restore_target_not_empty", "復元先には既存データがあります。空の所有者領域を指定してください。", 409);
    }
    // Validated history is inserted as it stood, not as new facts of this transaction: the inventory write
    // context admits it for this empty owner only, until COMMIT or ROLLBACK. Static rules still run at commit.
    await tx.query("SELECT lp2.enable_inventory_restore($1)", [owner]);
    // All same-owner FKs, including provenance and refund references, are checked at commit.
    await tx.query("SET CONSTRAINTS ALL DEFERRED");
    let recordCount = 0;
    for (const table of tables) {
      for (const original of bundle.tables[table]) {
        const row: Record<string, unknown> = { ...original, owner_id: owner };
        // Restored permissions and automation always start stopped: external AI, source authorization and rules need a new explicit decision.
        if (table === "source_connections") Object.assign(row, { authorized: false, auto_apply: false, external_send: false });
        if (table === "source_rules") row.enabled = false;
        // #103: a restored AI permission is revoked and its Contexts stopped; using AI again needs a new grant.
        if (table === "records" && row.record_type === "ai_permission") row.status = "cancelled";
        // #182: and no claim of the worker survives it; the answers, worker status, credentials and reports are never in a bundle.
        if (table === "ai_contexts") Object.assign(row, { state: "revoked", claim_token: null, claimed_at: null, lease_expires_at: null });
        if (table === "owner_settings") row.config = { ...(row.config as Record<string, unknown>), external_ai_health: false, external_ai_work: false };
        const columns = Object.keys(rowSchemas[table].shape);
        await tx.query(`INSERT INTO lp2.${table} (${columns.join(",")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(",")})`, columns.map(column => ["result", "candidate", "config"].includes(column) ? JSON.stringify(row[column]) : row[column]));
        if (table === "records") recordCount++;
      }
    }
    return { owner_id: owner, record_count: recordCount };
  }); } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && /^(22|23)/.test(error.code)) {
      throw new DomainError("invalid_recovery_relations", "復元データの参照・金額・数量を確認してください。", 422);
    }
    throw error;
  }
}
