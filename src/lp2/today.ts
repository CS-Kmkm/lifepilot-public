import { z } from "zod";
import type { TodayBill, TodayChore, TodayDeadline, TodayHabit, TodaySchedule, TodayTask, TodayView } from "../contracts/lp2-today";
import { Lp2HouseholdService } from "./household";
import { parse } from "./kernel";
import { displayAllowedSql } from "./settings-display";
import { readSettings } from "./settings";
import { Lp2TaskService } from "./tasks";
import { canonicalTimezone, checkLocalDate, dayWindows, formatZonedMinute, minuteMs } from "./time";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

export const todayQuerySchema = z.object({ date: z.string().max(10), tz: z.string().max(64) }).strict();
/** Rows of one type read at most; one more tells whether more exist. Each type has its own bound. */
export const todayRowLimit = 100;
/** A bill is listed when it is due on the day or within the next 6 days (7 days in all), or is overdue. */
export const todayBillDays = 7;
/** Upper bound of one Routine projection batch (tasks.ts). */
const projectionBatch = 100;
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const iso = (minute: number) => new Date(minute * minuteMs).toISOString();
const page = <T,>(rows: T[]) => ({ items: rows.slice(0, todayRowLimit), has_more: rows.length > todayRowLimit });

interface ScheduleRow { id: string; title: string; time_kind: "interval" | "date"; start_epoch: number | null; end_epoch: number | null; timezone: string | null; local_date: string | null; estimated_minutes: number | null; revision: number; done: boolean }
interface TaskRow { id: string; title: string; rank: number; intended_on: string | null; deadline_kind: "date" | "instant" | null; due_on: string | null; due_epoch: number | null; deadline_zone: string | null; revision: number; routine_id: string | null; routine_revision: number | null; dependencies: RecordRef[] }
interface ChoreRow { id: string; name: string; current_routine_id: string }
interface HabitRow { id: string; title: string }

/**
 * The Query behind Home's 「今日やること」 (#213; habits since #230 B02). Read-only, owner-bound, one snapshot. Every row type is its own query
 * with its own bound, so no number of Activities, plans or other rows can push a type out. Every row passes the Home
 * display rule (displayAllowedSql(…, "home")), which is a no-op unless the owner hides health or work information on Home.
 */
export class Lp2TodayService {
  private readonly tasks: Lp2TaskService;
  private readonly household: Lp2HouseholdService;
  constructor(private readonly store: Lp2Store) { this.tasks = new Lp2TaskService(store); this.household = new Lp2HouseholdService(store); }

  async today(owner: string, raw: unknown): Promise<TodayView> {
    const query = parse(todayQuerySchema, raw);
    const day = checkLocalDate(query.date), timezone = canonicalTimezone(query.tz);
    const window = dayWindows(day, day, timezone)[0];
    return this.store.read(owner, async tx => {
      // The settings displayAllowedSql reads: Home hides health or work information.
      const { config } = await readSettings(tx, owner);
      const restricted = !config.home_health || !config.home_work;
      const schedules = await this.schedules(tx, owner, day, iso(window.start), iso(window.end));
      const tasks = await this.openTasks(tx, owner, day, iso(window.start), iso(window.end), timezone);
      const habits = await this.habits(tx, owner, day);
      const chores = await this.chores(tx, owner, day);
      // A count of received items cannot carry the display rule: an item waiting for review has no effects or confirmed
      // Domains yet, so whether it holds health or work information is unknown. It is left out while Home is restricted.
      const review = restricted ? null : { count: Number((await tx.query<{ n: string | number }>("SELECT count(*) AS n FROM lp2.source_items x WHERE x.owner_id=$1 AND x.state='needs_review'", [owner])).rows[0].n) };
      const bills = await this.bills(tx, owner, day);
      return { date: day, timezone, restricted, schedules, tasks, habits, chores, review, bills };
    });
  }

