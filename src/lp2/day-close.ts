import { z } from "zod";
import { dayCloseActions, dayCloseChangeFields, dayCloseRefTypes, dayCloseWindowDays, type DayCloseChanges, type DayCloseItem, type DayCloseResult, type DayCloseView, type EstimatedRow } from "../contracts/lp2-day-close";
import { Lp2ActivityService } from "./activity";
import { bumpPlanning, planningRef } from "./contexts";
import { clockAt, estimatedDayInTransaction, occurrencePlansInTransaction, type EstimationClock } from "./estimated-actuals";
import { Lp2FoodService } from "./food";
import { Lp2HouseholdService } from "./household";
import { fail, operationKey, parse, requestLabels, runCommand, text, uuid } from "./kernel";
import { Lp2ScheduleService } from "./schedule";
import { Lp2TaskService } from "./tasks";
import { addDays, canonicalTimezone, checkLocalDate, dayWindows, maximumDurationMinutes, minuteMs } from "./time";
import type { Domain, Lp2Store, RecordRef, SqlConnection } from "./types";

/**
 * The day close (#217, #231 B10): one explicit confirmation of a day's estimated actuals. Every chosen row is applied
 * through the canonical Commands' in-transaction writers inside ONE owner transaction under one operation key, so a
 * refusal of any row leaves nothing written and a resend of the same key replays the stored result (no second actual,
 * no second stock movement). Food stock changes only here, when a meal plan is confirmed; an estimate never changes it.
 * Everything written stays correctable and cancellable through the ordinary Commands afterwards.
 */
// Request-hash label of the day close, registered in kernel requestLabels and persisted with each operation: never change it.
const dayCloseLabel = requestLabels["day.close"];
/** Rows in one close; a day has far fewer elapsed plans and occurrences. */
export const maximumDayCloseItems = 200;
const changesSchema = z.strictObject({ title: text(500).optional(), duration_minutes: z.number().int().min(1).max(maximumDurationMinutes).optional(), note: z.string().max(10000).refine(v => !v.includes("\u0000")).optional() });
const itemSchema = z.strictObject({ ref_type: z.enum(dayCloseRefTypes), ref_id: uuid, revision: z.number().int().positive(), action: z.enum(dayCloseActions), changes: changesSchema.optional() });
export const dayCloseRequestSchema = z.strictObject({ operation_key: operationKey, date: z.string().max(10), tz: z.string().max(64), items: z.array(itemSchema).min(1).max(maximumDayCloseItems) });
export const dayCloseQuerySchema = z.strictObject({ date: z.string().max(10).optional(), tz: z.string().max(64) });
export const reviewHref = "/records/review";

const iso = (minute: number) => new Date(minute * minuteMs).toISOString();
const invalid = (message: string) => fail("invalid_input", message, 422);
/** The window of days the close asks about: today and the 7 days before it. */
const windowOf = (clock: EstimationClock) => ({ from: addDays(clock.today, -dayCloseWindowDays), to: clock.today });

interface PlanVersion { title: string; note: string; occurred_on: string; recipe_id: string | null; recipe_revision: number | null }
interface PlanPart { role: "ingredient" | "output" | "stock_intake" | "external"; product_id: string | null; quantity: string | null; unit: string | null; description: string }

/** 変更 must name at least one field the row's source allows and that differs from the estimate; the others name none. */
function checkItem(item: DayCloseItem, row: EstimatedRow) {
  if (item.revision !== row.ref.revision) fail("revision_conflict", "推定のもとになった記録が更新されています。この日を読み込み直してください。");
  if (!row.actions.includes(item.action)) invalid("この行では選べない操作です。");
  const named = Object.keys(item.changes ?? {}) as (keyof DayCloseChanges)[];
  if (item.action !== "modified") { if (named.length) invalid("変更の内容は「変更」を選んだ行だけに指定できます。"); return; }
  if (!named.length) invalid("変更する内容を入力してください。");
  if (named.some(field => !dayCloseChangeFields[row.source].includes(field))) invalid("この行では変えられない項目が含まれています。");
}

/**
 * A cooking or intake carrying out the meal plan, from the plan's current content as the food screen's fromPlan builds
 * it: stock lines go back to an unresolved position, and a plan with nothing to eat records what it names as eaten.
 */
