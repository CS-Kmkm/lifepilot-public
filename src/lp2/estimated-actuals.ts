import { z } from "zod";
import { estimatedCategories, type EstimatedCategory, type EstimatedDay, type EstimatedFigures, type EstimatedRow, type EstimatedTotals } from "../contracts/lp2-day-close";
import { parse } from "./kernel";
import { Lp2TaskService } from "./tasks";
import { addDays, canonicalTimezone, checkLocalDate, dayWindows, formatZonedMinute, localDateAt, minuteMs, type DayWindow } from "./time";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

/**
 * Estimated actuals (#216, #231 B10): what probably happened on a day, derived at query time only and never stored.
 * An estimate comes only from an elapsed reserved plan, a habit or chore occurrence, or a meal plan that has no actual,
 * no skip or postponement and no cancellation, and only for general activities, exercise, chores and food. Work
 * backgrounds and protected slots, sleep and health, work, money, inventory and unplanned time are never estimated.
 * Every read here is plain SELECT: no canonical row, setting, stock or amount is changed.
 *
 * "Elapsed" (#231 B10-03, decided 2026-12-23): an item with clock times is elapsed once its end has passed. An item with
 * no time inside the day (a date-only plan, a habit or chore occurrence without a timed occurrence plan, a meal plan)
 * counts from the start of its day, so today's untimed items are estimates from 00:00: there is no later moment of the
 * day at which they could be said to have passed, and waiting for the day to end would hide them from today's close.
 * Every screen labels them 推定 (unconfirmed) and never adds them to confirmed totals.
 */
export const estimatedQuerySchema = z.object({ date: z.string().max(10), tz: z.string().max(64) }).strict();
/** Upper bound of one Routine projection batch (tasks.ts). */
const projectionBatch = 100;
const iso = (minute: number) => new Date(minute * minuteMs).toISOString();
/** A plan or Routine with one of these confirmed Domains is never estimated: sleep and health, and work. */
const notExcluded = (alias: string) => `NOT EXISTS(SELECT 1 FROM lp2.domain_assignments xd WHERE xd.owner_id=${alias}.owner_id AND xd.record_id=${alias}.id AND xd.confirmed AND xd.domain IN ('sleep','work'))`;
const exercise = (alias: string) => `EXISTS(SELECT 1 FROM lp2.domain_assignments ed WHERE ed.owner_id=${alias}.owner_id AND ed.record_id=${alias}.id AND ed.confirmed AND ed.domain='exercise')`;
/** An actual exists once any active Activity is linked to the plan, whether or not it is confirmed yet. */
const noActual = (schedule: string) => `NOT EXISTS(SELECT 1 FROM lp2.schedule_activity_links al JOIN lp2.records ar ON ar.owner_id=al.owner_id AND ar.id=al.activity_id WHERE al.owner_id=$1 AND al.schedule_id=${schedule} AND ar.status='active')`;

/** The moment estimates are taken at: what has elapsed, and which local day is today in the zone. */
export interface EstimationClock { now: number; today: string }
export const clockAt = (now: Date, timezone: string): EstimationClock => { const minute = Math.floor(now.getTime() / minuteMs); return { now: minute, today: localDateAt(minute, timezone) }; };

interface PlanRow { day: string; id: string; title: string; time_kind: "interval" | "date"; start_epoch: number | null; end_epoch: number | null; timezone: string | null; estimated_minutes: number | null; revision: number; exercise: boolean; exercise_plan: boolean }
interface MealRow { day: string; id: string; title: string; revision: number }
interface RoutineCandidate { id: string; title: string; chore_id: string | null; chore_name: string | null; exercise: boolean }
interface OccurrenceRow { routine_id: string; occurrence_on: string; schedule_id: string; revision: number; time_kind: "interval" | "date"; start_epoch: number | null; end_epoch: number | null; timezone: string | null; estimated_minutes: number | null; has_actual: boolean }
/** A Routine's own reserved occurrence plan on one day: the time its habit or chore row is estimated from. */
export interface OccurrencePlan extends OccurrenceRow { ref: RecordRef }
/** Rows of many days, by day. Every read below takes all the days at once, so more days never mean more statements. */
type RowsByDay = Map<string, EstimatedRow[]>;
const byDay = <T extends { day: string }>(rows: T[], toRow: (row: T) => EstimatedRow): RowsByDay => {
  const days: RowsByDay = new Map();
  for (const row of rows) { const day = days.get(row.day); if (day) day.push(toRow(row)); else days.set(row.day, [toRow(row)]); }
  return days;
};

const intervalTime = (start: number, end: number, timezone: string) => ({ kind: "interval" as const, start: formatZonedMinute(start / 60, timezone), end: formatZonedMinute(end / 60, timezone), timezone });

