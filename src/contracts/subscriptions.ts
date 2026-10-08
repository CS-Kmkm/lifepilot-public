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
