import type { Lifestyle } from "./lifestyle";
import { paymentProgress } from "./payments";

export const contractStates = { unknown: "不明", trial: "試用中", active: "契約中", cancellation_requested: "解約申出済み", ending: "終了予定を確認済み", ended: "終了を確認済み" } as const;
export const managementStates = { active: "管理中", paused: "管理休止", retired: "管理終了" } as const;
export const paymentKinds = { subscription: "サブスク", housing: "住居", utilities: "光熱", water: "水道", telecom: "通信", insurance: "保険", tax: "税", public: "公的な支払", other: "その他" } as const;
export const billingIntervals = { unknown: "不明", monthly: "毎月", bimonthly: "隔月", quarterly: "3か月ごと", semiannual: "半年ごと", annual: "毎年", other: "その他" } as const;
const intervalMonths: Partial<Record<keyof typeof billingIntervals, number>> = { monthly: 1, bimonthly: 2, quarterly: 3, semiannual: 6, annual: 12 };
export interface SubscriptionTerms {
  name: string; contract_state: keyof typeof contractStates; management_state: keyof typeof managementStates;
  billing_on: string | null; renewal_on: string | null; notice_on: string | null; ends_on: string | null;
  amount: number | null; currency: string; interval: keyof typeof billingIntervals;
  evidence: string; confirmed_on: string | null;
  /** Added by #58 and filled by normalization; data saved before it is a subscription with a fixed amount. */
  kind?: keyof typeof paymentKinds; variable?: boolean;
}
/** Omitted fields keep the existing record's values, so an older client cannot silently reset them. */
export const withTermDefaults = (t: SubscriptionTerms, existing?: SubscriptionTerms): SubscriptionTerms => ({ ...t, kind: t.kind ?? existing?.kind ?? "subscription", variable: t.variable ?? existing?.variable ?? false });
/** Rent and utilities belong to the housing expense category; other kinds have no matching category. */
export const planCategory = (kind: SubscriptionTerms["kind"]) => kind === "housing" || kind === "utilities" || kind === "water" ? "housing" as const : "other" as const;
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
  return plan ? paymentProgress(life, plan) : { state: subscription.cycle.cancelled ? "cancelled" as const : amountPending(subscription) ? "amount_pending" as const : "unconfirmed" as const, paid: 0, remaining: 0, total: subscription.terms.amount };
}

const day = (date: string) => Number(date.slice(8));
const monthEnd = (date: string) => day(date) === new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0)).getUTCDate();
/** A JPY bill with a date that nobody confirmed or cancelled must be decided before advancing, or it would never become a plan.
 * Variable bills count even with an unknown amount: their amount is known only from the statement. */
export const needsBillDecision = (s: Subscription) => amountPending(s) || !s.cycle.confirmed && !s.cycle.cancelled && s.terms.currency === "JPY" && ((s.terms.amount ?? 0) > 0 || !!s.terms.variable) && !!s.terms.billing_on;
/** The owner confirmed that a JPY bill exists but not its amount. It stays unresolved until an amount (0 means no charge)
 * is entered or the bill is cancelled, so a bill learned later is not lost behind an advanced cycle. */