/**
 * Active reserved plans starting on each day: an interval whose end has passed, or a date plan of a day that has begun
 * (it has no time inside the day). Meal plans and Routine occurrences are their own rows; an exercise plan counts only
 * while its outcome is pending.
 */
async function plans(tx: SqlConnection, owner: string, windows: DayWindow[], clock: EstimationClock): Promise<RowsByDay> {
  const rows = (await tx.query<PlanRow>(`SELECT to_char(w.day,'YYYY-MM-DD') AS day,s.id,s.title,s.time_kind,extract(epoch FROM s.start_at)::float8 AS start_epoch,extract(epoch FROM s.end_at)::float8 AS end_epoch,s.timezone,s.estimated_minutes,r.revision,
      ${exercise("s")} AS exercise,EXISTS(SELECT 1 FROM lp2.exercise_entries e WHERE e.owner_id=s.owner_id AND e.schedule_id=s.id AND e.kind='plan') AS exercise_plan
    FROM unnest($2::date[],$3::timestamptz[],$4::timestamptz[]) AS w(day,start_at,end_at)
      JOIN lp2.schedules s ON (s.time_kind='interval' AND s.start_at>=w.start_at AND s.start_at<w.end_at AND s.end_at<=$5::timestamptz) OR (s.time_kind='date' AND s.local_date=w.day AND w.day<=$6::date)
      JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
    WHERE s.owner_id=$1 AND r.status='active' AND s.occupancy='reserved'
      AND ${notExcluded("s")} AND ${noActual("s.id")}
      AND NOT EXISTS(SELECT 1 FROM lp2.food_entries f WHERE f.owner_id=s.owner_id AND f.schedule_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM lp2.routine_schedules l WHERE l.owner_id=s.owner_id AND l.schedule_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM lp2.exercise_entries e WHERE e.owner_id=s.owner_id AND e.schedule_id=s.id AND e.kind='plan' AND e.outcome<>'pending')
    ORDER BY s.time_kind='date',s.start_at,s.title COLLATE "C",s.id`, [owner, windows.map(window => window.date), windows.map(window => iso(window.start)), windows.map(window => iso(window.end)), iso(clock.now), clock.today])).rows;
  return byDay(rows, row => {
    const interval = row.time_kind === "interval", exercisePlan = row.exercise_plan === true;
    return {
      key: `schedule:${row.id}`, category: exercisePlan || row.exercise === true ? "exercise" : "activity", source: exercisePlan ? "exercise_plan" : "schedule", title: row.title, date: row.day,
      ref: { type: "schedule", id: row.id, revision: Number(row.revision) },
      time: interval ? intervalTime(row.start_epoch!, row.end_epoch!, row.timezone!) : { kind: "date" },
      minutes: interval ? Math.round((row.end_epoch! - row.start_epoch!) / 60) : row.estimated_minutes === null ? null : Number(row.estimated_minutes),
      chore_id: null, routine_id: null,
      // An exercise plan is skipped in the exercise screen: cancelling its plan here would break the plan's own state.
      actions: exercisePlan ? ["as_planned", "modified"] : ["as_planned", "modified", "not_done"],
    };
  });
}

/** Active meal plans of each day that has begun, carried out by no active cooking or intake and with no linked actual. */
async function meals(tx: SqlConnection, owner: string, begun: string[]): Promise<RowsByDay> {
  if (!begun.length) return new Map();
  const rows = (await tx.query<MealRow>(`SELECT to_char(v.occurred_on,'YYYY-MM-DD') AS day,e.id,v.title,r.revision FROM lp2.food_entries e JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.id
      JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision
    WHERE e.owner_id=$1 AND e.kind='plan' AND r.status='active' AND v.occurred_on=ANY($2::date[]) AND ${noActual("e.schedule_id")}
      AND NOT EXISTS(SELECT 1 FROM lp2.food_entries f JOIN lp2.records fr ON fr.owner_id=f.owner_id AND fr.id=f.id JOIN lp2.food_versions fv ON fv.owner_id=f.owner_id AND fv.entry_id=f.id AND fv.revision=fr.revision
        WHERE f.owner_id=e.owner_id AND fr.status='active' AND fv.plan_id=e.id)
    ORDER BY v.title COLLATE "C",e.id`, [owner, begun])).rows;
  // Food is counted, never timed: a meal plan has no minutes of its own.
  return byDay(rows, row => ({ key: `food_entry:${row.id}`, category: "food", source: "meal_plan", title: row.title, date: row.day, ref: { type: "food_entry", id: row.id, revision: Number(row.revision) },
    time: { kind: "date" }, minutes: null, chore_id: null, routine_id: null, actions: ["as_planned", "modified", "not_done"] }));
}

