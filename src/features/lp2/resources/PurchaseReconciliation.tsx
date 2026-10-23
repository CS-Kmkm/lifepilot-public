"use client";
import { useState } from "react";
import type { PurchaseReconciliationContent, PurchaseReconciliationLine, PurchaseReconciliationPreview } from "@/contracts/lp2-purchase-reconciliation";
import type { StockPosition } from "@/contracts/lp2-inventory";
import { postJson } from "../api";
import { useCommand, useLoad } from "../hooks";
import { CommandStatus, DomainPicker, Field } from "../fields";
import type { Domain } from "../model";
import { ReadFailure, useFreshRead } from "../wardrobe/hooks";
import { GuardedLink as Link, useUnsaved } from "../Shell";
import { useProductCatalog } from "./ProductCatalog";
import { formatYen, purchaseUrl, quantityText, type PurchaseFacts, type PurchaseLineFact } from "./resourceApi";
import { paidTotalOf } from "./purchase";

type Placement = "" | "before_first" | "unresolved" | "after";
/** One draft line: an old line kept (replaced) or removed, or a new line (replaces null). Values stay text until preview. */
interface Row { uid: string; replaces: string | null; remove: boolean; product_id: string; quantity: string; amount: string; stock_effect: "receive" | "none"; placement: Placement; anchor: string | null; domains: Domain[] }
let next = 0;
const uid = () => `r${++next}`;
const rowOf = (line: PurchaseLineFact): Row => ({ uid: uid(), replaces: line.id, remove: false, product_id: line.product_id, quantity: line.quantity === null ? "" : String(line.quantity), amount: String(line.amount), stock_effect: line.stock_effect, placement: "", anchor: null, domains: line.domains });
const active = (facts: PurchaseFacts) => facts.lines.filter(line => line.status === "active");

/**
 * Correction or cancellation of a Purchase whose receipt an observation covers, or that has refunds. The draft starts
 * from the facts shown when it opened and keeps that basis: a newer Purchase is compared and adopted only by explicit choice.
 */
export function PurchaseReconciliation({ facts, reload }: { facts: PurchaseFacts; reload(): void }) {
  const [open, setOpen] = useState(false);
  if (facts.purchase.status !== "active") return null;
  return <section className="lp2-card lp2-stack" aria-labelledby="purchase-reconcile-title" data-testid="purchase-reconciliation">
    <h2 id="purchase-reconcile-title">残量確認・返金のある購入を照合して訂正</h2>
    <p className="lp2-hint">残量確認の値と、独立した使用・返品・返金の額は書き換えません。元の明細・入庫・配分は履歴として残ります。</p>
    {open ? <Editor basis={facts} close={() => setOpen(false)} saved={() => { setOpen(false); reload(); }} />
      : <button type="button" className="lp2-button" onClick={() => setOpen(true)}>照合して訂正・取消する</button>}
  </section>;
}