export function amountPending(s: Subscription) { return s.cycle.confirmed && !s.cycle.cancelled && !s.cycle.plan_id && s.terms.currency === "JPY" && s.terms.amount === null && !!s.terms.billing_on; }
/** Shift a date by whole months, clamping to month end without drifting below the anchor day. */
export function shiftByMonths(date: string, months: number, anchorDay = day(date)) {
  const total = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 + months, year = Math.floor(total / 12), month = total % 12 + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(anchorDay, new Date(Date.UTC(year, month, 0)).getUTCDate())).padStart(2, "0")}`;
}
/**
 * Editable suggestion for the next cycle; the owner still submits and confirms it. Unknown intervals suggest nothing.
 * Renewal and notice dates may follow a different cycle than billing (monthly bills, annual renewal) and no renewal
 * cycle is recorded, so they are never shifted automatically: past ones only get an opt-in estimate by the billing interval.
 */
export function nextCycleSuggestion(s: Subscription) {
  const t = s.terms, months = intervalMonths[t.interval];
  if (!months || !t.billing_on) return { billing_on: null, estimates: { renewal_on: null, notice_on: null } };
  // A month-end date may have been clamped; recover the day from earlier cycles across consecutive month-end clamps.
  let anchor = day(t.billing_on);
  if (monthEnd(t.billing_on)) for (const row of [...s.previous_cycles].reverse()) {
    const previous = row.terms.billing_on; if (!previous) break;
    anchor = Math.max(anchor, day(previous)); if (!monthEnd(previous)) break;
  }
  const estimate = (date: string | null) => date && date <= t.billing_on! ? shiftByMonths(date, months) : null;
  return { billing_on: shiftByMonths(t.billing_on, months, anchor), estimates: { renewal_on: estimate(t.renewal_on), notice_on: estimate(t.notice_on) } };
}
export const estimateLabels = { renewal_on: "更新日", notice_on: "申出期限" } as const;
type EstimatedDate = keyof typeof estimateLabels;
/** History reason suffixes: an opt-in billing-interval estimate, and the owner's later check of it against the contract. */
export const estimateReason = (keys: EstimatedDate[]) => keys.length ? `・${keys.map(k => estimateLabels[k]).join("と")}は請求間隔からの推定` : "";
export const estimateCheckedReason = (keys: EstimatedDate[]) => keys.length ? `・${keys.map(k => estimateLabels[k]).join("と")}を契約内容で確認` : "";
/** A date stays marked as estimated until it changes again or the owner records checking it; derived from history, so no stored flag. */
export function estimatedDates(s: Subscription): Record<EstimatedDate, boolean> {
  const result = { renewal_on: false, notice_on: false }, listed = (reason: string, pattern: RegExp, key: EstimatedDate) => reason.match(pattern)?.[1].split("と").includes(estimateLabels[key]) ?? false;
  let previous: SubscriptionTerms | null = null;
  for (const e of s.events) {
    for (const key of ["renewal_on", "notice_on"] as const) {
      if (!previous || e.terms[key] !== previous[key]) result[key] = !!e.terms[key] && listed(e.reason, /・([^・]+)は請求間隔からの推定$/, key);
      else if (listed(e.reason, /・([^・]+)を契約内容で確認$/, key)) result[key] = false;
    }
    previous = e.terms;
  }
  return result;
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
    const pending = amountPending(s), pendingMessage = `請求日 ${t.billing_on} の請求額が未確定です。明細の額（請求がなければ0円）を入力するか、請求を取消してから次の回へ進めます`;
    // An amount-pending final bill is an obligation, so it stays listed even after the contract ended or management retired.
    if (!open) { if (pending && t.billing_on && (t.billing_on < today || daysBetween(today, t.billing_on) <= 7)) items.push({ id: s.id, name: t.name, kind: "confirm", on: t.billing_on, message: `請求日 ${t.billing_on} の最終請求の額が未確定です。明細の額（請求がなければ0円）を入力するか、請求を取消してください` }); continue; }
    // A passed deadline stays visible until the owner records a request/end or corrects the date; it never implies cancellation.
    if (t.notice_on && !noticeHandled(t)) {
      const task = tasks.find(task => task.id === s.preparation_task_id && !task.deleted_at), left = daysBetween(today, t.notice_on), estimate = estimatedDates(s).notice_on ? "（請求間隔からの推定）" : "";
      if (left < 0) items.push({ id: s.id, name: t.name, kind: "notice_overdue", on: t.notice_on, message: `解約申出期限 ${t.notice_on}${estimate} を${-left}日過ぎ、申出の記録がありません。申し出たなら契約状態を更新し、続けるなら次の申出期限を確認して訂正してください（期限超過だけでは解約済みにしません）` });
      else if (left <= noticeDays) items.push({ id: s.id, name: t.name, kind: "notice", on: t.notice_on, message: `解約申出期限 ${t.notice_on}${estimate}（あと${left}日）・${task ? "準備タスクあり" : "続けるか判断してください"}` });
    }
    const ending = t.contract_state === "cancellation_requested" || t.contract_state === "ending";
    if (t.billing_on && t.billing_on < today && needsBillDecision(s)) items.push({ id: s.id, name: t.name, kind: "confirm", on: t.billing_on, message: pending ? pendingMessage : `請求日 ${t.billing_on} を過ぎ、請求内容が未確認です。確認するか取消してから次の回へ進めます` });
    else if (t.billing_on && t.billing_on < today) items.push({ id: s.id, name: t.name, kind: "advance", on: t.billing_on, message: ending ? `請求日 ${t.billing_on} を過ぎました。終了までに次の請求がある場合だけ進めてください` : `請求日 ${t.billing_on} を過ぎました。次の回へ進めてください` });
    else if (t.billing_on && daysBetween(today, t.billing_on) <= 7 && (pending || !s.cycle.confirmed && !s.cycle.cancelled)) items.push({ id: s.id, name: t.name, kind: "confirm", on: t.billing_on, message: pending ? pendingMessage : `次回請求 ${t.billing_on} が近く、請求内容が未確認です` });
  }
  return items.sort((a, b) => a.on.localeCompare(b.on) || a.name.localeCompare(b.name));
}
/** Latest owner-confirmed amount of a variable payment, shown only as a reference, never as a plan or forecast. */
export function referenceAmount(s: Subscription, life?: Lifestyle): { amount: number; billing_on: string | null } | null {
  const rows = [{ cycle: s.cycle, terms: s.terms }, ...[...s.previous_cycles].reverse()];
  const cancelled = (c: Subscription["cycle"]) => c.cancelled || !!c.plan_id && !!life?.payment_plans?.find(p => p.id === c.plan_id)?.cancelled;
  const row = rows.find(r => r.cycle.confirmed && !cancelled(r.cycle) && r.terms.amount !== null && r.terms.currency === s.terms.currency);
  return row ? { amount: row.terms.amount!, billing_on: row.terms.billing_on } : null;
}
/** Comparison only: amounts per interval ÷ months are never actuals; variable payments use their latest confirmed amount
 * as a separate reference; foreign currency and unknown amounts stay outside the JPY figures. */
export function subscriptionTotals(life: Lifestyle) {
  let fixed = 0, variable = 0; const excluded: string[] = [], foreign: string[] = [];
  for (const s of life.subscriptions ?? []) {
    const t = s.terms, months = intervalMonths[t.interval], amount = t.variable ? referenceAmount(s, life)?.amount ?? null : t.amount;
    if (t.contract_state === "ended" || t.management_state === "retired") continue;
    if (amount === null || !months) excluded.push(t.name);
    else if (t.currency !== "JPY") foreign.push(`${t.name} ${amount} ${t.currency}（${billingIntervals[t.interval]}${t.variable ? "・直近確認額" : ""}）`);
    else if (t.variable) variable += amount / months; else fixed += amount / months;
  }
  return { fixed: Math.round(fixed), variable_reference: Math.round(variable), excluded, foreign };
}
