import type { Domain, RecordRef } from "../lp2/types";
import type { InventoryProjection, TrackingMode } from "./lp2-inventory";

/** Type-only browser/server boundary; quantities are exact decimal strings, never rounded numbers. */
export interface ResourceQuery { from: string; to: string; tz: string; domains?: Domain[]; limit?: number }
export interface ResourceList<T> { items: T[]; total: number; has_more: boolean }
export interface ResourcePurchase {
  id: string; title: string; purchased_on: string | null; revision: number; domains: Domain[];
  line_count: number; unknown_quantity_count: number; net_amount: number; ref: RecordRef;
}
export interface ResourceTransaction {
  id: string; purchase_id: string; title: string; purchased_on: string | null;
  kind: "expense" | "refund"; amount: number; selected_amount: number; unresolved_amount: number;
  account_id: string | null; ref: RecordRef;
}
export interface ResourceMoneyTotals {
  /** All-domain net spend, irrespective of the selected Domain filter. */
  all_domains_total: number;
  /** With a filter: qualifying named allocations once. Without: all_domains_total. */
  total: number;
  named: { total: number; single_domain: number; multi_domain_unallocated: number; by_domain: Partial<Record<Domain, number>> };
  /** Always visible, even with a Domain filter; never silently added to filtered total. */
  unresolved: { total: number; unclassified_assigned: number; amount_unallocated: number };
  unknown_account_amount: number;
}
export interface ResourceMoneySection { totals: ResourceMoneyTotals; transactions: ResourceList<ResourceTransaction> }
/**
 * One tracked Product's shared stock. stock.current is the observed/current amount (or why it is unknown);
 * stock.recorded is the all-time signed recorded change, never a balance. Domains select Products; every
 * Domain's facts still count toward the one stock of a selected Product.
 */
export interface ResourceInventory {
  product_id: string; name: string; unit: string; product_kind: "material" | "prepared"; domains: Domain[];
  ref: RecordRef; state_ref: RecordRef; tracking: TrackingMode;
  stock: InventoryProjection;
  sources: ResourceList<{ purchase_id: string; title: string; purchased_on: string | null; ref: RecordRef }>;
}
export interface ResourceView {
  period: { from: string; to: string; timezone: string };
  scope: { domains: Domain[]; limit: number; currency: "JPY"; money_date_basis: "purchase_date"; inventory: "observation_and_recorded_change" };
  purchases: ResourceList<ResourcePurchase>;
  undated_purchases: ResourceList<ResourcePurchase>;
  money: { dated: ResourceMoneySection; undated: ResourceMoneySection };
  inventory: ResourceList<ResourceInventory>;
}
