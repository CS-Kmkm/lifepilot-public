import { DomainError, type AppState, type Placement, type TimeWindow } from "../../contracts/domain";
import { unmetPrerequisites } from "../../contracts/dependencies";
import { actionDate, isEligibleTask, isOpenTask } from "./today";
import { dateEpoch, localDate, localInstant, weekday } from "./time";

export function resolveWindows(state: AppState, date: string): TimeWindow[] {
  dateEpoch(date);
  const override = state.day_overrides.find(value => value.date === date);
  return (override ? override.windows : state.weekly_template.weekdays[String(weekday(date))] ?? []).map(window => ({...window}));
}
import { resolveWorkday, workdayLabel, workdayMismatch } from "./workdays";

type Interval = {start: number; end: number};
const overlaps = (a: Interval, b: Interval) => Math.max(a.start, b.start) < Math.min(a.end, b.end);
function subtract(interval: Interval, occupied: Interval[]): Interval[] {
  let pieces = [interval];
  for (const block of occupied) pieces = pieces.flatMap(piece => !overlaps(piece, block) ? [piece] : [{start: piece.start, end: Math.min(piece.end, block.start)}, {start: Math.max(piece.start, block.end), end: piece.end}].filter(value => value.start < value.end));
  return pieces;
}
export function createPlacements(state: AppState, date: string, now: Date): {placements: Placement[]; reasons: string[]} {
  dateEpoch(date);
  const context = resolveWorkday(state, date);
  const reasons: string[] = [`勤務・昼食: ${workdayLabel(context)}。利用可能枠は本人の設定を使用します。`];
  const placements: Placement[] = [];
  if (date < localDate(now, state.timezone)) return {placements, reasons: ["過去の日付への配置は手動で確認してください。"]};
  let windows: Interval[];
  try {
    windows = resolveWindows(state, date).map(window => {
      const start = localInstant(date, window.start, state.timezone).getTime();
      const end = localInstant(date, window.end, state.timezone).getTime();
      if (start >= end || !Number.isInteger(window.reserve_minutes) || window.reserve_minutes < 0) throw new DomainError("invalid_window", "利用可能枠は同じ日内で指定し、予備時間は0以上にしてください。");
      return {start: Math.max(start, now.getTime()), end: Math.max(start, end - window.reserve_minutes * 60000)};
    }).filter(window => window.start < window.end).sort((a, b) => a.start - b.start);
  } catch (error) {
    if (error instanceof DomainError) return {placements, reasons: [error.message]};
    throw error;
  }
  if (!windows.length) return {placements, reasons: ["配置に使える利用可能枠がありません。", ...state.tasks.filter(task => isEligibleTask(state, task)).flatMap(task => {
    const unmet = unmetPrerequisites(state, task);
    return unmet.length ? [`${task.title}: 未完了の前提: ${unmet.map(item => item.title).join("、")}。`] : [];
  })]};
  const occupied: Interval[] = state.calendar_blocks.map(block => ({start: Date.parse(block.start), end: Date.parse(block.end)}));
  for (const task of state.tasks.filter(isOpenTask)) {
    if (!task.planned_start || !task.planned_end) continue;
    const start = Date.parse(task.planned_start), end = Date.parse(task.planned_end);
    if (task.preparation_minutes === null) {
      // Its preparation may begin anywhere before the body. Do not claim any
      // earlier window is free; windows strictly after its end remain usable.
      occupied.push({start: Number.NEGATIVE_INFINITY, end});
      if (windows.some(window => window.start < end)) reasons.push(`${task.title}: 採用済み予定の準備時間が不明です。予定の前に配置できるか確認してください。`);
    } else occupied.push({start: start - task.preparation_minutes * 60000, end});
  }
  const candidates = state.tasks.filter(task => isEligibleTask(state, task) && !task.planned_start && (!actionDate(task, state.timezone) || actionDate(task, state.timezone)! <= date)).sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  for (const task of candidates) {
    if (workdayMismatch(task, context)) { reasons.push(`${task.title}: 勤務・昼食・調達方法の指定条件が一致しないため未配置です。設定または延期先を確認してください。`); continue; }
    const unmet = unmetPrerequisites(state, task);
    if (unmet.length) { reasons.push(`${task.title}: 未完了の前提: ${unmet.map(item => item.title).join("、")}。前提を完了・見送りするまで配置候補を待ちます。`); continue; }
    if (task.duration_minutes === null || task.preparation_minutes === null) {
      reasons.push(`${task.title}: 所要時間と準備時間を確認してください。`);
      continue;
    }
    if (task.duration_minutes <= 0) {
      reasons.push(`${task.title}: 作業時間が0分のタスクは時刻付きの配置候補に含めません。`);
      continue;
    }
    if (task.deadline.kind === "date" && task.deadline.value <= date) {
      reasons.push(`${task.title}: 期限当日以降の実行は本人による確認が必要です。`);
      continue;
    }
    const limit = task.deadline.kind === "instant" ? Date.parse(task.deadline.value) : Number.POSITIVE_INFINITY;
    const needed = (task.duration_minutes + task.preparation_minutes) * 60000;
    if (needed <= 0) { reasons.push(`${task.title}: 配置する時間を確認してください。`); continue; }
    const free = windows.flatMap(window => subtract({start: window.start, end: Math.min(window.end, limit)}, occupied));
    const fit = free.find(piece => piece.start + needed <= piece.end);
    if (!fit) { reasons.push(`${task.title}: 期限までに準備と作業が収まる空き枠がありません。`); continue; }
    const start = fit.start + task.preparation_minutes * 60000;
    const end = start + task.duration_minutes * 60000;
    placements.push({task_id: task.id, start: new Date(start).toISOString(), end: new Date(end).toISOString(), preparation_minutes: task.preparation_minutes});
    occupied.push({start: fit.start, end});
    reasons.push(`${task.title}: 準備込みで利用可能枠に収まります。予備時間と既存の予定を確保しています。`);
  }
  return {placements, reasons};
}
