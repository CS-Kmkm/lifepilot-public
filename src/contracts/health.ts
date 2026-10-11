export const healthKinds = { sleep: "睡眠", activity: "活動", weight: "体重", condition: "体調" } as const;
export interface HealthRecord {
  id: string; version: number; date: string; kind: keyof typeof healthKinds;
  source: string; confirmed: boolean; note: string;
  /** A recorded interval is not evidence of actual sleep. */
  interval_start: string | null; interval_end: string | null;
  value: number | null; unit: "minutes" | "steps" | "kg" | "score";
}
export interface ExercisePlan { id: string; version: number; date: string; title: string; minutes: number | null; state: "planned" | "skipped"; result_id: string | null; }
export interface ExerciseResult { id: string; version: number; date: string; title: string; minutes: number | null; source: string; confirmed: boolean; }
export interface Health { records: HealthRecord[]; plans: ExercisePlan[]; results: ExerciseResult[]; sleep_target_minutes: number | null; }
export const emptyHealth = (): Health => ({ records: [], plans: [], results: [], sleep_target_minutes: null });
export function healthSummary(health: Health, from: string, through: string) {
  const records = health.records.filter(r => r.date >= from && r.date <= through);
  const sleep = records.filter(r => r.kind === "sleep" && r.confirmed && r.value !== null);
  const exercise = health.results.filter(r => r.date >= from && r.date <= through && r.confirmed && r.minutes !== null);
  const sumActivity = (unit: "minutes" | "steps") => { const rows = records.filter(r => r.kind === "activity" && r.unit === unit && r.confirmed && r.value !== null); return rows.length ? rows.reduce((n, r) => n + r.value!, 0) : null; };
  const average = (kind: "weight" | "condition") => { const rows = records.filter(r => r.kind === kind && r.confirmed && r.value !== null); return rows.length ? rows.reduce((n, r) => n + r.value!, 0) / rows.length : null; };
  const sleepAverage = sleep.length ? sleep.reduce((n, r) => n + r.value!, 0) / sleep.length : null;
  return { records, sleep_count: sleep.length, sleep_average_minutes: sleepAverage,
    sleep_target_difference: sleepAverage === null || health.sleep_target_minutes === null ? null : sleepAverage - health.sleep_target_minutes,
    exercise_count: exercise.length, exercise_minutes: exercise.length ? exercise.reduce((n, r) => n + r.minutes!, 0) : null,
    activity_minutes: sumActivity("minutes"), activity_steps: sumActivity("steps"), weight_average_kg: average("weight"), condition_average_score: average("condition"),
    unknown_count: records.filter(r => !r.confirmed || r.value === null).length };
}
