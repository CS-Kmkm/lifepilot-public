import { DomainError } from "../../contracts/domain";
import { allocatedAmount, matchableAmount } from "../../contracts/payments";
import { allocations, paymentIndex, type Expense, type Lifestyle, type ProposedPaymentTransaction } from "../../contracts/lifestyle";

export function proposedPayment(e: Expense): ProposedPaymentTransaction { return { status: "unconfirmed_draft", kind: e.kind === "transfer" ? "transfer" : "expense", amount: e.amount, original_confirmation: e.confirmation ?? "confirmed", account_id: e.account_id ?? null, destination_account_id: e.destination_account_id ?? null, allocations: structuredClone(allocations(e)) }; }

/** Normalize only after the source backup hash has been verified. IDs do not change. */
export function normalizePayments(life: Lifestyle) {
  life.payment_plans ??= []; life.payment_matches ??= [];
  const converts = (e: Expense) => e.status === "planned" && ["expense", "transfer"].includes(e.kind ?? "expense");
  const planIds = new Set(life.payment_plans.map(p => p.id));
  const mealsByExpense = new Map<string, Lifestyle["meals"]>(), shoppingByExpense = new Map<string, Lifestyle["shopping"]>();
  for (const m of life.meals) if (m.expense_id) { const rows = mealsByExpense.get(m.expense_id) ?? []; rows.push(m); mealsByExpense.set(m.expense_id, rows); }
  for (const s of life.shopping) if (s.expense_id) { const rows = shoppingByExpense.get(s.expense_id) ?? []; rows.push(s); shoppingByExpense.set(s.expense_id, rows); }
  for (const e of life.expenses.filter(converts)) {
    const shopping = shoppingByExpense.get(e.id) ?? [];
    if (e.shopping_id || shopping.some(s => s.status === "purchased")) throw new DomainError("payment_migration", `「${e.title}」の旧支払予定が購入済みの買い物を参照しています。購入実績を確認して訂正したバックアップを選んでください`, 409);
    if (planIds.has(e.id)) throw new DomainError("payment_migration", "旧予定と支払予定のIDが重複しています", 409);
    const linked = mealsByExpense.get(e.id) ?? [];
    if (e.meal_id && (linked.length !== 1 || linked[0].id !== e.meal_id || linked[0].status !== "planned")) throw new DomainError("invalid_backup", "旧予定の食事管理関係が不正で、一意に復元できません");
    life.payment_plans.push({ id: e.id, version: e.version, title: e.title, due_on: e.date, amount: e.amount, kind: e.kind === "transfer" ? "transfer" : "expense", currency: "JPY", category: e.category, store: e.store, source: e.source ?? "manual", cancelled: false, proposed_transaction: proposedPayment(e), ...(e.amount === 0 ? { legacy_zero: true as const } : {}) });
    planIds.add(e.id);
    for (const m of linked) { m.expense_id = null; if (e.meal_id === m.id) m.payment_plan_id = e.id; m.version++; }
    for (const s of shopping) { s.expense_id = null; s.version++; }
  }
  life.expenses = life.expenses.filter(e => !converts(e));
  for (const m of life.meals) m.payment_plan_id ??= null;
}
export function validatePayments(life: Lifestyle, backup = false) {
  const fail = (message: string) => { throw new DomainError(backup ? "invalid_backup" : "payment_dependency", message, backup ? 400 : 409); };
  const plans = new Map((life.payment_plans ?? []).map(p => [p.id, p]));
  const index = paymentIndex(life), actuals = index.actuals;
  for (const p of plans.values()) if (p.settlement) {
    const paid = index.paidByPlan.get(p.id) ?? 0, s = p.settlement;
    if (p.cancelled || p.legacy_zero || !s.reason.trim() || !Number.isFinite(Date.parse(s.at)) || paid <= 0 || paid >= p.amount || s.paid !== paid || s.shortfall !== p.amount - paid) fail(`「${p.title}」の手動精算と充当が一致しません。先に予定を再開してください`);
  }
  const accounts = new Set((life.accounts ?? []).map(a => a.id));
  for (const p of plans.values()) if (p.proposed_transaction) {
    const d = p.proposed_transaction;
    if ([d.account_id, d.destination_account_id].some(id => id && !accounts.has(id)) || (d.kind === "expense" ? !d.allocations.length || d.allocations.reduce((s, l) => s + l.amount, 0) !== d.amount || !!d.destination_account_id : d.allocations.length !== 0 || (!!d.account_id && d.account_id === d.destination_account_id))) fail(`「${p.title}」の未確認の移行元案・口座・内訳を確認してください`);
  }
  for (const m of life.payment_matches ?? []) {
    const p = plans.get(m.plan_id), e = actuals.get(m.transaction_id);
    if (!p || !e || p.cancelled || p.kind !== (e.kind ?? "expense") || p.currency !== e.currency || !Number.isSafeInteger(m.amount) || m.amount <= 0 || matchableAmount(life, e, index) === 0) fail(`充当先の予定・確認済み実績が無効です（${p?.title ?? m.plan_id}）。先に充当を取り消してください`);
  }
  for (const p of plans.values()) if ((index.paidByPlan.get(p.id) ?? 0) > p.amount) fail(`「${p.title}」の充当が予定総額${p.amount}円を超えます。先に充当を取り消してください`);
  for (const e of actuals.values()) {
    const used = allocatedAmount(life, e.id, index), available = matchableAmount(life, e, index);
    if (used > available) fail(`「${e.title}」は充当${used}円に対し返金後の利用可能額が${available}円です。先に充当を取り消してください`);
  }
  const managed = new Set<string>();
  for (const m of life.meals) if (m.payment_plan_id) {
    const p = plans.get(m.payment_plan_id);
    if (!p || p.kind !== "expense" || managed.has(p.id)) fail("食事の支払予定参照が不正です");
    managed.add(m.payment_plan_id);
  }
}
export function paymentTombstones(life: Lifestyle, deleted: Set<string>) {
  life.payment_plans = (life.payment_plans ?? []).filter(p => !deleted.has(p.id));
  const accounts = new Set((life.accounts ?? []).map(a => a.id));
  for (const p of life.payment_plans) if (p.proposed_transaction) {
    let changed = false;
    for (const key of ["account_id", "destination_account_id"] as const) if (p.proposed_transaction[key] && !accounts.has(p.proposed_transaction[key]!)) { p.proposed_transaction[key] = null; changed = true; }
    if (changed) p.version++;
  }
  const plans = new Set(life.payment_plans.map(p => p.id)), actuals = new Set(life.expenses.map(e => e.id));
  life.payment_matches = (life.payment_matches ?? []).filter(m => !deleted.has(m.id) && plans.has(m.plan_id) && actuals.has(m.transaction_id));
  const index = paymentIndex(life);
  for (const p of life.payment_plans) if (p.settlement && p.settlement.paid !== (index.paidByPlan.get(p.id) ?? 0)) { delete p.settlement; p.version++; }
  for (const m of life.meals) if (m.payment_plan_id && !plans.has(m.payment_plan_id)) { m.payment_plan_id = null; m.version++; }
}
