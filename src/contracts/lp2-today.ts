import type { RecordRef } from "../lp2/types";

// GET /api/lp2/today (#213, #230 B02): what one local day asks of the person, read for Home's 「今日やること」.
// Read-only. Each row type comes from its own query with its own bound, so no type can push another out.
// Types only: the client imports this file for shapes; validation lives in src/lp2/today.ts.

/** A reserved, active plan of the day; done when an active user-confirmed actual is linked to it. */
export interface TodaySchedule {
  id: string; title: string;
  time: { kind: "interval"; start: string; end: string; timezone: string } | { kind: "date"; local_date: string; estimated_minutes: number | null };
  done: boolean;
  /** The plan as read, for activity.record_from_schedule. */
  ref: RecordRef;
}
export type TodayDeadline = { kind: "date"; due_on: string } | { kind: "instant"; due_at: string; timezone: string };
/** An open Task that is not an occurrence of an active Routine: past its deadline, due that day, or intended for that day. */
export interface TodayTask {
  id: string; title: string;
  /** overdue: its deadline is before the day; due: the deadline is on the day; intended: only its intended day is the day. */
  reason: "overdue" | "due" | "intended";
  deadline: TodayDeadline | null; intended_on: string | null;
  /** The Task, its prerequisites and Routine: the decision set of task.complete, task.postpone and task.reopen. */
  refs: RecordRef[];
}
/**
 * A habit (#230 B02): an active Routine that is no chore's Routine (current or former) and asks for an occurrence on the day. Either its
 * pending occurrence, intended (or, with no intended day, occurring) on or before the day, or, with none pending, a running
 * Routine whose next candidate as of the day is the day.
 */
export interface TodayHabit {
  routine_id: string; title: string;
  /** The pending occurrence's day, or the day itself for an occurrence not made yet. */
  on: string;
  /** The pending occurrence's own intended day (what 延期 changes and its undo restores); the day for one not made yet. */
  intended_on: string | null;
  /**
   * occurrence: the pending Task, finished with task.complete or task.postpone and refs (the Task, its prerequisites and
   * Routine). materialize: no Task yet; routine.materialize_next with refs (the Routine) makes the day's occurrence first.
   */
  target: { kind: "occurrence"; task_id: string } | { kind: "materialize"; as_of: string };
  refs: RecordRef[];
}
/** A chore whose current Routine asks for it on or before the day. */
export interface TodayChore {
  chore_id: string; name: string;
  /** The latest completed performance, as on the chores screen. */
  last_performed_on: string | null;
  /** The pending occurrence's day, or the Routine's next candidate as of the day. */
  next_on: string;
  /** What household.record completes: a new occurrence for the day, or the pending one. */
  target: { kind: "materialize"; as_of: string } | { kind: "occurrence"; task_id: string };
  /** household.record's decision set for that target with no Activity and no Products. */
  refs: RecordRef[];
}
/** An open bill with an outstanding amount, due within the day and the next 6 days, or overdue. */
export interface TodayBill { id: string; title: string; due_on: string; overdue: boolean; outstanding_amount: string }
export interface TodayRows<T> { items: T[]; has_more: boolean }
export interface TodayView {
  date: string; timezone: string;
  /** Home hides health or work information (owner settings); every row passed the Home display rule. */
  restricted: boolean;
  schedules: TodayRows<TodaySchedule>;
  tasks: TodayRows<TodayTask>;
  habits: TodayRows<TodayHabit>;
  chores: TodayRows<TodayChore>;
  /** Items waiting for review (needs_review); null while Home is restricted (a count cannot carry the display rule). */
  review: { count: number } | null;
  bills: TodayRows<TodayBill>;
}
