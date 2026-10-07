import { DomainError, type AppState, type NotificationDelivery } from "../../contracts/domain";
import { buildToday } from "./today";
import { addDays, localDate, localInstant, localTime } from "./time";

export interface NotificationSlot { id: string; local_date: string; slot_start: string; slot_end: string; }
export type NotificationOutcome = {state: "sent" | "failed" | "unknown"; at: Date; detail?: string};
export function notificationSlot(now: Date, timezone: string): NotificationSlot {
  const date = localDate(now, timezone);
  return { id: `morning:${timezone}:${date}`, local_date: date, slot_start: localInstant(date, "00:00", timezone).toISOString(), slot_end: localInstant(addDays(date, 1), "00:00", timezone).toISOString() };
}
const SEND_WINDOW_MINUTES = 60;
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
function withinSendWindow(local: string, sendTime: string): boolean {
  const start = minutes(sendTime), at = minutes(local);
  return Number.isFinite(start) && at >= start && at < Math.min(start + SEND_WINDOW_MINUTES, 24 * 60);
}
/** Pure preparation. Persist this record before an external sender can start. */
export function prepareMorningNotification(state: AppState, now: Date): NotificationDelivery | null {
  const settings = state.notification_settings;
  const displayDate = localDate(now, state.timezone);
  if (!settings.enabled || state.suppress_notifications_on === displayDate) return null;
  const instant = now.getTime();
  const existing = state.notification_deliveries.filter(record => Date.parse(record.slot_start) <= instant && instant < Date.parse(record.slot_end)).sort((a, b) => Date.parse(b.slot_start) - Date.parse(a.slot_start))[0];
  let slot: NotificationSlot;
  let timezone: string;
  if (existing) {
    if (existing.state !== "failed") return null;
    slot = existing;
    timezone = existing.timezone;
  } else {
    timezone = settings.timezone;
    slot = notificationSlot(now, timezone);
    // Applying a new zone only from a complete subsequent day avoids overlapping
    // daily rights and duplicate delivery after settings changes.
    if (state.notification_deliveries.some(record => Date.parse(record.slot_start) < Date.parse(slot.slot_end) && Date.parse(slot.slot_start) < Date.parse(record.slot_end))) return null;
    // A new slot is acquired only within [send_time, send_time+60min) of the local date, ending at 23:59 rather than
    // wrapping past midnight, so an hourly-precision scheduler still lands. A morning missed beyond it is not caught up.
    if (!withinSendWindow(localTime(now, timezone), settings.send_time)) return null;
    try { localInstant(slot.local_date, settings.send_time, timezone); } catch (error) { if (error instanceof DomainError) return null; throw error; }
  }
  const today = buildToday(state, now);
  const empty = Object.values(today.counts).every(count => count === 0);
  return {...slot, timezone, count_local_date: today.date, count_timezone: today.timezone, state: empty ? "skipped_empty" : "pending", counts: {...today.counts}, sent_at: null, detail: null};
}
/** Pure replacement. Unknown stays pending and must never be retried automatically. */
export function finishMorningNotification(state: AppState, deliveryId: string, outcome: NotificationOutcome): NotificationDelivery {
  const record = state.notification_deliveries.find(delivery => delivery.id === deliveryId);
  if (!record || record.state !== "pending") throw new DomainError("notification_conflict", "送信中の通知記録が保存されている必要があります。", 409);
  if (!Number.isFinite(outcome.at.getTime())) throw new DomainError("invalid_instant", "有効な結果確認日時を指定してください。");
  return {...record, counts: {...record.counts}, state: outcome.state === "unknown" ? "pending" : outcome.state, sent_at: outcome.state === "sent" ? outcome.at.toISOString() : null, detail: outcome.detail ?? (outcome.state === "unknown" ? "送信結果が不明なため、自動では再送しません。" : null)};
}
