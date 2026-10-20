import type { RecordRef } from "../api";
import { formatDate } from "../model";
import type { InventoryDetailDto, InventoryObservationDto, InventoryPage, StockEffect, StockPosition } from "@/contracts/lp2-inventory";
import { currentStockText, levelLabels } from "./resourceApi";

// The stock decision of a purchase line: receive or none, its explicit placement against stock
// confirmations, and the exact inventory-state basis it was decided on. Pure: no fetch, no DOM.
// Nothing here infers a placement from a date or treats an unread history as "no confirmations".
export type { StockEffect, StockPosition } from "@/contracts/lp2-inventory";

/** The largest page the observation history Query returns; every page is requested explicitly. */
export const observationPageSize = 100;
export const inventoryDetailUrl = (productId: string) => `/api/lp2/inventory?id=${encodeURIComponent(productId)}`;
/** All observations of one Product, cancelled ones included: a cancelled confirmation stays a historical anchor. */
export const observationsUrl = (productId: string, cursor: string | null = null) =>
  `/api/lp2/inventory-observations?${new URLSearchParams({ product_id: productId, status: "all", limit: String(observationPageSize), ...(cursor ? { cursor } : {}) })}`;
export const movementDetailUrl = (movementId: string) => `/api/lp2/inventory-movements?id=${encodeURIComponent(movementId)}`;

/** The observation history read so far, newest sequence first, with the total the Query reported. */
export interface StockHistory { items: InventoryObservationDto[]; total: number; cursor: string | null }
/** One read of a Product's stock: the exact state ref a receipt decision is made against, and its history. */
export interface StockBasis { detail: InventoryDetailDto; history: StockHistory }
export const historyOf = (page: InventoryPage<InventoryObservationDto>): StockHistory =>
  ({ items: [...page.items], total: page.total_count, cursor: page.has_more ? page.next_cursor : null });
/**
 * Older observations appended to the history already read. drift: the Query now reports another total,
 * so the history changed after the basis was read and must be compared again, never silently merged.
 */
export function appendHistory(history: StockHistory, page: InventoryPage<InventoryObservationDto>): { history: StockHistory; drift: boolean } {
  const known = new Set(history.items.map(item => item.id));
  return {
    history: { items: [...history.items, ...page.items.filter(item => !known.has(item.id))], total: page.total_count, cursor: page.has_more ? page.next_cursor : null },
    drift: page.total_count !== history.total,
  };
}
/** Whether a detail and its first history page disagree: they were read either side of another change. */
export const basisDrift = (basis: StockBasis) => basis.history.total !== basis.detail.observation_count;
export const sameRef = (a: RecordRef, b: RecordRef) => a.type === b.type && a.id === b.id && a.revision === b.revision;

/**
 * What a purchase build may use of a Product's stock basis. loading and failed never count as "no
 * confirmations"; settled is false while a newer state was read but not yet explicitly adopted.
 */
export type StockBasisState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; ref: RecordRef; observations: number; settled: boolean };

/** Refusals of a purchase write that may mean the stock basis it carried is no longer current. */
export const stockRefusalCodes: ReadonlySet<string> = new Set(["revision_conflict", "inventory_context_required", "inventory_conflict"]);

/** An exact position object with only the keys the Command schema accepts. */
export const exactPosition = (position: StockPosition): StockPosition =>
  position.kind === "after_observation" ? { kind: "after_observation", observation_id: position.observation_id } : { kind: position.kind };
const anchorOf = (position: StockPosition | null | undefined) => position?.kind === "after_observation" ? position.observation_id : null;
export const samePosition = (a: StockPosition | null | undefined, b: StockPosition | null | undefined) =>
  (a?.kind ?? null) === (b?.kind ?? null) && anchorOf(a) === anchorOf(b);

/** A decimal string without trailing fractional zeros; never converted to a rounded number. */
const decimalText = (value: string) => /^\d+\.\d+$/.test(value) ? value.replace(/\.?0+$/, "") : value;
/** One confirmation as a person recognises it: its order, date and value, and whether it was cancelled. */
export function observationText(observation: InventoryObservationDto, unit: string): string {
  const value = observation.value.kind === "exact" ? `${decimalText(observation.value.quantity)}${unit}`
    : observation.value.kind === "level" ? `「${levelLabels[observation.value.level]}」` : "量は不明";
  const date = observation.observed_on ? formatDate(observation.observed_on) : "日付不明";
  const note = observation.status !== "active" ? "（取消済み）" : observation.is_base ? "（最新の確認）" : "";
  return `${observation.sequence}回目の確認・${date}・${value}${note}`;
}
export const positionLabels: Record<StockPosition["kind"], string> = {
  before_first: "最初の残量確認より前", after_observation: "選んだ残量確認の後", unresolved: "残量確認との前後は未確定",
};
/** The effect of a line in a comparison; a receipt without a position is a new item's ordinary receipt. */
export function stockSummary(effect: StockEffect, position: StockPosition | null | undefined, anchor?: string): string {
  if (effect === "none") return "在庫に入れない";
  if (!position) return "在庫に入れる";
  return `在庫に入れる（${position.kind === "after_observation" && anchor ? `${anchor}の後` : positionLabels[position.kind]}）`;
}
/** The basis a decision is made against, without revision or ID language. */
export function basisText(detail: InventoryDetailDto): string {
  const cancelled = detail.observation_count - detail.active_observation_count;
  const confirmations = detail.observation_count ? `残量確認${detail.observation_count}件${cancelled ? `（取消済み${cancelled}件を含む）` : ""}` : "残量確認なし";
  return `今の在庫 ${currentStockText(detail.projection, detail.product.unit)}・${confirmations}`;
}