  /** Active reserved plans overlapping the day (intervals) or on it (dates): timed ones by start, date-only ones after. */
  private async schedules(tx: SqlConnection, owner: string, day: string, start: string, end: string) {
    const rows = (await tx.query<ScheduleRow>(`SELECT s.id,s.title,s.time_kind,extract(epoch FROM s.start_at)::float8 AS start_epoch,extract(epoch FROM s.end_at)::float8 AS end_epoch,s.timezone,
        to_char(s.local_date,'YYYY-MM-DD') AS local_date,s.estimated_minutes,r.revision,
        EXISTS(SELECT 1 FROM lp2.schedule_activity_links l JOIN lp2.records ar ON ar.owner_id=l.owner_id AND ar.id=l.activity_id
          WHERE l.owner_id=s.owner_id AND l.schedule_id=s.id AND ar.status='active' AND ar.certainty='user_confirmed') AS done
      FROM lp2.schedules s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
      WHERE s.owner_id=$1 AND r.status='active' AND s.occupancy='reserved'
        AND ((s.time_kind='interval' AND s.start_at<$3::timestamptz AND s.end_at>$2::timestamptz) OR (s.time_kind='date' AND s.local_date=$4::date))
        AND ${displayAllowedSql("s", "home")}
      ORDER BY s.time_kind='date',s.start_at,s.title COLLATE "C",s.id LIMIT $5::int`, [owner, start, end, day, todayRowLimit + 1])).rows;
    return page(rows.map((row): TodaySchedule => ({
      id: row.id, title: row.title, done: row.done === true, ref: { type: "schedule", id: row.id, revision: Number(row.revision) },
      time: row.time_kind === "interval"
        ? { kind: "interval", start: formatZonedMinute(row.start_epoch! / 60, row.timezone!), end: formatZonedMinute(row.end_epoch! / 60, row.timezone!), timezone: row.timezone! }
        : { kind: "date", local_date: row.local_date!, estimated_minutes: row.estimated_minutes === null ? null : Number(row.estimated_minutes) },
    })));
  }

  /**
   * Open Tasks past their deadline, due on the day, or intended for the day: overdue first, then due on the day, then
   * intended for the day; within each by deadline (none last), then title. An occurrence of an active Routine is its
   * chore's or habit's row (or, intended for a later day, not yet asked for), so it is not listed again here.
   */
  private async openTasks(tx: SqlConnection, owner: string, day: string, start: string, end: string, timezone: string) {
    const overdue = "(d.kind='date' AND d.due_on<$2::date) OR (d.kind='instant' AND d.due_at<$3::timestamptz)";
    const due = "(d.kind='date' AND d.due_on=$2::date) OR (d.kind='instant' AND d.due_at>=$3::timestamptz AND d.due_at<$4::timestamptz)";
    const rows = (await tx.query<TaskRow>(`SELECT t.id,t.title,to_char(t.intended_on,'YYYY-MM-DD') AS intended_on,d.kind AS deadline_kind,to_char(d.due_on,'YYYY-MM-DD') AS due_on,
        extract(epoch FROM d.due_at)::float8 AS due_epoch,d.timezone AS deadline_zone,r.revision,t.routine_id,rr.revision AS routine_revision,
        CASE WHEN ${overdue} THEN 0 WHEN ${due} THEN 1 ELSE 2 END AS rank,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('type','task','id',p.prerequisite_id,'revision',pr.revision) ORDER BY p.prerequisite_id) FROM lp2.task_dependencies p
          JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.prerequisite_id WHERE p.owner_id=t.owner_id AND p.task_id=t.id),'[]'::jsonb) AS dependencies
      FROM lp2.tasks t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id
      LEFT JOIN lp2.task_deadlines d ON d.owner_id=t.owner_id AND d.task_id=t.id
      LEFT JOIN lp2.records rr ON rr.owner_id=t.owner_id AND rr.id=t.routine_id
      WHERE t.owner_id=$1 AND r.status='active' AND t.state='todo' AND (${overdue} OR ${due} OR t.intended_on=$2::date)
        AND (t.routine_id IS NULL OR rr.status<>'active')
        AND ${displayAllowedSql("t", "home")}
      ORDER BY rank,COALESCE(d.due_at,(d.due_on::timestamp AT TIME ZONE $5)) NULLS LAST,t.title COLLATE "C",t.id LIMIT $6::int`, [owner, day, start, end, timezone, todayRowLimit + 1])).rows;
    return page(rows.map((row): TodayTask => {
      const deadline: TodayDeadline | null = row.deadline_kind === "date" ? { kind: "date", due_on: row.due_on! }
        : row.deadline_kind === "instant" ? { kind: "instant", due_at: formatZonedMinute(row.due_epoch! / 60, row.deadline_zone!), timezone: row.deadline_zone! } : null;
      const refs: RecordRef[] = [{ type: "task", id: row.id, revision: Number(row.revision) }, ...row.dependencies.map(ref => ({ ...ref, revision: Number(ref.revision) })),
        ...(row.routine_id && row.routine_revision !== null ? [{ type: "routine", id: row.routine_id, revision: Number(row.routine_revision) }] : [])];
      return { id: row.id, title: row.title, reason: (["overdue", "due", "intended"] as const)[Number(row.rank)], deadline, intended_on: row.intended_on, refs };
    }));
  }

