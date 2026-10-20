import type { Domain, RecordRef } from "../lp2/types";
import type { ProductKind } from "./lp2-products";

/** Browser/server boundary of the shared inventory. Quantities are exact decimal strings, never rounded numbers. */
export const movementKinds = ["receive", "use", "discard", "return"] as const;
export type MovementKind = typeof movementKinds[number];
export const positionKinds = ["before_first", "after_observation", "unresolved"] as const;
export type PositionKind = typeof positionKinds[number];
export const observationLevels = ["plenty", "enough", "low", "none"] as const;
export type ObservationLevel = typeof observationLevels[number];
export const observationValueKinds = ["exact", "level", "unknown"] as const;
export type ObservationValueKind = typeof observationValueKinds[number];
export const trackingModes = ["tracked", "catalog_only"] as const;
export type TrackingMode = typeof trackingModes[number];
export const stockEffects = ["receive", "none"] as const;
export type StockEffect = typeof stockEffects[number];

/** Explicit causal placement; never inferred from a date. after_observation means the interval until the next observation (cancelled ones included). */
export type StockPosition = { kind: "before_first" } | { kind: "after_observation"; observation_id: string } | { kind: "unresolved" };
export type ObservationValue = { kind: "exact"; quantity: string } | { kind: "level"; level: ObservationLevel } | { kind: "unknown" };

/**
 * not_observed: no active observation, so only the recorded change is known and the opening balance is unknown.
 * stale_level: a level base followed by changes or unresolved placements; the level is not asserted now.
 * inconsistent: an exact base plus exact later changes is negative; no quantity is manufactured.
 */
export const currentStatuses = ["exact", "level", "stale_level", "unknown", "inconsistent", "not_observed"] as const;
export type InventoryCurrentStatus = typeof currentStatuses[number];
export const inventoryReasons = ["no_observation", "unknown_observation", "post_base_unknown_quantity", "unresolved_placement", "post_base_change", "absence_conflict", "negative_result"] as const;
export type InventoryReason = typeof inventoryReasons[number];
/** Where an active movement stands against the current base observation. */
export type MovementPlacement = "covered" | "historical" | "post_base" | "unresolved" | "no_observation";

export interface InventoryBase {
  /** null only for a proposed observation in an impact preview. */
  observation_id: string | null; sequence: number; covered_through_revision: number;
  value: ObservationValue; observed_on: string | null;
}
export interface InventoryCurrent {
  status: InventoryCurrentStatus;
  /** Only for status exact. */
  quantity: string | null;
  /** Only for status level or stale_level: the last measured level, not a current assertion when stale. */
  level: ObservationLevel | null;
  /** Only for status inconsistent: the negative computed figure, never shown as stock. */
  computed_quantity: string | null;
}
export interface InventoryProjection {
  base: InventoryBase | null;
  current: InventoryCurrent;
  reasons: InventoryReason[];
  /** Active movements counted after the base: exact signed delta of known magnitudes plus unknown ones apart. */
  post_base: { count: number; known_delta: string; unknown_quantity_count: number; receive_count: number; outflow_count: number };
  /** Active movements introduced after the base frontier whose placement is unresolved. */
  unresolved_count: number;
  /** Active movements inside the base frontier (included in the observed amount). */
  covered_count: number;
  /** Active movements entered later but placed before the base observation. */
  historical_count: number;
  /** All active movements of every Domain: signed recorded change; not a balance. */
  recorded: { count: number; known_delta: string; unknown_quantity_count: number };
  opening: "observed" | "unknown";
}

export interface InventoryStateDto { id: string; product_id: string; tracking: TrackingMode; revision: number; ref: RecordRef }
export interface InventoryProductDto { id: string; name: string; unit: string; product_kind: Exclude<ProductKind, "durable">; status: string; domains: Domain[]; ref: RecordRef }
export interface InventoryItemDto {
  product: InventoryProductDto; state: InventoryStateDto;
  /** Union of confirmed Product Domains and confirmed Domains of active purchase lines, movements and observations. */
  domains: Domain[];
  projection: InventoryProjection;
  observation_count: number; active_observation_count: number;
}
export interface InventoryDetailDto extends InventoryItemDto {
  movement_count: number; active_movement_count: number; active_receipt_count: number;
  /** Exact refs a new movement or current observation of this Product must send. */
  refs: RecordRef[];
}
export interface InventoryPage<T> { items: T[]; total_count: number; has_more: boolean; next_cursor: string | null }

export interface InventoryMovementDto {
  id: string; type: "stock_movement"; product_id: string; status: string; certainty: string; source_item_id: string | null; revision: number; ref: RecordRef;
  movement_kind: MovementKind; quantity: string | null; signed_quantity: string | null;
  position: { kind: PositionKind; observation_id: string | null; observation_sequence: number | null; observation_status: string | null };
  introduction_revision: number; coverage_revision: number;
  supersedes_id: string | null; superseded_by_id: string | null;
  /** The owning purchase line of a receipt; such a movement changes only through its Purchase. */
  receipt: { purchase_line_id: string; purchase_id: string; status: string; title: string; purchased_on: string | null } | null;
  /** Optional historical evidence of a return; an ended line stays evidence and is shown as ended. */
  return_proof: { purchase_line_id: string; purchase_id: string; status: string; title: string; purchased_on: string | null } | null;
  occurred_on: string | null; domains: Domain[];
  /** Against the current base; null for a cancelled or superseded instance. */
  placement: MovementPlacement | null;
}
export interface InventoryMovementDetail { movement: InventoryMovementDto; refs: RecordRef[] }
export interface InventoryObservationDto {
  id: string; type: "stock_observation"; product_id: string; status: string; certainty: string; source_item_id: string | null; revision: number; ref: RecordRef;
  sequence: number; value: ObservationValue; observed_on: string | null;
  introduction_revision: number; covered_through_revision: number; domains: Domain[];
  /** The last active observation by logical sequence, never by date. */
  is_base: boolean;
}
export interface InventoryObservationDetail { observation: InventoryObservationDto; refs: RecordRef[] }

export const impactActions = ["observation.record_current", "observation.correct", "observation.cancel", "movement.cancel", "movement.replace"] as const;
export type ImpactAction = typeof impactActions[number];
export interface InventoryImpact {
  action: ImpactAction; product_id: string;
  /** Exact decision refs: the mutating Command sends these as expected_revisions. */
  refs: RecordRef[];
  before: InventoryProjection; after: InventoryProjection;
  changes: { base: boolean; current: boolean; unresolved_count: number; post_base_count: number };
  /** Digest of action, refs and both projections; the Command recomputes and must receive the same value. */
  acknowledgement: string;
}
