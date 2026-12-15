import { dayCloseChangeFields, type DayCloseAction, type DayCloseChanges, type DayCloseItem, type EstimatedCategory, type EstimatedRow } from "@/contracts/lp2-day-close";

// The day close's pure helpers (#217): labels, the per-row choice and the request it becomes. No fetch, no DOM.
export const categoryLabels: Record<EstimatedCategory, string> = { activity: "活動", exercise: "運動", chore: "家事", food: "食事" };
export const actionLabels: Record<DayCloseAction, string> = { as_planned: "予定どおり", modified: "変更", not_done: "やらなかった" };
const maximumMinutes = 1440;

/** One row's choice. include=false leaves the row estimated (not sent); the edit fields start from the estimate. */
export interface RowChoice { include: boolean; action: DayCloseAction; title: string; minutes: string; note: string }
export const initialChoice = (row: EstimatedRow): RowChoice => ({ include: true, action: "as_planned", title: row.title, minutes: row.minutes === null ? "" : String(row.minutes), note: "" });

/** The estimate's time: the planned clock times, or none for a date-only plan or occurrence. */
export function timeLabel(row: EstimatedRow): string {
  return row.time.kind === "interval" ? `${row.time.start.slice(11, 16)}〜${row.time.end.slice(11, 16)}` : "時刻なし";
}

/** 変更's difference from the estimate: only the fields the row's source allows and the person actually changed. */
export function changesOf(row: EstimatedRow, choice: RowChoice): { changes: DayCloseChanges } | { error: string } {
  const fields = dayCloseChangeFields[row.source], changes: DayCloseChanges = {};
  if (fields.includes("title")) {
    const title = choice.title.trim();
    if (!title) return { error: "内容を入力してください。" };
    if (title !== row.title) changes.title = title;
  }
  if (fields.includes("duration_minutes") && choice.minutes.trim() !== (row.minutes === null ? "" : String(row.minutes))) {
    const minutes = Number(choice.minutes.trim());
    if (!/^\d+$/.test(choice.minutes.trim()) || minutes < 1 || minutes > maximumMinutes) return { error: `実際の時間を1〜${maximumMinutes}の分数で入力してください。` };
    changes.duration_minutes = minutes;
  }
  if (fields.includes("note") && choice.note.trim()) changes.note = choice.note.trim();
  if (!Object.keys(changes).length) return { error: "予定と違う内容を入力してください。予定のとおりなら「予定どおり」を選んでください。" };
  return { changes };
}

/** The request's items in the shown order, or each refused row's message. Excluded rows are not sent. */
export function buildItems(rows: EstimatedRow[], choiceOf: (row: EstimatedRow) => RowChoice): { items: DayCloseItem[]; errors: Record<string, string> } {
  const items: DayCloseItem[] = [], errors: Record<string, string> = {};
  for (const row of rows) {
    const choice = choiceOf(row);
    if (!choice.include) continue;
    const base = { ref_type: row.ref.type, ref_id: row.ref.id, revision: row.ref.revision, action: choice.action };
    if (choice.action !== "modified") { items.push(base); continue; }
    const changed = changesOf(row, choice);
    if ("error" in changed) errors[row.key] = changed.error;
    else items.push({ ...base, changes: changed.changes });
  }
  return { items, errors };
}

/** The day close page of a day; tz always, the date only when given. */
export const dayCloseHref = (tz: string, date?: string) => `/day-close?${new URLSearchParams(date ? { date, tz } : { tz })}`;
export const dayCloseUrl = (date: string, tz: string) => `/api/lp2/day-close?${new URLSearchParams({ date, tz })}`;