function Editor({ basis: initial, close, saved }: { basis: PurchaseFacts; close(): void; saved(): void }) {
  const [basis, setBasis] = useState(initial), [latest, setLatest] = useState<PurchaseFacts | null>(null), [stale, setStale] = useState(false);
  const [action, setAction] = useState<"correct" | "cancel">("correct"), [title, setTitle] = useState(initial.purchase.title), [date, setDate] = useState(initial.purchase.purchased_on ?? "");
  const [rows, setRows] = useState<Row[]>(() => active(initial).map(rowOf)), [note, setNote] = useState("");
  const [preview, setPreview] = useState<PurchaseReconciliationPreview | null>(null), [problem, setProblem] = useState("");
  const command = useCommand(), reads = useFreshRead(), busy = command.locked || reads.busy;
  const own = active(initial).map(l => ({ id: l.product_id, name: l.name, unit: l.unit, kind: l.product_kind as "material" | "prepared" | "durable" }));
  const catalog = useProductCatalog("", new Date(0), own, true);
  useUnsaved(true);
  const receipts = new Map(basis.stock_movements.filter(m => m.status === "active").map(m => [m.purchase_line_id, m]));
  const original = (row: Row) => row.replaces ? basis.lines.find(l => l.id === row.replaces) ?? null : null;
  // A same-Product receiving replacement of a line with a receipt keeps that receipt's placement; every other receipt needs one.
  const inherits = (row: Row) => !!row.replaces && receipts.has(row.replaces) && original(row)?.product_id === row.product_id && row.stock_effect === "receive";
  const needsPlacement = (row: Row) => !row.remove && row.stock_effect === "receive" && !inherits(row);
  const edit = (patch: (current: Row[]) => Row[]) => { setRows(patch); setPreview(null); setProblem(""); command.reset(); };
  const update = (key: string, patch: Partial<Row>) => edit(current => current.map(r => r.uid === key ? { ...r, ...patch } : r));
  // The amount actually paid stays as recorded: reconciling lines never drops a tax or discount difference.
  const paid = paidTotalOf(basis);
  const content = (): PurchaseReconciliationContent => {
    const kept = rows.filter(r => !r.remove);
    if (action === "cancel") return { action, purchase_id: basis.purchase.id, basis_refs: basis.refs, removed_line_ids: active(basis).map(l => l.id) };
    return { action, purchase_id: basis.purchase.id, basis_refs: basis.refs, title: title.trim(), purchased_on: date || null, removed_line_ids: rows.filter(r => r.remove && r.replaces).map(r => r.replaces!),
      lines: kept.map((r): PurchaseReconciliationLine => {
        if (!r.product_id) throw new Error("各明細の品目を選んでください。");
        if (!/^\d+$/.test(r.amount)) throw new Error("金額は円単位の整数で入力してください。");
        if (r.quantity !== "" && !(Number(r.quantity) > 0)) throw new Error("数量は正の数で入力するか、不明なら空欄にしてください。");
        const position: StockPosition | undefined = !needsPlacement(r) ? undefined : r.placement === "after" ? { kind: "after_observation", observation_id: r.anchor! } : r.placement ? { kind: r.placement } : undefined;
        if (needsPlacement(r) && !position) throw new Error("入庫する明細の、残量確認との前後関係を選んでください。");
        return { product_id: r.product_id, replaces_line_id: r.replaces, quantity: r.quantity === "" ? null : Number(r.quantity), amount: Number(r.amount), domains: r.domains, stock_effect: r.stock_effect, ...(position ? { stock_position: position } : {}) };
      }), ...(paid !== null ? { paid_total: paid } : {}) };
  };
  const check = async () => {
    if (busy) return;
    let body: PurchaseReconciliationContent;
    try { body = content(); } catch (error) { setProblem(error instanceof Error ? error.message : "入力を確認してください。"); return; }
    let conflict = false;
    const result = await reads.run(async () => {
      const outcome = await postJson<PurchaseReconciliationPreview>("/api/lp2/purchase-reconciliation", body);
      if (outcome.kind === "rejected" && outcome.code === "revision_conflict") conflict = true;
      if (outcome.kind !== "ok") throw new ReadFailure(outcome, "金額と在庫への影響");
      return outcome.data;
    });
    if (!result) return;
    setStale(conflict);
    if (result.ok) { setPreview(result.value); setProblem(""); } else setProblem(result.message);
  };
  const compare = async () => {
    const result = await reads.run(read => read<PurchaseFacts>(purchaseUrl(basis.purchase.id), "最新の購入"));
    if (!result) return;
    if (result.ok) setLatest(result.value); else setProblem(result.message);
  };
  // Explicit rebase: rows of lines still active keep their input; rows of lines another change replaced become new lines.
  const rebase = (facts: PurchaseFacts) => {
    const now = active(facts), orphaned = rows.filter(r => r.replaces && !now.some(l => l.id === r.replaces));
    edit(current => [...current.map(r => orphaned.includes(r) ? { ...r, replaces: null, remove: false, placement: "" as Placement } : r), ...now.filter(l => !current.some(r => r.replaces === l.id)).map(rowOf)]);
    setNote(orphaned.length ? `別の変更で置き換わった元明細 ${orphaned.length}件の入力は、新しい明細として残しました。最新の明細も一覧に加えています。差替え先を確認してください。` : "最新の購入を基準にしました。入力はそのまま残っています。");
    setBasis(facts); setLatest(null); setStale(false);
  };
  const save = () => {
    if (!preview || busy) return;
    const body = content();
    command.reset();
    void command.send("purchase.reconcile", key => ({ operation_key: key, content: body, expected_revisions: preview.refs, impact_acknowledgement: preview.acknowledgement }), saved);
  };
  const name = (id: string) => catalog.choices.find(c => c.id === id)?.name ?? basis.lines.find(l => l.product_id === id)?.name ?? "品目";
  return <div className="lp2-stack">
    {paid !== null && action === "correct" && <p className="lp2-hint" data-testid="reconcile-paid-total">支払った合計 {formatYen(paid)} はこの照合では変えず、訂正後の明細へ同じ規則で配分し直します（多い分は配分せず、値引きは明細の金額の比で配分）。</p>}
    <fieldset className="lp2-stack" disabled={busy || !!preview}>
      <legend>照合する内容</legend>
      <Field id="reconcile-action" label="操作"><select id="reconcile-action" value={action} onChange={e => { setAction(e.target.value as "correct" | "cancel"); setPreview(null); command.reset(); }}><option value="correct">明細を訂正する</option><option value="cancel">購入を取り消す</option></select></Field>
      {action === "correct" ? <>
        <div className="lp2-row">
          <Field id="reconcile-title" label="購入名"><input id="reconcile-title" required maxLength={500} value={title} onChange={e => { setTitle(e.target.value); setPreview(null); }} /></Field>
          <Field id="reconcile-date" label="購入日（不明なら空欄）"><input id="reconcile-date" type="date" value={date} onChange={e => { setDate(e.target.value); setPreview(null); }} /></Field>
        </div>
        {catalog.note}
        {rows.map((row, index) => <LineEditor key={row.uid} index={index} row={row} original={original(row)} receipt={!!row.replaces && receipts.has(row.replaces)} inherits={inherits(row)} needsPlacement={needsPlacement(row)} choices={catalog.choices} onChange={patch => update(row.uid, patch)} onDrop={() => edit(current => current.filter(r => r.uid !== row.uid))} />)}
        <button type="button" className="lp2-button" onClick={() => edit(current => [...current, { uid: uid(), replaces: null, remove: false, product_id: "", quantity: "", amount: "", stock_effect: "receive", placement: "", anchor: null, domains: current[0]?.domains ?? [] }])}>明細を追加</button>
      </> : <p>この購入の明細 {active(basis).length}件、支払い{basis.transactions.some(t => t.status === "active" && t.kind === "refund") ? "と返金" : ""}を取り消します。残量確認・独立した使用と返品は残ります。</p>}
    </fieldset>
    {note && <p role="status" className="lp2-notice">{note}</p>}
    {problem && <p role="alert" className="lp2-notice lp2-warn">{problem}</p>}
    {(stale || command.phase.kind === "rejected") && !latest && <button type="button" className="lp2-button" disabled={busy} onClick={() => void compare()}>入力を残して、最新の購入と比べる</button>}
    {latest && <Difference basis={basis} latest={latest} onAdopt={() => rebase(latest)} onClose={() => setLatest(null)} busy={busy} />}
    {preview ? <div className="lp2-notice lp2-stack" data-testid="reconcile-preview"><h3 tabIndex={-1}>金額と在庫への影響</h3>
      <p>支払い: {formatYen(preview.money.before)} → {formatYen(preview.money.after)}{preview.money.refunded ? `（返金済み ${formatYen(preview.money.refunded)}は変わりません）` : ""}</p>
      {preview.money.posted > 0 && <p>口座に記帳した {formatYen(preview.money.posted)} はそのまま残ります。</p>}
      {preview.money.matched > 0 && <p>請求に照合した {formatYen(preview.money.matched)} はそのまま残ります。</p>}
      {preview.refunds.moved > 0 && <p>返金の配分 {preview.refunds.moved}件を、差替え先の明細へ同じ額のまま移します。</p>}
      {preview.refunds.cancelled > 0 && <p>購入の取消とともに、返金 {preview.refunds.cancelled}件（{formatYen(preview.refunds.cancelled_amount)}）も取り消します。</p>}
      <ul className="lp2-list">{preview.mapping.map((m, i) => <li key={i}>{m.old_line_id ? `元の明細「${basis.lines.find(l => l.id === m.old_line_id)?.name ?? name(m.product_id)}」` : "新しい明細"} → {m.new_index === null ? "削除" : `明細${m.new_index + 1}（${name(m.product_id)}）`}{m.preserve_cohort ? "・残量確認との関係を保持" : ""}</li>)}</ul>
      {preview.inventory.map(p => <p key={p.product_id}>{p.name}: 現在量 {p.before.current.quantity ?? "不明"} → {p.after.current.quantity ?? "不明"} {p.unit}／記録した増減 {p.before.recorded.known_delta} → {p.after.recorded.known_delta}</p>)}
      <p className="lp2-hint">{preview.warning}</p>
      <div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={save}>この影響を確認して保存</button><button type="button" className="lp2-button" disabled={busy} onClick={() => { setPreview(null); command.reset(); }}>入力に戻る</button></div>
    </div> : <div className="lp2-actions"><button type="button" className="lp2-button lp2-primary" disabled={busy} onClick={() => void check()}>金額と在庫への影響を確認</button><button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={() => { if (window.confirm("入力した照合内容を破棄して閉じますか？")) close(); }}>照合をやめる</button></div>}
    <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success="照合して保存しました。" />
  </div>;
}

