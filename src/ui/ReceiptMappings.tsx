"use client";
import { useState } from "react";
import type { AppSnapshot } from "../contracts/domain";
import type { ReceiptMapping } from "../contracts/receipt-suggestions";
import type { LifeCommand } from "./LifestylePages";
export function ReceiptMappings({ snapshot, command, disabled }: { snapshot: AppSnapshot; command: LifeCommand; disabled: boolean }) {
  const [open, setOpen] = useState(false), [limit, setLimit] = useState(50);
  return <details onToggle={e => setOpen(e.currentTarget.open)}><summary>保存した商品名の対応（{snapshot.state.receipt_mappings?.length ?? 0}件）</summary><p>店・レシートの商品表記・単位が一致したときだけ候補に再利用します。換算倍率はレシート数量1あたりの在庫数量です。不明なら空欄にしてください。</p>{open && snapshot.state.receipt_mappings?.slice(0, limit).map((m, index) => <MappingRow key={`${m.id}:${m.version}`} mapping={m} row={index + 1} snapshot={snapshot} disabled={disabled} command={command} />)}{open && (snapshot.state.receipt_mappings?.length ?? 0) > limit && <button type="button" onClick={() => setLimit(n => n + 50)}>さらに50件表示</button>}</details>;
}
function MappingRow({ mapping, row, snapshot, disabled, command }: { mapping: ReceiptMapping; row: number; snapshot: AppSnapshot; disabled: boolean; command: LifeCommand }) {
  const [product, setProduct] = useState(mapping.product_id), [factor, setFactor] = useState(mapping.factor?.toString() ?? "");
  const p = snapshot.state.lifestyle.products.find(p => p.id === product);
  const [search, setSearch] = useState(false);
  const label = `対応${row} ${mapping.store} ${mapping.name}`;
  const n = factor === "" ? null : Number(factor);
  return <article className="lp-life-row"><div><p>{mapping.store} · {mapping.name} · 原表記: {mapping.raw_name || "なし"} · レシート単位: {mapping.source_unit || "不明"}</p>
    <label>対応する商品<select aria-label={`${label} 対応する商品`} disabled={disabled} value={product} onChange={e => { setProduct(e.target.value); setFactor(""); }}>{snapshot.state.lifestyle.products.filter(p => search || p.id === product).map(p => <option key={p.id} value={p.id}>{p.name}（{p.unit}）</option>)}</select></label>
    <button type="button" aria-label={`${label} 商品を探す`} disabled={disabled} onClick={() => setSearch(old => !old)}>{search ? "商品一覧を閉じる" : "商品を探す"}</button>
    <label>換算倍率<input aria-label={`${label} 換算倍率`} disabled={disabled} type="number" step="any" min="0" value={factor} onChange={e => setFactor(e.target.value)} /></label>
    <button type="button" aria-label={`${label} 対応を訂正`} disabled={disabled || !p || n !== null && (!Number.isFinite(n) || n <= 0 || n > 1_000_000)} onClick={() => command("receipt.mapping.edit", { id: mapping.id, product_id: product, unit: p!.unit, factor: n }, snapshot.state.revision)}>対応を訂正</button>
    <button type="button" aria-label={`${label} 対応を削除`} disabled={disabled} onClick={() => { if (window.confirm(`「${mapping.store}・${mapping.name}」の対応を削除します。以前のバックアップからも復元できません。削除しますか？`)) command("receipt.mapping.delete", { id: mapping.id }, snapshot.state.revision); }}>対応を削除</button>
  </div></article>;
}
