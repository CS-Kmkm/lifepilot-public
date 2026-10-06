"use client";

import { useState } from "react";
import type { Lifestyle, Product } from "../contracts/lifestyle";
import { isActiveProduct, productImpacts } from "../contracts/lifestyle";
import type { LifeCommand } from "./LifestylePages";

export function ProductLifecycle({ product, life, revision, disabled, command }: {
  product: Product; life: Lifestyle; revision: number; disabled: boolean; command: LifeCommand;
}) {
  const [asked, setAsked] = useState<{ kind: "retire" | "resume" | "purge"; revision: number } | null>(null);
  const impacts = asked ? productImpacts(life, product.id) : [];
  if (asked) return <div className="lp-confirm-inline"><p>{asked.kind === "purge" ? `「${product.name}」の商品と在庫履歴を完全削除します。元に戻せません。` : asked.kind === "retire" ? `「${product.name}」を使用終了にして、通常の一覧・Today・新しい補充や消費の選択から外します。在庫量・履歴・食事・購入支出・調理の参照は保ちます。` : `「${product.name}」を使用再開し、一覧・Today・新しい補充や消費の選択に戻します。在庫量・期限・確認日時は更新しません。`}</p>
    <p>関連する記録: {impacts.length ? impacts.join("、") : "なし"}</p>
    {asked.kind === "purge" && impacts.length > 0 && <p className="lp-life-alert">参照中は完全削除できません。食事・買い物の関連を外すか調理の訂正を確認してください。履歴を残す場合は使用終了を選べます。</p>}
    <button className="lp-button small" disabled={disabled || asked.kind === "purge" && impacts.length > 0} onClick={() => command(`product.${asked.kind}`, { id: product.id, ...(asked.kind === "purge" ? { confirmation: "PURGE" } : {}) }, asked.revision, () => setAsked(null))}>{asked.kind === "purge" ? "確認して完全削除" : asked.kind === "retire" ? "確認して使用終了" : "確認して使用再開"}</button>
    <button className="lp-text-button" disabled={disabled} onClick={() => setAsked(null)}>戻る</button>
  </div>;
  return <div className="lp-inline-actions"><button className="lp-text-button" disabled={disabled} onClick={() => setAsked({ kind: isActiveProduct(product) ? "retire" : "resume", revision })}>{isActiveProduct(product) ? "使用終了" : "使用再開"}</button><button className="lp-text-button danger-text" disabled={disabled} onClick={() => setAsked({ kind: "purge", revision })}>商品を完全削除</button></div>;
}
