import type { AppState, Task, TodayView } from "../../contracts/domain";
import { localDate } from "./time";

export const isOpenTask = (task: Task): boolean => !task.deleted_at && (task.state === "scheduled" || task.state === "unscheduled");
export const hasDeadline = (task: Task): boolean => task.deadline.kind === "date" || task.deadline.kind === "instant";
export function isEligibleTask(state: AppState, task: Task): boolean {
  return isOpenTask(task) && (!task.routine_id || state.routines.find(r => r.id === task.routine_id)?.active !== false || hasDeadline(task));
}
export function actionDate(task: Task, timezone: string): string | null {
  return task.intended_on ?? (task.planned_start ? localDate(new Date(task.planned_start), timezone) : null);
}
export function buildToday(state: AppState, now: Date): TodayView {
  const date = localDate(now, state.timezone);
  const view: TodayView = { date, timezone: state.timezone, today: [], overdue: [], carryover: [], undated: [], inbox: [], blocks: [], counts: { today: 0, overdue: 0, carryover: 0, inbox: 0 } };
  const seen = new Set<string>();
  for (const task of state.tasks) {
    if (seen.has(task.id) || !isEligibleTask(state, task)) continue;
    seen.add(task.id);
    const deadline = task.deadline;
    const day = actionDate(task, state.timezone);
    const overdue = deadline.kind === "date" ? deadline.value < date : deadline.kind === "instant" && Date.parse(deadline.value) < now.getTime();
    const dueToday = deadline.kind === "date" ? deadline.value === date : deadline.kind === "instant" && localDate(new Date(deadline.value), state.timezone) === date;
    if (overdue) view.overdue.push(task);
    else if (day === date || dueToday) view.today.push(task);
    else if (day && day < date) view.carryover.push(task);
    else if (!day) view.undated.push(task);
  }
  view.inbox = [...new Map(state.inbox.filter(item => !item.deleted_at && item.status === "open").map(item => [item.id, item])).values()];
  view.blocks = state.calendar_blocks.filter(block => localDate(new Date(block.start), state.timezone) <= date && localDate(new Date(Date.parse(block.end) - 1), state.timezone) >= date);
  view.counts = { today: view.today.length, overdue: view.overdue.length, carryover: view.carryover.length, inbox: view.inbox.length };
  return view;
}
