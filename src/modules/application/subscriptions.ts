import { randomUUID } from "node:crypto";
import { DomainError, type AppState, type CommandResult } from "../../contracts/domain";
import type { Lifestyle, PaymentPlan } from "../../contracts/lifestyle";
import { amountPending, planCategory, withTermDefaults, type Subscription, type SubscriptionEvent, type SubscriptionTerms } from "../../contracts/subscriptions";
import type { ValidatedCommand } from "./commands";
import { validatePayments } from "./payments";
import { localDate } from "../rules/time";

/** Fills #58 term fields in place for data saved before them, so current terms and their latest event stay identical. */
export function normalizeSubscriptions(life: Lifestyle) {
  life.subscriptions ??= [];
  const fill = (t: Partial<SubscriptionTerms>) => { t.kind ??= "subscription"; t.variable ??= false; };
  for (const s of life.subscriptions) for (const t of [s.terms, ...s.events.map(e => e.terms), ...s.previous_cycles.map(c => c.terms), ...s.detached_plans.map(p => p.terms)]) fill(t);
}
const fail = (message: string, backup = false): never => { throw new DomainError(backup ? "invalid_backup" : "subscription_dependency", message, backup ? 400 : 409); };
function event(s: Subscription, kind: SubscriptionEvent["kind"], reason: string, now: Date) { s.events.push({ id: randomUUID(), at: now.toISOString(), kind, reason, terms: structuredClone(s.terms) }); }
export function validateSubscriptions(life: Lifestyle, backup = false) {
  const used = new Set<string>(), ids = new Set<string>(), tasks = new Set<string>();
  for (const s of life.subscriptions ?? []) {
    for (const id of [s.id, s.cycle.id, ...s.events.map(e => e.id), ...s.previous_cycles.map(c => c.cycle.id)]) { if (ids.has(id)) fail("定期の支払・請求回・履歴のIDが重複しています", backup); ids.add(id); }
    const c = s.cycle, t = s.terms;
    if (new Set(s.detached_plans.map(p => p.cycle_id)).size !== s.detached_plans.length || s.detached_plans.some(p => ![c.id, ...s.previous_cycles.map(c => c.cycle.id)].includes(p.cycle_id))) fail("保持した取消予定の請求回が不正です", backup);
    if (s.events.at(-1)?.terms && JSON.stringify(s.events.at(-1)!.terms) !== JSON.stringify(t)) fail("定期の支払の最新条件と履歴が一致しません", backup);
    for (const cycle of [c, ...s.previous_cycles.map(row => row.cycle)]) {
      if (cycle.confirmed && (!cycle.evidence || !cycle.confirmed_on) || !cycle.confirmed && (cycle.evidence !== "" || cycle.confirmed_on !== null) || cycle.plan_id && !cycle.confirmed) fail("請求回の確認根拠が不正です", backup);
      if (cycle.plan_id && s.detached_plans.some(p => p.cycle_id === cycle.id)) fail("同じ請求回に複数の予定参照があります", backup);
    }
    const dates = [...s.previous_cycles.map(row => row.terms.billing_on), t.billing_on].filter((d): d is string => !!d);
    if (dates.some((d, i) => i > 0 && d <= dates[i - 1])) fail("請求回の請求日は古い回から順に後の日付にしてください", backup);
    for (const row of s.detached_plans) if (row.cycle_id === c.id && life.payment_plans?.find(p => p.id === row.plan_id)?.cancelled !== true) fail("参考情報へ訂正した請求の予定は取消済みにしてください", backup);
    if (s.preparation_task_id) { if (tasks.has(s.preparation_task_id)) fail("解約準備タスクの参照が重複しています", backup); tasks.add(s.preparation_task_id); }
    for (const row of [{ cycle: c, terms: t }, ...s.previous_cycles, ...s.detached_plans.map(p => ({ cycle: { plan_id: p.plan_id }, terms: p.terms }))]) {
      if (!row.cycle.plan_id) continue;
      const p = (life.payment_plans ?? []).find(p => p.id === row.cycle.plan_id), terms = row.terms;
      if (!p || used.has(p.id) || p.kind !== "expense" || p.currency !== "JPY" || terms.currency !== "JPY" || terms.amount === null || terms.amount <= 0 || p.amount !== terms.amount || p.due_on !== terms.billing_on || row.cycle === c && p.title !== `${terms.name}・次回請求`) fail("定期の支払の請求と支払予定が一致しません。定期の支払の画面で訂正してください", backup);
      used.add(p!.id);
    }
  }
}
export function validateSubscriptionTasks(state: Pick<AppState, "lifestyle" | "tasks">, backup = false) {
  for (const s of state.lifestyle.subscriptions ?? []) if (s.preparation_task_id && !state.tasks.some(t => t.id === s.preparation_task_id)) fail("解約準備タスクの参照がありません", backup);
}