async function mealContent(tx: SqlConnection, owner: string, planId: string, changes: DayCloseChanges) {
  const plan = (await tx.query<PlanVersion>(`SELECT v.title,v.note,v.occurred_on::text AS occurred_on,v.recipe_id,v.recipe_revision FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id)
    JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision WHERE e.owner_id=$1 AND e.id=$2`, [owner, planId])).rows[0];
  const parts = (await tx.query<PlanPart>(`SELECT p.role,p.product_id,p.quantity::text AS quantity,p.unit,p.description FROM lp2.food_parts p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.entry_id
    WHERE p.owner_id=$1 AND p.entry_id=$2 AND p.entry_revision=r.revision ORDER BY p.ordinal`, [owner, planId])).rows;
  const nutrition = (await tx.query<Record<string, unknown>>(`SELECT n.basis_quantity::float8 AS basis_quantity,n.basis_unit,n.source,n.certainty,n.energy_kcal::float8 AS energy_kcal,n.protein_g::float8 AS protein_g,n.fat_g::float8 AS fat_g,n.carbohydrate_g::float8 AS carbohydrate_g
    FROM lp2.food_nutrition n JOIN lp2.records r ON r.owner_id=n.owner_id AND r.id=n.entry_id WHERE n.owner_id=$1 AND n.entry_id=$2 AND n.entry_revision=r.revision`, [owner, planId])).rows[0] ?? null;
  const quantity = (part: PlanPart) => part.quantity === null ? null : Number(part.quantity);
  const stock = (part: PlanPart) => ({ product_id: part.product_id!, quantity: quantity(part), position: { kind: "unresolved" as const } });
  const outputs = parts.filter(part => part.role === "output"), kind = outputs.length ? "cooking" as const : "intake" as const;
  const title = changes.title ?? plan.title;
  const items = parts.filter(part => part.role === "external" || ((part.role === "stock_intake" || (kind === "intake" && part.role === "ingredient")) && (kind === "intake" || outputs.some(output => output.product_id === part.product_id))))
    .map(part => part.role === "external" ? { kind: "external" as const, description: part.description, quantity: quantity(part), unit: part.unit } : { kind: "stock" as const, ...stock(part), cooking_id: null });
  return {
    kind, title, occurred_on: plan.occurred_on, note: changes.note ?? plan.note, recipe_id: plan.recipe_id, recipe_revision: plan.recipe_revision === null ? null : Number(plan.recipe_revision), plan_id: planId, nutrition,
    ingredients: kind === "cooking" ? parts.filter(part => part.role === "ingredient").map(stock) : [], outputs: outputs.map(stock),
    items: items.length || kind === "cooking" ? items : [{ kind: "external" as const, description: title, quantity: null, unit: null }],
  };
}

export class Lp2DayCloseService {
  private readonly activities: Lp2ActivityService;
  private readonly schedules: Lp2ScheduleService;
  private readonly food: Lp2FoodService;
  private readonly household: Lp2HouseholdService;
  private readonly tasks: Lp2TaskService;
  private readonly now: () => Date;
  constructor(private readonly store: Lp2Store, options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
    this.activities = new Lp2ActivityService(store); this.schedules = new Lp2ScheduleService(store); this.food = new Lp2FoodService(store);
    this.household = new Lp2HouseholdService(store); this.tasks = new Lp2TaskService(store, { now: this.now });
  }

  /** The day's estimated rows, its review count and the unclosed days of the window, in one read-only snapshot. */
  view(owner: string, raw: unknown): Promise<DayCloseView> {
    const query = parse(dayCloseQuerySchema, raw);
    const timezone = canonicalTimezone(query.tz), clock = clockAt(this.now(), timezone);
    const date = query.date === undefined ? clock.today : checkLocalDate(query.date), window = windowOf(clock);
    return this.store.read(owner, async tx => {
      const estimated = await estimatedDayInTransaction(tx, owner, this.tasks, date, timezone, clock);
      // Past days of the window only: today is still going on, and an older day is never asked about again.
      const days: { date: string; count: number }[] = [];
      for (let back = 1; back <= dayCloseWindowDays; back++) {
        const day = addDays(clock.today, -back);
        const count = day === date ? estimated.rows.length : (await estimatedDayInTransaction(tx, owner, this.tasks, day, timezone, clock)).rows.length;
        if (count) days.push({ date: day, count });
      }
      // Received items of the day still waiting for review: observed on the day, or with no observed day received in it.
      const bounds = dayWindows(date, date, timezone)[0];
      const review = Number((await tx.query<{ n: string | number }>(`SELECT count(*) AS n FROM lp2.source_items x LEFT JOIN lp2.ingestion_items i ON i.owner_id=x.owner_id AND i.id=x.id
        WHERE x.owner_id=$1 AND x.state='needs_review' AND (i.observed_on=$2::date OR (i.observed_on IS NULL AND i.received_at>=$3::timestamptz AND i.received_at<$4::timestamptz))`, [owner, date, iso(bounds.start), iso(bounds.end)])).rows[0].n);
      return { date, timezone, today: clock.today, closable: date >= window.from && date <= clock.today, window, estimated, review: { count: review, href: reviewHref }, unclosed: { window_days: dayCloseWindowDays, days } };
    });
  }