function LineEditor({ index, row, original, receipt, inherits, needsPlacement, choices, onChange, onDrop }: { index: number; row: Row; original: PurchaseLineFact | null; receipt: boolean; inherits: boolean; needsPlacement: boolean; choices: { id: string; name: string; unit: string; kind: string }[]; onChange(patch: Partial<Row>): void; onDrop(): void }) {
  const id = `reconcile-${index}`;
  return <fieldset className="lp2-fieldset lp2-stack" data-testid="reconcile-line"><legend>{original ? `元の明細「${original.name}」（${quantityText(original.quantity, original.unit)}・${formatYen(original.amount)}）` : `新しい明細 ${index + 1}`}</legend>
    {original && <label className="lp2-chip"><input type="checkbox" checked={row.remove} onChange={e => onChange({ remove: e.target.checked })} />この明細を削除する（差替え先なし）</label>}
    {!row.remove && <>
      <div className="lp2-row">
        <Field id={`${id}-product`} label="品目" hint={original ? "違う品目にすると、新しい入庫として残量確認との前後関係を選び直します。" : undefined}><select id={`${id}-product`} value={row.product_id} onChange={e => onChange({ product_id: e.target.value, placement: "", anchor: null, stock_effect: choices.find(c => c.id === e.target.value)?.kind === "durable" ? "none" : row.stock_effect })}><option value="">品目を選ぶ</option>{choices.map(c => <option key={c.id} value={c.id}>{c.name}（{c.unit}）</option>)}</select></Field>
        <Field id={`${id}-quantity`} label="数量（不明なら空欄）"><input id={`${id}-quantity`} inputMode="decimal" value={row.quantity} onChange={e => onChange({ quantity: e.target.value })} /></Field>
        <Field id={`${id}-amount`} label="金額（円）"><input id={`${id}-amount`} inputMode="numeric" required value={row.amount} onChange={e => onChange({ amount: e.target.value })} /></Field>
      </div>
      <Field id={`${id}-effect`} label="在庫"><select id={`${id}-effect`} value={row.stock_effect} onChange={e => onChange({ stock_effect: e.target.value as "receive" | "none", placement: "" })}><option value="receive">在庫に入れる</option><option value="none">在庫に入れない</option></select></Field>
      {inherits && <p className="lp2-hint">元の入庫と同じ品目なので、残量確認との前後関係と確認済みの範囲をそのまま保持します。</p>}
      {original && receipt && !inherits && <p className="lp2-hint">元の入庫は取り消され、履歴として残ります。</p>}
      {needsPlacement && row.product_id && <PlacementField id={`${id}-position`} productId={row.product_id} row={row} onChange={onChange} />}
      <DomainPicker id={`${id}-domains`} value={row.domains} onChange={domains => onChange({ domains })} />
      {!original && <button type="button" className="lp2-button lp2-quiet" onClick={onDrop}>この新しい明細を外す</button>}
    </>}
  </fieldset>;
}