export function syncHistoricalSubscriptionPlan(life: Lifestyle, command: ValidatedCommand, now: Date) {
  if (command.kind !== "payment.plan.save" && command.kind !== "payment.plan.delete") return;
  const id = command.payload.id; if (!id) return;
  const p = life.payment_plans?.find(p => p.id === id);
  for (const s of life.subscriptions ?? []) {
    const before = s.version;
    for (const row of s.previous_cycles) if (row.cycle.plan_id === id) {
      if (p) { row.terms.amount = p.amount; row.terms.billing_on = p.due_on; } else row.cycle.plan_id = null;
      s.version++;
    }
    for (const row of s.detached_plans) if (row.plan_id === id && p) { row.terms.amount = p.amount; row.terms.billing_on = p.due_on; s.version++; }
    if (!p) { if (s.detached_plans.some(row => row.plan_id === id)) s.version++; s.detached_plans = s.detached_plans.filter(row => row.plan_id !== id); }
    if (s.version !== before) event(s, "save", `以前の請求予定を支出画面で${p ? `訂正（${p.due_on}・${p.amount}円）` : "削除・参照解除"}`, now);
  }
}

export function guardSubscriptionPlan(life: Lifestyle, command: ValidatedCommand) {
  if ((command.kind === "payment.plan.reopen" || command.kind === "payment.plan.save") && (life.subscriptions ?? []).some(s => s.detached_plans.some(p => p.plan_id === command.payload.id && p.cycle_id === s.cycle.id))) fail("参考情報へ訂正した現在回です。定期の支払の画面で正のJPY料金・請求日へ戻して再確認してください");
  if ((command.kind === "payment.plan.save" || command.kind === "payment.plan.delete") && command.payload.id && (life.subscriptions ?? []).some(s => [s.cycle].some(c => c.plan_id === command.payload.id))) fail("この予定は定期の支払の請求です。条件訂正・参照解除は定期の支払の画面で行ってください");
}
/** Tombstones detach provenance; independent bills remain obligations. */
export function subscriptionTombstones(life: Lifestyle, deleted: ReadonlySet<string>, now?: Date) {
  life.subscriptions = (life.subscriptions ?? []).filter(s => !deleted.has(s.id) && !deleted.has(s.cycle.id));
  for (const s of life.subscriptions) {
    s.events = s.events.filter(e => !deleted.has(e.id));
    s.detached_plans = s.detached_plans.filter(p => !deleted.has(p.plan_id));
    for (const c of [s.cycle, ...s.previous_cycles.map(c => c.cycle)]) if (c.plan_id && !(life.payment_plans ?? []).some(p => p.id === c.plan_id)) { c.plan_id = null; c.confirmed = false; c.evidence = ""; c.confirmed_on = null; s.version++; }
    if (s.preparation_task_id && deleted.has(s.preparation_task_id)) { s.preparation_task_id = null; s.version++; if (now) event(s, "task_unlink", "削除済み準備タスクの参照を解除", now); }
  }
}
/** Confirms the current cycle; only a positive JPY bill with a date links one plan. Returns the linked plan ID. */
function confirmCycle(state: AppState, s: Subscription, evidence: string, confirmedOn: string, now: Date, amount?: number | null, cycleId?: string) {
  const life = state.lifestyle;
  const historical = cycleId && cycleId !== s.cycle.id ? s.previous_cycles.find(row => row.cycle.id === cycleId) : null;
  if (cycleId && cycleId !== s.cycle.id && !historical) fail("指定された請求回が見つかりません");
  const c = historical?.cycle ?? s.cycle;
  let t = historical?.terms ?? s.terms;
  const setTerms = (next: SubscriptionTerms) => { t = next; if (historical) historical.terms = next; else s.terms = next; };
  if (confirmedOn > localDate(now, state.timezone)) fail("請求の確認日は未来にできません");
  // A variable bill uses only the amount entered with this confirmation, never an old provisional figure.
  if ((amount === undefined || amount === null) && t.variable && t.amount !== null && !c.plan_id) setTerms({ ...t, amount: null });
  if (amount !== undefined && amount !== null && amount !== t.amount) {
    if (c.plan_id) fail("予定化済みの請求額は支出画面で訂正してください");
    if (t.currency === "JPY" && !Number.isInteger(amount)) fail("円の請求額は整数で入力してください");
    setTerms({ ...t, amount });
  }
  const detached = s.detached_plans.find(p => p.cycle_id === c.id);
  if (!c.plan_id && !detached) c.cancelled = false;
  c.confirmed = true; c.evidence = evidence; c.confirmed_on = confirmedOn;
  if (t.currency === "JPY" && t.amount !== null && t.amount > 0 && t.billing_on && !c.plan_id) {
    const prior = life.payment_plans!.find(p => p.id === detached?.plan_id);
    const id = prior?.id ?? randomUUID(); c.plan_id = id;
    const plan: PaymentPlan = { id, version: 1, title: `${t.name}・次回請求`, due_on: t.billing_on, amount: t.amount, currency: "JPY", kind: "expense", category: planCategory(t.kind), store: t.name, source: evidence, cancelled: !!prior };
    if (prior) { Object.assign(prior, plan, { version: prior.version + 1 }); s.detached_plans = s.detached_plans.filter(p => p.plan_id !== prior.id); } else life.payment_plans!.push(plan);
  }
  s.version++; event(s, "bill_confirm", historical ? `以前の請求（${t.billing_on ?? "日付不明"}）の根拠を確認` : "次回1請求の根拠を確認", now);
  return c.plan_id;
}
export function applySubscription(state: AppState, command: ValidatedCommand, now: Date): CommandResult | null {
  if (!command.kind.startsWith("subscription.")) return null;
  const life = state.lifestyle; normalizeSubscriptions(life);
  const result: CommandResult = { revision: state.revision };
  const find = (id: string) => { const s = life.subscriptions!.find(s => s.id === id); if (!s) throw new DomainError("not_found", "定期の支払が見つかりません", 404); return s; };
  switch (command.kind) {
    case "subscription.bill.next": case "subscription.save": {
      const { id, reason } = command.payload, existing = id ? find(id) : null, terms = withTermDefaults(command.payload.terms, existing?.terms);
      const s = existing ?? { id: randomUUID(), version: 0, terms, cycle: { id: randomUUID(), plan_id: null, confirmed: false, cancelled: false, evidence: "", confirmed_on: null }, preparation_task_id: null, events: [], previous_cycles: [], detached_plans: [] } satisfies Subscription;
      if (terms.confirmed_on && terms.confirmed_on > localDate(now, state.timezone)) fail("確認日は未来にできません");
      if (command.kind === "subscription.bill.next") {
        // The current cycle keeps its own status (an unpaid plan stays an obligation); only the date must move forward.
        if (!terms.billing_on) fail("次の回の請求日を入力してください");
        else if (s.terms.billing_on && terms.billing_on <= s.terms.billing_on) fail("次の請求日は現在の請求日より後の日付で入力してください");
        // Preserve any unresolved bill in the cycle history so it can be confirmed later by its cycle ID.
        s.previous_cycles.push({ cycle: structuredClone(s.cycle), terms: structuredClone(s.terms) });
        s.cycle = { id: randomUUID(), plan_id: null, confirmed: false, cancelled: false, evidence: "", confirmed_on: null };
      }
      const plan = life.payment_plans!.find(p => p.id === s.cycle.plan_id);
      if (plan) {
        if (terms.currency !== "JPY" || !terms.amount || !terms.billing_on) {
          if (!plan.cancelled || life.payment_matches!.some(m => m.plan_id === plan.id)) fail("不明・0円・外貨へ訂正する前に、充当を訂正し請求を取消してください");
          s.detached_plans.push({ cycle_id: s.cycle.id, plan_id: plan.id, terms: structuredClone(s.terms) });
          s.cycle.plan_id = null; s.cycle.cancelled = true; s.cycle.confirmed = false; s.cycle.evidence = ""; s.cycle.confirmed_on = null;
        } else {
        const billChanged = terms.amount !== plan.amount || terms.billing_on !== plan.due_on;
        if (plan.settlement && billChanged) fail("手動精算済みの予定は先に支出画面で再開してください");
        if (billChanged || terms.name !== s.terms.name || terms.kind !== s.terms.kind) { plan.amount = terms.amount; plan.due_on = terms.billing_on; plan.title = `${terms.name}・次回請求`; plan.store = terms.name; plan.category = planCategory(terms.kind); plan.version++; }
        // A corrected amount/date is what the owner now confirms; do not keep evidence that described the old bill.
        if (billChanged) { s.cycle.evidence = plan.source = `条件訂正で確認: ${reason}`; s.cycle.confirmed_on = localDate(now, state.timezone); }
        }
      }
      // A changed plan-less bill needs a new confirmation, except that correcting the date of an amount-pending bill keeps
      // "the bill exists": dropping it would let the unresolved bill advance silently.
      // An amount-pending bill is resolved only by an amount, 0 or a cancellation, never by making it foreign or undated.
      if (command.kind === "subscription.save" && amountPending(s) && (terms.currency !== "JPY" || !terms.billing_on)) fail("請求額未確定の請求は、通貨の変更や請求日の削除の前に、明細の額か0円を入力するか請求を取消してください");
      const keepPending = amountPending(s) && terms.currency === "JPY" && terms.amount === null && !!terms.billing_on;
      if (!s.cycle.plan_id && !keepPending && (terms.amount !== s.terms.amount || terms.currency !== s.terms.currency || terms.billing_on !== s.terms.billing_on)) { s.cycle.confirmed = false; s.cycle.evidence = ""; s.cycle.confirmed_on = null; }
      s.terms = terms; s.version++; event(s, "save", reason, now); if (!id) life.subscriptions!.push(s); result.id = s.id;
      const confirmation = command.kind === "subscription.bill.next" ? command.payload.confirmation : null;
      // The advance form enters the next amount and its confirmation together, so that amount is the confirmed one.
      if (confirmation) result.id = confirmCycle(state, s, confirmation.evidence, confirmation.confirmed_on, now, s.terms.amount) ?? s.id;
      break;
    }
    case "subscription.bill.confirm": {
      const s = find(command.payload.id);
      result.id = confirmCycle(state, s, command.payload.evidence, command.payload.confirmed_on, now, command.payload.amount, command.payload.cycle_id) ?? s.id; break;
    }
    case "subscription.bill.cancel": {
      const s = find(command.payload.id), cycleId = command.payload.cycle_id, historical = cycleId && cycleId !== s.cycle.id ? s.previous_cycles.find(row => row.cycle.id === cycleId) : null;
      if (cycleId && cycleId !== s.cycle.id && !historical) fail("指定された請求回が見つかりません");
      const c = historical?.cycle ?? s.cycle, p = life.payment_plans!.find(p => p.id === c.plan_id);
      if (p) { if (p.settlement || life.payment_matches!.some(m => m.plan_id === p.id)) fail("先に支出画面で精算を再開し、充当を訂正してください"); p.cancelled = true; p.version++; }
      c.cancelled = true; s.version++; event(s, "bill_cancel", historical ? `以前の請求（${historical.terms.billing_on ?? "日付不明"}）を取消: ${command.payload.reason}` : command.payload.reason, now); break;
    }
    case "subscription.prepare": {
      const s = find(command.payload.id);
      if (s.preparation_task_id) { const t = state.tasks.find(t => t.id === s.preparation_task_id); if (!t || t.deleted_at) fail("以前の準備タスクがごみ箱にあります。タスクを復元または完全削除してから準備してください"); result.id = t!.id; break; }
      const id = randomUUID(); state.tasks.push({ id, version: 1, title: `${s.terms.name}の解約条件を確認・準備`, state: "unscheduled", intended_on: null, deadline: s.terms.notice_on ? { kind: "date", value: s.terms.notice_on } : { kind: "unknown" }, duration_minutes: null, preparation_minutes: null, priority: 0, planned_start: null, planned_end: null, completed_at: null, routine_id: null, occurrence_key: null, inbox_id: null, deleted_at: null, prerequisite_ids: [] });
      s.preparation_task_id = id; s.version++; event(s, "prepare", "共通タスクに解約準備を追加（解約確認ではありません）", now); result.id = id; break;
    }
    case "subscription.delete": {
      const s = find(command.payload.id); state.deleted_ids.push(s.id, s.cycle.id, ...s.previous_cycles.map(c => c.cycle.id), ...s.events.map(e => e.id)); life.subscriptions = life.subscriptions!.filter(v => v.id !== s.id); result.message = "定期の支払と条件履歴を完全削除しました。既存の支払予定・準備タスクは残ります"; break;
    }
  }
  validateSubscriptions(life); validateSubscriptionTasks(state); validatePayments(life); return result;
}