  /**
   * Confirm the chosen rows of one day, all or nothing. Each row must still be an estimate of the day at the revision the
   * person saw; it is then written by the canonical writer its source belongs to. Any refusal or database error rolls the
   * whole transaction back, and the same operation key replays the stored result instead of writing again.
   */
  close(owner: string, raw: unknown): Promise<DayCloseResult> {
    const parsed = parse(dayCloseRequestSchema, raw);
    const input = { ...parsed, date: checkLocalDate(parsed.date), tz: canonicalTimezone(parsed.tz) };
    if (new Set(input.items.map(item => `${item.ref_type}:${item.ref_id}`)).size !== input.items.length) invalid("同じ行が重複しています。");
    return runCommand(this.store, owner, dayCloseLabel, input, async tx => {
      const clock = clockAt(this.now(), input.tz), window = windowOf(clock);
      if (input.date > clock.today) fail("day_close_window", "まだ来ていない日は締められません。", 422);
      if (input.date < window.from) fail("day_close_window", `${dayCloseWindowDays}日より前の日は締めの対象外です。推定のまま残ります。`, 422);
      // The estimate as it stands inside this transaction: a row already confirmed, skipped or cancelled is gone.
      const estimated = new Map((await estimatedDayInTransaction(tx, owner, this.tasks, input.date, input.tz, clock)).rows.map(row => [row.key, row]));
      const applied: DayCloseResult["applied"] = [];
      for (const item of input.items) {
        const row = estimated.get(`${item.ref_type}:${item.ref_id}`);
        if (!row) fail("day_close_conflict", "この日の推定実績が変わっています。読み込み直してから締めてください。");
        checkItem(item, row!);
        applied.push({ ref_type: item.ref_type, ref_id: item.ref_id, action: item.action, refs: await this.apply(tx, owner, input.date, row!, item) });
      }
      return { date: input.date, applied };
    });
  }

  private async apply(tx: SqlConnection, owner: string, date: string, row: EstimatedRow, item: DayCloseItem): Promise<RecordRef[]> {
    const changes = item.changes ?? {};
    if (row.ref.type === "schedule") {
      if (item.action === "not_done") return (await this.schedules.cancelInTransaction(tx, owner, { schedule_id: row.ref.id, expected_revisions: [row.ref] })).refs;
      // An exercise plan's actual is recorded on its plan like any reserved plan; its session detail stays in the exercise screen.
      return (await this.activities.recordFromScheduleInTransaction(tx, owner, { schedule: row.ref, changes })).refs;
    }
    if (row.ref.type === "food_entry") {
      if (item.action === "not_done") return (await this.food.cancelInTransaction(tx, owner, { entry_id: row.ref.id, expected_revisions: await this.food.cancelRefsInTransaction(tx, owner, row.ref.id) })).refs;
      const content = await mealContent(tx, owner, row.ref.id, changes);
      const result = await this.food.recordInTransaction(tx, owner, { ...content, expected_revisions: await this.food.refsInTransaction(tx, owner, content) });
      return [...result.refs, ...result.inventory_refs];
    }
    if (row.source === "chore") {
      const target = row.ref.type === "task" ? { kind: "occurrence" as const, task_id: row.ref.id } : { kind: "materialize" as const, as_of: date };
      if (item.action === "not_done") return this.skip(tx, owner, row.ref.type === "task" ? row.ref.id : await this.materialize(tx, owner, row, date), date);
      // The time the estimate showed (or 変更's minutes) becomes the performance's Activity; household.record links it.
      const timed = await this.occurrenceTime(tx, owner, row, date, changes, ["household"]);
      const activity = timed === null ? { action: "none" as const } : { action: "existing" as const, activity: timed };
      const record = { operation_key: "day-close", chore_id: row.chore_id!, completed_on: date, target, activity, products: [] };
      const expected = await this.household.recordDecisionRefsInTransaction(tx, owner, { ...record, expected_revisions: [] });
      return (await this.household.recordInTransaction(tx, owner, { ...record, expected_revisions: expected })).refs;
    }
    // A habit: complete or skip its pending occurrence, making the day's occurrence first when there is none yet.
    const taskId = row.ref.type === "task" ? row.ref.id : await this.materialize(tx, owner, row, date);
    if (item.action === "not_done") return this.skip(tx, owner, taskId, date);
    const timed = await this.occurrenceTime(tx, owner, row, date, changes, await this.routineDomains(tx, owner, row.routine_id!));
    if (timed) {
      // Linked like household.record links a performance's Activity: every existing link stays.
      const current = await this.tasks.getTaskInTransaction(tx, owner, taskId), retained = current.activities.map(planningRef);
      await this.tasks.setTaskActivitiesInTransaction(tx, owner, { task_id: taskId, activities: [...retained, timed], expected_revisions: [...current.refs, ...retained, timed] });
    }
    const completed = await this.tasks.completeTaskInTransaction(tx, owner, { task_id: taskId, expected_revisions: await this.tasks.taskDecisionRefsInTransaction(tx, owner, taskId), completed_on: date });
    return timed ? [...completed.refs, timed] : completed.refs;
  }

