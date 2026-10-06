import type { AppState, Task } from "../../contracts/domain";
import { lunchPreferences, lunchSources, unknownWorkday, workModes, type WorkdayContext, type WorkSchedule } from "../../contracts/workdays";
import { addDays, dateEpoch, localDate, weekday } from "./time";

/** Dates are local calendar identities, never parsed as UTC instants. Overrides replace the full context. */
export function resolveWorkday(state: Pick<AppState, "work_schedule">, date: string): WorkdayContext {
  dateEpoch(date);
  return { ...(state.work_schedule?.overrides.find(item => item.date === date)?.context ?? state.work_schedule?.weekdays[String(weekday(date))] ?? unknownWorkday()) };
}
export function workdayLabel(context: WorkdayContext): string {
  return `${workModes[context.mode]}・${lunchPreferences[context.lunch]}・調達 ${lunchSources[context.source]}`;
}
export function workdayMismatch(task: Task, context: WorkdayContext): boolean {
  const condition = task.workday_condition;
  return !!condition && (["mode", "lunch", "source"] as const).some(key => condition[key] !== null && condition[key] !== context[key]);
}
export function lunchNeeds(state: Pick<AppState, "work_schedule" | "lifestyle">, start: string, days = 7) {
  return Array.from({ length: days }, (_, i) => {
    const date = addDays(start, i), context = resolveWorkday(state, date);
    const meals = state.lifestyle.meals.filter(meal => meal.date === date && meal.slot === "lunch");
    const demand = context.lunch === "unknown" ? "unknown" : context.lunch === "skip" ? "none" : "one";
    return { date, context, meals, demand, candidate: demand === "one" && context.source !== "unknown" && meals.length === 0,
      reason: meals.length ? "保存済みの昼食を維持します。変更は食事の編集で確認してください。" : demand === "unknown" ? "昼食の意向が不明です。必要なら設定してください。" : demand === "none" ? "本人の指定により昼食候補はありません。" : context.source === "unknown" ? "調達方法を確認してから食事を計画できます。" : `${workdayLabel(context)}の昼食1食の候補。採用前は食品需要・予定に含みません。` };
  });
}
export function workdayImpacts(state: Pick<AppState, "work_schedule" | "lifestyle" | "tasks" | "timezone">, schedule: WorkSchedule) {
  const changed = (date: string) => workdayLabel(resolveWorkday(state, date)) !== workdayLabel(resolveWorkday({ work_schedule: schedule }, date));
  const impacts: { id: string; date: string; title: string; kind: "meal" | "task"; reason: string; alternatives: string }[] = [];
  for (const meal of state.lifestyle.meals) {
    if (meal.slot !== "lunch" || !changed(meal.date)) continue;
    const context = resolveWorkday({ work_schedule: schedule }, meal.date);
    const mismatch = context.lunch === "skip" || context.source !== "unknown" && context.source !== meal.source || context.lunch !== "unknown" && context.lunch !== (meal.serving_context ?? "unknown");
    impacts.push({ id: meal.id, date: meal.date, title: meal.title, kind: "meal", reason: `${meal.status === "eaten" ? "食事実績" : "確定した食事予定"}は維持。変更後: ${workdayLabel(context)}${mismatch ? "。昼食の意向・調達方法との違いを確認してください。" : "。"}`, alternatives: meal.status === "eaten" ? "実績を維持。誤記の場合だけ食事画面で訂正。" : "現予定を維持／食事画面で調達方法・食べ方を変更／予定を見送る。" });
  }
  for (const task of state.tasks) {
    if (task.deleted_at || task.state !== "scheduled" || !task.planned_start) continue;
    const date = localDate(new Date(task.planned_start), state.timezone);
    if (!changed(date)) continue;
    const context = resolveWorkday({ work_schedule: schedule }, date);
    impacts.push({ id: task.id, date, title: task.title, kind: "task", reason: `採用済み日時を維持。変更後: ${workdayLabel(context)}${workdayMismatch(task, context) ? "。指定した配置条件と一致しません。" : "。利用可能枠は別の設定です。"}`, alternatives: "現予定を維持／タスクの条件を確認／本人が延期して配置候補を作り直す。" });
  }
  return impacts;
}
