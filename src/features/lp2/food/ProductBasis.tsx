"use client";

import { useState } from "react";
import type { ProductDto } from "@/contracts/lp2-products";
import { useFreshRead } from "../wardrobe/hooks";
import { selectStockProduct, type StockInput } from "./model";

/** The selected unit stays visible until the person explicitly accepts a fresh Product. */
export function ProductBasis({ row, onChange }: { row: StockInput; onChange(row: StockInput): void }) {
  const [latest, setLatest] = useState<ProductDto | null>(null), [problem, setProblem] = useState("");
  const fresh = useFreshRead(), basis = row.product_basis;
  const compare = async () => {
    const result = await fresh.run(read => read<ProductDto>(`/api/lp2/products?id=${encodeURIComponent(row.product_id)}`, "最新の品目"));
    if (!result) return;
    if (result.ok) { setLatest(result.value); setProblem(""); } else setProblem(result.message);
  };
  return <div className="lp2-stack lp2-stack-tight" data-testid="food-product-basis">
    <p className="lp2-hint">{basis ? `入力の単位：${basis.unit} ／ ${basis.name}（版 ${basis.ref.revision}）` : "品目の最新情報を確認してください。"}</p>
    <button type="button" className="lp2-button lp2-quiet" disabled={fresh.busy} onClick={() => void compare()}>入力を残して、最新の品目と比べる</button>
    {problem && <p role="alert">{problem}</p>}
    {latest && <section className="lp2-notice lp2-stack" aria-label="最新の品目との違い">
      <p>{basis ? `${basis.name}（${basis.unit}、版 ${basis.ref.revision}） → ` : ""}{latest.name}（{latest.unit}、版 {latest.ref.revision}）</p>
      <p>数量の入力「{row.quantity ?? "不明"}」は保持します。単位の換算は行いません。新しい単位で数量が正しいか確認してください。</p>
      {latest.status === "active" && latest.product_kind !== "durable" && <button type="button" className="lp2-button" onClick={() => onChange(selectStockProduct(row, latest))}>数量を変えず、最新の単位「{latest.unit}」で続ける</button>}
      <button type="button" className="lp2-button lp2-quiet" onClick={() => setLatest(null)}>品目の比較を閉じる</button>
    </section>}
  </div>;
}