  /**
   * The confirmed time of a habit or chore occurrence (#231 B10-01): 予定どおり records exactly what the estimate showed,
   * 変更 only the minutes named. With the Routine's occurrence plan on the day, the actual is recorded on that plan by
   * activity.record_from_schedule, as for any reserved plan; a date plan without a length of its own records the
   * minutes the estimate showed (the occurrence's estimate) as its length, so they are not dropped to unknown. Without a
   * plan, known minutes become a duration-only Activity on the day. Unknown minutes record no length (with no plan, no
   * Activity): the completion is recorded, and the time stays unknown, never 0. Returns the Activity to link, or null.
   */
  private async occurrenceTime(tx: SqlConnection, owner: string, row: EstimatedRow, date: string, changes: DayCloseChanges, domains: Domain[]): Promise<RecordRef | null> {
    const plan = (await occurrencePlansInTransaction(tx, owner, [row.routine_id!], date)).get(row.routine_id!);
    if (plan && !plan.has_actual) {
      const shown = plan.time_kind !== "interval" && plan.estimated_minutes === null ? row.minutes : null;
      const minutes = changes.duration_minutes ?? shown;
      const recorded = await this.activities.recordFromScheduleInTransaction(tx, owner, { schedule: plan.ref, changes: minutes === null ? {} : { duration_minutes: minutes } });
      return recorded.refs[0];
    }
    const minutes = changes.duration_minutes ?? row.minutes;
    if (minutes === null) return null;
    return (await this.activities.createInTransaction(tx, owner, { title: row.title, time: { kind: "duration", local_date: date, duration_minutes: minutes }, domains })).refs[0];
  }

  /** A Routine's confirmed Domains, which its habit's Activity carries like an occurrence plan carries them. */
  private async routineDomains(tx: SqlConnection, owner: string, routineId: string): Promise<Domain[]> {
    return (await tx.query<{ domain: Domain }>("SELECT domain FROM lp2.domain_assignments WHERE owner_id=$1 AND record_id=$2 AND confirmed ORDER BY domain", [owner, routineId])).rows.map(row => row.domain);
  }

  /** The Routine's occurrence of the day, made by the canonical routine.materialize_next writer. */
  private async materialize(tx: SqlConnection, owner: string, row: EstimatedRow, date: string): Promise<string> {
    const made = await this.tasks.materializeNextInTransaction(tx, owner, { routine_id: row.ref.id, expected_revisions: [row.ref], as_of: date });
    if (made.occurrence_on !== date) fail("invalid_routine", "繰返しの次の回が変わりました。この日を読み込み直してください。");
    return made.task_id;
  }

  /**
   * task.skip inside this transaction: the same decision refs, state check and revision bumps (the Task and its Routine)
   * as Lp2TaskService.skipTask, which has no in-transaction writer of its own.
   */
  private async skip(tx: SqlConnection, owner: string, taskId: string, date: string): Promise<RecordRef[]> {
    const refs = await this.tasks.taskDecisionRefsInTransaction(tx, owner, taskId);
    const task = (await tx.query<{ state: string; status: string; routine_id: string | null }>("SELECT t.state,r.status,t.routine_id FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=$1 AND t.id=$2", [owner, taskId])).rows[0];
    if (task.status !== "active" || task.state !== "todo") fail("planning_conflict", "未完了のタスクだけを見送れます。");
    await tx.query("UPDATE lp2.tasks SET state='skipped',completed_on=NULL,skipped_on=$3 WHERE owner_id=$1 AND id=$2", [owner, taskId, date]);
    const bumped = [await bumpPlanning(tx, owner, refs.find(ref => ref.id === taskId)!)];
    const routine = task.routine_id ? refs.find(ref => ref.id === task.routine_id) : undefined;
    if (routine) bumped.push(await bumpPlanning(tx, owner, routine));
    return bumped;
  }
}
