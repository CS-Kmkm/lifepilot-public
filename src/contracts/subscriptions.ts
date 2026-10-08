import type { Lifestyle } from "./lifestyle";
import { paymentProgress } from "./payments";

export const contractStates = { unknown: "不明", trial: "試用中", active: "契約中", cancellation_requested: "解約申出済み", ending: "終了予定を確認済み", ended: "終了を確認済み" } as const;
export const managementStates = { active: "管理中", paused: "管理休止", retired: "管理終了" } as const;
export interface SubscriptionTerms {
  name: string; contract_state: keyof typeof contractStates; management_state: keyof typeof managementStates;
  billing_on: string | null; renewal_on: string | null; notice_on: string | null; ends_on: string | null;
  amount: number | null; currency: string; interval: "unknown" | "monthly" | "annual" | "other";
  evidence: string; confirmed_on: string | null;
}
export interface SubscriptionEvent { id: string; at: string; kind: "save" | "bill_confirm" | "bill_cancel" | "prepare" | "task_unlink"; reason: string; terms: SubscriptionTerms; }
export interface Subscription {
  id: string; version: number; terms: SubscriptionTerms;
  cycle: { id: string; plan_id: string | null; confirmed: boolean; cancelled: boolean; evidence: string; confirmed_on: string | null };
  preparation_task_id: string | null; events: SubscriptionEvent[];
  detached_plans: { cycle_id: string; plan_id: string; terms: SubscriptionTerms }[];
  previous_cycles: { cycle: Subscription["cycle"]; terms: SubscriptionTerms }[];
}
export function subscriptionBill(life: Lifestyle, subscription: Subscription) {
  const plan = (life.payment_plans ?? []).find(p => p.id === subscription.cycle.plan_id);
  return plan ? paymentProgress(life, plan) : { state: subscription.cycle.cancelled ? "cancelled" as const : "unconfirmed" as const, paid: 0, remaining: 0, total: subscription.terms.amount };
}

const day = (date: string) => Number(date.slice(8));
const monthEnd = (date: string) => day(date) === new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0)).getUTCDate();
/** A past-due positive JPY bill nobody confirmed or cancelled must be decided before advancing, or it would never become a plan. */
export const needsBillDecision = (s: Subscription) => !s.cycle.confirmed && !s.cycle.cancelled && s.terms.currency === "JPY" && (s.terms.amount ?? 0) > 0 && !!s.terms.billing_on;
/** Shift a date by one billing interval, clamping to month end without drifting below the anchor day. */
export function shiftByInterval(date: string, interval: "monthly" | "annual", anchorDay = day(date)) {
  const total = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 + (interval === "monthly" ? 1 : 12), year = Math.floor(total / 12), month = total % 12 + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(anchorDay, new Date(Date.UTC(year, month, 0)).getUTCDate())).padStart(2, "0")}`;
}
/** Editable suggestion for the next cycle; the owner still submits and confirms it. Unknown intervals suggest nothing. */
export function nextCycleSuggestion(s: Subscription) {
  const t = s.terms, interval = t.interval === "monthly" || t.interval === "annual" ? t.interval : null;
  if (!interval || !t.billing_on) return { billing_on: null, renewal_on: t.renewal_on, notice_on: t.notice_on };
  const previous = s.previous_cycles.at(-1)?.terms.billing_on, anchor = monthEnd(t.billing_on) && previous ? Math.max(day(t.billing_on), day(previous)) : day(t.billing_on);
  const roll = (date: string | null) => date && date <= t.billing_on! ? shiftByInterval(date, interval) : date;
  return { billing_on: shiftByInterval(t.billing_on, interval, anchor), renewal_on: roll(t.renewal_on), notice_on: roll(t.notice_on) };
}
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
/** Requested, ending or ended contracts no longer need the notice deadline. */
export const noticeHandled = (t: SubscriptionTerms) => ["cancellation_requested", "ending", "ended"].includes(t.contract_state);
export interface SubscriptionAttention { id: string; name: string; kind: "notice" | "notice_overdue" | "advance" | "confirm"; on: string; message: string }
/** Items needing the owner's look; paused management keeps contract deadlines and bills visible. */
export function subscriptionAttention(life: Lifestyle, tasks: { id: string; deleted_at: string | null }[], today: string, noticeDays = 14): SubscriptionAttention[] {
  const items: SubscriptionAttention[] = [];
  for (const s of life.subscriptions ?? []) {
    const t = s.terms, open = t.contract_state !== "ended" && t.management_state !== "retired";
    if (!open) continue;
    // A passed deadline stays visible until the owner records a request/end or corrects the date; it never implies cancellation.
    if (t.notice_on && !noticeHandled(t)) {
      const task = tasks.find(task => task.id === s.preparation_task_id && !task.deleted_at), left = daysBetween(today, t.notice_on);
      if (left < 0) items.push({ id: s.id, name: t.name, kind: "notice_overdue", on: t.notice_on, message: `解約申出期限 ${t.notice_on} を${-left}日過ぎ、申出の記録がありません。申し出たなら契約状態を更新し、続けるなら次の申出期限を確認して訂正してください（期限超過だけでは解約済みにしません）` });
      else if (left <= noticeDays) items.push({ id: s.id, name: t.name, kind: "notice", on: t.notice_on, message: `解約申出期限 ${t.notice_on}（あと${left}日）・${task ? "準備タスクあり" : "続けるか判断してください"}` });
    }
    const ending = t.contract_state === "cancellation_requested" || t.contract_state === "ending";
    if (t.billing_on && t.billing_on < today && needsBillDecision(s)) items.push({ id: s.id, name: t.name, kind: "confirm", on: t.billing_on, message: `請求日 ${t.billing_on} を過ぎ、請求内容が未確認です。確認するか取消してから次の回へ進めます` });
    else if (t.billing_on && t.billing_on < today) items.push({ id: s.id, name: t.name, kind: "advance", on: t.billing_on, message: ending ? `請求日 ${t.billing_on} を過ぎました。終了までに次の請求がある場合だけ進めてください` : `請求日 ${t.billing_on} を過ぎました。次の回へ進めてください` });
    else if (t.billing_on && daysBetween(today, t.billing_on) <= 7 && !s.cycle.confirmed && !s.cycle.cancelled) items.push({ id: s.id, name: t.name, kind: "confirm", on: t.billing_on, message: `次回請求 ${t.billing_on} が近く、請求内容が未確認です` });
  }
  return items.sort((a, b) => a.on.localeCompare(b.on) || a.name.localeCompare(b.name));
}
/** Comparison only: annual ÷ 12 is never an actual; foreign currency and unknown amounts stay outside the JPY figure. */
export function subscriptionTotals(life: Lifestyle) {
  let monthly = 0, annual = 0; const excluded: string[] = [], foreign: string[] = [];
  for (const s of life.subscriptions ?? []) {
    const t = s.terms;
    if (t.contract_state === "ended" || t.management_state === "retired") continue;
    if (t.amount === null || (t.interval !== "monthly" && t.interval !== "annual")) excluded.push(t.name);
    else if (t.currency !== "JPY") foreign.push(`${t.name} ${t.amount} ${t.currency}/${t.interval === "monthly" ? "月" : "年"}`);
    else if (t.interval === "monthly") monthly += t.amount; else annual += t.amount;
  }
  return { monthly, annual_monthly: Math.round(annual / 12), annual, excluded, foreign };
}