function PlacementField({ id, productId, row, onChange }: { id: string; productId: string; row: Row; onChange(patch: Partial<Row>): void }) {
  const load = useLoad<{ projection: { base: { observation_id: string | null } | null } }>(`/api/lp2/inventory?id=${encodeURIComponent(productId)}`);
  const base = load.current?.kind === "ok" ? load.current.data.projection.base?.observation_id ?? null : null;
  return <Field id={id} label="残量確認との前後関係" hint="日付だけからは判断しません。分からなければ未確定を選んでください。"><select id={id} required value={row.placement} onChange={e => { const value = e.target.value as Placement; onChange({ placement: value, anchor: value === "after" ? base : null }); }}>
    <option value="">選んでください</option><option value="unresolved">未確定</option><option value="before_first">最初の残量確認より前</option>{base && <option value="after">表示された最新の残量確認より後</option>}
  </select></Field>;
}

function Difference({ basis, latest, onAdopt, onClose, busy }: { basis: PurchaseFacts; latest: PurchaseFacts; onAdopt(): void; onClose(): void; busy: boolean }) {
  const before = active(basis), after = active(latest);
  const changed = after.filter(l => { const b = before.find(x => x.id === l.id); return !b || b.amount !== l.amount || b.quantity !== l.quantity || b.product_id !== l.product_id; });
  const gone = before.filter(l => !after.some(x => x.id === l.id));
  return <section className="lp2-notice lp2-stack" aria-label="最新の購入との違い" data-testid="reconcile-difference"><h3>入力のもとにした購入と最新の購入</h3>
    <p>{basis.purchase.title}（{basis.purchase.purchased_on ?? "日付不明"}） → {latest.purchase.title}（{latest.purchase.purchased_on ?? "日付不明"}）{latest.purchase.status === "active" ? "" : "・取消済み"}</p>
    {changed.map(l => <p key={l.id}>最新の明細: {l.name} {quantityText(l.quantity, l.unit)}・{formatYen(l.amount)}</p>)}
    {gone.map(l => <p key={l.id}>置き換わった・取り消された元明細: {l.name}</p>)}
    {!changed.length && !gone.length && <p>明細は同じです。支払い・返金・在庫など関連する記録の版が変わっています。</p>}
    <Link href={`/records/purchase/${latest.purchase.id}`}>最新の購入を確認する</Link>
    <div className="lp2-actions">{latest.purchase.status === "active" && <button type="button" className="lp2-button" disabled={busy} onClick={onAdopt}>入力を残し、最新の購入を基準にする</button>}<button type="button" className="lp2-button lp2-quiet" disabled={busy} onClick={onClose}>比較を閉じる</button></div>
  </section>;
}
