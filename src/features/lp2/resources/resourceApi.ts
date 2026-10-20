import type { CommandResult, RecordRef } from "../api";
import { domains, hrefWith, isUuid, type Domain, type ViewState } from "../model";

// Read DTOs, URLs and display helpers of the purchase/money/inventory slice. Pure: no fetch, no DOM.
// The resource view types come from the frozen shared contract as type-only imports.
export type { ResourceInventory, ResourceList, ResourceMoneyTotals, ResourcePurchase, ResourceTransaction, ResourceView } from "@/contracts/lp2-resources";

/** The bounded list size asked of the resources Query; every list shows its own total and cap. */
export const resourceLimit = 100;

/** GET /api/lp2/resources for a period, zone and optional Domains. No other key is sent: the Query rejects unknown keys. */
export function resourcesUrl(view: { from: string; to: string; tz: string; domains: readonly Domain[] }, limit = resourceLimit): string {
  const params = new URLSearchParams({ from: view.from, to: view.to, tz: view.tz });
  if (view.domains.length) params.set("domains", domains.filter(domain => view.domains.includes(domain)).join(","));
  params.set("limit", String(limit));
  return `/api/lp2/resources?${params}`;
}
export const purchaseUrl = (id: string) => `/api/lp2/purchases?id=${encodeURIComponent(id)}`;

// The shared model owns the period default so navigation and page rendering cannot drift.
export { resourceState } from "../model";

export const purchaseHref = (id: string, state: ViewState, returnTo: string) => hrefWith(`/records/purchase/${id}`, state, { return: returnTo });
/** The two resource workspaces that exist; other Domains have no destination yet and get no link. */
export const workspaceDomains = ["food", "household"] as const satisfies readonly Domain[];
export type WorkspaceDomain = typeof workspaceDomains[number];
export const workspaceTitles: Record<WorkspaceDomain, string> = { food: "食材と食費", household: "日用品と買い物" };
export const isWorkspaceDomain = (domain: Domain): domain is WorkspaceDomain => (workspaceDomains as readonly Domain[]).includes(domain);
export const workspaceHref = (domain: WorkspaceDomain, state: ViewState) => hrefWith(`/domains/${domain}`, { ...state, domains: [], status: "active" });

/** The purchase read (getPurchase): every line, transaction and owned receipt of the purchase, cancelled ones included. */
export interface PurchaseLineFact { id: string; purchase_id: string; product_id: string; status: string; quantity: number | null; amount: number; stock_effect: StockEffect; name: string; unit: string; product_kind: string; domains: Domain[] }
export interface TransactionFact { id: string; purchase_id: string; account_id: string | null; kind: string; amount: number; refund_of: string | null; status: string }
export interface AllocationFact { id: string; transaction_id: string; purchase_line_id: string; refund_of_allocation_id: string | null; amount: number; status: string }
/** A receipt owned by a receive line; its quantity is null when the purchase quantity is unknown. */
export interface MovementFact { id: string; product_id: string; purchase_line_id: string; quantity: number | null; status: string }
export interface PurchaseFacts {
  purchase: { id: string; title: string; purchased_on: string | null; status: string };
  lines: PurchaseLineFact[]; transactions: TransactionFact[]; allocations: AllocationFact[]; stock_movements: MovementFact[];
  /** The exact current refs a Command on this purchase must send: active facts and the purchase itself. */
  refs: RecordRef[];
}
const active = <T extends { status: string }>(items: readonly T[]) => items.filter(item => item.status === "active");
/**
 * What may be done with the purchase as read. The Commands correct or cancel only an active purchase
 * whose single active transaction is its expense; a refund ends that. A refund needs the active expense.
 */
export function purchaseAbilities(facts: PurchaseFacts) {
  const transactions = active(facts.transactions);
  const expense = transactions.find(item => item.kind === "expense") ?? null;
  const open = facts.purchase.status === "active";
  return { expense, editable: open && transactions.length === 1 && expense !== null, refundable: open && expense !== null };
}
export const activeLines = (facts: PurchaseFacts) => active(facts.lines);

