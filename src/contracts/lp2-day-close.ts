import type { RecordRef } from "../lp2/types";

// #216/#217 (#231 B10): estimated actuals and the day close.
// GET /api/lp2/day-close?date=YYYY-MM-DD&tz=Zone and POST /api/lp2/day-close.
// Types and constants only: the client imports this file for shapes; validation lives in src/lp2/day-close.ts and
// src/lp2/estimated-actuals.ts.

/** Past days the day close asks about; older days are never prompted and stay estimated-only. */
export const dayCloseWindowDays = 7;
/** The only families an estimate is ever made for. Money, inventory, sleep, health and work are never estimated. */
export const estimatedCategories = ["activity", "exercise", "chore", "food"] as const;
export type EstimatedCategory = typeof estimatedCategories[number];
/** Where an estimated row comes from: a reserved plan, an exercise plan's plan, a habit or chore occurrence, or a meal plan. */
export type EstimatedSource = "schedule" | "exercise_plan" | "habit" | "chore" | "meal_plan";
export const dayCloseActions = ["as_planned", "modified", "not_done"] as const;
export type DayCloseAction = typeof dayCloseActions[number];
/** The record a row stands for: the plan, the meal plan, the pending occurrence, or the Routine whose occurrence is still to be made. */
export const dayCloseRefTypes = ["schedule", "food_entry", "task", "routine"] as const;
export type DayCloseRefType = typeof dayCloseRefTypes[number];
/** The fields 変更 may name, by source; anything else is refused. */
export const dayCloseChangeFields: Readonly<Record<EstimatedSource, readonly ("title" | "duration_minutes" | "note")[]>> = {
  schedule: ["title", "duration_minutes"], exercise_plan: ["title", "duration_minutes"], chore: ["duration_minutes"], habit: [], meal_plan: ["title", "note"],
};

/**
 * One estimated actual: an elapsed plan or occurrence of the day that has no actual, no skip or postponement and no
 * cancellation. Derived at query time only and never stored; it disappears as soon as the item is confirmed, skipped or
 * cancelled through any Command.
 */
export interface EstimatedRow {
  /** `${ref.type}:${ref.id}`, unique within a day. */
  key: string;
  category: EstimatedCategory;
  source: EstimatedSource;
  title: string;
  date: string;
  /** The record as read; the day close sends its revision back. */
  ref: RecordRef & { type: DayCloseRefType };
  time: { kind: "interval"; start: string; end: string; timezone: string } | { kind: "date" };
  /** Planned minutes: the reserved length or the estimate. null is unknown, never 0. */
  minutes: number | null;
  /** The chore or Routine the row belongs to, for links. */
  chore_id: string | null;
  routine_id: string | null;
  /** The day-close actions this row accepts. */
  actions: DayCloseAction[];
}
export interface EstimatedFigures { count: number; minutes: number; unknown_minutes_count: number }
/** Estimated totals: a series of their own, never added to confirmed actuals. */
export interface EstimatedTotals extends EstimatedFigures { by_category: Record<EstimatedCategory, EstimatedFigures> }
export interface EstimatedDay { date: string; timezone: string; basis: "estimated"; rows: EstimatedRow[]; totals: EstimatedTotals }

export interface DayCloseView {
  date: string; timezone: string; today: string;
  /** Today and the 7 days before it can be closed; a future or older day cannot. */
  closable: boolean;
  window: { from: string; to: string };
  estimated: EstimatedDay;
  /** Items received for the day and still waiting for review, closed separately in the review queue. */
  review: { count: number; href: string };
  /** Past days of the window that still have estimated rows, newest first. */
  unclosed: { window_days: number; days: { date: string; count: number }[] };
}

export interface DayCloseChanges { title?: string; duration_minutes?: number; note?: string }
export interface DayCloseItem { ref_type: DayCloseRefType; ref_id: string; revision: number; action: DayCloseAction; changes?: DayCloseChanges }
export interface DayCloseRequest { operation_key: string; date: string; tz: string; items: DayCloseItem[] }
/** What each item left, in request order: the refs of the records the canonical Commands created or changed. */
export interface DayCloseResult { date: string; applied: { ref_type: DayCloseRefType; ref_id: string; action: DayCloseAction; refs: RecordRef[] }[] }