  /**
   * Habits: active Routines that are no chore's Routine (current, or former in household_chore_routines) and ask for an occurrence on the day. A pending
   * occurrence intended (or, with no intended day, occurring) on or before the day is listed as that Task; with none
   * pending, a running Routine whose next candidate as of the day is the day is listed to be made and finished. Ordered
   * by that day, then title. A pending occurrence postponed past the day is not listed.
   */
  private async habits(tx: SqlConnection, owner: string, day: string) {
    const candidates = (await tx.query<HabitRow>(`SELECT rt.id,rt.title FROM lp2.routines rt JOIN lp2.records rr ON rr.owner_id=rt.owner_id AND rr.id=rt.id
      WHERE rt.owner_id=$1 AND rr.status='active' AND ${displayAllowedSql("rt", "home")}
        AND NOT EXISTS(SELECT 1 FROM lp2.household_chores c WHERE c.owner_id=rt.owner_id AND c.current_routine_id=rt.id)
        AND NOT EXISTS(SELECT 1 FROM lp2.household_chore_routines a WHERE a.owner_id=rt.owner_id AND a.routine_id=rt.id)
      ORDER BY rt.id`, [owner])).rows;
    const due: { routine: HabitRow; on: string; intended_on: string | null; target: TodayHabit["target"]; routineRefs: RecordRef[] }[] = [];
    for (let index = 0; index < candidates.length; index += projectionBatch) {
      const batch = candidates.slice(index, index + projectionBatch);
      const views = await this.tasks.getRoutineProjectionsInTransaction(tx, owner, batch.map(routine => routine.id), day);
      for (const routine of batch) {
        const view = views.get(routine.id)!, pending = view.pending_task;
        if (pending) {
          const on = pending.intended_on ?? pending.occurrence_on;
          if (on !== null && on <= day) due.push({ routine, on, intended_on: pending.intended_on, target: { kind: "occurrence", task_id: pending.id }, routineRefs: view.refs });
        } else if (view.next_candidate === day) {
          due.push({ routine, on: day, intended_on: day, target: { kind: "materialize", as_of: day }, routineRefs: view.refs });
        }
      }
    }
    due.sort((a, b) => a.on < b.on ? -1 : a.on > b.on ? 1 : a.routine.title < b.routine.title ? -1 : a.routine.title > b.routine.title ? 1 : a.routine.id < b.routine.id ? -1 : 1);
    const rows: TodayHabit[] = [];
    for (const { routine, on, intended_on, target, routineRefs } of due.slice(0, todayRowLimit + 1)) {
      const refs = target.kind === "occurrence" ? await this.tasks.taskDecisionRefsInTransaction(tx, owner, target.task_id) : routineRefs;
      rows.push({ routine_id: routine.id, title: routine.title, on, intended_on, target, refs });
    }
    return page(rows);
  }

