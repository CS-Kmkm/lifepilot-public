import { DomainError } from "../../contracts/domain";
import { isActual, type Lifestyle } from "../../contracts/lifestyle";

/** Applied only after original backup hash verification; legacy expense IDs are retained. */
export function normalizeFinance(life: Lifestyle) {
  life.accounts ??= [];
  for (const e of life.expenses) {
    e.kind ??= "expense"; e.currency ??= "JPY"; e.source ??= "manual"; e.confirmation ??= "confirmed";
    e.account_id ??= null; e.destination_account_id ??= null; e.refund_of ??= null;
    e.allocations ??= e.kind === "transfer" ? [] : [{ category: e.category, amount: e.amount }];
  }
}

export function validateFinance(life: Lifestyle, backup = false) {
  const fail = (message: string) => { throw new DomainError(backup ? "invalid_backup" : "finance_reference", message); };
  const accounts = new Map((life.accounts ?? []).map(a => [a.id, a]));
  const ledger = new Map(life.expenses.map(e => [e.id, e]));
  const refunded = new Map<string, number>();
  const csvKeys = new Set<string>();
  for (const e of life.expenses) {
    if (e.csv_key) {
      if (csvKeys.has(e.csv_key)) fail("CSVの取込IDが重複しています");
      csvKeys.add(e.csv_key);
    }
    const kind = e.kind ?? "expense", lines = e.allocations ?? [{ category: e.category, amount: e.amount }];
    if (!Number.isSafeInteger(e.amount) || e.amount < 0 || (kind !== "expense" && e.amount === 0) || e.currency !== "JPY" || !e.source?.trim()) fail("金額・通貨・出所を確認してください");
    for (const id of [e.account_id, e.destination_account_id]) if (id && (!accounts.has(id) || accounts.get(id)!.currency !== e.currency)) fail("口座の参照先または通貨が不正です");
    if (kind === "transfer") {
      if (!e.account_id || !e.destination_account_id || e.account_id === e.destination_account_id || e.refund_of || lines.length) fail("振替は異なる出金元・入金先が必要で、分類内訳や返金元は指定できません");
    } else {
      if (e.destination_account_id || !lines.length || lines.some(l => !Number.isSafeInteger(l.amount) || l.amount < 0) || lines.reduce((s, l) => s + l.amount, 0) !== e.amount) fail("内訳の合計を取引総額と一致させてください");
      if (kind !== "refund" && e.refund_of) fail("返金以外に元取引は指定できません");
    }
    if (e.refund_of) {
      const original = ledger.get(e.refund_of);
      if (!original || (original.kind ?? "expense") !== "expense" || !isActual(original) || original.currency !== e.currency || original.date > e.date) fail("返金元は同じ通貨の確認済み支出を、支出日以降に指定してください");
      if (isActual(e)) refunded.set(original!.id, (refunded.get(original!.id) ?? 0) + e.amount);
    }
    if (kind !== "expense" && (e.shopping_id || e.meal_id || life.meals.some(m => m.expense_id === e.id))) fail("食事・買い物へリンクできるのは支出だけです");
    if (e.status === "cancelled" && life.meals.some(m => m.expense_id === e.id)) fail("取消済み支出の食事リンクを外してください");
    if ((e.shopping_id || e.meal_id) && (e.confirmation !== "confirmed" || e.status === "cancelled")) fail("食事・買い物と同時作成した支出は、元の画面で確定・取消してください");
  }
  for (const [id, amount] of refunded) if (amount > ledger.get(id)!.amount) fail(`「${ledger.get(id)!.title}」への確認済み返金総額が元の支出額を超えています`);
}

export function assertNoRefunds(life: Lifestyle, id: string) {
  if (life.expenses.some(e => e.refund_of === id)) throw new DomainError("refund_dependency", "この支出を参照する返金があります。先に返金の元取引リンクを外してください", 409);
}

/** Tombstones remove deleted accounts and detach provenance, without recreating deleted entities. */
export function financeTombstones(life: Lifestyle, deleted: Set<string>) {
  life.accounts = (life.accounts ?? []).filter(a => !deleted.has(a.id));
  const ids = new Set(life.expenses.map(e => e.id)), accounts = new Set(life.accounts.map(a => a.id));
  life.expenses = life.expenses.filter(e => e.kind !== "transfer" || (!!e.account_id && accounts.has(e.account_id) && !!e.destination_account_id && accounts.has(e.destination_account_id)));
  for (const e of life.expenses) {
    let changed = false;
    if (e.account_id && !accounts.has(e.account_id)) { e.account_id = null; changed = true; }
    if (e.refund_of && !ids.has(e.refund_of)) { e.refund_of = null; changed = true; }
    if (changed) e.version++;
  }
}
