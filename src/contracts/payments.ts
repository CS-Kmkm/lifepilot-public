import { isActual, type Expense, type Lifestyle, type PaymentPlan, type PaymentIndex } from "./lifestyle";

export function paymentProgress(life: Lifestyle, plan: PaymentPlan, index?: PaymentIndex) {
  const paid = index ? index.paidByPlan.get(plan.id) ?? 0 : (life.payment_matches ?? []).filter(m => m.plan_id === plan.id).reduce((sum, m) => sum + m.amount, 0);
  return { total: plan.amount, paid, remaining: plan.settlement ? 0 : plan.amount - paid, state: plan.cancelled ? "cancelled" : plan.settlement ? "manually_settled" : plan.legacy_zero ? "legacy_zero" : paid === 0 ? "open" : paid === plan.amount ? "settled" : "partial" } as const;
}
export function matchableAmount(life: Lifestyle, transaction: Expense, index?: PaymentIndex) {
  if (!isActual(transaction) || !["expense", "transfer"].includes(transaction.kind ?? "expense") || transaction.amount <= 0) return 0;
  const refunds = (transaction.kind ?? "expense") === "expense" ? index ? index.refunds.get(transaction.id) ?? 0 : life.expenses.filter(e => e.kind === "refund" && e.refund_of === transaction.id && isActual(e)).reduce((sum, e) => sum + e.amount, 0) : 0;
  return Math.max(0, transaction.amount - refunds);
}
export function allocatedAmount(life: Lifestyle, id: string, index?: PaymentIndex) { return index ? index.paidByActual.get(id) ?? 0 : (life.payment_matches ?? []).filter(m => m.transaction_id === id).reduce((sum, m) => sum + m.amount, 0); }
export function paymentImpact(life: Lifestyle, id: string) {
  const matches = (life.payment_matches ?? []).filter(m => m.transaction_id === id || m.plan_id === id);
  return matches.length ? `充当 ${matches.length}件・${matches.reduce((s, m) => s + m.amount, 0).toLocaleString("ja-JP")}円があります。無効になる訂正・取消・削除の前に支払予定で明示的に充当を取り消してください。` : "充当なし。予定と実績は別々に残ります。";
}