  /**
   * Active chores whose current Routine asks for them on or before the day: a pending occurrence due by then (completed as
   * that occurrence), or, with none pending, a running Routine whose next candidate as of the day is the day (a new
   * occurrence). Ordered oldest first, then name. Projections and decision refs come from the canonical services.
   */
  private async chores(tx: SqlConnection, owner: string, day: string) {
    const candidates = (await tx.query<ChoreRow>(`SELECT c.id,c.name,c.current_routine_id FROM lp2.household_chores c JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id
      JOIN lp2.routines rt ON rt.owner_id=c.owner_id AND rt.id=c.current_routine_id JOIN lp2.records rr ON rr.owner_id=rt.owner_id AND rr.id=rt.id
      WHERE c.owner_id=$1 AND r.status='active' AND rr.status='active' AND ${displayAllowedSql("c", "home")} AND ${displayAllowedSql("rt", "home")}
      ORDER BY c.id`, [owner])).rows;
    const due: { chore: ChoreRow; next_on: string; target: TodayChore["target"] }[] = [];
    for (let index = 0; index < candidates.length; index += projectionBatch) {
      const batch = candidates.slice(index, index + projectionBatch);
      const views = await this.tasks.getRoutineProjectionsInTransaction(tx, owner, batch.map(chore => chore.current_routine_id), day);
      for (const chore of batch) {
        const view = views.get(chore.current_routine_id)!, pending = view.pending_task;
        if (pending) {
          const on = pending.occurrence_on ?? pending.intended_on;
          if (on !== null && on <= day) due.push({ chore, next_on: on, target: { kind: "occurrence", task_id: pending.id } });
        } else if (view.routine.state === "running" && view.next_candidate !== null && view.next_candidate <= day) {
          due.push({ chore, next_on: view.next_candidate, target: { kind: "materialize", as_of: day } });
        }
      }
    }
    due.sort((a, b) => a.next_on < b.next_on ? -1 : a.next_on > b.next_on ? 1 : a.chore.name < b.chore.name ? -1 : a.chore.name > b.chore.name ? 1 : a.chore.id < b.chore.id ? -1 : 1);
    const shown = due.slice(0, todayRowLimit + 1);
    const last = await this.household.lastPerformedOnInTransaction(tx, owner, shown.map(row => row.chore.id));
    const rows: TodayChore[] = [];
    for (const { chore, next_on, target } of shown) {
      const refs = await this.household.recordDecisionRefsInTransaction(tx, owner, { operation_key: "today-read", expected_revisions: [], chore_id: chore.id, completed_on: day, target, activity: { action: "none" }, products: [] });
      rows.push({ chore_id: chore.id, name: chore.name, last_performed_on: last.get(chore.id) ?? null, next_on, target, refs });
    }
    return page(rows);
  }

  /** Open bills with an outstanding amount, due by the day + 6 (overdue ones included), by due date. */
  private async bills(tx: SqlConnection, owner: string, day: string) {
    const rows = (await tx.query<{ id: string; title: string; due_on: string; outstanding_amount: string }>(`SELECT b.id,b.title,to_char(b.due_on,'YYYY-MM-DD') AS due_on,(b.amount::bigint::numeric-m.paid)::text AS outstanding_amount
      FROM lp2.finance_bills b JOIN lp2.records r ON r.owner_id=b.owner_id AND r.id=b.id
      CROSS JOIN LATERAL (SELECT COALESCE(sum(x.amount::bigint::numeric),0) AS paid FROM lp2.bill_matches x JOIN lp2.records xr ON xr.owner_id=x.owner_id AND xr.id=x.id WHERE x.owner_id=b.owner_id AND x.bill_id=b.id AND xr.status='active') m
      WHERE b.owner_id=$1 AND r.status='active' AND b.state='open' AND b.amount::bigint::numeric>m.paid AND b.due_on IS NOT NULL AND b.due_on<=$2::date
        AND ${displayAllowedSql("b", "home")}
      ORDER BY b.due_on,b.title COLLATE "C",b.id LIMIT $3::int`, [owner, plusDays(day, todayBillDays - 1), todayRowLimit + 1])).rows;
    return page(rows.map((row): TodayBill => ({ ...row, overdue: row.due_on < day })));
  }
}
