import { createHash } from "node:crypto";
import type { AppState, Routine, Task } from "../../contracts/domain";
import { addDays, localDate, weekday } from "./time";
import { hasDeadline, isOpenTask } from "./today";

/** Stable UUIDv5 in the DNS namespace; identity survives retries and export/restore. */
export function routineOccurrenceId(routineId: string, date: string): string {
  const namespace = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex");
  const hash = createHash("sha1").update(namespace).update(`lifepilot:routine:${routineId}:${date}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function makeOccurrence(routine: Routine, date: string): Task {
  return { id: routineOccurrenceId(routine.id, date), title: routine.title, state: "scheduled", intended_on: date, deadline: {kind: "none"}, duration_minutes: null, preparation_minutes: null, planned_start: null, planned_end: null, priority: 0, version: 1, completed_at: null, routine_id: routine.id, occurrence_key: date, inbox_id: null, deleted_at: null };
}
/** Mutates only the supplied aggregate, to be called within its serialized transaction. */
export function syncRoutines(state: AppState, now: Date): void {
  const today = localDate(now, state.timezone);
  for (const routine of state.routines) {
    if (!routine.active) continue;
    const tasks = state.tasks.filter(task => task.routine_id === routine.id);
    let date: string;
    if (routine.kind === "weekly") {
      if (!routine.weekdays.length || routine.anchor_on > today) continue;
      date = today;
      while (!routine.weekdays.includes(weekday(date)) && date >= routine.anchor_on) date = addDays(date, -1);
      if (date < routine.anchor_on) continue;
      for (const task of tasks) {
        if (isOpenTask(task) && task.occurrence_key && task.occurrence_key < date && !hasDeadline(task)) {
          task.state = "missed";
          task.version += 1;
        }
      }
    } else {
      if (tasks.some(isOpenTask)) continue;
      const completions = tasks.filter(task => !task.deleted_at && task.state === "completed" && task.completed_at).map(task => localDate(new Date(task.completed_at!), state.timezone)).sort();
      const next = completions.length ? addDays(completions[completions.length - 1], routine.interval_days) : routine.anchor_on;
      date = next > routine.anchor_on ? next : routine.anchor_on;
    }
    if (!tasks.some(task => task.occurrence_key === date) && !state.deleted_ids.includes(routineOccurrenceId(routine.id, date))) state.tasks.push(makeOccurrence(routine, date));
  }
}
