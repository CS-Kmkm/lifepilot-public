"use client";

import { useState, type ReactNode } from "react";
import type { AppSnapshot } from "../contracts/domain";
import { accountBalance, accountKinds, allocations, expenseCategories, isActual, transactionKinds, type Account, type Expense, type Lifestyle } from "../contracts/lifestyle";
import type { LifeCommand } from "./LifestylePages";
import { paymentImpact } from "../contracts/payments";

const money = (n: number) => `${n.toLocaleString("ja-JP")}円`;
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="lp-field"><span>{label}</span>{children}</label>; }
function Options({ values }: { values: Record<string, string> }) { return <>{Object.entries(values).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</>; }
export function FinanceConfirm({ label, effect, disabled, action }: { label: string; effect: string; disabled: boolean; action: () => void }) {
  const [asking, setAsking] = useState(false);
  return asking ? <span className="lp-confirm-inline"><span>{effect}</span><button className="lp-button small" disabled={disabled} onClick={action}>確認して実行</button><button className="lp-text-button" disabled={disabled} onClick={() => setAsking(false)}>戻る</button></span> : <button className="lp-text-button" disabled={disabled} onClick={() => setAsking(true)}>{label}</button>;
}

export function TransactionForm({ expense, life, date, disabled, expenseOnly = false, save, cancel }: { expense?: Expense; life: Lifestyle; date: string; disabled: boolean; expenseOnly?: boolean; save: (payload: Record<string, unknown>) => void; cancel: () => void }) {
  const [kind, setKind] = useState(expense?.kind ?? "expense");
  const [title, setTitle] = useState(expense?.title ?? ""), [day, setDay] = useState(expense?.date ?? date);
  const [amount, setAmount] = useState(String(expense?.amount ?? "")), [store, setStore] = useState(expense?.store ?? "");
  const [status, setStatus] = useState(expense?.status ?? "paid"), [confirmation, setConfirmation] = useState(expense?.confirmation ?? "confirmed");
  const [source, setSource] = useState(expense?.source ?? "manual"), [account, setAccount] = useState(expense?.account_id ?? ""), [destination, setDestination] = useState(expense?.destination_account_id ?? "");
  const [refund, setRefund] = useState(expense?.refund_of ?? "");
  const [lines, setLines] = useState(() => (expense ? allocations(expense) : [{ category: "other" as const, amount: 0 }]).map(l => ({ category: l.category, amount: expense ? String(l.amount) : "" })));
  const [error, setError] = useState("");
  const managed = !!expense?.shopping_id || !!expense?.meal_id;
  const total = lines.reduce((sum, l) => sum + Number(l.amount), 0);
  const label = expenseOnly ? "支出" : "取引";
  return <form className="lp-form" onSubmit={event => {
    event.preventDefault();
    if (kind !== "transfer" && (lines.some(l => l.amount === "" || !Number.isSafeInteger(Number(l.amount)) || Number(l.amount) < 0) || total !== Number(amount))) { setError("内訳は整数の円単位で、合計を取引総額と一致させてください。"); return; }
    setError("");
    save({ ...(expense ? { id: expense.id } : {}), kind, title, date: day, amount: Number(amount), category: lines[0]?.category ?? "other", store, status, currency: "JPY", source, confirmation,
      account_id: account || null, destination_account_id: kind === "transfer" ? destination || null : null, refund_of: kind === "refund" ? refund || null : null,
      allocations: kind === "transfer" ? [] : lines.map(l => ({ category: l.category, amount: Number(l.amount) })) });
  }}><fieldset className="lp-modal-fieldset" disabled={disabled}><div className="lp-form-grid">
    {!expenseOnly && <Field label="取引の種類"><select disabled={managed} value={kind} onChange={e => setKind(e.target.value as NonNullable<Expense["kind"]>)}><Options values={transactionKinds} /></select></Field>}
    <Field label={`${label}名`}><input required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></Field>
    <Field label={`${label}の日付`}><input required type="date" max={status === "paid" ? date : undefined} value={day} onChange={e => setDay(e.target.value)} /></Field>
    <Field label="金額（円）"><input required type="number" min={expense?.amount === 0 ? "0" : "1"} max="1000000000" step="1" value={amount} onChange={e => { setAmount(e.target.value); if (lines.length === 1) setLines([{ ...lines[0], amount: e.target.value }]); }} /></Field>
    <Field label="通貨"><input value="JPY（円）" readOnly /></Field>
    <Field label="店・支払先"><input maxLength={200} value={store} onChange={e => setStore(e.target.value)} /></Field>
    <Field label="出所・根拠"><input required maxLength={200} value={source} onChange={e => setSource(e.target.value)} /></Field>
    <Field label="支払状態"><select disabled={managed} value={status} onChange={e => setStatus(e.target.value as Expense["status"])}><option value="paid">実績（支払済み・受取済み）</option>{expense?.status === "planned" && (expense.kind === "income" || expense.kind === "refund") && <option value="planned">旧収入・返金の予定（実績に含めない）</option>}<option value="cancelled">取消済み</option></select></Field>
    <Field label="確認状態"><select disabled={managed} value={confirmation} onChange={e => setConfirmation(e.target.value as NonNullable<Expense["confirmation"]>)}><option value="confirmed">本人確認済み</option><option value="unconfirmed">未確認（実績集計に含めない）</option></select></Field>
    <Field label={kind === "transfer" ? "出金元口座" : "口座"}><select required={kind === "transfer"} value={account} onChange={e => setAccount(e.target.value)}><option value="">未指定・不明</option>{(life.accounts ?? []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
    {kind === "transfer" && <Field label="入金先口座"><select required value={destination} onChange={e => setDestination(e.target.value)}><option value="">選択してください</option>{(life.accounts ?? []).filter(a => a.id !== account).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>}
    {kind === "refund" && <Field label="返金の元取引"><select value={refund} onChange={e => setRefund(e.target.value)}><option value="">未紐付け（過去取引未導入など）</option>{life.expenses.filter(e => (e.kind ?? "expense") === "expense" && isActual(e) && e.date <= day).map(e => <option key={e.id} value={e.id}>{e.date} · {e.title} · {money(e.amount)}</option>)}</select></Field>}
  </div>
    {kind !== "transfer" && <><h3>分類内訳</h3>{lines.map((line, index) => <div className="lp-form-grid" key={index}>
      <Field label={expenseOnly && index === 0 ? "支出の分類" : `内訳${index + 1}の分類`}><select value={line.category} onChange={e => setLines(lines.map((l, i) => i === index ? { ...l, category: e.target.value as Expense["category"] } : l))}><Options values={expenseCategories} /></select></Field>
      <Field label={`内訳${index + 1}の金額（円）`}><input required type="number" min="0" max="1000000000" step="1" value={line.amount} onChange={e => setLines(lines.map((l, i) => i === index ? { ...l, amount: e.target.value } : l))} /></Field>
      {lines.length > 1 && <button type="button" className="lp-text-button" onClick={() => setLines(lines.filter((_, i) => i !== index))}>内訳{index + 1}を外す</button>}
    </div>)}<button type="button" className="lp-text-button" disabled={lines.length >= 100} onClick={() => setLines([...lines, { category: "other", amount: "" }])}>内訳を追加</button><p>内訳合計 {money(total)} / 総額 {money(Number(amount))}</p></>}
    {kind === "transfer" && <p>振替は口座残高だけに反映し、収入・支出・予算へは加えません。</p>}
    {status === "cancelled" && expense && life.meals.some(m => m.expense_id === expense.id) && <p>独立した食事リンクを解除します。食事の記録は残ります。</p>}
    {managed && <p>食事・買い物と同時作成した支出です。確定・取消・削除は元の画面で行います。金額・内訳・口座の訂正は集計にも反映します。</p>}
    <p>支払予定は「支払予定と実績の照合」で別に登録します。</p>{expense && <p>{paymentImpact(life, expense.id)}</p>}{kind === "refund" && refund && <p>元支出の利用可能額を減らします。{paymentImpact(life, refund)}</p>}
    <p className="lp-muted">本人確認済みの実績だけを集計します。取消済みは記録を残して集計から除きます。</p>
    {error && <p role="alert">{error}</p>}<div className="lp-inline-actions"><button className="lp-button">{label}を保存</button><button type="button" className="lp-text-button" onClick={cancel}>閉じる</button></div>
  </fieldset></form>;
}

function AccountForm({ account, disabled, save, cancel }: { account?: Account; disabled: boolean; save: (payload: Record<string, unknown>) => void; cancel: () => void }) {
  const [name, setName] = useState(account?.name ?? ""), [kind, setKind] = useState(account?.kind ?? "bank"), [opening, setOpening] = useState(String(account?.opening_balance ?? "")), [source, setSource] = useState(account?.source ?? "manual");
  return <form className="lp-form" onSubmit={e => { e.preventDefault(); save({ ...(account ? { id: account.id } : {}), name, kind, currency: "JPY", opening_balance: opening === "" ? null : Number(opening), source }); }}><fieldset className="lp-modal-fieldset" disabled={disabled}><div className="lp-form-grid">
    <Field label="口座名"><input required maxLength={200} value={name} onChange={e => setName(e.target.value)} /></Field>
    <Field label="口座の種類"><select value={kind} onChange={e => setKind(e.target.value as Account["kind"])}><Options values={accountKinds} /></select></Field>
    <Field label="初期残高（円・空欄は不明）"><input type="number" min="-1000000000000" max="1000000000000" step="1" value={opening} onChange={e => setOpening(e.target.value)} /></Field>
    <Field label="初期残高の出所・根拠"><input required maxLength={200} value={source} onChange={e => setSource(e.target.value)} /></Field>
  </div><p>初期残高は記録した全取引より前の残高です。空欄は不明として保持し、0円に置き換えません。</p><button className="lp-button">口座を保存</button><button type="button" className="lp-text-button" onClick={cancel}>閉じる</button></fieldset></form>;
}

export function FinanceTransactions({ snapshot, disabled, command }: { snapshot: AppSnapshot; disabled: boolean; command: LifeCommand }) {
  const life = snapshot.state.lifestyle;
  const [account, setAccount] = useState<Account | "new" | null>(null), [entry, setEntry] = useState<Expense | "new" | null>(null);
  const [revision, setRevision] = useState(snapshot.state.revision);
  const [month, setMonth] = useState(snapshot.today.date.slice(0, 7));
  const accounts = life.accounts ?? [];
  return <><section className="lp-panel lp-life-panel"><h2>口座と残高</h2><p>JPY。本人確認済み実績による記録上の残高です。銀行等との残高照合は未実装です。</p><button className="lp-button" disabled={disabled} onClick={() => { setAccount("new"); setRevision(snapshot.state.revision); }}>口座を追加</button>
    {account && <AccountForm key={`${account === "new" ? "new" : account.id}:${revision}`} account={account === "new" ? undefined : account} disabled={disabled} save={p => command("account.save", p, revision, () => setAccount(null))} cancel={() => setAccount(null)} />}
    {accounts.map(a => { const balance = accountBalance(life, a), used = life.expenses.some(e => e.account_id === a.id || e.destination_account_id === a.id); return <article className="lp-life-row" key={a.id}><div><h3>{a.name} · {accountKinds[a.kind]}</h3><p>初期残高 {a.opening_balance === null ? "不明" : money(a.opening_balance)} · 増減 {money(balance.movement)} · 残高 {balance.balance === null ? "不明" : money(balance.balance)}</p><small>JPY · 出所 {a.source}</small>{used && <p className="lp-muted">取引から参照されているため削除できません。</p>}</div><div className="lp-inline-actions"><button className="lp-text-button" disabled={disabled} onClick={() => { setAccount(a); setRevision(snapshot.state.revision); }}>口座を編集</button><FinanceConfirm label="口座を削除" disabled={disabled || used} effect="口座を削除します。取引から参照される口座は削除できません。移行元の未確認の予定案からの口座参照は解除します。" action={() => command("account.delete", { id: a.id }, snapshot.state.revision)} /></div></article>; })}
    {!accounts.length && <p>口座未登録。支出・収入・返金は口座未指定でも記録できます。</p>}
  </section><section className="lp-panel lp-life-panel"><h2>収入・返金・口座間振替</h2><button className="lp-button" disabled={disabled} onClick={() => { setEntry("new"); setRevision(snapshot.state.revision); }}>取引を追加</button>
    {entry && <TransactionForm key={`${entry === "new" ? "new" : entry.id}:${revision}`} expense={entry === "new" ? undefined : entry} life={life} date={snapshot.today.date} disabled={disabled} save={p => command("transaction.save", p, revision, () => setEntry(null))} cancel={() => setEntry(null)} />}
    <Field label="取引の表示月"><input required type="month" value={month} onChange={e => setMonth(e.target.value)} /></Field>
    {life.expenses.filter(e => e.kind !== "expense" && e.date.startsWith(`${month}-`)).map(e => {
      const original = life.expenses.find(t => t.id === e.refund_of);
      return <article className="lp-life-row" key={e.id}><div><span className="lp-tag">{transactionKinds[e.kind ?? "expense"]} · {e.status === "cancelled" ? "取消済み" : e.status === "planned" ? "予定" : "実績"} · {e.confirmation === "confirmed" ? "確認済み" : "未確認"}</span><h3>{e.title} · {money(e.amount)}</h3><p>{e.date} · JPY · 出所 {e.source} · {accounts.find(a => a.id === e.account_id)?.name ?? "口座未指定"}{e.destination_account_id && ` → ${accounts.find(a => a.id === e.destination_account_id)?.name}`}</p>{e.kind === "refund" && <p>元取引 {original ? `${original.date} · ${original.title}` : "未紐付け"}</p>}{e.kind !== "transfer" && <p>{allocations(e).map((l, i) => <span key={i}>{expenseCategories[l.category]} {money(l.amount)} </span>)}</p>}</div><div className="lp-inline-actions">
        {!isActual(e) && e.status !== "cancelled" && <FinanceConfirm label="取引を確定" disabled={disabled || e.date > snapshot.today.date} effect="本人確認済み実績として、収支と口座残高へ反映します。振替は口座残高だけに反映します。" action={() => command("transaction.confirm", { id: e.id }, snapshot.state.revision)} />}
        <button className="lp-text-button" disabled={disabled} onClick={() => { setEntry(e); setRevision(snapshot.state.revision); }}>取引を編集</button>
        {e.status !== "cancelled" && <FinanceConfirm label="取引を取り消す" disabled={disabled} effect={`記録を残して収支・口座残高の集計から除きます。${paymentImpact(life, e.id)}`} action={() => command("transaction.cancel", { id: e.id }, snapshot.state.revision)} />}
        <FinanceConfirm label="取引を削除" disabled={disabled} effect={`取引を完全削除し、集計から除きます。古いバックアップでも復活しません。${paymentImpact(life, e.id)}`} action={() => command("transaction.delete", { id: e.id }, snapshot.state.revision)} />
      </div></article>;
    })}
  </section></>;
}