const occurrenceKey = (routineId: string, date: string) => `${routineId}:${date}`;
/** The occurrence plans of many (Routine, day) pairs, by occurrenceKey. */
async function occurrencePlans(tx: SqlConnection, owner: string, pairs: { routine_id: string; date: string }[]): Promise<Map<string, OccurrencePlan>> {
  if (!pairs.length) return new Map();
  const rows = (await tx.query<OccurrenceRow>(`SELECT DISTINCT ON (l.routine_id,l.occurrence_on) l.routine_id,to_char(l.occurrence_on,'YYYY-MM-DD') AS occurrence_on,s.id AS schedule_id,r.revision,s.time_kind,extract(epoch FROM s.start_at)::float8 AS start_epoch,extract(epoch FROM s.end_at)::float8 AS end_epoch,s.timezone,s.estimated_minutes,
      NOT ${noActual("s.id")} AS has_actual
    FROM unnest($2::uuid[],$3::date[]) AS w(routine_id,day)
      JOIN lp2.routine_schedules l ON l.routine_id=w.routine_id AND l.occurrence_on=w.day JOIN lp2.schedules s ON s.owner_id=l.owner_id AND s.id=l.schedule_id JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
    WHERE l.owner_id=$1 AND r.status='active' AND s.occupancy='reserved'
    ORDER BY l.routine_id,l.occurrence_on,s.start_at NULLS LAST,s.id`, [owner, pairs.map(pair => pair.routine_id), pairs.map(pair => pair.date)])).rows;
  return new Map(rows.map(row => [occurrenceKey(row.routine_id, row.occurrence_on), { ...row, ref: { type: "schedule", id: row.schedule_id, revision: Number(row.revision) } }]));
}
/**
 * The Routine's own active reserved occurrence plan on the day (the earliest when there are several), with whether an
 * actual is already linked to it. The estimate takes a habit or chore row's time from it, and the day close records the
 * confirmed actual on the same plan, so both read it through this one query.
 */
export async function occurrencePlanInTransaction(tx: SqlConnection, owner: string, routineId: string, date: string): Promise<OccurrencePlan | undefined> {
  return (await occurrencePlans(tx, owner, [{ routine_id: routineId, date }])).get(occurrenceKey(routineId, date));
}

/**
 * Habit and chore occurrences of each day that has begun: a pending occurrence intended (or, with no intended day,
 * occurring) on the day, or, with none pending, the occurrence the Routine asks for on the day. A weekly Routine asks
 * for each of its days; an after-completion Routine only for the day it falls due, not again on every later day.
 */
async function occurrences(tx: SqlConnection, owner: string, tasks: Lp2TaskService, begun: string[], clock: EstimationClock): Promise<RowsByDay> {
  if (!begun.length) return new Map();
  const candidates = (await tx.query<RoutineCandidate>(`SELECT rt.id,rt.title,c.id AS chore_id,c.name AS chore_name,${exercise("rt")} AS exercise
    FROM lp2.routines rt JOIN lp2.records rr ON rr.owner_id=rt.owner_id AND rr.id=rt.id
      LEFT JOIN lp2.household_chores c ON c.owner_id=rt.owner_id AND c.current_routine_id=rt.id LEFT JOIN lp2.records cr ON cr.owner_id=c.owner_id AND cr.id=c.id
    WHERE rt.owner_id=$1 AND rr.status='active' AND ${notExcluded("rt")} AND (c.id IS NULL OR cr.status='active')
      AND (c.id IS NOT NULL OR NOT EXISTS(SELECT 1 FROM lp2.household_chore_routines a WHERE a.owner_id=rt.owner_id AND a.routine_id=rt.id))
      AND NOT EXISTS(SELECT 1 FROM lp2.routine_schedule_templates t WHERE t.owner_id=rt.owner_id AND t.routine_id=rt.id AND t.occupancy<>'reserved')
    ORDER BY rt.id`, [owner])).rows;
  if (!candidates.length) return new Map();
  const due: { date: string; routine: RoutineCandidate; ref: EstimatedRow["ref"]; estimated: number | null }[] = [];
  for (let index = 0; index < candidates.length; index += projectionBatch) {
    const batch = candidates.slice(index, index + projectionBatch);
    const states = await tasks.routineCandidatesInTransaction(tx, owner, batch.map(routine => routine.id));
    for (const routine of batch) {
      const state = states.get(routine.id)!, pending = state.pending_task;
      if (pending) {
        const date = pending.intended_on ?? pending.occurrence_on;
        if (date !== null && begun.includes(date)) due.push({ date, routine, ref: { type: "task", id: pending.id, revision: Number(pending.revision) }, estimated: pending.estimated_minutes === null ? null : Number(pending.estimated_minutes) });
        continue;
      }
      for (const date of begun) {
        if (state.candidateOn(date) !== date) continue;
        if (state.routine.rule_kind === "after_completion" && state.candidateOn(addDays(date, -1)) !== date) continue;
        due.push({ date, routine, ref: { type: "routine", id: routine.id, revision: Number(state.routine.revision) }, estimated: null });
      }
    }
  }
  // The Routine's own occurrence plan on the day, if it made one, gives the time; an actual on it means it happened.
  const plans = await occurrencePlans(tx, owner, due.map(row => ({ routine_id: row.routine.id, date: row.date })));
  const days: RowsByDay = new Map(begun.map(date => [date, []]));
  for (const { date, routine, ref, estimated } of due) {
    const plan = plans.get(occurrenceKey(routine.id, date));
    if (plan?.has_actual) continue;
    const interval = plan?.time_kind === "interval";
    if (interval && plan.end_epoch! / 60 > clock.now) continue;
    const chore = routine.chore_id !== null;
    days.get(date)!.push({ key: `${ref.type}:${ref.id}`, category: chore ? "chore" : routine.exercise ? "exercise" : "activity", source: chore ? "chore" : "habit", title: chore ? routine.chore_name! : routine.title, date, ref,
      time: interval ? intervalTime(plan.start_epoch!, plan.end_epoch!, plan.timezone!) : { kind: "date" },
      minutes: interval ? Math.round((plan.end_epoch! - plan.start_epoch!) / 60) : plan?.estimated_minutes != null ? Number(plan.estimated_minutes) : estimated,
      chore_id: routine.chore_id, routine_id: routine.id, actions: chore ? ["as_planned", "modified", "not_done"] : ["as_planned", "not_done"] });
  }
  for (const rows of days.values()) rows.sort((a, b) => a.source !== b.source ? (a.source === "habit" ? -1 : 1) : a.title < b.title ? -1 : a.title > b.title ? 1 : a.ref.id < b.ref.id ? -1 : 1);
  return days;
}