/** The purchase id a purchase Command answers with, when it is a well-formed id. */
export function purchaseIdOf(result: CommandResult): string | null {
  const value = (result as CommandResult & { purchase_id?: unknown }).purchase_id;
  return typeof value === "string" && isUuid(value) ? value : null;
}

const yen = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 0 });
/** Integer JPY with its sign; a refund-reduced negative value reads as negative, never as a positive spend. */
export const formatYen = (value: number) => `${value < 0 ? "−" : ""}${yen.format(Math.abs(value))}円`;
export { productKinds } from "@/contracts/lp2-products";
import type { ProductKind } from "@/contracts/lp2-products";
export type { ProductKind } from "@/contracts/lp2-products";
export const productKindLabels: Record<ProductKind, string> = { material: "そのまま使う物（食材・日用品）", prepared: "調理済みの料理・惣菜", durable: "所有物（衣服・耐久品）" };
export const productKindLabel = (kind: string) => productKindLabels[kind as ProductKind] ?? "種類不明";
/** A quantity read as a number from the purchase read; quantities are at most 6 decimals, so this text is exact. */
export const quantityText = (quantity: number | null, unit: string) => quantity === null ? "数量不明" : `${String(quantity)}${unit}`;
export const moneyBasisNote = "金額は購入日で区切った支出から返金を差し引いた額です。支払日の家計簿や口座残高ではありません。";
export const stockBasisNote = "今の在庫は、最後の残量確認と、その後に記録した入出庫から計算します。残量確認のない品目は、記録上の増減だけを示し、今の残りは分かりません。";

import type { InventoryProjection, ObservationLevel, StockEffect } from "@/contracts/lp2-inventory";
export const levelLabels: Record<ObservationLevel, string> = { plenty: "多い", enough: "十分", low: "少ない", none: "ない" };
/** A signed exact decimal as recorded change; never a balance. Zero stays plain. */
export function signedQuantityText(decimal: string, unit: string): string {
  const shown = /^-?\d+\.\d+$/.test(decimal) ? decimal.replace(/\.?0+$/, "") : decimal;
  return shown.startsWith("-") ? `−${shown.slice(1)}${unit}` : shown === "0" ? `0${unit}` : `+${shown}${unit}`;
}
/** The current amount as the projection states it: a number only when exact; a fresh level is not a number; otherwise why it is unknown. */
export function currentStockText(stock: InventoryProjection, unit: string): string {
  const current = stock.current;
  if (current.status === "exact") return `${current.quantity}${unit}`;
  if (current.status === "level") return `「${levelLabels[current.level!]}」（最後の残量確認）`;
  if (current.status === "stale_level") return `不明（確認時は「${levelLabels[current.level!]}」、その後に変化あり）`;
  if (current.status === "inconsistent") return "不明（記録が矛盾しています。残量を確認してください）";
  if (current.status === "not_observed") return "不明（残量の確認がありません）";
  return "不明";
}
/** The all-time recorded change; unknown magnitudes are counted apart and never added as zero. */
export function recordedChangeText(stock: InventoryProjection, unit: string): string {
  const recorded = stock.recorded;
  if (recorded.count > 0 && recorded.unknown_quantity_count === recorded.count) return "数量不明";
  return signedQuantityText(recorded.known_delta, unit);
}
const reasonLabels: Partial<Record<InventoryProjection["reasons"][number], string>> = {
  unknown_observation: "確認時の残量が不明", post_base_unknown_quantity: "確認後に数量不明の入出庫", unresolved_placement: "確認との前後が未確定の記録",
  post_base_change: "確認後に入出庫あり", absence_conflict: "「ない」と確認した後に使用・廃棄の記録", negative_result: "計算が負になります",
};
/** Why the current amount is not a plain number, in projection order; no_observation is stated by the current text itself. */
export const stockReasonTexts = (stock: InventoryProjection) => stock.reasons.flatMap(reason => reasonLabels[reason] ? [reasonLabels[reason]!] : []);
