"use client";
import { useMemo, useState } from "react";
import type { AppSnapshot } from "../contracts/domain";
import type { ReceiptDraft } from "../contracts/receipt-math";
import { isReceiptStockLine, receiptSuggestions, type ReceiptInventoryStock, type ReceiptSuggestion } from "../contracts/receipt-suggestions";
import type { LifeCommand } from "./LifestylePages";
export type { ReceiptInventoryStock } from "../contracts/receipt-suggestions";
type Props = { draft: ReceiptDraft; snapshot: AppSnapshot; command: LifeCommand; stocks: ReceiptInventoryStock[]; setStocks: (stocks: ReceiptInventoryStock[]) => void; disabled: boolean };
export function ReceiptInventory({ draft, snapshot, stocks, setStocks, disabled }: Props) {
  const [reviewed, setReviewed] = useState<Record<number, { signature: string; stock: ReceiptInventoryStock }>>({});
  const [excluded, setExcluded] = useState<Record<number, string>>({});
  const suggestions = useMemo(() => receiptSuggestions(draft, snapshot.state.lifestyle.products, snapshot.state.receipt_mappings, snapshot.state.lifestyle.shopping), [draft, snapshot.state.lifestyle.products, snapshot.state.receipt_mappings, snapshot.state.lifestyle.shopping]);
  const productById = useMemo(() => new Map(snapshot.state.lifestyle.products.map(p => [p.id, p])), [snapshot.state.lifestyle.products]);
  const signature = useMemo(() => JSON.stringify([draft.store, draft.items, snapshot.state.lifestyle.products.map(p => [p.id, p.name, p.unit, p.version]), snapshot.state.receipt_mappings]), [draft, snapshot.state.lifestyle.products, snapshot.state.receipt_mappings]);
  const validReviewed = Object.values(reviewed).filter(r => r.signature === signature && !stocks.some(s => s.index === r.stock.index));
  return <section><h3>在庫への反映候補</h3><p>候補は自動登録されません。商品・数量・単位を訂正し、各行を確認してからまとめて選択してください。期限はレシートから推測しません。選択した対応は登録時に保存します。</p>
    <p>候補が1つ: {suggestions.filter(s => s.length === 1).length}行 · 要確認: {draft.items.filter((l, i) => isReceiptStockLine(l) && excluded[i] !== signature && !stocks.some(s => s.index === i) && !validReviewed.some(r => r.stock.index === i)).length}行 · 選択済み: {stocks.length}行 · 除外・在庫対象外: {draft.items.filter((l, i) => !isReceiptStockLine(l) || excluded[i] === signature).length}行</p>
    {draft.items.map((line, index) => isReceiptStockLine(line) && (excluded[index] === signature ? <p key={index}>{line.name}（除外） <button type="button" aria-label={`${index + 1}行目 ${line.name} 候補へ戻す`} disabled={disabled} onClick={() => setExcluded(old => ({ ...old, [index]: "" }))}>候補へ戻す</button></p> : <InventoryRow key={JSON.stringify([index, draft.store, line, suggestions[index], stocks.some(s => s.index === index)])} index={index} name={line.name} suggestions={suggestions[index]} products={snapshot.state.lifestyle.products} productById={productById} disabled={disabled} selected={stocks.find(s => s.index === index)}
      review={stock => setReviewed(old => { const copy = { ...old }; if (stock) copy[index] = { signature, stock }; else delete copy[index]; return copy; })}
      update={stock => setStocks([...stocks.filter(s => s.index !== index), stock])} remove={() => { setExcluded(old => ({ ...old, [index]: signature })); setStocks(stocks.filter(s => s.index !== index)); setReviewed(old => { const copy = { ...old }; delete copy[index]; return copy; }); }} />))}
    <button type="button" disabled={disabled || !validReviewed.length} onClick={() => { setStocks([...stocks, ...validReviewed.map(r => r.stock)]); setReviewed({}); }}>確認済み{validReviewed.length}行をまとめて選択</button>
  </section>;
}
function InventoryRow({ index, name, suggestions, products, productById, disabled, selected, review, update, remove }: { index: number; name: string; suggestions: ReceiptSuggestion[]; products: AppSnapshot["state"]["lifestyle"]["products"]; productById: Map<string, AppSnapshot["state"]["lifestyle"]["products"][number]>; disabled: boolean; selected?: ReceiptInventoryStock; review: (s: ReceiptInventoryStock | null) => void; update: (s: ReceiptInventoryStock) => void; remove: () => void }) {
  const unique = suggestions.length === 1 ? suggestions[0] : undefined;
  const [value, setValue] = useState<ReceiptInventoryStock>(selected ?? { index, product_id: unique?.product_id ?? "", quantity: unique?.quantity ?? null, unit: unique?.unit ?? "", expiry: null });
  const [checked, setChecked] = useState(false), [search, setSearch] = useState(false);
  const label = `${index + 1}行目 ${name}`;
  const candidateIds = new Set([...suggestions.map(s => s.product_id), value.product_id]);
  const choices = (search ? products : [...candidateIds].flatMap(id => { const p = productById.get(id); return p ? [p] : []; })).filter(p => p.usage_state !== "retired" && p.kind !== "prepared");
  const proposal = suggestions.find(s => s.product_id === value.product_id);
  function edit(changes: Partial<ReceiptInventoryStock>) { const next = { ...value, ...changes }; setValue(next); setChecked(false); review(null); if (selected) update(next); }
  const activeProduct = productById.get(value.product_id);
  const valid = !!activeProduct && activeProduct.usage_state !== "retired" && activeProduct.kind !== "prepared" && activeProduct.unit === value.unit && value.quantity !== null && Number.isFinite(value.quantity) && value.quantity > 0 && value.quantity <= 1_000_000 && Math.abs(value.quantity * 1000 - Math.round(value.quantity * 1000)) < 0.000001;
  return <article className="lp-life-row"><div><h4>{name}{selected ? "（選択済み）" : ""}</h4>
    {suggestions.length > 1 && <p>候補が複数あります。商品を選んでください。</p>}{!suggestions.length && <p>一致する候補なし。手入力で選べます。</p>}
    {/値引|割引|ポイント|税額|消費税/.test(name) && <p>税・値引に似た表記があります。実際の商品行か確認してください。</p>}
    {proposal?.evidence.map(e => <p className="lp-muted" key={e}>{e}</p>)}
    <label>反映する商品<select aria-label={`${label}の反映する商品`} disabled={disabled} value={value.product_id} onChange={e => { const p = products.find(p => p.id === e.target.value), s = suggestions.find(s => s.product_id === p?.id); edit({ product_id: p?.id ?? "", unit: p?.unit ?? "", quantity: s?.quantity ?? null }); }}><option value="">選んでください</option>{choices.map(p => <option key={p.id} value={p.id}>{p.name}（{p.unit}）</option>)}</select></label>
    <button type="button" aria-label={`${label} 商品を探す`} disabled={disabled} onClick={() => setSearch(old => !old)}>{search ? "商品一覧を閉じる" : "商品を探す"}</button>
    <label>購入数量<input aria-label={`${label}の購入数量`} disabled={disabled} type="number" min="0.001" max="1000000" step="0.001" value={value.quantity ?? ""} onChange={e => edit({ quantity: e.target.value === "" ? null : Number(e.target.value) })} /></label><span>在庫単位: {value.unit || "未確認"}</span>
    <label>期限（不明なら空欄）<input aria-label={`${label}の期限`} disabled={disabled} type="date" value={value.expiry ?? ""} onChange={e => edit({ expiry: e.target.value || null })} /></label>
    {!selected && <button type="button" aria-label={`${label} この行を確認`} disabled={disabled || !valid} onClick={() => { review(value); setChecked(true); }}>{checked ? "確認済み" : "この行を確認"}</button>}
    <button type="button" aria-label={`${label} この行を除外`} disabled={disabled} onClick={() => { remove(); setChecked(false); }}>この行を除外</button>
  </div></article>;
}