const figures = (rows: EstimatedRow[]): EstimatedFigures => ({ count: rows.length, minutes: rows.reduce((sum, row) => sum + (row.minutes ?? 0), 0), unknown_minutes_count: rows.filter(row => row.minutes === null).length });
/** Estimated totals: minutes only from known planned lengths, unknown ones counted apart, never mixed with confirmed actuals. */
export function estimatedTotals(rows: EstimatedRow[]): EstimatedTotals {
  return { ...figures(rows), by_category: Object.fromEntries(estimatedCategories.map(category => [category, figures(rows.filter(row => row.category === category))])) as Record<EstimatedCategory, EstimatedFigures> };
}

/**
 * The estimated rows of many local days in one snapshot (read or the caller's owner transaction), by day. The number of
 * statements does not depend on the number of days (#266): only the next Routine occurrence is worked out per day.
 */
export async function estimatedDaysInTransaction(tx: SqlConnection, owner: string, tasks: Lp2TaskService, dates: string[], timezone: string, clock: EstimationClock): Promise<Map<string, EstimatedDay>> {
  const days = [...new Set(dates)], begun = days.filter(date => date <= clock.today);
  const planned = await plans(tx, owner, days.map(date => dayWindows(date, date, timezone)[0]), clock), occurring = await occurrences(tx, owner, tasks, begun, clock), eaten = await meals(tx, owner, begun);
  return new Map(days.map(date => {
    const rows = [planned, occurring, eaten].flatMap(source => source.get(date) ?? []);
    return [date, { date, timezone, basis: "estimated" as const, rows, totals: estimatedTotals(rows) }];
  }));
}
export async function estimatedDayInTransaction(tx: SqlConnection, owner: string, tasks: Lp2TaskService, date: string, timezone: string, clock: EstimationClock): Promise<EstimatedDay> {
  return (await estimatedDaysInTransaction(tx, owner, tasks, [date], timezone, clock)).get(date)!;
}

export class Lp2EstimatedActualsService {
  private readonly tasks: Lp2TaskService;
  private readonly now: () => Date;
  constructor(private readonly store: Lp2Store, options: { now?: () => Date } = {}) { this.tasks = new Lp2TaskService(store); this.now = options.now ?? (() => new Date()); }
  /** The day's estimated rows and totals; read-only, owner-bound, one snapshot. */
  estimate(owner: string, raw: unknown): Promise<EstimatedDay> {
    const query = parse(estimatedQuerySchema, raw);
    const date = checkLocalDate(query.date), timezone = canonicalTimezone(query.tz), clock = clockAt(this.now(), timezone);
    return this.store.read(owner, tx => estimatedDayInTransaction(tx, owner, this.tasks, date, timezone, clock));
  }
}
